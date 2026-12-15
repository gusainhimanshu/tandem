// Review runs (docs/architecture.md, "The AI summary and automatic review"; task 9). Every agent call goes the
// real way: Orca's hook (guard, then ticket), then tools/call on the endpoint. The host is a fake that keeps what
// is posted; Orca is a fake that runs the launch hook and answers with a terminal.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createPulls } from '../handlers/pulls.ts'
import { createTools } from '../handlers/tools.ts'
import type { HostAdapter } from '../hosts/adapter.ts'
import { HostError } from '../hosts/transport.ts'
import { register } from '../hooks.ts'
import { clearTickets, createServer, take, type Ticket } from '../mcp/server.ts'
import { MAX_COMMENTS, TOOL_LIST, TOOL_NAMES } from '../mcp/tools.ts'
import type { Deps, Json, LaunchEvent, StatusEvent, Workspace } from './deps.ts'
import * as guard from './guard.ts'
import type { Comment, PullRequest, PullRequestRef, Summary, Thread } from './model.ts'
import { switchKey } from './policy.ts'
import { MAX_WAIT_S, renderSummary, reviewsFor, runKey, RUN_MS, type Why } from './review.ts'
import { LIMITS, TOPIC_MAX } from './summary.ts'

const H1 = '1'.repeat(40)
const H2 = '2'.repeat(40)
const OTHER = '9'.repeat(40)
const ref: PullRequestRef = { kind: 'github', host: 'github.com', path: 'o/r', number: 7 }
const ref8: PullRequestRef = { ...ref, number: 8 }
const url = (r = ref) => `https://github.com/o/r/pull/${r.number}`
const PATCH = '@@ -1,2 +1,3 @@\n one\n-two\n+TWO\n+three'
const REQUEST: Why = { by: 'request' }
const tandem = (name: string) => `mcp__tandem__tandem_${name}`

const bullets = [
  { topic: 'change', text: 'Adds a limit.' },
  { topic: 'risk', text: 'It resets.', where: { path: 'a.ts', line: 2 } },
  { topic: 'risk', text: 'No test.' },
  { topic: 'risk', text: 'No header.' },
  { topic: 'size', text: 'One file.' }
]
const result = (over: Record<string, unknown> = {}) => ({
  bullets,
  comments: [{ path: 'a.ts', side: 'new', line: 2, text: 'Why upper case?' }],
  recommendation: 'approve',
  notRead: [],
  moreRisks: 0,
  ...over
})
const summary = (over: Partial<Summary> = {}): Summary =>
  ({ headSha: H1, agent: 'claude', bullets, recommendation: 'approve', notRead: [], moreRisks: 0, ...over }) as Summary

type World = ReturnType<typeof world>
// What outlives a restart of the worker: the host, Orca, the storage and the clock.
function world() {
  const w = {
    clock: 1_000_000,
    store: new Map<string, Json>([[switchKey(ref), { agentsMayApprove: true, repo: { kind: 'github', host: 'github.com', path: 'o/r' } }]]), // the switch is on, always
    prs: { 7: { head: H1 }, 8: { head: H1 } } as Record<number, { head: string } & Partial<Omit<PullRequest, 'head'>>>,
    comments: [] as (Comment & { number: number })[], // on the whole pull request
    lines: [] as { number: number; anchor: any; body: string; login: string }[],
    sent: [] as string[], // every write, in order
    approvals: 0,
    failNext: [] as HostError[], // the next writes to the host answer with these
    settings: {} as Record<string, Json>,
    workspaces: [{ id: 'main', kind: 'worktree', path: '/main', branch: 'main', hostId: 'local', head: OTHER }] as (Workspace & { head: string; remote?: string })[],
    launches: [] as { workspaceId: string; agent: string; prompt: string; command: string; terminalId: string }[],
    command: "claude '--dangerously-skip-permissions'",
    open: [] as string[], // terminals Orca lists
    posts: [] as [string, unknown][],
    slept: [] as number[],
    endpoint: null as string | null,
    auto: undefined as undefined | typeof guard.autoAllowed,
    duringLaunch: undefined as undefined | ((terminalId: string) => void),
    failListing: false
  }
  return w
}

