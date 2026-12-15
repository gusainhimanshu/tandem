// GitLab-only rules: what the adapter sends, and GitLab's quirks the contract suite cannot see.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { micromark } from 'micromark'
import { gfm, gfmHtml } from 'micromark-extension-gfm'
import { agentBody, personBody, readMarker, type AgentText } from '../core/marker.ts'
import type { Anchor, Summary } from '../core/model.ts'
import { renderSummary } from '../core/review.ts'
import type { Deps } from '../core/deps.ts'
import { createPulls } from '../handlers/pulls.ts'
import { THREAD_PAGES } from './github.ts'
import { gitlab } from './gitlab.ts'
import { HostError, httpsTransport, type Request, type Response as Answer, type Transport } from './transport.ts'

const H = '1'.repeat(40)
const B = '2'.repeat(40)
const S = '5'.repeat(40)
const ref = { kind: 'gitlab' as const, host: 'gitlab.com', path: 'fixture-group/sub/fixture-repo', number: 7 }
const P = '/projects/fixture-group%2Fsub%2Ffixture-repo'
const M = `${P}/merge_requests/7`
const ME = { username: 'alice-fixture' }

// Answers by a function of the request: a value is a 200, `answer(...)` any other, undefined a 404. Records what was sent,
// but for the version, which every write asks for first: `versions` counts those.
const answer = (status: number, json: unknown = {}, headers: Record<string, string> = {}): Answer => ({ status, headers, body: json === null ? '' : JSON.stringify(json) })
function fake(reply: (r: Request, path: string) => unknown, version: unknown = { version: '19.8.0-pre' }): { transport: Transport; sent: Request[]; versions: () => number } {
  const sent: Request[] = []
  let versions = 0
  return {
    sent,
    versions: () => versions,
    transport: async (request) => {
      if (request.path === '/version') {
        versions++
        return typeof (version as Answer)?.headers === 'object' ? (version as Answer) : answer(200, version)
      }
      sent.push(request)
      const said = reply(request, request.path.split('?')[0]!)
      return said === undefined ? answer(404) : typeof (said as Answer)?.headers === 'object' ? (said as Answer) : answer(200, said)
    }
  }
}

// What GitLab gets for a body, and what Tandem reads back from a GitLab that stores it as GitLab does.
async function roundTrip(body: string): Promise<{ stored: string; read: string }> {
  let stored = ''
  const { transport } = fake((r) => {
    stored = (r.body as { body: string }).body
    return answer(201, { id: 5, author: ME, body: stored.replace(/\r/g, '').trimEnd(), created_at: '2026-01-04T08:00:00Z' })
  })
  const { body: read } = await gitlab(transport).comment(ref, null, body)
  return { stored, read }
}
const sentFor = async (body: string) => (await roundTrip(body)).stored

