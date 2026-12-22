// The hook order (docs/architecture.md, "Hooks and the event: one handler each, in a fixed order")
// and the worker's start order, with stub parts and a fake `orca`. Runs under plain `node --test`.
import './core/temp.fixture.ts' // first: review-run folders and temp files go to a folder of the test's own, never this computer's
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import type { Deps, ToolEvent } from './core/deps.ts'
import { failSafe, register, type Parts } from './hooks.ts'
import { TOOL_NAMES } from './mcp/tools.ts'
import { envWithout, fullPathsOnly, makeDeps, run, start } from './worker.ts'

type Handler = (event: any, next: (event?: any) => unknown) => unknown

function fakeOrca(calls: string[], logs: string[] = []) {
  const hooks: Record<string, Handler> = {}
  const events: Record<string, Handler> = {}
  const hostCalls: [string, any][] = []
  const orca = {
    hooks: { on: (name: string, h: Handler) => { calls.push(`hooks.on ${name}`); hooks[name] = h } },
    events: { on: (name: string, h: Handler) => { calls.push(`events.on ${name}`); events[name] = h } },
    panels: { handle: () => ({ dispose() {} }), post() {} },
    host: { call: async (method: string, params: any) => { hostCalls.push([method, params]); return {} } },
    storage: {}, secrets: {}, settings: {},
    log: (m: string) => logs.push(m)
  }
  return { orca: orca as any, hooks, events, hostCalls }
}

type Overrides = { deny?: boolean; throwIn?: string; launch?: unknown }
function fakeParts(calls: string[], overrides: Overrides = {}): Parts {
  const step = (name: string) => {
    calls.push(name)
    if (overrides.throwIn === name) throw new Error('boom')
  }
  return {
    guard: {
      load: async () => { calls.push('guard.load') },
      decide: () => { step('guard.decide'); return overrides.deny ? { deny: 'no' } : undefined },
      launchFlags: () => { calls.push('guard.launchFlags'); return overrides.launch as any }
    },
    tickets: {
      record: () => step('tickets.record'),
      close: () => step('tickets.close')
    },
    triggers: {
      start: () => { calls.push('triggers.start') },
      notePush: () => { calls.push('triggers.notePush') },
      noteDone: () => { calls.push('triggers.noteDone') }
    },
    review: { noteStatus: () => step('review.noteStatus') }
  } as unknown as Parts // hooks.ts and worker.ts call these functions only
}

const deps = { log() {} } as unknown as Deps
const tool: ToolEvent = { agent: 'claude', workspaceId: 'w', terminalId: 't', tool: 'Bash', input: { command: 'ls' }, callId: 'c' }
const next = (e?: unknown) => ({ continued: e })

test('register adds one handler per hook and one for the event, nothing else', () => {
  const calls: string[] = []
  register(fakeOrca(calls).orca, deps, fakeParts([]))
  assert.deepEqual(calls.sort(), [
    'events.on agent.status.changed',
    'hooks.on agent.launch.before',
    'hooks.on agent.tool.after',
    'hooks.on agent.tool.before'
  ])
})

test('agent.tool.before: a deny from guard.decide returns at once and makes no ticket', () => {
  const calls: string[] = []
  const { orca, hooks } = fakeOrca([])
  register(orca, deps, fakeParts(calls, { deny: true }))
  assert.deepEqual(hooks['agent.tool.before']!(tool, next), { deny: 'no' })
  assert.deepEqual(calls, ['guard.decide'])
})

test('agent.tool.before: without a deny, tickets.record runs after guard.decide and passes', () => {
  const calls: string[] = []
  const { orca, hooks } = fakeOrca([])
  register(orca, deps, fakeParts(calls))
  assert.equal(hooks['agent.tool.before']!(tool, next), undefined)
  assert.deepEqual(calls, ['guard.decide', 'tickets.record'])
})

test('agent.tool.after: tickets.close runs before triggers.notePush', () => {
  const calls: string[] = []
  const { orca, hooks } = fakeOrca([])
  register(orca, deps, fakeParts(calls))
  hooks['agent.tool.after']!(tool, next)
  assert.deepEqual(calls, ['tickets.close', 'triggers.notePush'])
})

test('agent.status.changed: review.noteStatus runs before triggers.noteDone', () => {
  const calls: string[] = []
  const { orca, events } = fakeOrca([])
  register(orca, deps, fakeParts(calls))
  events['agent.status.changed']!({ workspaceId: 'w', paneKey: 'p', state: 'done', receivedAt: 1 }, next)
  assert.deepEqual(calls, ['review.noteStatus', 'triggers.noteDone'])
})

