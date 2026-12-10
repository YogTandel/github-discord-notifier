import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import worker from '../src/worker'
import type { DiscordEmbed, Env } from '../src/types'

const SECRET = 'test-secret-123'
const env: Env = {
  DISCORD_WEBHOOK_URL: 'https://discord.example/api/webhooks/1/token',
  GITHUB_WEBHOOK_SECRET: SECRET,
  LOG_LEVEL: 'silent',
}

const CF_PAGE =
  '<!doctype html><html><head><title>Access denied | discord.com used Cloudflare to restrict access</title></head>' +
  '<body><span data-translate="error">Error</span> <span>1015</span>' +
  '<h2>You are being rate limited</h2><p>Your IP: 74.220.48.250</p>' +
  '<script>a={properties:{errorCode: 1015 }}</script></body></html>'

interface Post {
  url: string
  headers: Headers
  embeds: DiscordEmbed[]
}

let posts: Post[]
let reply: () => Response
let delivered: Set<string>

beforeEach(() => {
  posts = []
  delivered = new Set()
  reply = () => new Response(null, { status: 204 })

  vi.stubGlobal('caches', {
    default: {
      match: async (key: string) =>
        delivered.has(String(key)) ? new Response('delivered') : undefined,
      put: async (key: string) => {
        delivered.add(String(key))
      },
    },
  })

  vi.stubGlobal(
    'fetch',
    async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      posts.push({
        url,
        headers: new Headers(init?.headers),
        embeds: (JSON.parse(String(init?.body)) as { embeds: DiscordEmbed[] }).embeds,
      })
      return reply()
    },
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
})

async function sign(raw: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(SECRET),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(raw)))
  return 'sha256=' + [...mac].map((b) => b.toString(16).padStart(2, '0')).join('')
}

const PAYLOAD = {
  ref: 'refs/heads/main',
  before: 'a'.repeat(40),
  head: 'b'.repeat(40),
  sender: { login: 'YogTandel' },
  repository: {
    full_name: 'clipwaveapp/clipwave-vps-api',
    html_url: 'https://github.com/clipwaveapp/clipwave-vps-api',
  },
  commits: [
    {
      id: 'b'.repeat(40),
      message: 'fix(youtube): find live stream outside the first RSS candidates\n\nWhy it broke.',
      author: { name: 'YogTandel' },
      timestamp: '2026-12-10T04:00:00Z',
    },
  ],
}

async function webhook(
  delivery: string,
  options: { event?: string; signature?: string } = {},
): Promise<Request> {
  const raw = JSON.stringify(PAYLOAD)
  return new Request('https://notifier.example.com/webhooks/github', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-hub-signature-256': options.signature ?? (await sign(raw)),
      'x-github-event': options.event ?? 'push',
      'x-github-delivery': delivery,
    },
    body: raw,
  })
}

describe('webhook delivery', () => {
  it('posts the full commit body under a real signature', async () => {
    const res = await worker.fetch(await webhook('d-1'), env)
    expect(res.status).toBe(200)
    expect(posts).toHaveLength(1)
    expect(posts[0].url).toBe(env.DISCORD_WEBHOOK_URL)
    expect(posts[0].headers.get('user-agent')).toMatch(/^github-discord-notifier\//)
    const embed = posts[0].embeds[0]
    expect(embed.author?.name).toBe('clipwaveapp/clipwave-vps-api')
    expect(embed.description).toContain('fix(youtube): find live stream outside the first RSS candidates')
    expect(embed.description).toContain('Why it broke.')
  })

  it('never reaches Discord with a forged signature', async () => {
    const res = await worker.fetch(
      await webhook('d-2', { signature: 'sha256=' + '0'.repeat(64) }),
      env,
    )
    expect(res.status).toBe(401)
    expect(posts).toHaveLength(0)
  })

  it('drops a replay of a delivery that already posted', async () => {
    await worker.fetch(await webhook('d-3'), env)
    const again = await worker.fetch(await webhook('d-3'), env)
    expect(again.status).toBe(200)
    expect(await again.json()).toMatchObject({ duplicate: true })
    expect(posts).toHaveLength(1)
  })

  it('ignores events that are not supported', async () => {
    const res = await worker.fetch(await webhook('d-4', { event: 'star' }), env)
    expect(res.status).toBe(200)
    expect(posts).toHaveLength(0)
  })
})

describe('Discord failures', () => {
  it('retries Discord 429 after its own retry_after', async () => {
    let calls = 0
    reply = () => {
      calls++
      if (calls > 1) return new Response(null, { status: 204 })
      return new Response(JSON.stringify({ message: 'You are being rate limited.', retry_after: 0.15 }), {
        status: 429,
        headers: { 'content-type': 'application/json' },
      })
    }
    const res = await worker.fetch(await webhook('d-5'), env)
    expect(res.status).toBe(200)
    expect(posts).toHaveLength(2)
  })

  it("fails on Cloudflare's HTML 429 and leaves the delivery retryable", async () => {
    reply = () =>
      new Response(CF_PAGE, {
        status: 429,
        headers: { 'content-type': 'text/html', 'cf-ray': '9d66cbe959ea150f' },
      })
    const blocked = await worker.fetch(await webhook('d-6'), env)
    expect(blocked.status).toBe(502)

    // The block clears; GitHub's retry carries the same delivery id.
    reply = () => new Response(null, { status: 204 })
    const retried = await worker.fetch(await webhook('d-6'), env)
    expect(retried.status).toBe(200)
    expect(posts).toHaveLength(2)
  })
})

describe('health', () => {
  it('reports configuration without exposing secrets', async () => {
    const res = await worker.fetch(new Request('https://notifier.example.com/health'), env)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, configured: true })
  })
})