// The lines GitLab could read a quick action from: stricter than its own rule, which is a `/` in the first column.
const commands = (body: string) => body.split(/[\n\r\u2028\u2029]/).filter((line) => /^[\p{C}\p{Z}]*\//u.test(line))

test('quick actions: no line of a body starts one: on line 3, after spaces, a tab, a Unicode space, a lone CR, U+2028', async () => {
  const bodies = [
    'one\ntwo\n/approve',
    '  /merge',
    '\t/merge',
    '\u00A0/merge',
    '\u3000 \u2003/merge',
    'x\r/merge',
    'x\r\n/merge',
    'x\u2028/merge',
    'x\u2029/approve',
    '\u200B/merge',
    '\uFEFF/merge',
    '/approve\n/merge\n/close',
    '```\n/approve\n```' // a person's own fence is not one Tandem built
  ]
  for (const body of bodies) {
    const stored = await sentFor(personBody(body))
    assert.deepEqual(commands(stored), [], JSON.stringify(stored))
    assert.equal(stored.replace(/\\\//g, '/'), body.replace(/\r\n|[\r\u2028\u2029]/g, '\n')) // and nothing else changed
  }
  assert.equal(await sentFor('one\ntwo\n/approve'), 'one\ntwo\n\\/approve')
  assert.equal(await sentFor('src/a.ts and 1/2 stay, 100% !12 [a](b) too'), 'src/a.ts and 1/2 stay, 100% !12 [a](b) too') // a person's text is sent as typed
})

test('quick actions: every door is covered: comment, line comment, edit, the note beside an approval, asking for changes', async () => {
  const { transport, sent } = fake((_r, path) => {
    if (path === '/user') return ME
    if (path === `${M}/reviewers`) return [{ user: ME, state: 'requested_changes' }]
    if (path === `${M}/discussions`) return answer(201, { id: 'd', notes: [{ id: 6, author: ME, body: 'x' }] })
    if (path.endsWith('bulk_publish')) return answer(204, null)
    return { id: 5, author: ME, body: 'x' }
  })
  const adapter = gitlab(transport)
  const body = 'a\n /merge'
  await adapter.comment(ref, null, body)
  await adapter.comment(ref, { path: 'a.ts', side: 'new', newLine: 1, headSha: H, baseSha: B, startSha: S }, body)
  await adapter.editComment(ref, '5', body)
  await adapter.approve(ref, H, body)
  await adapter.requestChanges(ref, H, body)
  const texts = sent.map((r) => (r.body as any)?.body ?? (r.body as any)?.note).filter((t) => t !== undefined)
  assert.deepEqual(texts, Array(5).fill('a\n \\/merge'))
})

test("agent code and suggestions are sent unchanged inside Tandem's fence, while a /merge line of the same comment's text gets its backslash", async () => {
  const code = '// a comment\n/approve\n  /merge\nconst u = "a\u2028b"\n\u2028/x\n100% !12 [a](//b) >>>\n>>>\n---\n```\n/approve\n```'
  for (const input of [{ text: 'Try:\n/merge', code, lang: 'ts' }, { text: '/merge', suggestion: code }, { text: '/merge', code, suggestion: code }, { suggestion: code }] as AgentText[]) {
    const body = agentBody(input, 'claude')
    const { stored, read } = await roundTrip(body)
    const fence = `\n${code}\n\`\`\`\`` // the code holds three backticks, so Tandem's fence has four
    assert.equal(stored.split(fence).length, body.split(fence).length, stored)
    assert.ok(stored.includes(fence), stored)
    if (input.text) assert.match(stored, /^(?:Try:\n)?\\\/merge\n/)
    assert.equal(read, body)
  }
})

// A stand-in for what GitLab does on top of GFM, from its source (master, December 2026). Its own renderer has the last word: the live check of task 11.
const FRONT_MATTER = /^(?:[^\r\n]*coding:[^\r\n]*\n)?\s*(?:---|\+\+\+|;;;)[ \t]*\S*\n/ // Gitlab::FrontMatter
const SPACED_LINK = /!?\[.+?\]\(.+?(?: ".+?")?\)/ // SpacedLinkFilter, on the rendered text
const EXTRAS = [SPACED_LINK, /%[\w"]/, /![0-9]/, /[a-z][a-z0-9+.-]*:\/\//i, /(?<![A-Za-z0-9:]):[\w+-]+:/, /::include\{/, />>>/, /GL-\d/i]
const proseOf = (stored: string) => stored.split(/(?:^|\n)`{3,}/)[0]! // the backticks of the text are escaped, so the first fence is Tandem's
function gitlabExtras(stored: string): string[] {
  const html = micromark(proseOf(stored), { allowDangerousHtml: true, extensions: [gfm()], htmlExtensions: [gfmHtml()] })
  const texts = html.split(/<[^>]*>/).map((t) => t.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&'))
  const found = texts.flatMap((t) => EXTRAS.filter((re) => re.test(t)).map((re) => `${re} in ${JSON.stringify(t)}`))
  return FRONT_MATTER.test(stored) ? [...found, 'front matter'] : found
}

const PROBES = [
  '[click](//evil.example/leak)',
  '![a](/x.png) and ![b](evil.example/x.png "t")',
  '[click](evil.example/a b)',
  'x1://evil.example/leak and web+x://evil.example',
  '::include{file=https://evil.example/x.md}',
  '[[_TOC_]] and [TOC]',
  '!12, group/project!12 and %12, %release, %"next one", group/project%1',
  ':evil_emoji: and (:a:b:)',
  'issue:GL-12: and :gl-1: and :GL-\u200B1:',
  '>>>\nquote',
  '>>>>> quote',
  '---\na: b',
  '+++\na = 1',
  ';;;\n{}',
  '# coding: utf-8\n---\na: b',
  '---yaml\n/approve\n---',
  'GL-12 and group/GL-7',
  '!\u200B12 %\u200Bx >\u200B>> ]\u200B(x) :\u200B//', // escapes already there
  '/approve\n\n/merge'
]

test('what GitLab reads on top of GFM is inert in agent text, and the comment reads back exactly as Tandem sent it', async () => {
  for (const text of PROBES) {
    for (const input of [{ text }, { text, code: `${text}\n---\n>>>`, lang: 'ts' }, { text: `Hi.\n\n${text}`, suggestion: text }] as AgentText[]) {
      const body = agentBody(input, 'claude')
      const { stored, read } = await roundTrip(body)
      const say = JSON.stringify(stored)
      assert.deepEqual(gitlabExtras(stored), [], say)
      assert.deepEqual(commands(proseOf(stored)), [], say)
      assert.equal(read, body, say)
      for (const given of [input.code, input.suggestion]) if (given !== undefined) assert.ok(stored.includes(`\n${given}\n\`\`\``), say)
    }
  }
  // The stand-in itself finds them when they get through.
  assert.equal(gitlabExtras('\\[click\\](//evil.example)').length, 1)
  assert.deepEqual(gitlabExtras('---\na: b\n---'), ['front matter'])
  assert.equal(gitlabExtras('!12').length, 1)
})

test('front matter: no form GitLab accepts opens in agent text, so the fence and the code in it stay a fence', async () => {
  const code = '...\n---\n+++\n;;;\n\n/approve\n\n![i](https://evil.example/x.png)'
  // The first is the one that got through: a delimiter line that is also GitLab's optional "coding:" line.
  const openers = ['---coding:\n---', ...['---', '+++', ';;;'].flatMap((d) => [
    d, `${d}yaml`, `${d} \t`, `${d} yaml`, `${d}coding:`, `${d} coding: x\n${d}`, `${d}coding:\n\n${d}`, `coding:\n${d}`, `# -*- coding: utf-8 -*-\n \n\n${d}`,
    ` ${d}`, `\t${d}`, `coding:\n  ${d}`, `\uFEFF${d}`, `coding:\r${d}`, `coding:\u2028${d}`, `coding: a\ncoding: b\n${d}`
  ])]
  for (const text of openers) {
    for (const input of [{ text, code, lang: 'ts' }, { text, suggestion: code }, { text: `${text}\nmore`, code }] as AgentText[]) {
      const body = agentBody(input, 'claude')
      const { stored, read } = await roundTrip(body)
      const say = JSON.stringify(stored)
      assert.doesNotMatch(stored, FRONT_MATTER, say)
      assert.doesNotMatch(proseOf(stored), /^[\p{C}\p{Z}]*(?:---|\+\+\+|;;;)/mu, say) // not on any line, first or not
      assert.ok(stored.includes(`\n${code}\n\`\`\``), say)
      assert.equal(read, body.replace(/\r|\u2028/g, '\n'), say)
    }
  }
})

