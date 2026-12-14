// Auth order per host (docs/architecture.md, "Auth order per host"), checked when first needed and
// again after a 401 or a new token:
//   1. the host's CLI is signed in (gh for GitHub, glab for GitLab; Bitbucket has none) → CLI transport
//   2. a token in the plugin's secrets under token:<scheme>://<host>:<port> → HTTPS transport
//   3. nothing: the panel shows the Connect form.
// A token is never returned, logged, stored outside secrets, or put in an error message.
import type { Deps } from '../core/deps.ts'
import type { HostKind, Repo } from '../core/model.ts'
import type { HostAdapter } from './adapter.ts'
import { adapters } from './index.ts'
import { cliTransport, HostError, httpsTransport, type Transport } from './transport.ts'

type Entry = { host: string; kind: HostKind; web: string; api: string }
type Source = 'cli' | 'token' | 'none'
export type HostStatus = { host: string; kind: HostKind; source: Source; login?: string; problem?: string }

const BUILT_IN: Entry[] = [
  { host: 'github.com', kind: 'github', web: 'https://github.com', api: 'https://api.github.com' },
  { host: 'gitlab.com', kind: 'gitlab', web: 'https://gitlab.com', api: 'https://gitlab.com/api/v4' },
  { host: 'bitbucket.org', kind: 'bitbucket', web: 'https://bitbucket.org', api: 'https://api.bitbucket.org/2.0' }
]
const CLI: Partial<Record<HostKind, 'gh' | 'glab'>> = { github: 'gh', gitlab: 'glab' }
const KINDS: HostKind[] = ['github', 'gitlab', 'bitbucket']
const NAMES: Record<HostKind, string> = { github: 'GitHub', gitlab: 'GitLab', bitbucket: 'Bitbucket' }
export const IN_MEMORY = 'Kept in memory only: this computer has no keychain, so Tandem will ask for the token again after Orca restarts.'

// The secrets key: scheme, host and port of the host's web address, so a token is found only there.
export function tokenKey(web: string): string {
  const url = new URL(web)
  return `token:${url.protocol}//${url.hostname}:${url.port || '443'}`
}

const stored = (value: string): { token: string; email?: string } | null => {
  try {
    const v = JSON.parse(value)
    return typeof v?.token === 'string' ? v : null
  } catch {
    return null
  }
}

function authorization(kind: HostKind, token: string, email?: string): string {
  return kind === 'bitbucket' ? `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}` : `Bearer ${token}`
}

function makeAdapter(kind: HostKind, transport: Transport): HostAdapter {
  try {
    return adapters[kind](transport)
  } catch (error) {
    if (String((error as Error)?.message) === 'not built') throw new HostError(`${NAMES[kind]} is not supported yet`)
    throw error
  }
}

const safe = (error: unknown): string => (error instanceof HostError ? error.message : 'the host could not be reached')

