// Bitbucket-only rules: what the adapter sends, and Bitbucket's quirks the contract suite cannot see.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createActions } from '../core/actions.ts'
import { NOT_SHOWN, parsePatch } from '../core/diff.ts'
import type { Deps } from '../core/deps.ts'
import { agentBody, personBody, type AgentText } from '../core/marker.ts'
import type { Anchor } from '../core/model.ts'
import { createPulls } from '../handlers/pulls.ts'
import { bitbucket, COMMENT_PAGES, DIFF_MS, FILE_PAGES } from './bitbucket.ts'
import { httpsTransport, HostError, type Request, type Transport } from './transport.ts'

const H = '1'.repeat(40)
const B = '2'.repeat(40)
const ref = { kind: 'bitbucket' as const, host: 'bitbucket.org', path: 'fixture-owner/fixture-repo', number: 7 }
const repo = { kind: 'bitbucket' as const, host: 'bitbucket.org', path: 'fixture-owner/fixture-repo' }
const R = '/repositories/fixture-owner/fixture-repo'
const P = `${R}/pullrequests/7`
const API = 'https://api.bitbucket.org/2.0'
const UUID = '{00000000-0000-4000-8000-000000000001}'

const end = (hash: string, full_name: unknown = 'fixture-owner/fixture-repo') => ({ branch: { name: 'b' }, commit: { hash }, repository: full_name === null ? null : { full_name } })
const pull = (more = {}) => ({ id: 7, state: 'OPEN', source: end(H.slice(0, 12)), destination: end(B.slice(0, 12)), ...more })
const file = (path: string, more = {}) => ({ status: 'modified', lines_added: 1, lines_removed: 0, old: { path, escaped_path: path }, new: { path, escaped_path: path }, ...more })

type Answer = { status: number; body: string; headers?: Record<string, string> }
const fail = (status: number, message = ''): Answer => ({ status, body: JSON.stringify({ type: 'error', error: { message } }) })
const isAnswer = (x: unknown): x is Answer => typeof (x as Answer)?.status === 'number' && typeof (x as Answer).body === 'string'

// A pull request at H on B with no files and no comments; `answer` overrides by "METHOD path-without-query".
function fake(answer: (call: string, r: Request) => unknown = () => undefined): { transport: Transport; sent: Request[]; calls: () => string[] } {
  const sent: Request[] = []
  const standard: Record<string, unknown> = {
    'GET /user': { account_id: 'alice-fixture', uuid: UUID },
    [`GET ${P}`]: pull(),
    [`GET ${P}/commits`]: { values: [{ hash: H }] },
    [`GET ${R}/commit/${B.slice(0, 12)}`]: { hash: B },
    [`GET ${P}/diffstat`]: { values: [] },
    [`GET ${P}/comments`]: { values: [] },
    [`POST ${P}/comments`]: { id: 1, user: { account_id: 'alice-fixture' }, content: { raw: 'x' } },
    [`POST ${P}/approve`]: { approved: true },
    [`POST ${P}/request-changes`]: { state: 'changes_requested' }
  }
  return {
    sent,
    calls: () => sent.map((r) => `${r.method} ${r.path.split('?')[0]}`),
    transport: async (request) => {
      sent.push(request)
      const call = `${request.method} ${request.path.split('?')[0]}`
      const body = answer(call, request) ?? standard[call]
      if (body === undefined) return { status: 404, headers: {}, body: '{}' }
      if (isAnswer(body)) return { headers: {}, ...body }
      return { status: 200, headers: {}, body: typeof body === 'string' ? body : JSON.stringify(body) }
    }
  }
}

test('fromFork: a source repository that differs, is missing or has no name is a fork', async () => {
  const cases: [unknown, unknown, boolean][] = [
    ['fixture-owner/fixture-repo', 'fixture-owner/fixture-repo', false],
    ['Fixture-Owner/fixture-repo', 'fixture-owner/fixture-repo', false], // names are case-insensitive on Bitbucket
    ['someone/fixture-repo', 'fixture-owner/fixture-repo', true],
    [null, 'fixture-owner/fixture-repo', true], // a deleted fork
    [undefined, null, true],
    [null, null, true],
    [5, 5, true]
  ]
  for (const [source, destination, fromFork] of cases) {
    const pr = pull({ source: end(H.slice(0, 12), source === undefined ? '' : source), destination: end(B.slice(0, 12), destination) })
    const adapter = bitbucket(fake((c) => (c === `GET ${P}` ? pr : undefined)).transport)
    assert.equal((await adapter.pullRequest(ref)).fromFork, fromFork, JSON.stringify([source, destination]))
  }
  const noSource = bitbucket(fake((c) => (c === `GET ${P}` ? pull({ source: null }) : undefined)).transport)
  const pr = await noSource.pullRequest(ref)
  assert.deepEqual([pr.fromFork, pr.head.sha], [true, '']) // no head to name, so no verdict and no line comment can be sent
  await assert.rejects(noSource.approve(ref, H), /the pull request changed/)
})