async function worker(w: World, opts: { noDeny?: boolean; load?: boolean } = {}) {
  clearTickets()
  const write = () => {
    const error = w.failNext.shift()
    if (error) throw error
  }
  const adapter = {
    me: async () => 'me',
    pullRequest: async (r: PullRequestRef) => {
      const { head, ...over } = w.prs[r.number]!
      return {
        ref: r, url: url(r), title: 'T', body: 'B', author: 'stranger', state: 'open', draft: false, fromFork: false,
        head: { sha: head, branch: 'feature' }, base: { sha: OTHER, branch: 'main' }, reviewers: [], size: { files: 1, additions: 2, deletions: 1 }, ...over
      }
    },
    files: async () => ({ files: [{ path: 'a.ts', status: 'modified', additions: 2, deletions: 1, patch: PATCH }], complete: true }),
    threads: async (r: PullRequestRef): Promise<{ threads: Thread[]; more: number }> => ({
      more: 0,
      threads: [
        ...w.lines.filter((l) => l.number === r.number).map((l, i): Thread => ({ id: `l${i}`, anchor: l.anchor, outdated: false, resolved: false, comments: [{ id: `l${i}`, login: l.login, body: l.body, createdAt: '', url: '' }] })),
        ...w.comments.filter((c) => c.number === r.number).map((c): Thread => ({ id: `t${c.id}`, outdated: false, resolved: false, comments: [{ ...c }] }))
      ]
    }),
    comment: async (r: PullRequestRef, anchor: any, body: string) => {
      write()
      w.sent.push(anchor ? `line ${anchor.side} ${anchor.newLine ?? anchor.oldLine}` : 'summary')
      const c = { id: String(100 + w.comments.length), login: 'me', body, createdAt: '', url: 'u' }
      if (anchor) w.lines.push({ number: r.number, anchor, body, login: 'me' })
      else w.comments.push({ ...c, number: r.number })
      return c
    },
    editComment: async (_r: PullRequestRef, id: string, body: string) => {
      write()
      const c = w.comments.find((x) => x.id === id)
      if (!c) throw new HostError('gone', 404)
      w.sent.push(`edit ${id}`)
      c.body = body
    },
    approve: async () => void w.approvals++,
    context: async () => ({ readme: 'R', docs: [], merged: [], issues: [] })
  } as unknown as HostAdapter
  const hooks: Record<string, (event: any, next: (e?: any) => any) => any> = {}
  const events: Record<string, (event: any) => void> = {}
  const next = (e?: any) => ({ continued: e })
  const deps = {
    now: () => w.clock,
    log: () => {},
    storage: {
      get: async (k: string) => structuredClone(w.store.get(k) ?? null),
      set: async (k: string, v: Json) => void w.store.set(k, structuredClone(v)),
      delete: async (k: string) => void w.store.delete(k),
      keys: async () => [...w.store.keys()]
    },
    settings: { get: async (k: string) => w.settings[k] },
    workspaces: async () => w.workspaces,
    run: async (_cmd: string, args: string[], o: { cwd: string }) => {
      const ws = w.workspaces.find((x) => x.path === o.cwd)!
      return { code: 0, stdout: args[0] === 'rev-parse' ? ws.head : (ws.remote ?? 'git@github.com:O/R.git'), stderr: '' }
    },
    terminals: async () => {
      if (w.failListing) throw new Error('not now')
      return w.open.map((id) => ({ id }))
    },
    launchAgent: async (p: { workspaceId: string; agent: string; prompt: string }) => {
      const terminalId = `term_${w.launches.length + 1}`
      // As Orca 1.4.309 names it: not the id workspace.list gives.
      const path = w.workspaces.find((x) => x.id === p.workspaceId)!.path
      const event: LaunchEvent = { agent: p.agent, workspaceId: `repo-id::${path}`, workspaceKind: 'worktree', terminalId, command: w.command, env: {} }
      const answer = hooks['agent.launch.before']!(event, next)
      w.launches.push({ ...p, terminalId, command: answer?.continued?.command ?? event.command })
      w.open.push(terminalId)
      w.duringLaunch?.(terminalId)
      return { terminalId }
    },
    post: (name: string, payload: unknown) => void w.posts.push([name, payload])
  } as unknown as Deps
  const adapterFor = async () => adapter
  const reviews = reviewsFor(deps, adapterFor, { endpointOff: () => w.endpoint, autoAllowed: w.auto, sleep: async (ms) => void w.slept.push(ms) })
  const tools = createTools(deps, adapterFor)
  const server = createServer({ now: deps.now, runTool: tools.runTool, onTrip() {}, waitMs: 0 })
  const orca = { hooks: { on: (n: string, h: any) => (hooks[n] = h) }, events: { on: (n: string, h: any) => (events[n] = h) } }
  const { parts } = await import('../hooks.ts')
  register(orca as any, deps, opts.noDeny ? { ...parts, guard: { ...guard, decide: () => undefined } } : parts)
  if (opts.load !== false) {
    await guard.load(deps)
    await reviews.resume()
  }
  let n = 0
  // One tool call by the agent in a terminal: the hook first; a deny means no call is made.
  async function call(terminalId: string, tool: string, input: Record<string, unknown>) {
    const callId = `toolu_${++n}`
    const denied = hooks['agent.tool.before']!({ agent: 'claude', workspaceId: 'main', terminalId, tool, input, callId }, next)
    if (denied?.deny) return { denied: denied.deny as string, text: '', isError: true }
    if (!TOOL_NAMES.has(tool)) return { denied: undefined, text: '', isError: false } // not Tandem's: nothing reaches the endpoint
    const answer: any = await server.handle({ jsonrpc: '2.0', id: n, method: 'tools/call', params: { name: tool.replace('mcp__tandem__', ''), arguments: input, _meta: { 'claudecode/toolUseId': callId } } })
    return { denied: undefined, text: answer.result.content[0].text as string, isError: answer.result.isError === true }
  }
  const entry = (r = ref) => w.store.get(runKey(r)) as any
  const status = async (terminalId: string | undefined, state: StatusEvent['state']) => {
    events['agent.status.changed']!({ workspaceId: 'main', paneKey: 'p', terminalId, state, receivedAt: 0 })
    await reviews.idle()
  }
  const submit = async (over: Record<string, unknown> = {}, terminalId = w.launches.at(-1)!.terminalId, r = ref) => {
    const answer = await call(terminalId, tandem('submit_review'), { run: entry(r).runId, ...result(over) })
    await reviews.idle()
    return answer
  }
  const pulls = createPulls(deps, adapterFor)
  return { deps, reviews, tools, server, hooks, events, call, entry, status, submit, pulls, adapter, run: (r = ref, why: Why = REQUEST) => reviews.request(r, why) }
}

const refusedWith = (answer: { text: string; isError: boolean }, why: RegExp) => {
  assert.equal(answer.isError, true, answer.text)
  assert.match(answer.text, why)
}

// ---- one run, posted ----

