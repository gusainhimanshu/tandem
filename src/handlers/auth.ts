// Sign-in per host and self-hosted GitLab hosts. The logic is in src/hosts/auth.ts; no answer carries a token.
import type { OrcaWorkerApi } from 'orca/worker'
import type { Deps } from '../core/deps.ts'
import type { HostKind } from '../core/model.ts'
import { authFor } from '../hosts/auth.ts'

declare module 'orca' {
  interface PluginRequests {
    'auth.status': {
      // needed: a remote of an open workspace points at the host, or the user added it. Every built-in host is listed.
      output: { hosts: { host: string; kind: HostKind; source: 'cli' | 'token' | 'none'; needed: boolean; login?: string; problem?: string }[] }
    }
    'auth.setToken': { input: { host: string; kind: HostKind; token: string; email?: string }; output: { ok: true } } // never returns the token
    'auth.clearToken': { input: { host: string }; output: { ok: true } }
    'hosts.add': { input: { webUrl: string }; output: { host: string } }
  }
}

export function register(orca: OrcaWorkerApi, deps: Deps): void {
  const auth = authFor(deps)
  orca.panels.handle('auth.status', async () => ({ hosts: await auth.status() }))
  orca.panels.handle('auth.setToken', (input) => auth.setToken(input))
  orca.panels.handle('auth.clearToken', (input) => auth.clearToken(input))
  orca.panels.handle('hosts.add', (input) => auth.addHost(input))
}
