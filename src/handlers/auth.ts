// Task 2: sign-in per host and self-hosted GitLab hosts. Stub from task 1: every request throws "not built".
import type { OrcaWorkerApi } from 'orca/worker'
import type { Deps } from '../core/deps.ts'
import type { HostKind } from '../core/model.ts'

declare module 'orca' {
  interface PluginRequests {
    'auth.status': {
      output: { hosts: { host: string; kind: HostKind; source: 'cli' | 'token' | 'none'; login?: string; problem?: string }[] }
    }
    'auth.setToken': { input: { host: string; kind: HostKind; token: string; email?: string }; output: { ok: true } } // never returns the token
    'auth.clearToken': { input: { host: string }; output: { ok: true } }
    'hosts.add': { input: { webUrl: string }; output: { host: string } }
  }
}

const notBuilt = (): never => {
  throw new Error('not built')
}

export function register(orca: OrcaWorkerApi, _deps: Deps): void {
  orca.panels.handle('auth.status', notBuilt)
  orca.panels.handle('auth.setToken', notBuilt)
  orca.panels.handle('auth.clearToken', notBuilt)
  orca.panels.handle('hosts.add', notBuilt)
}
