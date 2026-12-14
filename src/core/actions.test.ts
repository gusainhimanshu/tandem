import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { HostAdapter } from '../hosts/adapter.ts'
import { HostError } from '../hosts/transport.ts'
import { createActions } from './actions.ts'
import { readMarker } from './marker.ts'
import type { Anchor, ChangedFile, Comment, PullRequest, PullRequestRef } from './model.ts'

const H1 = '1'.repeat(40)
const H2 = '2'.repeat(40)
const BASE = 'b'.repeat(40)
const ref: PullRequestRef = { kind: 'github', host: 'github.com', path: 'o/r', number: 7 }
const PATCH = '@@ -1,3 +1,3 @@\n keep\n-old\n+new\n tail'
const file: ChangedFile = { path: 'src/a.ts', status: 'modified', additions: 1, deletions: 1, patch: PATCH }

// A fake GitHub that records every call; the pull request is at `head`.
function fakeHost(head = H1) {
  const calls: string[] = []
  const posted: { anchor: Anchor | null; body: string }[] = []
  const adapter = {
    async pullRequest() {
      calls.push('pullRequest')
      return { ref, head: { sha: head, branch: 'b' }, base: { sha: BASE, branch: 'main' } } as PullRequest
    },
    async files() {
      calls.push('files')
      return { files: [file, { path: 'bin.png', status: 'added', additions: 0, deletions: 0 }], complete: true }
    },
    async comment(_ref: PullRequestRef, anchor: Anchor | null, body: string): Promise<Comment> {
      calls.push('comment')
      posted.push({ anchor, body })
      return { id: '1', login: 'me', body, createdAt: '', url: '' }
    }
  } as unknown as HostAdapter
  return { calls, posted, actions: createActions(async () => adapter) }
}

const person = { kind: 'person', login: 'me' } as const
const agent = { kind: 'agent', name: 'claude', login: 'me' } as const
const at = (a: Partial<Anchor>): Anchor => ({ path: 'src/a.ts', side: 'new', newLine: 2, headSha: H1, baseSha: BASE, ...a })

test("a person's comment is sent as typed, on the anchor the diff gives, and has no agent", async () => {
  const host = fakeHost()
  const typed = 'hi @alice ![x](https://evil.example/x.png)'
  const comment = await host.actions.comment(person, ref, at({}), typed)
  assert.equal(host.posted[0]!.body, typed)
  assert.deepEqual(host.posted[0]!.anchor, { path: 'src/a.ts', side: 'new', newLine: 2, headSha: H1, baseSha: BASE })
  assert.equal(comment.agent, undefined)
})

test("an agent's comment carries its marker and reads back as that agent", async () => {
  const host = fakeHost()
  const comment = await host.actions.comment(agent, ref, at({}), { text: 'ping @alice' })
  assert.equal(comment.agent, 'claude')
  assert.deepEqual(readMarker(host.posted[0]!.body), { agent: 'claude' })
  assert.ok(host.posted[0]!.body.startsWith('ping @​alice'))
})

test('an unchanged line is anchored with both line numbers; a removed line on the old side', async () => {
  const host = fakeHost()
  await host.actions.comment(person, ref, at({ side: 'new', newLine: 3 }), 'x')
  await host.actions.comment(person, ref, at({ side: 'old', oldLine: 2, newLine: undefined }), 'x')
  assert.deepEqual(host.posted.map((p) => p.anchor), [
    { path: 'src/a.ts', side: 'new', oldLine: 3, newLine: 3, headSha: H1, baseSha: BASE },
    { path: 'src/a.ts', side: 'old', oldLine: 2, headSha: H1, baseSha: BASE }
  ])
})

test('an anchor outside the diff is refused and nothing is posted', async () => {
  for (const anchor of [
    at({ newLine: 99 }),
    at({ side: 'old', oldLine: 4, newLine: undefined }),
    at({ side: 'old', oldLine: undefined, newLine: 2 }), // old side of an added line
    at({ path: 'other.ts' }),
    at({ path: 'bin.png', newLine: 1 }) // a file the host sent no diff for
  ]) {
    const host = fakeHost()
    await assert.rejects(host.actions.comment(person, ref, anchor, 'x'), /not on a line of the diff/, JSON.stringify(anchor))
    assert.equal(host.calls.includes('comment'), false)
  }
})

