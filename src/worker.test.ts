// The hook order (docs/architecture.md, "Hooks and the event: one handler each, in a fixed order")
// and the worker's start order, with stub parts and a fake `orca`. Runs under plain `node --test`.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Deps, ToolEvent } from './core/deps.ts'
import { register, type Parts } from './hooks.ts'
import { run, start } from './worker.ts'

type Handler = (event: any, next: (event?: any) => unknown) => unknown

function fakeOrca(calls: string[]) {
  const hooks: Record<string, Handler> = {}
  const events: Record<string, Handler> = {}
  const orca = {
    hooks: { on: (name: string, h: Handler) => { calls.push(`hooks.on ${name}`); hooks[name] = h } },
    events: { on: (name: string, h: Handler) => { calls.push(`events.on ${name}`); events[name] = h } },
    panels: { handle: () => ({ dispose() {} }), post() {} },
    host: { call: async () => ({}) },
    storage: {}, secrets: {}, settings: {},
    log() {}
  }
  return { orca: orca as any, hooks, events }
}

function fakeParts(calls: string[], overrides: { deny?: boolean; ticketInput?: unknown } = {}): Parts {
  return {
    guard: {
      load: async () => { calls.push('guard.load') },
      decide: () => { calls.push('guard.decide'); return overrides.deny ? { deny: 'no' } : undefined },
      launchFlags: () => { calls.push('guard.launchFlags'); return undefined }
    },
    tickets: {
      record: (e: ToolEvent) => {
        calls.push('tickets.record')
        return overrides.ticketInput === undefined ? undefined : { ...e, input: overrides.ticketInput as any }
      },
      close: () => { calls.push('tickets.close') }
    },
    triggers: {
      start: () => { calls.push('triggers.start') },
      notePush: () => { calls.push('triggers.notePush') },
      noteDone: () => { calls.push('triggers.noteDone') }
    },
    review: { noteStatus: () => { calls.push('review.noteStatus') } }
  }
}

const deps = {} as Deps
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

test('agent.tool.before: an event changed by tickets.record goes on through next', () => {
  const { orca, hooks } = fakeOrca([])
  register(orca, deps, fakeParts([], { ticketInput: { command: 'ls', _ticket: 'x' } }))
  assert.deepEqual(hooks['agent.tool.before']!(tool, next), { continued: { ...tool, input: { command: 'ls', _ticket: 'x' } } })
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
})

test('run passes input on stdin and returns code 0 and stdout', async () => {
  const r = await run(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], { input: 'pr body; rm -rf /' })
  assert.deepEqual(r, { code: 0, stdout: 'pr body; rm -rf /', stderr: '' })
})

test('run reports a missing program as ENOENT, and a failing one by its exit code', async () => {
  assert.equal((await run('tandem-no-such-program', [])).code, 'ENOENT')
  assert.equal((await run(process.execPath, ['-e', 'process.exit(3)'])).code, 3)
})