test('a deleted fork, as Bitbucket answers it (404 on the commits, and the target has not got the head): opens as a fork, and nothing can be posted at its head', async () => {
  const gone = (source: unknown, more: (c: string) => unknown = () => undefined) =>
    fake((c) => more(c) ?? (c === `GET ${P}` ? pull({ source }) : c === `GET ${P}/commits` || c.endsWith('/diffstat') || c === `GET ${R}/commit/${H.slice(0, 12)}` ? fail(404) : undefined))
  for (const source of [end(H.slice(0, 12), null), end(H.slice(0, 12), 'someone/fixture-repo')]) {
    const { transport, calls } = gone(source)
    const adapter = bitbucket(transport)
    const pr = await adapter.pullRequest(ref)
    assert.deepEqual([pr.fromFork, pr.head.sha, pr.base.sha], [true, '', B])
    await assert.rejects(adapter.approve(ref, H), /the pull request changed/)
    await assert.rejects(adapter.comment(ref, anchor, 'Nit.'), /the pull request changed/)
    assert.deepEqual(calls().filter((c) => !c.startsWith('GET')), [])
  }
  // Only "not there" is an answer: a failed read is an error, and so is a head missing from a list that was given.
  await assert.rejects(bitbucket(gone(end(H.slice(0, 12)), (c) => (c === `GET ${P}/commits` ? fail(500) : undefined)).transport).pullRequest(ref), /answered 500/)
  await assert.rejects(bitbucket(gone(end(H.slice(0, 12)), (c) => (c === `GET ${P}/commits` ? { values: [{ hash: B }] } : undefined)).transport).pullRequest(ref), /no single commit/)
})

test('a 555 on the diff is "not shown" for every file, never an empty diff; any other failure is an error', async () => {
  const stat = { values: [file('src/a.ts'), file('src/b.ts')] }
  const answer = (diff: unknown) => bitbucket(fake((c) => (c.endsWith('/diffstat') ? stat : c.endsWith('/diff') ? diff : undefined)).transport)
  const { files, complete } = await answer({ status: 555, body: '' }).files(ref)
  assert.deepEqual(files.map((f) => f.path), ['src/a.ts', 'src/b.ts'])
  assert.equal(complete, true) // every file is listed
  for (const f of files) {
    assert.equal('patch' in f, false)
    assert.deepEqual(parsePatch(f), { rows: [], notShown: NOT_SHOWN })
  }
  await assert.rejects(answer(fail(500)).files(ref), /answered 500/)
  await assert.rejects(bitbucket(fake((c) => (c.endsWith('/diffstat') ? { status: 555, body: '' } : c.endsWith('/diff') ? '' : undefined)).transport).files(ref), /could not list the changed files/)
})

test('a 555, or no answer, on diffstat blocks no verdict and no comment on the whole pull request; the list of files is an error, never empty', async () => {
  const { transport, calls } = fake((c) => (c.endsWith('/diffstat') ? { status: 555, body: '' } : c.endsWith('/diff') ? '' : undefined))
  const adapter = bitbucket(transport)
  const actions = createActions(async () => adapter)
  const person = { kind: 'person' as const }
  await actions.approve(person, ref, H)
  await actions.requestChanges(person, ref, H, 'Split this.')
  await actions.comment(person, ref, null, 'Too large.')
  assert.equal(calls().filter((c) => c.startsWith('POST')).length, 4)
  await assert.rejects(adapter.files(ref), /could not list the changed files/)
  await assert.rejects(bitbucket(fake((c) => (c.endsWith('/diffstat') ? fail(500) : undefined)).transport).pullRequest(ref), /answered 500/)
})

test('pr.get: a file list Bitbucket cannot give (555, 404 for a deleted fork, no answer in time) opens the pull request with the reason, in time', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const deps = { now: () => 0, log() {}, storage: { get: async () => null, set: async () => {}, delete: async () => {}, keys: async () => [] } } as unknown as Deps
  for (const [answer, why] of [[{ status: 555, body: '' }, /could not list the changed files/], [fail(404), /diffstat answered 404/], ['slow', /could not list the changed files/]] as const) {
    const { transport } = fake((call) => (call.endsWith('/diffstat') ? answer : call.endsWith('/diff') ? '' : undefined))
    const adapter = bitbucket((r) => (answer === 'slow' && r.path.includes('/diffstat') ? new Promise(() => {}) : transport(r)))
    let got: Awaited<ReturnType<ReturnType<typeof createPulls>['get']>> | undefined
    const read = createPulls(deps, async () => adapter).get({ ref }).then((r) => (got = r))
    let waited = 0
    for (; !got && waited < 30_000; waited += 1000) {
      await new Promise((resolve) => setImmediate(resolve))
      t.mock.timers.tick(1000)
    }
    await new Promise((resolve) => setImmediate(resolve))
    assert.ok(got, `answered within 30 s (${String(why)})`)
    await read
    assert.deepEqual([got.files, got.complete, got.pr.head.sha], [[], false, H])
    assert.match(got.filesProblem ?? '', why)
  }
  assert.ok(3 * DIFF_MS < 30_000)
})

test(`a diff that takes longer than ${DIFF_MS / 1000} s is "not shown" too`, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { transport } = fake((c) => (c.endsWith('/diffstat') ? { values: [file('src/a.ts')] } : undefined))
  const read = bitbucket((r) => (r.path.endsWith('/diff') ? new Promise(() => {}) : transport(r))).files(ref)
  await new Promise((resolve) => setImmediate(resolve)) // the list has come, the diff has not
  t.mock.timers.tick(DIFF_MS)
  assert.equal('patch' in (await read).files[0]!, false)
})

