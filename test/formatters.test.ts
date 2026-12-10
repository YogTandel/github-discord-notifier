import { describe, expect, it } from 'vitest'

import {
  COLOURS,
  DESCRIPTION_LIMIT,
  FIELD_VALUE_LIMIT,
  MIN_COMMIT_BODY,
  TOTAL_LIMIT,
  clip,
  createEmbed,
  embedsFor,
  pushEmbed,
  releaseEmbed,
  splitMessage,
  workflowEmbed,
} from '../src/formatters'
import type { Commit, Repository } from '../src/types'

const REPO: Repository = {
  full_name: 'clipwaveapp/clipwave-vps-api',
  html_url: 'https://github.com/clipwaveapp/clipwave-vps-api',
}

describe('clip and splitMessage', () => {
  it('leaves short text alone and marks truncation', () => {
    expect(clip('short', 20)).toBe('short')
    const out = clip('x'.repeat(50), 10)
    expect(out.length).toBe(10)
    expect(out.endsWith('…')).toBe(true)
  })

  it('separates subject from body like git', () => {
    expect(splitMessage('fix: a\n\nwhy it broke\nmore')).toEqual({
      subject: 'fix: a',
      body: 'why it broke\nmore',
    })
    expect(splitMessage('fix: only subject')).toEqual({
      subject: 'fix: only subject',
      body: '',
    })
  })
})

