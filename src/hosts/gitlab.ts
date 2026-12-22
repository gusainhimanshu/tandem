// The GitLab adapter (task 11), gitlab.com and self-hosted. Calls are the ones docs/domain.md names.
// A transport's paths start at the API root (<web>/api/v4), so an instance under a path needs nothing special here.
import type { Json } from '../core/deps.ts'
import { parsePatch } from '../core/diff.ts'
import { readMarker } from '../core/marker.ts'
import type { ChangedFile, Checks, Comment, Conflicts, PullRequestRef, Repo, Row, Thread, Verdict } from '../core/model.ts'
import { countChecks, onceMore, ownWords, refusedByHost, type HostAdapter, type MakeAdapter, type OpenPull } from './adapter.ts'
import { CONTEXT, THREAD_PAGES } from './github.ts'
import { HostError, type Request, type Response, type Transport } from './transport.ts'

const MAX_PAGES = 100
const MARKED = 20 // summary comments whose editor is asked for in one GraphQL call (GitLab limits a query's complexity)
// The oldest GitLab Tandem writes to, and the one place that says so: 19.3 knows `reviewer_state`, which asking for changes
// needs. Never below 16.7: up to 16.6 one regex finds quick actions, which knows no fence longer than three backticks, so
// agent code could run /approve as the user.
const OLDEST = '19.3'
const GRAPHQL = '/../graphql' // beside /api/v4. glab sends it as it stands, and gitlab.com resolves it

// Ids from the caller are checked before they become part of a path.
const PROJECT = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

function projectPath(repo: Repo): string {
  if (repo.kind !== 'gitlab' || !PROJECT.test(repo.path) || repo.path.split('/').some((part) => part === '.' || part === '..'))
    throw new HostError('refused: not a GitLab project')
  return `/projects/${encodeURIComponent(repo.path)}`
}

function mrPath(ref: PullRequestRef): string {
  if (!Number.isSafeInteger(ref.number) || ref.number <= 0) throw new HostError('refused: not a merge request number')
  return `${projectPath(ref)}/merge_requests/${ref.number}`
}

const str = (x: unknown): string => (typeof x === 'string' ? x : '')
const num = (x: unknown): number => (typeof x === 'number' && Number.isFinite(x) ? x : 0)
const username = (user: any): string => str(user?.username) || 'ghost'
const cut = (bytes: Buffer, max: number): string => bytes.subarray(0, Math.max(0, max)).toString('utf8').replace(/\uFFFD$/, '') // no half character at the cut

// Text on its way to GitLab (docs/architecture.md, "Text Tandem sends to a host"), and back.
//
// Every body: no line outside a fence Tandem built starts with `/`, or GitLab would run it as a quick action.
// Agent text also: what GitLab reads on top of GFM gets a zero-width space after the character that starts it.
// Read from GitLab's own source (master, December 2026):
//   %name !12 GL-1  milestone, merge request and issue references
//   :// :name:      links of any scheme, custom emoji (an image), and ::include
//   ](              GitLab looks for [text](url) again in the rendered text, where the escapes are gone
//   >>>             a quote that outlives a blank line, so a >>> line in the code could close it, and the fence with it
// and a line that starts with ---, +++ or ;;; gets a backslash, as one with / does: as front matter it would run on into
// Tandem's fence. Every such line, since which one GitLab takes for the opener depends on the lines before it.
//
// fromGitLab undoes exactly this, so a body reads back as Tandem sent it: the summary is trusted only then.
// A zero-width space already there gets a second one, which keeps the two exact opposites.
const Z = '\u200B'
const STARTS = [['%', `[^\\s${Z}]`], ['!', '\\d'], ['[Gg][Ll]-', '\\d'], [':', `(?://|:${Z}*include|[\\w+${Z}-]+:)`], ['\\]', '\\('], ['>', `>${Z}*>`]]
const ADD = new RegExp(STARTS.map(([start, next]) => `${start}(?=${Z}*${next})`).join('|'), 'g')
const REMOVE = new RegExp(STARTS.map(([start, next]) => `(?<=${start})${Z}(?=${Z}*${next})`).join('|'), 'g')
// Anything invisible before the start counts as a space: more than GitLab skips, and never less.
const COMMAND = /^([\p{C}\p{Z}]*)(?=\/)/u
const COMMAND_OR_FRONT = /^([\p{C}\p{Z}]*)(?=\/|---|\+\+\+|;;;)/u
const ESCAPED = /^([\p{C}\p{Z}]*)\\(?=\/|---|\+\+\+|;;;)/u

const isMarked = (body: string): boolean => Object.keys(readMarker(body)).length > 0

