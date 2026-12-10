> GitHub's own Discord integration renders a commit **subject only**, truncated
> mid-sentence, and reduces an Action or a release to its title. Its template is
> fixed and not extensible. This posts the full text of all three.

# GitHub → Discord notifier

[![ci](https://github.com/YogTandel/github-discord-notifier/actions/workflows/ci.yml/badge.svg)](https://github.com/YogTandel/github-discord-notifier/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Full commit bodies, Action results and release notes in Discord. A TypeScript
Cloudflare Worker: no server to keep awake, no runtime dependencies.

| Event | GitHub's built-in integration | This |
|---|---|---|
| push | `fix(valorant): bind a match to the stream that …` — subject only | subject **and body**, link per commit, every commit in the push |
| workflow_run | `Docker build success on main` — title only | name, conclusion, branch, commit, trigger, link to logs |
| release | `New release published: 0.6.26` — title only | name, tag, author, **and the full release notes** |

## Layout

Each message is a GitHub-style card: the repository is the **author row**, the
headline is the linked **title**, the body is the **description**, and a
three-up inline field row carries branch / commit / trigger. Colours follow
GitHub's palette, the footer names who acted, and the timestamp is Discord's
own relative time. Queue and in-progress Action cards stay compact (title plus
the commit subject) so a push does not produce four near-identical walls of
fields.

## Deploy to Cloudflare Workers

```bash
npm install

npx wrangler login
npx wrangler secret put DISCORD_WEBHOOK_URL      # Discord webhook URL
npx wrangler secret put GITHUB_WEBHOOK_SECRET    # any long random string

npm run deploy
```

`wrangler.jsonc` deploys `src/worker.ts` as `github-discord-notifier`. The
service is then at `https://github-discord-notifier.<your-subdomain>.workers.dev`.
Run `npm run dev` for the same Worker on `http://localhost:8787`.

## Add the GitHub webhook

Per repository: **Settings → Webhooks → Add webhook**.

| Field | Value |
|---|---|
| Payload URL | `https://github-discord-notifier.<subdomain>.workers.dev/webhooks/github` |
| Content type | `application/json` |
| Secret | the `GITHUB_WEBHOOK_SECRET` you set |
| SSL verification | Enable |
| Which events? | *Let me select individual events* → **Pushes**, **Workflow runs**, **Releases**. Deselect *Everything*, or stars and issues arrive too and are only ignored. |

Then **Add webhook**. GitHub sends a `ping` immediately: open the hook's
**Recent Deliveries** and the `ping` must be `200`. A `401` means the secret
does not match the Worker's; a `404` means the URL is wrong — the
`/webhooks/github` path is required, the bare host only answers `GET /health`.

## Configure

| Binding | Required | Notes |
|---|---|---|
| `DISCORD_WEBHOOK_URL` | yes | secret, from Discord |
| `GITHUB_WEBHOOK_SECRET` | yes | secret, must match the GitHub webhook secret |
| `LOG_LEVEL` | no | `wrangler.jsonc` var: `info` (default), `silent` |

## Behaviour worth knowing

- **Signature verification** uses Web Crypto HMAC-SHA256 verification, which is
  constant-time. An unsigned or wrongly signed request gets 401 and never
  reaches Discord.
- **Retries are deduplicated** by `X-GitHub-Delivery` through the edge cache,
  but only a delivery that actually posted is marked. A failed post stays open
  so GitHub's retry can still deliver it; a replay of a posted delivery is
  dropped. The cache is per-colo, which is where GitHub's retries land.
- **Posts run one at a time per isolate** with a 400 ms gap, inside Discord's
  5-requests-per-2-second webhook bucket. A real 429 is retried for its
  `retry_after` within a 5 s budget (GitHub abandons a delivery after 10 s).
  Isolates do not coordinate, so the retry path is the guarantee, not the gap.
- **Discord limits are enforced here, not left to truncate silently** —
  description 4096, field value 1024, total 6000. Commit headers (subject, sha,
  author) are reserved before any body is clipped, so a long push shrinks the
  bodies instead of losing the identity of a commit.
- **Only `push`, `workflow_run`, `release`, `create` and `ping` produce
  messages.** A webhook set to "send me everything" will not flood the channel.

## When Discord answers with an HTML 429

`cloudflare 1015` in the log is not a Discord rate limit. It is Cloudflare's
block page in front of `discord.com`, and it names the **outbound IP**: the
whole network behind that address is throttled, not this webhook. Shared
egress pools (PaaS NAT ranges, including Render's free instances) are the
usual cause, and posts keep failing regardless of volume.

The Worker reports the Cloudflare error code and Ray ID instead of retrying,
and leaves the delivery unmarked, so GitHub's retries post it once the block
clears. If it does not clear, the egress has to change: a Worker on another
account/zone or a host with its own address. Note that Cloudflare Workers
egress is not immune either — Discord has rate-limited Cloudflare's own ranges
before ([discord-api-docs#7137](https://github.com/discord/discord-api-docs/issues/7137)).

## Tests

```bash
npm test        # vitest
npm run typecheck
```

26 tests: embed limits and routing, plus the Worker's signature rejection,
replay suppression, Discord 429 retry and Cloudflare-block retry semantics —
run against the real handler with a stubbed Discord and cache.

## Local

```bash
DISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/... \
GITHUB_WEBHOOK_SECRET=dev-secret \
npm run dev
```

Send a test:

```bash
BODY='{"ref":"refs/heads/main","repository":{"full_name":"x/y"},"commits":[{"id":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","message":"fix: thing\n\nWhy it broke and what changed.","author":{"name":"you"}}]}'
SIG=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac dev-secret | awk '{print $2}')
curl -s localhost:8787/webhooks/github \
  -H "content-type: application/json" \
  -H "x-hub-signature-256: sha256=$SIG" \
  -H "x-github-event: push" \
  -H "x-github-delivery: local-1" \
  -d "$BODY"
```

## Contributing

Issues and pull requests are welcome. `CONTRIBUTING.md` lists the checks CI
runs (`npm run typecheck`, `npm test`, `wrangler deploy --dry-run`) and the four
rules a change has to respect: constant-time signature verification, mark a
delivery only after Discord accepts it, clip before Discord truncates, and
treat every payload field as optional.

## Security

Do not paste webhook URLs or secrets into issues. Report anything that could
expose credentials, forge a signed delivery or bypass verification privately
through **Security → Report a vulnerability**; see `SECURITY.md`.

## License

MIT © 2026 Yog Tandel — see [LICENSE](LICENSE).
