// GitHub-only rules: what the adapter sends, and GitHub's quirks the contract suite cannot see.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Anchor } from '../core/model.ts'
import { github, THREAD_PAGES } from './github.ts'
import type { Request, Transport } from './transport.ts'

const H = '1111111111111111111111111111111111111111'
const B = '2222222222222222222222222222222222222222'
const ref = { kind: 'github' as const, host: 'github.com', path: 'fixture-owner/fixture-repo', number: 7 }

// Answers by a function of the request; records what was sent.
function fake(answer: (r: Request) => unknown): { transport: Transport; sent: Request[] } {
  const sent: Request[] = []
  return {
    sent,
    transport: async (request) => {
      sent.push(request)
      const body = answer(request)
      return body === undefined ? { status: 404, headers: {}, body: '{}' } : { status: 200, headers: {}, body: JSON.stringify(body) }
    }
  }
}

test('a line comment sends commit_id, path, line and side for an added, a removed and an unchanged line', async () => {
  const { transport, sent } = fake(() => ({ id: 1, user: { login: 'alice-fixture' }, body: 'x' }))
  const adapter = github(transport)
  const base = { path: 'src/sort.ts', headSha: H, baseSha: B }
  const cases: [Anchor, unknown][] = [
    [{ ...base, side: 'new', newLine: 2 }, { line: 2, side: 'RIGHT' }], // added
    [{ ...base, side: 'old', oldLine: 2 }, { line: 2, side: 'LEFT' }], // removed
    [{ ...base, side: 'new', oldLine: 3, newLine: 4 }, { line: 4, side: 'RIGHT' }] // unchanged: GitHub takes the new line
  ]
  for (const [anchor] of cases) await adapter.comment(ref, anchor, 'Nit.')
  assert.deepEqual(
    sent.map((r) => [r.method, r.path, r.body]),
    cases.map(([, where]) => ['POST', '/repos/fixture-owner/fixture-repo/pulls/7/comments', { body: 'Nit.', commit_id: H, path: 'src/sort.ts', ...(where as object) }])
  )
})

const pull = (head: unknown, base: unknown) => ({ number: 7, state: 'open', user: { login: 'bob-fixture' }, head, base })

test('fromFork: a head repository that is missing or has no id counts as a fork', async () => {
  const cases: [unknown, unknown, boolean][] = [
    [{ sha: H, repo: { id: 5 } }, { sha: B, repo: { id: 5 } }, false],
    [{ sha: H, repo: { id: 6 } }, { sha: B, repo: { id: 5 } }, true],
    [{ sha: H, repo: null }, { sha: B, repo: { id: 5 } }, true],
    [{ sha: H, repo: {} }, { sha: B, repo: {} }, true]
  ]
  for (const [head, base, fromFork] of cases) {
    const adapter = github(fake((r) => (r.path === '/graphql' ? { data: { repository: { pullRequest: { latestOpinionatedReviews: { nodes: [] } } } } } : pull(head, base))).transport)
    assert.equal((await adapter.pullRequest(ref)).fromFork, fromFork, JSON.stringify(head))
  }
})

const comment = (n: number) => ({ databaseId: n, author: { login: 'alice-fixture' }, body: `c${n}`, createdAt: '2026-01-01T00:00:00Z', url: `u${n}`, commit: { oid: H }, originalCommit: { oid: H } })

