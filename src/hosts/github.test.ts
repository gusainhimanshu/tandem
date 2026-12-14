// GitHub-only rules: what the adapter sends, and GitHub's quirks the contract suite cannot see.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Anchor } from '../core/model.ts'
import { github } from './github.ts'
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
    const adapter = github(fake((r) => (r.path.endsWith('/reviews?per_page=100') ? [] : pull(head, base))).transport)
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
  const threads = await github(transport).threads(ref)
  assert.deepEqual(threads[0]!.comments.map((c) => c.body), ['c1', 'c2', 'c3', 'c4', 'c5'])
  assert.deepEqual(threads.slice(1).map((t) => t.comments[0]!.body), ['posted'])
  // The thread id and cursors went in the body, not the path.
  assert.deepEqual(sent.filter((r) => r.path === '/graphql').length, 3)
  assert.equal((sent[1]!.body as any).variables.id, 'PRRT_fixture1')
})
