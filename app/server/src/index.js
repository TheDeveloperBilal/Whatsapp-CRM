// ─── Portal backend: REST + WebSocket + WhatsApp engine + AI bot ────────────
// Runs locally on :8787. In production this service moves to a persistent host
// (Railway/Render/VPS) and db.js swaps to Supabase Postgres.

import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import cors from 'cors'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
import { WebSocketServer } from 'ws'
import { collection, upsert, save, uid } from './db.js'
import { tenantHasFeature, recordAiReply, isSuspended } from './plans.js'
import { waEvents, resumeSessions, sendText } from './wa.js'
import { botReply, aiStatus, promisesTeamFollowUp, isHandoffRequest } from './bot.js'
import { buildApi } from './api.js'
import { runAutomations } from './automations.js'
import { runIntentRouting } from './intents.js'
import { verifyToken } from './auth.js'
import { initWorkflowEngine, fireTrigger } from './workflow-engine.js'
import { initBroadcasts, resumeBroadcasts, noteRejected, isOptOut, gotBroadcast, STOP_CONFIRMATION } from './broadcasts.js'

const PORT = process.env.PORT || process.env.PORTAL_PORT || 8787

// ── Security headers ──────────────────────────────────────────────────────────
function securityHeaders(_req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('X-XSS-Protection', '0')  // modern browsers rely on CSP, not this
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin')
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
  next()
}


const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || 'http://localhost:3000,http://localhost:5173').split(',').map(s => s.trim())

const app = express()
app.use(cors({
  origin: (origin, cb) => {
    // allow requests with no origin (curl, Postman, same-origin)
    if (!origin || ALLOWED_ORIGINS.includes(origin)) return cb(null, true)
    cb(new Error(`CORS: origin ${origin} not allowed`))
  },
  credentials: true,
}))
app.use(securityHeaders)
app.use(express.json({ limit: '2mb' }))

const server = http.createServer(app)
const wss = new WebSocketServer({ server, path: '/ws' })

// Authenticate each WS connection and tag it with the tenant
wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://localhost')
  const token = url.searchParams.get('token')
  const payload = verifyToken(token)
  if (!payload) {
    ws.close(4401, 'unauthorized')
    return
  }
  ws._tenantId = payload.tenantId
  ws._role = payload.role
})

// Extract the tenantId embedded in an event payload (best-effort)
// Events carry their workspace either at the top level or on the record they describe
// (article, product, deal, notification ...). Events with no workspace go to everyone.
function eventTenantId(event) {
  if (event.tenantId) return event.tenantId
  if (event.type === 'tenant' && event.tenant?.id) return event.tenant.id
  for (const v of Object.values(event)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && v.tenantId) return v.tenantId
  }
  return null
}

function broadcast(event) {
  const tid = eventTenantId(event)
  const data = JSON.stringify(event)
  for (const client of wss.clients) {
    if (client.readyState !== 1) continue
    // Suspended workspaces get only the event that says so, which signs their open tabs out
    if (client._role !== 'superadmin' && event.type !== 'tenant' && isSuspended(client._tenantId)) continue
    // superadmins receive everything; tenant clients only get their own events
    if (client._role === 'superadmin' || !tid || client._tenantId === tid) {
      client.send(data)
    }
  }
}

app.use('/api', buildApi(broadcast))

// Wire sendText + broadcast into the workflow engine so V2 steps can send messages
initWorkflowEngine({ sendText, broadcast })
initBroadcasts({ sendText, broadcast, notify: notifyTenantAdmins })

// In production, Express serves the built React app as static files.
// Run `npm run build` first, then `npm start`.
if (process.env.NODE_ENV === 'production') {
  const distPath = path.resolve(__dirname, '../../dist')
  app.use(express.static(distPath))
  app.get(/^(?!\/api\/).*/, (_req, res) => {
    res.sendFile(path.join(distPath, 'index.html'))
  })
}

