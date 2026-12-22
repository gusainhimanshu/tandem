// Task 3: the pull request list, one pull request, one file's diff rows, and opening the review tab.
import { appendFile, lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { Deps, Workspace } from '../core/deps.ts'
import { parsePatch } from '../core/diff.ts'
import { allowanceUntil, repoKey, switchesOn, switchOn } from '../core/policy.ts'
import { readMarker } from '../core/marker.ts'
import type { ChangedFile, HostKind, Merging, PullRequest, PullRequestRef, Repo, ReviewState, Row, Summary, Thread } from '../core/model.ts'
import { openRequests } from '../core/actions.ts'
import { repoFromRemote } from '../core/repos.ts'
import { runKey } from '../core/review.ts'
import { nextCheckAt } from '../core/triggers.ts'
import { BRANCHES, type HostAdapter, type OpenPull } from '../hosts/adapter.ts'
import { authFor } from '../hosts/auth.ts'
import { HostError } from '../hosts/transport.ts'
import { reviewsOf } from './review.ts'
import { toolsState } from './tools.ts'
import { pasteLine } from './verdicts.ts'

declare module 'orca' {
  interface PluginRequests {
    // unchecked: workspaces not looked at before the answer was due; the panel can say the list may be incomplete.
    // waitingIncomplete: some host's waiting list was not read whole, so more may be waiting.
    // hiddenWaiting: pull requests waiting for your review left out because their project is hidden in Orca.
    // hiddenUnknown: some hidden ones may be listed, because Orca did not say which projects are hidden ('orca'), or git did
    // not say in time which repository a hidden project is ('git').
    // repos: one per distinct repository among the rows, and every repository whose switch is on (filled by task 7); absent = no switch shown.
    'prs.list': { output: { mine: Row[]; waiting: Row[]; nextCheckAt: number; toolsOff?: 'port' | 'tripwire'; unannounced?: { count: number; lastAt: number }; unchecked?: number; waitingIncomplete?: true; hiddenWaiting?: number; hiddenUnknown?: 'orca' | 'git'; repos?: { repo: Repo; agentsMayApprove: boolean }[] } }
    'review.open': { input: { ref: PullRequestRef }; output: { opened: true } }
    'pr.get': {
      // look: the tab only wants the head, after a pr.changed. Nothing it would not draw is asked of the host then: no
      // merging, no mayWrite.
      input: { ref: PullRequestRef; look?: true }
      output: {
        pr: PullRequest
        files: ChangedFile[]
        complete: boolean
        filesProblem?: string // the file list could not be read: the host's reason (files is then empty and complete false)
        threads: Thread[]
        moreComments: number | null // comments not read: 0 none; n exactly n; null some, count unknown. The tab links to pr.url
        me: string
        summary?: Summary
        review?: ReviewState
        agentsMayApprove: boolean
        allowanceUntil?: number
        // Only on your own open pull request, and only in the answer to the tab (task 15). chosen: the way last used here
        // through Tandem if still allowed, else the host's suggestion. requests: the open send-backs, newest last.
        merging?: Merging & { chosen?: string }
        // Only on someone else's open pull request, and only in the answer to the tab: whether you can write to its
        // repository, as the host says. A problem: Tandem could not find out.
        mayWrite?: boolean | { problem: string }
        // line: the line to paste for it, while no agent read it through Tandem's tools; absent when its comment's id is not known.
        requests?: { headSha: string; at: number; read: boolean; line?: string }[]
      }
    }
    'pr.file': {
      input: { ref: PullRequestRef; path: string; head?: string } // head: the one on screen; the list pr.get read for it is reused
      output: { rows: { kind: '+' | '-' | ' '; oldLine?: number; newLine?: number; text: string }[]; notShown?: string }
    }
  }
  interface PluginPanelEvents {
    'prs.changed': null
    'pr.changed': { ref: PullRequestRef }
  }
}

const KINDS: HostKind[] = ['github', 'gitlab', 'bitbucket']

// A ref from a screen, checked before it reaches anything else. The adapter checks the path again.
export function checkRef(input: unknown): PullRequestRef {
  const r = (input as { ref?: unknown } | null)?.ref as Record<string, unknown> | undefined
  if (
    !r || !KINDS.includes(r.kind as HostKind) || typeof r.host !== 'string' || typeof r.path !== 'string' ||
    !/^[\x21-\x7e]{1,255}$/.test(r.host) || !/^[\x21-\x7e]{1,255}$/.test(r.path) || !Number.isSafeInteger(r.number) || (r.number as number) <= 0
  )
    throw new HostError('refused: not a pull request')
  return { kind: r.kind as HostKind, host: r.host, path: r.path, number: r.number as number }
}

const hostRepo = (repo: Repo) => `${repo.kind}:${repoKey(repo)}`
const sameRepo = (a: Repo, b: Repo) => a.kind === b.kind && repoKey(a) === repoKey(b)

// The pointer file's name: host, repository and number, with every character outside [a-z0-9.-]
// written as _<hex>_, so no name can hold a separator and no two pull requests share a file.
export function pointerName(ref: PullRequestRef): string {
  const safe = (s: string) => s.toLowerCase().replace(/[^a-z0-9.-]/g, (c) => `_${c.codePointAt(0)!.toString(16)}_`)
  const name = `${safe(ref.host)}-${safe(ref.path)}-${ref.number}.tandem-review`
  if (name.length > 200) throw new HostError('refused: that pull request name is too long for a file')
  return name
}

// prs.list knows the user's own pull requests within ALL_MS (Orca gives a panel request 30 s): git says each workspace's
// repository, for at most half of it, then each repository is asked about up to 50 branches at once (BRANCHES). At most
// LOOKUPS git reads at a time, each given GIT_MS, and LOOKUPS of these questions to one host, each given EACH_MS; the
// focused workspace first.
// The waiting list is asked for at the same time: each host has EACH_MS for its list. Then the rows' reviews, ALL_MS.
// SOON_MS is what review.open gives a step that only makes it nicer: which workspace fits best, and showing it.
// LISTS and LIST_BYTES bound the file lists kept for pr.file: pull requests, and the size of their patches.
// The longest pr.get waits for a host that limits requests before it reads once more: inside Orca's 30 s with room for the
// two reads (which took up to 8 s live). A longer wait is not waited: the tab says when to try again.
export const LIMITED_WAIT_MS = 10_000
const limitedFor = (e: unknown) => (e instanceof HostError && e.retryAfter !== undefined ? e.retryAfter : undefined) // seconds
export const LIST_LIMITS = { LIMITED_MS: LIMITED_WAIT_MS, LOOKUPS: 8, GIT_MS: 2_000, SOON_MS: 3_000, EACH_MS: 6_000, ALL_MS: 10_000, LISTS: 20, LIST_BYTES: 32 * 1024 * 1024 }
// Orca takes a request's answer of at most 1 MiB of JSON (docs/platform.md). This leaves room for what is not counted.
// pr.get's description and file list have their own share of it, and comments get what is left. No description GitHub
// takes (65,536 characters) reaches BODY_BYTES. One comment has at most COMMENT_BYTES, so that a few long ones cannot push
// the others out. A title, a branch or a login has TEXT_MAX characters, far above what the hosts allow.
export const ANSWER_BYTES = 900 * 1024
const BODY_BYTES = 200 * 1024
const FILES_BYTES = 500 * 1024
const COMMENT_BYTES = 16 * 1024
const TEXT_MAX = 1_000
const REVIEWERS_MAX = 200
const clip = (text: string) => (text?.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX)}… [cut: open it on the host]` : text)
// The start of a long text that fits, with a note that the rest is not shown.
function start(text: string, bytes: number, what: string): string {
  let out = text
  while (out && bytesOf(out) > bytes) out = out.slice(0, out.length >> 1)
  return out === text ? text : `${out}\n\n[The rest of the ${what} is not shown. Open it on the host.]`
}
const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value))

// The question itself was refused, as too long or as something the host cannot read: not a host that fails.
const REFUSED = [400, 413, 414, 422]

// The self-hosted GitLabs the user added.
export async function gitlabHosts(deps: Pick<Deps, 'storage'>): Promise<string[]> {
  const added = await deps.storage.get('hosts')
  return (Array.isArray(added) ? added : []).flatMap((h: any) => (typeof h?.host === 'string' ? [h.host] : []))
}

// Rejects after ms; the work itself is not stopped (a gh call cannot be), its answer is just not waited for.
function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new HostError('timed out')), ms)))
  return Promise.race([work, late]).finally(() => clearTimeout(timer))
}

export function createPulls(
  deps: Deps,
  adapterFor: (repo: Repo) => Promise<HostAdapter>,
  focused: () => Promise<string | undefined> = async () => undefined,
  given: Partial<typeof LIST_LIMITS> = LIST_LIMITS,
  show: (workspaceId: string) => Promise<unknown> = async () => {}
) {
  const limits = { ...LIST_LIMITS, ...given }
  // Local workspaces, `first` in front, with the repository their origin remote points at: null for none on a host Tandem
  // knows, undefined when git did not say in time.
  // Of a project in `hidden` only one workspace is read: its repository is the same in all of them. Those come first and
  // may use all there is: when time runs out, a shown project is "not checked", never a hidden one listed.
  async function localRepos(first?: string, allMs = limits.ALL_MS, hidden = new Set<string>()): Promise<{ ws: Workspace; repo: Repo | null | undefined; hidden: boolean }[]> {
    const added = await gitlabHosts(deps)
    // On this machine: 'local' for a worktree, null for a project-group folder. Not SSH or a remote runtime.
    const isHidden = (ws: Workspace) => !!ws.projectId && hidden.has(ws.projectId)
    const seen = new Set<string>()
    const local = (await deps.workspaces())
      .filter((w) => (w.hostId === null || w.hostId === 'local') && !(isHidden(w) && (seen.has(w.projectId!) || !seen.add(w.projectId!))))
      .sort((x, y) => Number(isHidden(y)) - Number(isHidden(x)) || Number(y.id === first) - Number(x.id === first))
    const msOf = (ws: Workspace) => (ws.id === first || isHidden(ws) ? limits.ALL_MS : Math.min(limits.GIT_MS, limits.EACH_MS)) // the focused workspace may use all there is
    const repos = await each(local, 'a workspace', msOf, async (ws, ms) => {
      const remote = await deps.run('git', ['remote', 'get-url', 'origin'], { cwd: ws.path, timeoutMs: ms })
      if (remote.code === null) throw new HostError('timed out')
      return remote.code === 0 ? repoFromRemote(remote.stdout.trim(), added) : null
    }, allMs)
    return local.map((ws, i) => ({ ws, repo: repos[i], hidden: isHidden(ws) }))
  }

  // What the lists are made from: the workspaces of projects shown in Orca, and the repositories that are only in hidden
  // ones. away: the repository of each hidden project, as read. unknown: who did not say what is hidden.
  type Shown = { local: { ws: Workspace; repo: Repo | null | undefined }[]; away: (Repo | null | undefined)[]; hidden: Set<string>; unknown?: 'orca' | 'git' }
  async function shownRepos(first?: string, allMs?: number): Promise<Shown> {
    const ids = await within(limits.SOON_MS, (async () => (deps.hiddenProjects ? deps.hiddenProjects() : []))()).catch(() => null)
    if (ids === null) deps.log('prs.list: Orca did not say which projects are hidden')
    const all = await localRepos(first, allMs, new Set(ids))
    const local = all.filter((r) => !r.hidden)
    const shown = new Set(local.flatMap(({ repo }) => (repo ? [hostRepo(repo)] : [])))
    const away = all.filter((r) => r.hidden).map((r) => r.repo)
    const unknown = ids === null ? 'orca' : away.includes(undefined) ? 'git' : undefined
    return { local, away, hidden: new Set(away.flatMap((repo) => (repo && !shown.has(hostRepo(repo)) ? [hostRepo(repo)] : []))), ...(unknown ? { unknown } : {}) }
  }

  async function filesOf(ref: PullRequestRef) {
    return (await adapterFor(ref)).files(ref)
  }
  // The file list pr.get read, per pull request and for its head only: pr.file reuses it for that head, so a screen
  // costs one list read and not one per file. pr.get (a first load or a Refresh) always reads it again; a failed
  // read leaves nothing to reuse. At most limits.LISTS pull requests and limits.LIST_BYTES of patches are kept, the
  // oldest dropped first.
  const lists = new Map<string, { head: string; files: ChangedFile[]; bytes: number }>()
  const keep = (key: string, head: string, files: ChangedFile[]) => {
    const bytes = files.reduce((n, f) => n + (f.patch?.length ?? 0) * 2, 0) // UTF-16: two bytes a unit
    if (bytes > limits.LIST_BYTES || limits.LISTS < 1) return
    lists.set(key, { head, files, bytes })
    let total = [...lists.values()].reduce((n, l) => n + l.bytes, 0)
    for (const [k, l] of lists) {
      if (lists.size <= limits.LISTS && total <= limits.LIST_BYTES) break
      lists.delete(k)
      total -= l.bytes
    }
  }
  const listKey = (ref: PullRequestRef) => `${ref.kind}:${ref.host}/${ref.path}#${ref.number}`.toLowerCase()

  // At most LOOKUPS at once, each within its own limit. Each item ends in exactly one state: an answer, or undefined: a
  // timeout, an error, or still running at allMs. Nothing arriving later changes the answer.
  async function each<T, R>(items: T[], what: string, msOf: (item: T) => number, work: (item: T, ms: number) => Promise<R>, allMs = limits.ALL_MS): Promise<(R | undefined)[]> {
    const found: (R | undefined)[] = items.map(() => undefined)
    let next = 0
    let due = false
    const worker = async () => {
      while (!due && next < items.length) {
        const i = next++
        const ms = msOf(items[i]!)
        await within(ms, work(items[i]!, ms)).then(
          (answer) => void (due || (found[i] = answer)),
          () => deps.log(`prs.list: ${what} was not checked within ${ms} ms`)
        )
      }
    }
    await within(allMs, Promise.all(Array.from({ length: Math.min(limits.LOOKUPS, items.length) }, worker))).catch(() => {})
    due = true
    return found
  }

  // The pull requests waiting for the user's review, on every host that is signed in and supported. Each host has its own
  // EACH_MS, its sign-in check included, so a slow one costs the others nothing. A project hidden in Orca is left out here
  // too, also for the hourly check: `hidden` says how many rows that was.
  async function awaiting(reading: Promise<Shown> = shownRepos()): Promise<{ rows: Row[]; complete: boolean; hidden: number }> {
    const hosts: Repo[] = [
      { kind: 'github', host: 'github.com', path: '' },
      { kind: 'gitlab', host: 'gitlab.com', path: '' },
      { kind: 'bitbucket', host: 'bitbucket.org', path: '' },
      ...(await gitlabHosts(deps)).map((host): Repo => ({ kind: 'gitlab', host, path: '' }))
    ]
    async function ask(host: Repo, repos: Repo[], whole: boolean): Promise<{ rows: Row[]; complete: boolean }> {
      const adapter = await adapterFor(host).catch((error) => {
        if (error instanceof HostError) return null // not signed in: the panel's host list says so
        throw error
      })
      if (!adapter) return { rows: [], complete: true }
      const { rows, complete } = await adapter.awaitingMyReview(repos.filter((r, i) => repos.findIndex((x) => sameRepo(x, r)) === i))
      return { rows, complete: complete && whole }
    }
    const lists = await Promise.all(
      hosts.map(async (host) => {
        // Bitbucket alone has no list across repositories: it gets those open in Orca. The others get the host that is asked.
        // A workspace whose git did not answer may be one of them. The hidden ones are asked about too: only so can the panel
        // say how many it left out.
        const { local, away } = await (host.kind === 'bitbucket' ? reading : { local: [], away: [] })
        const read = host.kind === 'bitbucket' ? [...local.map(({ repo }) => repo), ...away] : [host]
        return within(limits.EACH_MS, ask(host, read.flatMap((repo) => (repo?.kind === host.kind ? [repo] : [])), !read.includes(undefined))).catch((error) => {
          deps.log(`waiting list: ${host.host} not read: ${error instanceof HostError ? error.message : 'error'}`)
          return { rows: [], complete: false }
        })
      })
    )
    const { hidden } = await reading
    const all = lists.flatMap((l) => l.rows)
    const rows = all.filter(({ ref }) => !hidden.has(hostRepo(ref)))
    return { rows, complete: lists.every((l) => l.complete), hidden: all.length - rows.length }
  }

  // The rows with the state of each review. The pull request is read only when a finished review has to be matched with a
  // head that is not known in full; a row whose state cannot be read is listed without one.
  async function withReviews(rows: (Row & { headSha?: string })[]): Promise<Row[]> {
    const reviews = reviewsOf(deps, adapterFor)
    const read = await each(rows, 'a pull request\'s review', () => limits.EACH_MS, async ({ headSha = '', ...row }): Promise<Row> => {
      let review = await reviews.state(row.ref, headSha) // queued or running, whatever the head
      if (!review && headSha.length < 40 && (await deps.storage.get(runKey(row.ref))) !== null) review = await reviews.state(row.ref, (await (await adapterFor(row.ref)).pullRequest(row.ref)).head.sha)
      return review ? { ...row, review } : row
    })
    return rows.map(({ headSha: _, ...row }, i) => read[i] ?? row)
  }

  // The open pull request of each workspace's branch: undefined when that could not be found out, null for none.
  async function ownPulls(local: { ws: Workspace; repo: Repo | null | undefined }[], first: string | undefined, left: () => number): Promise<(OpenPull | null | undefined)[]> {
    const found = local.map(({ repo }): OpenPull | null | undefined => (repo === null ? null : undefined))
    const repos = new Map<string, { repo: Repo; at: number[] }>() // `at`: its workspaces
    local.forEach(({ repo }, i) => {
      if (!repo) return
      const key = `${repo.kind}:${repoKey(repo)}`
      if (!repos.has(key)) repos.set(key, { repo, at: [] })
      repos.get(key)!.at.push(i)
    })
    // A HostError names the call and status only; anything else is not repeated. Counted as not checked.
    const failed = (repo: Repo) => (error: unknown) => {
      deps.log(`prs.list: ${repo.host}/${repo.path} not checked: ${error instanceof HostError ? error.message : 'error'}`)
      throw error
    }
    const msOf = (focus: boolean) => (focus ? limits.ALL_MS : limits.EACH_MS)
    const askHost = async (mine: { repo: Repo; at: number[] }[]) => {
      const alone: number[] = []
      // One question per repository and group of its branches, each branch with the workspaces on it.
      type Question = { repo: Repo; branches: [string, number[]][] }
      let questions = mine.flatMap(({ repo, at }): Question[] => {
        const on = new Map<string, number[]>()
        for (const i of at) on.set(local[i]!.ws.branch!, [...(on.get(local[i]!.ws.branch!) ?? []), i])
        const groups: Question[] = []
        let chars = Infinity
        for (const entry of on) {
          chars += encodeURIComponent(`"${entry[0]}",`).length
          if (chars > BRANCHES.CHARS || groups.at(-1)!.branches.length >= BRANCHES.COUNT) {
            groups.push({ repo, branches: [] })
            chars = encodeURIComponent(`"${entry[0]}",`).length
          }
          groups.at(-1)!.branches.push(entry)
        }
        return groups
      })
      while (questions.length > 0) {
        const answers = await each(questions, 'a repository', ({ branches }) => msOf(local[branches[0]![1][0]!]!.ws.id === first), async ({ repo, branches }): Promise<Map<string, OpenPull[]> | 'refused'> => {
          const ask = async (): Promise<Map<string, OpenPull[]> | 'refused'> => (await (await adapterFor(repo)).pullRequestsForBranches?.(repo, branches.map(([branch]) => branch))) ?? new Map<string, OpenPull[]>()
          return ask().catch((error) => (error instanceof HostError && REFUSED.includes(error.status) ? 'refused' : failed(repo)(error)))
        }, left())
        const again: Question[] = []
        questions.forEach(({ repo, branches }, k) => {
          const answer = answers[k]
          if (answer === undefined) return
          if (answer === 'refused' && branches.length > 1) {
            // One name the host does not take must not cost the others their answer: asked again in halves.
            const half = branches.length >> 1
            again.push({ repo, branches: branches.slice(0, half) }, { repo, branches: branches.slice(half) })
            return
          }
          for (const [branch, at] of branches) {
            const open = answer === 'refused' ? undefined : answer.get(branch)
            if (open && open.length < 2) for (const i of at) found[i] = open[0] ?? null
            else alone.push(...at) // not answered, or two for one branch: the workspace's head says which
          }
        })
        questions = again
      }
      const asked = await each(alone, 'a workspace', (i) => msOf(local[i]!.ws.id === first), async (i, ms): Promise<OpenPull | null> => {
        const { ws } = local[i]!
        const repo = local[i]!.repo!
        const ask = async () => {
          const head = await deps.run('git', ['rev-parse', 'HEAD'], { cwd: ws.path, timeoutMs: ms })
          const adapter = await adapterFor(repo)
          const ref = await adapter.pullRequestForBranch(repo, ws.branch!, head.code === 0 ? head.stdout.trim() : '')
          if (!ref) return null
          const pr = await adapter.pullRequest(ref)
          // shortcut: the model carries no updated time, so such a row shows when it was listed.
          return { ref: pr.ref, title: pr.title, updatedAt: deps.now(), headSha: pr.head.sha }
        }
        return ask().catch(failed(repo))
      }, left())
      alone.forEach((i, k) => (found[i] = asked[k]))
    }
    // Each host has its own places, so a dead one costs the others nothing.
    const all = [...repos.values()]
    await Promise.all([...new Set(all.map(({ repo }) => repo.host))].map((host) => askHost(all.filter(({ repo }) => repo.host === host))))
    return found
  }

  const api = {
    awaiting,

    // The open pull request of each local workspace's branch, and the ones waiting for the user's review.
    async list(): Promise<{ mine: Row[]; waiting: Row[]; nextCheckAt: number; unchecked?: number; waitingIncomplete?: true; hiddenWaiting?: number; hiddenUnknown?: 'orca' | 'git'; repos: { repo: Repo; agentsMayApprove: boolean }[] }> {
      const started = Date.now()
      const first = await focused().catch(() => undefined)
      const reading = shownRepos(first, limits.ALL_MS / 2)
      const own = async () => {
        const local = (await reading).local.filter(({ ws }) => ws.branch)
        return ownPulls(local, first, () => Math.max(0, limits.ALL_MS - (Date.now() - started)))
      }
      const [found, waiting] = await Promise.all([own(), awaiting(reading).then(async ({ rows, ...rest }) => ({ rows: await withReviews(rows), ...rest }))])

      const listed = new Map<string, OpenPull>()
      for (const row of found) {
        const key = row && `${row.ref.host}/${row.ref.path}#${row.ref.number}`
        if (row && key && !listed.has(key)) listed.set(key, row)
      }
      const mine = await withReviews([...listed.values()])
      const { unknown } = await reading
      const unchecked = found.filter((row) => row === undefined).length
      // A switch that is on is always listed, so it can always be seen and turned off.
      const repos = new Map<string, Repo>()
      for (const repo of await switchesOn(deps)) repos.set(repoKey(repo), repo)
      for (const { ref: { kind, host, path } } of mine) if (!repos.has(repoKey({ kind, host, path }))) repos.set(repoKey({ kind, host, path }), { kind, host, path })
      const switches = await Promise.all([...repos.values()].map(async (repo) => ({ repo, agentsMayApprove: await switchOn(deps, repo) })))
      return { mine, waiting: waiting.rows, nextCheckAt: await nextCheckAt(deps), ...(unchecked > 0 ? { unchecked } : {}), ...(waiting.complete ? {} : { waitingIncomplete: true as const }), ...(waiting.hidden > 0 ? { hiddenWaiting: waiting.hidden } : {}), ...(unknown ? { hiddenUnknown: unknown } : {}), repos: switches }
    },

    // A host that limits requests is waited for as it says, once, then read again; still limited, the tab is told when.
    async get(input: unknown) {
      const ref = checkRef(input)
      const said = (seconds: number) => {
        const n = Math.max(1, Math.ceil(seconds))
        return Object.assign(new HostError(`${ref.host} is limiting requests. Try again in ${n} ${n === 1 ? 'second' : 'seconds'}.`, 429, seconds), { code: 'rate_limited' as const })
      }
      try {
        return await api.getOnce(ref)
      } catch (e) {
        const seconds = limitedFor(e)
        if (seconds === undefined) throw e
        if (seconds * 1000 > limits.LIMITED_MS) throw said(seconds)
        await new Promise((r) => setTimeout(r, seconds * 1000))
        try {
          return await api.getOnce(ref)
        } catch (again) {
          const more = limitedFor(again)
          throw more === undefined ? again : said(more)
        }
      }
    },

    async getOnce(ref: PullRequestRef) {
      const adapter = await adapterFor(ref)
      lists.delete(listKey(ref))
      const [pr, { threads, more }, me, agentsMayApprove] = await Promise.all([adapter.pullRequest(ref), adapter.threads(ref), adapter.me(), switchOn(deps, ref)])
      // The list is that head's only: read after the head, then the head again. A list the host cannot give (too large,
      // a deleted fork), or one read while the head moved, is said, not taken as "no files"; the rest is still shown.
      const unreadable = (problem: string) => ({ files: [] as ChangedFile[], complete: false, problem })
      let { files, complete, problem }: { files: ChangedFile[]; complete: boolean; problem?: string } = await adapter.files(ref).then(
        (l) => l,
        (e) => {
          if (limitedFor(e) !== undefined) throw e // limited is not "cannot be listed": the whole read waits and tries again
          return unreadable(e instanceof HostError ? e.message : 'The host gave no reason.')
        }
      )
      if (problem === undefined) {
        const now = await adapter.pullRequest(ref).then((p) => p.head.sha, () => null)
        if (now === null) ({ files, complete, problem } = unreadable('The head could not be checked again after its files were read, so they are not shown. Try again.'))
        else if (now !== pr.head.sha) ({ files, complete, problem } = unreadable('The pull request changed while its files were read. Try again.'))
      }
      if (problem === undefined) keep(listKey(ref), pr.head.sha, files)
      const until = await allowanceUntil(deps, ref, pr.head.sha)
      const { summary, commentId, review } = await reviewsOf(deps, adapterFor).view(ref, pr.head.sha, threads, more, me)
      for (const thread of threads) {
        // The trusted summary is given as `summary`, never again as a comment. Another comment with a summary marker stays,
        // as an agent's: nothing vouches for it, and it is not the person's own words either.
        if (!thread.anchor) thread.comments = thread.comments.filter((c) => commentId === undefined || c.id !== commentId)
        thread.comments = thread.comments.map(({ agent: _, ...c }) => {
          const marker = readMarker(c.body) // only Tandem's exact last-line marker; no marker = not known to be an agent
          const agent = marker.agent ?? marker.summary?.agent
          const body = start(c.body, COMMENT_BYTES, 'comment')
          return { ...c, login: clip(c.login), ...(agent ? { agent } : {}), ...(body === c.body ? {} : { body, cut: true as const }) }
        })
      }
      let room = FILES_BYTES
      const listed = files.map(({ patch: _, ...f }) => f).filter((f) => (room -= bytesOf(f) + 1) >= 0) // diffs come one file at a time (pr.file)
      const reviewers = (pr.reviewers ?? []).slice(0, REVIEWERS_MAX).map((r) => ({ ...r, login: clip(r.login) }))
      const unnamed = (pr.reviewers?.length ?? 0) - reviewers.length
      const answer = {
        pr: {
          ...pr,
          url: pr.url?.length > TEXT_MAX * 2 ? '' : pr.url, // half an address leads somewhere else
          title: clip(pr.title),
          body: start(pr.body, BODY_BYTES, 'description'),
          author: clip(pr.author),
          head: { ...pr.head, branch: clip(pr.head.branch) },
          base: { ...pr.base, branch: clip(pr.base?.branch) },
          reviewers: unnamed > 0 ? [...reviewers, { login: `[${unnamed} more not shown]`, verdict: 'none' as const }] : reviewers
        },
        files: listed,
        complete: complete && listed.length === files.length,
        ...(problem === undefined ? {} : { filesProblem: problem }),
        threads: [] as Thread[],
        moreComments: more,
        me: clip(me),
        ...(summary === undefined ? {} : { summary }),
        ...(review ? { review } : {}),
        agentsMayApprove,
        ...(until === undefined ? {} : { allowanceUntil: until })
      }
      // Comments are added while there is room; one that does not fit is counted as not shown, and the next is tried.
      room = ANSWER_BYTES - bytesOf(answer)
      let cut = 0
      for (const thread of threads) {
        let own = bytesOf({ ...thread, comments: [] }) + 1 // the thread itself, with its first comment
        thread.comments = thread.comments.filter((c) => {
          const bytes = bytesOf(c) + 1 + own
          if (bytes > room) return (cut++, false)
          room -= bytes
          own = 0
          return true
        })
      }
      answer.threads = threads.filter((t) => t.comments.length > 0)
      if (more !== null) answer.moreComments = more + cut
      return answer
    },

    async file(input: unknown) {
      const ref = checkRef(input)
      const path = (input as { path?: unknown }).path
      if (typeof path !== 'string' || path === '') throw new HostError('refused: not a file path')
      const head = (input as { head?: unknown }).head
      const kept = lists.get(listKey(ref))
      let files: ChangedFile[]
      if (typeof head !== 'string') files = (await filesOf(ref)).files // the agent tools name no head: the list as it is now
      else if (kept?.head === head) files = kept.files
      else {
        // A head with no list kept for it: read the head, the list, the head again, and serve only that head's list.
        // Another head's code is never shown under this one: the screen is told to refresh instead.
        const adapter = await adapterFor(ref)
        const before = (await adapter.pullRequest(ref)).head.sha
        const list = await adapter.files(ref)
        const after = (await adapter.pullRequest(ref)).head.sha
        if (before !== head || after !== head) throw new HostError('refused: the pull request moved since this screen was read. Refresh to see it.')
        keep(listKey(ref), head, list.files)
        files = list.files
      }
      const file = files.find((f) => f.path === path)
      if (!file) throw new HostError('refused: that file is not in this pull request')
      return parsePatch(file)
    },

    // Writes the pointer file in the repository's own workspace and opens the review tab on it.
    async open(input: unknown): Promise<{ opened: true }> {
      const ref = checkRef(input)
      const adapter = await within(limits.EACH_MS, adapterFor(ref)) // a host the user connected, or refused here
      const name = pointerName(ref)
      // Only a workspace of this repository: a file written into some other folder would show in that folder (and its git
      // status, if it has no exclude). The one in focus, else one on the pull request's own branch, else the first.
      const first = await focused().catch(() => undefined)
      const local = await localRepos(first)
      const fitting = local.filter((r) => r.repo && sameRepo(r.repo, ref)).map((r) => r.ws)
      let ws = fitting.find((w) => w.id === first) ?? fitting[0]
      if (ws && ws.id !== first && fitting.length > 1) {
        const pr = await within(limits.SOON_MS, adapter.pullRequest(ref)).catch(() => null) // only to choose better: the tab reads it again
        if (pr && !pr.fromFork) ws = fitting.find((w) => w.branch?.replace(/^refs\/heads\//, '') === pr.head.branch) ?? ws
      }
      if (!ws && local.some((r) => r.repo === undefined)) throw new HostError("Not every workspace in Orca could be read in time. Try again.")
      if (!ws) throw new HostError(`Add ${ref.path} to Orca as a local project first: the review tab opens inside it.`)
      // info/exclude hides only untracked files: a file the repository tracks there would be changed and committed.
      const tracked = await deps.run('git', ['ls-files', '-z', '--', '.tandem'], { cwd: ws.path, timeoutMs: 10_000 })
      if (tracked.code === 0 && tracked.stdout !== '') throw new HostError('refused: this repository tracks files under .tandem, so Tandem will not write there')
      await hideFromGit(deps, ws.path)
      const dir = join(ws.path, '.tandem')
      await mkdir(dir).catch((error) => {
        if (error?.code !== 'EEXIST') throw error
      })
      // A repository could ship .tandem, or the file, as a link to somewhere else: write only into a real folder and a real file.
      if (!(await lstat(dir)).isDirectory()) throw new HostError('refused: .tandem in this workspace is not a plain folder')
      const file = join(dir, name)
      const existing = await lstat(file).catch(() => null)
      if (existing && !existing.isFile()) throw new HostError('refused: the review file in .tandem is not a plain file')
      await writeFile(file, JSON.stringify({ v: 1, host: ref.host, repo: ref.path, number: ref.number }))
      await deps.openEditor({ workspaceId: ws.id, path: `.tandem/${name}` })
      // The tab is open, in a workspace the person is not looking at. Showing that workspace is a courtesy: its failure is no error.
      const other = ws.id
      if (other !== first) await within(limits.SOON_MS, (async () => show(other))()).catch((error) => deps.log(`review.open: the workspace was not shown: ${String(error)}`))
      return { opened: true }
    }
  }
  return api
}

// /.tandem/ once in info/exclude of the repository's common git folder, so it never shows in git status
// or an agent's `git add -A`. For a linked worktree (how Orca makes workspaces) that is the main
// repository's .git/info/exclude: the only exclude git reads for it, and the way to hide the file without
// touching a tracked one. Appended as bytes, so an exclude in another encoding keeps what it has; a
// linked exclude is refused rather than followed. Not a git repository: nothing to hide from.
async function hideFromGit(deps: Deps, cwd: string): Promise<void> {
  const out = await deps.run('git', ['rev-parse', '--git-common-dir'], { cwd, timeoutMs: 10_000 })
  if (out.code !== 0) return
  const gitDir = out.stdout.trim()
  const info = join(isAbsolute(gitDir) ? gitDir : resolve(cwd, gitDir), 'info')
  const exclude = join(info, 'exclude')
  const stat = await lstat(exclude).catch(() => null)
  if (stat && !stat.isFile()) throw new HostError('refused: info/exclude in this repository is not a plain file')
  const bytes = stat ? await readFile(exclude) : Buffer.alloc(0)
  if (bytes.toString('latin1').split(/\r?\n/).some((line) => line.trim() === '/.tandem/')) return
  await mkdir(info, { recursive: true })
  await appendFile(exclude, `${bytes.length === 0 || bytes.at(-1) === 0x0a ? '' : '\n'}/.tandem/\n`)
}

// Heads whose complete file list was served to the person's tab, in memory: Merge needs one (task 15). Written only by
// the tab's pr.get below, never by pulls.get, which an agent's tandem_get_pull_request also calls. Empty after a restart.
const shown = new Set<string>()
const shownKey = (ref: PullRequestRef, head: string) => `${repoKey(ref)}#${ref.number}@${head}`
export const wasShown = (ref: PullRequestRef, head: string): boolean => shown.has(shownKey(ref, head))
export const forgetShown = (ref: PullRequestRef, head: string): void => void shown.delete(shownKey(ref, head))
export const wayKey = (repo: Repo) => `mergeWay:${repoKey(repo)}`
const HOST_NAMES: Record<HostKind, string> = { github: 'GitHub', gitlab: 'GitLab', bitbucket: 'Bitbucket' }

// pr.get as the person's tab asks it: notes what it was served, and on your own open pull request adds how it may be
// merged and the open send-backs.
export function forTab(deps: Deps, pulls: Pick<ReturnType<typeof createPulls>, 'get'>, adapterFor: (repo: Repo) => Promise<HostAdapter>, ms = LIST_LIMITS.EACH_MS) {
  return async (input: unknown) => {
    const answer = await pulls.get(input)
    const { pr } = answer
    const ref = checkRef(input)
    const looking = (input as { look?: unknown }).look === true
    const whole = answer.complete && answer.filesProblem === undefined
    if (whole) shown.add(shownKey(ref, pr.head.sha))
    if (pr.state !== 'open' || pr.author === '' || pr.author !== answer.me) {
      await openRequests(deps, ref, pr, false) // every read ends what has ended, here a closed pull request's requests
      if (pr.state !== 'open' || looking) return answer
      // Known, or known to be unknown, before the tab can draw Approve. Only information: no verdict is refused for it.
      const mayWrite = await within(ms, adapterFor(ref).then((adapter) => adapter.mayWrite({ kind: ref.kind, host: ref.host, path: ref.path }))).catch((error) => ({
        problem: error instanceof HostError ? error.message : `${HOST_NAMES[ref.kind]} gave no reason`
      }))
      return { ...answer, mayWrite }
    }
    if (looking) return (await openRequests(deps, ref, pr, false), answer)
    const host = HOST_NAMES[ref.kind]
    const merging: Merging & { chosen?: string } = await (await adapterFor(ref)).merging(ref, pr).catch((error) => {
      const why = error instanceof HostError ? error.message : `${host} gave no reason.`
      return { ways: [], checks: { problem: why }, conflicts: { problem: why }, off: `Tandem could not read how this pull request may be merged: ${why}` }
    })
    if (!whole && !merging.off)
      merging.off = answer.filesProblem === undefined
        ? `Too many files to show here, so Tandem does not merge this one. Merge on ${host}.`
        : 'The changed files of this commit were not all read, so there is nothing to merge yet. Refresh.'
    const last = await deps.storage.get(wayKey(ref)).catch(() => null)
    const chosen = [last, merging.suggested].find((way) => typeof way === 'string' && merging.ways.some((w) => w.id === way))
    if (typeof chosen === 'string') merging.chosen = chosen
    const requests = (await openRequests(deps, ref, pr, false)).map((r) => {
      const read = r.readAtHead !== undefined
      const line = read || typeof r.commentId !== 'string' ? null : pasteLine(ref, r.commentId)
      return { headSha: r.headSha, at: r.at, read, ...(line === null ? {} : { line }) }
    })
    return { ...answer, merging, requests }
  }
}

export function register(orca: OrcaWorkerApi, deps: Deps): void {
  const focused = async () => (await orca.host.call('workspace.readContext', {}))?.workspaceId
  const pulls = createPulls(deps, (repo) => authFor(deps).adapter(repo), focused, undefined, (workspaceId) => orca.host.call('workspace.open', { workspaceId }))
  orca.panels.handle('prs.list', async () => ({ ...(await pulls.list()), ...toolsState() }))
  orca.panels.handle('review.open', (input) => pulls.open(input))
  orca.panels.handle('pr.get', forTab(deps, pulls, (repo) => authFor(deps).adapter(repo)))
  orca.panels.handle('pr.file', async (input) => {
    const answer = await pulls.file(input)
    return bytesOf(answer) <= ANSWER_BYTES ? answer : { rows: [], notShown: "Not shown: this file's diff is too long for Orca to pass on. Open it on the host." }
  })
}
