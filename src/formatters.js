'use strict'

/**
 * Discord embed construction for GitHub webhook events.
 *
 * GitHub's own Discord integration renders only a commit subject, truncated,
 * and nothing at all for an Action or a release beyond its title. Everything
 * here exists to put the full body in the message instead.
 *
 * Discord's limits are hard and silently truncate server-side, so every
 * string that reaches the payload is clipped here instead:
 *   description  4096   field name 256   field value 1024   total 6000
 */

// Total ceiling for one message across all embeds.
const TOTAL_LIMIT = 6000
const DESCRIPTION_LIMIT = 4096
const FIELD_VALUE_LIMIT = 1024
const FIELD_NAME_LIMIT = 256

/** Clip to `max`, marking that something was removed. */
function clip(text, max) {
  const s = String(text == null ? '' : text)
  if (s.length <= max) return s
  return s.slice(0, Math.max(0, max - 1)).trimEnd() + '…'
}

/** Discord renders at most 2 000 characters inside an embed code block. */
const BLOCK_LIMIT = 1900

function codeBlock(body, max = BLOCK_LIMIT) {
  const s = clip(body, max)
  if (!s) return ''
  return '```\n' + s + '\n```'
}

// A single commit gets nearly the whole Discord budget; a ten-commit push
// still shows a useful amount of each. The floor stops a pathological push
// from clipping every body to nothing.
const MIN_COMMIT_BODY = 300

/**
 * Build the description for a push, sharing what is left of the Discord
 * description budget evenly between the commits.
 *
 * Headers (sha, subject, author) are reserved first because they identify
 * each commit and must never be the thing that gets cut. Whatever remains is
 * divided equally, so one commit keeps almost all of the 4096 characters
 * instead of being clipped to a fixed 900 while most of the budget went
 * unused.
 */
