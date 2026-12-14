// The GitHub adapter (tasks 2, 7, 9, 10). Built here: me, pullRequestForBranch, pullRequest, files,
// threads, comment. The rest throw "not built" until their task. Calls are the ones docs/domain.md names.
import type { Json } from '../core/deps.ts'
import type { Anchor, ChangedFile, Comment, PullRequest, PullRequestRef, Repo, Thread, Verdict } from '../core/model.ts'
import { notBuilt, type HostAdapter, type MakeAdapter } from './adapter.ts'
import { HostError, type Request, type Transport } from './transport.ts'

const API = 'https://api.github.com'
const MAX_PAGES = 100
const MAX_FILES = 3000 // GET …/files stops here
// threads() answers inside one pr.get, which Orca stops after 30 s, beside pullRequest, files and me().
// Its pages are sequential calls of at most 100 items each, about 0.9 s each through gh (4 pages of
// octocat/Hello-World#1 comments: 3.5 s), so 8 pages (up to ~800 comments) take ~7 s and leave room for
// slower links and the reads beside it. Eight calls per open is nothing against GitHub's 5,000 an hour.
export const THREAD_PAGES = 8
// pullRequest() reads the reviews (for the verdicts) beside threads() in the same pr.get. Through gh a page is
// about 0.9 s and threads() takes up to 8 of them (~7 s), so the review pages must not be the longer chain:
// the pull request plus 4 sequential review pages is ~4.5 s. octocat/Hello-World#1 has 16 pages of reviews,
// which, read without a bound, took its whole pr.get to 17.6 s.
export const REVIEW_PAGES = 4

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
const login = (user: any): string => str(user?.login) || 'ghost'

const VERDICTS: Record<string, Verdict> = { APPROVED: 'approved', CHANGES_REQUESTED: 'changes_requested', DISMISSED: 'none' }
const STATUSES: Record<string, ChangedFile['status']> = { added: 'added', copied: 'added', removed: 'deleted', renamed: 'renamed' }

const COMMENT_FIELDS = 'databaseId author{login} body createdAt url commit{oid} originalCommit{oid}'
const THREADS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$cursor:String){
  repository(owner:$owner,name:$name){pullRequest(number:$number){baseRefOid comments{totalCount}
    reviewThreads(first:100,after:$cursor){pageInfo{hasNextPage endCursor}
      nodes{id isResolved isOutdated path line originalLine diffSide
        comments(first:100){pageInfo{hasNextPage endCursor}nodes{${COMMENT_FIELDS}}}}}}}}`
const MORE_COMMENTS_QUERY = `query($id:ID!,$cursor:String){node(id:$id){...on PullRequestReviewThread{
  comments(first:100,after:$cursor){pageInfo{hasNextPage endCursor}nodes{${COMMENT_FIELDS}}}}}}`

// A `Link: <…>; rel="next"` URL, as a path on the API. Any other origin is refused.
export function nextPath(link: string | undefined): string | null {
  const match = /<([^>]+)>;\s*rel="next"/.exec(link ?? '')
  if (!match) return null
  if (!match[1]!.startsWith(`${API}/`)) throw new HostError('refused: a next page on another origin')
  return match[1]!.slice(API.length)
}

export const github: MakeAdapter = (transport: Transport): HostAdapter => {
  async function send(request: Request): Promise<{ json: any; link?: string }> {
    const response = await transport(request)
    if (response.status < 200 || response.status > 299) {
      const wait = Number(response.headers['retry-after'])
      const retryAfter = (response.status === 429 || response.status === 403) && Number.isFinite(wait) && wait >= 0 ? wait : undefined
      throw new HostError(`GitHub ${request.method} ${request.path.split('?')[0]} answered ${response.status}`, response.status, retryAfter)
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

    async pullRequest(ref): Promise<PullRequest> {
      const path = prPath(ref)
      const pr = await get(path)
      // Oldest first, as GitHub lists them: the first page, then at most REVIEW_PAGES - 1 of the newest, so
      // each reviewer's latest verdict is read and only a gap in the middle is skipped.
      const first = await send({ method: 'GET', path: `${path}/reviews?per_page=100` })
      if (!Array.isArray(first.json)) throw new HostError('GitHub: a list that is not a list')
      const last = Math.min(Number(/<[^>]*[?&]page=(\d+)[^>]*>;\s*rel="last"/.exec(first.link ?? '')?.[1] ?? 1), 100_000)
      const from = Math.max(2, last - REVIEW_PAGES + 2)
      const reviews = [...first.json]
      for (let page = from; page <= last; page++) {
        const { json } = await send({ method: 'GET', path: `${path}/reviews?per_page=100&page=${page}` })
        if (!Array.isArray(json)) throw new HostError('GitHub: a list that is not a list')
        reviews.push(...json)
      }
      const verdicts = new Map<string, Verdict>()
      for (const r of reviews) {
        const verdict = VERDICTS[str(r?.state)]
        if (verdict) verdicts.set(login(r.user), verdict)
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
        size: { files: num(pr.changed_files), additions: num(pr.additions), deletions: num(pr.deletions) },
        ...(from > 2 ? { olderReviewsNotRead: true as const } : {})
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
      // Pull-request-level comments and review bodies: one thread each, with no anchor.
      for (const c of issues.items) {
        threads.push({ id: `issuecomment-${c.id}`, outdated: false, resolved: false, comments: [toComment(c, c.id)] })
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

    awaitingMyReview: notBuilt,
    editComment: notBuilt,
    approve: notBuilt,
    requestChanges: notBuilt,
    context: notBuilt
  }
}