describe('push embed', () => {
  it('carries the full commit body, not just the subject', () => {
    const e = pushEmbed({
      ref: 'refs/heads/main',
      before: 'a'.repeat(40),
      head: 'b'.repeat(40),
      repository: REPO,
      commits: [
        {
          id: 'a'.repeat(40),
          message:
            'fix(valorant): bind match to covering stream\n\nAuto-clips stopped firing.\n\nBoth came from one deadlock.',
          author: { name: 'YogTandel' },
          timestamp: '2026-10-05T10:00:00Z',
        },
      ],
    })
    expect(e.title).toMatch(/1\*\* new commit/)
    expect(e.description).toMatch(/fix\(valorant\): bind match to covering stream/)
    expect(e.description).toMatch(/Auto-clips stopped firing\./)
    expect(e.description).toMatch(/Both came from one deadlock\./)
    expect(e.description).toMatch(/YogTandel/)
    expect(e.description!.length).toBeLessThanOrEqual(DESCRIPTION_LIMIT)
    // GitHub's own card puts the repository in the author row.
    expect(e.author!.name).toBe(REPO.full_name)
    expect(e.author!.icon_url).toBe('https://github.com/clipwaveapp.png?size=64')
    expect(e.timestamp).toBe('2026-10-05T10:00:00Z')
  })

  it('handles several commits and links each one', () => {
    const e = pushEmbed({
      ref: 'refs/heads/main',
      repository: REPO,
      commits: [
        { id: 'a'.repeat(40), message: 'one\n\nbody one', author: { name: 'A' } },
        { id: 'b'.repeat(40), message: 'two\n\nbody two', author: { name: 'B' } },
      ],
    })
    expect(e.title).toMatch(/\*\*2\*\* new commits/)
    expect(e.description).toMatch(/body one/)
    expect(e.description).toMatch(/body two/)
    expect(e.description).toContain(`${REPO.html_url}/commit/${'a'.repeat(40)}`)
  })

  it('gives a single commit nearly the whole description budget', () => {
    // Regression: a fixed 900-char per-commit cap truncated a real commit body
    // mid-sentence while ~3200 characters of Discord's budget went unused.
    const body = Array.from({ length: 150 }, (_, i) => `line ${i} of the body`).join('\n')
    const e = pushEmbed({
      ref: 'refs/heads/main',
      repository: REPO,
      commits: [{ id: 'a'.repeat(40), message: 'subject here\n\n' + body, author: { name: 'A' } }],
    })
    expect(e.description!.length).toBeGreaterThan(900)
    expect(e.description).toMatch(/line 149 of the body/)
    expect(e.description!.includes('…')).toBe(false)
    expect(e.description!.length).toBeLessThanOrEqual(DESCRIPTION_LIMIT)
  })

  it('still shows a useful amount of each body in a many-commit push', () => {
    const commits: Commit[] = Array.from({ length: 8 }, (_, i) => ({
      id: String(i).repeat(40),
      message: `subject ${i}\n\n${'detail line\n'.repeat(200)}`,
      author: { name: `A${i}` },
    }))
    const e = pushEmbed({ ref: 'refs/heads/main', repository: REPO, commits })
    expect(e.description!.length).toBeLessThanOrEqual(DESCRIPTION_LIMIT)
    for (let i = 0; i < 8; i++) {
      expect(e.description).toContain(`subject ${i}`)
    }
  })

  it('never clips the headers', () => {
    // The sha, subject and author identify a commit, so the body budget is what
    // shrinks when space runs out - never the header itself.
    const commits: Commit[] = ['first', 'second', 'third'].map((s, i) => ({
      id: String(i + 1).repeat(40),
      message: `${s} subject\n\n${'body text\n'.repeat(400)}`,
      author: { name: `Author${i}` },
    }))
    const e = pushEmbed({ ref: 'refs/heads/main', repository: REPO, commits })
    commits.forEach((c, i) => {
      const subject = String(c.message).split('\n')[0]
      expect(e.description).toContain(String(i + 1).repeat(7))
      expect(e.description).toContain(subject)
      expect(e.description).toContain(`Author${i}`)
    })
  })

  it('flags a force push', () => {
    const e = pushEmbed({ ref: 'refs/heads/main', forced: true, repository: REPO, commits: [] })
    expect(e.title).toMatch(/Force-pushed/)
    expect(e.color).toBe(COLOURS.force_push)
  })

  it('cannot let an enormous body crowd out the others', () => {
    const e = pushEmbed({
      ref: 'refs/heads/main',
      repository: REPO,
      commits: [
        { id: 'a'.repeat(40), message: 'huge\n\n' + 'y'.repeat(20000), author: { name: 'A' } },
        { id: 'b'.repeat(40), message: 'small but important', author: { name: 'B' } },
      ],
    })
    expect(e.description!.length).toBeLessThanOrEqual(DESCRIPTION_LIMIT)
    expect(e.description).toContain('…')
    expect(e.description).toContain('small but important')
  })

  it('builds GitHub-valid links for new branches and tags', () => {
    const newBranch = pushEmbed({
      ref: 'refs/heads/main',
      before: '0'.repeat(40),
      head: 'b'.repeat(40),
      repository: REPO,
      commits: [{ id: 'b'.repeat(40), message: 'first', author: { name: 'A' } }],
    })
    expect(newBranch.url).toBe(`${REPO.html_url}/commits/main`)

    const branchEndingInZero = pushEmbed({
      ref: 'refs/heads/main',
      before: 'a'.repeat(39) + '0',
      head: 'b'.repeat(40),
      repository: REPO,
      commits: [{ id: 'b'.repeat(40), message: 'x', author: { name: 'A' } }],
    })
    expect(branchEndingInZero.url).toBe(
      `${REPO.html_url}/compare/${'a'.repeat(39)}0...${'b'.repeat(40)}`,
    )
  })
})

