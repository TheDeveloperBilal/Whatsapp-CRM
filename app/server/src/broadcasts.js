// ─── Broadcast queue ─────────────────────────────────────────────────────────
// Broadcasts run in the background, slowly, to keep a number clear of WhatsApp bans:
// 40-60 s between messages, 100 people per number per day, only people who have
// messaged first, STOP opts out, and the run stops itself when WhatsApp rejects messages.

import { collection, upsert, save, uid } from './db.js'
import { isSuspended, tenantHasFeature } from './plans.js'

export const PACE = {
  minGapMs: 40_000,
  maxGapMs: 60_000,
  perDay: 100,
  maxProblems: 3, // rejected or failed messages before the run stops
  offlineRetryMs: 60_000,
  offlineGiveUpMs: 30 * 60_000,
}
export const STOP_FOOTER = 'Reply STOP to stop getting these updates.'
export const STOP_CONFIRMATION = "Done, you won't get these updates anymore. You can still message us here any time."

let deps = null // { sendText, broadcast, notify }, injected from index.js
const timers = new Map() // job id -> timer

// Pakistan-time day, same clock as the monthly AI quota
const today = () => new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 10)
const jobs = () => collection('broadcasts') || []
const counter = (phone) => (collection('broadcastCounts') || []).find((c) => c.id === phone)
const sentToday = (phone) => {
  const c = counter(phone)
  return c?.day === today() ? c.count : 0
}
const gapMs = () => PACE.minGapMs + Math.random() * (PACE.maxGapMs - PACE.minGapMs)

// The contact list stays on the server; the page only needs the progress
const publicJob = ({ contactIds, ...job }) => ({ ...job, total: contactIds.length })

// Contacts who can get a broadcast: they messaged first, didn't opt out, and aren't a group
export function eligibleContactIds(tenantId) {
  const contactByConv = new Map(
    (collection('conversations') || []).filter((c) => c.tenantId === tenantId).map((c) => [c.id, c.contactId]),
  )
  const wroteToUs = new Set()
  for (const m of collection('messages') || []) {
    if (!m.fromMe && contactByConv.has(m.conversationId)) wroteToUs.add(contactByConv.get(m.conversationId))
  }
  return (collection('contacts') || [])
    .filter((c) => c.tenantId === tenantId && wroteToUs.has(c.id) && c.optedIn !== false && c.chatId && !c.chatId.endsWith('@g.us'))
    .map((c) => c.id)
}

const connectedSession = (tenantId, phone) =>
  (collection('sessions') || []).find(
    (s) => s.tenantId === tenantId && s.status === 'connected' && s.phone && (!phone || s.phone === phone),
  )

export function broadcastStatus(tenantId) {
  const session = connectedSession(tenantId)
  const latest = jobs().filter((j) => j.tenantId === tenantId).at(-1)
  return {
    eligibleIds: eligibleContactIds(tenantId),
    connected: !!session,
    perDay: PACE.perDay,
    remainingToday: session ? Math.max(0, PACE.perDay - sentToday(session.phone)) : PACE.perDay,
    footer: STOP_FOOTER,
    job: latest ? publicJob(latest) : null,
  }
}

export function startBroadcast(tenantId, message, contactIds) {
  const text = typeof message === 'string' ? message.trim() : ''
  if (!text || !Array.isArray(contactIds) || !contactIds.length)
    return { status: 400, error: 'message and contactIds required' }
  if (isSuspended(tenantId)) return { status: 403, error: 'This workspace is suspended.' }
  const session = connectedSession(tenantId)
  if (!session) return { status: 502, error: 'No WhatsApp number is connected.' }
  if (jobs().some((j) => j.tenantId === tenantId && j.status === 'running'))
    return { status: 409, error: 'A broadcast is already being sent. Wait for it to finish or cancel it first.' }

  const allowed = new Set(eligibleContactIds(tenantId))
  const unique = [...new Set(contactIds)]
  const ids = unique.filter((id) => allowed.has(id))
  if (!ids.length)
    return { status: 400, error: 'None of these contacts can get a broadcast. Only people who have messaged you first and have not opted out are allowed.' }
  const remaining = Math.max(0, PACE.perDay - sentToday(session.phone))
  if (ids.length > remaining)
    return { status: 400, error: `To keep your number safe, you can send to ${remaining} more ${remaining === 1 ? 'person' : 'people'} today (${PACE.perDay} a day per number).` }

  const job = {
    id: uid('bc'),
    tenantId,
    phone: session.phone,
    message: /\bstop\b/i.test(text) ? text : `${text}\n\n${STOP_FOOTER}`,
    contactIds: ids,
    next: 0,
    sent: 0,
    failed: 0,
    skipped: unique.length - ids.length,
    status: 'running',
    createdAt: new Date().toISOString(),
  }
  upsert('broadcasts', job)
  // Keep the last 20 runs per workspace
  const old = jobs().filter((j) => j.tenantId === tenantId && j.status !== 'running').slice(0, -20)
  for (const j of old) jobs().splice(jobs().indexOf(j), 1)
  schedule(job)
  return { job: publicJob(job) }
}

export function cancelBroadcast(tenantId) {
  const job = jobs().find((j) => j.tenantId === tenantId && j.status === 'running')
  if (!job) return null
  finish(job, 'cancelled')
  return publicJob(job)
}