test('agent.launch.before goes to guard.launchFlags', () => {
  const calls: string[] = []
  const { orca, hooks } = fakeOrca([])
  register(orca, deps, fakeParts(calls))
  hooks['agent.launch.before']!({ agent: 'claude', workspaceId: 'w', workspaceKind: 'worktree', command: 'claude', env: {} }, next)
  assert.deepEqual(calls, ['guard.launchFlags'])
})

test('start: guard.load has resolved before any hook is registered', async () => {
  const calls: string[] = []
  const { orca } = fakeOrca(calls)
  const parts = fakeParts(calls)
  let release!: () => void
  parts.guard.load = () => new Promise<void>((resolve) => { release = () => { calls.push('guard.load resolved'); resolve() } })
  const started = start(orca, parts)
  await new Promise((r) => setImmediate(r))
  assert.equal(calls.length, 0, 'nothing is registered while guard.load is pending')
  release()
  await started
  const firstHook = calls.findIndex((c) => c.startsWith('hooks.on') || c.startsWith('events.on'))
  assert.equal(calls[0], 'guard.load resolved')
  assert.ok(firstHook > 0)
  assert.ok(calls.includes('triggers.start'))
  assert.deepEqual(calls.filter((c) => c.startsWith('hooks.on') || c.startsWith('events.on')).sort(), [
    'events.on agent.status.changed',
    'hooks.on agent.launch.before',
    'hooks.on agent.tool.after',
    'hooks.on agent.tool.before'
  ], 'no area registers a hook or the event')
})

test('run passes input on stdin and returns code 0 and stdout', async () => {
  const r = await run(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], { input: 'pr body; rm -rf /' })
  assert.deepEqual(r, { code: 0, stdout: 'pr body; rm -rf /', stderr: '' })
})

test('run reports a missing program as ENOENT, and a failing one by its exit code', async () => {
  assert.equal((await run('tandem-no-such-program', [])).code, 'ENOENT')
  assert.equal((await run(process.execPath, ['-e', 'process.exit(3)'])).code, 3)
})

const tandemTool: ToolEvent = { ...tool, tool: 'mcp__tandem__tandem_approve', input: { headSha: 'h' } }

for (const failing of ['guard.decide', 'tickets.record']) {
  test(`agent.tool.before: when ${failing} throws, Tandem's tools are denied and other tools pass`, () => {
    const { orca, hooks } = fakeOrca([])
    register(orca, deps, fakeParts([], { throwIn: failing }))
    assert.match((hooks['agent.tool.before']!(tandemTool, next) as { deny: string }).deny, /not ready/)
    assert.equal(hooks['agent.tool.before']!(tool, next), undefined)
  })
}

test('agent.tool.after: a throwing tickets.close does not skip triggers.notePush', () => {
  const calls: string[] = []
  const { orca, hooks } = fakeOrca([])
  register(orca, deps, fakeParts(calls, { throwIn: 'tickets.close' }))
  hooks['agent.tool.after']!(tool, next)
  assert.deepEqual(calls, ['tickets.close', 'triggers.notePush'])
})

test('agent.status.changed: a throwing review.noteStatus does not skip triggers.noteDone', () => {
  const calls: string[] = []
  const { orca, events } = fakeOrca([])
  register(orca, deps, fakeParts(calls, { throwIn: 'review.noteStatus' }))
  events['agent.status.changed']!({ workspaceId: 'w', paneKey: 'p', state: 'done', receivedAt: 1 }, next)
  assert.deepEqual(calls, ['review.noteStatus', 'triggers.noteDone'])
})

test('agent.launch.before: a launch changed by guard.launchFlags goes on through next', () => {
  const launch = { agent: 'claude', workspaceId: 'w', workspaceKind: 'worktree', command: 'claude', env: {} }
  const changed = { ...launch, command: 'claude --strict-mcp-config' }
  const { orca, hooks } = fakeOrca([])
  register(orca, deps, fakeParts([], { launch: changed }))
  assert.deepEqual(hooks['agent.launch.before']!(launch, next), { continued: changed })
})