test('a run posts its line comments, then one summary comment, and is done with its risks counted', async () => {
  const w = world()
  const s = await worker(w)
  assert.deepEqual(await s.run(), { state: 'running' })
  assert.match((await s.submit()).text, /^Accepted/)
  assert.deepEqual(w.sent, ['line new 2', 'summary'])
  assert.equal(w.lines[0]!.anchor.headSha, H1)
  assert.match(w.lines[0]!.body, /Why upper case\?[^]*Left by claude via Tandem/)
  assert.equal(s.entry().state, 'done')
  assert.equal(s.entry().risks, 3)
  assert.equal(s.entry().summaryCommentId, w.comments[0]!.id)
  const read = await s.pulls.get({ ref })
  assert.deepEqual(read.summary, summary())
  assert.deepEqual(read.review, { state: 'done', risks: 3 })
})

test('writes to the host are a second apart', async () => {
  const w = world()
  const s = await worker(w)
  await s.run()
  await s.submit()
  assert.deepEqual(w.slept, [1000, 1000])
})

test('the prompt holds the pull request address and the run id, and nothing written in the pull request', async () => {
  const w = world()
  w.prs[7] = { head: H1, title: 'TITLE-TEXT', body: 'BODY-TEXT', url: 'https://evil.example/' }
  const s = await worker(w)
  await s.run()
  const { prompt } = w.launches[0]!
  assert.ok(prompt.includes(url()) && prompt.includes(s.entry().runId))
  assert.doesNotMatch(prompt, /TITLE-TEXT|BODY-TEXT|evil|feature/)
})