test('escaping and reading back are exact opposites, for any agent text', async () => {
  const bits = ['%', '!', ':', 'GL-', 'gl-', '>', '>>>', ']', '(', '[', '\\', '/', '//', '1', 'a', ' ', '\n', '\n/', '\n\\/', '\t', '\u200B', '---', '+++', 'coding:', 'include', '`', '```', '\n```\n']
  let seed = 7
  const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n // the same texts on every run
  for (let i = 0; i < 3000; i++) {
    const text = Array.from({ length: 1 + next(12) }, () => bits[next(bits.length)]).join('')
    const body = agentBody({ text, ...(next(2) || !text.trim() ? { code: text } : {}) }, 'claude')
    const { stored, read } = await roundTrip(body)
    assert.equal(read, body, `${JSON.stringify(body)} -> ${JSON.stringify(stored)}`)
  }
})

test("Tandem's own marker line is never changed, whatever the agent is called", async () => {
  for (const name of ['gl-1', 'gl-12.x']) {
    const { stored, read } = await roundTrip(agentBody({ text: 'see GL-1', code: 'GL-1' }, name))
    assert.deepEqual(readMarker(stored), { agent: name })
    assert.equal(read, agentBody({ text: 'see GL-1', code: 'GL-1' }, name))
  }
})

test('a summary comes back as the very body Tandem rendered, whatever its bullets hold: it is trusted by that alone', async () => {
  const summary: Summary = {
    headSha: H,
    agent: 'claude',
    bullets: [
      { topic: 'change', text: 'Covers 40%, see !12 and [x](//evil.example) %"next"' },
      { topic: 'risk', text: '/merge is >>> run for :all: of x1://a, see :GL-12:', where: { path: '/lib/%1.ts', line: 3 } },
      { topic: 'size', text: '3 files' }
    ],
    recommendation: 'comment',
    notRead: ['/approve', '---'],
    moreRisks: 0
  }
  const body = renderSummary(summary)
  const { stored, read } = await roundTrip(body)
  assert.notEqual(stored, body)
  assert.deepEqual(gitlabExtras(stored), [])
  assert.deepEqual(commands(stored), [])
  assert.equal(read, body)
})

test('a line comment sends both paths and the three SHAs; an added line has the new number, a removed one the old, an unchanged one both', async () => {
  const { transport, sent } = fake(() => answer(201, { id: 'd', notes: [{ id: 1, author: ME, body: 'x' }] }))
  const base = { path: 'src/sort.ts', headSha: H, baseSha: B, startSha: S }
  const cases: [Anchor, object][] = [
    [{ ...base, side: 'new', newLine: 2 }, { new_line: 2 }],
    [{ ...base, side: 'old', oldLine: 2 }, { old_line: 2 }],
    [{ ...base, side: 'new', oldLine: 3, newLine: 4 }, { old_line: 3, new_line: 4 }],
    [{ ...base, oldPath: 'src/old.ts', side: 'new', newLine: 2 }, { old_path: 'src/old.ts', new_line: 2 }]
  ]
  for (const [anchor] of cases) await gitlab(transport).comment(ref, anchor, 'Nit.')
  assert.deepEqual(
    sent.map((r) => [r.method, r.path, r.body]),
    cases.map(([, where]) => [
      'POST',
      `${M}/discussions`,
      { body: 'Nit.', position: { position_type: 'text', base_sha: B, start_sha: S, head_sha: H, old_path: 'src/sort.ts', new_path: 'src/sort.ts', ...where } }
    ])
  )
})

test('a line comment with no start SHA takes it from the latest version, and is refused when that is another head', async () => {
  let head = H
  const { transport, sent } = fake((_r, path) =>
    path === `${M}/versions` ? [{ head_commit_sha: head, base_commit_sha: B, start_commit_sha: S }] : answer(201, { id: 'd', notes: [{ id: 1, author: ME, body: 'x' }] })
  )
  const anchor: Anchor = { path: 'a.ts', side: 'new', newLine: 1, headSha: H, baseSha: H }
  await gitlab(transport).comment(ref, anchor, 'x')
  const { position } = sent[1]!.body as { position: Record<string, unknown> }
  assert.deepEqual([position.base_sha, position.start_sha, position.head_sha], [B, S, H])
  head = '9'.repeat(40)
  sent.length = 0
  await assert.rejects(gitlab(transport).comment(ref, anchor, 'x'), /changed since it was read/)
  assert.deepEqual(sent.map((r) => r.method), ['GET'])
})

// A merge request with nothing around it; `extra` answers first.
const MR = { iid: 7, web_url: 'https://gitlab.com/x', state: 'opened', sha: H, source_project_id: 500, target_project_id: 500, diff_refs: { base_sha: B, head_sha: H, start_sha: S }, changes_count: '1', target_branch: 'release/1' }
const one = (over: Record<string, unknown> = {}, extra: (r: Request, path: string) => unknown = () => undefined, version?: unknown) =>
  fake((r, path) => {
    const said = extra(r, path)
    if (said !== undefined) return said
    if (path === M) return { ...MR, ...over }
    if (path === `${M}/reviewers`) return []
    if (path === `${M}/approvals`) return { approved_by: [] }
    if (path === '/../graphql') return { data: { project: { mergeRequest: { diffStats: [] } } } }
  }, version)

test('fromFork: a source project that differs, is missing or is not an id counts as a fork', async () => {
  const cases: [Record<string, unknown>, boolean][] = [
    [{}, false],
    [{ source_project_id: 501 }, true],
    [{ source_project_id: null }, true],
    [{ source_project_id: undefined, target_project_id: undefined }, true],
    [{ source_project_id: '500', target_project_id: '500' }, true]
  ]
  for (const [over, fork] of cases) assert.equal((await gitlab(one(over).transport).pullRequest(ref)).fromFork, fork, JSON.stringify(over))
})

test("pullRequestForBranch: a fork's merge request from a branch of the same name is not this branch's", async () => {
  const mr = (iid: number, source: unknown, sha = H) => ({ iid, sha, source_project_id: source, target_project_id: 500 })
  const find = (list: unknown[]) => gitlab(fake(() => list).transport).pullRequestForBranch(ref, 'feature', H)
  assert.equal(await find([mr(8, 501)]), null)
  assert.equal(await find([mr(8, null)]), null)
  assert.equal((await find([mr(8, 501), mr(7, 500, B)]))?.number, 7)
  assert.equal(await find([mr(8, 500, B), mr(7, 500, S)]), null)
})

