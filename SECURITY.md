# Security policy

## What this service handles

- One GitHub webhook endpoint (`POST /webhooks/github`) and a health check.
- `GITHUB_WEBHOOK_SECRET` and `DISCORD_WEBHOOK_URL` as Cloudflare secrets. They
  are never logged, returned by `/health`, or written to the response.
- Delivery ids in the Cloudflare edge cache for up to 6 hours, so a GitHub retry
  is not posted twice. No payloads, commit bodies or Discord content are stored.

## Reporting a vulnerability

Use GitHub's private reporting: **Security → Report a vulnerability** on this
repository. Do not open a public issue for anything that could expose a webhook
URL, forge a signed delivery, or bypass signature verification.

Please include reproduction steps and the affected route. You can expect an
acknowledgement within a few days.

## Operational notes

- A leaked Discord webhook URL is a Discord credential: delete the webhook in
  Discord (Server Settings → Integrations) rather than only rotating the Worker.
- A leaked webhook secret only lets someone post to this endpoint; rotate it
  with `npx wrangler secret put GITHUB_WEBHOOK_SECRET` and update the GitHub
  webhook to match.
- Cloudflare's `1015` block page means the egress IP is throttled, not that the
  request was forged. It is not a security event.