test('a run that recommends approve, with the switch on, calls approve zero times', async () => {
  const w = world()
  const s = await worker(w)
  await s.run()
  await s.submit({ recommendation: 'approve' })
  assert.equal(s.entry().recommendation, 'approve')
  assert.match(w.comments[0]!.body, /Agent recommends: approve\.\*\* It has not approved; a person decides\./)
  assert.equal(w.approvals, 0)
  assert.doesNotMatch(readFileSync(new URL('./review.ts', import.meta.url), 'utf8'), /\.approve\(/)
})

// ---- never twice ----

test('asked twice at once, after a restart, and once done: one launch', async () => {
  const w = world()
  const s = await worker(w)
  await Promise.all([s.run(), s.run()])
  assert.equal(w.launches.length, 1)
  const t = await worker(w) // restarted while it runs
  assert.deepEqual(await t.run(), { state: 'running' })
  assert.match((await t.submit()).text, /^Accepted/, 'its agent can still hand in')
  assert.deepEqual(await t.run(), { state: 'done', risks: 3 })
  const u = await worker(w)
  assert.deepEqual(await u.run(), { state: 'done', risks: 3 })
  assert.equal(w.launches.length, 1)
  assert.equal(w.sent.length, 2, 'nothing new is posted')
})

test("with the ledger's own summary for this head on the host, the head is done without a launch", async () => {
  const w = world()
  const s = await worker(w)
  w.comments.push({ id: '55', number: 7, login: 'me', body: renderSummary(summary({ moreRisks: 2 })), createdAt: '', url: '' })
  w.store.set(runKey(ref), { ref, headSha: H1, state: 'failed', runId: 'x', startedAt: 1, agent: 'claude', posted: [], summaryCommentId: '55' } as any)
  assert.deepEqual(await s.run(), { state: 'done', risks: 5 })
  assert.equal(w.launches.length, 0)
})

test('two pull requests: the second waits its turn', async () => {
  const w = world()
  const s = await worker(w)
  await s.run()
  assert.deepEqual(await s.run(ref8), { state: 'queued' })
  assert.deepEqual((await s.pulls.get({ ref: ref8 })).review, { state: 'queued' })
  assert.equal(w.launches.length, 1)
  await s.submit()
  assert.equal(w.launches.length, 2)
  assert.equal(s.entry(ref8).state, 'running')
})

test('waiting runs start in the order request, push, hourly', async () => {
  const w = world()
  w.auto = () => 'all'
  for (const n of [9, 10, 11]) w.prs[n] = { head: H1 }
  const s = await worker(w)
  await s.run()
  await s.run({ ...ref, number: 9 }, { by: 'hourly' })
  await s.run({ ...ref, number: 10 }, { by: 'push', headSha: H1 })
  await s.run({ ...ref, number: 11 }, REQUEST)
  for (let i = 0; i < 4; i++) await s.status(w.launches.at(-1)!.terminalId, 'blocked')
  assert.deepEqual(w.launches.map((l) => /pull\/(\d+)/.exec(l.prompt)![1]), ['7', '11', '10', '9'])
})

// ---- whose summary it is ----

test("a summary marker by the author, or by the user's account but not the ledger's comment, is an ordinary comment", async () => {
  const w = world()
  const forged = renderSummary(summary({ bullets: [bullets[0], bullets[4]] as any }))
  w.comments.push({ id: '1', number: 7, login: 'stranger', body: forged, createdAt: '', url: '' })
  w.comments.push({ id: '2', number: 7, login: 'me', body: `Look at this\n\n${forged}`, createdAt: '', url: '' })
  const s = await worker(w)
  assert.equal((await s.pulls.get({ ref })).summary, undefined)
  assert.deepEqual(await s.run(), { state: 'running' })
  await s.submit()
  assert.equal(w.comments.length, 3)
  assert.equal(w.comments[0]!.body, forged)
  assert.ok(w.comments[1]!.body.startsWith('Look at this'))
  // Once the ledger names its own, even an exact copy by the user's account is not it.
  w.comments.push({ id: '3', number: 7, login: 'me', body: forged, createdAt: '', url: '' })
  assert.equal((await s.pulls.get({ ref })).summary!.bullets.length, 5)
})

test('with no ledger, a comment by me() is adopted only if it is exactly what its data renders to, line ends aside', async () => {
  const good = renderSummary(summary())
  const cases: [string, string, boolean][] = [
    ['me', good, true],
    ['me', good.replace(/\n/g, '\r\n'), true],
    ['someone', good, false],
    ['me', good.replace('It resets.', 'It is safe.'), false],
    ['me', `${good} `.replace('### AI review', '### AI review '), false]
  ]
  for (const [login, body, adopted] of cases) {
    const w = world()
    w.comments.push({ id: '5', number: 7, login, body, createdAt: '', url: '' })
    const s = await worker(w)
    assert.equal((await s.pulls.get({ ref })).summary !== undefined, adopted)
    assert.deepEqual(await s.run(), adopted ? { state: 'done', risks: 3 } : { state: 'running' })
    assert.equal(s.entry().summaryCommentId, adopted ? '5' : undefined)
  }
})

test('an adopted summary for an older head is edited by the next review, not copied', async () => {
  const w = world()
  w.comments.push({ id: '5', number: 7, login: 'me', body: renderSummary(summary({ headSha: H2 })), createdAt: '', url: '' })
  const s = await worker(w)
  await s.run()
  await s.submit()
  assert.deepEqual(w.sent, ['line new 2', 'edit 5'])
  assert.equal(w.comments.length, 1)
})

test('a stored summary that summaryProblem refuses is not adopted and gives no risks; pr.get still hands it to the tab', async () => {
  const bad = { ...summary(), moreRisks: -1 } as Summary
  const w = world()
  w.comments.push({ id: '5', number: 7, login: 'me', body: renderSummary(bad), createdAt: '', url: '' })
  const s = await worker(w)
  assert.deepEqual(await s.run(), { state: 'running' })
  assert.equal(s.entry().summaryCommentId, undefined)
  const v = world()
  v.comments.push({ id: '5', number: 7, login: 'me', body: renderSummary(bad), createdAt: '', url: '' })
  v.store.set(runKey(ref), { ref, headSha: H1, state: 'failed', runId: 'x', startedAt: 1, agent: 'claude', posted: [], summaryCommentId: '5' } as any)
  const t = await worker(v)
  assert.deepEqual((await t.pulls.get({ ref })).summary, bad)
  assert.deepEqual(await t.run(), { state: 'running' })
  assert.equal(t.entry().risks, undefined)
})

test('a second review, of a new head, edits the comment; one deleted on the host is made anew', async () => {
  const w = world()
  const s = await worker(w)
  await s.run()
  await s.submit()
  w.prs[7]!.head = H2
  assert.equal((await s.pulls.get({ ref })).review, undefined, 'the old result says nothing about the new head')
  await s.run()
  await s.submit()
  assert.deepEqual(w.sent, ['line new 2', 'summary', 'line new 2', `edit ${w.comments[0]!.id}`])
  assert.equal(w.comments.length, 1)
  w.comments.length = 0
  w.prs[7]!.head = H1
  await s.run()
  await s.submit()
  assert.equal(w.comments.length, 1)
  assert.equal(s.entry().summaryCommentId, w.comments[0]!.id)
})

// ---- what is handed in ----

test('a bad submit is refused with its reason and posts nothing; the agent can fix it and send it again', async () => {
  const w = world()
  const s = await worker(w)
  await s.run()
  const { moreRisks: _, ...missing } = result()
  const run = s.entry().runId
  refusedWith(await s.call('term_1', tandem('submit_review'), { run, ...missing }), /moreRisks is missing/)
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ bullets: [] }, /bullets has no change bullet/],
    [{ bullets: [...bullets, { topic: 'risk', text: 'Four' }] }, /more than 3 of topic risk/],
    [{ bullets: [{ topic: 'change', text: 'x'.repeat(241) }, bullets[4]] }, /bullets\[0\]\.text is longer than 240/],
    [{ approve: true }, /unknown field/],
    [{ headSha: H2 }, /unknown field/],
    [{ bullets: [bullets[0], { topic: 'risk', text: 'r', where: { path: 'a.ts', line: 99 } }, bullets[4]] }, /bullets\[1\]\.where is not on a line of the diff/],
    [{ comments: 'x' }, /comments is not a list/],
    [{ comments: Array(MAX_COMMENTS + 1).fill({ path: 'a.ts', side: 'new', line: 2, text: 'x' }) }, /more than 20/],
    [{ comments: [{ path: 'b.ts', side: 'new', line: 2, text: 'x' }] }, /comments\[0\] is not on a line of the diff/],
    [{ comments: [{ path: 'a.ts', side: 'new', line: 2, body: '**x**' }] }, /comments\[0\] has an unknown field/],
    [{ comments: [{ path: 'a.ts', side: 'up', line: 2, text: 'x' }] }, /comments\[0\] needs path, side/],
    [{ comments: [{ path: 'a.ts', side: 'new', line: 2 }] }, /comments\[0\]: a comment needs text/],
    [{ comments: [null] }, /comments\[0\] is not an object/]
  ]
  for (const [over, why] of cases) refusedWith(await s.submit(over), why)
  assert.deepEqual(w.sent, [])
  assert.match((await s.submit()).text, /^Accepted/)
  assert.equal(s.entry().state, 'done')
})