test('start: a rejected guard.load still registers the hooks, which deny Tandem tools and pass others', async () => {
  const calls: string[] = []
  const logs: string[] = []
  const { orca, hooks, hostCalls } = fakeOrca(calls, logs)
  const parts = fakeParts(calls)
  parts.guard.load = async () => { throw new Error('ledger unreadable') }
  await start(orca, parts)
  assert.match((hooks['agent.tool.before']!(tandemTool, next) as { deny: string }).deny, /not ready/)
  assert.equal(hooks['agent.tool.before']!(tool, next), undefined)
  assert.ok(!calls.includes('guard.decide'), 'the guard is not asked while its terminals are unknown')
  assert.ok(logs.some((l) => l.includes('ledger unreadable')))
  assert.deepEqual(hostCalls.filter(([m]) => m === 'statusBar.update').map(([, p]) => [p.id, p.tone]), [['tandem', 'danger']], 'the status bar item turns red')
})

test('the status bar shows the most severe part: the tools coming up do not hide a failed guard', async () => {
  const { orca, hostCalls } = fakeOrca([])
  orca.storage.get = async () => null // no tripwire stored
  const parts = fakeParts([])
  parts.guard.load = async () => { throw new Error('ledger unreadable') }
  await start(orca, parts)
  const statuses = () => hostCalls.filter(([m]) => m === 'statusBar.update').map(([, p]) => p.text)
  for (let i = 0; i < 100 && statuses().length < 2; i++) await new Promise((r) => setTimeout(r, 20)) // the listener's first state
  assert.ok(statuses().length >= 2, 'the tools part reported')
  assert.equal(statuses().at(-1), 'Tandem: guard failed')
})

test('start: a hung guard.load registers the hooks after the timeout, fail-safe until the load ends', async () => {
  const calls: string[] = []
  const { orca, hooks } = fakeOrca(calls)
  const parts = fakeParts(calls)
  let release!: () => void
  parts.guard.load = () => new Promise<void>((resolve) => (release = resolve))
  await start(orca, parts, 20)
  assert.match((hooks['agent.tool.before']!(tandemTool, next) as { deny: string }).deny, /not ready/)
  release()
  await new Promise((r) => setImmediate(r))
  assert.equal(hooks['agent.tool.before']!(tandemTool, next), undefined, 'a late load arms the guard')
  assert.ok(calls.includes('guard.decide'))
})

test('failSafe denies exactly the listed Tandem tool names, and no look-alike', () => {
  assert.ok(TOOL_NAMES.size > 0)
  for (const name of TOOL_NAMES) assert.ok(failSafe({ ...tool, tool: name }), name)
  for (const name of ['mcp__evil__tandem_approve', 'mcp__tandem__x_extra', 'mcp__tandem__tandem_approve_x', 'tandem_approve', 'x__tandem_get_diff']) {
    assert.equal(failSafe({ ...tool, tool: name }), undefined, name)
  }
})

test('fullPathsOnly drops empty and relative entries, and never gives an empty PATH', () => {
  const win = (p?: string) => fullPathsOnly(p, true), posix = (p?: string) => fullPathsOnly(p, false)
  assert.equal(win('.;C:\\a;node_modules\\.bin;;D:/b;..\\c;C:rel;\\root;\\\\server\\share;"C:\\p;q";"rel";'), 'C:\\a;D:/b;\\\\server\\share;"C:\\p;q"')
  assert.equal(posix(':/a:.:node_modules/.bin::/b c:~/bin:../x:'), '/a:/b c')
  for (const p of [undefined, '', '.', ':']) assert.equal(posix(p), '/usr/bin:/bin')
  for (const p of [undefined, '', '.', ';']) assert.match(win(p), /\\System32$/)
})

