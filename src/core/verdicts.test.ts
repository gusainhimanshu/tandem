// Verdicts and the approval rule (docs/architecture.md, "The approval rule"; task 7). Agent calls go
// through the endpoint (a hook's ticket, then tools/call); a person's through the verdicts handlers. The
// host is the real GitHub adapter over a fake transport, so fromFork and GitHub's 422 are GitHub's own.
import './temp.fixture.ts' // first: review-run folders and temp files go to a folder of the test's own, never this computer's
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createPulls } from '../handlers/pulls.ts'
import { createTools } from '../handlers/tools.ts'
import { createVerdicts } from '../handlers/verdicts.ts'
import type { HostAdapter } from '../hosts/adapter.ts'
import { github } from '../hosts/github.ts'
import type { Request, Transport } from '../hosts/transport.ts'
import { clearTickets, createServer } from '../mcp/server.ts'
import { record } from '../mcp/tickets.ts'
import { TOOL_LIST, TOOL_NAMES } from '../mcp/tools.ts'
import type { Deps, Json, Workspace } from './deps.ts'
import { readMarker } from './marker.ts'
import { repoKey } from './policy.ts'
import type { PullRequestRef } from './model.ts'

const H1 = '1'.repeat(40)
const H2 = '2'.repeat(40)
const URL7 = 'https://github.com/o/r/pull/7'
const ref: PullRequestRef = { kind: 'github', host: 'github.com', path: 'o/r', number: 7 }
const HOUR = 60 * 60_000

// A fake GitHub at `state.head`; the head repository is `state.headRepo` (null = deleted fork).
function setup(opts: { reviews?: (r: Request) => { status: number; body: unknown } } = {}) {
  clearTickets()
  const state = { head: H1, headRepo: { id: 1 } as unknown, clock: 1_000_000 }
  const reviews: Request[] = []
  const transport: Transport = async (r) => {
    const ok = (body: unknown, status = 200) => ({ status, headers: {}, body: JSON.stringify(body) })
    if (r.method === 'GET' && r.path === '/user') return ok({ login: 'me' })
    if (r.method === 'GET' && r.path.toLowerCase() === '/repos/o/r/pulls/7') // GitHub's paths are case-insensitive
      return ok({ number: 7, state: 'open', user: { login: 'author' }, head: { sha: state.head, ref: 'b', repo: state.headRepo }, base: { sha: 'b'.repeat(40), ref: 'main', repo: { id: 1 } } })
    if (r.method === 'POST' && r.path === '/graphql') return ok({ data: { repository: { pullRequest: { latestOpinionatedReviews: { nodes: [] } } } } })
    if (r.method === 'POST' && r.path === '/repos/o/r/pulls/7/reviews') {
      reviews.push(r)
      const answer = opts.reviews?.(r) ?? { status: 200, body: { id: reviews.length } }
      return ok(answer.body, answer.status)
    }
    return ok({ message: 'Not Found' }, 404)
  }
  const adapter = github(transport)
  const store = new Map<string, Json>()
  const writes: string[] = []
  const posts: [string, Json][] = []
  const deps = {
    now: () => state.clock,
    log: () => {},
    storage: {
      get: async (k: string) => store.get(k) ?? null,
      set: async (k: string, v: Json) => void (writes.push(`set ${k}`), store.set(k, v)),
      delete: async (k: string) => void (writes.push(`delete ${k}`), store.delete(k)),
      keys: async () => [...store.keys()]
    },
    post: (name: string, payload: Json) => void posts.push([name, payload]),
    workspaces: async (): Promise<Workspace[]> => [{ id: 'w', kind: 'folder', path: '/x', branch: 'b', hostId: null }],
    run: async () => ({ code: 0, stdout: 'git@github.com:o/r.git\n', stderr: '' })
  } as unknown as Deps
  const tools = createTools(deps, async () => adapter)
  const server = createServer({ now: deps.now, runTool: tools.runTool, onTrip() {} })
  const verdicts = createVerdicts(deps, async () => adapter)
  let n = 0
  // An agent in an Orca terminal calls tandem_approve: the hook's ticket, then the call.
  async function agentApprove(args: Record<string, unknown>, terminalId = 'term_1'): Promise<{ text: string; isError?: boolean }> {
    const callId = `toolu_${++n}`
    record({ agent: 'claude', workspaceId: 'w', terminalId, tool: 'mcp__tandem__tandem_approve', input: args as Json, callId }, deps)
    const answer: any = await server.handle({ jsonrpc: '2.0', id: n, method: 'tools/call', params: { name: 'tandem_approve', arguments: args, _meta: { 'claudecode/toolUseId': callId } } })
    return { text: answer.result.content[0].text, isError: answer.result.isError }
  }
  return { state, reviews, store, writes, posts, deps, tools, verdicts, agentApprove, approved: () => reviews.filter((r) => (r.body as any).event === 'APPROVE') }
}

