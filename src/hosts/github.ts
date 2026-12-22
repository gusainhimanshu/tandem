// The GitHub adapter (tasks 2, 7, 9, 10). Built here: me, pullRequestForBranch, pullRequest, files,
// threads, comment, editComment, context, approve, requestChanges, awaitingMyReview. Calls are the ones docs/domain.md names.
import type { Json } from '../core/deps.ts'
import type { Anchor, ChangedFile, Checks, Comment, Conflicts, PullRequest, PullRequestRef, Repo, Row, Thread, Verdict } from '../core/model.ts'
import { countChecks, onceMore, ownWords, refusedByHost, type HostAdapter, type MakeAdapter, type OpenPull } from './adapter.ts'
import { HostError, type Request, type Response, type Transport } from './transport.ts'

const API = 'https://api.github.com'
const MAX_PAGES = 100
const MAX_FILES = 3000 // GET …/files stops here
// threads() answers inside one pr.get, which Orca stops after 30 s, beside pullRequest, files and me().
// Its pages are sequential calls of at most 100 items each, about 0.9 s each through gh (4 pages of
// octocat/Hello-World#1 comments: 3.5 s), so 8 pages (up to ~800 comments) take ~7 s and leave room for
// slower links and the reads beside it. Eight calls per open is nothing against GitHub's 5,000 an hour.
export const THREAD_PAGES = 8
// What context() gives a review agent at most: bytes of README, of README and docs together, and of one issue.
export const CONTEXT = { README: 8 * 1024, ALL: 16 * 1024, DOCS: 5, ISSUE: 4 * 1024, MERGED: 20 } as const

// Ids from the caller are checked before they become part of a path.
const OWNER_REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

function repoPath(repo: Repo): string {
  const name = repo.path.split('/')[1]
  if (repo.kind !== 'github' || repo.host !== 'github.com' || !OWNER_REPO.test(repo.path) || name === '.' || name === '..')
    throw new HostError('refused: not a GitHub repository')
  return `/repos/${repo.path}`
}

function prPath(ref: PullRequestRef): string {
  if (!Number.isSafeInteger(ref.number) || ref.number <= 0) throw new HostError('refused: not a pull request number')
  return `${repoPath(ref)}/pulls/${ref.number}`
}

const str = (x: unknown): string => (typeof x === 'string' ? x : '')
const num = (x: unknown): number => (typeof x === 'number' && Number.isFinite(x) ? x : 0)
// A file from the contents API as text, at most max bytes, with no half character at the cut.
const fileText = (file: any, max: number): string =>
  file?.encoding === 'base64' ? Buffer.from(str(file.content), 'base64').subarray(0, Math.max(0, max)).toString('utf8').replace(/\uFFFD$/, '') : ''
const login = (user: any): string => str(user?.login) || 'ghost'

const VERDICTS: Record<string, Verdict> = { APPROVED: 'approved', CHANGES_REQUESTED: 'changes_requested', DISMISSED: 'none' }
const STATUSES: Record<string, ChangedFile['status']> = { added: 'added', copied: 'added', removed: 'deleted', renamed: 'renamed' }

