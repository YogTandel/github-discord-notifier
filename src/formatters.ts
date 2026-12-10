/**
 * Discord embed construction for GitHub webhook events.
 *
 * GitHub's own Discord integration renders only a commit subject, truncated,
 * and nothing at all for an Action or a release beyond its title. Everything
 * here exists to put the full body in the message instead.
 *
 * Layout follows GitHub's own event cards: the repository is the author row,
 * the headline is the (linked) title, the body is the description, and a
 * three-up inline field row holds branch / commit / trigger. The footer names
 * who acted, so the repository is stated once instead of three times.
 *
 * Discord's limits are hard and silently truncate server-side, so every
 * string that reaches the payload is clipped here instead:
 *   title 256   description 4096   field name 256   field value 1024   total 6000
 */

import type {
  Commit,
  DiscordEmbed,
  DiscordField,
  Repository,
  WebhookPayload,
} from './types'

// Total ceiling for one message across all embeds.
export const TOTAL_LIMIT = 6000
export const DESCRIPTION_LIMIT = 4096
export const FIELD_VALUE_LIMIT = 1024
export const FIELD_NAME_LIMIT = 256
export const TITLE_LIMIT = 256

/** Clip to `max`, marking that something was removed. */
export function clip(text: unknown, max: number): string {
  const s = String(text == null ? '' : text)
  if (s.length <= max) return s
  return s.slice(0, Math.max(0, max - 1)).trimEnd() + '…'
}

/** Discord renders at most 2 000 characters inside an embed code block. */
export const BLOCK_LIMIT = 1900

export function codeBlock(body: unknown, max = BLOCK_LIMIT): string {
  const s = clip(body, max)
  if (!s) return ''
  return '```\n' + s + '\n```'
}

// A single commit gets nearly the whole Discord budget; a ten-commit push
// still shows a useful amount of each. The floor stops a pathological push
// from clipping every body to nothing.
export const MIN_COMMIT_BODY = 300

/**
 * Build the description for a push, sharing what is left of the Discord
 * description budget evenly between the commits.
 *
 * Headers (subject, sha, author) are reserved first because they identify
 * each commit and must never be the thing that gets cut. Whatever remains is
 * divided equally, so one commit keeps almost all of the 4096 characters
 * instead of being clipped to a fixed 900 while most of the budget went
 * unused.
 */
export function commitDescription(
  commits: Commit[],
  repo?: Repository,
): string {
  if (!commits.length) return '_No commits in this push._'

  const base = repo?.html_url ? String(repo.html_url).replace(/\/+$/, '') : ''

  const entries = commits.map((c) => {
    const { subject, body } = splitMessage(c.message)
    const author = c.author?.name || 'unknown'
    const link = base && c.id ? `${base}/commit/${c.id}` : ''
    const title = subject || '_(no subject)_'
    const sha = shortSha(c.id)
    const head = link
      ? `**[${title}](${link})**\n[\`${sha}\`](${link}) · ${author}`
      : `**${title}**\n\`${sha}\` · ${author}`
    return { header: head, body: String(body || '').trim() }
  })

  // Two newlines between blocks, plus one after each header.
  const fixed = entries.reduce(
    (n, e) => n + e.header.length + 2,
    2 * (entries.length - 1),
  )
  const remaining = Math.max(0, DESCRIPTION_LIMIT - fixed)
  const share = Math.max(MIN_COMMIT_BODY, Math.floor(remaining / entries.length))

  const blocks = entries.map((e) =>
    e.body ? `${e.header}\n${clip(e.body, share)}` : e.header,
  )
  return clip(blocks.join('\n\n'), DESCRIPTION_LIMIT)
}

/**
 * Split "subject\n\nbody" the way git does: the subject is everything up to
 * the first blank line. GitHub's webhook already separates them, but a hand
 * written payload may not, so parse defensively.
 */
export function splitMessage(message: unknown): { subject: string; body: string } {
  const raw = String(message || '').replace(/\r\n/g, '\n')
  const idx = raw.indexOf('\n\n')
  if (idx === -1) {
    return { subject: raw.trim(), body: '' }
  }
  return {
    subject: raw.slice(0, idx).trim(),
    body: raw.slice(idx + 2).trim(),
  }
}

export function shortSha(sha: unknown): string {
  return String(sha || '').slice(0, 7)
}