// Changes a marked body, but for its marker line and the fences Tandem built. Only a body that ends in the agent marker has
// fences, and every backtick of its text is escaped: a line starting with three is Tandem's opener, and the next line equal
// to that run its closer.
function markedText(body: string, change: (text: string) => string): string {
  const end = body.trimEnd().lastIndexOf('\n') + 1
  const marker = body.slice(end)
  if (readMarker(body).agent === undefined) return change(body.slice(0, end)) + marker
  const lines = body.slice(0, end).split('\n')
  const out: string[] = []
  let from = 0
  for (let i = 0; i < lines.length; i++) {
    const run = /^`{3,}/.exec(lines[i]!)?.[0]
    const close = run ? lines.indexOf(run, i + 1) : -1
    if (close < 0) continue
    if (i > from) out.push(change(lines.slice(from, i).join('\n')))
    out.push(...lines.slice(i, close + 1))
    i = close
    from = close + 1
  }
  if (from < lines.length) out.push(change(lines.slice(from).join('\n')))
  return out.join('\n') + marker
}

const eachLine = (text: string, from: RegExp, to: string): string => text.split('\n').map((line) => line.replace(from, to)).join('\n')

function toGitLab(body: string): string {
  const oneKind = (text: string) => text.replace(/\r\n|[\r\u2028\u2029]/g, '\n')
  if (!isMarked(body)) return eachLine(oneKind(body), COMMAND, '$1\\')
  return markedText(body, (text) => eachLine(oneKind(text).replace(ADD, `$&${Z}`), COMMAND_OR_FRONT, '$1\\'))
}

function fromGitLab(body: string): string {
  if (!isMarked(body)) return body
  return markedText(body, (text) => eachLine(text.replace(REMOVE, ''), ESCAPED, '$1'))
}

// Seconds to wait after a 429 (docs/domain.md, "Rate limits"): retry-after, else the reset, compared with the answer's
// own Date, else 60.
function waitFor({ status, headers }: Response): number | undefined {
  if (status !== 429) return undefined
  const wait = Number(headers['retry-after'] ?? NaN)
  if (Number.isFinite(wait) && wait >= 0) return wait
  const reset = Number(headers['ratelimit-reset'] ?? NaN)
  const now = (Date.parse(headers['date'] ?? '') || Date.now()) / 1000
  return Number.isFinite(reset) ? Math.max(1, Math.ceil(reset - now)) : 60
}

// GitLab's own words for a refusal, so the person sees it as it is: on one line, at most 300 characters.
function refusal({ status, body }: Response): string {
  if (status < 400 || status >= 500) return ''
  let json: any
  try {
    json = JSON.parse(body)
  } catch {
    return ''
  }
  const said = json?.error_description ?? json?.message ?? json?.error
  const words = (typeof said === 'string' ? said : said ? JSON.stringify(said) : '').replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 300)
  return ownWords(status, words) ? `: ${words}` : ''
}

// 19.3 as 19003; NaN when it is not a version.
const asNumber = (version: string): number => {
  const [, major, minor] = /^(\d{1,3})\.(\d{1,3})(?!\d)/.exec(version) ?? []
  return Number(major) * 1000 + Number(minor)
}
// By transport, which auth.ts keeps for as long as a sign-in lasts, while an adapter is made for every call.
const versions = new WeakMap<Transport, Promise<number>>()

// The project's one way to merge (merge_method), in the bar's words.
const METHODS: Record<string, string> = { merge: 'a merge commit', rebase_merge: 'a merge commit, with the branch up to date first', ff: 'a fast-forward' }
// What GitLab's detailed_merge_status means, said after a refusal that came with no text (docs/domain.md).
const WHY_NOT: Record<string, string> = {
  draft_status: 'It is a draft.',
  ci_must_pass: 'Its pipeline must pass first.',
  ci_still_running: 'Its pipeline is still running.',
  not_approved: 'It needs an approval first.',
  requested_changes: 'A reviewer asked for changes.',
  discussions_not_resolved: 'All threads must be resolved first.',
  conflict: 'It has conflicts with the target branch.',
  need_rebase: 'The branch must be rebased first.',
  merge_request_blocked: 'Another merge request blocks it.',
  not_open: 'It is not open.',
  merge_time: 'It may not be merged before a set time.',
  commits_status: 'Its source branch is missing or has no commits.',
  checking: 'GitLab is still working out whether it can merge. Try again shortly.',
  unchecked: 'GitLab is still working out whether it can merge. Try again shortly.',
  preparing: 'GitLab is still working out whether it can merge. Try again shortly.',
  approvals_syncing: 'GitLab is still working out whether it can merge. Try again shortly.',
  mergeable: 'GitLab says it can be merged, but refused. Try again.'
}
// has_conflicts is GitLab's "cannot be merged" (its source): true also when the source branch is gone or has no commits,
// which detailed_merge_status then names; and false while GitLab has not looked. detailed_merge_status says checking,
// unchecked or preparing before any other reason, so with has_conflicts false a later reason (need_rebase, not_approved)
// means that GitLab looked and found no conflict. It names one reason only: a draft hides a conflict, and hides a missing
// branch, which then still reads as a conflict here. A reason that is not one of these says nothing: not known.
const LOOKED = new Set(
  ('mergeable need_rebase draft_status ci_must_pass ci_still_running not_approved approvals_syncing requested_changes discussions_not_resolved merge_request_blocked merge_time ' +
    'jira_association_missing security_policy_pipeline_check security_policy_violations status_checks_must_pass locked_paths locked_lfs_files title_regex').split(' ')
)
function conflictsOf(mr: any): Conflicts {
  const [detailed, status] = [str(mr?.detailed_merge_status), str(mr?.merge_status)]
  if (detailed === 'commits_status') return { problem: 'its source branch is missing or has no commits.' }
  if (mr?.has_conflicts === true || detailed === 'conflict') return 'conflicts'
  if (['unchecked', 'checking', 'cannot_be_merged_recheck'].includes(status) || ['unchecked', 'checking', 'preparing'].includes(detailed)) return 'not_yet'
  if (status === 'can_be_merged' || (mr?.has_conflicts === false && LOOKED.has(detailed))) return 'none'
  return { problem: 'GitLab did not say.' }
}
export function whyNotMerged(status: unknown): string {
  const value = typeof status === 'string' && /^[a-z_]{1,60}$/.test(status) ? status : 'unknown'
  return Object.hasOwn(WHY_NOT, value) ? WHY_NOT[value]! : `GitLab will not merge it: ${value}.`
}

export const gitlab: MakeAdapter = (transport: Transport): HostAdapter => {
  // This GitLab's version, or a refusal if it is older than OLDEST or cannot be read. Only a good answer is kept.
  function supported(): Promise<number> {
    let known = versions.get(transport)
    if (!known) {
      versions.set(transport, (known = readVersion()))
      known.catch(() => versions.delete(transport))
    }
    return known
  }
  async function readVersion(): Promise<number> {
    const unread = (error?: unknown) =>
      new HostError(
        `refused: Tandem could not read this GitLab's version, and posts only to ${OLDEST} or newer${error instanceof HostError ? ` (${error.message})` : ''}`,
        error instanceof HostError ? error.status : 0,
        error instanceof HostError ? error.retryAfter : undefined
      )
    const version = await get('/version').then((v) => str(v?.version), (error) => Promise.reject(unread(error)))
    const number = asNumber(version)
    if (Number.isNaN(number)) throw unread()
    if (number < asNumber(OLDEST)) throw new HostError(`refused: this GitLab is ${version.slice(0, 40)}, and Tandem posts only to ${OLDEST} or newer. Use the browser here.`)
    return number
  }

  async function send(request: Request): Promise<{ json: any; headers: Response['headers'] }> {
    if (request.method !== 'GET' && request.path !== GRAPHQL) await supported() // every write goes through here; GraphQL is only read
    const response = await transport(request)
    const call = `GitLab ${request.method} ${request.path.split('?')[0]}`
    if (response.status < 200 || response.status > 299) throw new HostError(`${call} answered ${response.status}${refusal(response)}`, response.status, waitFor(response))
    try {
      return { json: response.body === '' ? null : JSON.parse(response.body), headers: response.headers }
    } catch {
      throw new HostError(`${call} answered with no JSON`, response.status)
    }
  }

  const get = async (path: string) => (await send({ method: 'GET', path })).json

  // What REST does not give. Never needed to open a merge request, so null when it fails.
  async function graphql(query: string, variables: Json = {}): Promise<any> {
    const answer = await send({ method: 'POST', path: GRAPHQL, body: { query, variables } }).catch(() => null)
    return answer?.json?.errors ? null : (answer?.json?.data ?? null)
  }

  // Pages of 100, at most `max`; done: false when there are more.
  async function pages(path: string, max: number): Promise<{ items: any[]; done: boolean }> {
    const items: any[] = []
    for (let page = 1; page <= max; page++) {
      const { json, headers } = await send({ method: 'GET', path: `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}` })
      if (!Array.isArray(json)) throw new HostError('GitLab: a list that is not a list')
      items.push(...json)
      const next = headers['x-next-page'] // '' on the last page; missing (a proxy dropped it): a full page may have more
      if (next === undefined ? json.length < 100 : next === '') return { items, done: true }
    }
    return { items, done: false }
  }

  async function all(path: string): Promise<any[]> {
    const { items, done } = await pages(path, MAX_PAGES)
    if (!done) throw new HostError('GitLab: too many pages')
    return items
  }

  async function orNone<T>(read: Promise<T>): Promise<T | null> {
    return read.catch((error) => {
      if (error instanceof HostError && error.status === 404) return null
      throw error
    })
  }

  // Lines added and removed in each file, from GitLab's own count: REST has none.
  async function diffStats(ref: PullRequestRef): Promise<{ path: string; additions: number; deletions: number }[] | null> {
    const data = await graphql('query($path:ID!,$iid:String!){project(fullPath:$path){mergeRequest(iid:$iid){diffStats{path additions deletions}}}}', {
      path: ref.path,
      iid: String(ref.number)
    })
    const stats = data?.project?.mergeRequest?.diffStats
    return Array.isArray(stats) ? stats.map((s) => ({ path: str(s?.path), additions: num(s?.additions), deletions: num(s?.deletions) })) : null
  }

  // shortcut: the link is built from the ref, so on a GitLab under a path it misses that path; a note names no address of its own.
  const toComment = (ref: PullRequestRef, note: any): Comment => ({
    id: String(note?.id),
    login: username(note?.author),
    // An internal note is for project members only: a review's comments, which anyone may read, must not repeat it.
    body: note?.internal === true || note?.confidential === true ? '[Internal note: open it on GitLab to read it.]' : fromGitLab(str(note?.body)),
    createdAt: str(note?.created_at),
    url: `https://${ref.host}/${ref.path}/-/merge_requests/${ref.number}#note_${note?.id}`
  })

  // Who edited the comments that carry a summary marker. GitLab names only the last editor: never edited is "nobody else",
  // last edited by someone else is "someone else", and last edited by the author says nothing of who came before.
  async function editedByOther(notes: any[]): Promise<Map<unknown, boolean>> {
    const ids = notes.filter((n) => str(n.body).includes('tandem:v1 summary') && Number.isSafeInteger(n.id)).map((n) => n.id).slice(-MARKED)
    const found = new Map<unknown, boolean>()
    if (ids.length === 0) return found
    const data = await graphql(`{${ids.map((id) => `n${id}:note(id:"gid://gitlab/Note/${id}"){author{username} createdAt lastEditedAt lastEditedBy{username}}`).join(' ')}}`)
    for (const id of ids) {
      const note = data?.[`n${id}`]
      // Never edited: no editor, and the last edit is the creation itself (as gitlab.com answers) or nothing.
      if (note?.lastEditedBy === null && note.createdAt && (note.lastEditedAt === null || note.lastEditedAt === note.createdAt)) found.set(id, false)
      else if (note?.lastEditedBy?.username && note.author?.username && note.lastEditedBy.username !== note.author.username) found.set(id, true)
    }
    return found
  }

  const say = (body: unknown, what: string): string => {
    if (typeof body !== 'string' || body.trim() === '') throw new HostError(`refused: ${what}`)
    return toGitLab(body)
  }

  const adapter: HostAdapter = {
    async me() {
      const name = str((await get('/user'))?.username)
      if (!name) throw new HostError('GitLab /user gave no username')
      return name
    },

    async pullRequestForBranch(repo, branch, headSha) {
      if (typeof branch !== 'string' || branch === '' || /[\x00-\x20\x7f]/.test(branch)) throw new HostError('refused: not a branch name')
      const found = await all(`${projectPath(repo)}/merge_requests?source_branch=${encodeURIComponent(branch)}&state=opened`)
      // Not a fork's: anyone can open one from a branch of the same name.
      // shortcut: a fork's branch is looked up in the fork itself, not its parent; upgrade when prs.list needs forks.
      const own = found.filter((mr) => Number.isSafeInteger(mr?.source_project_id) && mr.source_project_id === mr.target_project_id)
      // The one whose head was pushed, else the only one: automatic runs accept only the first kind, as on GitHub.
      const pick = own.find((mr) => mr.sha === headSha) ?? (own.length === 1 ? own[0] : undefined)
      if (!pick || !Number.isSafeInteger(pick.iid)) return null
      return { kind: 'gitlab', host: repo.host, path: repo.path, number: pick.iid }
    },

    // GraphQL, because REST takes one branch a call. A GitLab that does not know the question answers with errors: then, as
    // for a list cut short, each branch is asked alone.
    async pullRequestsForBranches(repo, branches) {
      projectPath(repo)
      const query = 'query($path:ID!,$branches:[String!]){project(fullPath:$path){mergeRequests(sourceBranches:$branches,state:opened,first:100){pageInfo{hasNextPage} nodes{iid title updatedAt sourceBranch diffHeadSha sourceProjectId targetProjectId}}}}'
      const ask = async (path: string) => (await send({ method: 'POST', path: GRAPHQL, body: { query, variables: { path, branches } } })).json
      let answer = await ask(repo.path)
      if (!answer?.errors && !answer?.data?.project) {
        // A renamed project: REST redirects its old path, GraphQL does not. One that is gone fails here.
        answer = await ask(str((await get(projectPath(repo)))?.path_with_namespace))
      }
      const list = answer?.errors ? null : answer?.data?.project?.mergeRequests
      if (!Array.isArray(list?.nodes) || list.pageInfo?.hasNextPage !== false) return new Map()
      const out = new Map<string, OpenPull[]>(branches.map((branch) => [branch, []]))
      for (const mr of list.nodes) {
        // Not a fork's, as in pullRequestForBranch.
        if (!Number.isSafeInteger(Number(mr?.iid)) || !Number.isSafeInteger(mr.sourceProjectId) || mr.sourceProjectId !== mr.targetProjectId) continue
        out.get(str(mr.sourceBranch))?.push({ headSha: str(mr.diffHeadSha), ref: { kind: 'gitlab', host: repo.host, path: repo.path, number: Number(mr.iid) }, title: str(mr.title), updatedAt: Date.parse(str(mr.updatedAt)) || 0 })
      }
      return out
    },

    async pullRequest(ref) {
      const path = mrPath(ref)
      const [mr, reviewers, approvals, stats] = await Promise.all([get(path), all(`${path}/reviewers`), get(`${path}/approvals`), diffStats(ref)])
      const verdicts = new Map<string, Verdict>()
      for (const r of reviewers) verdicts.set(username(r?.user), r?.state === 'requested_changes' ? 'changes_requested' : 'none')
      // Approvals are read from their own list: it drops those a push took back, and has people who are no reviewers.
      for (const a of Array.isArray(approvals?.approved_by) ? approvals.approved_by : []) verdicts.set(username(a?.user), 'approved')
      // Without GitLab's own count, the list's, if it is whole and every file is shown; else no size, never 0. A list that
      // cannot be read is files()'s to report: it must not keep the merge request from opening.
      const list = stats?.length ? null : await adapter.files(ref).catch(() => null)
      const counts = stats?.length ? stats : list?.complete && list.files.every((f) => f.patch !== undefined) ? list.files : null
      const startSha = str(mr?.diff_refs?.start_sha)
      return {
        ref: { kind: 'gitlab', host: ref.host, path: ref.path, number: ref.number },
        url: str(mr?.web_url),
        title: str(mr?.title),
        body: str(mr?.description),
        author: username(mr?.author),
        state: mr?.state === 'merged' ? 'merged' : mr?.state === 'opened' ? 'open' : 'closed',
        draft: mr?.draft === true,
        // A missing or unknown source project (a deleted fork, no ids) counts as a fork.
        fromFork: typeof mr?.source_project_id !== 'number' || mr.source_project_id !== mr.target_project_id,
        head: { sha: str(mr?.sha), branch: str(mr?.source_branch) },
        base: { sha: str(mr?.diff_refs?.base_sha), branch: str(mr?.target_branch) }, // '' until GitLab has prepared a new merge request
        ...(startSha ? { startSha } : {}),
        reviewers: [...verdicts].map(([login, verdict]) => ({ login, verdict })),
        ...(counts && {
          size: {
            files: counts.length,
            additions: counts.reduce((sum, f) => sum + f.additions, 0),
            deletions: counts.reduce((sum, f) => sum + f.deletions, 0)
          }
        })
      }
    },

    async files(ref) {
      const path = mrPath(ref)
      const [list, mr, stats] = await Promise.all([all(`${path}/diffs`), get(path), diffStats(ref)])
      if (!mr?.diff_refs?.head_sha) throw new HostError('GitLab has not prepared the diff of this merge request yet. Try again in a moment.')
      const counted = new Map(stats?.map((s) => [s.path, s]))
      const files = list.map((f): ChangedFile => {
        const file: ChangedFile = {
          path: str(f.new_path),
          status: f.new_file ? 'added' : f.deleted_file ? 'deleted' : f.renamed_file ? 'renamed' : 'modified',
          additions: 0,
          deletions: 0
        }
        if (f.renamed_file && f.old_path) file.oldPath = str(f.old_path)
        // collapsed, too large, binary: no hunk, so no patch, which is "not shown"
        if (f.collapsed !== true && f.too_large !== true && /^@@ /m.test(str(f.diff))) file.patch = f.diff.replace(/\n$/, '')
        const count = counted.get(file.path)
        const rows = count ? [] : parsePatch(file).rows // GitLab's count is missing: count the lines shown
        file.additions = count?.additions ?? rows.filter((r) => r.kind === '+').length
        file.deletions = count?.deletions ?? rows.filter((r) => r.kind === '-').length
        return file
      })
      // changes_count: "1000+" past GitLab's limits, null while a new merge request is prepared. Neither is a whole diff.
      const total = str(mr?.changes_count)
      return { files, complete: /^\d+$/.test(total) && files.length >= Number(total) }
    },

    // Line threads first, then comments on the whole merge request, within THREAD_PAGES pages of discussions.
    async threads(ref) {
      const path = mrPath(ref)
      const [{ items, done }, mr] = await Promise.all([pages(`${path}/discussions`, THREAD_PAGES), get(path)])
      const lines: Thread[] = []
      const whole: Thread[] = []
      const read = items.map((d) => ({ id: str(d?.id), notes: (Array.isArray(d?.notes) ? d.notes : []).filter((n: any) => n?.system !== true) })).filter((d) => d.notes.length > 0)
      const edited = await editedByOther(read.flatMap((d) => d.notes))
      for (const { id, notes } of read) {
        const [first] = notes
        const at = first.position
        const thread: Thread = {
          id,
          outdated: false,
          resolved: notes.some((n: any) => n.resolvable === true) && notes.every((n: any) => n.resolvable !== true || n.resolved === true),
          comments: notes.map((n: any) => (edited.has(n.id) ? { ...toComment(ref, n), editedByOther: edited.get(n.id)! } : toComment(ref, n)))
        }
        const line = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) > 0
        // shortcut: a thread on a whole file or an image has no anchor; upgrade when the tab shows file comments.
        if (at?.position_type !== 'text' || (!line(at.new_line) && !line(at.old_line))) {
          whole.push(thread)
          continue
        }
        // GitLab moves a position along with each push while it can follow the line, so one left on another head is outdated.
        thread.outdated = at.head_sha !== mr?.sha
        thread.anchor = {
          path: str(at.new_path),
          ...(at.old_path && at.old_path !== at.new_path ? { oldPath: str(at.old_path) } : {}),
          side: line(at.new_line) ? 'new' : 'old',
          ...(line(at.old_line) ? { oldLine: at.old_line } : {}),
          ...(line(at.new_line) ? { newLine: at.new_line } : {}),
          headSha: str(at.head_sha),
          baseSha: str(at.base_sha),
          ...(at.start_sha ? { startSha: str(at.start_sha) } : {})
        }
        lines.push(thread)
      }
      return { threads: [...lines, ...whole], more: done ? 0 : null }
    },

    async comment(ref, anchor, body) {
      const path = mrPath(ref)
      const text = say(body, 'an empty comment')
      if (anchor === null) return toComment(ref, (await send({ method: 'POST', path: `${path}/notes`, body: { body: text } })).json)
      const line = anchor.side === 'new' ? anchor.newLine : anchor.oldLine
      const given = [anchor.newLine, anchor.oldLine].filter((n) => n !== undefined)
      if (line === undefined || !given.every((n) => Number.isSafeInteger(n) && n > 0)) throw new HostError('refused: not a line number')
      if (typeof anchor.path !== 'string' || anchor.path === '' || /[\x00-\x1f]/.test(anchor.path)) throw new HostError('refused: not a file path')
      let { baseSha, startSha } = anchor
      if (!startSha) {
        const [latest] = (await get(`${path}/versions`)) ?? []
        if (latest?.head_commit_sha !== anchor.headSha) throw new HostError('refused: the merge request changed since it was read. Read it again.')
        baseSha = str(latest.base_commit_sha)
        startSha = str(latest.start_commit_sha)
      }
      if (![baseSha, startSha, anchor.headSha].every((sha) => SHA.test(sha))) throw new HostError('refused: not a commit SHA')
      const { json } = await send({
        method: 'POST',
        path: `${path}/discussions`,
        body: {
          body: text,
          position: {
            position_type: 'text',
            base_sha: baseSha,
            start_sha: startSha,
            head_sha: anchor.headSha,
            old_path: anchor.oldPath ?? anchor.path,
            new_path: anchor.path,
            // An added line has only the new number, a removed one only the old, an unchanged one both.
            ...(anchor.oldLine === undefined ? {} : { old_line: anchor.oldLine }),
            ...(anchor.newLine === undefined ? {} : { new_line: anchor.newLine })
          }
        }
      })
      return toComment(ref, json?.notes?.[0])
    },

    async editComment(ref, id, body) {
      const path = mrPath(ref)
      if (!/^\d{1,20}$/.test(id)) throw new HostError('refused: not a comment id')
      await send({ method: 'PUT', path: `${path}/notes/${id}`, body: { body: say(body, 'an empty comment') } })
    },

    // GitLab itself refuses a head that moved (409). An approval carries no text there, so the note is a comment beside it.
    // One whose comment fails is taken back, as on Bitbucket: the comment is the only record that an agent gave it.
    async approve(ref, headSha, note) {
      const path = mrPath(ref)
      if (!SHA.test(headSha)) throw new HostError('refused: not a commit SHA')
      await send({ method: 'POST', path: `${path}/approve`, body: { sha: headSha } }).catch(async (error) => {
        if (!(error instanceof HostError) || error.status !== 401) throw error
        // A bare 401 for every refusal: the approvals tell them apart (and answer 401 themselves when the sign-in is the reason).
        const state = await get(`${path}/approvals`)
        throw new HostError(
          state?.user_has_approved === true
            ? 'GitLab: you have already approved this merge request'
            : state?.user_can_approve === true
              ? 'GitLab wants you to sign in again to approve here. Tandem never asks for your GitLab password: approve this one in the browser.'
              : 'GitLab does not let this account approve this merge request. An author often may not approve their own.',
          403
        )
      })
      if (note) {
        await adapter.comment(ref, null, note).catch(async (error) => {
          const undone = await send({ method: 'POST', path: `${path}/unapprove` }).then(() => true, () => false)
          const state = undone ? 'Not approved: the approval was taken back, because' : 'The approval STANDS on GitLab with no record of who gave it and could not be taken back:'
          throw new HostError(`${state} the comment that goes with it was not posted: ${error instanceof HostError ? error.message : 'error'}`, error?.status, error?.retryAfter)
        })
      }
    },

    // The text and the state in one call. It must publish none of the drafts the person wrote on the website: `ids: []`
    // says so from GitLab 19.7; before that there must be no draft. GitLab records a plain review for an account that may
    // not ask for changes, or for an author no state at all (its activity log says "requested changes" all the same), and
    // answers as if all went well, so the state is read back.
    async requestChanges(ref, headSha, body) {
      const path = mrPath(ref)
      if (!SHA.test(headSha)) throw new HostError('refused: not a commit SHA')
      const note = say(body, 'asking for changes needs text')
      if ((await supported()) < asNumber('19.7') && (await pages(`${path}/draft_notes`, 1)).items.length > 0)
        throw new HostError('refused: you have draft comments on this merge request, and this GitLab would publish them too. Publish or delete them first.')
      await send({ method: 'POST', path: `${path}/draft_notes/bulk_publish`, body: { note, reviewer_state: 'requested_changes', ids: [] } })
      const [me, reviewers] = await Promise.all([adapter.me(), all(`${path}/reviewers`)]).catch((error) => {
        throw new HostError(`Your text was posted, but Tandem could not read back whether GitLab recorded that you ask for changes. Look on GitLab before you send it again. (${error instanceof HostError ? error.message : 'error'})`)
      })
      if (!reviewers.some((r) => r?.user?.username === me && r.state === 'requested_changes'))
        throw new HostError('Your text was posted, but GitLab lists no change request from this account. An author often cannot make one. Its activity log may still say you requested changes.', 403)
    },

    // One way: the project's method, with the merge request's own squash setting (squash_on_merge says what will happen).
    async merging(ref, pr) {
      const [project, mr] = await Promise.all([get(projectPath(ref)), get(mrPath(ref))])
      const method = str(project?.merge_method)
      const ways = Object.hasOwn(METHODS, method) ? [{ id: method, words: METHODS[method]! + (mr?.squash_on_merge === true ? ', squashed first' : '') }] : []
      // Only null means none. A pipeline for another commit (a merged results pipeline runs on a merge commit) or a field
      // left out (an account that may not view pipelines) is unknown, and unknown is never "no checks".
      const pipeline = mr?.head_pipeline
      // The head pipeline, if it is the head's: one pipeline, counted as one check.
      const checks: Checks =
        pipeline === null ? { failed: 0, running: 0, passed: 0 }
        : !pipeline || typeof pipeline !== 'object' ? { problem: 'GitLab did not show this merge request’s pipeline.' }
        : str(pipeline.sha) !== pr.head.sha ? { problem: 'GitLab’s latest pipeline here is not for this commit (a merged results pipeline, perhaps), so Tandem cannot say.' }
        : typeof pipeline.status !== 'string' ? { problem: 'GitLab did not say the state of this commit’s pipeline.' }
        : countChecks([{ state: pipeline.status }])
      const off = project?.merge_trains_enabled === true
        ? `${pr.base.branch} merges through GitLab's merge queue. Tandem does not add to a queue: merge on GitLab.`
        : ways.length === 0 ? `GitLab names a way to merge that Tandem does not know (${/^[a-z_]{1,40}$/.test(method) ? method : 'none'}). Merge on GitLab.` : undefined
      const conflicts = await onceMore(conflictsOf(mr), async () => conflictsOf(await get(mrPath(ref))))
      return { ways, checks, conflicts, ...(off ? { off } : {}) }
    },

    // push_code, GitLab's own rule: a role from a group or a shared group counts, which the project's REST answer can miss.
    async mayWrite(repo) {
      projectPath(repo)
      const { json } = await send({ method: 'POST', path: GRAPHQL, body: { query: 'query($path:ID!){project(fullPath:$path){userPermissions{pushCode}}}', variables: { path: repo.path } } })
      const may = json?.data?.project?.userPermissions?.pushCode
      if (typeof may !== 'boolean') throw new HostError('GitLab did not say')
      return may
    },

    // Only the head goes with it (409 if it moved): the project's method and the merge request's squash setting apply, and
    // nothing about the source branch, waiting for a pipeline or auto-merge is sent. A refusal with no text gets its reason
    // from detailed_merge_status.
    async merge(ref, headSha, way) {
      const path = mrPath(ref)
      if (!SHA.test(headSha)) throw new HostError('refused: not a commit SHA')
      if (!Object.hasOwn(METHODS, way)) throw new HostError('refused: not a way to merge on GitLab')
      await supported() // a read: failing here sends nothing
      let answer: any
      try {
        answer = (await send({ method: 'PUT', path: `${path}/merge`, body: { sha: headSha } })).json
      } catch (error) {
        if (!refusedByHost(error)) return { outcome: 'pending' } // sent, and no clear answer
        // GitLab's own words come first; only a refusal with none gets its reason from detailed_merge_status.
        const { message, status: code } = error as HostError
        if (!message.endsWith(`answered ${code}`) || code === 429) throw new HostError(message.replace(/^GitLab .*? answered/, 'GitLab answered'), code) // no request path
        // A bare 401: this account may not merge here (its sign-in read the merge request), whatever the status says.
        if (code === 401) throw new HostError('GitLab did not merge it. Your GitLab account may not merge here.', 401)
        const status = await get(path).then((m) => m?.detailed_merge_status, () => undefined)
        throw new HostError(`GitLab did not merge it. ${whyNotMerged(status)}`, code)
      }
      return answer?.state === 'merged' ? { outcome: 'merged', head: headSha } : { outcome: 'pending' }
    },

    async canWrite() {
      await supported()
    },

    // README and docs/*.md from the target branch, so a merge request cannot rewrite its own context. Issues of this
    // project only, and none marked confidential: what a review posts, others may read.
    async context(ref) {
      const project = projectPath(ref)
      const path = mrPath(ref)
      const mr = await get(path)
      const branch = encodeURIComponent(str(mr?.target_branch))
      const tree = async (query: string, max: number): Promise<any[]> => (await orNone(pages(`${project}/repository/tree?${query}ref=${branch}`, max)))?.items.filter((f) => f?.type === 'blob') ?? []
      const text = async (file: string, max: number): Promise<string> => {
        const found = await orNone(get(`${project}/repository/files/${encodeURIComponent(file)}?ref=${branch}`))
        return found?.encoding === 'base64' ? cut(Buffer.from(str(found.content), 'base64'), max) : ''
      }
      const [root, listing, merged, linked] = await Promise.all([
        tree('', 5), // folders come first, so the README of a repository with many is not on the first page
        tree('path=docs&', 1),
        get(`${project}/merge_requests?state=merged&order_by=merged_at&per_page=${CONTEXT.MERGED}`),
        get(`${path}/closes_issues`)
      ])
      const readmes = root.map((f) => str(f.path)).filter((p) => /^readme(?:\.[a-z]+)?$/i.test(p))
      const name = readmes.find((p) => /\.md$/i.test(p)) ?? readmes[0]
      const readme = name ? await text(name, CONTEXT.README) : ''
      let left = CONTEXT.ALL - Buffer.byteLength(readme)
      const docs: { path: string; text: string }[] = []
      for (const f of listing.filter((f) => /\.md$/i.test(str(f.path))).slice(0, CONTEXT.DOCS)) {
        if (left <= 0) break
        const doc = await text(f.path, left)
        left -= Buffer.byteLength(doc)
        docs.push({ path: f.path, text: doc })
      }
      const list = (x: unknown): any[] => (Array.isArray(x) ? x : [])
      return {
        readme,
        docs,
        merged: list(merged).filter((m) => Number.isSafeInteger(m?.iid)).map((m) => ({ number: m.iid, title: str(m.title) })),
        issues: list(linked)
          .filter((i) => typeof i?.project_id === 'number' && i.project_id === mr?.target_project_id && i.confidential === false)
          .slice(0, 10)
          .map((i) => ({ title: str(i.title), body: cut(Buffer.from(str(i.description)), CONTEXT.ISSUE), url: str(i.web_url) }))
      }
    },

    // Every project, my own merge requests left out by name. The host of a row is the one that was asked, never the one in an
    // address the host sends.
    // shortcut: the 100 changed last, and complete says when there are more. GitLab keeps a merge request here after you reviewed it.
    async awaitingMyReview([asked]) {
      if (!asked) throw new HostError('refused: no GitLab named')
      const [me, { items, done }] = await Promise.all([adapter.me(), pages('/merge_requests?scope=reviews_for_me&state=opened&non_archived=true&order_by=updated_at', 1)])
      const rows = items.flatMap((mr): Row[] => {
        if (username(mr?.author) === me) return []
        const ref: PullRequestRef = { kind: 'gitlab', host: asked.host, path: str(mr?.references?.full).replace(/!\d+$/, ''), number: mr.iid }
        try {
          mrPath(ref)
        } catch {
          return []
        }
        return [{ ref, title: str(mr.title), updatedAt: Date.parse(str(mr.updated_at)) || 0 }]
      })
      return { rows, complete: done }
    }
  }
  return adapter
}