test('threads: a thread with more than one page of comments is read to the end; a PENDING review is not a thread', async () => {
  const { transport, sent } = fake((r) => {
    const body = r.body as { query: string; variables: { cursor: string | null } } | undefined
    if (r.path === '/graphql' && body!.query.includes('reviewThreads')) {
      return { data: { repository: { pullRequest: { baseRefOid: B, reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [
        { id: 'PRRT_fixture1', isResolved: false, isOutdated: false, path: 'a.ts', line: 1, diffSide: 'RIGHT',
          comments: { pageInfo: { hasNextPage: true, endCursor: 'cur1' }, nodes: [comment(1), comment(2)] } }
      ] } } } } }
    }
    if (r.path === '/graphql') {
      const last = body!.variables.cursor === 'cur2'
      return { data: { node: { comments: { pageInfo: { hasNextPage: !last, endCursor: 'cur2' }, nodes: last ? [comment(5)] : [comment(3), comment(4)] } } } }
    }
    if (r.path.includes('/issues/7/comments')) return []
    if (r.path.endsWith('/reviews?per_page=100')) return [
      { id: 41, user: { login: 'alice-fixture' }, state: 'PENDING', body: 'my draft', html_url: 'u' },
      { id: 42, user: { login: 'bob-fixture' }, state: 'COMMENTED', body: 'posted', html_url: 'u' }
    ]
    return undefined
  })
  const { threads, more } = await github(transport).threads(ref)
  assert.equal(more, 0)
  assert.deepEqual(threads[0]!.comments.map((c) => c.body), ['c1', 'c2', 'c3', 'c4', 'c5'])
  assert.deepEqual(threads.slice(1).map((t) => t.comments[0]!.body), ['posted'])
  // The thread id and cursors went in the body, not the path.
  assert.deepEqual(sent.filter((r) => r.path === '/graphql').length, 3)
  assert.equal((sent[1]!.body as any).variables.id, 'PRRT_fixture1')
})

// A pull request with `pages` pages of 100 pull-request-level comments; GitHub's total says how many there are.
function manyComments(pages: number, threadPages = 1): { transport: Transport; sent: Request[] } {
  const sent: Request[] = []
  const ok = (body: unknown, link?: string) => ({ status: 200, headers: (link ? { link } : {}) as Record<string, string>, body: JSON.stringify(body) })
  return {
    sent,
    transport: async (request) => {
      sent.push(request)
      if (request.path === '/graphql') {
        const page = Number((request.body as any).variables.cursor ?? 0) + 1
        return ok({ data: { repository: { pullRequest: { baseRefOid: B, comments: { totalCount: pages * 100 },
          reviewThreads: { pageInfo: { hasNextPage: page < threadPages, endCursor: String(page) }, nodes: [] } } } } })
      }
      if (request.path.includes('/reviews')) return ok([])
      const page = Number(/[?&]page=(\d+)/.exec(request.path)?.[1] ?? 1)
      const items = Array.from({ length: 100 }, (_, i) => ({ id: page * 1000 + i, user: { login: 'x' }, body: 'spam' }))
      const next = page < pages ? `<https://api.github.com/repos/fixture-owner/fixture-repo/issues/7/comments?per_page=100&page=${page + 1}>; rel="next"` : undefined
      return ok(items, next)
    }
  }
}

test(`threads: at most ${THREAD_PAGES} pages; under and at the bound everything is read`, async () => {
  // One GraphQL page and one page of reviews leave THREAD_PAGES - 2 for pull-request-level comments.
  for (const pages of [THREAD_PAGES - 3, THREAD_PAGES - 2]) {
    const { transport, sent } = manyComments(pages)
    const { threads, more } = await github(transport).threads(ref)
    assert.equal(threads.length, pages * 100, `${pages} pages`)
    assert.equal(more, 0)
    assert.equal(sent.length, pages + 2)
  }
})

test('threads: over the bound, what was read comes back with the exact number not read', async () => {
  const { transport, sent } = manyComments(25) // 2,500 comments, about as many as octocat/Hello-World#1 has
  const { threads, more } = await github(transport).threads(ref)
  assert.equal(sent.length, THREAD_PAGES)
  assert.equal(threads.length, (THREAD_PAGES - 2) * 100)
  assert.equal(more, 2500 - (THREAD_PAGES - 2) * 100)
})

test('threads: cut inside the line threads, the count is unknown (null), and the bound still holds', async () => {
  const { transport, sent } = manyComments(1, 50)
  const { more } = await github(transport).threads(ref)
  assert.equal(sent.length, THREAD_PAGES)
  assert.equal(more, null)
})