function finish(job, status, reason) {
  clearTimeout(timers.get(job.id))
  timers.delete(job.id)
  job.status = status
  job.finishedAt = new Date().toISOString()
  if (reason) job.reason = reason
  save()
  deps?.broadcast({ type: 'broadcast.progress', tenantId: job.tenantId, job: publicJob(job) })
  if (status === 'stopped') deps?.notify(job.tenantId, 'broadcast', `Broadcast stopped after ${job.sent} of ${job.contactIds.length}: ${reason}`)
  if (status === 'done') deps?.notify(job.tenantId, 'broadcast', `Broadcast finished: sent to ${job.sent} of ${job.contactIds.length}.`)
}

// Waits out the gap since this number's last broadcast message, even across separate runs
function schedule(job, minDelay = 0) {
  const last = counter(job.phone)?.lastAt
  const wait = last ? Date.parse(last) + gapMs() - Date.now() : 0
  clearTimeout(timers.get(job.id))
  timers.set(job.id, setTimeout(() => sendNext(job.id).catch((e) => {
    console.error('[broadcast]', e.message)
    const j = jobs().find((x) => x.id === job.id)
    if (j?.status === 'running') finish(j, 'stopped', 'something went wrong on our side.')
  }), Math.max(0, minDelay, wait)))
}

async function sendNext(jobId) {
  const job = jobs().find((j) => j.id === jobId)
  if (job?.status !== 'running') return
  if (isSuspended(job.tenantId)) return finish(job, 'stopped', 'the workspace is suspended.')
  if (!tenantHasFeature(job.tenantId, 'broadcast')) return finish(job, 'stopped', 'your plan no longer includes broadcasts.')
  if (job.next >= job.contactIds.length) return finish(job, 'done')

  const session = connectedSession(job.tenantId, job.phone)
  if (!session) {
    job.offlineSince ??= new Date().toISOString()
    if (Date.now() - Date.parse(job.offlineSince) > PACE.offlineGiveUpMs) return finish(job, 'stopped', 'WhatsApp was disconnected.')
    save()
    return schedule(job, PACE.offlineRetryMs)
  }
  delete job.offlineSince
  if (sentToday(job.phone) >= PACE.perDay) return finish(job, 'stopped', `the daily limit of ${PACE.perDay} people was reached.`)

  const contactId = job.contactIds[job.next]
  // Moved on before sending, so a restart can never message the same person twice
  job.next += 1
  if (!eligibleContactIds(job.tenantId).includes(contactId)) {
    job.skipped += 1
    save()
    return job.next >= job.contactIds.length ? finish(job, 'done') : schedule(job)
  }
  const contact = collection('contacts').find((c) => c.id === contactId)
  upsert('broadcastCounts', {
    id: job.phone, tenantId: job.tenantId, day: today(), count: sentToday(job.phone) + 1, lastAt: new Date().toISOString(),
  })

  try {
    const sent = await deps.sendText(session.id, contact.chatId, job.message)
    // WhatsApp echoes our message back, so the open chat may have just been created
    let conv = collection('conversations').find((c) => c.tenantId === job.tenantId && c.contactId === contactId && c.status !== 'resolved')
    if (!conv) {
      conv = { id: uid('cv'), tenantId: job.tenantId, sessionId: session.id, contactId, status: 'open', botEnabled: true, unread: 0, updatedAt: sent.timestamp }
      upsert('conversations', conv)
    }
    const msg = upsert('messages', {
      id: sent.id, conversationId: conv.id, fromMe: true, body: job.message, type: 'text', status: 'sent',
      byBot: false, automated: true, broadcastId: job.id, timestamp: sent.timestamp,
    })
    conv.lastMessage = msg
    conv.updatedAt = msg.timestamp
    job.sent += 1
    job.failedInARow = 0
    deps.broadcast({ type: 'message', message: msg, conversation: conv, contact })
  } catch (e) {
    console.warn('[broadcast] send failed:', e.message)
    job.failed += 1
    job.failedInARow = (job.failedInARow || 0) + 1
  }
  save()
  if (job.status !== 'running') return // cancelled while sending
  if (job.failedInARow >= PACE.maxProblems) return finish(job, 'stopped', 'several messages in a row could not be sent.')
  if (job.next >= job.contactIds.length) return finish(job, 'done')
  deps.broadcast({ type: 'broadcast.progress', tenantId: job.tenantId, job: publicJob(job) })
  schedule(job)
}

// WhatsApp refused a message after we sent it
export function noteRejected(msg) {
  const job = msg.broadcastId && jobs().find((j) => j.id === msg.broadcastId)
  if (!job) return
  job.rejected = (job.rejected || 0) + 1
  job.sent = Math.max(0, job.sent - 1)
  job.failed += 1
  save()
  if (job.status === 'running' && job.rejected >= PACE.maxProblems)
    finish(job, 'stopped', 'WhatsApp is rejecting messages from this number. Please wait at least a day before sending another broadcast.')
}

// ── Opt-out ──────────────────────────────────────────────────────────────────
// Only a message that is nothing but the request counts, so "please stop by at 5" doesn't
const STOP_WORDS = /^(stop|stop all|stopall|unsubscribe|opt ?out|stop messages|stop messaging( me)?)$/i

export function isOptOut(text) {
  return STOP_WORDS.test(String(text || '').replace(/[^\p{L}\s]/gu, ' ').replace(/\s+/g, ' ').trim())
}

export function gotBroadcast(contact) {
  const convIds = new Set((collection('conversations') || []).filter((c) => c.contactId === contact.id).map((c) => c.id))
  return (collection('messages') || []).some((m) => m.broadcastId && convIds.has(m.conversationId))
}

export function initBroadcasts(injected) {
  deps = injected
}

// Carry on with anything a restart interrupted, once WhatsApp has had time to reconnect
export function resumeBroadcasts() {
  for (const job of jobs()) if (job.status === 'running') schedule(job, PACE.offlineRetryMs)
}