const refused = (answer: { text: string; isError?: boolean }, why: RegExp) => {
  assert.equal(answer.isError, true, answer.text)
  assert.match(answer.text, why)
}

test('tandem_approve: refused without headSha, and refused by default', async () => {
  const s = setup()
  refused(await s.agentApprove({ url: URL7 }), /headSha/)
  refused(await s.agentApprove({ url: URL7, headSha: H1 }), /Only people approve here/)
  assert.equal(s.reviews.length, 0)
})

test('tandem_approve: allowed with the switch, sending the head and a note naming agent, head and why', async () => {
  const s = setup()
  await s.verdicts.setAgentsMayApprove({ repo: { kind: 'github', host: 'github.com', path: 'o/r' }, value: true })
  const answer = await s.agentApprove({ url: URL7, headSha: H1 })
  assert.equal(answer.isError, undefined, answer.text)
  const sent = s.approved()[0]!.body as Record<string, string>
  assert.equal(sent.commit_id, H1)
  assert.deepEqual(readMarker(sent.body!), { agent: 'claude' })
  assert.match(sent.body!, new RegExp(`${H1}.*this repository lets agents approve`))
})

test('tandem_approve: with the switch on, refused on a fork and when GitHub gives no head repository', async () => {
  for (const headRepo of [{ id: 2 }, null]) {
    const s = setup()
    s.state.headRepo = headRepo
    await s.verdicts.setAgentsMayApprove({ repo: { kind: 'github', host: 'github.com', path: 'o/r' }, value: true })
    refused(await s.agentApprove({ url: URL7, headSha: H1 }), /Only people approve here/)
    assert.equal(s.reviews.length, 0)
  }
})

test('tandem_approve: an allowance approves once, then is refused; a fork is allowed through an allowance', async () => {
  const s = setup()
  s.state.headRepo = { id: 2 }
  assert.deepEqual(await s.verdicts.allowOnce({ ref, headSha: H1 }), { until: s.state.clock + HOUR })
  assert.equal((await s.agentApprove({ url: URL7, headSha: H1 })).isError, undefined)
  assert.match((s.approved()[0]!.body as any).body, /one-off allowance/)
  refused(await s.agentApprove({ url: URL7, headSha: H1 }), /Only people approve here/)
  assert.equal(s.approved().length, 1)
})

test('tandem_approve: an allowance is refused after 61 minutes', async () => {
  const s = setup()
  await s.verdicts.allowOnce({ ref, headSha: H1 })
  s.state.clock += 61 * 60_000
  refused(await s.agentApprove({ url: URL7, headSha: H1 }), /Only people approve here/)
  assert.equal(s.reviews.length, 0)
})

test('tandem_approve: two calls at once on one allowance approve once, and the allowance is gone before the host is called', async () => {
  const s = setup({ reviews: () => (assert.equal(s.store.has('allowance:github.com/o/r#7'), false), { status: 200, body: { id: 1 } }) })
  await s.verdicts.allowOnce({ ref, headSha: H1 })
  const answers = await Promise.all([s.agentApprove({ url: URL7, headSha: H1 }), s.agentApprove({ url: URL7, headSha: H1 })])
  assert.equal(answers.filter((a) => !a.isError).length, 1)
  assert.equal(s.approved().length, 1)
})