// The reviewer's case on pull request 8: 8 pages of reviews, oldest first. Page 1 has bob APPROVED; page 3
// has bob and carol CHANGES_REQUESTED; page 8 has them COMMENTED. GitHub's latestOpinionatedReviews gives
// each reviewer's latest APPROVED or CHANGES_REQUESTED review whatever the paging.
test("pullRequest: each reviewer's latest verdict, however many reviews come after it", async () => {
  const review = (login: string, state: string) => ({ id: 1, user: { login }, state })
  const pages: Record<number, unknown[]> = { 1: [review('bob', 'APPROVED')], 3: [review('bob', 'CHANGES_REQUESTED'), review('carol', 'CHANGES_REQUESTED')], 8: [review('bob', 'COMMENTED'), review('carol', 'COMMENTED')] }
  const base = 'https://api.github.com/repos/fixture-owner/fixture-repo/pulls/7/reviews?per_page=100'
  const sent: Request[] = []
  const transport: Transport = async (request) => {
    sent.push(request)
    const ok = (body: unknown, headers: Record<string, string> = {}) => ({ status: 200, headers, body: JSON.stringify(body) })
    if (request.path === '/graphql') {
      return ok({ data: { repository: { pullRequest: { latestOpinionatedReviews: { nodes: [
        { author: { login: 'bob' }, state: 'CHANGES_REQUESTED' },
        { author: { login: 'carol' }, state: 'CHANGES_REQUESTED' },
        { author: null, state: 'APPROVED' } // a deleted account
      ] } } } } })
    }
    if (!request.path.includes('/reviews')) return ok({ ...pull({ sha: H, repo: { id: 5 } }, { sha: B, repo: { id: 5 } }), requested_reviewers: [{ login: 'dave' }] })
    const page = Number(/[?&]page=(\d+)/.exec(request.path)?.[1] ?? 1)
    const link = page < 8 ? `<${base}&page=${page + 1}>; rel="next", <${base}&page=8>; rel="last"` : ''
    return ok([...Array.from({ length: 100 - (pages[page]?.length ?? 0) }, () => review(`x${page}`, 'COMMENTED')), ...(pages[page] ?? [])], link ? { link } : {})
  }
  const pr = await github(transport).pullRequest(ref)
  assert.deepEqual(pr.reviewers, [
    { login: 'bob', verdict: 'changes_requested' },
    { login: 'carol', verdict: 'changes_requested' },
    { login: 'ghost', verdict: 'approved' },
    { login: 'dave', verdict: 'none' }
  ])
  assert.equal(sent.filter((r) => r.path.includes('/reviews')).length, 0, 'no review pages are read for verdicts')
  assert.deepEqual((sent.find((r) => r.path === '/graphql')!.body as any).variables, { owner: 'fixture-owner', name: 'fixture-repo', number: 7 })
})

test('editComment edits one comment of the pull request by its id, and refuses anything else as an id', async () => {
  const { transport, sent } = fake(() => ({ id: 5 }))
  const adapter = github(transport)
  await adapter.editComment(ref, '5', 'New text')
  assert.deepEqual(sent, [{ method: 'PATCH', path: '/repos/fixture-owner/fixture-repo/issues/comments/5', body: { body: 'New text' } }])
  for (const id of ['', 'x', '5/../6', '-1']) await assert.rejects(adapter.editComment(ref, id, 'x'), /not a comment id/)
  await assert.rejects(adapter.editComment(ref, '5', ' '), /empty comment/)
  assert.equal(sent.length, 1)
})

const b64 = (text: string) => ({ type: 'file', encoding: 'base64', content: Buffer.from(text).toString('base64') })
const CTX = '/repos/fixture-owner/fixture-repo'