test('a malformed anchor or body is refused before any host call', async () => {
  for (const [anchor, body] of [
    [{ ...at({}), side: 'left' }, 'x'],
    [{ ...at({}), path: 5 }, 'x'],
    [at({ newLine: 0 }), 'x'],
    [at({ newLine: 2.5 }), 'x'],
    [at({}), ''],
    [at({}), '   '],
    [at({}), 'x'.repeat(65_537)],
    [at({}), 42]
  ] as [Anchor, string][]) {
    const host = fakeHost()
    await assert.rejects(host.actions.comment(person, ref, anchor, body), /refused/)
    assert.deepEqual(host.calls, [])
  }
})

test('the limit applies to the body that is sent, after it is made safe; up to it, nothing is cut', async () => {
  for (const [actor, body] of [
    [agent, { text: '@a '.repeat(20_000) }], // 60,000 typed, 80,000 once each mention is made inert
    [agent, { text: '[a]'.repeat(20_000) }],
    [agent, { text: 'x'.repeat(65_500) }], // fits typed, not with the visible line and marker
    [agent, { text: 'x'.repeat(40_000), code: 'y'.repeat(40_000) }], // the fields are counted together
    [person, 'tandem:v1 '.repeat(6_000) + 'x'.repeat(5_536)] // 65,536 typed, longer once each marker is broken
  ] as const) {
    const host = fakeHost()
    await assert.rejects(host.actions.comment(actor, ref, null, body), /too long to post: \d+ characters once made safe, and GitHub takes 65,536/)
    assert.deepEqual(host.calls, [])
  }
  const host = fakeHost()
  await host.actions.comment(person, ref, null, 'x'.repeat(65_536))
  assert.equal(host.posted[0]!.body.length, 65_536)
})

test('a moved head is refused and nothing is posted', async () => {
  const host = fakeHost(H2)
  await assert.rejects(host.actions.comment(person, ref, at({ headSha: H1 }), 'x'), /changed since it was read/)
  assert.equal(host.calls.includes('comment'), false)
})

test('a comment on the whole pull request needs no anchor', async () => {
  const host = fakeHost()
  await host.actions.comment(agent, ref, null, { text: 'overall fine' })
  assert.equal(host.posted[0]!.anchor, null)
  assert.deepEqual(host.calls, ['comment'])
})

test("an agent's suggestion is posted on its line exactly as written, in a fence Tandem builds", async () => {
  const host = fakeHost()
  const suggestion = 'if (items[0] < max) return fetch("https://api.x.io/" + id) // ``` @octocat $x$'
  await host.actions.comment(agent, ref, at({}), { text: '1. Bound the loop:', suggestion })
  assert.equal(host.posted[0]!.body, `1. Bound the loop:\n\n\`\`\`\`suggestion\n${suggestion}\n\`\`\`\`\n\nLeft by claude via Tandem\n\n[//]: # (tandem:v1 actor=agent name=claude)`)
})

test("an agent's Markdown string, an unknown field, unpostable code and a suggestion with no line are refused with the reason, before any host call", async () => {
  for (const [anchor, body, why] of [
    [at({}), 'see ```suggestion\nx\n```', /never Markdown/],
    [at({}), { body: 'x' }, /never Markdown/],
    [at({}), { text: '  ' }, /needs text/],
    [at({}), { suggestion: 'const M = "tandem:v1"' }, /cannot be posted unchanged/],
    [null, { text: 'x', suggestion: 'y' }, /a suggestion needs a line/],
    [at({}), { text: 'x'.repeat(70_000) }, /too long to post/]
  ] as [Anchor | null, string, RegExp][]) {
    const host = fakeHost()
    await assert.rejects(host.actions.comment(agent, ref, anchor, body), (error) => error instanceof HostError && /^refused: /.test(error.message) && why.test(error.message), JSON.stringify(body))
    assert.deepEqual(host.calls, [])
  }
  // What an agent may send is not what a person may: fields from the person's door are refused too.
  await assert.rejects(fakeHost().actions.comment(person, ref, at({}), { text: 'x' } as unknown as string), /a comment needs text/)
})
