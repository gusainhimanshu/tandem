// The Bitbucket Cloud adapter (task 12). Calls are the ones docs/domain.md names. A person is their account_id
// everywhere (me, a comment's author, a reviewer): nicknames are neither unique nor fixed.
import type { Json } from '../core/deps.ts'
import type { Anchor, ChangedFile, Comment, PullRequest, PullRequestRef, Repo, Row, Verdict } from '../core/model.ts'
import type { HostAdapter, MakeAdapter } from './adapter.ts'
import { CONTEXT } from './github.ts'
import { HostError, type Request, type Transport } from './transport.ts'

const API = 'https://api.bitbucket.org/2.0'
// Each bound is in sequential calls: pr.get must answer in 30 s, and Bitbucket allows 1,000 calls an hour.
export const FILE_PAGES = 20 // of 100 files
export const COMMENT_PAGES = 8 // of 100 comments
// Bitbucket answers 555 only after its own long wait; a diff that takes longer than this is "not shown" as well.
export const DIFF_MS = 15_000
// A comment nobody edited has updated_on a few milliseconds after created_on (16 in Bitbucket's own example).
const UNEDITED_MS = 100

const WORKSPACE_REPO = /^[A-Za-z0-9_-]+\/[A-Za-z0-9._-]+$/
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const UUID = /^\{[0-9a-fA-F-]{36}\}$/

function repoPath(repo: Repo): string {
  const name = repo.path.split('/')[1]
  if (repo.kind !== 'bitbucket' || repo.host !== 'bitbucket.org' || !WORKSPACE_REPO.test(repo.path) || name === '.' || name === '..')
    throw new HostError('refused: not a Bitbucket repository')
  return `/repositories/${repo.path}`
}

function prPath(ref: PullRequestRef): string {
  if (!Number.isSafeInteger(ref.number) || ref.number <= 0) throw new HostError('refused: not a pull request number')
  return `${repoPath(ref)}/pullrequests/${ref.number}`
}

const str = (x: unknown): string => (typeof x === 'string' ? x : '')
const num = (x: unknown): number => (typeof x === 'number' && Number.isFinite(x) ? x : 0)
const who = (user: any): string => str(user?.account_id) || str(user?.uuid) || 'ghost' // a workspace account has no account_id
const cut = (text: string, max: number): string => Buffer.from(text).subarray(0, Math.max(0, max)).toString('utf8').replace(/\uFFFD$/, '')
const body = (text: string): Json => ({ content: { raw: text } })

const VERDICTS: Record<string, Verdict> = { approved: 'approved', changes_requested: 'changes_requested' }
const STATUSES: Record<string, ChangedFile['status']> = { added: 'added', removed: 'deleted', renamed: 'renamed' }

// Bitbucket's own words for a refusal, on one line, at most 300 characters.
function refusal(text: string): string {
  try {
    const words = str(JSON.parse(text)?.error?.message).replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 300)
    return words ? `: ${words}` : ''
  } catch {
    return ''
  }
}

// One git diff of every file, as each file's hunks by its path as the diff writes it (diffstat's escaped_path).
// Split at \n only: a file's own line always starts with ' ', '+', '-' or '\', so none can pass for a header, but
// a lone \r or U+2028 inside one would count as a line start to a regex's ^.
// Two sections for one path (a file that became a link) have no single patch: null, not shown.
function patches(diff: string): Map<string, string | null> {
  const out = new Map<string, string | null>()
  for (const section of diff.split(/\n(?=diff --git )/)) {
    const at = section.indexOf('\n@@ ')
    if (at < 0) continue // binary, or no changed lines: no patch
    const header = section.slice(0, at).split('\n')
    const name = (mark: string) => unquote((header.find((l) => l.startsWith(`${mark} `)) ?? '').slice(4).replace(/\t$/, ''))
    const path = name('+++') === '/dev/null' ? name('---') : name('+++')
    const key = path.slice(2) // a/ or b/
    out.set(key, out.has(key) ? null : section.slice(at + 1).replace(/\n$/, ''))
  }
  return out
}
const unquote = (path: string): string => path.replace(/^"(.*)"$/, '$1')

