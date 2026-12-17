// ─── WhatsApp engine (Baileys multi-session manager) ────────────────────────
// Each WaSession = one linked WhatsApp number. Auth state lives under
// server/data/auth/<sessionId> so sessions survive restarts.
// Emits events consumed by index.js: qr, status, message, ack, history.

import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import pino from 'pino'
import makeWASocket, {
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers,
  jidNormalizedUser,
  downloadMediaMessage,
  normalizeMessageContent,
  isJidStatusBroadcast,
} from '@whiskeysockets/baileys'
import { AUTH_DIR, MEDIA_DIR, collection, upsert, save } from './db.js'
import { isSuspended } from './plans.js'

const logger = pino({ level: 'warn' })

export const waEvents = new EventEmitter()
const sockets = new Map() // sessionId -> sock
const starting = new Set()
const unreadable = new Set() // ids of messages WhatsApp delivered without content, usually resent a moment later

// Disappearing and view-once messages arrive inside a wrapper; open it to get the real content
const contentOf = (msg) => normalizeMessageContent(msg.message) || {}

export function extractText(msg) {
  const m = contentOf(msg)
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    (m.imageMessage ? '[image]' : null) ||
    (m.audioMessage ? '[voice message]' : null) ||
    (m.documentMessage ? `[document] ${m.documentMessage.fileName || ''}`.trim() : null) ||
    (m.videoMessage ? '[video]' : null) ||
    (m.stickerMessage ? '[sticker]' : null) ||
    (m.locationMessage || m.liveLocationMessage ? '[location]' : null) ||
    (m.contactMessage || m.contactsArrayMessage ? '[contact card]' : null) ||
    ''
  )
}

function msgType(msg) {
  const m = contentOf(msg)
  if (m.imageMessage) return 'image'
  if (m.audioMessage) return 'audio'
  if (m.videoMessage) return 'video'
  if (m.documentMessage) return 'document'
  return 'text'
}

const ackMap = { 2: 'sent', 3: 'delivered', 4: 'read', 5: 'read' }

function setSessionStatus(sessionId, status, extra = {}) {
  const s = collection('sessions').find((x) => x.id === sessionId)
  if (!s) return
  Object.assign(s, { status, ...extra })
  if (status !== 'qr') s.qrCode = undefined
  save()
  waEvents.emit('session', { ...s })
}

