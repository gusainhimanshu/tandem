// Which host a git remote is (docs/architecture.md, "Which host is a remote"). The host is taken
// from the parsed URL and must equal a known host: never a prefix or a substring.
import type { HostKind, Repo } from './model.ts'

export const KNOWN: Record<string, HostKind> = { 'github.com': 'github', 'gitlab.com': 'gitlab', 'bitbucket.org': 'bitbucket' }
const HOSTNAME = /^[A-Za-z0-9.-]+$/ // ASCII only, checked before lower-casing: a look-alike letter (U+212A) must not become a known host

// The https form and both SSH forms (`git@h:p`, `ssh://git@h:2222/p`). Any `user@` is dropped, the
// host lower-cased and a trailing dot removed. `port` is the https port ('' for the default, and for SSH).
export function parseRemote(remote: string): { host: string; port: string; path: string } | null {
  if (typeof remote !== 'string') return null
  const text = remote.trim()
  let host: string
  let port = ''
  let path: string
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    let url: URL
    try {
      url = new URL(text)
      path = decodeURIComponent(url.pathname)
    } catch {
      return null
    }
    if (!['https:', 'http:', 'ssh:', 'git+ssh:'].includes(url.protocol)) return null
    host = url.hostname
    if (url.protocol === 'https:') port = url.port
  } else {
    const scp = /^(?:[^@/:]+@)?([^@/:]+):(?!\/\/)(.+)$/.exec(text)
    if (!scp) return null
    host = scp[1]!
    path = scp[2]!
  }
  if (!HOSTNAME.test(host)) return null
  host = host.toLowerCase().replace(/\.$/, '')
  path = path.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '')
  if (!host || !path || path.split('/').some((part) => part === '' || part === '.' || part === '..')) return null
  return { host, port, path }
}

// `gitlabHosts`: self-hosted GitLab hosts the user added in the panel (`hostname` or `hostname:port`, as
// stored); a host glab is signed in to counts only once added. A remote matches one by hostname, since its SSH port is not the web port;
// an https remote with that exact port is preferred. The Repo carries the host as stored.
export function repoFromRemote(remote: string, gitlabHosts: string[] = []): Repo | null {
  const parsed = parseRemote(remote)
  if (!parsed) return null
  const known = KNOWN[parsed.host]
  if (known) {
    if (known !== 'gitlab' && parsed.path.split('/').length !== 2) return null // GitHub and Bitbucket: owner/repo
    return { kind: known, host: parsed.host, path: parsed.path }
  }
  const exact = parsed.port ? `${parsed.host}:${parsed.port}` : parsed.host
  const host = gitlabHosts.find((h) => h === exact) ?? gitlabHosts.find((h) => h.split(':')[0] === parsed.host)
  return host ? { kind: 'gitlab', host, path: parsed.path } : null
}
