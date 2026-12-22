// The Bitbucket Cloud adapter (task 12). Calls are the ones docs/domain.md names. A person is their account_id
// everywhere (me, a comment's author, a reviewer): nicknames are neither unique nor fixed.
import type { Json } from '../core/deps.ts'
import type { Anchor, ChangedFile, Checks, Comment, Conflicts, PullRequest, PullRequestRef, Repo, Row, Verdict } from '../core/model.ts'
import { countChecks, ownWords, type HostAdapter, type MakeAdapter, type OpenPull } from './adapter.ts'
import { CONTEXT } from './github.ts'
import { HostError, type Request, type Transport } from './transport.ts'

const API = 'https://api.bitbucket.org/2.0'
// Each bound is in sequential calls: pr.get must answer in 30 s, and Bitbucket allows 1,000 calls an hour.
export const FILE_PAGES = 20 // of 100 files
export const COMMENT_PAGES = 8 // of 100 comments
// Bitbucket answers 555 only after its own long wait; a diff that takes longer than this counts as one.
// pr.get reads the pull request, its files, and the pull request again, each up to this long, and must answer in 30 s.
export const DIFF_MS = 8_000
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
const body = (text: string): Json => ({ content: { raw: hosted(text, true) } })

// What Bitbucket's renderer does with a body marker.ts built (seen live, 15 Dec 2026), undone when the body is read back:
// - It does not know \\& \\< \\~ as escapes: the backslash shows, and \\<a@b.com> is still a link. Sent as entities.
// - "Apply suggestion" commits the text as rendered: tabs as spaces, no blank line at either end, no deletion (an empty
//   suggestion commits a blank line), control characters lost. Such a suggestion is sent as plain code, with no button and
//   a line that says so; a deletion as a line alone. Their backticks are unescaped, which the agent's never are.
// A person's body never ends in Tandem's marker and is left alone. In the rest every backtick and & of the agent's is
// escaped, so a line that starts with three backticks is Tandem's fence, and an entity is one written here.
const NO_BUTTON = '`suggestion`: no Apply button, because Bitbucket would change this text while applying it. Copy it by hand.'
const DELETE_LINE = '`suggestion`: delete this line.'
const ENTITIES: Record<string, string> = { '\\&': '&amp;', '\\<': '&lt;', '\\~': '&#126;' }
const ESCAPES = Object.fromEntries(Object.entries(ENTITIES).map(([escape, entity]) => [entity, escape]))
function hosted(text: string, send: boolean): string {
  const lines = text.split('\n')
  if (!/^\[\/\/\]: # \(tandem:v1 .*\)\s*$/.test(text.trimEnd().split('\n').at(-1)!)) return text
  for (let i = 0; i < lines.length; i++) {
    if (!send && lines[i] === DELETE_LINE) {
      lines.splice(i++, 1, '```suggestion', '```')
      continue
    }
    const [, ticks, info] = /^(`{3,})(\w*)$/.exec(lines[i]!) ?? []
    const end = ticks ? lines.indexOf(ticks, i + 1) : -1
    if (end < 0) {
      lines[i] = send ? lines[i]!.replace(/\\./g, (escape) => ENTITIES[escape] ?? escape) : lines[i]!.replace(/&(?:amp|lt|#126);/g, (entity) => ESCAPES[entity]!)
      continue
    }
    if (send && info === 'suggestion' && end === i + 1) {
      lines.splice(i, 2, DELETE_LINE)
      continue
    }
    if (send && info === 'suggestion' && !appliesAsWritten(lines.slice(i + 1, end))) {
      lines[i] = `${ticks}suggested`
      lines.splice(end + 1, 0, '', NO_BUTTON)
    }
    if (!send && info === 'suggested') {
      lines[i] = `${ticks}suggestion`
      if (lines[end + 2] === NO_BUTTON) lines.splice(end + 1, 2)
    }
    i = end
  }
  return lines.join('\n')
}
function appliesAsWritten(code: string[]): boolean {
  const blank = (line: string) => line.trim() === ''
  if (/[\x00-\x09\x0b-\x1f\x7f\uFEFF]/.test(code.join('\n'))) return false
  return code.length === 1 ? code[0] === '' || !blank(code[0]!) : !blank(code[0]!) && !blank(code.at(-1)!)
}

const VERDICTS: Record<string, Verdict> = { approved: 'approved', changes_requested: 'changes_requested' }
const STATUSES: Record<string, ChangedFile['status']> = { added: 'added', removed: 'deleted', renamed: 'renamed' }

// A target branch's merge strategies, in the bar's words. One Tandem has no words for is not offered.
const STRATEGIES: Record<string, string> = {
  merge_commit: 'a merge commit',
  squash: 'one squashed commit',
  fast_forward: 'a fast-forward',
  squash_fast_forward: 'one squashed commit, fast-forwarded',
  rebase_fast_forward: 'a rebase, fast-forwarded',
  rebase_merge: 'a rebase, then a merge commit'
}
export const STATUS_PAGES = 2 // of 100 build statuses

// Bitbucket's own words for a refusal, on one line, at most 300 characters.
function refusal(text: string, status: number): string {
  try {
    const words = str(JSON.parse(text)?.error?.message).replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 300)
    return ownWords(status, words) ? `: ${words}` : ''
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
      const words = status >= 400 && status < 500 ? refusal(response.body, status) : ''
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

  // null when Bitbucket times out computing it (555) or takes longer than DIFF_MS.
  async function inTime<T>(read: Promise<T>): Promise<T | null> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const tooSlow = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), DIFF_MS)))
    const answer = read.catch((error) => {
      if (error instanceof HostError && error.status === 555) return null
      throw error
    })
    return Promise.race([answer, tooSlow]).finally(() => clearTimeout(timer))
  }

  // A pull request names its commits by 12 characters; a verdict and a summary need the whole SHA. The head is looked
  // for in the pull request's own commits, which a fork's head is in, then in the target repository. '' = Bitbucket has it
  // in neither (a deleted fork: 404 on its commits): the pull request can be read, and nothing can be posted at its head.
  async function whole(repo: Repo, hash: string, commits?: string): Promise<string> {
    if (hash === '' || SHA.test(hash)) return hash
    if (!/^[0-9a-f]{7,63}$/.test(hash)) throw new HostError('Bitbucket: a commit that is not a commit')
    const listed = commits ? ((await orNone(get(`${commits}/commits?pagelen=100&fields=values.hash`)))?.values ?? []) : []
    const found = new Set<string>(listed.map((c: any) => str(c?.hash)).filter((h: string) => SHA.test(h) && h.startsWith(hash)))
    if (found.size === 0) {
      const commit = await orNone(get(`${repoPath(repo)}/commit/${hash}?fields=hash`))
      if (commit === null && listed.length === 0) return ''
      found.add(str(commit?.hash))
    }
    const [sha] = found
    if (found.size !== 1 || !SHA.test(sha!) || !sha!.startsWith(hash)) throw new HostError(`Bitbucket: no single commit ${hash}`)
    return sha!
  }
  const head = (ref: PullRequestRef, pr: any) => whole(ref, str(pr?.source?.commit?.hash), prPath(ref))

  // No comment or verdict can name a commit here, so the head is read again right before each. The pull request is read
  // last: first that the short name it will give can only mean headSha, then that it still gives it.
  async function stillAt(ref: PullRequestRef, headSha: string): Promise<void> {
    if (!SHA.test(headSha)) throw new HostError('refused: not a commit SHA')
    const only = (await whole(ref, headSha.slice(0, 12), prPath(ref))) === headSha
    const now = only ? str((await get(prPath(ref)))?.source?.commit?.hash) : ''
    if (now.length < 12 || !headSha.startsWith(now)) throw new HostError('refused: the pull request changed since it was read. Read it again.')
  }

  // Bitbucket's git check among its merge checks, worked out while it answers: no second read. The whole answer fails (500)
  // when the workspace's own merge checks cannot be read, and the git check is UNKNOWN when it ran out of time.
  async function conflictsOf(ref: PullRequestRef): Promise<Conflicts> {
    try {
      const answer = await inTime(get(`${prPath(ref)}/mergeability/checks`))
      if (answer === null) return { problem: 'Bitbucket did not answer in time.' }
      const git = (Array.isArray(answer.values) ? answer.values : []).find((c: any) => c?.type === 'git_mergeability_check')
      if (git?.reason === 'conflicts') return 'conflicts'
      if (git?.reason === 'clean') return 'none'
      if (git?.reason === 'merge_impossible') return { problem: 'Bitbucket says a merge is not possible, and not why.' }
      return git?.status === 'PENDING' ? 'not_yet' : { problem: 'Bitbucket could not work it out.' }
    } catch (error) {
      return { problem: error instanceof HostError ? error.message : 'Bitbucket gave no reason.' }
    }
  }

  const toComment = (c: any): Comment => {
    const comment: Comment = { id: String(c?.id), login: who(c?.user), body: hosted(str(c?.content?.raw), false), createdAt: str(c?.created_on), url: str(c?.links?.html?.href) }
    // Bitbucket says when a comment last changed, not who changed it: only one that never changed is known to be its author's alone.
    const changed = Date.parse(str(c?.updated_on)) - Date.parse(str(c?.created_on))
    if (comment.body.includes('tandem:v1 summary') && changed >= 0 && changed < UNEDITED_MS) comment.editedByOther = false
    return comment
  }

  // A verdict carries no text here: what is said with it is a comment of its own, posted after the verdict so that a
  // refused verdict leaves none behind. An approval whose comment fails is taken back: the comment is the only record
  // that an agent gave it. A change request stands: only a person gives one, and is told.
  async function verdict(ref: PullRequestRef, headSha: string, call: 'approve' | 'request-changes', text?: string): Promise<void> {
    await stillAt(ref, headSha)
    await send({ method: 'POST', path: `${prPath(ref)}/${call}` })
    if (!text) return
    await send({ method: 'POST', path: `${prPath(ref)}/comments`, body: body(text) }).catch(async (error) => {
      const undone = call === 'approve' && (await send({ method: 'DELETE', path: `${prPath(ref)}/approve` }).then(() => true, () => false))
      const state = undone ? 'Not approved: the approval was taken back, because' : call === 'approve' ? 'The approval STANDS on Bitbucket with no record of who gave it and could not be taken back:' : 'Changes were asked for, but'
      throw new HostError(`${state} the comment that goes with it was not posted: ${error instanceof HostError ? error.message : 'error'}`, error?.status, error?.retryAfter)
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

    // A name with a quote or a backslash in it would change the question: it is left out, and refused when asked alone.
    async pullRequestsForBranches(repo, branches) {
      const out = new Map<string, OpenPull[]>(branches.filter((b) => !/[\x00-\x20\x7f"\\]/.test(b)).map((b) => [b, []]))
      if (out.size === 0) return out
      const q = encodeURIComponent(`state="OPEN" AND source.branch.name IN (${[...out.keys()].map((b) => `"${b}"`).join(',')})`)
      const { items, done } = await pages(`${repoPath(repo)}/pullrequests?q=${q}&pagelen=50`, 2)
      if (!done) return new Map()
      for (const p of items) {
        if (fromFork(p) || !Number.isSafeInteger(p?.id)) continue
        out.get(str(p.source?.branch?.name))?.push({ headSha: str(p.source?.commit?.hash), ref: { kind: 'bitbucket', host: 'bitbucket.org', path: repo.path, number: p.id }, title: str(p.title), updatedAt: Date.parse(str(p.updated_on)) || 0 })
      }
      return out
    },

    async pullRequest(ref): Promise<PullRequest> {
      const pr = await get(prPath(ref))
      const [headSha, baseSha, stat] = await Promise.all([
        head(ref, pr),
        whole(ref, str(pr?.destination?.commit?.hash)),
        // Bitbucket gives no size, and a verdict must not wait for one: none when it was cut short, too large or gone.
        orNone(inTime(pages(`${prPath(ref)}/diffstat?pagelen=100`, FILE_PAGES)))
      ])
      const sized = stat?.done ? stat.items : null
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
        ...(sized && {
          size: {
            files: sized.length,
            additions: sized.reduce((n, f) => n + num(f?.lines_added), 0),
            deletions: sized.reduce((n, f) => n + num(f?.lines_removed), 0)
          }
        })
      }
    },

    // The list from diffstat, each file's lines from the one diff Bitbucket gives. A diff too large (555) or too slow leaves
    // every file without a patch: "not shown".
    // shortcut: no second try file by file (?path=); add it if such pull requests turn up.
    // No list is an error, not an empty one: the tab reads an empty list as "changes no files", complete or not.
    async files(ref) {
      const [list, text] = await Promise.all([inTime(pages(`${prPath(ref)}/diffstat?pagelen=100`, FILE_PAGES)), inTime(send({ method: 'GET', path: `${prPath(ref)}/diff` }))])
      if (!list) throw new HostError('Bitbucket could not list the changed files in time (555): the pull request is too large. Open it on the host.', 555)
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
      const sent = body(text) as { content: { raw: string } }
      const comment = toComment(await json({ method: 'POST', path: `${path}?fields=%2Binline`, body: { ...sent, inline: { path: anchor.path, [anchor.side === 'new' ? 'to' : 'from']: line! } } }))
      const added = (line: string) => sent.content.raw.split('\n').includes(line) && !text.split('\n').includes(line)
      if (added(NO_BUTTON) || added(DELETE_LINE)) comment.notice = 'Posted, but with no Apply button: Bitbucket would change this suggestion while applying it. A person has to make the change by hand.'
      return comment
    },

    async editComment(ref, id, text) {
      if (!/^\d{1,20}$/.test(id)) throw new HostError('refused: not a comment id')
      if (typeof text !== 'string' || text.trim() === '') throw new HostError('refused: an empty comment')
      await send({ method: 'PUT', path: `${prPath(ref)}/comments/${id}`, body: body(text) })
    },

    approve: (ref, headSha, note) => verdict(ref, headSha, 'approve', note),

    async requestChanges(ref, headSha, text) {
      if (typeof text !== 'string' || text.trim() === '') throw new HostError('refused: asking for changes needs text')
      await verdict(ref, headSha, 'request-changes', text)
    },

    // The target branch's strategies and its default, and the pull request's build statuses. A queue cannot be seen here.
    async merging(ref, pr) {
      const [branch, conflicts] = await Promise.all([get(`${repoPath(ref)}/refs/branches/${pr.base.branch.split('/').map(encodeURIComponent).join('/')}`), conflictsOf(ref)])
      const listed = Array.isArray(branch?.merge_strategies) ? branch.merge_strategies : []
      const ways = Object.keys(STRATEGIES).filter((id) => listed.includes(id)).map((id) => ({ id, words: STRATEGIES[id]! }))
      const suggested = str(branch?.default_merge_strategy)
      const checks: Checks = await pages(`${prPath(ref)}/statuses?pagelen=100`, STATUS_PAGES).then(
        ({ items, done }) => (done ? countChecks(items.map((s) => ({ state: s?.state }))) : { problem: `More than ${STATUS_PAGES * 100} build statuses: Tandem did not count them all.` }),
        (error) => ({ problem: error instanceof HostError ? error.message : 'Bitbucket gave no reason.' })
      )
      const off = ways.length === 0 ? `Bitbucket lists no way to merge into ${pr.base.branch} that Tandem knows. Merge on Bitbucket.` : undefined
      return { ways, ...(ways.some((w) => w.id === suggested) ? { suggested } : {}), checks, conflicts, ...(off ? { off } : {}) }
    },

    // The person's own list of repositories they were given access to in this workspace, which leaves out a public one they
    // were given none in. So "not listed" means they cannot write, but only when the whole answer was seen. The filter is
    // Bitbucket's "contains", which takes any letter case (an address may be typed in another one); the whole name is compared
    // here. A person outside the workspace gets a 403, as a token with too few scopes does: that says nothing, so it is thrown.
    async mayWrite(repo) {
      repoPath(repo)
      const q = encodeURIComponent(`repository.full_name~"${repo.path}"`)
      const { items, done } = await pages(`/user/workspaces/${repo.path.split('/')[0]}/permissions/repositories?q=${q}&pagelen=100`, 1)
      const mine = items.find((p) => str(p?.repository?.full_name).toLowerCase() === repo.path.toLowerCase())
      if (!mine && done) return false
      const permission = str(mine?.permission)
      if (!['admin', 'write', 'read', 'none'].includes(permission)) throw new HostError('Bitbucket did not say')
      return permission === 'admin' || permission === 'write'
    },

    // Bitbucket takes no commit: the answer names what it merged, by 12 characters, made whole where it can be. 202 (slow
    // or queued), 555 (its timeout) and no answer are "has not said". Nothing about the branch is sent.
    async merge(ref, headSha, way) {
      if (!SHA.test(headSha)) throw new HostError('refused: not a commit SHA')
      if (!Object.hasOwn(STRATEGIES, way)) throw new HostError('refused: not a way to merge on Bitbucket')
      // The merge takes no commit, so Tandem's own read is the only guard: the head is read as the last thing before the
      // call, and nothing else is awaited between them. What stays open is T16's Bitbucket window.
      await stillAt(ref, headSha)
      const response = await transport({ method: 'POST', path: `${prPath(ref)}/merge`, body: { merge_strategy: way } }).catch(() => null)
      // Sent: only a 4xx but 408 (a timeout: it may have merged), or 503 (Bitbucket could not check its queue, so it did not
      // merge), is a refusal.
      if (response !== null && ((response.status >= 400 && response.status < 500 && response.status !== 408) || response.status === 503)) {
        const words = refusal(response.body, response.status)
        throw new HostError(`Bitbucket answered ${response.status}${words}`, response.status) // no request path for the person
      }
      if (response === null || response.status < 200 || response.status > 299 || response.status === 202) return { outcome: 'pending' }
      let pr: any
      try {
        pr = JSON.parse(response.body)
      } catch {
        return { outcome: 'pending' }
      }
      if (pr?.state !== 'MERGED') return { outcome: 'pending' }
      const short = str(pr?.source?.commit?.hash)
      if (/^[0-9a-f]{7,64}$/.test(short) && headSha.startsWith(short)) return { outcome: 'merged', head: headSha }
      const head = await whole(ref, short, prPath(ref)).catch(() => short)
      return { outcome: 'merged', head: head || short || 'unknown' }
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