test('context: README and docs come from the target branch, the caps hold, and issues of other repositories are left out', async () => {
  const issue = (title: string, databaseId: number | null) => ({ title, body: 'b'.repeat(10_000), url: 'u', repository: { databaseId } })
  const { transport, sent } = fake((r) => {
    if (r.path === `${CTX}/pulls/7`) return pull({ sha: H, ref: 'evil', repo: { id: 5 } }, { sha: B, ref: 'release/1', repo: { id: 5 } })
    if (r.path === `${CTX}/readme?ref=release%2F1`) return b64('é'.repeat(8000))
    if (r.path === `${CTX}/contents/docs?ref=release%2F1`) return [{ type: 'dir', name: 'x.md' }, { type: 'file', name: 'a.png' }, ...[1, 2, 3, 4, 5, 6].map((n) => ({ type: 'file', name: `${n} é.md` }))]
    if (r.path.startsWith(`${CTX}/contents/docs/`)) return b64('d'.repeat(3000))
    if (r.path.startsWith(`${CTX}/pulls?state=closed`)) return [{ number: 1, title: 'One', merged_at: 'x' }, { number: 2, title: 'Closed', merged_at: null }]
    if (r.path === '/graphql') return { data: { repository: { databaseId: 5, pullRequest: { closingIssuesReferences: { nodes: [issue('ours', 5), issue('other', 6), issue('unknown', null)] } } } } }
    return undefined
  })
  const c = await github(transport).context(ref)
  assert.equal(c.readme, 'é'.repeat(4096))
  assert.deepEqual(c.docs.map((d) => [d.path, d.text.length]), [['docs/1 é.md', 3000], ['docs/2 é.md', 3000], ['docs/3 é.md', 2192]])
  assert.deepEqual(c.merged, [{ number: 1, title: 'One' }])
  assert.deepEqual(c.issues.map((i) => [i.title, i.body.length]), [['ours', 4096]])
  for (const r of sent) if (/readme|contents/.test(r.path)) assert.ok(r.path.endsWith('?ref=release%2F1'), r.path)
})

test('context: a repository with no README and no docs gives none; any other error is not hidden', async () => {
  const answers = (status: number): Transport => async (r) => {
    if (/readme|contents/.test(r.path)) return { status, headers: {}, body: '{}' }
    const body = r.path === '/graphql' ? { data: { repository: { databaseId: 5, pullRequest: null } } } : r.path.includes('?state=closed') ? [] : pull({ sha: H }, { sha: B, ref: 'main' })
    return { status: 200, headers: {}, body: JSON.stringify(body) }
  }
  assert.deepEqual(await github(answers(404)).context(ref), { readme: '', docs: [], merged: [], issues: [] })
  await assert.rejects(github(answers(500)).context(ref), /answered 500/)
})

test("rate limits: retry-after, else the primary limit's reset, else 60 s; a plain 403 is no rate limit", async () => {
  const date = 'Tue, 15 Dec 2026 00:00:00 GMT'
  const reset = String(Date.parse(date) / 1000 + 90)
  const cases: [number, Record<string, string>, string, number | undefined][] = [
    [403, { 'retry-after': '7', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset }, '{}', 7],
    [403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset, date }, '{"message":"API rate limit exceeded"}', 90],
    [429, { 'x-ratelimit-remaining': '4000', 'x-ratelimit-reset': reset, date }, '{}', 60],
    [403, { 'x-ratelimit-remaining': '4000', 'x-ratelimit-reset': reset, date }, '{"message":"You have exceeded a secondary rate limit"}', 60],
    [403, { 'x-ratelimit-reset': reset, date }, '{}', 90], // the reset alone
    [403, {}, '{"message":"rate limit"}', 60],
    [403, {}, '{}', undefined],
    [403, { 'x-ratelimit-remaining': '4000', 'x-ratelimit-reset': reset, date }, '{"message":"Resource not accessible"}', undefined],
    [500, {}, '{"message":"rate limit"}', undefined]
  ]
  for (const [status, headers, body, wait] of cases) {
    await assert.rejects(github(async () => ({ status, headers, body })).me(), (e: any) => (assert.equal(e.retryAfter, wait, body), true))
  }
})