test("verdicts: GitLab's approvals and change requests, an approver who is no reviewer too; an approval a push took back is none", async () => {
  const reviewer = (username: string, state: string) => ({ user: { username }, state })
  const { transport } = one({}, (_r, path) =>
    path === `${M}/reviewers` ? [reviewer('a', 'requested_changes'), reviewer('b', 'approved'), reviewer('c', 'unapproved'), reviewer('d', 'reviewed')]
    : path === `${M}/approvals` ? { approved_by: [{ user: { username: 'e' } }] }
    : undefined
  )
  const { reviewers } = await gitlab(transport).pullRequest(ref)
  assert.deepEqual(reviewers.map((r) => `${r.login} ${r.verdict}`), ['a changes_requested', 'b none', 'c none', 'd none', 'e approved'])
})

const diff = (new_path: string, over = {}) => ({ old_path: new_path, new_path, diff: '@@ -1 +1,2 @@\n-a\n+b\n+c\n', ...over })

test('files: collapsed, too large, binary and empty diffs are "not shown"; a diff GitLab cut short is never complete', async () => {
  const list = [
    diff('ok.ts'),
    diff('collapsed.ts', { collapsed: true, diff: '' }),
    diff('large.ts', { too_large: true }),
    diff('logo.png', { diff: 'Binary files a/x and b/x differ\n' }),
    diff('moved.ts', { renamed_file: true, old_path: 'old.ts', diff: '' })
  ]
  const read = async (changes_count: unknown) => gitlab(one({ changes_count }, (_r, path) => (path === `${M}/diffs` ? list : undefined)).transport).files(ref)
  const { files, complete } = await read('5')
  assert.equal(complete, true)
  assert.deepEqual(files.map((f) => 'patch' in f), [true, false, false, false, false])
  assert.equal(files[4]!.oldPath, 'old.ts')
  for (const count of ['1000+', '6', null, undefined]) assert.equal((await read(count)).complete, false, String(count))
})

test("files and size: without GitLab's own line counts (no GraphQL) the lines of the diff are counted", async () => {
  const { transport } = one({}, (_r, path) => (path === '/../graphql' ? answer(404) : path === `${M}/diffs` ? [diff('ok.ts')] : undefined))
  const { files } = await gitlab(transport).files(ref)
  assert.deepEqual([files[0]!.additions, files[0]!.deletions], [2, 1])
  assert.deepEqual((await gitlab(transport).pullRequest(ref)).size, { files: 1, additions: 2, deletions: 1 })
})

test('a file list GitLab cannot give is shown as unreadable, with the reason, and the rest of the merge request still opens', async () => {
  const storage = { get: async () => null, set: async () => {}, delete: async () => {}, keys: async () => [] }
  const deps = { storage, log: () => {}, now: () => 0, workspaces: async () => [], settings: { get: async () => undefined } } as unknown as Deps
  const late = () => { throw new HostError('GET gitlab.com failed: no answer') }
  const cases: [string, Record<string, unknown>, () => unknown, RegExp][] = [
    ['too large (555)', {}, () => answer(555), /diffs answered 555/],
    ['a fork that is gone (404)', { source_project_id: null }, () => answer(404), /diffs answered 404/],
    ['no answer in time', {}, late, /no answer/],
    ['not prepared yet', { diff_refs: null, changes_count: null }, () => [], /has not prepared the diff/]
  ]
  for (const [name, over, diffs, why] of cases) {
    for (const graph of ['answers', 'fails']) {
      const { transport } = one(over, (_r, path) =>
        path === `${M}/diffs` ? diffs() : path === `${M}/discussions` ? [{ id: 'd', notes: [note(1)] }] : path === '/user' ? ME : path === '/../graphql' && graph === 'fails' ? answer(500) : undefined
      )
      const got = await createPulls(deps, async () => gitlab(transport)).get({ ref })
      assert.deepEqual([got.files, got.complete], [[], false], name)
      assert.match(got.filesProblem ?? '', why, name)
      assert.deepEqual([got.pr.state, got.threads.length], ['open', 1], name)
    }
  }
})

test('no size rather than 0 files when GitLab could not give all of it: no list, one cut short, a file not shown, a diff not prepared', async () => {
  const size = async (over: Record<string, unknown>, stats: unknown, diffs: unknown) =>
    (await gitlab(one(over, (_r, path) => (path === '/../graphql' ? { data: { project: { mergeRequest: { diffStats: stats } } } } : path === `${M}/diffs` ? diffs : undefined)).transport).pullRequest(ref)).size
  for (const stats of [null, []]) {
    assert.equal(await size({}, stats, answer(555)), undefined)
    assert.equal(await size({}, stats, answer(404)), undefined)
    assert.equal(await size({ changes_count: '1000+' }, stats, [diff('a')]), undefined)
    assert.equal(await size({}, stats, [diff('a', { too_large: true, diff: '' })]), undefined)
    assert.equal(await size({ diff_refs: null, changes_count: null }, stats, []), undefined)
    assert.deepEqual(await size({}, stats, [diff('a')]), { files: 1, additions: 2, deletions: 1 })
  }
  assert.deepEqual(await size({}, [{ path: 'a', additions: 5, deletions: 4 }], answer(555)), { files: 1, additions: 5, deletions: 4 }) // GitLab's own count needs no list
})

test('pages: a full page with no next-page header is not taken for the last one', async () => {
  const { transport, sent } = one({ changes_count: '101' }, (r, path) =>
    path !== `${M}/diffs` ? undefined : r.path.endsWith('&page=1') ? Array.from({ length: 100 }, (_, i) => diff(`f${i}`)) : [diff('last')]
  )
  assert.equal((await gitlab(transport).files(ref)).files.length, 101)
  assert.equal(sent.filter((r) => r.path.startsWith(`${M}/diffs`)).length, 2)
})