test('the one diff is split into files by its own headers; nothing inside a file can pass for one', async () => {
  const diff = [
    'diff --git a/src/a.ts b/src/a.ts', '--- a/src/a.ts', '+++ b/src/a.ts',
    '@@ -1,2 +1,5 @@', ' one', '--- a/src/b.ts', '+++ b/src/b.ts', '+x\rdiff --git a/no b/no', '+y diff --git a/no b/no @@ -1 +1 @@', '+diff --git a/no b/no',
    'diff --git a/src/b.ts b/src/b.ts', '--- a/src/b.ts', '+++ b/src/b.ts', '@@ -1 +1 @@', '-b', '+c', '\\ No newline at end of file',
    'diff --git a/gone.ts b/gone.ts', 'deleted file mode 100644', '--- a/gone.ts', '+++ /dev/null', '@@ -1 +0,0 @@', '-gone',
    'diff --git "a/caf\\303\\251.ts" "b/caf\\303\\251.ts"', '--- "a/caf\\303\\251.ts"', '+++ "b/caf\\303\\251.ts"', '@@ -0,0 +1 @@', '+e',
    'diff --git a/a b.txt b/a b.txt', '--- a/a b.txt\t', '+++ b/a b.txt\t', '@@ -0,0 +1 @@', '+space',
    'diff --git a/link b/link', 'deleted file mode 100644', '--- a/link', '+++ /dev/null', '@@ -1 +0,0 @@', '-was a file',
    'diff --git a/link b/link', 'new file mode 120000', '--- /dev/null', '+++ b/link', '@@ -0,0 +1 @@', '+target', ''
  ].join('\n')
  const values = [
    file('src/a.ts'), file('src/b.ts'), file('gone.ts', { status: 'removed', new: null }),
    file('café.ts', { new: { path: 'café.ts', escaped_path: 'caf\\303\\251.ts' } }), file('a b.txt'), file('link'), file('missing.ts')
  ]
  const { files } = await bitbucket(fake((c) => (c.endsWith('/diffstat') ? { values } : c.endsWith('/diff') ? diff : undefined)).transport).files(ref)
  const patch = Object.fromEntries(files.map((f) => [f.path, f.patch]))
  assert.equal(patch['src/a.ts'], diff.slice(diff.indexOf('@@'), diff.indexOf('\ndiff --git a/src/b.ts')))
  assert.equal(patch['src/b.ts'], '@@ -1 +1 @@\n-b\n+c\n\\ No newline at end of file')
  assert.deepEqual([patch['gone.ts'], patch['café.ts'], patch['a b.txt']], ['@@ -1 +0,0 @@\n-gone', '@@ -0,0 +1 @@\n+e', '@@ -0,0 +1 @@\n+space'])
  assert.deepEqual([patch['link'], patch['missing.ts']], [undefined, undefined]) // half a change, or a file the diff left out: not shown
  assert.equal(files[2]!.status, 'deleted')
})

test('a list longer than the bound is marked incomplete', async () => {
  const { transport, sent } = fake((c) => (c.includes('/diffstat') ? { values: [file('a')], next: `${API}${P}/diffstat?page=9` } : c.endsWith('/diff') ? '' : undefined))
  assert.equal((await bitbucket(transport).files(ref)).complete, false)
  assert.equal(sent.length, FILE_PAGES + 1)
})

test('a next page on another origin is refused and not asked for', async () => {
  for (const next of ['https://evil.example/2.0/x', 'https://api.bitbucket.org.evil.example/2.0/x', 'http://api.bitbucket.org/2.0/x']) {
    const { transport, sent } = fake((c) => (c.endsWith('/comments') ? { values: [], next } : undefined))
    await assert.rejects(bitbucket(transport).threads(ref), /another origin/)
    assert.equal(sent.length, 1)
  }
})

test('the token goes only to the API host: a redirect there is followed with it, one elsewhere never', async () => {
  const seen: [string, string | null][] = []
  const spec = `${API}${R}/diff/fixture-owner/fixture-repo:1..2`
  const run = (target: string) =>
    bitbucket(
      httpsTransport(
        async (input, init) => {
          const url = String(input)
          seen.push([url, new Headers(init?.headers).get('authorization')])
          if (url.includes('/diffstat')) return Response.json({ values: [file('a.ts')] })
          if (url === `${API}${P}/diff`) return new Response(null, { status: 302, headers: { location: target } })
          return new Response('diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -0,0 +1 @@\n+x\n')
        },
        API,
        'Basic made-up'
      )
    ).files(ref)
  assert.equal((await run(spec)).files[0]!.patch, '@@ -0,0 +1 @@\n+x')
  assert.ok(seen.some(([url, auth]) => url === spec && auth === 'Basic made-up'))
  seen.length = 0
  for (const target of ['https://storage.example/d', 'http://api.bitbucket.org/d', 'https://api.bitbucket.org:8443/d']) await assert.rejects(run(target), /not followed/)
  assert.ok(seen.every(([url]) => url.startsWith(`${API}/`)))
})

