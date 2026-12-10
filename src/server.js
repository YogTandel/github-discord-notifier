'use strict'

/**
 * GitHub -> Discord notifier.
 *
 * GitHub's own Discord integration renders a commit subject only, truncated,
 * and reduces an Action or a release to its title. This posts the full text
 * of all three instead.
 *
 * Zero runtime dependencies so a Render deploy is a bare `node server.js`.
 */

const http = require('node:http')
const crypto = require('node:crypto')
const { embedsFor } = require('./formatters')

const PORT = Number(process.env.PORT || 3000)
const SECRET = process.env.GITHUB_WEBHOOK_SECRET || ''
const WEBHOOK_URL = process.env.DISCORD_WEBHOOK_URL || ''
const LOG_LEVEL = (process.env.LOG_LEVEL || 'info').toLowerCase()

// Only these produce a message; a webhook configured for "send me
// everything" would otherwise flood the channel with star/watch events.
const SUPPORTED = new Set(['push', 'workflow_run', 'release', 'create', 'ping'])

/** Deliveries already handled. GitHub retries on any non-2xx. */
const seenDeliveries = new Set()
const SEEN_MAX = 5000

/** Serialises Discord posts so a burst cannot trip the 30/min rate limit. */
let sending = Promise.resolve()
let lastSentAt = 0
const MIN_GAP_MS = 250

function log(level, msg, extra) {
  if (LOG_LEVEL === 'silent') return
  const line = { ts: new Date().toISOString(), level, msg, ...(extra || {}) }
  process.stdout.write(JSON.stringify(line) + '\n')
}

/** Constant-time compare so a wrong secret cannot be found byte by byte. */
function verifySignature(rawBody, signature) {
  if (!SECRET) return { ok: false, reason: 'no secret configured' }
  if (!signature || !signature.startsWith('sha256=')) {
    return { ok: false, reason: 'missing sha256 signature' }
  }
  const expected =
    'sha256=' +
    crypto.createHmac('sha256', SECRET).update(rawBody).digest('hex')
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(signature, 'utf8')
  if (a.length !== b.length) return { ok: false, reason: 'signature mismatch' }
  if (!crypto.timingSafeEqual(a, b)) return { ok: false, reason: 'signature mismatch' }
  return { ok: true }
}

function rememberDelivery(id) {
  if (!id) return true
  if (seenDeliveries.has(id)) return false
  seenDeliveries.add(id)
  if (seenDeliveries.size > SEEN_MAX) {
    // Cheap FIFO eviction; Set preserves insertion order.
    const oldest = seenDeliveries.values().next().value
    seenDeliveries.delete(oldest)
  }
  return true
}

/** Send embeds to Discord, spaced so a burst stays under the rate limit. */
async function sendEmbeds(embeds) {
  if (!WEBHOOK_URL) throw new Error('DISCORD_WEBHOOK_URL is not set')
  const task = sending.then(async () => {
    const gap = Date.now() - lastSentAt
    if (gap < MIN_GAP_MS) {
      await new Promise((r) => setTimeout(r, MIN_GAP_MS - gap))
    }
    const res = await fetch(WEBHOOK_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ embeds }),
    })
    lastSentAt = Date.now()
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`discord ${res.status}: ${text.slice(0, 300)}`)
    }
    // Discord returns 204; drain so the socket can be reused.
    await res.arrayBuffer().catch(() => {})
  })
  // Keep the chain alive even if this task rejects.
  sending = task.then(
    () => undefined,
    () => undefined,
  )
  return task
}

function readBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > limitBytes) {
        reject(new Error('payload too large'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function json(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)

  if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
    return json(res, 200, {
      ok: true,
      configured: Boolean(WEBHOOK_URL && SECRET),
      seen: seenDeliveries.size,
    })
  }

  if (req.method !== 'POST' || url.pathname !== '/webhooks/github') {
    return json(res, 404, { ok: false, error: 'not found' })
  }

  let raw
  try {
    raw = await readBody(req, 5 * 1024 * 1024)
  } catch (err) {
    log('warn', 'body read failed', { err: String(err) })
    return json(res, 413, { ok: false, error: 'payload too large' })
  }

  const sig = verifySignature(raw, req.headers['x-hub-signature-256'])
  if (!sig.ok) {
    log('warn', 'signature rejected', { reason: sig.reason })
    // 401 tells GitHub the secret is wrong; it will not retry on 4xx.
    return json(res, 401, { ok: false, error: sig.reason })
  }

  const delivery = req.headers['x-github-delivery']
  if (!rememberDelivery(delivery)) {
    log('info', 'duplicate delivery ignored', { delivery })
    return json(res, 200, { ok: true, duplicate: true })
  }

  const event = req.headers['x-github-event'] || 'unknown'
  if (!SUPPORTED.has(event)) {
    log('info', 'event ignored', { event, delivery })
    return json(res, 200, { ok: true, ignored: event })
  }

  let payload
  try {
    payload = JSON.parse(raw)
  } catch (err) {
    log('warn', 'bad json', { delivery })
    return json(res, 400, { ok: false, error: 'invalid json' })
  }

  let embeds
  try {
    embeds = embedsFor(event, payload)
  } catch (err) {
    log('error', 'formatter failed', { event, err: String(err) })
    return json(res, 500, { ok: false, error: 'formatter failed' })
  }

  if (!embeds.length) {
    return json(res, 200, { ok: true, skipped: true })
  }

  try {
    await sendEmbeds(embeds)
    log('info', 'posted', { event, delivery, count: embeds.length })
    return json(res, 200, { ok: true })
  } catch (err) {
    log('error', 'discord post failed', { event, err: String(err) })
    // 502 makes GitHub retry, and the dedup set will drop the replay.
    return json(res, 502, { ok: false, error: 'discord post failed' })
  }
})

server.listen(PORT, '0.0.0.0', () => {
  log('info', 'listening', {
    port: PORT,
    webhook: Boolean(WEBHOOK_URL),
    secret: Boolean(SECRET),
  })
})