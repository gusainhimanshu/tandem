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