const COMMENT_FIELDS = 'databaseId author{login} body createdAt url commit{oid} originalCommit{oid}'
const THREADS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$cursor:String){
  repository(owner:$owner,name:$name){pullRequest(number:$number){baseRefOid comments{totalCount}
    reviewThreads(first:100,after:$cursor){pageInfo{hasNextPage endCursor}
      nodes{id isResolved isOutdated path line originalLine diffSide
        comments(first:100){pageInfo{hasNextPage endCursor}nodes{${COMMENT_FIELDS}}}}}}}}`
// shortcut: the first 100 reviewers only; a pull request with more is not known to exist on GitHub, page it if one does.
const VERDICTS_QUERY = `query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){pullRequest(number:$number){latestOpinionatedReviews(first:100){nodes{author{login} state}}}}}`
const ISSUES_QUERY = `query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){databaseId pullRequest(number:$number){
    closingIssuesReferences(first:10){nodes{title body url repository{databaseId}}}}}}`
const EDITS_QUERY = `query($ids:[ID!]!){nodes(ids:$ids){...on IssueComment{databaseId author{login}
  userContentEdits(first:100){totalCount nodes{editor{login}}}}}}`
const MORE_COMMENTS_QUERY = `query($id:ID!,$cursor:String){node(id:$id){...on PullRequestReviewThread{
  comments(first:100,after:$cursor){pageInfo{hasNextPage endCursor}nodes{${COMMENT_FIELDS}}}}}}`

// A `Link: <…>; rel="next"` URL, as a path on the API. Any other origin is refused.
export function nextPath(link: string | undefined): string | null {
  const match = /<([^>]+)>;\s*rel="next"/.exec(link ?? '')
  if (!match) return null
  if (!match[1]!.startsWith(`${API}/`)) throw new HostError('refused: a next page on another origin')
  return match[1]!.slice(API.length)
}

// Seconds to wait after a rate limit, or undefined when the answer is not one (a plain 403 is a missing
// permission). docs/domain.md, "Rate limits": retry-after, else the primary limit's reset, else at least 60 s.
// The reset is compared with the answer's own Date, so this computer's clock does not matter.
function waitFor({ status, headers, body }: Response): number | undefined {
  if (status !== 429 && status !== 403) return undefined
  const wait = Number(headers['retry-after'] ?? NaN)
  if (Number.isFinite(wait) && wait >= 0) return wait
  const left = headers['x-ratelimit-remaining'] // above 0: the primary limit is not what was hit, and its reset says nothing
  const reset = left === undefined || left === '0' ? Number(headers['x-ratelimit-reset'] ?? NaN) : NaN
  if (status !== 429 && left !== '0' && !Number.isFinite(reset) && !/rate limit/i.test(body)) return undefined
  const now = (Date.parse(headers['date'] ?? '') || Date.now()) / 1000
  return Number.isFinite(reset) ? Math.max(1, Math.ceil(reset - now)) : 60
}

// GitHub's own words for a 403, 405, 409 or 422 (such as "Can not approve your own pull request", "Pull Request is not
// mergeable"), so the person sees the
// host's refusal as it is: its `errors`, else its `message`, on one line, at most 300 characters.
function refusal(body: string, status: number): string {
  let json: any
  try {
    json = JSON.parse(body)
  } catch {
    return ''
  }
  const errors = Array.isArray(json?.errors) ? json.errors.map((e: any) => (typeof e === 'string' ? e : str(e?.message))).filter(Boolean) : []
  const words = (errors.length > 0 ? errors.join('; ') : str(json?.message)).replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 300)
  return ownWords(status, words) ? `: ${words}` : ''
}

const WAYS = [
  { id: 'merge', allowed: 'mergeCommitAllowed', words: 'a merge commit' },
  { id: 'squash', allowed: 'squashMergeAllowed', words: 'one squashed commit' },
  { id: 'rebase', allowed: 'rebaseMergeAllowed', words: 'a rebase' }
] as const
const MERGING_QUERY = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){
  mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed viewerDefaultMergeMethod pullRequest(number:$number){isMergeQueueEnabled mergeable}}}`
const CONFLICTS_QUERY = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){mergeable}}}`
const WRITE_QUERY = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){viewerPermission}}`
// GitHub's MergeableState is about conflicts alone; checks, reviews and drafts are in another field Tandem does not read.
const CONFLICTS: Record<string, Conflicts> = { MERGEABLE: 'none', CONFLICTING: 'conflicts', UNKNOWN: 'not_yet' }
const conflictsOf = (pr: any): Conflicts => CONFLICTS[str(pr?.mergeable)] ?? { problem: 'GitHub did not say.' }
const MAY_WRITE: Record<string, boolean> = { ADMIN: true, MAINTAIN: true, WRITE: true, MODERATE: false, TRIAGE: false, READ: false }
const CHECKS_QUERY = `query($owner:String!,$name:String!,$head:GitObjectID!){repository(owner:$owner,name:$name){object(oid:$head){...on Commit{
  statusCheckRollup{contexts(first:1){checkRunCountsByState{state count} statusContextCountsByState{state count}}}}}}}`