export function createAuth(deps: Deps) {
  const memory = new Map<string, string>() // tokens where there is no keychain: this worker's life only
  const resolved = new Map<string, Promise<{ source: Source; transport?: Transport }>>()

  async function entries(): Promise<Entry[]> {
    const added = await deps.storage.get('hosts')
    const list = Array.isArray(added) ? added : []
    const own = list.flatMap((h: any): Entry[] =>
      typeof h?.host === 'string' && typeof h?.web === 'string' ? [{ host: h.host, kind: 'gitlab', web: h.web, api: `${h.web}/api/v4` }] : []
    )
    return [...BUILT_IN, ...own]
  }

  async function find(host: unknown): Promise<Entry | undefined> {
    return typeof host === 'string' ? (await entries()).find((e) => e.host === host) : undefined
  }

  async function readToken(entry: Entry): Promise<{ token: string; email?: string } | null> {
    const key = tokenKey(entry.web)
    const value = memory.get(key) ?? (await deps.secrets.get(key).catch(() => null))
    return value ? stored(value) : null
  }

  async function resolve(entry: Entry): Promise<{ source: Source; transport?: Transport }> {
    const cmd = CLI[entry.kind]
    if (cmd) {
      const signedIn = await deps.run(cmd, ['auth', 'status', '--hostname', entry.host], { timeoutMs: 15_000 })
      if (signedIn.code === 0) return { source: 'cli', transport: cliTransport(deps.run, cmd, entry.host) }
    }
    const saved = await readToken(entry)
    if (saved) return { source: 'token', transport: httpsTransport(deps.fetch, entry.api, authorization(entry.kind, saved.token, saved.email)) }
    return { source: 'none' }
  }

  function resolveCached(entry: Entry) {
    let p = resolved.get(entry.host)
    if (!p) {
      p = resolve(entry)
      resolved.set(entry.host, p)
      p.catch(() => resolved.delete(entry.host))
    }
    return p
  }

  return {
    async status(): Promise<HostStatus[]> {
      const out: HostStatus[] = []
      for (const entry of await entries()) {
        const row: HostStatus = { host: entry.host, kind: entry.kind, source: 'none' }
        try {
          const { source, transport } = await resolveCached(entry)
          row.source = source
          if (transport) row.login = await makeAdapter(entry.kind, transport).me()
          if (source === 'token' && memory.has(tokenKey(entry.web))) row.problem = IN_MEMORY
        } catch (error) {
          row.problem = safe(error)
          if ((error as HostError).status === 401) resolved.delete(entry.host)
        }
        out.push(row)
      }
      return out
    },

    // The token is checked with me() before it is kept.
    async setToken(input: unknown): Promise<{ ok: true }> {
      const { host, kind, token, email } = (input ?? {}) as Record<string, unknown>
      if (typeof kind !== 'string' || !KINDS.includes(kind as HostKind)) throw new HostError('refused: not a host kind')
      const entry = await find(host)
      if (!entry || entry.kind !== kind) throw new HostError(`refused: ${typeof host === 'string' ? host : 'that host'} is not a ${NAMES[kind as HostKind]} host you added`)
      if (typeof token !== 'string' || !/^[\x21-\x7e]{1,1024}$/.test(token)) throw new HostError('refused: that does not look like a token')
      if (kind === 'bitbucket' && (typeof email !== 'string' || !/^[^\s:@]+@[^\s:@]+$/.test(email))) throw new HostError('refused: Bitbucket needs your Atlassian account email')
      const value = JSON.stringify(kind === 'bitbucket' ? { token, email } : { token })
      await makeAdapter(entry.kind, httpsTransport(deps.fetch, entry.api, authorization(entry.kind, token, email as string))).me()
      const key = tokenKey(entry.web)
      if ((await deps.secrets.protection()) === 'unavailable') memory.set(key, value)
      else {
        await deps.secrets.set(key, value)
        memory.delete(key)
      }
      resolved.delete(entry.host)
      return { ok: true }
    },

    async clearToken(input: unknown): Promise<{ ok: true }> {
      const entry = await find((input as Record<string, unknown> | null)?.host)
      if (!entry) throw new HostError('refused: not a host Tandem knows')
      const key = tokenKey(entry.web)
      memory.delete(key)
      await deps.secrets.delete(key).catch(() => {}) // none stored, or no keychain
      resolved.delete(entry.host)
      return { ok: true }
    },

    // A self-hosted GitLab, by its web address (it may carry a path).
    // shortcut: not confirmed with GET <url>/api/v4/version here (that needs a token); setToken's me() confirms it. Upgrade with task 11.
    async addHost(input: unknown): Promise<{ host: string }> {
      const webUrl = (input as Record<string, unknown> | null)?.webUrl
      let url: URL
      try {
        url = new URL(String(webUrl))
      } catch {
        throw new HostError('refused: not a web address')
      }
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new HostError('refused: give the https address of the GitLab, with nothing after the path')
      const host = url.host.replace(/\.$/, '')
      if (BUILT_IN.some((e) => e.host === url.hostname.replace(/\.$/, ''))) throw new HostError(`refused: ${host} is already known`)
      const web = `${url.protocol}//${host}${url.pathname.replace(/\/+$/, '')}`
      const current = await deps.storage.get('hosts')
      const list = (Array.isArray(current) ? current : []).filter((h: any) => h?.host !== host)
      await deps.storage.set('hosts', [...list, { host, web }])
      return { host }
    },

    // The adapter for a repository, through the first source in the auth order.
    async adapter(repo: Repo): Promise<HostAdapter> {
      const entry = await find(repo.host)
      if (!entry || entry.kind !== repo.kind) throw new HostError(`refused: ${repo.host} is not a host Tandem knows`)
      const { transport } = await resolveCached(entry)
      if (!transport) throw new HostError(`Not signed in to ${entry.host}`, 401)
      return makeAdapter(entry.kind, transport)
    },

    // After a 401: check the order again on the next call.
    forget(host: string): void {
      resolved.delete(host)
    }
  }
}

export type Auth = ReturnType<typeof createAuth>

const instances = new WeakMap<Deps, Auth>()
// One per worker: the handlers and every other area share it (and its in-memory tokens).
export function authFor(deps: Deps): Auth {
  let auth = instances.get(deps)
  if (!auth) instances.set(deps, (auth = createAuth(deps)))
  return auth
}