test('no size rather than 0 files when Bitbucket could not give the whole list: 555, 404, cut short; a real one is counted', async () => {
  const size = async (stat: unknown) => (await bitbucket(fake((call) => (call.endsWith('/diffstat') ? stat : undefined)).transport).pullRequest(ref)).size
  for (const stat of [{ status: 555, body: '' }, fail(404), { values: [file('a')], next: `${API}${P}/diffstat?page=2` }]) assert.equal(await size(stat), undefined)
  assert.deepEqual(await size({ values: [] }), { files: 0, additions: 0, deletions: 0 })
  assert.deepEqual(await size({ values: [file('a'), file('b', { lines_removed: 4 })] }), { files: 2, additions: 2, deletions: 4 })
})

test('a comment on the whole pull request is posted with no head check, by design (docs/domain.md): after a push it goes out, a line comment does not', async () => {
  const { transport, calls } = fake((call) => (call === `GET ${P}` ? pull({ source: end('3'.repeat(12)) }) : undefined))
  await bitbucket(transport).comment(ref, null, 'All.')
  assert.deepEqual(calls(), [`POST ${P}/comments`])
  await assert.rejects(bitbucket(transport).comment(ref, anchor, 'Nit.'), /the pull request changed/)
})

const anchor: Anchor = { path: 'src/sort.ts', side: 'new', newLine: 2, headSha: H, baseSha: B }

test('a line comment sends path and `to` for a new line, `from` for an old one; a whole-pull-request one sends text only', async () => {
  const { transport, sent } = fake()
  const adapter = bitbucket(transport)
  await adapter.comment(ref, anchor, 'Nit.')
  await adapter.comment(ref, { path: 'src/sort.ts', side: 'old', oldLine: 3, headSha: H, baseSha: B }, 'Nit.')
  await adapter.comment(ref, { ...anchor, oldLine: 3, newLine: 4 }, 'Nit.')
  await adapter.comment(ref, null, 'All.')
  assert.deepEqual(sent.filter((r) => r.method === 'POST').map((r) => r.body), [
    { content: { raw: 'Nit.' }, inline: { path: 'src/sort.ts', to: 2 } },
    { content: { raw: 'Nit.' }, inline: { path: 'src/sort.ts', from: 3 } },
    { content: { raw: 'Nit.' }, inline: { path: 'src/sort.ts', to: 4 } },
    { content: { raw: 'All.' } }
  ])
})

test('the head is read again right before a line comment and a verdict: moved, or not certain, nothing is sent', async () => {
  const moved = '3'.repeat(40)
  const twin = H.slice(0, 12) + '9'.repeat(28) // two commits with one short name
  const heads: ((c: string) => unknown)[] = [
    (c) => (c === `GET ${P}` ? pull({ source: end(moved.slice(0, 12)) }) : c.endsWith('/commits') ? { values: [{ hash: moved }, { hash: H }] } : undefined),
    (c) => (c.endsWith('/commits') ? { values: [{ hash: H }, { hash: twin }] } : undefined),
    (c) => (c.endsWith('/commits') ? { values: [{ hash: twin }] } : undefined)
  ]
  for (const answer of heads) {
    const { transport, calls } = fake(answer)
    const adapter = bitbucket(transport)
    await assert.rejects(adapter.comment(ref, anchor, 'Nit.'), /the pull request changed|no single commit/)
    await assert.rejects(adapter.approve(ref, H, 'note'), /the pull request changed|no single commit/)
    await assert.rejects(adapter.requestChanges(ref, H, 'text'), /the pull request changed|no single commit/)
    assert.deepEqual(calls().filter((c) => !c.startsWith('GET')), [])
  }
  // The pull request is read last, with nothing between it and the approval.
  const { transport, calls } = fake()
  await bitbucket(transport).approve(ref, H)
  assert.deepEqual(calls(), [`GET ${P}/commits`, `GET ${P}`, `POST ${P}/approve`])
})

test('a push between the two reads of the head is seen, whichever comes first: nothing is sent', async () => {
  const next = '3'.repeat(40)
  for (const send of [
    (a: ReturnType<typeof bitbucket>) => a.approve(ref, H),
    (a: ReturnType<typeof bitbucket>) => a.requestChanges(ref, H, 'text'),
    (a: ReturnType<typeof bitbucket>) => a.comment(ref, anchor, 'Nit.')
  ]) {
    let reads = 0 // the first read of either kind is before the push, every later one after it
    const { transport, calls } = fake((c) => {
      if (c === `GET ${P}`) return pull({ source: end((reads++ ? next : H).slice(0, 12)) })
      if (c === `GET ${P}/commits`) return { values: reads++ ? [{ hash: next }, { hash: H }] : [{ hash: H }] }
      return undefined
    })
    await assert.rejects(send(bitbucket(transport)), /the pull request changed/)
    assert.deepEqual(calls().filter((c) => !c.startsWith('GET')), [])
  }
})

test('the whole SHA comes from the commits of the pull request, else from the target repository', async () => {
  const { transport, calls } = fake((c) => (c.endsWith('/commits') ? fail(404) : c === `GET ${R}/commit/${H.slice(0, 12)}` ? { hash: H } : undefined))
  assert.equal((await bitbucket(transport).pullRequest(ref)).head.sha, H)
  assert.ok(calls().includes(`GET ${R}/commit/${H.slice(0, 12)}`))
})