// ─── ingest inbound/outbound WhatsApp events into the CRM ───────────────────

// Extract a clean E.164 phone from a Baileys JID.
// JIDs can be: 923215474380875@s.whatsapp.net or 923215474380875:0@s.whatsapp.net
// WhatsApp LIDs (Linked Device IDs) look like 14-15+ digit numbers and are NOT real
// phone numbers — real E.164 numbers max out at 13 digits (country code + number).
// Returns null for LIDs so the caller can decide how to handle them.
function phoneFromJid(jid) {
  const user = jid.split('@')[0].split(':')[0] // strip @domain and :device suffix
  const digits = user.replace(/\D/g, '')       // digits only
  if (digits.length < 7 || digits.length > 13) return null  // LID or invalid — not a real phone
  return `+${digits}`
}

// Bell notification for the workspace's owner/admins, plus the chat's assigned agent when given a conversation
function notifyTenantAdmins(tenantId, type, message, conv = null) {
  const admins = (collection('users') || []).filter(
    (u) => u.tenantId === tenantId && (['owner', 'admin'].includes(u.role) || (conv?.assigneeId && u.id === conv.assigneeId)),
  )
  for (const u of admins) {
    const notif = { id: uid('notif'), tenantId, userId: u.id, type, message, read: false, createdAt: new Date().toISOString(), ...(conv ? { conversationId: conv.id } : {}) }
    upsert('notifications', notif)
    broadcast({ type: 'notification', notification: notif })
  }
  save()
  console.log(`[notify] ${tenantId}: ${message}`)
}

// Auto-assign a conversation to the best-matching agent based on department keywords
function autoAssign(tenantId, conv, messageBody) {
  if (conv.assigneeId || !tenantHasFeature(tenantId, 'departments')) return
  const departments = (collection('departments') || []).filter(d => d.tenantId === tenantId)
  if (!departments.length) return

  const bodyLower = (messageBody || '').toLowerCase()
  let matchedDept = null
  let bestScore = 0
  for (const dept of departments) {
    const score = (dept.keywords || []).filter(kw => bodyLower.includes(kw.toLowerCase())).length
    if (score > bestScore) { bestScore = score; matchedDept = dept }
  }
  // Fall back to first department if no keyword match
  if (!matchedDept) matchedDept = departments[0]

  const agents = (collection('users') || []).filter(u => u.tenantId === tenantId && u.departmentId === matchedDept.id)
  if (!agents.length) return

  // Round-robin: pick agent with fewest open assigned conversations
  const openConvs = (collection('conversations') || []).filter(c => c.tenantId === tenantId && c.status !== 'resolved')
  const counts = Object.fromEntries(agents.map(a => [a.id, 0]))
  for (const c of openConvs) { if (c.assigneeId && counts[c.assigneeId] !== undefined) counts[c.assigneeId]++ }
  const assignee = agents.sort((a, b) => counts[a.id] - counts[b.id])[0]

  conv.assigneeId = assignee.id
  const contact = collection('contacts').find(c => c.id === conv.contactId)
  const notif = {
    id: uid('notif'),
    tenantId,
    userId: assignee.id,
    type: 'assignment',
    message: `New chat from ${contact?.name || 'a contact'} auto-assigned to you`,
    conversationId: conv.id,
    read: false,
    createdAt: new Date().toISOString(),
  }
  upsert('notifications', notif)
  save()
  broadcast({ type: 'notification', notification: notif })
  broadcast({ type: 'conversation', conversation: conv })
}