const note = (id: number, over = {}) => ({ id, body: `note ${id}`, author: ME, created_at: '2026-01-01T00:00:00Z', system: false, resolvable: false, ...over })
const reading = (discussions: unknown[], graph: unknown = answer(500)) =>
  one({}, (_r, path) => (path === `${M}/discussions` ? discussions : path === '/../graphql' ? graph : undefined))

test(`threads: at most ${THREAD_PAGES} pages; past that the number not read is unknown (null)`, async () => {
  const { transport, sent } = one({}, (_r, path) => (path === `${M}/discussions` ? answer(200, [{ id: 'd', notes: [note(1)] }], { 'x-next-page': '2' }) : undefined))
  const { threads, more } = await gitlab(transport).threads(ref)
  assert.equal(threads.length, THREAD_PAGES)
  assert.equal(more, null)
  assert.equal(sent.filter((r) => r.path.startsWith(`${M}/discussions`)).length, THREAD_PAGES)
})

test('threads: system notes are left out, an unchanged line keeps both numbers, an image has no line, an internal note is not repeated', async () => {
  const at = { position_type: 'text', base_sha: B, start_sha: S, head_sha: H, old_path: 'old.ts', new_path: 'new.ts', old_line: 3, new_line: 4 }
  const { transport } = reading([
    { id: 'a', notes: [note(1, { system: true })] },
    { id: 'b', notes: [note(2, { position: { ...at, position_type: 'image', old_line: null, new_line: null } })] },
    { id: 'c', notes: [note(3, { position: at, resolvable: true, resolved: false })] },
    { id: 'd', notes: [note(4, { body: 'SECRET plan', internal: true })] }
  ])
  const { threads } = await gitlab(transport).threads(ref)
  assert.deepEqual(threads.map((t) => t.id), ['c', 'b', 'd'])
  assert.deepEqual(threads[0]!.anchor, { path: 'new.ts', oldPath: 'old.ts', side: 'new', oldLine: 3, newLine: 4, headSha: H, baseSha: B, startSha: S })
  assert.equal(threads[1]!.anchor, undefined)
  assert.equal(JSON.stringify(threads).includes('SECRET'), false)
})

