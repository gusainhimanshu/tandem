// Tandem's worker. It fills Deps from Orca, awaits guard.load() (the stored review terminals), then
// registers the hooks and every area. No later task edits this file (docs/architecture.md, task 1).
import { execFile } from 'node:child_process'
import type { OrcaWorkerApi } from 'orca/worker'
import type { Deps, Json, Run } from './core/deps.ts'
import * as auth from './handlers/auth.ts'
import * as comments from './handlers/comments.ts'
import * as pulls from './handlers/pulls.ts'
import * as review from './handlers/review.ts'
import * as tools from './handlers/tools.ts'
import * as verdicts from './handlers/verdicts.ts'
import * as hooks from './hooks.ts'

// No shell, ever: text from a pull request goes only to stdin.
export const run: Run = (cmd, args, options = {}) =>
  new Promise((resolve) => {
    const child = execFile(
      cmd,
      args,
      { cwd: options.cwd, timeout: options.timeoutMs ?? 30_000, windowsHide: true, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout, stderr) =>
        resolve({ code: error ? (error.code ?? null) : 0, stdout, stderr })
    )
    child.stdin?.on('error', () => {}) // a program that exits without reading stdin is not an error here
    child.stdin?.end(options.input ?? '')
  })

export function makeDeps(orca: OrcaWorkerApi): Deps {
  const call = orca.host.call.bind(orca.host)
  return {
    now: Date.now,
    log: (message) => orca.log(message),
    storage: {
      get: (key) => orca.storage.get(key) as Promise<Json | null>,
      set: (key, value) => orca.storage.set(key, value),
      delete: (key) => orca.storage.delete(key),
      keys: () => orca.storage.keys()
    },
    secrets: {
      get: (key) => orca.secrets.get(key),
      set: (key, value) => orca.secrets.set(key, value),
      delete: (key) => orca.secrets.delete(key),
      protection: async () => (await call('secrets.protection')).status
    },
    settings: { get: (key) => orca.settings.get(key) as Promise<Json | undefined> },
    run,
    fetch: (input, init) => fetch(input, init),
    workspaces: async () => (await call('workspace.list')).workspaces,
    terminals: async (workspaceId) => (await call('terminal.list', { workspaceId })).terminals,
    launchAgent: (params) => call('agent.launch', params),
    openEditor: async (params) => {
      await call('editor.open', params)
    },
    setStatus: async (params) => {
      await call('statusBar.update', { id: 'tandem', ...params })
    },
    post: (event, payload) => orca.panels.post(event as never, payload as never)
  }
}

const areas = [auth, pulls, comments, tools, verdicts, review]

export async function start(orca: OrcaWorkerApi, parts: hooks.Parts = hooks.parts): Promise<void> {
  const deps = makeDeps(orca)
  await parts.guard.load(deps) // before any hook: a restart never answers a hook without the review terminals
  hooks.register(orca, deps, parts)
  for (const area of areas) area.register(orca, deps)
  parts.triggers.start(deps)
}

export default function activate(orca: OrcaWorkerApi): Promise<void> {
  return start(orca)
}
