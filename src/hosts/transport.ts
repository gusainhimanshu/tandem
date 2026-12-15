// The Transport seam (docs/architecture.md, "One model, three hosts"): CLI (gh, glab through
// deps.run, which is execFile and never a shell) and HTTPS (fetch, redirects handled by hand).
import type { Json, Run } from '../core/deps.ts'

export type Request = { method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'; path: string; body?: Json }
export type Response = { status: number; headers: Record<string, string>; body: string }
export type Transport = (request: Request) => Promise<Response>

// Its message names the call and the status only: never a header, a token or a body. `retryAfter`:
// seconds to wait, from the retry-after header of a 429 or a secondary rate limit (403).
export class HostError extends Error {
  readonly status: number
  readonly retryAfter?: number
  // Orca hands this code to the tab. timeout: a write that got no answer, never "Not sent". rate_limited: the host is
  // limiting requests, which the tab says with when to try again.
  code?: 'timeout' | 'rate_limited'
  constructor(message: string, status = 0, retryAfter?: number) {
    super(message)
    this.name = 'HostError'
    this.status = status
    if (retryAfter !== undefined) this.retryAfter = retryAfter
  }
}

// A path is built from checked ids. It starts with '/', so it cannot read as a flag, and holds only
// printable ASCII without spaces, so it stays one argument.
function checkPath(path: string): void {
  if (typeof path !== 'string' || !/^\/[\x21-\x7e]*$/.test(path)) throw new HostError('refused: a request path that is not a plain API path')
}

// `gh api` / `glab api`, signed in by the CLI itself: Tandem never sees its token. The body goes on
// stdin; arguments are fixed words, the checked host and the checked path.
export function cliTransport(run: Run, cmd: 'gh' | 'glab', host: string): Transport {
  if (!/^[a-z0-9][a-z0-9.-]*(:\d+)?$/.test(host)) throw new HostError('refused: not a host name')
  return async (request) => {
    checkPath(request.path)
    const args = ['api', '--hostname', host, '--include', '-X', request.method]
    if (request.body !== undefined) {
      if (cmd === 'glab') args.push('--header', 'Content-Type: application/json') // glab before 1.123.0 names no type, and GitLab answers 415
      args.push('--input', '-')
    }
    args.push(request.path)
    const result = await run(cmd, args, request.body === undefined ? {} : { input: JSON.stringify(request.body) })
    const parsed = parseIncluded(result.stdout)
    // No exit code: the program was stopped (its time ran out), so a write may have reached the host.
    if (!parsed) throw result.code === null ? unanswered(`${cmd} api ${request.method} failed: `, request) : new HostError(`${cmd} api ${request.method} failed (exit ${String(result.code)})`)
    return parsed
  }
}

// `--include` output: a status line, headers, a blank line, the body.
export function parseIncluded(stdout: string): Response | null {
  const end = /\r?\n\r?\n/.exec(stdout)
  const [statusLine, ...lines] = stdout.slice(0, end?.index ?? stdout.length).split(/\r?\n/)
  const status = /^HTTP\/[\d.]+ (\d{3})\b/.exec(statusLine ?? '')
  if (!end || !status) return null
  const headers: Record<string, string> = {}
  for (const line of lines) {
    const i = line.indexOf(':')
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim()
  }
  return { status: Number(status[1]), headers, body: stdout.slice(end.index + end[0].length) }
}

const MAX_REDIRECTS = 5

// Node's own words for a certificate it refused, or '': a fixed word in capitals, never text from the other side.
function refusedCertificate(error: unknown): string {
  const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code
  return typeof code === 'string' && /^[A-Z_]{1,60}$/.test(code) && /CERT|_CA$|VERIFY_LEAF|HOSTNAME_MISMATCH/.test(code) ? code : ''
}

// `fetch` with the stored credential in `Authorization` only. `base` is the API root, https only. A
// redirect is followed only to the same scheme, host and port; any other is refused unfollowed, so
// the credential never leaves that origin. A request, redirects and body included, ends after `timeoutMs`:
// a host that takes the connection and never answers must not hold up the panel or the review queue.
export const HTTPS_TIMEOUT_MS = 30_000
// A write with no answer may still have reached the host: never call it "not sent".
export const MAY_HAVE_POSTED = 'no answer in time. It may have been posted: look on the host before you send it again.'
const unanswered = (prefix: string, request: Request, status = 0) => {
  const write = request.method !== 'GET' && request.path !== '/graphql' // GitHub's GraphQL reads are POSTs
  const error = new HostError(`${prefix}${write ? MAY_HAVE_POSTED : 'no answer'}`, status)
  if (write) error.code = 'timeout'
  return error
}
export function httpsTransport(fetchFn: typeof fetch, base: string, authorization: string, timeoutMs = HTTPS_TIMEOUT_MS): Transport {
  const origin = new URL(base).origin
  if (!base.startsWith('https://') || base.endsWith('/')) throw new HostError('refused: an API root that is not https')
  return async (request) => {
    checkPath(request.path)
    let url = new URL(base + request.path)
    let method: string = request.method
    let body = request.body === undefined ? undefined : JSON.stringify(request.body)
    const signal = AbortSignal.timeout(timeoutMs)
    for (let hop = 0; ; hop++) {
      if (url.protocol !== 'https:' || url.origin !== origin) throw new HostError('refused: a request to another origin')
      const headers: Record<string, string> = { Authorization: authorization, Accept: 'application/json', 'User-Agent': 'tandem' }
      if (body !== undefined) headers['Content-Type'] = 'application/json'
      let response: globalThis.Response
      try {
        response = await fetchFn(url, { method, headers, body, redirect: 'manual', signal })
      } catch (error) {
        const code = refusedCertificate(error)
        throw code ? new HostError(`${request.method} ${url.host} failed: its certificate was refused (${code}), so nothing was sent. A security program or proxy may be inspecting HTTPS`) : unanswered(`${request.method} ${url.host} failed: `, request)
      }
      const location = response.headers.get('location')
      if (response.status >= 300 && response.status < 400 && location !== null) {
        const next = new URL(location, url)
        if (next.protocol !== 'https:' || next.origin !== origin) throw new HostError(`${request.method} ${url.host}: redirect to another origin not followed`, response.status)
        if (hop >= MAX_REDIRECTS) throw new HostError(`${request.method} ${url.host}: too many redirects`, response.status)
        if (response.status !== 307 && response.status !== 308) {
          method = 'GET'
          body = undefined
        }
        url = next
        continue
      }
      const out: Record<string, string> = {}
      response.headers.forEach((value, key) => (out[key] = value))
      try {
        return { status: response.status, headers: out, body: await response.text() }
      } catch {
        throw unanswered(`${request.method} ${url.host} failed: `, request, response.status)
      }
    }
  }
}