/** GitHub's own palette, so the sidebar matches the event's meaning. */
export const COLOURS = {
  push: 0x2f81f7, // accent blue
  force_push: 0xcf222e, // danger red
  workflow: 0x2da44e, // open green
  workflow_failed: 0xcf222e,
  workflow_cancelled: 0xd4a72c,
  workflow_pending: 0x6e7681, // muted grey
  release: 0x8250df, // done purple
  tag: 0x8250df,
  generic: 0x6e7681,
} as const

/** Repository identity row; GitHub serves avatars at this stable URL. */
function repoAuthor(repo?: Repository): DiscordEmbed['author'] {
  const full = repo?.full_name || 'unknown'
  const owner = full.split('/')[0] || full
  return {
    name: clip(full, TITLE_LIMIT),
    url: repo?.html_url || undefined,
    icon_url: `https://github.com/${encodeURIComponent(owner)}.png?size=64`,
  }
}

function fieldsLimit(fields: Array<DiscordField | null>): DiscordField[] {
  return fields
    .filter((f): f is DiscordField => Boolean(f))
    .map((f) => ({
      name: clip(f.name, FIELD_NAME_LIMIT),
      value: clip(f.value, FIELD_VALUE_LIMIT) || ' ',
      inline: Boolean(f.inline),
    }))
}

function finalise(embed: DiscordEmbed, used = 0): DiscordEmbed | null {
  let e = embed
  const remaining = TOTAL_LIMIT - used
  if (remaining <= 0) return null
  if (e.description && e.description.length > remaining) {
    e = { ...e, description: clip(e.description, remaining) }
  }
  return e
}

/** Footer names the actor; the repository is already the author row. */
function actorFooter(
  payload: WebhookPayload,
  fallback: string,
  extra?: string,
): { text: string } | undefined {
  const login = payload.sender?.login
  const text = [login || fallback, extra].filter(Boolean).join(' · ')
  return text ? { text: clip(text, 2048) } : undefined
}

/* ------------------------------------------------------------------ push */

