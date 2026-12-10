/**
 * GitHub -> Discord notifier, as a Cloudflare Worker.
 *
 * GitHub's own Discord integration renders a commit subject only, truncated,
 * and reduces an Action or a release to its title. This posts the full text
 * of all three instead, and stays inside Discord's hard payload limits.
 */

import { embedsFor } from './formatters'
import type { DiscordEmbed, Env, WebhookPayload } from './types'

const MAX_BODY_BYTES = 5 * 1024 * 1024
const MIN_GAP_MS = 400 // Discord's webhook bucket allows 5 requests / 2 s.
const RETRY_BUDGET_MS = 5000 // GitHub abandons a delivery after 10 s.
const MAX_ATTEMPTS = 3
const SEEN_TTL_SECONDS = 6 * 60 * 60
const USER_AGENT =
  'github-discord-notifier/2.0 (+https://github.com/YogTandel/github-discord-notifier)'

// Only these produce a message; a webhook configured for "send me
// everything" would otherwise flood the channel with star/watch events.
const SUPPORTED = new Set(['push', 'workflow_run', 'release', 'create', 'ping'])

/**
 * Posts run one at a time inside an isolate and each delivery is claimed
 * while it is being handled. Neither is global: Cloudflare may serve the same
 * webhook from several isolates at once, so a real 429 is retried rather than
 * assumed away, and delivery dedupe relies on the edge cache.
 */
let sending: Promise<void> = Promise.resolve()
let lastSentAt = 0
const inFlight = new Set<string>()

function log(
  env: Env,
  level: 'info' | 'warn' | 'error',
  msg: string,
  extra?: Record<string, unknown>,
): void {
  if ((env.LOG_LEVEL || 'info').toLowerCase() === 'silent') return
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...extra }))
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  return bytes
}

/**
 * `crypto.subtle.verify` compares the HMAC for us and is constant-time, so a
 * wrong secret cannot be recovered byte by byte. Returns the rejection reason
 * or null when the delivery is authentic.
 */
async function signatureRejection(
  secret: string,
  body: ArrayBuffer,
  header: string | null,
): Promise<string | null> {
  if (!secret) return 'no secret configured'
  if (!header || !header.startsWith('sha256=')) return 'missing sha256 signature'
  const hex = header.slice('sha256='.length)
  if (!/^[0-9a-f]{64}$/i.test(hex)) return 'malformed sha256 signature'
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  )
  const matches = await crypto.subtle.verify('HMAC', key, hexToBytes(hex), body)
  return matches ? null : 'signature mismatch'
}

/* ------------------------------------------------------------- deduplication */

function deliveryKey(request: Request, delivery: string): string {
  return new URL(`/__deliveries/${encodeURIComponent(delivery)}`, request.url).toString()
}

/** GitHub retries any non-2xx, and those retries land on the same colo. The
 *  edge cache is per-colo, which is enough to stop the common double post. */
async function wasDelivered(request: Request, delivery: string): Promise<boolean> {
  if (!delivery) return false
  return Boolean(await caches.default.match(deliveryKey(request, delivery)))
}

/** Only called once the message reached Discord, so a failed post stays
 *  retryable instead of being swallowed by its own retry. */
async function markDelivered(request: Request, delivery: string): Promise<void> {
  if (!delivery) return
  await caches.default.put(
    deliveryKey(request, delivery),
    new Response('delivered', {
      headers: { 'cache-control': `max-age=${SEEN_TTL_SECONDS}` },
    }),
  )
}

/* ------------------------------------------------------------------- Discord */

/** Discord answers a real rate limit with `retry_after` seconds, as both a
 *  JSON field and a Retry-After header. */
function retryDelayMs(res: Response, body: string): number | null {
  const fromHeader = Number(res.headers.get('retry-after'))
  if (Number.isFinite(fromHeader) && fromHeader >= 0) return fromHeader * 1000
  try {
    const parsed: unknown = JSON.parse(body)
    if (parsed && typeof parsed === 'object' && 'retry_after' in parsed) {
      const raw = parsed.retry_after
      const seconds = Number(raw)
      if ((typeof raw === 'number' || typeof raw === 'string') && Number.isFinite(seconds) && seconds >= 0) {
        return seconds * 1000
      }
    }
  } catch {
    // No JSON body: no usable delay.
  }
  return null
}

/** discord.com answers with JSON; HTML only ever comes from Cloudflare's
 *  block page, which says the *egress IP* is throttled, not this webhook. */
function cloudflareBlock(res: Response, body: string): { code: string | null; ray: string | null } | null {
  if (!/^\s*<(!doctype|html)/i.test(body)) return null
  const code =
    (body.match(/errorCode:\s*(\d{3,4})/i) || body.match(/<span>\s*(10\d{2})\s*<\/span>/) || [])[1] || null
  const ray = res.headers.get('cf-ray') || (body.match(/Ray ID:\s*([0-9a-f]+)/i) || [])[1] || null
  return { code, ray }
}

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  setTimeout(resolve, Math.max(0, ms))
  return promise
}

/**
 * Send embeds to Discord, spaced so a burst stays under the rate limit, and
 * retry the two answers that actually recover (Discord's own 429 and a
 * transient 5xx). Cloudflare's HTML block page cannot: it names the outbound
 * IP, so it is reported instead of retried.
 */