test('threads: a comment with a summary marker says when anyone but its author edited it, or that cannot be told', async () => {
  const body = '[//]: # (tandem:v1 summary head=x)'
  const comments = [1, 2, 3, 4, 5, 6].map((id) => ({ id, node_id: `n${id}`, user: { login: 'me' }, body: id === 6 ? 'plain' : body }))
  const edits = (totalCount: number, ...editors: (string | null)[]) => ({ totalCount, nodes: editors.map((login) => ({ editor: login && { login } })) })
  const nodes = [edits(0), edits(2, 'me', 'me'), edits(2, 'me', 'teammate'), edits(1, null), edits(101, 'me')].map((userContentEdits, i) => ({ databaseId: i + 1, author: { login: 'me' }, userContentEdits }))
  const { transport, sent } = fake((r) => {
    if (r.path.includes('/issues/7/comments')) return comments
    if (r.path.includes('/reviews')) return []
    if ((r.body as any)?.variables?.ids) return { data: { nodes } }
    return { data: { repository: { pullRequest: { baseRefOid: B, comments: { totalCount: 6 }, reviewThreads: { pageInfo: {}, nodes: [] } } } } }
  })
  const { threads } = await github(transport).threads(ref)
  assert.deepEqual(threads.map((t) => t.comments[0]!.editedByOther), [false, false, true, true, true, undefined])
  assert.deepEqual((sent.at(-1)!.body as any).variables.ids, ['n1', 'n2', 'n3', 'n4', 'n5'])

  // That call failing clears nothing, and the pull request's comments are read all the same.
  const failing: Transport = async (r) =>
    !(r.body as any)?.variables?.ids ? transport(r)
    : how === 'errors' ? { status: 200, headers: {}, body: JSON.stringify({ data: { nodes: [nodes[0], null] }, errors: [{ message: 'Could not resolve' }] }) }
    : { status: 502, headers: {}, body: '' }
  let how = ''
  for (how of ['errors', '502']) {
    const { threads } = await github(failing).threads(ref)
    assert.deepEqual(threads.map((t) => t.comments[0]!.editedByOther), [true, true, true, true, true, undefined], how)
  }
})

test('awaitingMyReview: one search over every repository; an item that names no pull request of a GitHub repository is left out', async () => {
  const on = (repository_url: unknown, number: unknown) => ({ repository_url, number, title: 'T', updated_at: '2026-01-01T00:00:00Z' })
  const { transport, sent } = fake(() => ({
    items: [
      on('https://api.github.com/repos/a/b', 1),
      on('https://api.github.com/repos/c/d.e', 2),
      { ...on('https://api.github.com/repos/a/b', 8), state: 'closed' },
      on('https://evil.example/repos/a/b', 3),
      on('https://api.github.com/repos/a/../b', 4),
      on('https://api.github.com/repos/a/..', 5),
      on('https://api.github.com/repos/a/b', '6'),
      on(undefined, 7),
      null
    ]
  }))
  const row = (path: string, number: number) => ({ ref: { kind: 'github', host: 'github.com', path, number }, title: 'T', updatedAt: Date.UTC(2026, 0, 1) })
  assert.deepEqual(await github(transport).awaitingMyReview([]), { rows: [row('a/b', 1), row('c/d.e', 2)], complete: true })
  assert.equal(sent.length, 1)
  assert.equal(new URL(sent[0]!.path, 'https://x').searchParams.get('q'), 'is:pr is:open review-requested:@me -author:@me archived:false')
  await assert.rejects(github(fake(() => ({ message: 'no list' })).transport).awaitingMyReview([]), /list/)
})

test('awaitingMyReview: one page of 100; a list that is cut short, or that GitHub calls incomplete, says so', async () => {
  const search = (total: number, incomplete_results = false) =>
    fake(() => ({ total_count: total, incomplete_results, items: Array.from({ length: Math.min(100, total) }, (_, i) => ({ repository_url: 'https://api.github.com/repos/a/b', number: i + 1 })) }))
  const ask = async (f: ReturnType<typeof fake>) => {
    const { rows, complete } = await github(f.transport).awaitingMyReview([])
    return [rows.length, complete, f.sent.length]
  }
  assert.deepEqual(await ask(search(0)), [0, true, 1])
  assert.deepEqual(await ask(search(100)), [100, true, 1])
  assert.deepEqual(await ask(search(101)), [100, false, 1])
  assert.deepEqual(await ask(search(301)), [100, false, 1])
  assert.deepEqual(await ask(search(5, true)), [5, false, 1])
  assert.deepEqual(await ask(search(0, true)), [0, false, 1])
  await assert.rejects(github(fake(() => undefined).transport).awaitingMyReview([]), /404/)
})

