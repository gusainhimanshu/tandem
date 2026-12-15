// Task 3: the pull request list, one pull request, one file's diff rows, and opening the review tab.
import { appendFile, lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { Deps, Workspace } from '../core/deps.ts'
import { parsePatch } from '../core/diff.ts'
import { allowanceUntil, repoKey, switchesOn, switchOn } from '../core/policy.ts'
import { readMarker } from '../core/marker.ts'
import type { ChangedFile, HostKind, PullRequest, PullRequestRef, Repo, ReviewState, Row, Summary, Thread } from '../core/model.ts'
import { repoFromRemote } from '../core/repos.ts'
import type { HostAdapter } from '../hosts/adapter.ts'
import { authFor } from '../hosts/auth.ts'
import { HostError } from '../hosts/transport.ts'
import { reviewsOf } from './review.ts'
import { toolsOff } from './tools.ts'

declare module 'orca' {
  interface PluginRequests {
    // unchecked: workspaces not looked at before the answer was due; the panel can say the list may be incomplete.
    // repos: one per distinct repository among the rows, and every repository whose switch is on (filled by task 7); absent = no switch shown.
    'prs.list': { output: { mine: Row[]; waiting: Row[]; nextCheckAt: number; toolsOff?: 'port' | 'tripwire'; unchecked?: number; repos?: { repo: Repo; agentsMayApprove: boolean }[] } }
    'review.open': { input: { ref: PullRequestRef }; output: { opened: true } }
    'pr.get': {
      input: { ref: PullRequestRef }
      output: {
        pr: PullRequest
        files: ChangedFile[]
        complete: boolean
        threads: Thread[]
        moreComments: number | null // comments not read: 0 none; n exactly n; null some, count unknown. The tab links to pr.url
        me: string
        summary?: Summary
        review?: ReviewState
        agentsMayApprove: boolean
        allowanceUntil?: number
      }
    }
    'pr.file': {
      input: { ref: PullRequestRef; path: string }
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

const sameRepo = (a: Repo, b: Repo) => a.kind === b.kind && a.host === b.host && a.path.toLowerCase() === b.path.toLowerCase()

// The pointer file's name: host, repository and number, with every character outside [a-z0-9.-]
// written as _<hex>_, so no name can hold a separator and no two pull requests share a file.
export function pointerName(ref: PullRequestRef): string {
  const safe = (s: string) => s.toLowerCase().replace(/[^a-z0-9.-]/g, (c) => `_${c.codePointAt(0)!.toString(16)}_`)
  const name = `${safe(ref.host)}-${safe(ref.path)}-${ref.number}.tandem-review`
  if (name.length > 200) throw new HostError('refused: that pull request name is too long for a file')
  return name
}

// prs.list answers within ALL_MS (Orca gives a panel request 30 s): at most LOOKUPS workspaces at once, each
// given EACH_MS, the focused workspace first.
export const LIST_LIMITS = { LOOKUPS: 8, EACH_MS: 6_000, ALL_MS: 10_000 }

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
  limits = LIST_LIMITS
) {
  // Local workspaces with the repository their origin remote points at.
  async function localRepos(): Promise<{ ws: Workspace; repo: Repo | null }[]> {
    const added = await deps.storage.get('hosts')
    const gitlabHosts = (Array.isArray(added) ? added : []).flatMap((h: any) => (typeof h?.host === 'string' ? [h.host] : []))
    // On this machine: 'local' for a worktree, null for a project-group folder. Not SSH or a remote runtime.
    const local = (await deps.workspaces()).filter((w) => w.hostId === null || w.hostId === 'local')
    return Promise.all(
      local.map(async (ws) => {
        const remote = await deps.run('git', ['remote', 'get-url', 'origin'], { cwd: ws.path, timeoutMs: 10_000 })
        return { ws, repo: remote.code === 0 ? repoFromRemote(remote.stdout.trim(), gitlabHosts) : null }
      })
    )
  }

  async function filesOf(ref: PullRequestRef) {
    return (await adapterFor(ref)).files(ref)
  }

  return {
    // The open pull request of each local workspace's branch. The waiting list is task 10's.
    async list(): Promise<{ mine: Row[]; waiting: Row[]; nextCheckAt: number; unchecked?: number; repos: { repo: Repo; agentsMayApprove: boolean }[] }> {
      const added = await deps.storage.get('hosts')
      const gitlabHosts = (Array.isArray(added) ? added : []).flatMap((h: any) => (typeof h?.host === 'string' ? [h.host] : []))
      const first = await focused().catch(() => undefined)
      // On this machine only ('local' worktrees, null for a project-group folder), with a branch; the focused one first.
      const all = (await deps.workspaces())
        .filter((w) => (w.hostId === null || w.hostId === 'local') && w.branch)
        .sort((x, y) => Number(y.id === first) - Number(x.id === first))
      // Each workspace ends in exactly one state: a row, no pull request, or (left undefined) not checked:
      // a timeout, a host error, or still running at the deadline. Nothing arriving later changes the answer.
      const found: (Row | null | undefined)[] = all.map(() => undefined)

      // One workspace: two local git calls; a host call only when its remote is on a host Tandem knows.
      async function lookup(ws: Workspace, ms: number): Promise<Row | null> {
        const remote = await deps.run('git', ['remote', 'get-url', 'origin'], { cwd: ws.path, timeoutMs: ms })
        const repo = remote.code === 0 ? repoFromRemote(remote.stdout.trim(), gitlabHosts) : null
        if (!repo) return null
        try {
          const head = await deps.run('git', ['rev-parse', 'HEAD'], { cwd: ws.path, timeoutMs: ms })
          const adapter = await adapterFor(repo)
          const ref = await adapter.pullRequestForBranch(repo, ws.branch!, head.code === 0 ? head.stdout.trim() : '')
          if (!ref) return null
          const pr = await adapter.pullRequest(ref)
          // shortcut: the model carries no updated time, so a row shows when it was listed; upgrade if the panel sorts by it.
          const review = await reviewsOf(deps, adapterFor).state(pr.ref, pr.head.sha)
          return { ref: pr.ref, title: pr.title, updatedAt: deps.now(), ...(review ? { review } : {}) }
        } catch (error) {
          // A HostError names the call and status only; anything else is not repeated. Counted as not checked.
          deps.log(`prs.list: ${repo.host}/${repo.path} not checked: ${error instanceof HostError ? error.message : 'error'}`)
          throw error
        }
      }

      let next = 0
      let due = false
      const worker = async () => {
        while (!due && next < all.length) {
          const i = next++
          const ms = all[i]!.id === first ? limits.ALL_MS : limits.EACH_MS // the focused workspace may use the whole deadline
          await within(ms, lookup(all[i]!, ms)).then(
            (row) => void (due || (found[i] = row)),
            () => deps.log(`prs.list: a workspace was not checked within ${ms} ms`)
          )
        }
      }
      await within(limits.ALL_MS, Promise.all(Array.from({ length: Math.min(limits.LOOKUPS, all.length) }, worker))).catch(() => {})
      due = true

      const mine = new Map<string, Row>()
      for (const row of found) {
        const key = row && `${row.ref.host}/${row.ref.path}#${row.ref.number}`
        if (row && key && !mine.has(key)) mine.set(key, row)
      }
      const unchecked = found.filter((row) => row === undefined).length
      // A switch that is on is always listed, so it can always be seen and turned off.
      const repos = new Map<string, Repo>()
      for (const repo of await switchesOn(deps)) repos.set(repoKey(repo), repo)
      for (const { ref: { kind, host, path } } of mine.values()) if (!repos.has(repoKey({ kind, host, path }))) repos.set(repoKey({ kind, host, path }), { kind, host, path })
      const switches = await Promise.all([...repos.values()].map(async (repo) => ({ repo, agentsMayApprove: await switchOn(deps, repo) })))
      return { mine: [...mine.values()], waiting: [], nextCheckAt: 0, ...(unchecked > 0 ? { unchecked } : {}), repos: switches }
    },

    async get(input: unknown) {
      const ref = checkRef(input)
      const adapter = await adapterFor(ref)
      const [pr, { files, complete }, { threads, more }, me, agentsMayApprove] = await Promise.all([
        adapter.pullRequest(ref),
        adapter.files(ref),
        adapter.threads(ref),
        adapter.me(),
        switchOn(deps, ref)
      ])
      const until = await allowanceUntil(deps, ref, pr.head.sha)
      const { summary, commentId, review } = await reviewsOf(deps, adapterFor).view(ref, pr.head.sha, threads, more, me)
      for (const thread of threads) {
        // The trusted summary is given as `summary`, never again as a comment. Another comment with a summary marker stays,
        // as an agent's: nothing vouches for it, and it is not the person's own words either.
        if (!thread.anchor) thread.comments = thread.comments.filter((c) => commentId === undefined || c.id !== commentId)
        thread.comments = thread.comments.map(({ agent: _, ...c }) => {
          const marker = readMarker(c.body) // only Tandem's exact last-line marker; no marker = not known to be an agent
          const agent = marker.agent ?? marker.summary?.agent
          return agent ? { ...c, agent } : c
        })
      }
      return {
        pr,
        files: files.map(({ patch: _, ...f }) => f), // diffs come one file at a time (pr.file): answers stay under 1 MiB
        complete,
        threads: threads.filter((t) => t.comments.length > 0),
        moreComments: more,
        me,
        ...(summary === undefined ? {} : { summary }),
        ...(review ? { review } : {}),
        agentsMayApprove,
        ...(until === undefined ? {} : { allowanceUntil: until })
      }
    },

    async file(input: unknown) {
      const ref = checkRef(input)
      const path = (input as { path?: unknown }).path
      if (typeof path !== 'string' || path === '') throw new HostError('refused: not a file path')
      // shortcut: the file list is read again for each file; cache it per head if the tab feels slow.
      const file = (await filesOf(ref)).files.find((f) => f.path === path)
      if (!file) throw new HostError('refused: that file is not in this pull request')
      return parsePatch(file)
    },

    // Writes the pointer file in the repository's own workspace and opens the review tab on it.
    async open(input: unknown): Promise<{ opened: true }> {
      const ref = checkRef(input)
      await adapterFor(ref) // a host the user connected, or refused here
      const name = pointerName(ref)
      // Only a workspace of this repository: Orca's API here names no focused workspace, and a file
      // written into some other folder would show in that folder (and its git status, if it has no exclude).
      const ws = (await localRepos()).find((r) => r.repo && sameRepo(r.repo, ref))?.ws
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
      return { opened: true }
    }
  }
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

export function register(orca: OrcaWorkerApi, deps: Deps): void {
  const focused = async () => (await orca.host.call('workspace.readContext', {}))?.workspaceId
  const pulls = createPulls(deps, (repo) => authFor(deps).adapter(repo), focused)
  orca.panels.handle('prs.list', async () => ({ ...(await pulls.list()), ...toolsOff() }))
  orca.panels.handle('review.open', (input) => pulls.open(input))
  orca.panels.handle('pr.get', (input) => pulls.get(input))
  orca.panels.handle('pr.file', (input) => pulls.file(input))
}
