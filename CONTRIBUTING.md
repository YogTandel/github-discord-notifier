# Contributing

Thanks for the interest. This is a small Worker; the bar is "boring and
verifiable".

## Setup

Node 22+ and npm.

```bash
npm ci
npm run dev        # Worker on http://localhost:8787
```

Secrets for local runs go in `.dev.vars` at the repo root. Wrangler loads it
automatically and it is gitignored, so nothing real is ever committed:

```bash
GITHUB_WEBHOOK_SECRET=dev-secret
DISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/...
```

Exporting the same two variables in the shell works too and takes precedence.

## Before opening a pull request

```bash
npm run typecheck
npm test
```

Both must be clean. `npx wrangler deploy --dry-run` (what CI runs) must also
bundle; that is the check that the Worker still builds for Cloudflare.

## What a change has to respect

- **Signature verification stays constant-time.** Use Web Crypto verification;
  do not compare hex digests with `===`.
- **A delivery is marked handled only after Discord accepts it.** Anything that
  marks earlier turns GitHub's retry into a dropped message.
- **Clip before Discord truncates.** Description 4096, field value 1024, total
  6000; headers (subject, sha, author) are reserved before bodies shrink.
- **Payload fields are optional.** GitHub varies them per event and repository
  state; a missing field degrades, never throws.
- **No runtime dependencies.** The Worker bundles with zero npm runtime code;
  keep it that way unless there is a concrete reason.

Tests for new behaviour belong next to the existing ones in `test/` and run
against the real handler with a stubbed Discord and cache — no network.

## Deploying your own copy

Fork, then follow the README. Remove `name` from `wrangler.jsonc` or set your
own, since two Workers cannot share a name in one account.