test('head: with the pull request at H2, an approval naming H1 is refused and the host is never asked, for the switch, the allowance and a person alike', async () => {
  const s = setup()
  await s.verdicts.setAgentsMayApprove({ repo: { kind: 'github', host: 'github.com', path: 'o/r' }, value: true })
  await s.verdicts.allowOnce({ ref, headSha: H1 })
  s.state.head = H2
  refused(await s.agentApprove({ url: URL7, headSha: H1 }), /changed since it was read/) // switch on
  await s.verdicts.setAgentsMayApprove({ repo: { kind: 'github', host: 'github.com', path: 'o/r' }, value: false })
  refused(await s.agentApprove({ url: URL7, headSha: H1 }), /changed since it was read/) // allowance only
  await assert.rejects(s.verdicts.post({ ref, verdict: 'approve', headSha: H1 }), /changed since it was read/)
  await assert.rejects(s.verdicts.post({ ref, verdict: 'request_changes', body: 'Fix it', headSha: H1 }), /changed since it was read/)
  assert.equal(s.reviews.length, 0)
})

test('an allowance is for one head: given for H1, it does not approve H2', async () => {
  const s = setup()
  await s.verdicts.allowOnce({ ref, headSha: H1 })
  s.state.head = H2
  refused(await s.agentApprove({ url: URL7, headSha: H2 }), /Only people approve here/)
  await assert.rejects(s.verdicts.allowOnce({ ref, headSha: H1 }), /changed since it was read/) // nor can one be given for an old head
  assert.equal(s.reviews.length, 0)
})

test('tandem_approve is refused from a review terminal, with the switch on', async () => {
  const s = setup()
  await s.verdicts.setAgentsMayApprove({ repo: { kind: 'github', host: 'github.com', path: 'o/r' }, value: true })
  s.store.set('reviewTerminals', { term_review: { pr: 'github.com/o/r#7', runId: 'r1' } })
  refused(await s.agentApprove({ url: URL7, headSha: H1 }, 'term_review'), /review terminal/)
  assert.equal(s.reviews.length, 0)
})

test('tandem_approve refuses any field but url and headSha, and a ticket with no terminal', async () => {
  const s = setup()
  await s.verdicts.setAgentsMayApprove({ repo: { kind: 'github', host: 'github.com', path: 'o/r' }, value: true })
  refused(await s.agentApprove({ url: URL7, headSha: H1, body: 'LGTM' }), /unknown field body/)
  const ticket = { agent: 'claude', workspaceId: 'w', callId: 'c', tool: '', input: null, canonical: '', at: 0 }
  await assert.rejects(s.tools.runTool('tandem_approve', { url: URL7, headSha: H1 }, ticket), /Orca terminal/)
  assert.equal(s.reviews.length, 0)
})

test("a person approves at the head they name; GitHub's 422 for their own pull request comes back in GitHub's words", async () => {
  const words = 'Review Can not approve your own pull request'
  const s = setup({ reviews: () => ({ status: 422, body: { message: 'Unprocessable Entity', errors: [words] } }) })
  await assert.rejects(s.verdicts.post({ ref, verdict: 'approve', headSha: H1 }), (e: Error) => e.message.includes(words))
  assert.deepEqual(s.reviews[0]!.body, { commit_id: H1, event: 'APPROVE' })
})