export function pushEmbed(payload: WebhookPayload): DiscordEmbed {
  const repo = payload.repository
  const full = repo?.full_name || 'unknown'
  const ref = payload.ref || ''
  const branch = ref.replace(/^refs\/heads\//, '')
  const isTag = ref.startsWith('refs/tags/')
  const commits = payload.commits || []
  const forced = Boolean(payload.forced)

  const head = commits.length ? commits[commits.length - 1] : null
  const before = payload.before || ''
  // An all-zero `before` means a new branch, not a sha that happens to end in 0.
  const newBranch = !before || /^0+$/.test(before)
  const base = newBranch ? '' : shortSha(before)
  const range =
    base && head
      ? `\`${base}…${shortSha(head.id)}\``
      : head
        ? `\`${shortSha(head.id)}\``
        : '—'

  const header = isTag
    ? `New tag \`${ref.replace('refs/tags/', '')}\``
    : forced
      ? `⚠️ Force-pushed \`${branch}\``
      : `**${commits.length}** new ${commits.length === 1 ? 'commit' : 'commits'} on \`${branch}\``

  // GitHub's compare route needs three ASCII dots; the display uses an ellipsis.
  const compare =
    payload.compare ||
    (!repo?.html_url
      ? ''
      : newBranch || !payload.head
        ? `${repo.html_url}/commits/${isTag ? ref.replace(/^refs\/tags\//, '') : branch}`
        : `${repo.html_url}/compare/${before}...${payload.head}`)

  return finalise({
    author: repoAuthor(repo),
    title: clip(header, TITLE_LIMIT),
    url: compare || repo?.html_url || undefined,
    description: commitDescription(commits, repo),
    color: forced ? COLOURS.force_push : isTag ? COLOURS.tag : COLOURS.push,
    footer: actorFooter(payload, full, range),
    timestamp: head?.timestamp || undefined,
  })!
}

/* ------------------------------------------------------- workflow (Action) */

function workflowVerb(conclusion: string): string {
  switch (conclusion) {
    case 'success':
      return 'succeeded'
    case 'failure':
      return 'failed'
    case 'cancelled':
      return 'was cancelled'
    case 'timed_out':
      return 'timed out'
    case 'skipped':
      return 'was skipped'
    case 'in_progress':
      return 'is running'
    case 'queued':
      return 'is queued'
    case 'waiting':
      return 'is waiting'
    case 'requested':
      return 'was requested'
    default:
      return `is ${conclusion}`
  }
}

/** Pending states get a compact card: the push card right above already
 *  states the branch and commit, so repeating them adds noise, not detail. */
export function workflowEmbed(payload: WebhookPayload): DiscordEmbed {
  const run = payload.workflow_run || {}
  const repo = payload.repository
  const name = run.name || 'Workflow'
  const conclusion = run.conclusion || run.status || 'unknown'
  const completed = Boolean(run.conclusion)

  const colour =
    conclusion === 'success'
      ? COLOURS.workflow
      : conclusion === 'failure' || conclusion === 'timed_out'
        ? COLOURS.workflow_failed
        : conclusion === 'cancelled'
          ? COLOURS.workflow_cancelled
          : COLOURS.workflow_pending

  const headSha = shortSha(run.head_commit?.id || run.head_sha)
  const base = repo?.html_url ? String(repo.html_url).replace(/\/+$/, '') : ''
  const commitLink = base && headSha ? `${base}/commit/${headSha}` : ''
  const subject = run.head_commit?.message
    ? splitMessage(run.head_commit.message).subject
    : ''

  return finalise({
    author: repoAuthor(repo),
    title: clip(`**${name}** ${workflowVerb(conclusion)}`, TITLE_LIMIT),
    url: run.html_url,
    description: subject ? clip(subject, DESCRIPTION_LIMIT) : undefined,
    color: colour,
    fields: completed
      ? fieldsLimit([
          { name: 'Branch', value: `\`${run.head_branch || '—'}\``, inline: true },
          {
            name: 'Commit',
            value: commitLink ? `[\`${headSha}\`](${commitLink})` : `\`${headSha || '—'}\``,
            inline: true,
          },
          { name: 'Trigger', value: run.event || 'event', inline: true },
          conclusion === 'failure' || conclusion === 'timed_out'
            ? {
                name: 'Logs',
                value: run.html_url ? `[Open run](${run.html_url})` : '—',
                inline: true,
              }
            : null,
        ])
      : undefined,
    footer: { text: clip(`Triggered by ${run.actor?.login || 'github'}`, 2048) },
    timestamp: run.run_started_at || run.updated_at || run.created_at || undefined,
  })!
}

/* --------------------------------------------------------------- release */

export function releaseEmbed(payload: WebhookPayload): DiscordEmbed {
  const rel = payload.release || {}
  const repo = payload.repository
  const full = repo?.full_name || 'unknown'
  const action = rel.draft ? 'drafted' : rel.prerelease ? 'pre-published' : 'published'
  const name = rel.name || rel.tag_name || 'Release'
  const author = rel.author?.login || full

  return finalise({
    author: repoAuthor(repo),
    title: clip(`**${name}** ${action}`, TITLE_LIMIT),
    url: rel.html_url,
    color: COLOURS.release,
    description: clip(
      String(rel.body || '').trim() || '_No release notes._',
      DESCRIPTION_LIMIT,
    ),
    fields: fieldsLimit([
      { name: 'Tag', value: `\`${rel.tag_name || '—'}\``, inline: true },
      { name: 'Author', value: author, inline: true },
      rel.target_commitish
        ? { name: 'Target', value: `\`${shortSha(rel.target_commitish)}\``, inline: true }
        : null,
    ]),
    footer: { text: clip(author, 2048) },
    timestamp: rel.published_at || rel.created_at || undefined,
  })!
}

/* ------------------------------------------------------------------- tag */

export function createEmbed(payload: WebhookPayload): DiscordEmbed | null {
  const ref = payload.ref || ''
  if (!ref.startsWith('refs/tags/')) return null
  const repo = payload.repository
  const full = repo?.full_name || 'unknown'
  return finalise({
    author: repoAuthor(repo),
    title: clip(`New tag \`${ref.replace('refs/tags/', '')}\``, TITLE_LIMIT),
    color: COLOURS.tag,
    fields: fieldsLimit([
      { name: 'Creator', value: payload.sender?.login || '—', inline: true },
    ]),
    footer: actorFooter(payload, full),
  })
}

/* --------------------------------------------------------------- routing */

/** Map one webhook payload to the embeds it should produce. */
export function embedsFor(event: string, payload: WebhookPayload): DiscordEmbed[] {
  switch (event) {
    case 'push':
      return [pushEmbed(payload)]
    case 'workflow_run':
      return [workflowEmbed(payload)]
    case 'release':
      return [releaseEmbed(payload)]
    case 'create':
      return [createEmbed(payload)].filter(
        (e): e is DiscordEmbed => e !== null,
      )
    case 'ping':
      return [
        {
          title: '✅ Webhook connected',
          description: 'This service will post **full** commit, Action and release details.',
          color: COLOURS.workflow,
        },
      ]
    default:
      return []
  }
}