describe('workflow embed', () => {
  it('describes the Action in full', () => {
    const e = workflowEmbed({
      repository: REPO,
      workflow_run: {
        name: 'Docker build',
        conclusion: 'success',
        status: 'completed',
        event: 'push',
        head_branch: 'main',
        head_sha: 'c'.repeat(40),
        head_commit: { message: 'feat: thing\n\nWhy it matters.' },
        actor: { login: 'YogTandel' },
        html_url: 'https://github.com/x/actions/runs/1',
      },
    })
    expect(e.title).toMatch(/Docker build.*succeeded/)
    expect(e.author!.name).toBe(REPO.full_name)
    const names = (e.fields || []).map((f) => f.name).join(',')
    expect(names).toMatch(/Branch/)
    expect(names).toMatch(/Commit/)
    expect(names).toMatch(/Trigger/)
    expect(e.description).toBe('feat: thing')
    expect(e.footer!.text).toMatch(/YogTandel/)
  })

  it('is red and links its logs when the Action fails', () => {
    const e = workflowEmbed({
      repository: REPO,
      workflow_run: {
        name: 'Lint & import check',
        conclusion: 'failure',
        event: 'push',
        head_branch: 'main',
        html_url: 'https://github.com/x/actions/runs/2',
      },
    })
    expect(e.color).toBe(COLOURS.workflow_failed)
    expect(e.title).toMatch(/failed/)
    expect((e.fields || []).some((f) => f.name === 'Logs')).toBe(true)
  })

  it('keeps pending cards compact', () => {
    const e = workflowEmbed({
      repository: REPO,
      workflow_run: { name: 'CI', status: 'in_progress', event: 'push', html_url: 'https://x' },
    })
    expect(e.title).toMatch(/is running/)
    expect(e.fields).toBeUndefined()
  })
})

describe('release and tag embeds', () => {
  it('carries the full release notes', () => {
    const e = releaseEmbed({
      repository: REPO,
      release: {
        name: 'ClipWave OBS Plugin 0.6.26',
        tag_name: '0.6.26',
        body: '### Checksums\n\nInstaller SHA-256: bedf07dc...\n\nThe wake phrase is recognised now.',
        html_url: 'https://github.com/x/releases/tag/0.6.26',
        author: { login: 'YogTandel' },
        published_at: '2026-10-05T15:00:00Z',
      },
    })
    expect(e.title).toMatch(/ClipWave OBS Plugin 0\.6\.26.*published/)
    expect(e.description).toMatch(/Checksums/)
    expect(e.description).toMatch(/wake phrase is recognised now/)
    expect((e.fields || []).some((f) => f.value.includes('0.6.26'))).toBe(true)
  })

  it('still renders a release with no notes', () => {
    const e = releaseEmbed({ repository: REPO, release: { tag_name: '1.0.0' } })
    expect(e.description).toMatch(/No release notes/)
  })

  it('only fires the tag embed for tags', () => {
    expect(createEmbed({ ref: 'refs/tags/0.6.26', repository: REPO })).not.toBeNull()
    expect(createEmbed({ ref: 'refs/heads/main', repository: REPO })).toBeNull()
  })
})

describe('Discord limits and routing', () => {
  it('keeps every field inside the documented limits', () => {
    const e = workflowEmbed({
      repository: { full_name: 'r'.repeat(4000) },
      workflow_run: {
        name: 'w'.repeat(4000),
        conclusion: 'failure',
        event: 'push',
        html_url: 'https://x',
      },
    })
    for (const f of e.fields || []) {
      expect(f.value.length).toBeLessThanOrEqual(FIELD_VALUE_LIMIT)
      expect(f.name.length).toBeLessThanOrEqual(256)
    }
  })

  it('routes each supported event and ignores the rest', () => {
    expect(embedsFor('ping', {}).length).toBe(1)
    expect(embedsFor('issues', {}).length).toBe(0)
    expect(embedsFor('star', {}).length).toBe(0)
    expect(
      embedsFor('push', { ref: 'refs/heads/main', repository: REPO, commits: [] }).length,
    ).toBe(1)
    expect(embedsFor('release', { repository: REPO, release: { tag_name: '1' } }).length).toBe(1)
    expect(embedsFor('create', { ref: 'refs/heads/main', repository: REPO }).length).toBe(0)
  })

  it('uses the documented limits', () => {
    expect(DESCRIPTION_LIMIT).toBe(4096)
    expect(TOTAL_LIMIT).toBe(6000)
    expect(MIN_COMMIT_BODY).toBe(300)
  })
})