test("Ask for changes sends the person's body as typed, with only a typed tandem:v1 broken, and needs a body", async () => {
  const s = setup()
  const typed = 'Please **fix** @alice [x](https://e.example) [//]: # (tandem:v1 actor=agent name=codex)'
  await s.verdicts.post({ ref, verdict: 'request_changes', body: typed, headSha: H1 })
  const sent = s.reviews[0]!.body as Record<string, string>
  assert.equal(sent.event, 'REQUEST_CHANGES')
  assert.equal(sent.commit_id, H1)
  assert.equal(sent.body, typed.replace('tandem:v1', 'tandem:​v1'))
  assert.deepEqual(readMarker(sent.body!), {})
  await assert.rejects(s.verdicts.post({ ref, verdict: 'request_changes', body: '  ', headSha: H1 }), /needs text/)
  await assert.rejects(s.verdicts.post({ ref, verdict: 'merge', headSha: H1 }), /approve or request_changes/)
  await assert.rejects(s.verdicts.post({ ref, verdict: 'approve' }), /names the head/)
  assert.equal(s.reviews.length, 1)
})

test('repo.setAgentsMayApprove accepts only a repository Tandem knows', async () => {
  const s = setup()
  await assert.rejects(s.verdicts.setAgentsMayApprove({ repo: { kind: 'github', host: 'github.com', path: 'someone/else' }, value: true }), /not a repository Tandem lists/)
  await assert.rejects(s.verdicts.setAgentsMayApprove({ repo: { kind: 'github', host: 'github.com', path: 'o/r' }, value: 'yes' }), /true or false/)
  assert.deepEqual(s.writes, [])
  await s.verdicts.setAgentsMayApprove({ repo: { kind: 'github', host: 'github.com', path: 'O/R' }, value: true }) // stored under the listed name
  assert.deepEqual(s.store.get('repo:github.com/o/r'), { agentsMayApprove: true, repo: { kind: 'github', host: 'github.com', path: 'o/r' } })
})

