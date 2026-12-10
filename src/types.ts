/**
 * The slice of GitHub's webhook payloads this notifier reads, plus the two
 * Discord shapes it emits. Every field is optional: GitHub varies its payload
 * per event and per repository state, and a missing field must degrade, not
 * throw.
 */

export interface Actor {
  login?: string
}

export interface Repository {
  full_name?: string
  html_url?: string
}

export interface Commit {
  id?: string
  message?: string
  timestamp?: string
  author?: { name?: string }
}

export interface WorkflowRun {
  name?: string
  status?: string
  conclusion?: string | null
  event?: string
  head_branch?: string | null
  head_sha?: string
  head_commit?: { id?: string; message?: string }
  html_url?: string
  actor?: Actor
  run_started_at?: string
  updated_at?: string
  created_at?: string
}

export interface Release {
  name?: string | null
  tag_name?: string
  body?: string | null
  draft?: boolean
  prerelease?: boolean
  html_url?: string
  author?: Actor
  target_commitish?: string
  published_at?: string | null
  created_at?: string
}

export interface WebhookPayload {
  action?: string
  ref?: string
  before?: string
  head?: string
  forced?: boolean
  compare?: string
  repository?: Repository
  sender?: Actor
  commits?: Commit[]
  workflow_run?: WorkflowRun
  release?: Release
}

export interface DiscordField {
  name: string
  value: string
  inline: boolean
}

export interface DiscordEmbed {
  author?: { name: string; url?: string; icon_url?: string }
  title?: string
  url?: string
  description?: string
  color?: number
  fields?: DiscordField[]
  footer?: { text: string }
  timestamp?: string
}

export interface Env {
  DISCORD_WEBHOOK_URL: string
  GITHUB_WEBHOOK_SECRET: string
  LOG_LEVEL?: string
}
