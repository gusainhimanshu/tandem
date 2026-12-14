// Which host a git remote is (docs/architecture.md, "Which host is a remote"). The host is taken
// from the parsed URL and must equal a known host: never a prefix or a substring.
import type { HostKind, Repo } from './model.ts'

const KNOWN: Record<string, HostKind> = { 'github.com': 'github', 'gitlab.com': 'gitlab', 'bitbucket.org': 'bitbucket' }

// The https form and both SSH forms (`git@h:p`, `ssh://git@h:2222/p`). Any `user@` is dropped, the
// host lower-cased and a trailing dot removed; the port does not name the host.
export function parseRemote(remote: string): { host: string; path: string } | null {
  if (typeof remote !== 'string') return null
  let host: string
  let path: string
  const scp = /^(?:[^@/:]+@)?([^@/:]+):(?!\/\/)(.+)$/.exec(remote.trim())
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(remote.trim())) {
    let url: URL
    try {
      url = new URL(remote.trim())
    } catch {
      return null
    }
    if (!['https:', 'http:', 'ssh:', 'git+ssh:'].includes(url.protocol)) return null
    host = url.hostname
    path = decodeURIComponent(url.pathname)
  } else if (scp) {
    host = scp[1]!
    path = scp[2]!
  } else return null
  host = host.toLowerCase().replace(/\.$/, '')
  path = path.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '')
  if (!host || !path || path.split('/').some((part) => part === '' || part === '.' || part === '..')) return null
  return { host, path }
}

// `gitlabHosts`: self-hosted GitLab hosts the user added, or that glab is signed in to.
export function repoFromRemote(remote: string, gitlabHosts: string[] = []): Repo | null {
  const parsed = parseRemote(remote)
  if (!parsed) return null
  const kind = KNOWN[parsed.host] ?? (gitlabHosts.includes(parsed.host) ? 'gitlab' : undefined)
  if (!kind) return null
  if (kind !== 'gitlab' && parsed.path.split('/').length !== 2) return null // GitHub and Bitbucket: owner/repo
  return { kind, host: parsed.host, path: parsed.path }
}
