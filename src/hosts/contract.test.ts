// The contract suite: every adapter, on its own recorded fixtures, gives the same model
// (src/hosts/fixtures/expected.json). An adapter whose stub throws "not built" is skipped, so finishing
// one needs only its fixtures in src/hosts/fixtures/<kind>/, no edit here.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import type { HostKind } from '../core/model.ts'
import { adapters } from './index.ts'
import type { Request, Transport } from './transport.ts'

const dir = new URL('./fixtures/', import.meta.url)
const read = (path: string) => JSON.parse(readFileSync(new URL(path, dir), 'utf8'))
const expected = read('expected.json')

// Answers from recorded files by "METHOD path"; anything else is a 404. Records what was sent.
export function fixtureTransport(kind: HostKind): { transport: Transport; sent: Request[] } {
  const routes = read(`${kind}/routes.json`)
  const sent: Request[] = []
  const transport: Transport = async (request) => {
    sent.push(request)
    const route = routes[`${request.method} ${request.path}`]
    if (!route) return { status: 404, headers: {}, body: '{"message":"Not Found"}' }
    return { status: route.status ?? 200, headers: route.headers ?? {}, body: readFileSync(new URL(`${kind}/${route.file}`, dir), 'utf8') }
  }
  return { transport, sent }
}

// Ids and urls differ by host: each must be a non-empty string, then it is left out. startSha is GitLab's
// alone, so it is left out too.
function neutral(value: any): any {
  if (Array.isArray(value)) return value.map(neutral)
  if (value === null || typeof value !== 'object') return value
  const out: Record<string, unknown> = {}
  for (const [key, v] of Object.entries(value)) {
    if (key === 'id' || key === 'url') {
      assert.ok(typeof v === 'string' && v !== '', `${key} is a non-empty string`)
      continue
    }
    if (v !== undefined && key !== 'startSha') out[key] = neutral(v)
  }
  return out
}

for (const kind of ['github', 'gitlab', 'bitbucket'] as HostKind[]) {
  let skip: string | false = false
  try {
    adapters[kind](async () => ({ status: 500, headers: {}, body: '' }))
  } catch (error) {
    if ((error as Error).message !== 'not built') throw error
    skip = 'not built'
  }
  if (!skip && !existsSync(new URL(`${kind}/routes.json`, dir))) skip = 'no fixtures'

  test(`contract: ${kind}`, { skip }, async (t) => {
    const { transport } = fixtureTransport(kind)
    const adapter = adapters[kind](transport)
    const c = read(`${kind}/case.json`)
    const ref = { ...c.repo, number: c.number }

    await t.test('me', async () => assert.equal(await adapter.me(), expected.me))

    await t.test('pullRequestForBranch picks the one whose head was pushed', async () => {
      assert.deepEqual(await adapter.pullRequestForBranch(c.repo, c.branch, expected.pullRequest.head.sha), { ...c.repo, number: expected.branchNumber })
    })

    await t.test('awaitingMyReview', async () => {
      assert.deepEqual(await adapter.awaitingMyReview([c.repo]), {
        rows: expected.awaiting.map(({ number, ...row }: { number: number }) => ({ ref: { ...c.repo, number }, ...row })),
        complete: true
      })
    })

    await t.test('pullRequest', async () => {
      const pr = await adapter.pullRequest(ref)
      assert.deepEqual(pr.ref, ref)
      assert.ok(pr.url.startsWith('https://'))
      const { ref: _r, ...rest } = neutral(pr)
      assert.deepEqual(rest, expected.pullRequest)
    })

    await t.test('files: all pages; a missing patch stays missing ("not shown")', async () => {
      const files = await adapter.files(ref)
      assert.deepEqual(files, expected.files)
      assert.equal('patch' in files.files.find((f) => f.path === 'assets/logo.png')!, false)
    })

    await t.test('threads: line threads, then pull-request-level comments', async () => {
      const { threads, more } = await adapter.threads(ref)
      assert.deepEqual(neutral(threads), expected.threads)
      assert.equal(more, 0)
    })

    await t.test('comment on a line, and on the whole pull request', async () => {
      assert.deepEqual(neutral(await adapter.comment(ref, expected.lineComment.anchor, expected.lineComment.body)), expected.lineComment.result)
      assert.deepEqual(neutral(await adapter.comment(ref, null, expected.prComment.body)), expected.prComment.result)
    })
  })
}