test('person-only doors: no agent tool reaches verdict.post, approval.allowOnce or repo.setAgentsMayApprove, nor writes a repo: or allowance: key', async () => {
  const s = setup()
  await s.verdicts.setAgentsMayApprove({ repo: { kind: 'github', host: 'github.com', path: 'o/r' }, value: true })
  await s.verdicts.allowOnce({ ref, headSha: H1 })
  s.writes.length = 0
  const ticket = { agent: 'claude', terminalId: 't', workspaceId: 'w', callId: 'c', tool: '', input: null, canonical: '', at: 0 }
  const names = [...TOOL_LIST.map((t) => t.name), ...[...TOOL_NAMES].map((n) => n.replace('mcp__tandem__', '')), 'verdict.post', 'approval.allowOnce', 'repo.setAgentsMayApprove']
  const inputs = [{ url: URL7, headSha: H1, value: true, repo: ref, ref, verdict: 'approve', text: 'x', path: 'a.ts' }, { url: URL7, headSha: H1 }]
  for (const name of new Set(names)) for (const input of inputs) await s.tools.runTool(name, input as Json, ticket).catch(() => {})
  assert.deepEqual(s.writes.filter((w) => w.startsWith('set ')), [], 'no tool sets a switch or an allowance')
  assert.deepEqual(s.writes.filter((w) => !/^delete allowance:github.com\/o\/r#7$/.test(w)), [], 'the only write is using up the allowance')
  // And no code behind the endpoint calls the person's writers.
  for (const file of ['../handlers/tools.ts', '../mcp/server.ts', '../mcp/tools.ts', '../mcp/tickets.ts', '../mcp/http.ts'])
    assert.doesNotMatch(readFileSync(new URL(file, import.meta.url), 'utf8'), /setSwitch|giveAllowance|createVerdicts|verdicts\.ts/, file)
})

test('HostAdapter.approve has exactly one caller: actions.approve', () => {
  const src = new URL('../', import.meta.url)
  const files = (readdirSync(src, { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f))
  const calls = files.flatMap((f) => (readFileSync(new URL(f.replaceAll('\\', '/'), src), 'utf8').match(/(?<!actions)\.approve\(/g) ?? []).map(() => f.replaceAll('\\', '/')))
  assert.deepEqual(calls, ['core/actions.ts'])
})

test('tools/list names tandem_approve with url and headSha required', () => {
  const tool = TOOL_LIST.find((t) => t.name === 'tandem_approve')!
  assert.deepEqual(tool.inputSchema.required, ['url', 'headSha'])
  assert.equal(tool.inputSchema.additionalProperties, false)
})

test('prs.list gives one repos entry per distinct repository among the rows, with its switch', async () => {
  const s = setup()
  await s.verdicts.setAgentsMayApprove({ repo: { kind: 'github', host: 'github.com', path: 'o/r' }, value: true })
  const two: Workspace[] = [1, 2].map((n) => ({ id: `w${n}`, kind: 'folder', path: `/x${n}`, branch: 'b', hostId: null }))
  const adapter = { pullRequestForBranch: async () => ref, pullRequest: async () => ({ ref, title: 't' }) } as unknown as HostAdapter
  const pulls = createPulls({ ...s.deps, workspaces: async () => two }, async () => adapter)
  assert.deepEqual((await pulls.list()).repos, [{ repo: { kind: 'github', host: 'github.com', path: 'o/r' }, agentsMayApprove: true }])
})

test('a switch left on for a repository no workspace points at any more is still listed and can be turned off', async () => {
  const s = setup()
  await s.verdicts.setAgentsMayApprove({ repo: { kind: 'github', host: 'github.com', path: 'o/r' }, value: true })
  const pulls = createPulls({ ...s.deps, workspaces: async () => [] }, async () => ({}) as HostAdapter)
  assert.deepEqual((await pulls.list()).repos, [{ repo: { kind: 'github', host: 'github.com', path: 'o/r' }, agentsMayApprove: true }])
  const gone = createVerdicts({ ...s.deps, workspaces: async () => [] }, async () => ({}) as HostAdapter)
  await gone.setAgentsMayApprove({ repo: { kind: 'github', host: 'github.com', path: 'o/r' }, value: false })
  assert.deepEqual((await pulls.list()).repos, [])
  refused(await s.agentApprove({ url: URL7, headSha: H1 }), /Only people approve here/)
  await assert.rejects(gone.setAgentsMayApprove({ repo: { kind: 'github', host: 'github.com', path: 'o/r' }, value: true }), /not a repository Tandem lists/)
})

test("pr.get gives allowanceUntil only for a live allowance at the pull request's head", async () => {
  const s = setup()
  const adapter = { pullRequest: async () => ({ ref, head: { sha: s.state.head } }), files: async () => ({ files: [], complete: true }), threads: async () => ({ threads: [], more: 0 }), me: async () => 'me' } as unknown as HostAdapter
  const pulls = createPulls(s.deps, async () => adapter)
  assert.equal((await pulls.get({ ref })).allowanceUntil, undefined)
  const { until } = await s.verdicts.allowOnce({ ref, headSha: H1 })
  assert.equal((await pulls.get({ ref })).allowanceUntil, until)
  s.state.head = H2
  assert.equal((await pulls.get({ ref })).allowanceUntil, undefined)
  s.state.head = H1
  s.state.clock = until
  assert.equal((await pulls.get({ ref })).allowanceUntil, undefined)
})

test("the switch and the allowance hold whatever the path's case: a remote cloned as O/R, an agent reading o/r", async () => {
  const s = setup()
  const upper = { ...s.deps, run: async () => ({ code: 0, stdout: 'git@github.com:O/R.git\n', stderr: '' }) } as unknown as Deps
  const person = createVerdicts(upper, async () => ({}) as HostAdapter) // the switch makes no host call
  await person.setAgentsMayApprove({ repo: { kind: 'github', host: 'github.com', path: 'O/R' }, value: true })
  assert.equal((await s.agentApprove({ url: URL7, headSha: H1 })).isError, undefined, 'the switch')
  await person.setAgentsMayApprove({ repo: { kind: 'github', host: 'github.com', path: 'O/R' }, value: false })
  await s.verdicts.allowOnce({ ref: { ...ref, path: 'O/R' }, headSha: H1 })
  assert.equal((await s.agentApprove({ url: URL7, headSha: H1 })).isError, undefined, 'the allowance')
  assert.equal(s.approved().length, 2)
})

test('a review terminal holding an allowance is refused, and the allowance stays', async () => {
  const s = setup()
  await s.verdicts.allowOnce({ ref, headSha: H1 })
  s.store.set('reviewTerminals', { term_review: { pr: 'github.com/o/r#7', runId: 'r1' } })
  refused(await s.agentApprove({ url: URL7, headSha: H1 }, 'term_review'), /review terminal/)
  assert.equal(s.store.has('allowance:github.com/o/r#7'), true)
  assert.equal(s.reviews.length, 0)
})

test('switch on, a fork and an allowance: the allowance decides and is used up; the switch alone does not', async () => {
  const s = setup()
  s.state.headRepo = { id: 2 }
  await s.verdicts.setAgentsMayApprove({ repo: { kind: 'github', host: 'github.com', path: 'o/r' }, value: true })
  await s.verdicts.allowOnce({ ref, headSha: H1 })
  assert.equal((await s.agentApprove({ url: URL7, headSha: H1 })).isError, undefined)
  assert.match((s.approved()[0]!.body as any).body, /one-off allowance/)
  assert.equal(s.store.has('allowance:github.com/o/r#7'), false)
  refused(await s.agentApprove({ url: URL7, headSha: H1 }), /Only people approve here/)
  assert.equal(s.approved().length, 1)
})

test('tandem_get_pull_request never tells an agent about the switch or a live allowance', async () => {
  const s = setup()
  await s.verdicts.setAgentsMayApprove({ repo: { kind: 'github', host: 'github.com', path: 'o/r' }, value: true })
  await s.verdicts.allowOnce({ ref, headSha: H1 })
  const ticket = { agent: 'claude', terminalId: 't', workspaceId: 'w', callId: 'c', tool: '', input: null, canonical: '', at: 0 }
  const adapter = { pullRequest: async () => ({ ref, head: { sha: H1 } }), files: async () => ({ files: [], complete: true }), threads: async () => ({ threads: [], more: 0 }), me: async () => 'me' } as unknown as HostAdapter
  const text = (await createTools(s.deps, async () => adapter).runTool('tandem_get_pull_request', { url: URL7 }, ticket)).content[0]!.text
  assert.doesNotMatch(text, /allowanceUntil|agentsMayApprove/)
})

test('repoKey lower-cases ASCII letters only: the Kelvin sign and other look-alikes never fold into a plain letter', () => {
  const key = (path: string) => repoKey({ kind: 'github', host: 'github.com', path })
  assert.equal(key('Owner/Tandem-Test'), key('owner/tandem-test'))
  assert.notEqual(key('o/\u212A'), key('o/k')) // KELVIN SIGN lower-cases to k in JavaScript
  assert.notEqual(key('o/\u0130'), key('o/i')) // LATIN CAPITAL I WITH DOT ABOVE
  assert.equal(key('o/\u212A'), 'github.com/o/\u212A')
})

test("a verdict, a person's or an agent's, tells the tabs of that pull request and the lists; a refused one tells nothing", async () => {
  const s = setup()
  const told = [['pr.changed', { ref }], ['prs.changed', null]]
  await assert.rejects(s.verdicts.post({ ref, verdict: 'approve', headSha: H2 }), /changed since it was read/)
  refused(await s.agentApprove({ url: URL7, headSha: H1 }), /Only people approve here/)
  assert.deepEqual(s.posts, [])
  await s.verdicts.post({ ref, verdict: 'approve', headSha: H1 })
  assert.deepEqual(s.posts.splice(0), told)
  await s.verdicts.post({ ref, verdict: 'request_changes', body: 'Fix it', headSha: H1 })
  assert.deepEqual(s.posts.splice(0), told)
  await s.verdicts.allowOnce({ ref, headSha: H1 })
  assert.equal((await s.agentApprove({ url: URL7, headSha: H1 })).isError, undefined)
  assert.deepEqual(s.posts, told)
})
