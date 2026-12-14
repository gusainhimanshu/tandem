// Task 6: the agent endpoint's listener and the tripwire's reset. Its register starts the listener.
// Stub from task 1: every request throws "not built".
import type { OrcaWorkerApi } from 'orca/worker'
import type { Deps } from '../core/deps.ts'

declare module 'orca' {
  interface PluginRequests {
    'tools.resume': { output: { ok: true } } // after the tripwire
  }
}

const notBuilt = (): never => {
  throw new Error('not built')
}

export function register(orca: OrcaWorkerApi, _deps: Deps): void {
  orca.panels.handle('tools.resume', notBuilt)
}