function conversationFor(session, jid, pushName) {
  const tenantId = session.tenantId
  let contact = collection('contacts').find((c) => c.tenantId === tenantId && c.chatId === jid)
  if (!contact) {
    const phone = phoneFromJid(jid)  // null if WhatsApp LID
    contact = {
      id: uid('c'),
      tenantId,
      name: pushName || phone || 'Unknown',
      phone: phone ?? '',
      chatId: jid,
      avatarHue: Math.floor(Math.random() * 360),
      tags: ['tag2'],
      notes: '',
      optedIn: true,
      lastMessageAt: new Date().toISOString(),
    }
    upsert('contacts', contact)
    broadcast({ type: 'contact', contact })
    // fire contact.created automation + new workflow engine for new contacts
    const session = collection('sessions').find((s) => s.tenantId === tenantId)
    runAutomations('contact.created', { conv: null, contact, session, message: null }, broadcast).catch(
      (err) => console.error('[automation contact.created]:', err.message),
    )
    fireTrigger(tenantId, 'contact.created', { contactId: contact.id })
  } else if (pushName && contact.name !== pushName && (contact.name.startsWith('+') || contact.name === 'Unknown')) {
    contact.name = pushName
    upsert('contacts', contact)
    broadcast({ type: 'contact', contact })
  }

  // sessionId intentionally excluded: WhatsApp reconnects change session IDs and
  // would create duplicate conversations for the same contact otherwise.
  let conv = collection('conversations').find(
    (c) => c.tenantId === tenantId && c.contactId === contact.id && c.status !== 'resolved',
  )
  if (!conv) {
    conv = {
      id: uid('cv'),
      tenantId,
      sessionId: session.id,
      contactId: contact.id,
      status: 'open',
      botEnabled: true,
      unread: 0,
      updatedAt: new Date().toISOString(),
    }
    upsert('conversations', conv)
  } else if (conv.sessionId !== session.id) {
    conv.sessionId = session.id
    upsert('conversations', conv)
  }
  return { contact, conv }
}

// ── Per-conversation debounce: batch rapid messages before sending to AI ─────
// When a user sends multiple messages quickly, wait BOT_DEBOUNCE_MS after the
// last one, then pass the full conversation history to the AI so it can reply
// to everything at once rather than firing once per message.
const BOT_DEBOUNCE_MS = 3000
const botDebounceTimers = new Map() // convId → timer
const botAiFailCounts = new Map()  // convId → consecutive AI-failure count
const BOT_HANDOFF_THRESHOLD = 3   // disable bot only after this many consecutive AI failures
const botRunning = new Set()       // convIds currently being processed — prevents concurrent double-sends
const AUTO_REPLY_WINDOW_MS = 15_000 // outgoing messages this soon after the customer's are instant auto-replies, not answers

const TEAM_PAUSE_MS = 12 * 60 * 60 * 1000

function lastTeamMessageAt(history) {
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i]
    if (!m.fromMe || m.byBot || m.byAi || m.automated) continue
    let p = i - 1
    while (p >= 0 && history[p].fromMe) p--
    const autoReply = p >= 0 && Date.parse(m.timestamp) - Date.parse(history[p].timestamp) <= AUTO_REPLY_WINDOW_MS
    if (!autoReply) return Date.parse(m.timestamp)
  }
  return null
}

