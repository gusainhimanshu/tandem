// Auth order per host (docs/architecture.md, "Auth order per host"), checked when first needed, again
// after a 401 or a new token, and on every call while the answer is "none" (so `gh auth login` after
// Tandem started counts at once):
//   1. the host's CLI is signed in (gh for GitHub, glab for GitLab; Bitbucket has none) → CLI transport
//   2. a token in the plugin's secrets under token:<scheme>://<host>:<port> → HTTPS transport
//   3. nothing: the panel shows the Connect form.
// A token is never returned, logged, stored outside secrets, or put in an error message.
import type { Deps } from '../core/deps.ts'
import type { HostKind, Repo } from '../core/model.ts'
import { repoFromRemote } from '../core/repos.ts'
import type { HostAdapter } from './adapter.ts'
import { adapters } from './index.ts'
import { cliTransport, HostError, httpsTransport, type Transport } from './transport.ts'

type Entry = { host: string; kind: HostKind; web: string; api: string }
type Source = 'cli' | 'token' | 'none'
// needed: a remote of an open workspace points at the host, or the user added it.
// tokenStored: a token is kept for the host (secrets or memory), whatever source is in use, so the panel can offer to forget it.
export type HostStatus = { host: string; kind: HostKind; source: Source; needed: boolean; tokenStored: boolean; login?: string; problem?: string }

const BUILT_IN: Entry[] = [
  { host: 'github.com', kind: 'github', web: 'https://github.com', api: 'https://api.github.com' },
  { host: 'gitlab.com', kind: 'gitlab', web: 'https://gitlab.com', api: 'https://gitlab.com/api/v4' },
  { host: 'bitbucket.org', kind: 'bitbucket', web: 'https://bitbucket.org', api: 'https://api.bitbucket.org/2.0' }
]
const CLI: Partial<Record<HostKind, 'gh' | 'glab'>> = { github: 'gh', gitlab: 'glab' }
// The variables glab reads a token from (its documentation names these).
export const GLAB_TOKEN_ENV = ['GITLAB_TOKEN', 'GITLAB_ACCESS_TOKEN', 'OAUTH_TOKEN']
const KINDS: HostKind[] = ['github', 'gitlab', 'bitbucket']
const NAMES: Record<HostKind, string> = { github: 'GitHub', gitlab: 'GitLab', bitbucket: 'Bitbucket' }
export const IN_MEMORY = 'Kept in memory only: this computer has no keychain, so Tandem will ask for the token again after Orca restarts.'

// The secrets key: scheme, host and port of the host's web address, so a token is found only there.
export function tokenKey(web: string): string {
  const url = new URL(web)
  return `token:${url.protocol}//${url.hostname}:${url.port || '443'}`
}

const stored = (kind: HostKind, value: string): { token: string; email?: string } | null => {
  try {
    const v = JSON.parse(value)
    return typeof v?.token === 'string' && (kind !== 'bitbucket' || typeof v.email === 'string') ? v : null
  } catch {
    return null
  }
}

function authorization(kind: HostKind, token: string, email?: string): string {
  return kind === 'bitbucket' ? `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}` : `Bearer ${token}`
}

// At most `limit` at a time (150 workspaces must not mean 150 git processes at once); results keep their order.
export const GIT_AT_ONCE = 8
async function inBatches<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i]!)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return out
}

const safe = (error: unknown): string => (error instanceof HostError ? error.message : 'the host could not be reached')

// One host's row in auth.status waits at most this long, so a silent host (a company GitLab with the VPN
// off) shows as "did not answer" on its own row while the others show at once, well inside Orca's 30 s.
export const STATUS_HOST_MS = 5_000
// A "not signed in" answer is shared for this long, so one panel load (auth.status and prs.list, one ask
// per workspace) asks gh once, not once per workspace; a sign-in made after it counts at the next load.
export const NONE_MS = 10_000

