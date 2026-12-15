// Sign-in per host and self-hosted GitLab hosts. The logic is in src/hosts/auth.ts; no answer carries a token.
import type { OrcaWorkerApi } from 'orca/worker'
import type { Deps } from '../core/deps.ts'
import type { HostKind } from '../core/model.ts'
import { authFor, type HostStatus } from '../hosts/auth.ts'

declare module 'orca' {
  interface PluginRequests {
    'auth.status': {
      input: { fresh?: boolean } // fresh: a person asked: a kept "not signed in" is asked again
      // needed: a remote of an open workspace points at the host, or the user added it. Every built-in host is listed.
      // tokenStored: a token is kept for the host, whatever source is in use, so the panel can offer to forget it.
      output: { hosts: HostStatus[] }
    }
    'auth.setToken': { input: { host: string; kind: HostKind; token: string; email?: string }; output: { ok: true } } // never returns the token
    'auth.clearToken': { input: { host: string }; output: { ok: true } }
    'hosts.add': { input: { webUrl: string }; output: { host: string; added: boolean } } // added: false if it was listed
  }
}

export function register(orca: OrcaWorkerApi, deps: Deps): void {
  const auth = authFor(deps)
  orca.panels.handle('auth.status', async (input) => ({ hosts: await auth.status(input) }))
  orca.panels.handle('auth.setToken', (input) => auth.setToken(input))
  orca.panels.handle('auth.clearToken', (input) => auth.clearToken(input))
  orca.panels.handle('hosts.add', (input) => auth.addHost(input))
}