async function fireBotForConversation(conv, session, contact) {
  if (!conv.botEnabled || isSuspended(conv.tenantId)) return
  if (botRunning.has(conv.id)) return // LLM still running for this conv; skip to avoid double-send
  botRunning.add(conv.id)
  try {
    const history = collection('messages')
      .filter((m) => m.conversationId === conv.id)
      .sort((a, b) => a.timestamp.localeCompare(b.timestamp))

    // A team member is handling this chat: stay quiet for 12h after their last message.
    // WhatsApp Business greetings land within seconds of the customer's message and don't count.
    const teamAt = lastTeamMessageAt(history)
    const teamHandling = teamAt && Date.now() - teamAt < TEAM_PAUSE_MS

    let lastIn = history.length - 1
    while (lastIn >= 0 && history[lastIn].fromMe) lastIn--
    if (lastIn < 0) return
    // Asking for a person still alerts the team during the pause
    if (teamHandling && !isHandoffRequest(history[lastIn].body || '')) return

    // WhatsApp Business greetings and automation messages land right after the customer's
    // message. Look past those; anything else (an AI reply, or a human agent answering
    // later) means the customer has already been answered.
    const lastInAt = Date.parse(history[lastIn].timestamp)
    const answered = history
      .slice(lastIn + 1)
      .some((m) => m.byAi || Date.parse(m.timestamp) - lastInAt > AUTO_REPLY_WINDOW_MS)
    if (answered) return

    // The "burst": consecutive customer messages ending at lastIn, sent to the AI as one prompt
    let burstStart = lastIn
    while (burstStart > 0 && !history[burstStart - 1].fromMe) burstStart--
    const combinedText = history
      .slice(burstStart, lastIn + 1)
      .map((m) => m.body)
      .filter(Boolean)
      .join('\n')
    if (!combinedText.trim()) return

    const result = await botReply(conv.tenantId, conv, history.slice(0, burstStart), combinedText)

    if (result) {
      // Human-like typing delay: 2–5 s random
      await new Promise((resolve) => setTimeout(resolve, 2000 + Math.random() * 3000))
    }

    if (result && typeof result === 'object' && result.handoff) {
      if (result.aiFailure) {
        // Transient AI failure — increment counter, only fire handoff after threshold
        const fails = (botAiFailCounts.get(conv.id) || 0) + 1
        botAiFailCounts.set(conv.id, fails)
        console.warn(`[bot] AI failure #${fails}/${BOT_HANDOFF_THRESHOLD} for conv ${conv.id}`)
        if (fails < BOT_HANDOFF_THRESHOLD) return // stay silent, keep bot active
        // Threshold reached — fall through to fire the handoff
        botAiFailCounts.delete(conv.id)
      }
      const sent = await sendText(session.id, conv._jid, result.message)
      const botMsg = {
        id: sent.id,
        conversationId: conv.id,
        fromMe: true,
        body: result.message,
        type: 'text',
        status: 'sent',
        byBot: true,
        byAi: true,
        timestamp: sent.timestamp,
      }
      upsert('messages', botMsg)
      conv.botEnabled = false
      conv.status = 'pending'
      conv.lastMessage = botMsg
      conv.updatedAt = botMsg.timestamp
      save()
      broadcast({ type: 'message', message: botMsg, conversation: conv, contact })
      broadcast({ type: 'human.requested', conversation: conv, contact })
      console.log(result.quotaExceeded
        ? `[handoff] ${contact.name} sent to the team: monthly AI replies used up`
        : `[handoff] ${contact.name} requested a human agent`)
    } else if (result) {
      // Successful AI reply — reset failure streak
      botAiFailCounts.delete(conv.id)
      const isAi = typeof result === 'object' && result.ai
      const text = isAi ? result.text : result
      const sent = await sendText(session.id, conv._jid, text)
      if (isAi) {
        const q = recordAiReply(conv.tenantId)
        if (q.reached80) notifyTenantAdmins(conv.tenantId, 'ai.quota', `You've used 80% of your AI replies this month (${q.used} of ${q.limit}).`)
        if (q.reachedFull) notifyTenantAdmins(conv.tenantId, 'ai.quota', `You've used all ${q.limit} AI replies this month. New chats now go to your team until next month or a plan upgrade.`)
      }
      const botMsg = {
        id: sent.id,
        conversationId: conv.id,
        fromMe: true,
        body: text,
        type: 'text',
        status: 'sent',
        byBot: true,
        byAi: true,
        timestamp: sent.timestamp,
      }
      upsert('messages', botMsg)
      conv.lastMessage = botMsg
      conv.updatedAt = botMsg.timestamp
      // The AI promised a team follow-up: flag the chat so the team actually sees it
      if (isAi && promisesTeamFollowUp(text) && conv.status !== 'pending') {
        conv.status = 'pending'
        notifyTenantAdmins(conv.tenantId, 'handoff', `Your AI told ${contact.name || 'a customer'} that a team member will follow up.`, conv)
        broadcast({ type: 'human.requested', conversation: conv, contact })
      }
      save()
      broadcast({ type: 'message', message: botMsg, conversation: conv, contact })
    }
  } catch (err) {
    console.error('bot pipeline:', err.message)
  } finally {
    botRunning.delete(conv.id)
  }
}