export async function startSession(sessionId) {
  const record = collection('sessions').find((x) => x.id === sessionId)
  if (!record) throw new Error(`session ${sessionId} not found`)
  if (sockets.has(sessionId) || starting.has(sessionId)) return record
  starting.add(sessionId)

  const dir = path.join(AUTH_DIR, sessionId)
  fs.mkdirSync(dir, { recursive: true })
  const { state, saveCreds } = await useMultiFileAuthState(dir)
  const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }))

  const sock = makeWASocket({
    version,
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
    logger,
    browser: Browsers.windows('Chrome'),
    printQRInTerminal: false,
    syncFullHistory: false,
    // Contacts' Status posts are never used. Handling them made WhatsApp drop the connection every 50 minutes.
    shouldIgnoreJid: (jid) => isJidStatusBroadcast(jid),
  })
  sockets.set(sessionId, sock)
  setSessionStatus(sessionId, 'connecting')

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', (u) => {
    if (u.qr) setSessionStatus(sessionId, 'qr', { qrCode: u.qr })
    if (u.connection === 'open') {
      const phone = sock.user?.id?.split(':')[0] ?? ''
      setSessionStatus(sessionId, 'connected', {
        phone: phone ? `+${phone}` : undefined,
        lastSeen: new Date().toISOString(),
      })
    }
    if (u.connection === 'close') {
      const code = u.lastDisconnect?.error?.output?.statusCode
      sockets.delete(sessionId)
      if (code === DisconnectReason.loggedOut) {
        fs.rmSync(dir, { recursive: true, force: true })
        setSessionStatus(sessionId, 'disconnected', { phone: undefined })
      } else {
        setSessionStatus(sessionId, 'disconnected')
        // auto-retry with backoff
        setTimeout(() => startSession(sessionId).catch(() => {}), 5000)
      }
    }
  })

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' && type !== 'append') return
    for (const m of messages) {
      const jid = m.key.remoteJid
      if (!jid || jid === 'status@broadcast' || jid.endsWith('@newsletter')) continue
      const text = extractText(m)
      if (!text) {
        // Type names only, never content: shows whether real customer messages are being skipped
        const kinds = Object.keys(contentOf(m)).filter((k) => !['messageContextInfo', 'protocolMessage', 'reactionMessage', 'senderKeyDistributionMessage'].includes(k))
        if (!m.key.fromMe && (kinds.length || m.messageStubType)) {
          const reason = kinds.join(',') || `undecryptable, ${m.messageStubParameters?.[0] ?? `stub ${m.messageStubType}`}`
          console.log(`[wa] skipped message ${m.key.id?.slice(-6)} in a ${jid.endsWith('@g.us') ? 'group' : 'chat'}: ${reason}`)
          if (!kinds.length) unreadable.add(m.key.id)
        }
        continue
      }

      if (unreadable.delete(m.key.id)) console.log(`[wa] recovered message ${m.key.id.slice(-6)}`)

      let mediaUrl = null
      const mContent = contentOf(m)
      if (mContent.audioMessage) {
        try {
          const buffer = await downloadMediaMessage(m, 'buffer', {}, {
            logger,
            reuploadRequest: sock.updateMediaMessage,
          })
          const mime = mContent.audioMessage.mimetype || ''
          const ext = mime.includes('mp4') ? 'mp4' : 'ogg'
          const filePath = `${MEDIA_DIR}/${m.key.id}.${ext}`
          fs.writeFileSync(filePath, buffer)
          mediaUrl = `/api/media/${m.key.id}`
        } catch (e) {
          console.error('[audio download]', e.message)
        }
      }

      waEvents.emit('message', {
        sessionId,
        jid: jidNormalizedUser(jid),
        fromMe: !!m.key.fromMe,
        id: m.key.id,
        pushName: m.pushName,
        text,
        type: msgType(m),
        mediaUrl,
        timestamp: new Date(Number(m.messageTimestamp) * 1000).toISOString(),
      })
    }
  })

  sock.ev.on('messages.update', (updates) => {
    for (const u of updates) {
      const status = ackMap[u.update?.status]
      if (status && u.key?.id) {
        waEvents.emit('ack', { sessionId, id: u.key.id, status })
      }
      // Status 0 = WhatsApp refused the message
      if (u.update?.status === 0 && u.key?.id) {
        waEvents.emit('rejected', { sessionId, id: u.key.id, code: u.update.messageStubParameters?.[0] })
      }
    }
  })

  sock.ev.on('messaging-history.set', ({ contacts, chats }) => {
    waEvents.emit('history', { sessionId, contacts, chats })
  })

  starting.delete(sessionId)
  return collection('sessions').find((x) => x.id === sessionId)
}

export async function stopSession(sessionId) {
  const sock = sockets.get(sessionId)
  if (sock) {
    try {
      await sock.logout()
    } catch {
      /* already closed */
    }
    try {
      sock.end(undefined)
    } catch {
      /* noop */
    }
    sockets.delete(sessionId)
  }
  fs.rmSync(path.join(AUTH_DIR, sessionId), { recursive: true, force: true })
  setSessionStatus(sessionId, 'disconnected', { phone: undefined })
}

export async function sendText(sessionId, jid, text) {
  if (isSuspended(collection('sessions').find((s) => s.id === sessionId)?.tenantId)) throw new Error('workspace is suspended')
  const sock = sockets.get(sessionId)
  if (!sock) throw new Error(`session ${sessionId} is not connected`)
  const sent = await sock.sendMessage(jid, { text })
  return {
    id: sent?.key?.id ?? `local-${Date.now()}`,
    timestamp: new Date().toISOString(),
  }
}

// reconnect sessions that were linked before a server restart
export async function resumeSessions() {
  for (const s of (collection('sessions') ?? [])) {
    if (fs.existsSync(path.join(AUTH_DIR, s.id, 'creds.json'))) {
      startSession(s.id).catch((e) => console.error(`resume ${s.id}:`, e.message))
    }
  }
}