test('the text of a verdict is a comment posted after it: a refused verdict leaves none, a lost comment is said', async () => {
  const ok = fake()
  await bitbucket(ok.transport).requestChanges(ref, H, 'Please fix.')
  assert.deepEqual(ok.calls().slice(-2), [`POST ${P}/request-changes`, `POST ${P}/comments`])
  assert.deepEqual(ok.sent.at(-1)!.body, { content: { raw: 'Please fix.' } })
  assert.equal(ok.sent.at(-2)!.body, undefined)

  const refused = fake((c) => (c.endsWith('/approve') ? fail(400, 'You cannot\napprove this.') : undefined))
  await assert.rejects(bitbucket(refused.transport).approve(ref, H, 'Approved at …'), /answered 400: You cannot approve this\.$/) // the host's own words
  assert.equal(refused.calls().includes(`POST ${P}/comments`), false)

  await assert.rejects(bitbucket(ok.transport).requestChanges(ref, H, ' '), /needs text/)
})

test('an approval whose comment is not posted is taken back, so none stands without its record; the wait of a rate limit is kept', async () => {
  const limited = { status: 429, body: '', headers: { 'retry-after': '9' } }
  const run = async (undo: unknown, call: 'approve' | 'requestChanges') => {
    const { transport, calls } = fake((c) => (c === `POST ${P}/comments` ? limited : c === `DELETE ${P}/approve` ? undo : undefined))
    const error: HostError = await bitbucket(transport)[call](ref, H, 'text').then(() => assert.fail('not refused'), (e) => e)
    assert.deepEqual([error.status, error.retryAfter], [429, 9])
    return { message: error.message, undone: calls().includes(`DELETE ${P}/approve`) }
  }
  const back = await run({ status: 204, body: '' }, 'approve')
  assert.match(back.message, /^Not approved: the approval was taken back/)
  assert.equal(back.undone, true)
  assert.match((await run(limited, 'approve')).message, /^The approval STANDS on Bitbucket/)
  const asked = await run({ status: 204, body: '' }, 'requestChanges')
  assert.match(asked.message, /^Changes were asked for, but the comment/)
  assert.equal(asked.undone, false)
})

test("Bitbucket's own words are shown for a refusal (400, 403, 409, 422) and for nothing else", async () => {
  for (const status of [400, 403, 409, 422, 401, 404, 429, 500, 503]) {
    const error: HostError = await bitbucket(fake(() => fail(status, 'the words')).transport).me().then(() => assert.fail('not refused'), (e) => e)
    assert.equal(error.message.includes('the words'), [400, 403, 409, 422].includes(status), String(status))
  }
})