// Someone replied STOP. They're left out of future broadcasts, and if they had received one,
// they get a confirmation instead of an AI reply. Returns true when nothing else should answer.
async function handleOptOut(conv, session, contact) {
  contact.optedIn = false
  upsert('contacts', contact)
  save()
  broadcast({ type: 'contact', contact })
  if (!gotBroadcast(contact)) return false
  clearTimeout(botDebounceTimers.get(conv.id))
  botDebounceTimers.delete(conv.id)
  try {
    await new Promise((resolve) => setTimeout(resolve, 2000))
    const sent = await sendText(session.id, conv._jid, STOP_CONFIRMATION)
    const msg = upsert('messages', {
      id: sent.id, conversationId: conv.id, fromMe: true, body: STOP_CONFIRMATION, type: 'text', status: 'sent',
      byBot: true, byAi: true, automated: true, timestamp: sent.timestamp,
    })
    conv.lastMessage = msg
    conv.updatedAt = msg.timestamp
    save()
    broadcast({ type: 'message', message: msg, conversation: conv, contact })
  } catch (err) {
    console.error('[opt-out]', err.message)
  }
  return true
}

waEvents.on('message', async (e) => {
  const session = collection('sessions').find((s) => s.id === e.sessionId)
  if (!session) return

  // dedupe (messages we sent via the API also come back as fromMe upserts)
  const existing = collection('messages').find((m) => m.id === e.id)
  if (existing) return

  const { contact, conv } = conversationFor(session, e.jid, e.fromMe ? null : e.pushName)
  // Store the JID on conv so fireBotForConversation can reach it
  conv._jid = e.jid

  const msg = {
    id: e.id,
    conversationId: conv.id,
    fromMe: e.fromMe,
    senderName: e.pushName,
    body: e.text,
    type: e.type,
    mediaUrl: e.mediaUrl ?? null,
    status: e.fromMe ? 'sent' : 'delivered',
    byBot: false,
    timestamp: e.timestamp,
  }
  upsert('messages', msg)
  conv.lastMessage = msg
  conv.updatedAt = msg.timestamp
  if (!e.fromMe) conv.unread = (conv.unread || 0) + 1
  if (conv.status === 'resolved' && !e.fromMe) conv.status = 'open'
  save()
  broadcast({ type: 'message', message: msg, conversation: conv, contact })

  // ── Auto-tag contact based on message keywords matching tag labels ──────────
  if (!e.fromMe && e.text) {
    const bodyLower = e.text.toLowerCase()
    const allTags = collection('tags') || []
    let tagged = false
    for (const tag of allTags) {
      const keyword = (tag.label || '').toLowerCase()
      if (keyword && bodyLower.includes(keyword)) {
        if (!contact.tags) contact.tags = []
        if (!contact.tags.includes(tag.id)) {
          contact.tags.push(tag.id)
          tagged = true
        }
      }
    }
    if (tagged) {
      upsert('contacts', contact)
      save()
      broadcast({ type: 'contact', contact })
    }
  }

  // ── Automation engine (message.received + message.first) + Intent routing ──
  // Groups show in the inbox but nothing automated ever posts in them
  const isGroup = e.jid.endsWith('@g.us')
  if (isSuspended(session.tenantId)) return // saved above, answered by nobody
  if (!e.fromMe && !isGroup && isOptOut(e.text) && (await handleOptOut(conv, session, contact))) return
  if (!e.fromMe && !isGroup) {
    const ctx = { conv, contact, session, message: msg }
    const wfCtx = { contactId: contact.id, conversationId: conv.id, messageBody: e.text }
    runAutomations('message.received', ctx, broadcast).catch(
      (err) => console.error('[automation message.received]:', err.message),
    )
    fireTrigger(session.tenantId, 'message.received', wfCtx)
    const msgCount = collection('messages').filter(
      (m) => m.conversationId === conv.id && !m.fromMe,
    ).length
    if (msgCount === 1) {
      runAutomations('message.first', ctx, broadcast).catch(
        (err) => console.error('[automation message.first]:', err.message),
      )
      fireTrigger(session.tenantId, 'message.first', wfCtx)
      // Auto-assign on first message if no assignee yet
      autoAssign(session.tenantId, conv, e.text)
    }
    runIntentRouting(ctx, broadcast).catch(
      (err) => console.error('[intent routing]:', err.message),
    )
  }

  // ── AI auto-responder (debounced per conversation) ────────────────────────
  if (!e.fromMe && !isGroup && conv.botEnabled) {
    // Cancel any pending bot reply for this conversation
    const existing = botDebounceTimers.get(conv.id)
    if (existing) clearTimeout(existing)
    // Schedule a fresh one — fires BOT_DEBOUNCE_MS after the last inbound message
    const timer = setTimeout(() => {
      botDebounceTimers.delete(conv.id)
      fireBotForConversation(conv, session, contact)
    }, BOT_DEBOUNCE_MS)
    botDebounceTimers.set(conv.id, timer)
  }
})