export const github: MakeAdapter = (transport: Transport): HostAdapter => {
  // Check runs and statuses of the head, counted by state; no rollup = no checks ran on it.
  async function githubChecks(ref: PullRequestRef, head: string): Promise<Checks> {
    const [owner, name] = ref.path.split('/')
    try {
      const commit = (await graphql(CHECKS_QUERY, { owner: owner!, name: name!, head })).repository?.object
      if (!commit) return { problem: 'GitHub does not know this commit.' }
      const contexts = commit.statusCheckRollup?.contexts
      const list = (x: unknown) => (Array.isArray(x) ? x : [])
      return countChecks([...list(contexts?.checkRunCountsByState), ...list(contexts?.statusContextCountsByState)])
    } catch (error) {
      return { problem: error instanceof HostError ? error.message : 'GitHub gave no reason.' }
    }
  }

  async function send(request: Request): Promise<{ json: any; link?: string }> {
    const response = await transport(request)
    if (response.status < 200 || response.status > 299) {
      const retryAfter = waitFor(response)
      const words = response.status >= 400 && response.status < 500 ? refusal(response.body, response.status) : ''
      throw new HostError(`GitHub ${request.method} ${request.path.split('?')[0]} answered ${response.status}${words}`, response.status, retryAfter)
    }
    let json: any
    try {
      json = response.body === '' ? null : JSON.parse(response.body)
    } catch {
      throw new HostError(`GitHub ${request.method} ${request.path.split('?')[0]} answered with no JSON`, response.status)
    }
    return { json, link: response.headers['link'] }
  }

  // Ids and cursors go in the body, never in the path.
  async function graphql(query: string, variables: Json): Promise<any> {
    const { json } = await send({ method: 'POST', path: '/graphql', body: { query, variables } })
    if (json?.errors || !json?.data) throw new HostError('GitHub GraphQL answered with errors')
    return json.data
  }

  const get = async (path: string) => (await send({ method: 'GET', path })).json

  async function all(path: string): Promise<any[]> {
    const out: any[] = []
    let next: string | null = path
    for (let page = 0; next !== null; page++) {
      if (page >= MAX_PAGES) throw new HostError('GitHub: too many pages')
      const { json, link } = await send({ method: 'GET', path: next })
      if (!Array.isArray(json)) throw new HostError('GitHub: a list that is not a list')
      out.push(...json)
      next = nextPath(link)
    }
    return out
  }

  const toComment = (c: any, id: unknown): Comment => ({
    id: String(id),
    login: login(c.user ?? c.author),
    body: str(c.body),
    createdAt: str(c.created_at ?? c.createdAt ?? c.submitted_at),
    url: str(c.html_url ?? c.url)
  })

  return {
    async me() {
      const user = await get('/user')
      const name = str(user?.login)
      if (!name) throw new HostError('GitHub /user gave no login')
      return name
    },

    async pullRequestForBranch(repo, branch, headSha) {
      if (typeof branch !== 'string' || branch === '' || /[\x00-\x20\x7f]/.test(branch)) throw new HostError('refused: not a branch name')
      const owner = repo.path.split('/')[0]!
      const pulls = await all(`${repoPath(repo)}/pulls?head=${encodeURIComponent(`${owner}:${branch}`)}&state=open&per_page=100`)
      // shortcut: a fork's branch is looked up in the fork itself, not its parent; upgrade when prs.list needs forks.
      // The one whose head is what was pushed; failing that, the only one there is. That fallback can pick a
      // pull request the user did not push (same branch name, other remote): automatic runs (task 10) must
      // accept only a head SHA match, never this fallback.
      const pick = pulls.find((p) => p?.head?.sha === headSha) ?? (pulls.length === 1 ? pulls[0] : undefined)
      if (!pick || !Number.isSafeInteger(pick.number)) return null
      return { kind: 'github', host: 'github.com', path: repo.path, number: pick.number }
    },

    // GraphQL, because REST takes one branch a call. Its filter is the branch's name alone, so the owner is compared here,
    // as REST's head=owner:branch does; a name with over 100 open pull requests (forks' "main") is left to REST.
    async pullRequestsForBranches(repo, branches) {
      repoPath(repo)
      const [owner, name] = repo.path.split('/')
      const query = `query($owner:String!,$name:String!,${branches.map((_, i) => `$b${i}:String!`).join(',')}){repository(owner:$owner,name:$name){${branches
        .map((_, i) => `b${i}:pullRequests(headRefName:$b${i},states:OPEN,first:100){pageInfo{hasNextPage} nodes{number title updatedAt headRefOid headRepositoryOwner{login}}}`)
        .join(' ')}}}`
      const variables = { owner: owner!, name: name!, ...Object.fromEntries(branches.map((branch, i) => [`b${i}`, branch])) }
      // Not graphql(): an error about one branch must not cost the others their answer. A branch an error names is not
      // answered, whatever its list says; an error that names none leaves every branch open.
      const { json } = await send({ method: 'POST', path: '/graphql', body: { query, variables } })
      const found = json?.data?.repository
      if (!found) throw new HostError('GitHub GraphQL gave no such repository')
      const out = new Map<string, OpenPull[]>()
      const failed = (Array.isArray(json.errors) ? json.errors : json.errors ? [json.errors] : []).map((e: any) => e?.path?.[1])
      if (failed.some((alias: unknown) => typeof alias !== 'string')) return out
      branches.forEach((branch, i) => {
        const list = found[`b${i}`]
        if (failed.includes(`b${i}`) || !Array.isArray(list?.nodes) || list.nodes.includes(null) || list.pageInfo?.hasNextPage !== false) return
        const own = list.nodes.filter((p: any) => Number.isSafeInteger(p?.number) && str(p.headRepositoryOwner?.login).toLowerCase() === owner!.toLowerCase())
        out.set(branch, own.map((p: any): OpenPull => ({ headSha: str(p.headRefOid), ref: { kind: 'github', host: 'github.com', path: repo.path, number: p.number }, title: str(p.title), updatedAt: Date.parse(str(p.updatedAt)) || 0 })))
      })
      return out
    },

    async pullRequest(ref): Promise<PullRequest> {
      const path = prPath(ref)
      const pr = await get(path)
      // Each reviewer's latest APPROVED or CHANGES_REQUESTED review, in one call: no review pages to cut.
      const [owner, name] = ref.path.split('/')
      const latest = (await graphql(VERDICTS_QUERY, { owner: owner!, name: name!, number: ref.number })).repository?.pullRequest?.latestOpinionatedReviews
      if (!Array.isArray(latest?.nodes)) throw new HostError('GitHub GraphQL: no such pull request', 404)
      const verdicts = new Map<string, Verdict>()
      for (const r of latest.nodes) {
        const verdict = VERDICTS[str(r?.state)]
        if (verdict) verdicts.set(login(r.author), verdict)
      }
      for (const u of Array.isArray(pr.requested_reviewers) ? pr.requested_reviewers : []) {
        if (!verdicts.has(login(u))) verdicts.set(login(u), 'none')
      }
      const headRepo = pr.head?.repo
      return {
        ref: { kind: 'github', host: 'github.com', path: ref.path, number: ref.number },
        url: str(pr.html_url),
        title: str(pr.title),
        body: str(pr.body),
        author: login(pr.user),
        state: pr.merged_at ? 'merged' : pr.state === 'open' ? 'open' : 'closed',
        draft: pr.draft === true,
        // A missing or unknown head repository (a deleted fork, no ids) counts as a fork.
        fromFork: typeof headRepo?.id !== 'number' || headRepo.id !== pr.base?.repo?.id,
        head: { sha: str(pr.head?.sha), branch: str(pr.head?.ref) },
        base: { sha: str(pr.base?.sha), branch: str(pr.base?.ref) },
        reviewers: [...verdicts].map(([login, verdict]) => ({ login, verdict })),
        size: { files: num(pr.changed_files), additions: num(pr.additions), deletions: num(pr.deletions) }
      }
    },

    async files(ref) {
      const list = await all(`${prPath(ref)}/files?per_page=100`)
      const files = list.map((f): ChangedFile => {
        const file: ChangedFile = {
          path: str(f.filename),
          status: STATUSES[str(f.status)] ?? 'modified',
          additions: num(f.additions),
          deletions: num(f.deletions)
        }
        if (f.status === 'renamed' && f.previous_filename) file.oldPath = str(f.previous_filename)
        if (typeof f.patch === 'string') file.patch = f.patch // missing = not shown
        return file
      })
      return { files, complete: files.length < MAX_FILES }
    },

    // Read within THREAD_PAGES pages: line threads first, then reviews, then pull-request-level comments.
    // `more` counts the comments left unread when that count is known (only the pull-request-level ones
    // have a total GitHub gives in the first call); null when line threads or reviews were cut.
    async threads(ref) {
      const path = prPath(ref)
      const [owner, name] = ref.path.split('/')
      const threads: Thread[] = []
      let left = THREAD_PAGES
      let unknown = false // something unread whose size is not known
      let issueTotal = 0
      let cursor: string | null = null
      do {
        left--
        const pr: any = (await graphql(THREADS_QUERY, { owner: owner!, name: name!, number: ref.number, cursor })).repository?.pullRequest
        if (!pr) throw new HostError('GitHub GraphQL: no such pull request', 404)
        if (cursor === null) issueTotal = num(pr.comments?.totalCount)
        for (const t of pr.reviewThreads.nodes) {
          const comments = [...t.comments.nodes]
          for (let info = t.comments.pageInfo; info?.hasNextPage; ) {
            if (left <= 0) {
              unknown = true
              break
            }
            left--
            const more = await graphql(MORE_COMMENTS_QUERY, { id: str(t.id), cursor: str(info.endCursor) })
            comments.push(...more.node.comments.nodes)
            info = more.node.comments.pageInfo
          }
          const first = comments[0]
          const line = t.isOutdated || t.line == null ? t.originalLine : t.line
          let anchor: Anchor | undefined
          // shortcut: a file-level thread (no line) has no anchor; upgrade when the tab shows file comments.
          if (Number.isSafeInteger(line) && line > 0) {
            const side = t.diffSide === 'LEFT' ? 'old' : 'new'
            anchor = {
              path: str(t.path),
              side,
              ...(side === 'new' ? { newLine: line } : { oldLine: line }),
              headSha: str((t.isOutdated ? first?.originalCommit : first?.commit)?.oid),
              baseSha: str(pr.baseRefOid) // the base now: GitHub keeps no base per comment
            }
          }
          threads.push({
            id: str(t.id),
            anchor,
            outdated: t.isOutdated === true,
            resolved: t.isResolved === true,
            comments: comments.map((c: any) => toComment(c, c.databaseId))
          })
        }
        cursor = pr.reviewThreads.pageInfo.hasNextPage ? str(pr.reviewThreads.pageInfo.endCursor) : null
        if (cursor !== null && left <= 0) unknown = true
      } while (cursor !== null && left > 0)

      // REST pages within what is left of the budget.
      async function some(first: string): Promise<{ items: any[]; done: boolean }> {
        const items: any[] = []
        for (let next: string | null = first; next !== null; ) {
          if (left <= 0) return { items, done: false }
          left--
          const { json, link } = await send({ method: 'GET', path: next })
          if (!Array.isArray(json)) throw new HostError('GitHub: a list that is not a list')
          items.push(...json)
          next = nextPath(link)
        }
        return { items, done: true }
      }
      const reviews = await some(`${path}/reviews?per_page=100`)
      const issues = await some(`${repoPath(ref)}/issues/${ref.number}/comments?per_page=100`)
      // Who edited the comments that carry a summary marker: a summary is adopted only if nobody but its author did.
      // One more call, and only when there is such a comment; what it does not clear counts as edited by someone else, and
      // if it fails nothing is cleared: a pull request must open without it.
      const marked = issues.items.filter((c) => str(c.body).includes('tandem:v1 summary'))
      const ids = marked.map((c) => str(c.node_id)).filter(Boolean).slice(-100)
      const clear = new Set<unknown>()
      for (const n of ids.length > 0 ? ((await graphql(EDITS_QUERY, { ids }).catch(() => null))?.nodes ?? []) : []) {
        const edits = n?.userContentEdits
        if (Array.isArray(edits?.nodes) && edits.totalCount === edits.nodes.length && edits.nodes.every((e: any) => e?.editor?.login && e.editor.login === n.author?.login)) clear.add(n.databaseId)
      }
      // Pull-request-level comments and review bodies: one thread each, with no anchor.
      for (const c of issues.items) {
        const comment = { ...toComment(c, c.id), ...(marked.includes(c) ? { editedByOther: !clear.has(c.id) } : {}) }
        threads.push({ id: `issuecomment-${c.id}`, outdated: false, resolved: false, comments: [comment] })
      }
      for (const r of reviews.items) {
        // Your own PENDING review is a draft, not something posted.
        if (str(r.body) !== '' && r.state !== 'PENDING') threads.push({ id: `review-${r.id}`, outdated: false, resolved: false, comments: [toComment(r, r.id)] })
      }
      if (unknown || !reviews.done) return { threads, more: null }
      return { threads, more: issues.done ? 0 : Math.max(1, issueTotal - issues.items.length) }
    },

    async comment(ref, anchor, body) {
      const path = prPath(ref)
      if (typeof body !== 'string' || body.trim() === '') throw new HostError('refused: an empty comment')
      if (anchor === null) {
        const { json } = await send({ method: 'POST', path: `${repoPath(ref)}/issues/${ref.number}/comments`, body: { body } })
        return toComment(json, json.id)
      }
      const line = anchor.side === 'new' ? anchor.newLine : anchor.oldLine
      if (!SHA.test(anchor.headSha)) throw new HostError('refused: not a commit SHA')
      if (!Number.isSafeInteger(line) || line! <= 0) throw new HostError('refused: not a line number')
      if (typeof anchor.path !== 'string' || anchor.path === '' || /[\x00-\x1f]/.test(anchor.path)) throw new HostError('refused: not a file path')
      const { json } = await send({
        method: 'POST',
        path: `${path}/comments`,
        body: { body, commit_id: anchor.headSha, path: anchor.path, line: line!, side: anchor.side === 'new' ? 'RIGHT' : 'LEFT' }
      })
      return toComment(json, json.id)
    },

    // A review at the named head (commit_id). GitHub accepts an older head, so actions.approve checks it first.
    async approve(ref, headSha, note) {
      if (!SHA.test(headSha)) throw new HostError('refused: not a commit SHA')
      await send({ method: 'POST', path: `${prPath(ref)}/reviews`, body: { commit_id: headSha, event: 'APPROVE', ...(note ? { body: note } : {}) } })
    },

    async requestChanges(ref, headSha, body) {
      if (!SHA.test(headSha)) throw new HostError('refused: not a commit SHA')
      if (typeof body !== 'string' || body.trim() === '') throw new HostError('refused: asking for changes needs text') // GitHub requires a body
      await send({ method: 'POST', path: `${prPath(ref)}/reviews`, body: { commit_id: headSha, event: 'REQUEST_CHANGES', body } })
    },

    // The ways the repository allows, less those the target branch's rules rule out; the checks of the head; a merge queue.
    async merging(ref, pr) {
      const [owner, name] = ref.path.split('/')
      const branch = pr.base.branch
      const [repo, rules, checks] = await Promise.all([
        graphql(MERGING_QUERY, { owner: owner!, name: name!, number: ref.number }).then((d) => d.repository),
        // A ruleset GitHub will not show (a private repository on GitHub Free answers 403, "Upgrade to GitHub Pro") or a
        // classic branch protection (needs admin rights to read) is not read: a way it rules out is GitHub's refusal, in its words.
        get(`${repoPath(ref)}/rules/branches/${branch.split('/').map(encodeURIComponent).join('/')}?per_page=100`).catch(() => []),
        githubChecks(ref, pr.head.sha)
      ])
      if (!repo?.pullRequest) throw new HostError('GitHub GraphQL: no such pull request', 404)
      let ids = WAYS.filter((w) => repo[w.allowed] === true).map((w) => w.id)
      for (const rule of Array.isArray(rules) ? rules : []) {
        if (rule?.type === 'required_linear_history') ids = ids.filter((id) => id !== 'merge')
        const only = rule?.type === 'pull_request' ? rule.parameters?.allowed_merge_methods : undefined
        if (Array.isArray(only)) ids = ids.filter((id) => only.includes(id))
      }
      const ways = WAYS.filter((w) => ids.includes(w.id)).map(({ id, words }) => ({ id, words }))
      const suggested = str(repo.viewerDefaultMergeMethod).toLowerCase()
      const off = repo.pullRequest.isMergeQueueEnabled === true
        ? `${branch} merges through GitHub's merge queue. Tandem does not add to a queue: merge on GitHub.`
        : ways.length === 0 ? `The settings and rules of this repository allow no way to merge into ${branch} that Tandem can read. Merge on GitHub.` : undefined
      const conflicts = await onceMore(conflictsOf(repo.pullRequest), async () =>
        conflictsOf((await graphql(CONFLICTS_QUERY, { owner: owner!, name: name!, number: ref.number })).repository?.pullRequest))
      return { ways, ...(ways.some((w) => w.id === suggested) ? { suggested } : {}), checks, conflicts, ...(off ? { off } : {}) }
    },

    async mayWrite(repo) {
      repoPath(repo)
      const [owner, name] = repo.path.split('/')
      const may = MAY_WRITE[str((await graphql(WRITE_QUERY, { owner: owner!, name: name! })).repository?.viewerPermission)]
      if (may === undefined) throw new HostError('GitHub did not say')
      return may
    },

    // The head goes with the merge: GitHub refuses a moved one itself (409). Nothing about the branch, checks or an override.
    async merge(ref, headSha, way) {
      if (!SHA.test(headSha)) throw new HostError('refused: not a commit SHA')
      if (!WAYS.some((w) => w.id === way)) throw new HostError('refused: not a way to merge on GitHub')
      const answer = await send({ method: 'PUT', path: `${prPath(ref)}/merge`, body: { sha: headSha, merge_method: way } }).then(
        (r) => r.json,
        (error) => {
          // A refusal in GitHub's words, without the request path: the person reads it.
          if (refusedByHost(error)) throw new HostError((error as HostError).message.replace(/^GitHub .*? answered/, 'GitHub answered'), (error as HostError).status)
          return null // sent, and no clear answer: GitHub has not said
        }
      )
      return answer?.merged === true ? { outcome: 'merged', head: headSha } : { outcome: 'pending' }
    },

    // A comment on the whole pull request (Tandem's summary), by the id comment() gave.
    async editComment(ref, id, body) {
      prPath(ref)
      if (!/^\d{1,20}$/.test(id)) throw new HostError('refused: not a comment id')
      if (typeof body !== 'string' || body.trim() === '') throw new HostError('refused: an empty comment')
      await send({ method: 'PATCH', path: `${repoPath(ref)}/issues/comments/${id}`, body: { body } })
    },

    // README and docs/*.md from the target branch, so a pull request cannot rewrite its own context. Linked issues
    // of this repository only: another one may be private, and its text must not be copied in.
    async context(ref) {
      const [owner, name] = ref.path.split('/')
      const base = repoPath(ref)
      const branch = encodeURIComponent(str((await get(prPath(ref)))?.base?.ref))
      const orNone = async <T>(read: Promise<T>): Promise<T | null> =>
        read.catch((error) => {
          if (error instanceof HostError && error.status === 404) return null
          throw error
        })
      const [readmeFile, listing, closed, linked] = await Promise.all([
        orNone(get(`${base}/readme?ref=${branch}`)),
        orNone(get(`${base}/contents/docs?ref=${branch}`)),
        get(`${base}/pulls?state=closed&sort=updated&direction=desc&per_page=50`),
        graphql(ISSUES_QUERY, { owner: owner!, name: name!, number: ref.number })
      ])
      const readme = fileText(readmeFile, CONTEXT.README)
      let left = CONTEXT.ALL - Buffer.byteLength(readme)
      const docs: { path: string; text: string }[] = []
      const files = (Array.isArray(listing) ? listing : []).filter((f) => f?.type === 'file' && /\.md$/i.test(str(f.name))).slice(0, CONTEXT.DOCS)
      for (const f of files) {
        if (left <= 0) break
        const text = fileText(await orNone(get(`${base}/contents/docs/${encodeURIComponent(f.name)}?ref=${branch}`)), left)
        left -= Buffer.byteLength(text)
        docs.push({ path: `docs/${f.name}`, text })
      }
      const merged = (Array.isArray(closed) ? closed : []).filter((p) => p?.merged_at && Number.isSafeInteger(p.number)).slice(0, CONTEXT.MERGED)
      const repo = linked.repository
      const issues = (repo?.pullRequest?.closingIssuesReferences?.nodes ?? []).filter((i: any) => typeof repo.databaseId === 'number' && i?.repository?.databaseId === repo.databaseId)
      return {
        readme,
        docs,
        merged: merged.map((p) => ({ number: p.number, title: str(p.title) })),
        issues: issues.map((i: any) => ({ title: str(i.title), body: Buffer.from(str(i.body)).subarray(0, CONTEXT.ISSUE).toString('utf8').replace(/\uFFFD$/, ''), url: str(i.url) }))
      }
    },

    // My teams' requests included, so my own pull requests are left out by name. An item is taken only with a repository
    // address on this API and a plain owner/name.
    // shortcut: the 100 changed last, and complete says when there are more. A full page takes about 3 s, so more pages
    // would not fit in the time prs.list gives a host; read them side by side if 100 is ever too few.
    async awaitingMyReview() {
      const q = encodeURIComponent('is:pr is:open review-requested:@me -author:@me archived:false').replaceAll('%20', '+')
      const answer = await get(`/search/issues?q=${q}&sort=updated&per_page=100`)
      if (!Array.isArray(answer?.items)) throw new HostError('GitHub: a list that is not a list')
      const rows = answer.items.flatMap((item: any): Row[] => {
        if (item?.state === 'closed') return [] // the search index can be late
        const url = str(item?.repository_url)
        const ref: PullRequestRef = { kind: 'github', host: 'github.com', path: url.slice(`${API}/repos/`.length), number: item?.number }
        if (!url.startsWith(`${API}/repos/`)) return []
        try {
          prPath(ref)
        } catch {
          return []
        }
        return [{ ref, title: str(item.title), updatedAt: Date.parse(str(item.updated_at)) || 0 }]
      })
      return { rows, complete: answer.incomplete_results !== true && num(answer.total_count) <= answer.items.length }
    }
  }
}