export const bitbucket: MakeAdapter = (transport: Transport): HostAdapter => {
  async function send(request: Request): Promise<string> {
    const response = await transport(request)
    const { status } = response
    if (status < 200 || status > 299) {
      const wait = Number(response.headers['retry-after'] ?? NaN)
      const words = [400, 403, 409, 422].includes(status) ? refusal(response.body) : ''
      throw new HostError(`Bitbucket ${request.method} ${request.path.split('?')[0]} answered ${status}${words}`, status, status !== 429 ? undefined : wait >= 0 ? wait : 60)
    }
    return response.body
  }

  async function json(request: Request): Promise<any> {
    const text = await send(request)
    try {
      return text === '' ? null : JSON.parse(text)
    } catch {
      throw new HostError(`Bitbucket ${request.method} ${request.path.split('?')[0]} answered with no JSON`)
    }
  }
  const get = (path: string) => json({ method: 'GET', path })

  // At most `max` pages of a list; done: false when there are more.
  async function pages(first: string, max: number): Promise<{ items: any[]; done: boolean }> {
    const items: any[] = []
    let path = first
    for (let page = 1; ; page++) {
      const answer = await get(path)
      if (!Array.isArray(answer?.values)) throw new HostError('Bitbucket: a list that is not a list')
      items.push(...answer.values)
      const next = str(answer.next)
      if (!next) return { items, done: true }
      if (!next.startsWith(`${API}/`)) throw new HostError('refused: a next page on another origin')
      if (page >= max) return { items, done: false }
      path = next.slice(API.length)
    }
  }

  const orNone = async <T>(read: Promise<T>): Promise<T | null> =>
    read.catch((error) => {
      // 404: there is none. 3xx: the file is kept in LFS, on an origin the token never goes to.
      if (error instanceof HostError && (error.status === 404 || (error.status >= 300 && error.status < 400))) return null
      throw error
    })

  // A pull request names its commits by 12 characters; a verdict and a summary need the whole SHA. The head is looked
  // for in the pull request's own commits, which a fork's head is in, then in the target repository.
  async function whole(repo: Repo, hash: string, commits?: string): Promise<string> {
    if (hash === '' || SHA.test(hash)) return hash // '' = Bitbucket no longer knows it: nothing can be posted at it
    if (!/^[0-9a-f]{7,63}$/.test(hash)) throw new HostError('Bitbucket: a commit that is not a commit')
    const listed = commits ? ((await orNone(get(`${commits}/commits?pagelen=100&fields=values.hash`)))?.values ?? []) : []
    const found = new Set<string>(listed.map((c: any) => str(c?.hash)).filter((h: string) => SHA.test(h) && h.startsWith(hash)))
    if (found.size === 0) found.add(str((await get(`${repoPath(repo)}/commit/${hash}?fields=hash`))?.hash))
    const [sha] = found
    if (found.size !== 1 || !SHA.test(sha!) || !sha!.startsWith(hash)) throw new HostError(`Bitbucket: no single commit ${hash}`)
    return sha!
  }
  const head = (ref: PullRequestRef, pr: any) => whole(ref, str(pr?.source?.commit?.hash), prPath(ref))

  // No comment or verdict can name a commit here, so the head is read again right before each.
  async function stillAt(ref: PullRequestRef, headSha: string): Promise<void> {
    if (!SHA.test(headSha)) throw new HostError('refused: not a commit SHA')
    if ((await head(ref, await get(prPath(ref)))) !== headSha) throw new HostError('refused: the pull request changed since it was read. Read it again.')
  }

  const toComment = (c: any): Comment => {
    const comment: Comment = { id: String(c?.id), login: who(c?.user), body: str(c?.content?.raw), createdAt: str(c?.created_on), url: str(c?.links?.html?.href) }
    // Bitbucket says when a comment last changed, not who changed it: only one that never changed is known to be its author's alone.
    const changed = Date.parse(str(c?.updated_on)) - Date.parse(str(c?.created_on))
    if (comment.body.includes('tandem:v1 summary') && changed >= 0 && changed < UNEDITED_MS) comment.editedByOther = false
    return comment
  }

  // A verdict carries no text here: what is said with it is a comment of its own, posted after the verdict so that a
  // refused verdict leaves none behind.
  async function verdict(ref: PullRequestRef, headSha: string, call: 'approve' | 'request-changes', done: string, text?: string): Promise<void> {
    await stillAt(ref, headSha)
    await send({ method: 'POST', path: `${prPath(ref)}/${call}` })
    if (!text) return
    await send({ method: 'POST', path: `${prPath(ref)}/comments`, body: body(text) }).catch((error) => {
      throw new HostError(`${done}, but the comment that goes with it was not posted: ${error instanceof HostError ? error.message : 'error'}`, (error as HostError).status)
    })
  }

  return {
    async me() {
      const user = await get('/user')
      const id = who(user)
      if (id === 'ghost') throw new HostError('Bitbucket /user gave no account')
      return id
    },

    async pullRequestForBranch(repo, branch, headSha) {
      if (typeof branch !== 'string' || branch === '' || /[\x00-\x20\x7f"\\]/.test(branch)) throw new HostError('refused: not a branch name')
      const q = encodeURIComponent(`source.branch.name="${branch}" AND state="OPEN"`)
      const { items } = await pages(`${repoPath(repo)}/pullrequests?q=${q}&pagelen=50`, 2)
      // shortcut: a fork's branch is looked up in the fork itself, not its parent, as on GitHub; a fork's branch of the same name is not this one.
      const own = items.filter((p) => !fromFork(p) && Number.isSafeInteger(p?.id))
      // The one whose head is what was pushed; failing that, the only one there is (see github.ts: automatic runs check the head themselves).
      const pick = own.find((p) => str(p.source?.commit?.hash).length >= 12 && headSha.startsWith(p.source.commit.hash)) ?? (own.length === 1 ? own[0] : undefined)
      return pick ? { kind: 'bitbucket', host: 'bitbucket.org', path: repo.path, number: pick.id } : null
    },

    async pullRequest(ref): Promise<PullRequest> {
      const pr = await get(prPath(ref))
      const [headSha, baseSha, stat] = await Promise.all([
        head(ref, pr),
        whole(ref, str(pr?.destination?.commit?.hash)),
        pages(`${prPath(ref)}/diffstat?pagelen=100`, FILE_PAGES) // Bitbucket gives no size; cut short, files() says so
      ])
      const verdicts = new Map<string, Verdict>()
      for (const p of Array.isArray(pr.participants) ? pr.participants : []) {
        const given = VERDICTS[str(p?.state)]
        if (given) verdicts.set(who(p.user), given)
      }
      for (const u of Array.isArray(pr.reviewers) ? pr.reviewers : []) if (!verdicts.has(who(u))) verdicts.set(who(u), 'none')
      return {
        ref: { kind: 'bitbucket', host: 'bitbucket.org', path: ref.path, number: ref.number },
        url: str(pr.links?.html?.href),
        title: str(pr.title),
        body: str(pr.summary?.raw) || str(pr.description),
        author: who(pr.author),
        state: pr.state === 'OPEN' ? 'open' : pr.state === 'MERGED' ? 'merged' : 'closed',
        draft: pr.draft === true,
        fromFork: fromFork(pr),
        head: { sha: headSha, branch: str(pr.source?.branch?.name) },
        base: { sha: baseSha, branch: str(pr.destination?.branch?.name) },
        reviewers: [...verdicts].map(([login, verdict]) => ({ login, verdict })),
        size: {
          files: stat.items.length,
          additions: stat.items.reduce((n, f) => n + num(f?.lines_added), 0),
          deletions: stat.items.reduce((n, f) => n + num(f?.lines_removed), 0)
        }
      }
    },

    // The list from diffstat, each file's lines from the one diff Bitbucket gives. A diff too large (555) or too slow leaves
    // every file without a patch: "not shown".
    // shortcut: no second try file by file (?path=); add it if such pull requests turn up.
    async files(ref) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const tooSlow = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), DIFF_MS)))
      const diff = send({ method: 'GET', path: `${prPath(ref)}/diff` }).catch((error) => {
        if (error instanceof HostError && error.status === 555) return null
        throw error
      })
      const [list, text] = await Promise.all([pages(`${prPath(ref)}/diffstat?pagelen=100`, FILE_PAGES), Promise.race([diff, tooSlow])]).finally(() => clearTimeout(timer))
      const shown = patches(text ?? '')
      const files = list.items.map((f): ChangedFile => {
        const at = f?.new ?? f?.old
        const file: ChangedFile = { path: str(at?.path), status: STATUSES[str(f?.status)] ?? 'modified', additions: num(f?.lines_added), deletions: num(f?.lines_removed) }
        if (file.status === 'renamed' && f.old?.path) file.oldPath = str(f.old.path)
        const patch = shown.get(unquote(str(at?.escaped_path) || file.path))
        if (typeof patch === 'string') file.patch = patch
        return file
      })
      return { files, complete: list.done }
    },

    // One flat list, oldest first, replies included: line threads, then pull-request-level comments. Cut short, how many
    // are left is not known (the total counts deleted comments and drafts).
    async threads(ref) {
      const { items, done } = await pages(`${prPath(ref)}/comments?pagelen=100`, COMMENT_PAGES)
      const byId = new Map<number, any>(items.map((c) => [c?.id, c]))
      const groups = new Map<any, any[]>()
      for (const c of items) {
        let root = c
        for (let up; (up = byId.get(root?.parent?.id)) && up.id < root.id; ) root = up // a reply is newer than what it answers: no loop
        const group = groups.get(root) ?? []
        groups.set(root, group)
        if (c?.deleted !== true && c?.pending !== true) group.push(c) // your own unpublished draft is not something posted
      }
      const roots = [...groups].filter(([, comments]) => comments.length > 0)
      const onLine = (c: any) => Number.isSafeInteger(c?.inline?.to ?? c?.inline?.from)
      const pr = roots.some(([c]) => onLine(c)) ? await get(prPath(ref)) : null
      const [headSha, baseSha] = pr ? await Promise.all([head(ref, pr), whole(ref, str(pr.destination?.commit?.hash))]) : ['', '']
      const threads = roots.map(([c, comments]) => {
        const thread = { id: String(c.id), outdated: false, resolved: typeof c.resolution === 'object' && c.resolution !== null, comments: comments.map(toComment) }
        if (!onLine(c)) return thread // shortcut: a file-level comment has no anchor, as on GitHub
        // The commits it was written against are only in its link to the code (head first), and "outdated" is missing from
        // Bitbucket's schema. With neither, it is not claimed to be on this head.
        const written = /([0-9a-f]{12,64})(?:\.\.|%0D)[0-9a-f]{12,64}/i.exec(str(c.links?.code?.href))?.[1] ?? ''
        const here = written !== '' && headSha.startsWith(written)
        const outdated = typeof c.inline.outdated === 'boolean' ? c.inline.outdated : !here
        const { to, from } = c.inline
        const anchor: Anchor = {
          path: str(c.inline.path),
          ...(Number.isSafeInteger(to) ? { side: 'new', newLine: to } : { side: 'old', oldLine: from }),
          headSha: here || !outdated ? headSha : written,
          baseSha // the base now: not kept per comment
        }
        return { ...thread, outdated, anchor }
      })
      return { threads: [...threads.filter((t) => 'anchor' in t), ...threads.filter((t) => !('anchor' in t))], more: done ? 0 : null }
    },

    async comment(ref, anchor, text) {
      const path = `${prPath(ref)}/comments`
      if (typeof text !== 'string' || text.trim() === '') throw new HostError('refused: an empty comment')
      if (anchor === null) return toComment(await json({ method: 'POST', path, body: body(text) }))
      const line = anchor.side === 'new' ? anchor.newLine : anchor.oldLine
      if (!Number.isSafeInteger(line) || line! <= 0) throw new HostError('refused: not a line number')
      if (typeof anchor.path !== 'string' || anchor.path === '' || /[\x00-\x1f]/.test(anchor.path)) throw new HostError('refused: not a file path')
      await stillAt(ref, anchor.headSha)
      // One address takes both kinds of comment. The query asks for the line in the answer; the contract suite, which
      // answers by address alone, tells the two apart by it.
      return toComment(await json({ method: 'POST', path: `${path}?fields=%2Binline`, body: { content: { raw: text }, inline: { path: anchor.path, [anchor.side === 'new' ? 'to' : 'from']: line! } } }))
    },

    async editComment(ref, id, text) {
      if (!/^\d{1,20}$/.test(id)) throw new HostError('refused: not a comment id')
      if (typeof text !== 'string' || text.trim() === '') throw new HostError('refused: an empty comment')
      await send({ method: 'PUT', path: `${prPath(ref)}/comments/${id}`, body: body(text) })
    },

    approve: (ref, headSha, note) => verdict(ref, headSha, 'approve', 'Approved', note),

    async requestChanges(ref, headSha, text) {
      if (typeof text !== 'string' || text.trim() === '') throw new HostError('refused: asking for changes needs text')
      await verdict(ref, headSha, 'request-changes', 'Changes were asked for', text)
    },

    // README and docs/*.md at the target branch's commit, so a pull request cannot rewrite its own context. Bitbucket has
    // no linked issues (its issue API is gone); a Jira key, if any, is in the title the agent already has.
    async context(ref) {
      const commit = str((await get(prPath(ref)))?.destination?.commit?.hash)
      if (!/^[0-9a-f]{7,64}$/.test(commit)) throw new HostError('Bitbucket: no target commit')
      const src = `${repoPath(ref)}/src/${commit}/`
      const list = async (dir: string): Promise<string[]> =>
        ((await orNone(pages(`${src}${dir}?pagelen=100`, 3)))?.items ?? []).filter((f) => f?.type === 'commit_file').map((f) => str(f.path))
      const text = async (path: string, max: number) => cut((await orNone(send({ method: 'GET', path: src + path.split('/').map(encodeURIComponent).join('/') }))) ?? '', max)
      const [root, folder, merged] = await Promise.all([
        list(''),
        list('docs/'),
        pages(`${repoPath(ref)}/pullrequests?state=MERGED&sort=-updated_on&pagelen=${CONTEXT.MERGED}&fields=values.id,values.title`, 1)
      ])
      const name = root.find((p) => /^readme\.(md|markdown)$/i.test(p)) ?? root.find((p) => /^readme(\.\w+)?$/i.test(p))
      const readme = name ? await text(name, CONTEXT.README) : ''
      let left = CONTEXT.ALL - Buffer.byteLength(readme)
      const docs: { path: string; text: string }[] = []
      for (const path of folder.filter((p) => /^docs\/[^/]+\.md$/i.test(p)).slice(0, CONTEXT.DOCS)) {
        if (left <= 0) break
        const doc = await text(path, left)
        left -= Buffer.byteLength(doc)
        docs.push({ path, text: doc })
      }
      return { readme, docs, merged: merged.items.filter((p) => Number.isSafeInteger(p?.id)).map((p) => ({ number: p.id, title: str(p.title) })), issues: [] }
    },

    // Bitbucket has no list across repositories: one call for each one open in Orca. A reviewer stays listed after a
    // verdict, so a pull request with mine is left out. A repository that could not be read makes the list incomplete.
    async awaitingMyReview(repos) {
      if (repos.length === 0) return { rows: [], complete: true }
      const me = await get('/user')
      const uuid = str(me?.uuid)
      if (!UUID.test(uuid)) throw new HostError('Bitbucket /user gave no account')
      const q = encodeURIComponent(`state="OPEN" AND reviewers.uuid="${uuid}" AND author.uuid!="${uuid}"`)
      const lists = await Promise.allSettled(
        repos.map(async (repo) => {
          const { items, done } = await pages(`${repoPath(repo)}/pullrequests?q=${q}&sort=-updated_on&pagelen=50&fields=%2Bvalues.participants`, 1)
          const waiting = items.filter((p) => Number.isSafeInteger(p?.id) && !(Array.isArray(p.participants) ? p.participants : []).some((x: any) => x?.user?.uuid === uuid && VERDICTS[str(x.state)]))
          return { done, rows: waiting.map((p): Row => ({ ref: { kind: 'bitbucket', host: 'bitbucket.org', path: repo.path, number: p.id }, title: str(p.title), updatedAt: Date.parse(str(p.updated_on)) || 0 })) }
        })
      )
      const read = lists.flatMap((l) => (l.status === 'fulfilled' ? [l.value] : []))
      if (read.length === 0) throw (lists[0] as PromiseRejectedResult).reason // nothing read at all: the caller says why
      return { rows: read.flatMap((l) => l.rows), complete: read.length === lists.length && read.every((l) => l.done) }
    }
  }
}

// The source repository differs from the target, or is missing or unnamed (a deleted or private fork).
function fromFork(pr: any): boolean {
  const name = (end: any) => str(end?.repository?.full_name).toLowerCase()
  return name(pr?.source) === '' || name(pr?.source) !== name(pr?.destination)
}