waEvents.on('ack', (e) => {
  const msg = collection('messages').find((m) => m.id === e.id)
  if (!msg) return
  msg.status = e.status
  save()
  broadcast({ type: 'message.status', id: msg.id, conversationId: msg.conversationId, status: e.status })
})

waEvents.on('rejected', (e) => {
  const msg = collection('messages').find((m) => m.id === e.id)
  console.warn(`[wa] WhatsApp rejected a message (code ${e.code ?? '-'})`)
  if (!msg) return
  msg.status = 'failed'
  save()
  broadcast({ type: 'message.status', id: msg.id, conversationId: msg.conversationId, status: 'failed' })
  noteRejected(msg)
})

waEvents.on('session', (s) => broadcast({ type: 'session', session: s }))

waEvents.on('history', ({ sessionId, contacts }) => {
  const session = collection('sessions').find((s) => s.id === sessionId)
  if (!session) return
  let n = 0
  let skippedLid = 0
  for (const c of contacts || []) {
    const jid = c.id
    if (!jid || jid === 'status@broadcast' || jid.endsWith('@newsletter') || jid.endsWith('@g.us')) continue
    const phone = phoneFromJid(jid)  // null if WhatsApp LID (14+ digit internal ID)
    const name = c.name || c.notify  // real name from phone book, if any
    // Skip LID contacts with no real name — they produce garbage "phone" entries
    if (!phone && !name) { skippedLid++; continue }
    const existingContact = collection('contacts').find(
      (x) => x.tenantId === session.tenantId && x.chatId === jid,
    )
    if (!existingContact) {
      upsert('contacts', {
        id: uid('c'),
        tenantId: session.tenantId,
        name: name || phone,
        phone: phone ?? '',
        chatId: jid,
        avatarHue: Math.floor(Math.random() * 360),
        tags: [],
        notes: '',
        optedIn: true,
      })
      n++
    }
  }
  if (n || skippedLid) console.log(`history sync: imported ${n} contacts, skipped ${skippedLid} LID-only contacts for ${session.name}`)
  broadcast({ type: 'contacts.synced', tenantId: session.tenantId })
})

// ─── boot ────────────────────────────────────────────────────────────────────
server.listen(PORT, () => {
  const ai = aiStatus()
  console.log(`[portal-backend] http://localhost:${PORT}  (ws: /ws)`)
  console.log(`[portal-backend] AI: ${ai.configured ? `enabled — primary: ${ai.primary ?? 'none'}, fallback: ${ai.fallback ?? 'none'}` : 'NOT configured — set AI_API_KEY in app/.env'}`)
  resumeSessions()
  resumeBroadcasts()
})