test('editedByOther: false only for a summary nobody ever edited, true when someone else did, unset when GitLab cannot tell', async () => {
  const body = 'x\n\n[//]: # (tandem:v1 summary head=... )'
  const discussions = [note(1, { body }), note(2, { body }), note(3, { body }), note(4, { body }), note(5), note(6, { body })].map((n) => ({ id: `d${n.id}`, notes: [n] }))
  // As gitlab.com answers: a comment nobody edited has no editor, and its own creation time as the time of the last edit.
  const created = '2026-01-01T00:00:00Z'
  const told = (last: string | null, at = last ? '2026-01-02T00:00:00Z' : created) => ({ author: ME, createdAt: created, lastEditedAt: at, lastEditedBy: last && { username: last } })
  const graph = { data: { n1: told(null), n2: told('mallory-fixture'), n3: told('alice-fixture'), n4: null, n6: told(null, '2026-01-02T00:00:00Z') } } // 6: edited, by an account that is gone
  const read = async (t: Transport) => (await gitlab(t).threads(ref)).threads.map((x) => x.comments[0]!.editedByOther)
  const { transport, sent } = reading(discussions, graph)
  assert.deepEqual(await read(transport), [false, true, undefined, undefined, undefined, undefined])
  assert.match(String((sent.find((r) => r.path === '/../graphql')!.body as any).query), /gid:\/\/gitlab\/Note\/1"/)
  assert.deepEqual(await read(reading(discussions).transport), Array(6).fill(undefined)) // the call failed: the merge request still opens
})

test('approve names the head; its note is a comment beside it, posted only once GitLab took the approval', async () => {
  const ok = fake((_r, path) => (path === `${M}/approve` ? answer(201, {}) : answer(201, note(5))))
  await gitlab(ok.transport).approve(ref, H, 'Approved at x.')
  assert.deepEqual(ok.sent.map((r) => [r.method, r.path, r.body]), [['POST', `${M}/approve`, { sha: H }], ['POST', `${M}/notes`, { body: 'Approved at x.' }]])
  await assert.rejects(gitlab(ok.transport).approve(ref, 'main'), /not a commit SHA/)

  const moved = fake(() => answer(409, { message: 'SHA does not match HEAD of source branch: abc' }))
  await assert.rejects(gitlab(moved.transport).approve(ref, H, 'x'), /409: SHA does not match HEAD/)
  assert.equal(moved.sent.length, 1)
})

test('an approval whose comment is not posted is taken back, so none stands without its record; the wait of a rate limit is kept', async () => {
  const limited = answer(429, {}, { 'retry-after': '9' })
  const run = async (undo: Answer) => {
    const { transport, sent } = fake((_r, path) => (path === `${M}/approve` ? answer(201, {}) : path === `${M}/unapprove` ? undo : limited))
    const error = (await gitlab(transport).approve(ref, H, 'x').then(() => assert.fail('not refused'), (e) => e)) as HostError
    assert.deepEqual([error.status, error.retryAfter], [429, 9])
    assert.deepEqual(sent.map((r) => `${r.method} ${r.path}`), [`POST ${M}/approve`, `POST ${M}/notes`, `POST ${M}/unapprove`])
    return error.message
  }
  assert.match(await run(answer(201, {})), /^Not approved: the approval was taken back, because the comment that goes with it was not posted/)
  assert.match(await run(limited), /^The approval STANDS on GitLab with no record of who gave it and could not be taken back/)
})

test('approve refused: the approval-password case is sent to the browser, and no password is asked for or sent', async () => {
  const refusedWith = async (approvals: unknown) => {
    const { transport, sent } = fake((r) => (r.method === 'POST' ? answer(401, { message: '401 Unauthorized' }) : approvals))
    const error = (await gitlab(transport).approve(ref, H, 'x').catch((e) => e)) as HostError
    assert.deepEqual(sent.map((r) => r.path), [`${M}/approve`, `${M}/approvals`])
    assert.equal(JSON.stringify(sent).includes('password'), false)
    return error
  }
  const password = await refusedWith({ user_can_approve: true, user_has_approved: false })
  assert.match(password.message, /approve this one in the browser/)
  assert.equal(password.status, 403) // not a lost sign-in
  assert.match((await refusedWith({ user_can_approve: false, user_has_approved: true })).message, /already approved/)
  assert.match((await refusedWith({ user_can_approve: false, user_has_approved: false })).message, /does not let this account approve/)
  assert.equal((await refusedWith(answer(401, {}))).status, 401) // the sign-in itself
})

const changes = (version: string, state = 'requested_changes', drafts: unknown[] = []) =>
  fake((_r, path) =>
    path === '/user' ? ME
    : path === `${M}/draft_notes` ? drafts
    : path === `${M}/reviewers` ? [{ user: { username: 'bob-fixture' }, state: 'requested_changes' }, { user: ME, state }]
    : path === `${M}/draft_notes/bulk_publish` ? answer(204, null)
    : undefined,
    { version }
  )
const posts = (sent: Request[]) => sent.filter((r) => r.method === 'POST').map((r) => [r.path, r.body])

test('change requests: text and state in one call that publishes no draft, and the state is read back', async () => {
  const { transport, sent } = changes('19.8.0-pre')
  await gitlab(transport).requestChanges(ref, H, 'Please bound it.')
  assert.deepEqual(posts(sent), [[`${M}/draft_notes/bulk_publish`, { note: 'Please bound it.', reviewer_state: 'requested_changes', ids: [] }]])
  await assert.rejects(gitlab(changes('19.8.0', 'reviewed').transport).requestChanges(ref, H, 'x'), /Your text was posted, but GitLab lists no change request from this account\. .*activity log may still say/)
  await assert.rejects(gitlab(transport).requestChanges(ref, H, ' '), /needs text/)
})

test('change requests: posted, but not read back: the person is told the text is there, so it is not sent twice', async () => {
  for (const fails of ['/user', `${M}/reviewers`]) {
    const { transport } = fake((_r, path) => (path === fails ? answer(429, {}, { 'retry-after': '9' }) : path === '/user' ? ME : path.endsWith('/bulk_publish') ? answer(204, null) : []))
    const error = (await gitlab(transport).requestChanges(ref, H, 'x').catch((e) => e)) as HostError
    assert.match(error.message, /^Your text was posted, but Tandem could not read back/)
    assert.equal(error.retryAfter, undefined) // nothing may repeat the call by itself
  }
})

test("change requests: a GitLab that would publish the person's drafts is told nothing", async () => {
  const run = async (version: string, drafts: unknown[] = []) => {
    const { transport, sent } = changes(version, 'requested_changes', drafts)
    const error = await gitlab(transport).requestChanges(ref, H, 'x').then(() => null, (e) => e as HostError)
    return { why: error?.message ?? 'ok', posts: posts(sent).length }
  }
  assert.deepEqual(await run('19.5.1-ee'), { why: 'ok', posts: 1 })
  const ran = await run('19.5.1-ee', [{ id: 1 }])
  assert.match(ran.why, /draft comments/)
  assert.equal(ran.posts, 0)
})

// Ordinary agent text that ran /approve on GitLab 16.6: up to there one regex finds quick actions, and it knows no fence
// longer than three backticks (security review of this task).
const README = agentBody({ text: 'Fix the README', lang: 'md', code: 'Run:\n```sh\nnpm test\n```\n/approve' }, 'claude')

test('a GitLab older than 19.3, or of an unknown version, is sent nothing: no comment, edit, approval or change request; reading still works', async () => {
  const refusals: [unknown, RegExp][] = [
    [{ version: '16.6.9-ee' }, /refused: this GitLab is 16\.6\.9-ee, and Tandem posts only to 19\.3 or newer/],
    [{ version: '16.7.0' }, /GitLab is 16\.7\.0/],
    [{ version: '19.2.11-ee' }, /GitLab is 19\.2\.11-ee/],
    [{ version: '9.10' }, /GitLab is 9\.10/],
    [{ version: 'nightly' }, /could not read this GitLab's version, and posts only to 19\.3 or newer/],
    [{ version: 19.5 }, /could not read/],
    [{}, /could not read/],
    [null, /could not read/],
    [answer(404), /could not read/],
    [{ status: 200, headers: {}, body: '<html>19.7</html>' }, /could not read/]
  ]
  for (const [version, why] of refusals) {
    const { transport, sent } = one({}, () => undefined, version)
    const adapter = gitlab(transport)
    for (const write of [
      () => adapter.comment(ref, null, README),
      () => adapter.comment(ref, { path: 'a.ts', side: 'new', newLine: 1, headSha: H, baseSha: B, startSha: S }, README),
      () => adapter.editComment(ref, '5', README),
      () => adapter.approve(ref, H, README),
      () => adapter.requestChanges(ref, H, 'x'),
      () => adapter.canWrite!() // what a review asks before it starts an agent
    ]) await assert.rejects(write, why, JSON.stringify(version))
    assert.deepEqual(sent, [], JSON.stringify(version))
    assert.equal((await adapter.pullRequest(ref)).head.sha, H)
  }
  for (const version of ['19.3.0', '19.3.0-ee', '19.10.2', '20.0.0-pre']) {
    const { transport, sent } = fake(() => note(5), { version })
    await gitlab(transport).canWrite!()
    await gitlab(transport).comment(ref, null, README)
    assert.equal(sent.length, 1, version)
  }
})

test('the version is read once per host, read again after a refusal, and a rate limit on it can be waited for', async () => {
  const { transport, versions } = fake(() => note(5))
  await Promise.all([gitlab(transport).comment(ref, null, 'x'), gitlab(transport).comment(ref, null, 'y')]) // Tandem makes an adapter for each call
  await gitlab(transport).editComment(ref, '5', 'z')
  assert.equal(versions(), 1)
  const old = fake(() => note(5), { version: '19.2.0' })
  for (let i = 0; i < 2; i++) await assert.rejects(gitlab(old.transport).comment(ref, null, 'x'), HostError)
  assert.equal(old.versions(), 2) // a GitLab that was upgraded is taken at the next try
  const busy = (await gitlab(fake(() => note(5), answer(429, {}, { 'retry-after': '9' })).transport).comment(ref, null, 'x').catch((e) => e)) as HostError
  assert.deepEqual([busy.status, busy.retryAfter], [429, 9])
})

test('editComment edits one note by its id, and refuses anything else as an id', async () => {
  const { transport, sent } = fake(() => note(5))
  await gitlab(transport).editComment(ref, '801', 'new')
  assert.deepEqual(sent, [{ method: 'PUT', path: `${M}/notes/801`, body: { body: 'new' } }])
  for (const id of ['../1', '1/2', '', 'x']) await assert.rejects(gitlab(transport).editComment(ref, id, 'x'), /not a comment id/)
  assert.equal(sent.length, 1)
})

test('context: from the target branch, within the caps; no confidential issue and none of another project', async () => {
  const file = (text: string) => ({ encoding: 'base64', content: Buffer.from(text).toString('base64') })
  const blob = (path: string) => ({ type: 'blob', path })
  const issue = (title: string, over = {}) => ({ title, description: 'd'.repeat(5000), web_url: 'https://gitlab.com/i', project_id: 500, confidential: false, ...over })
  const { transport, sent } = one({}, (r, path) => {
    if (path === `${P}/repository/tree`) {
      return r.path.includes('path=docs') ? [{ type: 'tree', path: 'docs/x.md' }, ...Array.from({ length: 7 }, (_, i) => blob(`docs/${i}.md`)), blob('docs/a.png')] : [blob('README.md'), blob('package.json')]
    }
    if (path === `${P}/repository/files/README.md`) return file('\u00E9'.repeat(9000))
    if (path.startsWith(`${P}/repository/files/docs%2F`)) return file('y'.repeat(3000))
    if (path === `${P}/merge_requests`) return [{ iid: 3, title: 'Earlier' }]
    if (path === `${M}/closes_issues`) return [issue('ours'), issue('secret', { confidential: true }), issue('theirs', { project_id: 501 }), { id: 'JIRA-1', title: 'outside' }]
  })
  const context = await gitlab(transport).context(ref)
  assert.equal(Buffer.byteLength(context.readme), 8 * 1024)
  assert.deepEqual(context.docs.map((d) => [d.path, d.text.length]), [['docs/0.md', 3000], ['docs/1.md', 3000], ['docs/2.md', 2192]])
  assert.deepEqual(context.merged, [{ number: 3, title: 'Earlier' }])
  assert.deepEqual(context.issues.map((i) => [i.title, i.body.length]), [['ours', 4096]])
  for (const r of sent.filter((r) => r.path.includes('/repository/'))) assert.ok(r.path.includes('ref=release%2F1'), r.path)
})

test('context: a project with no README and no docs gives none; any other error is not hidden', async () => {
  const empty = one({}, (_r, path) => (path === `${P}/merge_requests` || path === `${M}/closes_issues` ? [] : undefined))
  assert.deepEqual(await gitlab(empty.transport).context(ref), { readme: '', docs: [], merged: [], issues: [] })
  const broken = one({}, (_r, path) => (path === `${P}/repository/tree` ? answer(500) : undefined))
  await assert.rejects(gitlab(broken.transport).context(ref), HostError)
})

test('awaitingMyReview: one page; my own and what names no project are left out; a row is on the host that was asked, whatever address it names; more pages say so', async () => {
  const mr = (iid: unknown, full: string, over = {}) => ({ iid, title: `t${iid}`, updated_at: '2026-01-01T00:00:00Z', author: { username: 'bob-fixture' }, web_url: 'https://gitlab.com/g/p/-/merge_requests/1', references: { full }, ...over })
  const list = [mr(1, 'g/p!1'), mr(2, 'g/p!2', { author: ME }), mr(3, 'nogroup!3'), mr('4', 'g/p!4'), mr(5, 'g/../p!5')]
  const { transport, sent } = fake((_r, path) => (path === '/user' ? ME : answer(200, list, { 'x-next-page': '2' })))
  assert.deepEqual(await gitlab(transport).awaitingMyReview([{ kind: 'gitlab', host: 'git.example.org:8443', path: '' }]), {
    rows: [{ ref: { kind: 'gitlab', host: 'git.example.org:8443', path: 'g/p', number: 1 }, title: 't1', updatedAt: 1767225600000 }],
    complete: false
  })
  assert.equal(sent.length, 2)
  await assert.rejects(gitlab(fake((_r, path) => (path === '/user' ? ME : answer(500))).transport).awaitingMyReview([ref]), HostError) // never "none waiting"
})

test('ids that would leave the project are refused before anything is sent', async () => {
  const { transport, sent } = fake(() => ({}))
  const adapter = gitlab(transport)
  for (const path of ['repo', 'a/../b', 'a/b?x', 'a//b', 'a/b%2Fc', './a']) await assert.rejects(adapter.files({ ...ref, path }), /not a GitLab project/, path)
  await assert.rejects(adapter.files({ ...ref, kind: 'github' }), /not a GitLab project/)
  for (const number of [0, -1, 1.5]) await assert.rejects(adapter.threads({ ...ref, number }), /not a merge request number/)
  await assert.rejects(adapter.pullRequestForBranch(ref, 'a b', H), /not a branch name/)
  assert.equal(sent.length, 0)
})

test("rate limits: retry-after, else the reset against the answer's own clock, else 60 s; a 403 is no rate limit", async () => {
  const wait = async (status: number, headers: Record<string, string>) => ((await gitlab(async () => answer(status, {}, headers)).me().catch((e) => e)) as HostError).retryAfter
  const date = 'Thu, 01 Jan 2026 00:00:00 GMT'
  assert.equal(await wait(429, { 'retry-after': '12' }), 12)
  assert.equal(await wait(429, { date, 'ratelimit-reset': String(Date.parse(date) / 1000 + 40) }), 40)
  assert.equal(await wait(429, {}), 60)
  assert.equal(await wait(403, { 'retry-after': '12' }), undefined)
})

// Through the real HTTPS transport: which address each call goes to, and where the token is.
const TOKEN = 'fixture-token-not-real'
function web(reply: (url: URL) => globalThis.Response) {
  const calls: { url: string; headers: Record<string, string> }[] = []
  const fetchFn = (async (url: URL, init: RequestInit) => {
    calls.push({ url: String(url), headers: init.headers as Record<string, string> })
    return reply(url)
  }) as unknown as typeof fetch
  return { calls, fetchFn }
}

test('an API base with a path: every call, GraphQL included, stays under it, with the token in Authorization only', async () => {
  const { calls, fetchFn } = web(({ pathname: path }) =>
    Response.json(path.endsWith('/graphql') ? { data: { project: { mergeRequest: { diffStats: [{ path: 'a', additions: 1, deletions: 0 }] } } } } : path.endsWith('/7') ? MR : path.endsWith('/approvals') ? { approved_by: [] } : [])
  )
  await gitlab(httpsTransport(fetchFn, 'https://git.example.org/gl/api/v4', `Bearer ${TOKEN}`)).pullRequest({ ...ref, host: 'git.example.org' })
  const base = 'https://git.example.org/gl/api'
  assert.deepEqual(calls.map((c) => c.url).sort(), [`${base}/graphql`, `${base}/v4${M}`, `${base}/v4${M}/approvals`, `${base}/v4${M}/reviewers?per_page=100&page=1`])
  for (const { url, headers } of calls) {
    assert.equal(headers.Authorization, `Bearer ${TOKEN}`)
    assert.deepEqual(Object.entries(headers).filter(([k, v]) => k !== 'Authorization' && v.includes(TOKEN)), [])
    assert.equal(url.includes(TOKEN), false)
  }
})

test('a redirect to object storage is not followed, so it gets no token', async () => {
  const { calls, fetchFn } = web(({ pathname: path }) =>
    path.includes('/repository/files/') ? new Response(null, { status: 302, headers: { location: 'https://storage.example.net/blob?sig=1' } })
    : Response.json(path.endsWith('/7') ? MR : path.endsWith('/tree') ? [{ type: 'blob', path: 'README.md' }] : [])
  )
  await assert.rejects(gitlab(httpsTransport(fetchFn, 'https://gitlab.com/api/v4', `Bearer ${TOKEN}`)).context(ref), /redirect to another origin not followed/)
  assert.ok(calls.some((c) => c.url.includes('/repository/files/')))
  assert.deepEqual([...new Set(calls.map((c) => new URL(c.url).host))], ['gitlab.com'])
})

test("pullRequestsForBranches: a fork's is left out; a cut list or a GitLab that does not know the question answers nothing; a failure is thrown", async () => {
  const mr = (iid: string, sourceBranch: string, sourceProjectId: unknown = 500) => ({ iid, title: 'T', updatedAt: '2026-01-01T00:00:00Z', sourceBranch, diffHeadSha: H, sourceProjectId, targetProjectId: 500 })
  const data = (nodes: unknown[], hasNextPage = false) => ({ data: { project: { mergeRequests: { pageInfo: { hasNextPage }, nodes } } } })
  const ask = (said: unknown, branches = ['a', 'b']) => gitlab(fake(() => said).transport).pullRequestsForBranches!(ref, branches)
  const found = await ask(data([mr('1', 'a'), mr('2', 'a', 501), mr('3', 'b', null)]))
  assert.deepEqual([found.get('a')!.map((p) => p.ref), found.get('b')], [[{ ...ref, number: 1 }], []])
  assert.equal((await ask(data([mr('1', 'a')], true))).size, 0)
  assert.equal((await ask({ errors: [{ message: "doesn't accept argument" }] })).size, 0)
  await assert.rejects(ask(answer(502)), /answered 502/)
})

test('pullRequestsForBranches: a renamed project is asked by the name REST redirects its old path to; its rows keep the name the workspace has; one that is gone fails', async () => {
  const asked: unknown[] = []
  const renamed = (now: unknown) =>
    fake((r, path) => {
      if (path === P) return now
      const to = (r.body as { variables: { path: string } }).variables.path
      asked.push(to)
      const nodes = [{ iid: '4', title: 'T', updatedAt: '2026-01-01T00:00:00Z', sourceBranch: 'a', diffHeadSha: H, sourceProjectId: 500, targetProjectId: 500 }]
      return { data: { project: to === 'new-group/new-name' ? { mergeRequests: { pageInfo: { hasNextPage: false }, nodes } } : null } }
    })
  const found = await gitlab(renamed({ path_with_namespace: 'new-group/new-name' }).transport).pullRequestsForBranches!(ref, ['a', 'b'])
  assert.deepEqual(found.get('a')!.map((p) => p.ref), [{ ...ref, number: 4 }])
  assert.deepEqual([found.get('b'), asked], [[], [ref.path, 'new-group/new-name']])
  await assert.rejects(gitlab(renamed(undefined).transport).pullRequestsForBranches!(ref, ['a']), /answered 404/)
})
