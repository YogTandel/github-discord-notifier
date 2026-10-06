'use strict'

/**
 * End-to-end: real HTTP server, real HMAC signature, real webhook payload.
 * Proves the full path rather than just the formatting functions.
 *
 * A stub stands in for Discord so the test asserts on the payload that would
 * actually have been sent, including the parts GitHub's own integration drops.
 */

const test = require('node:test')
const assert = require('node:assert')
const http = require('node:http')
const crypto = require('node:crypto')
const { spawn } = require('node:child_process')
const path = require('node:path')

const SECRET = 'test-secret-123'
const received = []

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port))
  })
}

function close(server) {
  return new Promise((resolve) => server.close(resolve))
}

test('signed webhook reaches Discord with the full commit body', async (t) => {
  // Stub Discord.
  const discord = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      received.push(JSON.parse(body))
      res.writeHead(204).end()
    })
  })
  const discordPort = await listen(discord)
  t.after(() => close(discord))

  // Notifier under test.
  const notifierPort = 20000 + Math.floor(Math.random() * 10000)
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
    env: {
      ...process.env,
      PORT: String(notifierPort),
      GITHUB_WEBHOOK_SECRET: SECRET,
      DISCORD_WEBHOOK_URL: `http://127.0.0.1:${discordPort}/webhook`,
      LOG_LEVEL: 'silent',
    },
    stdio: 'ignore',
  })
  t.after(() => child.kill())

  // Wait for it to bind.
  const base = `http://127.0.0.1:${notifierPort}`
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`${base}/health`)
      if (r.ok) break
    } catch {
      await new Promise((r) => setTimeout(r, 100))
    }
  }

  const health = await (await fetch(`${base}/health`)).json()
  assert.equal(health.ok, true)
  assert.equal(health.configured, true)

  const payload = {
    ref: 'refs/heads/main',
    before: 'a'.repeat(40),
    head: 'b'.repeat(40),
    repository: {
      full_name: 'clipwaveapp/clipwave-vps-api',
      html_url: 'https://github.com/clipwaveapp/clipwave-vps-api',
    },
    commits: [
      {
        id: 'b'.repeat(40),
        message:
          'fix(valorant): bind match to covering stream\n\n' +
          'Auto-clips stopped firing, or stamped a match onto a stream from\n' +
          'days earlier. Both came from one deadlock.\n\n' +
          'Stream rows are written without stream_start_time and only healed\n' +
          'when a clip is requested.',
        author: { name: 'YogTandel' },
        timestamp: '2026-10-05T10:00:00Z',
      },
    ],
  }
  const raw = JSON.stringify(payload)
  const sig =
    'sha256=' + crypto.createHmac('sha256', SECRET).update(raw).digest('hex')

  const res = await fetch(`${base}/webhooks/github`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-hub-signature-256': sig,
      'x-github-event': 'push',
      'x-github-delivery': 'delivery-e2e-1',
    },
    body: raw,
  })
  assert.equal(res.status, 200)

  // The stub receives asynchronously through the queue.
  for (let i = 0; i < 50 && received.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 100))
  }
  assert.equal(received.length, 1, 'discord should have received one message')

  const embed = received[0].embeds[0]
  assert.match(embed.description, /fix\(valorant\): bind match to covering stream/)
  assert.match(embed.description, /Auto-clips stopped firing/)
  assert.match(embed.description, /only healed\s+when a clip is requested/)
  assert.match(embed.footer.text, /clipwave-vps-api/)
})

test('a wrong signature is rejected and never reaches Discord', async (t) => {
  const discord = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      received.push(JSON.parse(body))
      res.writeHead(204).end()
    })
  })
  const discordPort = await listen(discord)
  t.after(() => close(discord))

  const before = received.length
  const notifierPort = 30000 + Math.floor(Math.random() * 10000)
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
    env: {
      ...process.env,
      PORT: String(notifierPort),
      GITHUB_WEBHOOK_SECRET: SECRET,
      DISCORD_WEBHOOK_URL: `http://127.0.0.1:${discordPort}/webhook`,
      LOG_LEVEL: 'silent',
    },
    stdio: 'ignore',
  })
  t.after(() => child.kill())

  const base = `http://127.0.0.1:${notifierPort}`
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`${base}/health`)).ok) break
    } catch {
      await new Promise((r) => setTimeout(r, 100))
    }
  }

  const res = await fetch(`${base}/webhooks/github`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-hub-signature-256': 'sha256=' + '0'.repeat(64),
      'x-github-event': 'push',
      'x-github-delivery': 'delivery-bad-1',
    },
    body: JSON.stringify({ ref: 'refs/heads/main' }),
  })
  assert.equal(res.status, 401)
  await new Promise((r) => setTimeout(r, 300))
  assert.equal(received.length, before, 'nothing should have reached Discord')
})