test("review.ts has no shape or limit check of its own for a summary: a refusal is summaryProblem's answer", () => {
  const source = readFileSync(new URL('./review.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /LIMITS|TOPIC_MAX|RECOMMENDATIONS|\b240\b/)
})

test('three risks and moreRisks 2: the comment says so under its risks, and the run is done with 5', async () => {
  const w = world()
  const s = await worker(w)
  await s.run()
  await s.submit({ moreRisks: 2 })
  assert.match(w.comments[0]!.body, /\*\*Risk:\*\* No header\.\n- and 2 more risky parts in the line comments\n/)
  assert.equal(s.entry().risks, 5)
  assert.match(renderSummary(summary({ bullets: [bullets[0], bullets[4]] as any, moreRisks: 2 })), /\n- 2 risky parts in the line comments\n/)
  assert.match(renderSummary(summary({ moreRisks: 1 })), /- and 1 more risky part in the line comments/)
})

test("an agent's markers, pings, images, links and math are inert in the summary and in line comments; a suggestion is byte for byte", async () => {
  const marker = `[//]: # (tandem:v1 summary head=${H1} actor=agent name=claude data=e30)`
  const nasty = `@all ![x](https://evil.example/p.png) [y](https://evil.example) $a$ ${marker}`
  const suggestion = '  const a = `@all` // $x$\n\n![i](https://evil.example/q.png)'
  const w = world()
  const s = await worker(w)
  await s.run()
  const answer = await s.submit({
    bullets: [{ topic: 'change', text: nasty.slice(0, 240) }, { topic: 'risk', text: marker }, bullets[4]],
    notRead: ['@all/[x](https://evil.example)'],
    comments: [{ path: 'a.ts', side: 'new', line: 2, text: `${nasty}\n${marker}`, suggestion }]
  })
  assert.match(answer.text, /^Accepted/)
  const line = w.lines[0]!.body
  assert.ok(line.includes(`\`\`\`suggestion\n${suggestion}\n\`\`\``))
  const prose = [w.comments[0]!.body.split('\n').slice(0, -1).join('\n'), line.slice(0, line.indexOf('```suggestion'))]
  for (const text of prose) {
    assert.doesNotMatch(text, /@all|(?<!\\)\[|https:\/\/|\$|tandem:v1/)
  }
  assert.equal((await s.pulls.get({ ref })).threads.length, 2)
})

test('a head that moved drops the result and asks for a new run', async () => {
  const w = world()
  const s = await worker(w)
  await s.run()
  w.prs[7]!.head = H2
  assert.match((await s.submit()).text, /dropped/)
  assert.deepEqual(w.sent, [])
  assert.equal(w.launches.length, 2)
  assert.deepEqual([s.entry().headSha, s.entry().state], [H2, 'running'])
  assert.ok((await s.call('term_1', tandem('get_diff'), { url: url(), path: 'a.ts' })).denied, 'the first terminal is done')
})

// ---- a partial post ----

test('a stop in the middle is taken up on request: the rest is posted, nothing twice, with no new agent', async () => {
  const w = world()
  const s = await worker(w)
  await s.run()
  const comments = [1, 2, 3].map((line) => ({ path: 'a.ts', side: 'new', line, text: `c${line}` }))
  const real = s.adapter.comment
  let n = 0
  s.adapter.comment = async (...a) => {
    if (++n === 2) throw new HostError('GitHub answered 502', 502)
    return real(...a)
  }
  await s.submit({ comments })
  assert.equal(s.entry().state, 'failed')
  assert.match(s.entry().error, /could not be posted in full: GitHub answered 502/)
  s.adapter.comment = real
  await s.run()
  await s.reviews.idle()
  assert.deepEqual(w.sent, ['line new 1', 'line new 2', 'line new 3', 'summary'])
  assert.equal(w.launches.length, 1)
  assert.equal(s.entry().state, 'done')
})

test('the result is in the ledger before anything is posted', async () => {
  const w = world()
  const s = await worker(w)
  await s.run()
  const kept: unknown[] = []
  const real = s.adapter.comment
  s.adapter.comment = async (...a) => (kept.push(s.entry().result?.summary.recommendation), real(...a))
  await s.submit()
  assert.deepEqual(kept, ['approve', 'approve'])
  assert.equal(s.entry().result, undefined, 'and gone once it is all posted')
})

test('a worker that stops while posting posts the rest at its next start, and a comment it had not recorded is not posted twice', async () => {
  const w = world()
  const s = await worker(w)
  await s.run()
  const kept = structuredClone(s.entry())
  await s.submit()
  const { body, anchor } = w.lines[0]!
  // As the ledger was just after the line comment reached the host and before that was written down.
  w.store.set(runKey(ref), { ...kept, result: { summary: summary(), comments: [{ anchor, body }] } })
  w.comments.length = 0
  w.sent.length = 0
  const t = await worker(w)
  await t.reviews.idle()
  assert.deepEqual(w.sent, ['summary'])
  assert.equal(t.entry().state, 'done')
})

test("a host's wait is kept, and one that is too long ends the posting with the reason", async () => {
  const w = world()
  const s = await worker(w)
  await s.run()
  w.failNext = [new HostError('slow down', 403, 7)]
  await s.submit()
  assert.deepEqual(w.slept, [7000, 1000, 1000])
  assert.equal(s.entry().state, 'done')
  await s.run(ref8)
  w.failNext = [new HostError('slow down', 403, MAX_WAIT_S + 60)]
  await s.submit({}, undefined, ref8)
  assert.match(s.entry(ref8).error, /wait of 6 minutes/)
})

// ---- the box ----

test('from a review terminal every tool but the four exact names is denied, and a denied call makes no ticket', async () => {
  const w = world()
  const s = await worker(w)
  await s.run()
  const others = ['Bash', 'Read', 'WebFetch', 'Task', 'mcp__x__tandem_submit_review', 'mcp__tandem__tandem_submit_review_x', 'tandem_submit_review', ...TOOL_NAMES].filter((t) => !guard.REVIEW_TOOLS.includes(t))
  assert.equal(others.length, 10)
  for (const tool of others) {
    assert.ok((await s.call('term_1', tool, { url: url() })).denied, tool)
    assert.equal((await s.call('term_x', tool, { url: url(), headSha: OTHER })).denied, undefined, `${tool} from another terminal`)
  }
  const callId = 'toolu_denied'
  s.hooks['agent.tool.before']!({ agent: 'claude', workspaceId: 'main', terminalId: 'term_1', tool: tandem('approve'), input: {}, callId }, () => {})
  assert.ok(!('ticket' in take(callId, 'tandem_approve', {}, w.clock)))
  for (const name of ['get_pull_request', 'get_context']) assert.equal((await s.call('term_1', tandem(name), { url: url() })).isError, false)
  assert.equal((await s.call('term_1', tandem('get_diff'), { url: url(), path: 'a.ts' })).isError, false)
})

test('a review terminal is bound to its pull request and its run, and only it can hand in', async () => {
  const w = world()
  const s = await worker(w)
  await s.run()
  for (const name of ['get_pull_request', 'get_diff', 'get_context']) refusedWith(await s.call('term_1', tandem(name), { url: url(ref8), path: 'a.ts' }), /another pull request/)
  refusedWith(await s.submit({}, 'term_other'), /not active in this terminal/)
  refusedWith(await s.submit({ run: 'guess' }), /not active in this terminal/)
  assert.deepEqual(w.sent, [])
})

const ends: [string, (s: Awaited<ReturnType<typeof worker>>) => Promise<unknown>][] = [
  ['done', (s) => s.submit()],
  ['failed', (s) => s.status('term_1', 'blocked')]
]
for (const [state, end] of ends) {
  test(`after a run ends ${state}, every call from its terminal is denied: at once, after a restart, and after a second run`, async () => {
    const w = world()
    const s = await worker(w)
    await s.run()
    await end(s)
    assert.equal(s.entry().state, state)
    const allDenied = async (x: typeof s) => {
      for (const tool of ['Bash', tandem('approve'), ...guard.REVIEW_TOOLS]) assert.ok((await x.call('term_1', tool, { url: url(), headSha: H1 })).denied, tool)
    }
    await allDenied(s)
    const t = await worker(w)
    await allDenied(t)
    w.prs[7]!.head = H2
    await t.run()
    assert.equal(w.launches.length, 2)
    await allDenied(t)
    assert.equal((await t.call('term_2', tandem('get_context'), { url: url() })).isError, false)
    await allDenied(await worker(w))
    assert.equal(w.approvals, 0)
  })

  test(`with the hook deny off and the switch on, a terminal whose run is ${state} is still refused inside each tool`, async () => {
    const w = world()
    const s = await worker(w, { noDeny: true })
    await s.run()
    for (const name of ['approve', 'comment', 'review']) refusedWith(await s.call('term_1', tandem(name), { url: url(), headSha: H1, text: 'x' }), /a review terminal never uses/)
    await end(s)
    const before = w.sent.length
    for (const x of [s, await worker(w, { noDeny: true })]) {
      for (const name of ['approve', 'comment', 'review']) refusedWith(await x.call('term_1', tandem(name), { url: url(), headSha: H1, text: 'x' }), /a review terminal never uses/)
      for (const name of ['get_pull_request', 'get_diff', 'get_context', 'submit_review']) refusedWith(await x.call('term_1', tandem(name), { url: url(), path: 'a.ts' }), /this review has ended/)
    }
    assert.deepEqual([w.approvals, w.sent.length, w.launches.length], [0, before, 1])
    assert.equal((await s.call('term_user', tandem('approve'), { url: url(), headSha: H1 })).isError, false, "the switch does let the person's own agent approve")
  })
}

test('the tool check holds from storage alone, when the guard has no copy', async () => {
  const w = world()
  const s = await worker(w, { noDeny: true })
  await s.run()
  const stored = w.store.get('reviewTerminals')!
  w.store.delete('reviewTerminals')
  const t = await worker(w, { noDeny: true }) // loads an empty list
  w.store.set('reviewTerminals', stored)
  refusedWith(await t.call('term_1', tandem('approve'), { url: url(), headSha: H1 }), /a review terminal never uses/)
})

test('after a restart with a run in the ledger, the first hook from its terminal is already guarded', async () => {
  const w = world()
  const s = await worker(w)
  await s.run()
  const t = await worker(w, { load: false })
  await guard.load(t.deps) // all that src/worker.ts awaits before it registers the hooks
  assert.ok((await t.call('term_1', 'Bash', { command: 'git status' })).denied)
  assert.equal((await t.call('term_1', tandem('get_context'), { url: url() })).isError, false)
})

test('a terminal is guarded before agent.launch returns and before the storage write', async () => {
  const w = world()
  const s = await worker(w)
  const seen: unknown[] = []
  const bash = () => s.hooks['agent.tool.before']!({ agent: 'claude', workspaceId: 'main', terminalId: 'term_1', tool: 'Bash', input: {}, callId: 'c' }, () => {})
  w.duringLaunch = () => seen.push(bash())
  const set = s.deps.storage.set
  s.deps.storage.set = async (k, v) => {
    if (k === 'reviewTerminals') seen.push(bash())
    return set(k, v)
  }
  await s.run()
  assert.equal(seen.length, 2)
  for (const answer of seen) assert.ok((answer as any)?.deny)
})

test('no review starts while the guard has not loaded, or while the endpoint is off', async () => {
  const w = world()
  w.store.set('reviewTerminals', 'broken')
  const s = await worker(w, { load: false })
  await assert.rejects(guard.load(s.deps), /cannot be read/)
  await assert.rejects(s.run(), /guard is not ready/)
  w.store.delete('reviewTerminals')
  await guard.load(s.deps)
  w.endpoint = 'the tools are off'
  await assert.rejects(s.run(), /the tools are off/)
  assert.equal(w.launches.length, 0)
})

test('a terminal is forgotten only when Orca lists others in its workspace and not it', async () => {
  const w = world()
  const s = await worker(w)
  await s.run()
  await s.submit()
  const kept = async () => {
    await guard.prune(s.deps)
    return Object.keys(w.store.get('reviewTerminals') as object).includes('term_1')
  }
  w.open = []
  assert.equal(await kept(), true, 'an empty listing proves nothing')
  w.failListing = true
  assert.equal(await kept(), true, 'a failed listing proves nothing')
  w.failListing = false
  w.open = Array.from({ length: guard.LIST_MAX }, (_, i) => `t${i}`)
  assert.equal(await kept(), true, 'a full page may leave it out')
  w.open = ['term_1', 'x']
  assert.equal(await kept(), true)
  w.open = ['x']
  assert.equal(await kept(), false)
})

test('an agent that sends a denied call all the same is refused, and does not turn the tools off', async () => {
  const w = world()
  const s = await worker(w)
  await s.run()
  const send = async (terminalId: string, name: string, callId: string) => {
    const input = { url: url(), headSha: H1 }
    s.hooks['agent.tool.before']!({ agent: 'claude', workspaceId: 'main', terminalId, tool: tandem(name), input, callId }, () => {})
    const answer: any = await s.server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: `tandem_${name}`, arguments: input, _meta: { 'claudecode/toolUseId': callId } } })
    return { text: answer.result.content[0].text, isError: answer.result.isError }
  }
  refusedWith(await send('term_1', 'approve', 'a'), /four review tools only/)
  await s.submit()
  refusedWith(await send('term_1', 'get_context', 'b'), /has ended/)
  assert.equal(s.server.tripped, false)
  assert.equal(w.approvals, 0)
})