test('a comment on the whole pull request is posted with no head check, by design (docs/domain.md)', async () => {
  const { transport, sent } = fake(() => ({ id: 1, user: { login: 'me' }, body: 'All.' }))
  await github(transport).comment(ref, null, 'All.')
  assert.deepEqual(sent.map((r) => [r.method, r.path]), [['POST', '/repos/fixture-owner/fixture-repo/issues/7/comments']])
})

test("pullRequestsForBranches: names only as variables; a fork's is left out; a name with more than a page, or with an error of its own, is not answered and costs the others nothing", async () => {
  const pr = (number: number, login: string | null) => ({ number, title: 'T', updatedAt: '2026-01-01T00:00:00Z', headRefOid: H, headRepositoryOwner: login === null ? null : { login } })
  const lists: Record<string, unknown> = {
    mine: { pageInfo: { hasNextPage: false }, nodes: [pr(1, 'Fixture-Owner'), pr(2, 'someone'), pr(3, null)] },
    main: { pageInfo: { hasNextPage: true }, nodes: [pr(4, 'someone')] },
    bad: null
  }
  const { transport, sent } = fake((r) => {
    const { variables } = r.body as { variables: Record<string, string> }
    const said = (branch: string) => (branch in lists ? lists[branch] : { pageInfo: { hasNextPage: false }, nodes: [] })
    return { errors: [{ path: ['repository', 'b2'] }], data: { repository: Object.fromEntries(Object.entries(variables).filter(([k]) => /^b\d+$/.test(k)).map(([k, branch]) => [k, said(branch)])) } }
  })
  const odd = 'x"){id}}#'
  const found = await github(transport).pullRequestsForBranches!(ref, ['mine', 'main', 'bad', odd])
  assert.equal(sent.length, 1)
  assert.deepEqual([...found].map(([b, l]) => [b, l.map((p) => p.ref.number)]), [['mine', [1]], [odd, []]])
  assert.ok(!(sent[0]!.body as { query: string }).query.includes(odd))
  for (const bad of [{ errors: [{}] }, { errors: [{}], data: { repository: null } }, { data: { repository: null } }, undefined]) await assert.rejects(github(fake(() => bad).transport).pullRequestsForBranches!(ref, ['a']), /GitHub/)
})

test('pullRequestsForBranches: a null with an error is never "no pull request": that branch is left open; an error that names no branch leaves all open', async () => {
  const page = { hasNextPage: false }
  const own = { number: 1, title: 'T', updatedAt: '2026-01-01T00:00:00Z', headRefOid: H, headRepositoryOwner: { login: 'fixture-owner' } }
  const ask = async (errors: unknown, b0: unknown[]) => {
    const found = await github(fake(() => ({ ...(errors ? { errors } : {}), data: { repository: { b0: { pageInfo: page, nodes: b0 }, b1: { pageInfo: page, nodes: [own] } } } })).transport).pullRequestsForBranches!(ref, ['a', 'b'])
    return [...found].map(([b, l]) => [b, l.length])
  }
  const at = (...rest: unknown[]) => [{ path: ['repository', 'b0', 'nodes', 0, ...rest] }]
  const ownerless = { ...own, headRepositoryOwner: null }
  assert.deepEqual(await ask(at(), [null]), [['b', 1]])
  assert.deepEqual(await ask(at('headRepositoryOwner'), [ownerless]), [['b', 1]])
  assert.deepEqual(await ask(null, [null]), [['b', 1]])
  assert.deepEqual(await ask(null, [ownerless]), [['a', 0], ['b', 1]], 'no error: a deleted fork')
  for (const errors of [[{ message: 'x' }], [{ path: ['repository'] }], { message: 'x' }, [...at(), {}]]) assert.deepEqual(await ask(errors, [own]), [])
})