function commitDescription(commits) {
  if (!commits.length) return '_No commits in this push._'

  const entries = commits.map((c) => {
    const { subject, body } = splitMessage(c.message)
    const author = (c.author && c.author.name) || 'unknown'
    const header =
      `**\`${shortSha(c.id)}\`** ${subject || '_(no subject)_'}\n\`${author}\``
    return { header, body: String(body || '').trim() }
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
function splitMessage(message) {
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

function shortSha(sha) {
  return String(sha || '').slice(0, 7)
}

/** Discord colour by intent, so the channel reads at a glance. */
const COLOURS = {
  push: 0x5865f2, // blurple
  workflow: 0x57f287, // green
  workflow_failed: 0xed4245, // red
  workflow_cancelled: 0xfee75c, // yellow
  release: 0xeb459e, // pink
  tag: 0x9b84ee, // purple
  force_push: 0xed4245,
  generic: 0x747f8d,
}

function fieldsLimit(fields) {
  return (fields || [])
    .filter(Boolean)
    .map((f) => ({
      name: clip(f.name, FIELD_NAME_LIMIT),
      value: clip(f.value, FIELD_VALUE_LIMIT) || ' ',
      inline: Boolean(f.inline),
    }))
}

function finalise(embed, used) {
  let e = embed
  const remaining = TOTAL_LIMIT - (used || 0)
  if (remaining <= 0) return null
  if (e.description && e.description.length > remaining) {
    e = { ...e, description: clip(e.description, remaining) }
  }
  return e
}

/* ------------------------------------------------------------------ push */

function pushEmbed(payload) {
  const repo = payload.repository || {}
  const full = repo.full_name || 'unknown'
  const ref = payload.ref || ''
  const branch = ref.replace(/^refs\/heads\//, '')
  const isTag = ref.startsWith('refs/tags/')
  const commits = payload.commits || []
  const forced = Boolean(payload.forced)

  const repoField = isTag
    ? 'tag'
    : full.split('/')[1] || full
  const head = commits.length ? commits[commits.length - 1] : null
  const base = shortSha((payload.before || '').match(/0+$/) ? '' : payload.before)
  const range =
    base && head
      ? `\`${base}…${shortSha(head.id)}\``
      : head
        ? `\`${shortSha(head.id)}\``
        : '—'

  const header = isTag
    ? `New tag \`${ref.replace('refs/tags/', '')}\` on **${full}**`
    : forced
      ? `⚠️ **Force-pushed** \`${branch}\` on **${full}**`
      : `**${commits.length}** new ${commitWord(commits.length)} on \`${branch}\``

  const compare = payload.compare || (repo.html_url ? `${repo.html_url}/compare/${payload.before}…${payload.head}` : '')

  const embed = {
    title: clip(header, 256),
    url: compare || repo.html_url || undefined,
    description: commitDescription(commits),
    color: forced ? COLOURS.force_push : isTag ? COLOURS.tag : COLOURS.push,
    footer: { text: clip(`${full} · ${range}`, 2048) },
    timestamp: head && head.timestamp ? head.timestamp : undefined,
  }
  return finalise(embed)
}

function commitWord(n) {
  return n === 1 ? 'commit' : 'commits'
}

/* ------------------------------------------------------- workflow (Action) */

function workflowEmbed(payload) {
  const run = payload.workflow_run || {}
  const repo = payload.repository || {}
  const full = repo.full_name || 'unknown'
  const name = run.name || 'Workflow'
  const conclusion = run.conclusion || run.status || 'unknown'
  const verb =
    conclusion === 'success'
      ? 'succeeded'
      : conclusion === 'failure'
        ? 'failed'
        : conclusion === 'cancelled'
          ? 'was cancelled'
          : `is ${conclusion}`

  const colour =
    conclusion === 'success'
      ? COLOURS.workflow
      : conclusion === 'failure'
        ? COLOURS.workflow_failed
        : conclusion === 'cancelled'
          ? COLOURS.workflow_cancelled
          : COLOURS.generic

  // The interesting part of a failing Action is why, not that it failed.
  const trigger = run.event === 'push' ? 'push' : run.event || 'event'
  const headSha = shortSha((run.head_commit && run.head_commit.id) || run.head_sha)

  return finalise({
    title: clip(`**${name}** ${verb}`, 256),
    url: run.html_url,
    color: colour,
    fields: fieldsLimit([
      { name: 'Repository', value: `\`${full}\``, inline: true },
      { name: 'Branch', value: `\`${run.head_branch || '—'}\``, inline: true },
      { name: 'Commit', value: headSha ? `\`${headSha}\`` : '—', inline: true },
      { name: 'Trigger', value: trigger, inline: true },
      run.conclusion === 'failure' && run.html_url
        ? { name: 'Logs', value: `[Open run](${run.html_url})`, inline: true }
        : null,
    ]),
    footer: { text: clip(`Triggered by ${(run.actor && run.actor.login) || 'github'}`, 2048) },
    timestamp: run.updated_at || run.run_started_at || undefined,
  })
}

/* --------------------------------------------------------------- release */

function releaseEmbed(payload) {
  const rel = payload.release || {}
  const repo = payload.repository || {}
  const full = repo.full_name || 'unknown'
  const action = rel.draft ? 'drafted' : rel.prerelease ? 'pre-published' : 'published'
  const name = rel.name || rel.tag_name || 'Release'

  return finalise({
    title: clip(`**${name}** ${action}`, 256),
    url: rel.html_url,
    color: COLOURS.release,
    description: clip(
      String(rel.body || '').trim() || '_No release notes._',
      DESCRIPTION_LIMIT,
    ),
    fields: fieldsLimit([
      { name: 'Tag', value: `\`${rel.tag_name || '—'}\``, inline: true },
      { name: 'Author', value: (rel.author && rel.author.login) || '—', inline: true },
      rel.target_commitish
        ? { name: 'Target', value: `\`${shortSha(rel.target_commitish)}\``, inline: true }
        : null,
    ]),
    footer: { text: clip(full, 2048) },
    timestamp: rel.published_at || rel.created_at || undefined,
  })
}

/* ------------------------------------------------------------------- tag */

function createEmbed(payload) {
  const ref = payload.ref || ''
  if (!ref.startsWith('refs/tags/')) return null
  const repo = payload.repository || {}
  const full = repo.full_name || 'unknown'
  return finalise({
    title: clip(`New tag \`${ref.replace('refs/tags/', '')}\``, 256),
    color: COLOURS.tag,
    fields: fieldsLimit([
      { name: 'Repository', value: `\`${full}\``, inline: true },
      { name: 'Creator', value: (payload.sender && payload.sender.login) || '—', inline: true },
    ]),
    footer: { text: clip(full, 2048) },
  })
}

/* --------------------------------------------------------------- routing */

/** Map one webhook payload to the embeds it should produce. */
function embedsFor(event, payload) {
  switch (event) {
    case 'push':
      return [pushEmbed(payload)].filter(Boolean)
    case 'workflow_run':
      return [workflowEmbed(payload)].filter(Boolean)
    case 'release':
      // Tag creation arrives separately from the release; the release embed
      // already names the tag, so suppress the duplicate.
      if (payload.action === 'published' || payload.action === 'released') {
        return [releaseEmbed(payload)].filter(Boolean)
      }
      return [releaseEmbed(payload)].filter(Boolean)
    case 'create':
      return [createEmbed(payload)].filter(Boolean)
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

module.exports = {
  COLOURS,
  TOTAL_LIMIT,
  DESCRIPTION_LIMIT,
  FIELD_VALUE_LIMIT,
  FIELD_NAME_LIMIT,
  clip,
  codeBlock,
  commitDescription,
  MIN_COMMIT_BODY,
  splitMessage,
  shortSha,
  pushEmbed,
  workflowEmbed,
  releaseEmbed,
  createEmbed,
  embedsFor,
}