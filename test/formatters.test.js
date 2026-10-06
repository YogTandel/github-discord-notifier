'use strict'

const test = require('node:test')
const assert = require('node:assert')

const {
  clip,
  splitMessage,
  pushEmbed,
  workflowEmbed,
  releaseEmbed,
  createEmbed,
  embedsFor,
  DESCRIPTION_LIMIT,
  FIELD_VALUE_LIMIT,
  TOTAL_LIMIT,
  MIN_COMMIT_BODY,
} = require('../src/formatters')

const REPO = { full_name: 'clipwaveapp/clipwave-vps-api', html_url: 'https://github.com/x' }

test('clip leaves short text alone and marks truncation', () => {
  assert.equal(clip('short', 20), 'short')
  const out = clip('x'.repeat(50), 10)
  assert.equal(out.length, 10)
  assert.ok(out.endsWith('…'))
})

test('splitMessage separates subject from body like git', () => {
  assert.deepEqual(splitMessage('fix: a\n\nwhy it broke\nmore'), {
    subject: 'fix: a',
    body: 'why it broke\nmore',
  })
  assert.deepEqual(splitMessage('fix: only subject'), {
    subject: 'fix: only subject',
    body: '',
  })
})

test('push embed carries the full commit body, not just the subject', () => {
  const payload = {
    ref: 'refs/heads/main',
    before: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    head: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    compare: 'https://github.com/x/compare/a...b',
    repository: REPO,
    commits: [
      {
        id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        message: 'fix(valorant): bind match to covering stream\n\nAuto-clips stopped firing.\n\nBoth came from one deadlock.',
        author: { name: 'YogTandel' },
        timestamp: '2026-10-05T10:00:00Z',
      },
    ],
  }
  const e = pushEmbed(payload)
  assert.match(e.title, /1\*\* new commit/)
  // Subject AND body must both be present.
  assert.match(e.description, /fix\(valorant\): bind match to covering stream/)
  assert.match(e.description, /Auto-clips stopped firing\./)
  assert.match(e.description, /Both came from one deadlock\./)
  assert.match(e.description, /YogTandel/)
  assert.ok(e.description.length <= DESCRIPTION_LIMIT)
})

test('push embed handles several commits', () => {
  const e = pushEmbed({
    ref: 'refs/heads/main',
    repository: REPO,
    commits: [
      { id: 'a'.repeat(40), message: 'one\n\nbody one', author: { name: 'A' } },
      { id: 'b'.repeat(40), message: 'two\n\nbody two', author: { name: 'B' } },
    ],
  })
  assert.match(e.title, /\*\*2\*\* new commits/)
  assert.match(e.description, /body one/)
  assert.match(e.description, /body two/)
})

test('a single commit keeps nearly the whole description budget', () => {
  // Regression: a fixed 900-char per-commit cap truncated a real commit body
  // mid-sentence while ~3200 characters of Discord's budget went unused.
  // 150 lines lands around 2900 characters: comfortably past the old 900
  // cap that truncated a real commit body mid-sentence, and comfortably
  // inside Discord's 4096.
  const body = Array.from({ length: 150 }, (_, i) => `line ${i} of the body`).join('\n')
  const e = pushEmbed({
    ref: 'refs/heads/main',
    repository: REPO,
    commits: [
      { id: 'a'.repeat(40), message: 'subject here\n\n' + body, author: { name: 'A' } },
    ],
  })
  assert.ok(e.description.length > 900, `expected >900 chars, got ${e.description.length}`)
  assert.match(e.description, /line 149 of the body/)
  assert.ok(!e.description.includes('…'), 'nothing should be clipped')
  assert.ok(e.description.length <= DESCRIPTION_LIMIT)
})

test('a many-commit push still shows a useful amount of each body', () => {
  const commits = Array.from({ length: 8 }, (_, i) => ({
    id: String(i).repeat(40),
    message: `subject ${i}\n\n${'detail line\n'.repeat(200)}`,
    author: { name: `A${i}` },
  }))
  const e = pushEmbed({ ref: 'refs/heads/main', repository: REPO, commits })
  assert.match(e.description, /subject 0/)
  assert.match(e.description, /subject 7/)
  assert.ok(e.description.length <= DESCRIPTION_LIMIT, 'must still respect Discord limit')
  for (let i = 0; i < 8; i++) {
    assert.ok(e.description.includes(`subject ${i}`), `commit ${i} must appear`)
  }
})