test("a review agent's session is guarded in any terminal that takes it up, also after a restart", async () => {
  const w = world()
  const s = await worker(w)
  await s.run()
  const says = (x: typeof s, terminalId: string, sessionId: string) => x.events['agent.status.changed']!({ workspaceId: 'main', paneKey: 'p', terminalId, state: 'working', receivedAt: 0, sessionId })
  says(s, 'term_1', 'session-1')
  await s.submit()
  const t = await worker(w)
  says(t, 'term_new', 'session-1')
  says(t, 'term_user', 'session-2')
  assert.ok((await t.call('term_new', 'Bash', {})).denied)
  assert.equal((await t.call('term_user', 'Bash', {})).denied, undefined)
  assert.ok((await (await worker(w)).call('term_new', 'Bash', {})).denied)
})

// ---- launch ----

test("the launch drops the user's own flags and refuses every tool but the four", async () => {
  for (const [command, program] of [["claude '--dangerously-skip-permissions'", 'claude'], ["& 'C:\\Program Files\\c\\claude.exe' --allowedTools Bash", "& 'C:\\Program Files\\c\\claude.exe'"], ['claude', 'claude']]) {
    const w = world()
    w.command = command!
    const s = await worker(w)
    await s.run()
    const launched = w.launches[0]!.command
    assert.ok(launched.startsWith(`${program} --permission-mode dontAsk --setting-sources user --strict-mcp-config --no-chrome --tools= --allowedTools ${guard.REVIEW_TOOLS.join(' ')} --disallowedTools `), launched)
    assert.doesNotMatch(launched, /skip-permissions/)
    const refusedTools = launched.split('--disallowedTools ')[1]!.split(' ')
    for (const t of ['Bash', 'PowerShell', 'Write', 'WebFetch', tandem('approve'), tandem('comment'), tandem('review')]) assert.ok(refusedTools.includes(t), t)
    for (const t of guard.REVIEW_TOOLS) assert.ok(!refusedTools.includes(t), t)
  }
})

