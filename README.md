> GitHub's own Discord integration renders a commit **subject only**, truncated
> mid-sentence, and reduces an Action or a release to its title. Its template is
> fixed and not extensible. This posts the full text of all three.

# GitHub → Discord notifier

Full commit bodies, Action results and release notes in Discord.

| Event | GitHub's built-in integration | This |
|---|---|---|
| push | `fix(valorant): bind a match to the stream that …` — subject only | subject **and body**, every commit in the push |
| workflow_run | `Docker build success on main` — title only | name, conclusion, branch, commit, trigger, link to logs |
| release | `New release published: 0.6.26` — title only | name, tag, author, **and the full release notes** |

Zero runtime dependencies. Node 18+.

## Deploy to Render

**1. Create the Discord webhook**

Server Settings → Integrations → Webhooks → New Webhook. Copy the URL.

**2. Push this repo**

```bash
cd github-discord-notifier
git init && git add -A
git commit -m "feat: GitHub to Discord notifier with full commit, Action and release detail"
gh repo create YogTandel/github-discord-notifier --private --source=. --push
```

**3. Create the Render service**

Render blueprint deploys straight from `render.yaml`: New → Blueprint, pick the
repo. Set `DISCORD_WEBHOOK_URL` when prompted. `GITHUB_WEBHOOK_SECRET` is
generated for you — **copy the value**, GitHub needs the same one.

**4. Add the GitHub webhook**

Per repository: Settings → Webhooks → Add webhook

```
Payload URL:  https://<your-service>.onrender.com/webhooks/github
Content type: application/json
Secret:       <the generated GITHUB_WEBHOOK_SECRET>
Events:       push, workflow runs, releases
```

## Configure

| Variable | Required | Notes |
|---|---|---|
| `DISCORD_WEBHOOK_URL` | yes | from Discord |
| `GITHUB_WEBHOOK_SECRET` | yes | must match the GitHub webhook secret |
| `PORT` | no | Render sets this |
| `LOG_LEVEL` | no | `info` (default), `silent` |

## Behaviour worth knowing

- **Signature verification** is HMAC-SHA256 in constant time. An unsigned or
  wrongly signed request gets 401 and never reaches Discord.
- **Retries are deduplicated** by `X-GitHub-Delivery`. GitHub retries any
  non-2xx; a replay is dropped rather than posted twice.
- **Posts are serialised** with a 250 ms gap so a burst cannot trip Discord's
  30 messages/minute limit.
- **Discord limits are enforced here, not left to truncate silently** —
  description 4096, field value 1024, total 6000. A 20 kB commit body is
  clipped to 900 so it cannot crowd out the rest of the push.
- **Only `push`, `workflow_run`, `release`, `create` and `ping` produce
  messages.** A webhook set to "send me everything" will not flood the channel
  with stars and issues.

## Tests

```bash
npm test
```

16 tests: formatter limits and routing, plus two end-to-end tests that run the
real server against a stub Discord and assert a signed webhook delivers the
full commit body and a forged signature delivers nothing.

## Local

```bash
DISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/... \
GITHUB_WEBHOOK_SECRET=dev-secret \
npm start
```

Send a test:

```bash
BODY='{"ref":"refs/heads/main","repository":{"full_name":"x/y"},"commits":[{"id":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","message":"fix: thing\n\nWhy it broke and what changed.","author":{"name":"you"}}]}'
SIG=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac dev-secret | awk '{print $2}')
curl -s localhost:3000/webhooks/github \
  -H "content-type: application/json" \
  -H "x-hub-signature-256: sha256=$SIG" \
  -H "x-github-event: push" \
  -H "x-github-delivery: local-1" \
  -d "$BODY"
```