test('headers are never the thing that gets clipped', () => {
  // The sha, subject and author identify a commit, so the body budget is what
  // shrinks when space runs out - never the header itself.
  const commits = ['first', 'second', 'third'].map((s, i) => ({
    id: String(i + 1).repeat(40),
    message: `${s} subject\n\n${'body text\n'.repeat(400)}`,
    author: { name: `Author${i}` },
  }))
  const e = pushEmbed({ ref: 'refs/heads/main', repository: REPO, commits })
  commits.forEach((c, i) => {
    const subject = c.message.split('\n')[0]
    assert.ok(
      e.description.includes(`${String(i + 1).repeat(7)}`),
      `commit ${i} sha must be present`,
    )
    assert.ok(e.description.includes(subject), `commit ${i} subject must be present`)
    assert.ok(e.description.includes(`Author${i}`), `commit ${i} author must be present`)
  })
})

test('push embed flags a force push', () => {
  const e = pushEmbed({ ref: 'refs/heads/main', forced: true, repository: REPO, commits: [] })
  assert.match(e.title, /Force-pushed/)
})

test('an enormous commit body cannot crowd out the others', () => {
  const big = 'y'.repeat(20000)
  const e = pushEmbed({
    ref: 'refs/heads/main',
    repository: REPO,
    commits: [
      { id: 'a'.repeat(40), message: 'huge\n\n' + big, author: { name: 'A' } },
      { id: 'b'.repeat(40), message: 'small but important', author: { name: 'B' } },
    ],
  })
  assert.ok(e.description.length <= DESCRIPTION_LIMIT, 'description must respect Discord limit')
  // The huge commit is clipped, not allowed to push the description past the cap.
  assert.ok(e.description.includes('…'))
})

test('workflow embed describes the Action in full', () => {
  const e = workflowEmbed({
    repository: REPO,
    workflow_run: {
      name: 'Docker build',
      conclusion: 'success',
      status: 'completed',
      event: 'push',
      head_branch: 'main',
      head_sha: 'c'.repeat(40),
      actor: { login: 'YogTandel' },
      html_url: 'https://github.com/x/actions/runs/1',
    },
  })
  assert.match(e.title, /Docker build.*succeeded/)
  const names = e.fields.map((f) => f.name).join(',')
  assert.match(names, /Repository/)
  assert.match(names, /Branch/)
  assert.match(names, /Commit/)
  assert.match(e.footer.text, /YogTandel/)
})

test('a failing Action is red and links its logs', () => {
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
  assert.equal(e.color, 0xed4245)
  assert.match(e.title, /failed/)
  assert.ok(e.fields.some((f) => f.name === 'Logs'))
})

test('release embed carries the full release notes', () => {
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
  assert.match(e.title, /ClipWave OBS Plugin 0\.6\.26.*published/)
  assert.match(e.description, /Checksums/)
  assert.match(e.description, /wake phrase is recognised now/)
  assert.ok(e.fields.some((f) => f.value.includes('0.6.26')))
})

test('a release with no notes still renders', () => {
  const e = releaseEmbed({ repository: REPO, release: { tag_name: '1.0.0' } })
  assert.match(e.description, /No release notes/)
})

test('create embed only fires for tags', () => {
  assert.ok(createEmbed({ ref: 'refs/tags/0.6.26', repository: REPO }))
  assert.equal(createEmbed({ ref: 'refs/heads/main', repository: REPO }), null)
})

test('every field value respects the Discord field limit', () => {
  const e = workflowEmbed({
    repository: { full_name: 'r'.repeat(4000) },
    workflow_run: { name: 'w'.repeat(4000), conclusion: 'failure', event: 'push', html_url: 'https://x' },
  })
  for (const f of e.fields) {
    assert.ok(f.value.length <= FIELD_VALUE_LIMIT, `field ${f.name} too long`)
    assert.ok(f.name.length <= 256)
  }
})

test('embedsFor routes each supported event and ignores the rest', () => {
  assert.equal(embedsFor('ping', {}).length, 1)
  assert.equal(embedsFor('issues', {}).length, 0)
  assert.equal(embedsFor('star', {}).length, 0)
  assert.equal(embedsFor('push', { ref: 'refs/heads/main', repository: REPO, commits: [] }).length, 1)
  assert.equal(
    embedsFor('release', { repository: REPO, release: { tag_name: '1' } }).length,
    1,
  )
})

test('limits are the documented ones', () => {
  assert.equal(DESCRIPTION_LIMIT, 4096)
  assert.equal(TOTAL_LIMIT, 6000)
  assert.equal(MIN_COMMIT_BODY, 300)
})