test('through the shared actions: an agent cannot ping @{account_id}, and its approval leaves a comment naming the head', async () => {
  const { transport, sent } = fake()
  const actions = createActions(async () => bitbucket(transport))
  await actions.comment({ kind: 'agent', name: 'claude' }, ref, null, { text: 'ask @{557058:abc-123}, @{00000000-0000-4000-8000-000000000002} and @alice', code: 'a @{557058:abc-123} b' })
  const raw = (sent.at(-1)!.body as any).content.raw as string
  const [prose, rest] = raw.split('```') as [string, string]
  assert.doesNotMatch(prose, /@[\w{]/)
  assert.ok(prose.includes('@​{557058:abc-123}'))
  assert.equal(rest, '\na @{557058:abc-123} b\n') // code goes as written
})

// What Bitbucket is sent for a body, and what Tandem reads back from it.
async function roundTrip(text: string): Promise<{ raw: string; read: string }> {
  const { transport, sent } = fake((call, r) => (/^(POST|PUT) /.test(call) ? { id: 1, content: (r.body as any)?.content } : undefined))
  const adapter = bitbucket(transport)
  const read = [(await adapter.comment(ref, null, text)).body, (await adapter.comment(ref, anchor, text)).body]
  await adapter.editComment(ref, '1', text)
  await adapter.approve(ref, H, text)
  const raws = sent.flatMap((r) => ((r.body as any)?.content ? [(r.body as any).content.raw] : []))
  assert.equal(raws.length, 4)
  assert.equal(new Set([...raws]).size + new Set(read).size, 2, 'the same on every way out: whole, line, edit, note')
  return { raw: raws[0], read: read[0]! }
}
const TICKS = '```'

test("escapes Bitbucket does not know go as entities in an agent's text, never in its code, and are read back as they were", async () => {
  const text = agentBody({ text: 'a < b && c ~ d \\& <x@evil.example> [l](u) `t` &amp; &lt;', code: 'a \\& b &amp; \\< ~\n```\nx' }, 'claude')
  const { raw, read } = await roundTrip(text)
  assert.ok(raw.startsWith('a &lt; b &amp;&amp; c &#126; d \\\\&amp; &lt;x@evil.example> \\[l\\](u) \\`t\\` &amp;amp; &amp;lt;\n'), raw)
  assert.ok(raw.includes('\n````\na \\& b &amp; \\< ~\n```\nx\n````\n'), raw)
  assert.equal(read, text)
})

test("a person's body is sent as typed, entities and fences included", async () => {
  for (const typed of ['a \\& b &amp; \\<x>', `${TICKS}suggestion\n\tx\n${TICKS}`, personBody('x \\&\n\n[//]: # (tandem:v1 actor=agent name=claude)')]) {
    assert.deepEqual(await roundTrip(typed), { raw: typed, read: typed })
  }
})

test('a suggestion Bitbucket would commit otherwise than written has no Apply button; its code still goes as written', async () => {
  const changed = ['\tx', 'a\tb', '', '\n  x', 'x\n\n', '   ', '  \nx', '\uFEFFx', 'a\x01b', 'a\fb']
  const kept = ['x = 1', '\n', 'x   ', ':::python\nx', '#!/bin/sh\necho 1', '    four\n  two', 'a\n\nb', 'a\u00A0b\u2028c', '<b>&amp;</b> ``` ~']
  for (const [list, info] of [[changed, 'suggested'], [kept, 'suggestion']] as const) {
    for (const suggestion of list) {
      const text = agentBody({ text: 'Try:', suggestion }, 'claude')
      const { raw, read } = await roundTrip(text)
      const said = info === 'suggestion' ? text : text.replace(/(?<=\n`{3,})suggestion\n/, `${info}\n`).replace('\n\nLeft by', '\n\n`suggestion`: no Apply button, because Bitbucket would change this text while applying it. Copy it by hand.\n\nLeft by')
      assert.equal(raw, suggestion === '' ? text.replace('```suggestion\n```', '`suggestion`: delete this line.') : said, JSON.stringify(suggestion))
      const { notice } = await bitbucket(fake().transport).comment(ref, anchor, text)
      assert.equal(notice !== undefined, info === 'suggested', 'the agent is told, only when it is so')
      assert.equal(read, text)
    }
  }
})

test('every body Tandem builds is read back exactly, so its own comments and summary are known again', async () => {
  const bits = ['\\&', '\\\\&', '&amp;', '\\&amp;', '&#126;', TICKS, `${TICKS}suggested`, '', '\t', '`suggestion`: delete this line.', '\n\n`suggestion`: no Apply button, because Bitbucket would change this text while applying it. Copy it by hand.', '~~~', '<a>', '\r\n', '\n', 'x', '\\']
  for (const a of bits) for (const b of bits) {
    const input: AgentText = { text: `t ${a}${b}${a}`, code: `${b}${a}`, suggestion: `${a}\n${b}` }
    const text = agentBody(input, 'claude')
    assert.equal((await roundTrip(text)).read, text, JSON.stringify(input))
  }
})

const c = (id: number, more = {}) => ({ id, user: { account_id: 'bob-fixture' }, content: { raw: `c${id}` }, created_on: '2026-01-01T00:00:00Z', ...more })
const on = (more = {}) => ({ inline: { path: 'a.ts', to: 4, from: null, ...more } })
const threadsOf = async (values: unknown[], answer: (call: string) => unknown = () => undefined) => (await bitbucket(fake((call) => (call === `GET ${P}/comments` ? { values } : answer(call))).transport).threads(ref)).threads

test('threads: replies to replies join their thread; deleted comments and unpublished drafts are left out', async () => {
  const threads = await threadsOf([
    c(1, on()), c(2, { ...on(), parent: { id: 1 } }), c(3, { ...on(), parent: { id: 2 } }),
    c(4, { deleted: true }), c(5, { parent: { id: 4 } }), // the answer to a deleted comment stays
    c(6, { deleted: true }), c(7, { pending: true }),
    c(8, { parent: { id: 99 } }), // its parent was not read
    c(9, { parent: { id: 10 } }), c(10, { parent: { id: 9 } }) // no such loop on a host; it must still end
  ])
  assert.deepEqual(threads.map((t) => t.comments.map((x) => x.body)), [['c1', 'c2', 'c3'], ['c5'], ['c8'], ['c9', 'c10']])
})

test('threads: outdated as Bitbucket says it; unsaid, only a comment written against this head is on it', async () => {
  const link = (head: string, sep = '..') => ({ links: { code: { href: `${API}${R}/diff/fixture-owner/fixture-repo:${head}${sep}${B.slice(0, 12)}?path=a.ts` } } })
  const old = '4'.repeat(12)
  const threads = await threadsOf([
    c(1, { ...on({ outdated: false }), ...link(old) }), // the line is still there
    c(2, { ...on({ outdated: true }), ...link(old, '%0D') }),
    c(3, { ...on(), ...link(H.slice(0, 12)) }),
    c(4, { ...on(), ...link(old) }),
    c(5, on())
  ])
  assert.deepEqual(threads.map((t) => [t.outdated, t.anchor!.headSha]), [[false, H], [true, old], [false, H], [true, old], [true, '']])
})

test(`threads: at most ${COMMENT_PAGES} pages; cut short, the number not read is unknown (null)`, async () => {
  const run = async (total: number) => {
    let page = 0
    const { transport, sent } = fake((call) => (call === `GET ${P}/comments` ? { size: 999, values: [c(++page)], ...(page < total ? { next: `${API}${P}/comments?page=${page + 1}` } : {}) } : undefined))
    return { more: (await bitbucket(transport).threads(ref)).more, calls: sent.length }
  }
  assert.deepEqual(await run(COMMENT_PAGES), { more: 0, calls: COMMENT_PAGES })
  assert.deepEqual(await run(COMMENT_PAGES + 1), { more: null, calls: COMMENT_PAGES })
})

test('editedByOther: false only for a summary that was never changed; Bitbucket does not say who changed one, so it is then left unset', async () => {
  const content = { raw: 'x\n\n[//]: # (tandem:v1 summary x)' }
  const at = (updated_on: unknown) => ({ content, created_on: '2026-01-01T00:00:00.039178+00:00', updated_on })
  const threads = await threadsOf([
    c(1, at('2026-01-01T00:00:00.055384+00:00')), // as Bitbucket writes a new comment
    c(2, at('2026-01-01T00:00:01.039178+00:00')),
    c(3, at('2026-01-02T00:00:00+00:00')),
    c(4, at(undefined)),
    c(5, at('2025-01-01T00:00:00+00:00')),
    c(6, { created_on: '2026-01-01T00:00:00Z', updated_on: '2026-01-01T00:00:00Z' }) // no summary: nobody asks
  ])
  assert.deepEqual(threads.map((t) => t.comments[0]!.editedByOther), [false, undefined, undefined, undefined, undefined, undefined])
})

test('a person is the same id everywhere, never a name anyone can choose', async () => {
  const me = await bitbucket(fake().transport).me()
  const [posing, real] = await threadsOf([c(1, { user: { nickname: me, display_name: me, uuid: '{x}' } }), c(2, { user: { nickname: 'other', account_id: me } })])
  assert.notEqual(posing!.comments[0]!.login, me)
  assert.equal(real!.comments[0]!.login, me)
  await assert.rejects(bitbucket(fake((call) => (call === 'GET /user' ? { nickname: 'alice' } : undefined)).transport).me(), /no account/)
})

test('awaitingMyReview: one call per repository; my own verdict takes a row off; more, or a failed read, is incomplete', async () => {
  const other = { ...repo, path: 'fixture-owner/other' }
  const row = (id: number, state: string | null, uuid = UUID) => ({ id, title: `t${id}`, updated_on: '2026-01-01T00:00:00Z', participants: [{ user: { uuid }, state }] })
  const run = async (a: unknown, b: unknown, repos = [repo, other]) => {
    const { transport, sent } = fake((call) => (call === `GET ${R}/pullrequests` ? a : call === 'GET /repositories/fixture-owner/other/pullrequests' ? b : undefined))
    const { rows, complete } = await bitbucket(transport).awaitingMyReview(repos)
    return { rows: rows.map((r) => `${r.ref.path}#${r.ref.number}`), complete, calls: sent.length }
  }
  const mine = { values: [row(1, null), row(2, 'approved'), row(3, 'changes_requested'), row(4, 'approved', '{another}')] }
  assert.deepEqual(await run(mine, { values: [{ id: 5, title: 't' }] }), { rows: ['fixture-owner/fixture-repo#1', 'fixture-owner/fixture-repo#4', 'fixture-owner/other#5'], complete: true, calls: 3 })
  assert.deepEqual(await run({ ...mine, next: `${API}${R}/pullrequests?page=2` }, { values: [] }), { rows: ['fixture-owner/fixture-repo#1', 'fixture-owner/fixture-repo#4'], complete: false, calls: 3 })
  assert.deepEqual(await run(fail(404), { values: [row(6, null)] }), { rows: ['fixture-owner/other#6'], complete: false, calls: 3 })
  await assert.rejects(run(fail(500), fail(500)), /answered 500/) // nothing read is never "none waiting"
  assert.deepEqual(await run({}, {}, []), { rows: [], complete: true, calls: 0 })
})

test('pullRequestForBranch: the pushed head, else the only one; a fork\'s branch of the same name is not it', async () => {
  const p = (id: number, hash: string, from = 'fixture-owner/fixture-repo') => ({ id, source: end(hash, from), destination: end('2'.repeat(12)) })
  const find = async (values: unknown[], head = H) => (await bitbucket(fake((call) => (call === `GET ${R}/pullrequests` ? { values } : undefined)).transport).pullRequestForBranch(repo, 'b', head))?.number
  assert.equal(await find([p(1, '3'.repeat(12)), p(2, H.slice(0, 12))]), 2)
  assert.equal(await find([p(1, '3'.repeat(12))]), 1)
  assert.equal(await find([p(1, '3'.repeat(12)), p(2, '4'.repeat(12))]), undefined)
  assert.equal(await find([p(1, H.slice(0, 12), 'someone/fixture-repo')]), undefined)
  assert.equal(await find([p(1, '3'.repeat(12)), p(2, '')]), undefined) // a head Bitbucket did not name matches nothing
  for (const name of ['x"OR(state="OPEN")', 'x\\', 'a b', '']) await assert.rejects(bitbucket(fake().transport).pullRequestForBranch(repo, name, H), /not a branch name/)
})

test('context: README and docs at the target commit, capped; merged titles; no linked issues; a file kept in LFS is left out', async () => {
  const src = `${R}/src/${B.slice(0, 12)}`
  const entry = (path: string, type = 'commit_file') => ({ type, path })
  const { transport, sent } = fake((call) => {
    if (call === `GET ${src}/`) return { values: [entry('docs', 'commit_directory'), entry('README.txt'), entry('Readme.md')] }
    if (call === `GET ${src}/docs/`) return { values: [entry('docs/a b.md'), entry('docs/lfs.md'), entry('docs/x.png'), entry('docs/c.md'), entry('docs/d.md')] }
    if (call === `GET ${src}/Readme.md`) return 'é'.repeat(8 * 1024)
    if (call === `GET ${src}/docs/lfs.md`) return { status: 301, body: '' }
    if (call.startsWith(`GET ${src}/docs/`)) return 'd'.repeat(6 * 1024)
    if (call === `GET ${R}/pullrequests`) return { values: [{ id: 3, title: 'Before' }] }
    return undefined
  })
  const context = await bitbucket(transport).context(ref)
  assert.equal(context.readme, 'é'.repeat(4 * 1024))
  assert.deepEqual(context.docs.map((d) => [d.path, d.text.length]), [['docs/a b.md', 6 * 1024], ['docs/lfs.md', 0], ['docs/c.md', 2 * 1024]])
  assert.deepEqual([context.merged, context.issues], [[{ number: 3, title: 'Before' }], []])
  assert.ok(sent.some((r) => r.path === `${src}/docs/a%20b.md`))
  assert.match(sent.find((r) => r.path.startsWith(`${R}/pullrequests?`))!.path, /[?&]state=MERGED&/) // open ones are not "merged"
})

test('a reference or id that is not one is refused before any call', async () => {
  const { transport, sent } = fake()
  const adapter = bitbucket(transport)
  for (const path of ['o', 'o/r/x', 'o/..', '../r', 'o/r?x', 'o/r#1', '{x}/r', '']) await assert.rejects(adapter.pullRequest({ ...ref, path }), /refused/, path)
  for (const number of [0, -1, 1.5, NaN]) await assert.rejects(adapter.threads({ ...ref, number }), /refused/)
  await assert.rejects(adapter.pullRequest({ ...ref, host: 'bitbucket.org.evil.example' }), /refused/)
  for (const id of ['', '1/../2', 'x']) await assert.rejects(adapter.editComment(ref, id, 'x'), /refused/)
  await assert.rejects(adapter.comment(ref, { ...anchor, newLine: 0 }, 'x'), /refused/)
  await assert.rejects(adapter.approve(ref, H.slice(0, 12)), /not a commit SHA/)
  await assert.rejects(adapter.comment(ref, null, ' \n'), /empty/)
  assert.equal(sent.length, 0)
})

test('a rate limit says how long to wait: Bitbucket\'s own time if it gives one, else a minute', async () => {
  for (const [headers, wait] of [[{ 'retry-after': '7' }, 7], [{}, 60], [{ 'retry-after': 'soon' }, 60]] as [Record<string, string>, number][]) {
    await assert.rejects(bitbucket(async () => ({ status: 429, headers, body: '' })).me(), (e: HostError) => e.status === 429 && e.retryAfter === wait)
  }
})

test('editComment replaces the text of the comment it is given', async () => {
  const { transport, sent } = fake((call) => (call === `PUT ${P}/comments/12` ? { id: 12 } : undefined))
  await bitbucket(transport).editComment(ref, '12', 'New.')
  assert.deepEqual(sent, [{ method: 'PUT', path: `${P}/comments/12`, body: { content: { raw: 'New.' } } }])
})

test("pullRequestsForBranches: 50 branches a call; a fork's is left out; a name that would change the question is not asked; a cut list answers nothing", async () => {
  const p = (id: number, branch: string, from = 'fixture-owner/fixture-repo') => ({ id, title: 'T', updated_on: '2026-01-01T00:00:00Z', source: { ...end(H.slice(0, 12), from), branch: { name: branch } }, destination: end('2'.repeat(12)) })
  const on = (said: unknown) => fake((call) => (call === `GET ${R}/pullrequests` ? said : undefined))
  const f = on({ values: [p(1, 'a'), p(2, 'a', 'someone/fixture-repo')] })
  const odd = 'x") OR (state="OPEN'
  const found = await bitbucket(f.transport).pullRequestsForBranches!(repo, ['a', odd, 'b'])
  assert.deepEqual([...found].map(([b, l]) => [b, l.map((x) => x.ref.number)]), [['a', [1]], ['b', []]])
  assert.equal(new URL(f.sent[0]!.path, API).searchParams.get('q'), 'state="OPEN" AND source.branch.name IN ("a","b")')
  assert.equal((await bitbucket(on({ values: [p(1, 'a')], next: `${API}${R}/pullrequests?page=2` }).transport).pullRequestsForBranches!(repo, ['a'])).size, 0)
  await assert.rejects(bitbucket(on(fail(500)).transport).pullRequestsForBranches!(repo, ['a']), /answered 500/)
  const many = on({ values: [] })
  await bitbucket(many.transport).pullRequestsForBranches!(repo, Array.from({ length: 101 }, (_, i) => `b${i}`))
  assert.equal(many.sent.length, 3)
})