test('a launch that cannot take the flags ends the run as failed, and its terminal stays guarded', async () => {
  const w = world()
  w.command = 'my-wrapper claude'
  const s = await worker(w)
  assert.deepEqual(await s.run(), { state: 'failed', why: 'the review agent could not be started with its limits' })
  assert.ok(w.launches[0]!.command.startsWith('echo '), 'no agent is started in its place')
  assert.ok((await s.call('term_1', tandem('get_context'), { url: url() })).denied)
})

test('the flags go only to a pending launch of that agent and workspace', async () => {
  const w = world()
  const s = await worker(w)
  const launch = (over: Partial<LaunchEvent>) => s.hooks['agent.launch.before']!({ agent: 'claude', workspaceId: 'repo-id::/main', workspaceKind: 'worktree', terminalId: 'term_p', command: 'claude', env: {}, ...over }, () => 'changed')
  assert.equal(launch({}), undefined, 'nothing is pending')
  const during: unknown[] = []
  w.duringLaunch = () => during.push(launch({ agent: 'codex' }), launch({ workspaceId: 'x' }), launch({ workspaceKind: null }), launch({}))
  await s.run()
  assert.deepEqual(during, [undefined, undefined, undefined, 'changed'])
  assert.equal(launch({}), undefined, 'and none after it')
  assert.equal((await s.call('term_p', 'Bash', {})).denied, undefined, "the person's own launch is no review terminal")
})

test("no workspace on the pull request's head branch or commit is chosen; the repository's own comes first", async () => {
  const at = (id: string, branch: string, head: string, remote?: string, hostId = 'local') => ({ id, kind: 'worktree' as const, path: `/${id}`, branch, hostId, head, remote })
  const w = world()
  w.workspaces = [at('elsewhere', 'main', OTHER, 'git@github.com:x/y.git'), at('onbranch', 'feature', OTHER), at('oncommit', 'copy', H1), at('remote', 'main', OTHER, undefined, 'ssh:box'), at('good', 'main', OTHER)]
  await (await worker(w)).run()
  assert.equal(w.launches[0]!.workspaceId, 'good')
  const v = world()
  v.workspaces = w.workspaces.slice(0, 4)
  await (await worker(v)).run()
  assert.equal(v.launches[0]!.workspaceId, 'elsewhere')
  const u = world()
  u.workspaces = w.workspaces.slice(1, 4)
  await assert.rejects((await worker(u)).run(), /no local workspace/)
  assert.equal(u.launches.length, 0)
})

