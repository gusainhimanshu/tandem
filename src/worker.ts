// Tandem's worker. It fills Deps from Orca, awaits guard.load() (the stored review terminals), then
// registers the hooks and every area. No later task edits this file (docs/architecture.md, task 1).
import { execFile } from 'node:child_process'
import tls from 'node:tls'
import type { OrcaWorkerApi } from 'orca/worker'
import type { Deps, Json, Run } from './core/deps.ts'
import * as auth from './handlers/auth.ts'
import * as comments from './handlers/comments.ts'
import * as pulls from './handlers/pulls.ts'
import * as review from './handlers/review.ts'
import * as tools from './handlers/tools.ts'
import * as verdicts from './handlers/verdicts.ts'
import * as hooks from './hooks.ts'

// The worker starts git in checkouts that can hold a stranger's files, so no program may be found there. Windows looks in
// the folder a program is started in before PATH; and a PATH entry that is not a full path (".", "node_modules/.bin", on
// POSIX an empty one too) means that folder. Both are closed here, before anything is started, for all the worker starts.
export function fullPathsOnly(path: string | undefined, windows = process.platform === 'win32'): string {
  const entries = (windows ? path?.match(/(?:[^;"]|"[^"]*"?)+/g) : path?.split(':')) ?? []
  const kept = entries.filter((e) => (windows ? /^(?:[a-z]:[\\/]|\\\\)/i.test(e.replaceAll('"', '')) : e.startsWith('/')))
  // Never empty: POSIX reads an empty PATH as the current folder.
  return kept.join(windows ? ';' : ':') || (windows ? `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32` : '/usr/bin:/bin')
}
process.env.NoDefaultCurrentDirectoryInExePath = '1'
process.env.PATH = fullPathsOnly(process.env.PATH)

// The worker's environment without some variables (names compared without case, as Windows does).
export function envWithout(names: string[], env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out = names.map((n) => n.toUpperCase())
  return Object.fromEntries(Object.entries(env).filter(([k]) => !out.includes(k.toUpperCase())))
}

// No shell, ever: text from a pull request goes only to stdin.
export const run: Run = (cmd, args, options = {}) =>
  new Promise((resolve) => {
    const child = execFile(
      cmd,
      args,
      { cwd: options.cwd, timeout: options.timeoutMs ?? 30_000, windowsHide: true, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8', ...(options.withoutEnv ? { env: envWithout(options.withoutEnv) } : {}) },
      (error, stdout, stderr) =>
        resolve({ code: error ? (error.code ?? null) : 0, stdout, stderr })
    )
    child.stdin?.on('error', () => {}) // a program that exits without reading stdin is not an error here
    child.stdin?.end(options.input ?? '')
  })

export function makeDeps(orca: OrcaWorkerApi): Deps {
  type Status = Omit<Parameters<Deps['setStatus']>[0], 'part'>
  const parts = new Map<string, Status>()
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
    workspaceIds: async () => {
      const { workspaces, truncated } = await call('workspace.list')
      return truncated ? null : workspaces.map((w) => w.id)
    },
    hiddenProjects: async () => {
      const { projects, truncated } = await call('project.list')
      return truncated ? null : projects.filter((p) => p.hidden === true && (p.hostId === null || p.hostId === 'local')).map((p) => p.id)
    },
    terminals: async (workspaceId) => (await call('terminal.list', { workspaceId })).terminals,
    launchAgent: (params) => call('agent.launch', params),
    openEditor: async (params) => {
      await call('editor.open', params)
    },
    setStatus: async ({ part, ...status }) => {
      // The one place that decides the status bar: the most severe part shows; neutral when none is off.
      parts.set(part, status)
      const rank = (s: Status) => (s.tone === 'danger' ? 2 : s.tone === 'warning' ? 1 : 0)
      const shown = [...parts.values()].reduce<Status>((a, b) => (rank(b) > rank(a) ? b : a), { text: 'Tandem', tone: 'neutral', tooltip: 'Tandem: pull request reviews with agents' })
      await call('statusBar.update', { id: 'tandem', ...shown })
    },
    post: (event, payload) => orca.panels.post(event as never, payload as never)
  }
}

// Node trusts only its own list of certificate authorities. A security program or a company proxy that inspects HTTPS
// signs with one the computer's owner or administrator installed, which browsers accept and Node refuses. This adds the
// operating system's list to Node's, for every connection of this worker. Nothing is switched off: a certificate from
// anyone on neither list, or for another host name, is refused as before (docs/architecture.md, T14).
export function trustSystemCertificates(log: (message: string) => void, from: Pick<typeof tls, 'getCACertificates' | 'setDefaultCACertificates'> = tls): void {
  try {
    from.setDefaultCACertificates([...from.getCACertificates('default'), ...from.getCACertificates('system')])
  } catch {
    log("the operating system's certificates could not be read: only Node's own list is trusted") // or an Orca whose Node is too old
  }
}

const areas = [auth, pulls, comments, tools, verdicts, review]

// Orca waits for activate before it delivers the hook that started the worker (probed with `orca plugin
// dev hook` at 1.5 s and 3 s; a live agent's hook is proved by task 9), so the hooks below see the loaded
// review terminals. A load that fails or hangs must not leave Tandem
// with no hooks at all: they register anyway and run in hooks.failSafe until the load ends.
export const LOAD_TIMEOUT_MS = 2000

export async function start(orca: OrcaWorkerApi, parts: hooks.Parts = hooks.parts, loadTimeoutMs = LOAD_TIMEOUT_MS): Promise<void> {
  const deps = makeDeps(orca)
  trustSystemCertificates(deps.log)
  let ready = false
  const loading = Promise.resolve()
    .then(() => parts.guard.load(deps))
    .then(
      () => {
        ready = true // a late load still arms the guard
      },
      (error) => {
        deps.log(`guard.load failed: ${String(error)}`)
        deps.setStatus({ part: 'guard', text: 'Tandem: guard failed', tone: 'danger', tooltip: "Tandem's tools are off until Orca restarts it" }).catch(() => {})
      }
    )
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([loading, new Promise((resolve) => (timer = setTimeout(resolve, loadTimeoutMs)))])
  clearTimeout(timer)
  if (!ready) deps.log('guard.load did not finish: hooks run fail-safe until it does')
  hooks.register(orca, deps, parts, () => ready)
  for (const area of areas) area.register(orca, deps)
  parts.triggers.start(deps)
}

export default function activate(orca: OrcaWorkerApi): Promise<void> {
  return start(orca)
}