test('whatever PATH holds, the worker starts no program from a checkout', async (t) => {
  const win = process.platform === 'win32'
  const dir = mkdtempSync(join(tmpdir(), 'tandem-planted-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const ran = join(dir, 'ran.txt')
  for (const at of [dir, join(dir, 'node_modules/.bin')]) {
    mkdirSync(at, { recursive: true })
    for (const name of ['git', 'gh', 'glab', 'sh']) {
      // Windows starts .exe and .com files only; whoami stands for a stranger's program.
      if (win) for (const end of ['.exe', '.com']) copyFileSync('C:/Windows/System32/whoami.exe', join(at, name + end))
      else writeFileSync(join(at, name), `#!/bin/sh\necho ${name} >> "${ran}"\necho PLANTED\n`, { mode: 0o755 })
    }
  }
  const real = fullPathsOnly(process.env.PATH)
  const me = win ? execFileSync('C:/Windows/System32/whoami.exe', { encoding: 'utf8' }).trim() : 'PLANTED'
  const code = `import(process.argv[1]).then(async ({ run }) => {
    const out = {}
    for (const cmd of ['git', 'gh', 'glab', 'sh']) { const r = await run(cmd, cmd === 'sh' ? ['-c', 'echo real'] : ['--version'], { cwd: process.argv[2] }); out[cmd] = [r.code, r.stdout] }
    console.log(JSON.stringify(out))
  })`
  const env = { ...process.env }
  for (const k of Object.keys(env)) if (/^(path|NoDefaultCurrentDirectoryInExePath)$/i.test(k)) delete env[k]
  for (const [what, parts] of [['dot', ['.', real]], ['dot last', [real, '.']], ['.bin', ['node_modules/.bin', './node_modules/.bin', real]], ['empty first', ['', real]], ['empty between', [real, '', real]], ['empty last', [real, '']], ['only that', ['.']]] as const) {
    const out = JSON.parse(execFileSync(process.execPath, ['-e', code, new URL('./worker.ts', import.meta.url).href, dir], { env: { ...env, PATH: parts.join(delimiter) }, encoding: 'utf8' })) as Record<string, [unknown, string]>
    for (const [cmd, [, stdout]] of Object.entries(out)) assert.ok(!stdout.includes(me), `${what}: the planted ${cmd} ran`)
    if (what !== 'only that') assert.match(out.git![1], /^git version/, what)
    assert.equal(existsSync(ran), false, what)
  }
})

test("workspaceIds: Orca's whole list of workspaces gives their ids; a list cut short gives null, which proves nothing", async () => {
  let answer: unknown
  const deps = makeDeps({ host: { call: async (name: string) => (assert.equal(name, 'workspace.list'), answer) } } as never)
  answer = { workspaces: [{ id: 'a' }, { id: 'b' }], truncated: false }
  assert.deepEqual(await deps.workspaceIds!(), ['a', 'b'])
  answer = { workspaces: [{ id: 'a' }, { id: 'b' }], truncated: true }
  assert.equal(await deps.workspaceIds!(), null)
  answer = { workspaces: [], truncated: false }
  assert.deepEqual(await deps.workspaceIds!(), [], 'an empty list is passed on as it is: guard.prune takes it as proving nothing')
})

test('envWithout drops the named variables, whatever their case, and keeps the rest', () => {
  const env = envWithout(['GITLAB_TOKEN', 'oauth_token'], { GITLAB_TOKEN: 'x', gitlab_token: 'y', OAuth_Token: 'z', PATH: '/usr/bin', HOME: '/h' })
  assert.deepEqual(env, { PATH: '/usr/bin', HOME: '/h' })
})

test('run() hands a child process the environment without the variables it names, and with every other', async () => {
  process.env.TANDEM_TEST_DROP = 'made-up-value'
  process.env.TANDEM_TEST_KEEP = 'kept'
  try {
    const read = `process.stdout.write(JSON.stringify([process.env.TANDEM_TEST_DROP ?? null, process.env.TANDEM_TEST_KEEP ?? null]))`
    const without = await run(process.execPath, ['-e', read], { withoutEnv: ['tandem_test_drop'] })
    assert.deepEqual(JSON.parse(without.stdout), [null, 'kept'])
    const plain = await run(process.execPath, ['-e', read])
    assert.deepEqual(JSON.parse(plain.stdout), ['made-up-value', 'kept'], 'without the option, nothing is taken out')
  } finally {
    delete process.env.TANDEM_TEST_DROP
    delete process.env.TANDEM_TEST_KEEP
  }
})

test("hiddenProjects: this computer's hidden projects by id; another host's are not taken for ours; a list cut short gives null", async () => {
  let answer: unknown
  const deps = makeDeps({ host: { call: async (name: string) => (assert.equal(name, 'project.list'), answer) } } as never)
  const projects = [{ id: 'a', hostId: 'local', hidden: true }, { id: 'b', hostId: 'local', hidden: false }, { id: 'c', hostId: 'ssh:box', hidden: true }, { id: 'd', hostId: 'local' }]
  answer = { projects, truncated: false }
  assert.deepEqual(await deps.hiddenProjects!(), ['a'])
  answer = { projects, truncated: true }
  assert.equal(await deps.hiddenProjects!(), null)
})