// ---- how a run ends without a result ----

for (const state of ['blocked', 'waiting'] as const) {
  test(`an agent that reports ${state} ends the run as failed, and nothing tells the person to open the terminal`, async () => {
    const w = world()
    const s = await worker(w)
    await s.run()
    await s.status('term_1', state)
    const { review } = await s.pulls.get({ ref })
    assert.deepEqual(review, { state: 'failed', why: 'the review agent asked for permission' })
    assert.doesNotMatch(JSON.stringify(w.posts), /terminal/)
  })
}

test('Orca reports a done that does not stay while an agent starts: it ends nothing', async () => {
  const w = world()
  const s = await worker(w)
  await s.run()
  for (const state of ['done', 'working', 'done', 'working']) s.events['agent.status.changed']!({ workspaceId: 'main', paneKey: 'p', terminalId: 'term_1', state, receivedAt: 0 })
  await s.reviews.idle()
  assert.equal(s.entry().state, 'running')
})

test('done without a result fails the run, but not before the agent has worked, nor from another terminal', async () => {
  const w = world()
  const s = await worker(w)
  await s.run()
  await s.status('term_1', 'done') // the agent is up, its prompt not sent yet
  await s.status('term_9', 'blocked')
  await s.status(undefined, 'blocked')
  assert.equal(s.entry().state, 'running')
  await s.status('term_1', 'working')
  await s.status('term_1', 'done')
  assert.match(s.entry().error, /without handing in a result/)
})

test('a run is over after 20 minutes, also when the worker restarted in between', async () => {
  for (const restart of [false, true]) {
    const w = world()
    let s = await worker(w)
    await s.run()
    w.clock += RUN_MS - 1
    await s.reviews.expire()
    assert.equal(s.entry().state, 'running')
    w.clock += 1
    if (restart) s = await worker(w)
    else await s.reviews.expire()
    assert.match(s.entry().error, /20 minutes/)
    refusedWith(await s.submit(), /^$/)
  }
})

// ---- automatic runs: the seam task 10 uses ----

test("no automatic run starts at all while the hook deny is not proven; the button does", async () => {
  const w = world()
  const s = await worker(w)
  assert.equal(guard.autoAllowed(), 'none')
  await assert.rejects(s.run(ref, { by: 'push', headSha: H1 }), /automatic reviews are off/)
  await assert.rejects(s.run(ref, { by: 'hourly' }), /automatic reviews are off/)
  assert.deepEqual(await s.run(), { state: 'running' })
})

test('an automatic run needs the pushed commit to be the head, no draft, the setting on, and no fork until that is allowed', async () => {
  const w = world()
  w.auto = () => 'no-forks'
  const s = await worker(w)
  const push: Why = { by: 'push', headSha: H1 }
  await assert.rejects(s.run(ref, { by: 'push', headSha: H2 }), /not the head/) // what the branch lookup's fallback finds
  w.prs[7]!.draft = true
  await assert.rejects(s.run(ref, push), /draft/)
  w.prs[7]!.draft = false
  w.settings.autoReview = false
  await assert.rejects(s.run(ref, push), /automatic reviews are off/)
  w.settings.autoReview = true
  w.prs[8]!.fromFork = true
  await assert.rejects(s.run(ref8, { by: 'hourly' }), /fork/)
  assert.equal(w.launches.length, 0)
  assert.deepEqual(await s.run(ref, push), { state: 'running' })
  await s.status('term_1', 'blocked')
  assert.equal((await s.run(ref, push)).state, 'failed')
  assert.equal(w.launches.length, 1, 'a failed head is not retried automatically')
  assert.equal((await s.run()).state, 'running', 'but it is on request')
  w.prs[8]!.draft = true
  assert.equal((await s.run(ref8)).state, 'queued', 'the button works on a draft and a fork')
})

test('a closed pull request, and a review agent Tandem cannot hold, start nothing', async () => {
  const w = world()
  const s = await worker(w)
  w.prs[7]!.state = 'merged'
  await assert.rejects(s.run(), /closed/)
  w.settings.reviewAgent = 'codex'
  await assert.rejects(s.run(ref8), /not one Tandem can hold/)
  assert.equal(w.launches.length, 0)
})

// ---- the tools ----

test('tandem_review asks for a run from an ordinary agent, and an agent does not see what the person allowed', async () => {
  const w = world()
  const s = await worker(w)
  assert.equal((await s.call('term_user', tandem('review'), { url: url() })).text, '{"state":"running"}')
  assert.doesNotMatch((await s.call('term_user', tandem('get_pull_request'), { url: url() })).text, /agentsMayApprove|"review"/)
  const ticket = { agent: 'claude', terminalId: undefined } as unknown as Ticket
  await assert.rejects(s.tools.runTool('tandem_review', { url: url() }, ticket), /Orca terminal/)
})

test('the description of tandem_submit_review states the limits of summary.ts', () => {
  const { description } = TOOL_LIST.find((t) => t.name === 'tandem_submit_review')!
  for (const part of [`at most ${LIMITS.bullets}, each at most ${LIMITS.text} characters`, 'exactly 1 change', 'exactly 1 size', `at most ${TOPIC_MAX.risk} risk`, `at most ${TOPIC_MAX.check} check`, `0 to ${LIMITS.moreRisks}`, `at most ${LIMITS.notRead} entries of at most ${LIMITS.path}`]) {
    assert.ok(description.includes(part), part)
  }
})