async function sendEmbeds(env: Env, embeds: DiscordEmbed[]): Promise<void> {
  if (!env.DISCORD_WEBHOOK_URL) throw new Error('DISCORD_WEBHOOK_URL is not set')
  const task = sending.then(async () => {
    const deadline = Date.now() + RETRY_BUDGET_MS
    for (let attempt = 1; ; attempt++) {
      const gap = Date.now() - lastSentAt
      if (gap < MIN_GAP_MS) await sleep(MIN_GAP_MS - gap)
      lastSentAt = Date.now()

      const res = await fetch(env.DISCORD_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': USER_AGENT },
        body: JSON.stringify({ embeds }),
      })
      const body = await res.text().catch(() => '')
      if (res.ok) return

      const blocked = cloudflareBlock(res, body)
      if (blocked) {
        throw new Error(
          `cloudflare ${blocked.code || 'block'}${blocked.ray ? ` (ray ${blocked.ray})` : ''}: ` +
            'discord.com rejects this worker\'s outbound IP, so every post fails until the ' +
            'service runs on another network - see README',
        )
      }

      const wait =
        res.status === 429
          ? retryDelayMs(res, body)
          : res.status >= 500
            ? 500 * 2 ** (attempt - 1)
            : null
      const exhausted = wait === null || attempt >= MAX_ATTEMPTS || Date.now() + wait > deadline
      if (exhausted) {
        throw new Error(`discord ${res.status}: ${body.slice(0, 300) || '(empty body)'}`)
      }
      log(env, 'warn', 'discord rate limited, retrying', {
        status: res.status,
        attempt,
        wait_ms: Math.round(wait),
      })
      await sleep(wait)
    }
  })
  // Keep the chain alive even if this task rejects.
  sending = task.then(
    () => undefined,
    () => undefined,
  )
  return task
}

/* -------------------------------------------------------------- webhook */

/**
 * Every field the formatters read is optional, so the only thing worth
 * checking at this boundary is that the body is a JSON object: a JSON array,
 * string or null is not a webhook payload.
 */
function parsedPayload(text: string): WebhookPayload | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  // The guard above establishes the object shape; the formatters tolerate the
  // individual fields being absent or of an unexpected type.
  return parsed as WebhookPayload
}

export async function handleWebhook(request: Request, env: Env): Promise<Response> {
  const raw = await request.arrayBuffer()
  if (raw.byteLength > MAX_BODY_BYTES) {
    log(env, 'warn', 'payload too large', { bytes: raw.byteLength })
    return json(413, { ok: false, error: 'payload too large' })
  }

  const rejection =
    raw.byteLength === 0
      ? 'empty body'
      : await signatureRejection(
          env.GITHUB_WEBHOOK_SECRET,
          raw,
          request.headers.get('x-hub-signature-256'),
        )
  if (rejection) {
    log(env, 'warn', 'signature rejected', { reason: rejection })
    // 401 tells GitHub the secret is wrong; it does not retry on 4xx.
    return json(401, { ok: false, error: rejection })
  }

  const delivery = request.headers.get('x-github-delivery') || ''
  if (delivery && (inFlight.has(delivery) || (await wasDelivered(request, delivery)))) {
    log(env, 'info', 'duplicate delivery ignored', { delivery })
    return json(200, { ok: true, duplicate: true })
  }

  if (delivery) inFlight.add(delivery)
  try {
    const event = request.headers.get('x-github-event') || 'unknown'
    if (!SUPPORTED.has(event)) {
      log(env, 'info', 'event ignored', { event, delivery })
      return json(200, { ok: true, ignored: event })
    }

    const payload = parsedPayload(new TextDecoder().decode(raw))
    if (!payload) {
      log(env, 'warn', 'bad json', { delivery })
      return json(400, { ok: false, error: 'invalid json' })
    }

    let embeds: DiscordEmbed[]
    try {
      embeds = embedsFor(event, payload)
    } catch (err) {
      log(env, 'error', 'formatter failed', { event, err: String(err) })
      return json(500, { ok: false, error: 'formatter failed' })
    }

    if (!embeds.length) return json(200, { ok: true, skipped: true })

    try {
      await sendEmbeds(env, embeds)
    } catch (err) {
      // Leave the delivery unmarked: GitHub's retry must be able to post it,
      // which matters most when Cloudflare has throttled the network for a while.
      log(env, 'error', 'discord post failed', { event, err: String(err) })
      return json(502, { ok: false, error: 'discord post failed' })
    }

    // A cache failure must not turn a posted message into a GitHub retry.
    await markDelivered(request, delivery).catch((err) =>
      log(env, 'warn', 'delivery not remembered', { err: String(err) }),
    )
    log(env, 'info', 'posted', { event, delivery, count: embeds.length })
    return json(200, { ok: true })
  } finally {
    if (delivery) inFlight.delete(delivery)
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/health')) {
      return json(200, {
        ok: true,
        configured: Boolean(env.DISCORD_WEBHOOK_URL && env.GITHUB_WEBHOOK_SECRET),
      })
    }
    if (request.method !== 'POST' || url.pathname !== '/webhooks/github') {
      return json(404, { ok: false, error: 'not found' })
    }
    return handleWebhook(request, env)
  },
} satisfies ExportedHandler<Env>