export function createAuth(deps: Deps, hostMs = STATUS_HOST_MS) {
  const memory = new Map<string, string>() // tokens where there is no keychain: this worker's life only
  const resolved = new Map<string, Promise<{ source: Source; transport?: Transport }>>()
  const noneAt = new Map<string, number>() // when a kept "not signed in" was asked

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
    return value ? stored(entry.kind, value) : null
  }

  async function resolve(entry: Entry): Promise<{ source: Source; transport?: Transport }> {
    const cmd = CLI[entry.kind]
    if (cmd) {
      // A GitLab the person added: glab never gets a GitLab token from the environment, which an older glab could send to
      // whatever host was typed. Only glab's own sign-in for that host counts.
      const run: typeof deps.run = BUILT_IN.includes(entry) ? deps.run : (c, a, o = {}) => deps.run(c, a, { ...o, withoutEnv: GLAB_TOKEN_ENV })
      const signedIn = await run(cmd, ['auth', 'status', '--hostname', entry.host], { timeoutMs: 15_000 })
      if (signedIn.code === 0) return { source: 'cli', transport: watch(entry, cliTransport(run, cmd, entry.host)) }
    }
    const saved = await readToken(entry)
    if (saved) return { source: 'token', transport: watch(entry, httpsTransport(deps.fetch, entry.api, authorization(entry.kind, saved.token, saved.email))) }
    return { source: 'none' }
  }

  // A 401 from any call (a revoked or rejected token) means the order is checked again on the next call.
  function watch(entry: Entry, transport: Transport): Transport {
    return async (request) => {
      const response = await transport(request)
      if (response.status === 401) resolved.delete(entry.host)
      return response
    }
  }

  // Hosts a remote of an open local workspace points at (`git remote get-url origin`).
  // Filled as remotes are read: status() takes what it has when its time is up.
  async function inUse(list: Entry[], used: Set<string>): Promise<void> {
    const gitlabHosts = list.filter((e) => !BUILT_IN.includes(e)).map((e) => e.host)
    // On this machine: Orca's workspace.list names a worktree's host 'local' and a project-group folder's null.
    const local = (await deps.workspaces().catch(() => [])).filter((w) => w.hostId === 'local' || w.hostId === null)
    await inBatches(local, GIT_AT_ONCE, async (w) => {
      const r = await deps.run('git', ['remote', 'get-url', 'origin'], { cwd: w.path, timeoutMs: 10_000 })
      const host = r.code === 0 ? repoFromRemote(r.stdout.trim(), gitlabHosts)?.host : undefined
      if (host) used.add(host)
    })
  }

  function resolveCached(entry: Entry) {
    const at = noneAt.get(entry.host)
    if (at !== undefined && deps.now() - at >= NONE_MS) resolved.delete(entry.host)
    let p = resolved.get(entry.host)
    if (!p) {
      noneAt.delete(entry.host)
      const mine = (p = resolve(entry))
      resolved.set(entry.host, mine)
      const ours = () => resolved.get(entry.host) === mine
      // A signed-in answer is kept; "not signed in" for NONE_MS only; a failure never.
      mine.then((r) => void (r.source === 'none' && ours() && noneAt.set(entry.host, deps.now())), () => void (ours() && resolved.delete(entry.host)))
    }
    return p
  }


  async function dropHost(host: string): Promise<void> {
    const current = await deps.storage.get('hosts')
    await deps.storage.set('hosts', (Array.isArray(current) ? current : []).filter((h: any) => h?.host !== host))
    resolved.delete(host)
  }

  // The token is checked with me() before it is kept.
  async function connect(input: unknown): Promise<{ ok: true }> {
    const { host, kind, token, email } = (input ?? {}) as Record<string, unknown>
    if (typeof kind !== 'string' || !KINDS.includes(kind as HostKind)) throw new HostError('refused: not a host kind')
    const entry = await find(host)
    if (!entry || entry.kind !== kind) throw new HostError(`refused: ${typeof host === 'string' ? host : 'that host'} is not a ${NAMES[kind as HostKind]} host you added`)
    if (typeof token !== 'string' || !/^[\x21-\x7e]{1,1024}$/.test(token)) throw new HostError('refused: that does not look like a token')
    if (kind === 'bitbucket' && (typeof email !== 'string' || !/^[^\s:@]+@[^\s:@]+$/.test(email))) throw new HostError('refused: Bitbucket needs your Atlassian account email')
    const value = JSON.stringify(kind === 'bitbucket' ? { token, email } : { token })
    await adapters[entry.kind](httpsTransport(deps.fetch, entry.api, authorization(entry.kind, token, email as string))).me()
    const key = tokenKey(entry.web)
    if ((await deps.secrets.protection()) === 'unavailable') memory.set(key, value)
    else {
      await deps.secrets.set(key, value)
      memory.delete(key)
    }
    resolved.delete(entry.host)
    return { ok: true }
  }

  return {
    // fresh: a person asked (Check now, Try again, Connect), so a kept "not signed in" is asked again.
    // A passive load shares it with the other callers of the same load.
    async status(input?: unknown): Promise<HostStatus[]> {
      const list = await entries()
      if ((input as { fresh?: unknown } | undefined)?.fresh === true) {
        for (const e of list) if (noneAt.has(e.host)) resolved.delete(e.host)
      }
      const used = new Set<string>()
      const reading = inUse(list, used)
      const late = <T,>(value: T) => new Promise<T>((r) => setTimeout(r, hostMs, value).unref?.())
      // All hosts at once, each within hostMs: one that does not answer must not hold up the rest.
      const rows = await Promise.all(list.map(async (entry) => {
        const tokenStored = (await readToken(entry).catch(() => null)) !== null
        const row: HostStatus = { host: entry.host, kind: entry.kind, source: 'none', needed: false, tokenStored }
        let found: Source = 'none' // the source, also when me() then fails
        const check = async () => {
          const { source, transport } = await resolveCached(entry)
          found = source
          const login = transport ? await adapters[entry.kind](transport).me() : undefined
          return { source, login }
        }
        try {
          const done = await Promise.race([check(), late(null)])
          if (!done) {
            row.problem = `${entry.host} did not answer within ${hostMs / 1000} seconds. Check now tries again.`
            return row
          }
          row.source = done.source
          if (done.login !== undefined) row.login = done.login
          if (done.source === 'token' && memory.has(tokenKey(entry.web))) row.problem = IN_MEMORY
        } catch (error) {
          row.source = found
          row.problem = safe(error)
          if ((error as HostError).status === 401) {
            row.source = 'none' // a revoked or rejected sign-in is no sign-in
            delete row.login
            row.problem = `${entry.host} refused the sign-in (401): connect again.`
          }
        }
        return row
      }))
      await Promise.race([reading, late(undefined)])
      for (const row of rows) row.needed = used.has(row.host) || !BUILT_IN.some((e) => e.host === row.host)
      return rows
    },

    // A failed connect leaves one log line with the reason: the panel's message is gone once it is closed. Only a host
    // Tandem knows is named, since a token can be pasted into the wrong field.
    async setToken(input: unknown): Promise<{ ok: true }> {
      try {
        return await connect(input)
      } catch (error) {
        const { host, token, email } = (input ?? {}) as Record<string, unknown>
        const entry = await find(host).catch(() => undefined)
        let why = !entry ? 'not a host the user added' : error instanceof HostError ? error.message : 'the answer could not be read or the token could not be kept'
        for (const secret of [token, email]) if (typeof secret === 'string' && secret !== '') why = why.split(secret).join('•••')
        deps.log(`connect to ${entry?.host ?? 'a host'} failed: ${why}`)
        // The host stays: only the panel knows whether this press of Connect added it, and takes it out then.
        throw error
      }
    },

    async clearToken(input: unknown): Promise<{ ok: true }> {
      const entry = await find((input as Record<string, unknown> | null)?.host)
      if (!entry) throw new HostError('refused: not a host Tandem knows')
      const key = tokenKey(entry.web)
      memory.delete(key)
      await deps.secrets.delete(key).catch(() => {}) // none stored, or no keychain: read back below
      resolved.delete(entry.host)
      // Read back: a token still there, or a keychain that cannot be read, is not "forgotten".
      let left: 'stored' | 'unread' | null = memory.has(key) ? 'stored' : null
      if (!left) {
        try {
          if ((await deps.secrets.get(key)) !== null) left = 'stored'
        } catch {
          if ((await deps.secrets.protection().catch(() => 'os-keyring')) !== 'unavailable') left = 'unread'
        }
      }
      if (left === 'stored') throw new HostError(`could not forget the token for ${entry.host}: it is still stored`)
      if (left === 'unread') throw new HostError(`could not forget the token for ${entry.host}: the keychain could not be read, so Tandem cannot tell whether it is gone`)
      if (!BUILT_IN.includes(entry)) await dropHost(entry.host) // Forget on an added host forgets the host too
      return { ok: true }
    },

    // A self-hosted GitLab, by its web address (it may carry a path).
    // shortcut: not confirmed with GET <url>/api/v4/version here (that needs a token); setToken's me() confirms it. Upgrade if this form ever takes the token too.
    // added: false when the host was listed already (as typed, or with a trailing dot or other case), so a
    // panel that takes a host out after a failed connect takes out only one it really added.
    async addHost(input: unknown): Promise<{ host: string; added: boolean }> {
      const webUrl = (input as Record<string, unknown> | null)?.webUrl
      let url: URL
      try {
        if (typeof webUrl !== 'string' || webUrl.length > 2048) throw new Error()
        url = new URL(webUrl)
      } catch {
        throw new HostError('refused: not a web address')
      }
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new HostError('refused: give the https address of the GitLab, with nothing after the path')
      const hostname = url.hostname.replace(/\.$/, '')
      // A DNS name only: no IP address, no single label (localhost), no punycode look-alike.
      if (!/^(?!-)[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z][a-z0-9-]*$/.test(hostname) || hostname.split('.').some((l) => l.startsWith('xn--')))
        throw new HostError('refused: give the GitLab by its DNS name')
      // Under a built-in host, or repeating one as labels (gitlab.com.evil.example, a pasted look-alike).
      if (BUILT_IN.some((e) => `.${hostname}.`.includes(`.${e.host}.`)))
        throw new HostError(`refused: ${hostname} belongs to, or repeats the name of, a host Tandem already knows`)
      const host = url.port ? `${hostname}:${url.port}` : hostname
      const web = `https://${host}${url.pathname.replace(/\/+$/, '')}`
      const current = await deps.storage.get('hosts')
      const all = Array.isArray(current) ? current : []
      const list = all.filter((h: any) => h?.host !== host)
      await deps.storage.set('hosts', [...list, { host, web }])
      resolved.delete(host)
      return { host, added: list.length === all.length }
    },

    // The adapter for a repository, through the first source in the auth order.
    async adapter(repo: Repo): Promise<HostAdapter> {
      const entry = await find(repo.host)
      if (!entry || entry.kind !== repo.kind) throw new HostError(`refused: ${repo.host} is not a host Tandem knows`)
      const { transport } = await resolveCached(entry)
      if (!transport) throw new HostError(`Not signed in to ${entry.host}`, 401)
      return adapters[entry.kind](transport)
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
