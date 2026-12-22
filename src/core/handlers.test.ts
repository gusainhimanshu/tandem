// The worker's read and comment requests (src/handlers/pulls.ts, comments.ts) with a fake host.
// The review.open tests use a real git repository in a temporary folder.
import './temp.fixture.ts' // first: review-run folders and temp files go to a folder of the test's own, never this computer's
import assert from 'node:assert/strict'
import { execFileSync, execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { COMMENT_MS, createComments } from '../handlers/comments.ts'
import { createPulls, LIST_LIMITS, pointerName, register } from '../handlers/pulls.ts'
import type { HostAdapter } from '../hosts/adapter.ts'
import { bitbucket } from '../hosts/bitbucket.ts'
import { github } from '../hosts/github.ts'
import { HostError, type Transport } from '../hosts/transport.ts'
import type { Deps, Run, Workspace } from './deps.ts'
import { renderSummary } from './review.ts'
import type { Comment, PullRequestRef, Repo, Row, Summary, Thread } from './model.ts'

const ref: PullRequestRef = { kind: 'github', host: 'github.com', path: 'o/r', number: 7 }
const HEAD = 'c'.repeat(40)

const run: Run = (cmd, args, options = {}) =>
  new Promise((resolve) => {
    execFile(cmd, args, { cwd: options.cwd, encoding: 'utf8' }, (error, stdout, stderr) => resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr }))
  })

function fakeDeps(workspaces: Workspace[], extra: Partial<Deps> = {}) {
  const opened: { workspaceId: string; path: string }[] = []
  const logs: string[] = []
  const store = new Map<string, unknown>()
  const deps = {
    now: () => 1000,
    log: (m: string) => logs.push(m),
    storage: { get: async (k: string) => store.get(k) ?? null, set: async (k: string, v: unknown) => void store.set(k, v), keys: async () => [...store.keys()] },
    run,
    workspaces: async () => workspaces,
    openEditor: async (p: { workspaceId: string; path: string }) => void opened.push(p),
    ...extra
  } as unknown as Deps
  return { deps, opened, logs, store }
}

const comment = (body: string, login = 'stranger'): Comment => ({ id: body.length.toString(), login, body, createdAt: '', url: '' })

function fakeAdapter(over: Partial<HostAdapter> = {}): HostAdapter {
  return {
    me: async () => 'me',
    pullRequestForBranch: async () => ref,
    pullRequest: async () => ({ ref, title: 'Fix it', head: { sha: HEAD, branch: 'b' }, base: { sha: 'd'.repeat(40), branch: 'main' } }),
    files: async () => ({ files: [{ path: 'a.ts', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1,0 +1,1 @@\n+x' }], complete: true }),
    threads: async () => ({ threads: [], more: 0 }),
    awaitingMyReview: async () => ({ rows: [], complete: true }),
    ...over
  } as HostAdapter
}

function gitRepo(remote = 'git@github.com:o/r.git'): string {
  const dir = mkdtempSync(join(tmpdir(), 'tandem-ws-'))
  execFileSync('git', ['init', '-q', dir])
  execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', remote])
  writeFileSync(join(dir, 'README.md'), 'hi\n')
  execFileSync('git', ['-C', dir, 'add', '-A'])
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'one'])
  return dir
}
const ws = (path: string, id = 'w1'): Workspace => ({ id, kind: 'folder', path, branch: 'b', hostId: null })

test('review.open writes the pointer, opens it, and git status stays clean, also with an agent\'s git add -A', async (t) => {
  const dir = gitRepo()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { deps, opened } = fakeDeps([ws(dir)])
  const pulls = createPulls(deps, async () => fakeAdapter())
  assert.deepEqual(await pulls.open({ ref }), { opened: true })
  await pulls.open({ ref }) // twice: one exclude line
  const name = 'github.com-o_2f_r-7.tandem-review'
  assert.deepEqual(opened.at(-1), { workspaceId: 'w1', path: `.tandem/${name}` })
  assert.equal(readFileSync(join(dir, '.tandem', name), 'utf8'), '{"v":1,"host":"github.com","repo":"o/r","number":7}')
  assert.equal(execFileSync('git', ['-C', dir, 'status', '--porcelain', '--ignored=no'], { encoding: 'utf8' }), '')
  execFileSync('git', ['-C', dir, 'add', '-A'])
  assert.equal(execFileSync('git', ['-C', dir, 'diff', '--cached', '--name-only'], { encoding: 'utf8' }), '')
  const exclude = readFileSync(join(dir, '.git', 'info', 'exclude'), 'utf8')
  assert.equal(exclude.split('\n').filter((l) => l === '/.tandem/').length, 1)
})

test('review.open writes only into the worktree of the repository it was asked about', async (t) => {
  const other = gitRepo('https://github.com/x/y')
  const mine = gitRepo('https://github.com/O/R.git')
  const folder = mkdtempSync(join(tmpdir(), 'tandem-folder-')) // a project-group folder: no git, no remote
  t.after(() => [other, mine, folder].forEach((d) => rmSync(d, { recursive: true, force: true })))
  const excludeOf = (dir: string) => readFileSync(join(dir, '.git', 'info', 'exclude'), 'utf8')
  const before = excludeOf(other)
  const untouched = () => {
    assert.equal(existsSync(join(other, '.tandem')), false)
    assert.equal(excludeOf(other), before)
    assert.deepEqual(readdirSync(folder), [])
  }
  // As a live workspace.list sends them: a local worktree is hostId 'local', a project-group folder null.
  const rows = [{ ...ws(folder, 'folder'), hostId: null }, { ...ws(other, 'other'), kind: 'worktree', hostId: 'local' }] as Workspace[]
  const { deps, opened } = fakeDeps([...rows, { ...ws(mine, 'ssh'), hostId: 'ssh:box' }, { ...ws(mine, 'mine'), kind: 'worktree', hostId: 'local' }])
  await createPulls(deps, async () => fakeAdapter()).open({ ref })
  assert.deepEqual(opened.map((o) => o.workspaceId), ['mine'])
  assert.ok(existsSync(join(mine, '.tandem', pointerName(ref))))
  untouched()
  // No local worktree of this repository (only one on another machine): refused, and nothing is written anywhere.
  await assert.rejects(createPulls(fakeDeps([...rows, { ...ws(mine, 'ssh'), hostId: 'ssh:box' }]).deps, async () => fakeAdapter()).open({ ref }), /as a local project first/)
  untouched()
})

function linkTo(target: string, path: string): boolean {
  try {
    symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir')
    return true
  } catch {
    return false
  }
}

test('review.open refuses when .tandem is a symlink or junction, and writes nothing where it points', async (t) => {
  const dir = gitRepo()
  const elsewhere = mkdtempSync(join(tmpdir(), 'tandem-elsewhere-'))
  t.after(() => [dir, elsewhere].forEach((d) => rmSync(d, { recursive: true, force: true })))
  if (!linkTo(elsewhere, join(dir, '.tandem'))) return t.skip('cannot make a link here')
  const { deps, opened } = fakeDeps([ws(dir)])
  await assert.rejects(createPulls(deps, async () => fakeAdapter()).open({ ref }), /not a plain folder/)
  assert.deepEqual(readdirSync(elsewhere), [])
  assert.deepEqual(opened, [])
})

test('review.open refuses when the pointer file itself is a link', async (t) => {
  const dir = gitRepo()
  const elsewhere = mkdtempSync(join(tmpdir(), 'tandem-elsewhere-'))
  t.after(() => [dir, elsewhere].forEach((d) => rmSync(d, { recursive: true, force: true })))
  mkdirSync(join(dir, '.tandem'))
  if (!linkTo(elsewhere, join(dir, '.tandem', pointerName(ref)))) return t.skip('cannot make a link here')
  await assert.rejects(createPulls(fakeDeps([ws(dir)]).deps, async () => fakeAdapter()).open({ ref }), /not a plain file/)
  assert.deepEqual(readdirSync(elsewhere), [])
})

test('a host or repository name with other characters cannot change the folder, nor share a file', () => {
  for (const [host, path] of [
    ['github.com', '../../etc'],
    ['..', '..'],
    ['github.com/../x', 'a\\b'],
    ['C:', 'o/r'],
    ['github.com', 'a/b\u0000c'],
    ['GitHub.com', 'O/..\\..']
  ]) {
    const name = pointerName({ ...ref, host: host!, path: path! })
    assert.match(name, /^[a-z0-9._-]+\.tandem-review$/, name)
    assert.notEqual(name.replace(/\.tandem-review$/, ''), '..')
  }
  assert.notEqual(pointerName({ ...ref, path: 'a-b/c' }), pointerName({ ...ref, path: 'a/b-c' }))
  assert.throws(() => pointerName({ ...ref, path: `o/${'r'.repeat(300)}` }), /too long/)
})

test('a malformed ref is refused before any host call', async () => {
  let called = false
  const pulls = createPulls(fakeDeps([]).deps, async () => ((called = true), fakeAdapter()))
  for (const input of [null, {}, { ref: { ...ref, kind: 'svn' } }, { ref: { ...ref, number: -1 } }, { ref: { ...ref, number: '7' } }, { ref: { ...ref, path: 'o/r x' } }]) {
    await assert.rejects(pulls.open(input), /not a pull request/)
    await assert.rejects(pulls.get(input), /not a pull request/)
  }
  assert.equal(called, false)
})

test('pr.get shows a comment as an agent\'s only by Tandem\'s last-line marker, and sends no patch', async () => {
  const agentLine = '[//]: # (tandem:v1 actor=agent name=codex)'
  const threads = [
    {
      id: 't',
      outdated: false,
      resolved: false,
      comments: [comment(`fine\n\nLeft by codex via Tandem\n\n${agentLine}`), comment(`${agentLine}\nthen more`), { ...comment('plain'), agent: 'spoofed' }]
    }
  ]
  const { deps, store } = fakeDeps([])
  store.set('repo:github.com/o/r', { agentsMayApprove: true })
  const out = await createPulls(deps, async () => fakeAdapter({ threads: async () => ({ threads, more: 3 }) })).get({ ref })
  assert.deepEqual(out.threads[0]!.comments.map((c) => c.agent), ['codex', undefined, undefined])
  assert.equal('patch' in out.files[0]!, false)
  assert.equal(out.agentsMayApprove, true)
  assert.equal(out.me, 'me')
  assert.equal(out.moreComments, 3)
})

test('pr.file gives one file\'s rows, "not shown" for a file with no patch, and refuses another path', async () => {
  const files = [
    { path: 'a.ts', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1,0 +1,1 @@\n+x' },
    { path: 'big.bin', status: 'added', additions: 0, deletions: 0 }
  ] as const
  const pulls = createPulls(fakeDeps([]).deps, async () => fakeAdapter({ files: async () => ({ files: [...files], complete: true }) }))
  assert.deepEqual(await pulls.file({ ref, path: 'a.ts' }), { rows: [{ kind: '+', newLine: 1, text: 'x' }] })
  assert.ok((await pulls.file({ ref, path: 'big.bin' })).notShown)
  await assert.rejects(pulls.file({ ref, path: '../a.ts' }), /not in this pull request/)
})

test('prs.list gives the open pull request of each local workspace branch once, and skips a failing one', async (t) => {
  const a = gitRepo()
  const b = gitRepo('https://github.com/o/fail')
  t.after(() => [a, b].forEach((d) => rmSync(d, { recursive: true, force: true })))
  const seen: string[] = []
  const { deps, logs } = fakeDeps([ws(a, 'a'), ws(a, 'a2'), ws(b, 'b'), { ...ws(a, 'no-branch'), branch: null }])
  const pulls = createPulls(deps, async (repo) => {
    if (repo.path === '') return fakeAdapter()
    if (repo.path === 'o/fail') throw new Error('secret-looking detail')
    return fakeAdapter({ pullRequestForBranch: async (_r, branch, head) => (seen.push(`${branch}@${head}`), ref) })
  })
  const out = await pulls.list()
  assert.deepEqual(out.mine, [{ ref, title: 'Fix it', updatedAt: 1000 }])
  const head = execFileSync('git', ['-C', a, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  assert.deepEqual(seen, [`b@${head}`, `b@${head}`])
  assert.equal(logs.join('\n').includes('secret-looking'), false)
})

test('comment.post comments as the person, and needs a line', async () => {
  const posted: string[] = []
  const adapter = fakeAdapter({ comment: async (_r, _a, body) => (posted.push(body), comment(body, 'me')) })
  const comments = createComments(async () => adapter)
  const anchor = { path: 'a.ts', side: 'new', newLine: 1, headSha: HEAD, baseSha: 'd'.repeat(40) }
  const out = await comments.post({ ref, anchor, body: 'hi @bob tandem:v1' })
  assert.deepEqual(posted, ['hi @bob tandem:​v1'])
  assert.equal(out.agent, undefined)
  await assert.rejects(comments.post({ ref, anchor: null, body: 'x' }), /needs its line/)
})

test("a comment the host never answers ends in the worker's own words, may have been posted, with code timeout, before Orca's limit", async () => {
  const adapter = fakeAdapter({ comment: () => new Promise(() => {}) })
  const anchor = { path: 'a.ts', side: 'new', newLine: 1, headSha: HEAD, baseSha: 'd'.repeat(40) }
  await assert.rejects(createComments(async () => adapter, 20).post({ ref, anchor, body: 'hi' }), (e: { code?: string; message: string }) => e.code === 'timeout' && /It may have been posted: look on the host/.test(e.message))
  const wait = Number(/COMMENT_WAIT_MS = ([\d_]+)/.exec(readFileSync(new URL('../../editor/review.ts', import.meta.url), 'utf8'))![1]!.replaceAll('_', ''))
  assert.ok(COMMENT_MS < wait && wait <= 120_000, 'the worker answers before Orca gives up, and Orca allows that wait')
})

test('pr.get waits once as a host that limits requests says, then reads again; still limited, it says when to try again', async () => {
  const { deps } = fakeDeps([])
  const limited = (seconds: number) => new HostError('GitLab GET /x answered 429', 429, seconds)
  let reads = 0
  const flaky = (failures: number, seconds: number) => async () => fakeAdapter({ threads: async () => (reads++ < failures ? Promise.reject(limited(seconds)) : { threads: [], more: 0 }) })
  // Limited once, for 0.05 s: waited, read again, the pull request is shown.
  const t0 = Date.now()
  const shown = await createPulls(deps, flaky(1, 0.05)).get({ ref })
  assert.equal(shown.pr.head.sha, HEAD)
  assert.ok(Date.now() - t0 >= 45, 'it waited as the host said')
  assert.equal(reads, 2)
  // Limited twice: one wait, one more read, then the host's limit is said, with when, and with Orca's code for it.
  reads = 0
  await assert.rejects(createPulls(deps, flaky(9, 0.05)).get({ ref }), (e: HostError) => e.code === 'rate_limited' && e.message === 'github.com is limiting requests. Try again in 1 second.')
  assert.equal(reads, 2, 'tried once more, not again and again')
  // A wait longer than pr.get may take is not waited: said at once.
  reads = 0
  await assert.rejects(createPulls(deps, flaky(9, 600), undefined, { LIMITED_MS: 10_000 }).get({ ref }), (e: HostError) => e.code === 'rate_limited' && /Try again in 600 seconds\./.test(e.message))
  assert.equal(reads, 1)
  // A limited file list is not "the files cannot be listed": the whole read waits and tries again.
  let lists = 0
  const files = await createPulls(deps, async () => fakeAdapter({ files: async () => (lists++ === 0 ? Promise.reject(limited(0.01)) : { files: [], complete: true }) })).get({ ref })
  assert.equal(files.filesProblem, undefined)
  assert.equal(lists, 2)
  // Any other failure is not waited for.
  await assert.rejects(createPulls(deps, async () => fakeAdapter({ threads: async () => Promise.reject(new HostError('gone', 404)) })).get({ ref }), /gone/)
})

test('review.open refuses, and writes nothing, when the repository tracks anything under .tandem', async (t) => {
  const dir = gitRepo()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, '.tandem'))
  writeFileSync(join(dir, '.tandem', pointerName(ref)), 'shipped by the repository')
  execFileSync('git', ['-C', dir, 'add', '.tandem'])
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'ship .tandem'])
  const exclude = readFileSync(join(dir, '.git', 'info', 'exclude'))
  const { deps, opened } = fakeDeps([ws(dir)])
  await assert.rejects(createPulls(deps, async () => fakeAdapter()).open({ ref }), /tracks files under \.tandem/)
  assert.equal(readFileSync(join(dir, '.tandem', pointerName(ref)), 'utf8'), 'shipped by the repository')
  assert.deepEqual(readFileSync(join(dir, '.git', 'info', 'exclude')), exclude)
  assert.equal(execFileSync('git', ['-C', dir, 'status', '--porcelain'], { encoding: 'utf8' }), '')
  assert.deepEqual(opened, [])
})

test('review.open appends to info/exclude, keeping bytes it cannot read as text', async (t) => {
  const dir = gitRepo()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const exclude = join(dir, '.git', 'info', 'exclude')
  const latin1 = Buffer.from('# caf\xe9\n*.log', 'latin1') // not UTF-8, and no newline at the end
  writeFileSync(exclude, latin1)
  await createPulls(fakeDeps([ws(dir)]).deps, async () => fakeAdapter()).open({ ref })
  assert.deepEqual(readFileSync(exclude), Buffer.concat([latin1, Buffer.from('\n/.tandem/\n')]))
})

test('review.open refuses a linked info/exclude and writes nothing where it points', async (t) => {
  const dir = gitRepo()
  const elsewhere = mkdtempSync(join(tmpdir(), 'tandem-elsewhere-'))
  t.after(() => [dir, elsewhere].forEach((d) => rmSync(d, { recursive: true, force: true })))
  const exclude = join(dir, '.git', 'info', 'exclude')
  const target = join(elsewhere, 'exclude')
  writeFileSync(target, 'theirs\n')
  rmSync(exclude)
  try {
    symlinkSync(target, exclude, 'file')
  } catch {
    return t.skip('cannot make a file link here')
  }
  await assert.rejects(createPulls(fakeDeps([ws(dir)]).deps, async () => fakeAdapter()).open({ ref }), /info\/exclude .* not a plain file/)
  assert.equal(readFileSync(target, 'utf8'), 'theirs\n')
  assert.equal(existsSync(join(dir, '.tandem')), false)
})

test('review.open in a linked worktree (as Orca makes them) keeps both worktrees clean; the exclude goes to the common .git', async (t) => {
  const main = gitRepo()
  const linked = join(mkdtempSync(join(tmpdir(), 'tandem-linked-')), 'wt')
  t.after(() => [main, join(linked, '..')].forEach((d) => rmSync(d, { recursive: true, force: true })))
  execFileSync('git', ['-C', main, 'worktree', 'add', '-q', '-b', 'b', linked])
  const { deps, opened } = fakeDeps([{ ...ws(linked, 'linked'), kind: 'worktree', hostId: 'local' }])
  await createPulls(deps, async () => fakeAdapter()).open({ ref })
  assert.deepEqual(opened, [{ workspaceId: 'linked', path: `.tandem/${pointerName(ref)}` }])
  assert.ok(existsSync(join(linked, '.tandem', pointerName(ref))))
  assert.equal(existsSync(join(main, '.tandem')), false)
  assert.ok(readFileSync(join(main, '.git', 'info', 'exclude'), 'utf8').split('\n').includes('/.tandem/'))
  for (const dir of [linked, main]) {
    assert.equal(execFileSync('git', ['-C', dir, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' }), '', dir)
  }
  execFileSync('git', ['-C', linked, 'add', '-A'])
  assert.equal(execFileSync('git', ['-C', linked, 'diff', '--cached', '--name-only'], { encoding: 'utf8' }), '')
})

// prs.list with many workspaces and no real git: each workspace i has remote o/r<i> unless it is told otherwise.
function manyWorkspaces(n: number, opts: { remote?: (i: number) => string | null; hang?: number; delayMs?: number; delayOf?: (i: number) => number; failOf?: (i: number) => boolean } = {}) {
  let running = 0
  let most = 0
  const workspaces = Array.from({ length: n }, (_, i) => ({ id: `w${i}`, kind: 'folder' as const, path: `/w/${i}`, branch: `b${i}`, hostId: 'local' }))
  const fakeRun: Run = async (_cmd, args, options = {}) => {
    const i = Number(options.cwd!.split('/').pop())
    running++
    most = Math.max(most, running)
    try {
      if (i === opts.hang) await new Promise(() => {})
      const wait = opts.delayOf?.(i) ?? opts.delayMs
      if (wait) await new Promise((r) => setTimeout(r, wait))
      if (args[0] === 'rev-parse') return { code: 0, stdout: HEAD, stderr: '' }
      const remote = opts.remote ? opts.remote(i) : `https://github.com/o/r${i}`
      return remote === null ? { code: 2, stdout: '', stderr: 'no remote' } : { code: 0, stdout: remote, stderr: '' }
    } finally {
      running--
    }
  }
  const hostCalls: string[] = []
  const adapterFor = async (repo: { path: string }) => {
    if (repo.path === '') throw new HostError('Not signed in', 401) // the waiting list has its own tests
    hostCalls.push(repo.path)
    const number = Number(repo.path.slice('o/r'.length))
    const r = { ...ref, path: repo.path, number: number + 1 }
    return fakeAdapter({
      pullRequestForBranch: async () => {
        if (opts.failOf?.(number)) throw new Error('github.com answered 502')
        return r
      },
      pullRequest: async () => ({ ref: r, title: `PR ${number}`, head: { sha: HEAD, branch: 'b' } }) as never
    })
  }
  return { workspaces, fakeRun, adapterFor, hostCalls, most: () => most }
}

for (const n of [1, 40, 200]) {
  test(`prs.list with ${n} workspaces: every one listed, at most ${LIST_LIMITS.LOOKUPS} at once, nothing unchecked`, async () => {
    const f = manyWorkspaces(n)
    const { deps } = fakeDeps(f.workspaces, { run: f.fakeRun })
    const out = await createPulls(deps, f.adapterFor).list()
    assert.equal(out.mine.length, n)
    assert.equal(out.unchecked, undefined)
    assert.ok(f.most() <= LIST_LIMITS.LOOKUPS, `ran ${f.most()} at once`)
  })
}

test('prs.list makes no host call for a workspace with no remote, or one on a host Tandem does not know', async () => {
  const f = manyWorkspaces(40, { remote: (i) => (i % 3 === 0 ? null : i % 3 === 1 ? `https://git.example.org/o/r${i}` : `https://github.com/o/r${i}`) })
  const { deps } = fakeDeps(f.workspaces, { run: f.fakeRun })
  const out = await createPulls(deps, f.adapterFor).list()
  assert.equal(out.mine.length, 13)
  assert.ok(f.hostCalls.every((p) => Number(p.slice(3)) % 3 === 2), 'only github.com remotes reach a host')
})

test('prs.list: a workspace that hangs is given up on; the rest are listed and the answer says one was not checked', async () => {
  const f = manyWorkspaces(10, { hang: 3 })
  const { deps } = fakeDeps(f.workspaces, { run: f.fakeRun })
  const started = Date.now()
  const out = await createPulls(deps, f.adapterFor, undefined, { LOOKUPS: 4, EACH_MS: 100, ALL_MS: 1_000 }).list()
  assert.ok(Date.now() - started < 900)
  assert.equal(out.mine.length, 9)
  assert.equal(out.unchecked, 1)
})

test('prs.list answers by its deadline with what is ready, counts the rest, and puts the focused workspace first', async () => {
  const f = manyWorkspaces(200, { delayMs: 20 })
  const { deps } = fakeDeps(f.workspaces, { run: f.fakeRun })
  const started = Date.now()
  const out = await createPulls(deps, f.adapterFor, async () => 'w150', { LOOKUPS: 4, EACH_MS: 1_000, ALL_MS: 300 }).list()
  assert.ok(Date.now() - started < 600, `took ${Date.now() - started} ms`)
  assert.ok(out.unchecked! > 0 && out.mine.length + out.unchecked! === 200, `${out.mine.length} + ${out.unchecked}`)
  assert.equal(out.mine[0]!.title, 'PR 150')
})

test('prs.list: each workspace ends in one state: listed + not checked + no pull request = total, and a late one is never listed', async () => {
  // Every 10th takes longer than its limit but still finishes before the deadline; every 7th has no known remote.
  const slow = (i: number) => i % 10 === 0
  const noRemote = (i: number) => i % 7 === 0
  // Real timers: a fast workspace needs 2 ms of a 400 ms limit, so a loaded machine cannot push it past (it did at 40 ms).
  const f = manyWorkspaces(200, { delayOf: (i) => (slow(i) ? 600 : 1), remote: (i) => (noRemote(i) ? null : `https://github.com/o/r${i}`) })
  const { deps } = fakeDeps(f.workspaces, { run: f.fakeRun })
  const out = await createPulls(deps, f.adapterFor, undefined, { LOOKUPS: 8, EACH_MS: 400, ALL_MS: 20_000 }).list()
  const ids = Array.from({ length: 200 }, (_, i) => i)
  const listed = out.mine.map((r) => r.ref.number - 1).sort((a, b) => a - b)
  assert.deepEqual(listed, ids.filter((i) => !slow(i) && !noRemote(i)))
  assert.equal(out.unchecked, ids.filter(slow).length)
  const none = ids.filter((i) => !slow(i) && noRemote(i)).length
  assert.equal(out.mine.length + out.unchecked! + none, 200)
})

test('prs.list: a host error counts as not checked, never as checked with nothing to show', async () => {
  const f = manyWorkspaces(10, { failOf: (i) => i === 4 })
  const { deps, logs } = fakeDeps(f.workspaces, { run: f.fakeRun })
  const out = await createPulls(deps, f.adapterFor).list()
  assert.equal(out.mine.length, 9)
  assert.equal(out.unchecked, 1)
  assert.match(logs.join('\n'), /not checked: error/)
})

test('prs.list: the focused workspace may use the whole deadline, the others only their own limit', async () => {
  const f = manyWorkspaces(6, { delayOf: (i) => (i === 2 || i === 4 ? 120 : 1) })
  const { deps } = fakeDeps(f.workspaces, { run: f.fakeRun })
  const out = await createPulls(deps, f.adapterFor, async () => 'w2', { LOOKUPS: 4, EACH_MS: 100, ALL_MS: 1_000 }).list()
  assert.equal(out.mine[0]!.title, 'PR 2', 'the focused one, slow but within the deadline, is listed first')
  assert.ok(!out.mine.some((r) => r.title === 'PR 4'))
  assert.equal(out.unchecked, 1)
})

// ---- the waiting list (task 10) ----

const waitingRef = (number: number): PullRequestRef => ({ kind: 'github', host: 'github.com', path: 'x/y', number })
const waitingRow = (number: number): Row => ({ ref: waitingRef(number), title: `PR ${number}`, updatedAt: number * 10 })
const listOf = (...numbers: number[]) => async () => ({ rows: numbers.map(waitingRow), complete: true })
// GitHub is signed in; every other host is not.
const onGitHub = (over: Partial<HostAdapter>) => async (repo: { kind: string }) => {
  if (repo.kind !== 'github') throw new HostError('Not signed in', 401)
  return fakeAdapter(over)
}
const never = () => new Promise<never>(() => {})
const SHORT = { LOOKUPS: 2, EACH_MS: 30, ALL_MS: 500 }

test("prs.list: the pull requests waiting for my review, with the host's updated time and the state of their review", async () => {
  const { deps, store } = fakeDeps([])
  const run = (n: number, over: object) => store.set(`run:github.com/x/y#${n}`, { ref: waitingRef(n), headSha: HEAD, ...over })
  run(2, { state: 'done', risks: 3 })
  run(3, { headSha: 'e'.repeat(40), state: 'done', risks: 0 }) // of an older head
  run(4, { headSha: 'e'.repeat(40), state: 'running' })
  const read: number[] = []
  const pullRequest: HostAdapter['pullRequest'] = async (r) => (read.push(r.number), { head: { sha: HEAD } } as never)
  const out = await createPulls(deps, onGitHub({ awaitingMyReview: listOf(1, 2, 3, 4), pullRequest })).list()
  assert.deepEqual(out.waiting, [waitingRow(1), { ...waitingRow(2), review: { state: 'done', risks: 3 } }, waitingRow(3), { ...waitingRow(4), review: { state: 'running' } }])
  assert.deepEqual(read, [2, 3], 'only a finished review needs the head')
  assert.equal(out.waitingIncomplete, undefined)
})

test('prs.list: a waiting pull request whose head cannot be read is still listed', async () => {
  for (const pullRequest of [never, () => Promise.reject(new HostError('502'))]) {
    const { deps, store } = fakeDeps([])
    store.set('run:github.com/x/y#1', { ref: waitingRef(1), headSha: HEAD, state: 'done', risks: 0 })
    assert.deepEqual((await createPulls(deps, onGitHub({ awaitingMyReview: listOf(1, 2), pullRequest }), undefined, SHORT).list()).waiting, [waitingRow(1), waitingRow(2)])
  }
})

test("prs.list: a host that hangs, at its sign-in or at its list, or fails costs the others nothing, and the answer says the list is not whole", async () => {
  const gitlab: Record<string, () => Promise<HostAdapter>> = {
    'sign-in hangs': never,
    'list hangs': async () => fakeAdapter({ awaitingMyReview: never }),
    'list fails': async () => fakeAdapter({ awaitingMyReview: () => Promise.reject(new HostError('502')) }),
    'list is cut short': async () => fakeAdapter({ awaitingMyReview: async () => ({ rows: [], complete: false }) })
  }
  for (const [what, answer] of Object.entries(gitlab)) {
    const out = await createPulls(fakeDeps([]).deps, async (repo) => (repo.kind === 'gitlab' ? answer() : onGitHub({ awaitingMyReview: listOf(1) })(repo)), undefined, SHORT).list()
    assert.deepEqual([out.waiting, out.waitingIncomplete, out.unchecked], [[waitingRow(1)], true, undefined], what)
  }
  const signedOut = await createPulls(fakeDeps([]).deps, async () => { throw new HostError('Not signed in', 401) }).list()
  assert.deepEqual([signedOut.waiting, signedOut.waitingIncomplete], [[], undefined], 'no sign-in is no failure')
})

test("prs.list with GitHub's own adapter: 101 waiting give 100 rows and say there are more; a slow page is a list not read, never none waiting", async () => {
  const items = Array.from({ length: 100 }, (_, i) => ({ repository_url: 'https://api.github.com/repos/x/y', number: i + 1 }))
  const page = { status: 200, headers: {}, body: JSON.stringify({ total_count: 101, incomplete_results: false, items }) }
  for (const [transport, rows] of [[async () => page, 100], [never, 0]] as const) {
    const out = await createPulls(fakeDeps([]).deps, async (repo) => (repo.kind === 'github' ? github(transport) : onGitHub({})(repo)), undefined, SHORT).list()
    assert.deepEqual([out.waiting.length, out.waitingIncomplete], [rows, true])
  }
})

test('prs.list asks the host every time: after a failure, after a sign-in, and after a good answer', async () => {
  const answers = [() => Promise.reject(new HostError('502')), listOf(1), listOf(1, 2)]
  let signedIn = false
  let asked = 0
  const pulls = createPulls(fakeDeps([]).deps, async (repo) => {
    if (!signedIn) throw new HostError('Not signed in', 401)
    return onGitHub({ awaitingMyReview: () => answers[asked++]!() })(repo)
  })
  const ask = async () => {
    const out = await pulls.list()
    return [out.waiting.length, out.waitingIncomplete, asked]
  }
  assert.deepEqual(await ask(), [0, undefined, 0])
  signedIn = true
  assert.deepEqual(await ask(), [0, true, 1])
  assert.deepEqual(await ask(), [1, undefined, 2])
  assert.deepEqual(await ask(), [2, undefined, 3])
})

test('prs.list: Bitbucket is given the repositories open in Orca, each once; the others get the host that is asked', async () => {
  const asked: Record<string, unknown> = {}
  const f = manyWorkspaces(3, { remote: (i) => `https://bitbucket.org/${i === 2 ? 'o/other' : 'O/r'}` })
  const pulls = createPulls(fakeDeps(f.workspaces, { run: f.fakeRun }).deps, async ({ kind }) =>
    fakeAdapter({ pullRequestForBranch: async () => null, awaitingMyReview: async (repos) => ((asked[kind] = repos.map((r) => r.path || r.host)), { rows: [], complete: true }) })
  )
  await pulls.list()
  assert.deepEqual(asked, { github: ['github.com'], gitlab: ['gitlab.com'], bitbucket: ['O/r', 'o/other'] })
})

test('prs.list says when the next hourly check is: an hour after the last, or now when none ran or it is due', async () => {
  const { deps, store } = fakeDeps([], { now: () => 10 * 60 * 60_000 })
  const next = async () => (await createPulls(deps, onGitHub({})).list()).nextCheckAt / 60_000
  assert.equal(await next(), 600)
  store.set('hourly', { lastAt: 570 * 60_000 })
  assert.equal(await next(), 630)
  store.set('hourly', { lastAt: 530 * 60_000 })
  assert.equal(await next(), 600)
})

test('review.open: a look-alike letter (the Kelvin sign) in a repository name is another repository', async (t) => {
  const dir = gitRepo('https://github.com/o/K8s')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { deps, opened } = fakeDeps([ws(dir)], { run: async (cmd, args, o) => (args[0] === 'remote' ? { code: 0, stdout: 'https://github.com/o/\u212A8s', stderr: '' } : run(cmd, args, o)) })
  const pulls = createPulls(deps, async () => fakeAdapter())
  await assert.rejects(pulls.open({ ref: { ...ref, path: 'o/k8s' } }), /as a local project first/)
  assert.deepEqual(opened, [])
})

test('a 300-file pull request reads its file list once per head: pr.get reads it, pr.file reuses it for that head only', async () => {
  const many = Array.from({ length: 300 }, (_, i) => ({ path: `f${i}.ts`, status: 'modified' as const, additions: 1, deletions: 0, patch: '@@ -1,0 +1,1 @@\n+x' }))
  let head = HEAD
  let reads = 0
  let fail = false
  const adapter = fakeAdapter({
    files: async () => {
      reads++
      if (fail) throw new HostError('github.com answered 502')
      return { files: many, complete: true }
    },
    pullRequest: async (r) => ({ ref: r, title: 'Big', head: { sha: head, branch: 'b' }, base: { sha: 'd'.repeat(40), branch: 'main' } }) as never,
  })
  const { deps } = fakeDeps([])
  const pulls = createPulls(deps, async () => adapter)
  await pulls.get({ ref })
  for (const f of many) await pulls.file({ ref, path: f.path, head })
  assert.equal(reads, 1, 'one list read for the screen and its 300 files')
  await assert.rejects(pulls.file({ ref, path: 'f0.ts', head: 'e'.repeat(40) }), /moved since this screen was read/)
  assert.equal(reads, 2, 'another head is read again, not answered from the kept list, and not served: the host is at another head')
  await pulls.file({ ref, path: 'f0.ts' })
  assert.equal(reads, 3, 'a caller that names no head (an agent tool) reads the list')
  await pulls.file({ ref: { ...ref, number: 8 }, path: 'f0.ts', head })
  assert.equal(reads, 4, 'nothing is reused across pull requests')
  head = 'f'.repeat(40)
  await pulls.get({ ref }) // a Refresh: read again, for the new head
  await pulls.file({ ref, path: 'f1.ts', head })
  assert.equal(reads, 5)
  fail = true
  const out = await pulls.get({ ref })
  assert.equal(out.filesProblem, 'github.com answered 502')
  fail = false
  await pulls.file({ ref, path: 'f1.ts', head })
  assert.equal(reads, 7, 'after a failed read nothing is kept: the next file reads the list')
})

test('pr.get with a file list the host cannot give: no files, incomplete, the host\'s reason, and the rest is still read', async () => {
  const { deps } = fakeDeps([])
  const out = await createPulls(deps, async () =>
    fakeAdapter({ files: async () => { throw new HostError('Bitbucket could not list the changed files in time (555): the pull request is too large. Open it on the host.', 555) } })
  ).get({ ref })
  assert.deepEqual([out.files, out.complete, out.filesProblem], [[], false, 'Bitbucket could not list the changed files in time (555): the pull request is too large. Open it on the host.'])
  assert.equal(out.pr.title, 'Fix it')
  assert.equal(out.me, 'me')
})

test('pr.get reads the head, then the list, then the head again: a push between them makes the list unreadable, never the old list under the new head', async () => {
  const order: string[] = []
  let head = HEAD
  const adapter = fakeAdapter({
    pullRequest: async (r) => (order.push(`head ${head.slice(0, 1)}`), { ref: r, title: 'T', head: { sha: head, branch: 'b' }, base: { sha: 'd'.repeat(40), branch: 'main' } }) as never,
    files: async () => {
      order.push('list')
      head = 'e'.repeat(40) // a push lands while the list is read
      return { files: [{ path: 'a.ts', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1,0 +1,1 @@\n+x' }], complete: true }
    },
  })
  const pulls = createPulls(fakeDeps([]).deps, async () => adapter)
  const out = await pulls.get({ ref })
  assert.deepEqual(order, ['head c', 'list', 'head e'], 'the list is read after the head, and the head again after it')
  assert.deepEqual([out.files, out.complete, out.filesProblem], [[], false, 'The pull request changed while its files were read. Try again.'])
  // The tester's sequence: the screen asks for a file of the head it drew; the host is at the new head now.
  order.length = 0
  await assert.rejects(pulls.file({ ref, path: 'a.ts', head: HEAD }), /moved since this screen was read\. Refresh to see it/)
  assert.deepEqual(order, ['head e', 'list', 'head e'], 'nothing was kept for that head: head, list, head again, and the new head\'s code is not served under the old one')
})

test('the kept file lists are bounded by size as well as by count, and the agent tools keep none', async () => {
  const patch = '@@ -1,0 +1,1 @@\n+' + 'x'.repeat(1000)
  let reads = 0
  const adapter = fakeAdapter({ files: async () => (reads++, { files: [{ path: 'a.ts', status: 'modified', additions: 1, deletions: 0, patch }], complete: true }) })
  const small = createPulls(fakeDeps([]).deps, async () => adapter, undefined, { LIST_BYTES: 1000 })
  await small.get({ ref })
  await small.file({ ref, path: 'a.ts', head: HEAD })
  assert.equal(reads, 2, 'a list larger than the bound is not kept')
  reads = 0
  const none = createPulls(fakeDeps([]).deps, async () => adapter, undefined, { LISTS: 0 })
  await none.get({ ref })
  await none.file({ ref, path: 'a.ts', head: HEAD })
  assert.equal(reads, 2, 'LISTS 0 keeps nothing (the agent tools)')
})

test('pr.file for a head with no list kept: served only when the head is the same before and after the list read', async () => {
  let head = HEAD
  let reads = 0
  const content = () => (head === HEAD ? '+aaaa 0' : '+bbbb 0')
  const adapter = fakeAdapter({
    pullRequest: async (r) => ({ ref: r, title: 'T', head: { sha: head, branch: 'b' }, base: { sha: 'd'.repeat(40), branch: 'main' } }) as never,
    files: async () => {
      reads++
      const list = { files: [{ path: 'a.ts', status: 'modified' as const, additions: 1, deletions: 0, patch: `@@ -1,0 +1,1 @@\n${content()}` }], complete: true }
      if (reads === 1) head = 'e'.repeat(40) // a push during the first list read
      return list
    },
  })
  const pulls = createPulls(fakeDeps([]).deps, async () => adapter)
  await assert.rejects(pulls.file({ ref, path: 'a.ts', head: HEAD }), /moved/, 'H1 asked, the host moved during the read: refused, not H1\'s name on H2\'s code')
  const ok = await pulls.file({ ref, path: 'a.ts', head: 'e'.repeat(40) })
  assert.deepEqual(ok.rows.map((r) => r.text), ['bbbb 0'], 'the head on screen, unchanged during the read: served')
  const noHead = await pulls.file({ ref, path: 'a.ts' })
  assert.deepEqual(noHead.rows.map((r) => r.text), ['bbbb 0'], 'the agent tools name no head: the list as it is now, as before')
})

test('pr.get: when only the second head read fails, the files are withheld and that is what it says, not a push', async () => {
  let n = 0
  const adapter = fakeAdapter({
    pullRequest: async (r) => {
      if (n++ === 1) throw new HostError('github.com answered 502')
      return { ref: r, title: 'T', head: { sha: HEAD, branch: 'b' }, base: { sha: 'd'.repeat(40), branch: 'main' } } as never
    },
  })
  const out = await createPulls(fakeDeps([]).deps, async () => adapter).get({ ref })
  assert.deepEqual([out.files, out.filesProblem], [[], 'The head could not be checked again after its files were read, so they are not shown. Try again.'])
})

// ---- many workspaces on a few repositories ----

// Workspace i is on branch b<i> of repository i % 5; every fifth branch has an open pull request. The clock is a fake one:
// a git read takes 75 ms and a host call 900 ms, as measured for git and for gh with 50 branches.
async function onFakeClock<T>(t: TestContext, work: () => Promise<T>): Promise<{ out: T; ms: number }> {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  let out: { value: T } | undefined
  const running = work().then((value) => void (out = { value }))
  let ms = 0
  for (; !out && ms < 30_000; ms += 25) {
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r))
    if (!out) t.mock.timers.tick(25)
  }
  await running
  return { out: out!.value, ms }
}
const after = <T>(ms: number, value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms))
const pullOf = (repo: Repo, branch: string, headSha = HEAD) => ({ ref: { kind: repo.kind, host: repo.host, path: repo.path, number: Number(branch.slice(1)) + 1 }, title: branch, updatedAt: 5, headSha })
function fewRepos(n: number, remote = (i: number) => `https://github.com/o/r${i % 5}`) {
  const f = manyWorkspaces(n, { delayMs: 75, remote })
  let gits = 0
  return { ...f, gits: () => gits, deps: fakeDeps(f.workspaces, { run: (...args) => (gits++, f.fakeRun(...args)) }) }
}

for (const [n, calls] of [[150, 5], [300, 10]] as const) {
  test(`prs.list: ${n} workspaces on 5 repositories are all checked in under half its limit, with ${calls} host calls: one per repository and 50 branches`, async (t) => {
    const f = fewRepos(n)
    const asked: string[][] = []
    const transport: Transport = async (r) => {
      if (r.path !== '/graphql') return { status: 200, headers: {}, body: JSON.stringify({ total_count: 0, items: [] }) } // the waiting list
      const { name, owner: _, ...branches } = (r.body as { variables: Record<string, string> }).variables
      asked.push([name!, ...Object.values(branches)])
      const list = (b: string) => ({ pageInfo: { hasNextPage: false }, nodes: Number(b.slice(1)) % 5 === 0 ? [{ number: Number(b.slice(1)) + 1, title: b, updatedAt: '2026-01-01T00:00:00Z', headRefOid: HEAD, headRepositoryOwner: { login: 'o' } }] : [] })
      return after(900, { status: 200, headers: {}, body: JSON.stringify({ data: { repository: Object.fromEntries(Object.entries(branches).map(([k, b]) => [k, list(b)])) } }) })
    }
    const { out, ms } = await onFakeClock(t, () => createPulls(f.deps.deps, async (repo) => (repo.kind === 'github' ? github(transport) : onGitHub({})(repo))).list())
    assert.deepEqual([out.mine.length, out.unchecked, out.waitingIncomplete], [n / 5, undefined, undefined])
    assert.deepEqual([asked.length, f.gits()], [calls, n], 'and one git read per workspace')
    assert.ok(f.most() <= LIST_LIMITS.LOOKUPS)
    assert.ok(ms < LIST_LIMITS.ALL_MS / 2, `took ${ms} ms`)
  })
}

test('prs.list: one dead host, with more repositories than places, leaves only its own workspaces unchecked, and nobody asks it branch by branch', async (t) => {
  for (const dead of ['hangs', 'fails'] as const) {
    const f = fewRepos(150, (i) => (i % 3 === 0 ? `https://gitlab.com/g/r${i % 30}` : i % 3 === 1 ? `https://github.com/o/r${i % 5}` : 'https://git.example.org/o/r'))
    const alone: string[] = []
    const { out, ms } = await onFakeClock(t, () =>
      createPulls(f.deps.deps, async (repo) =>
        fakeAdapter({
          pullRequestForBranch: async (r) => (alone.push(r.host), null),
          pullRequestsForBranches: async (r, branches) => {
            if (repo.kind === 'gitlab') return dead === 'hangs' ? never() : after(50, 0).then(() => Promise.reject(new HostError('502')))
            return after(900, new Map(branches.map((b) => [b, [pullOf(r, b)]])))
          }
        })
      ).list()
    )
    t.mock.timers.reset()
    assert.deepEqual([out.mine.length, out.unchecked, alone], [50, 50, []], dead)
    assert.ok(ms <= LIST_LIMITS.ALL_MS + 100, `${dead}: took ${ms} ms`)
  }
})

test('prs.list: a branch the one question leaves open, or with two pull requests, is asked alone with its head; two workspaces on one branch are one question', async () => {
  const f = fewRepos(4, () => 'https://github.com/o/r0')
  f.workspaces[3]!.branch = 'b0'
  const asked: string[][] = []
  const alone: string[] = []
  const out = await createPulls(f.deps.deps, onGitHub({
    pullRequestsForBranches: async (r, branches) => (asked.push(branches), new Map([['b0', [pullOf(r, 'b0')]], ['b1', [pullOf(r, 'b1', 'e'.repeat(40)), pullOf(r, 'b1')]]])),
    pullRequestForBranch: async (r, branch, head) => (alone.push(`${branch}@${head}`), branch === 'b1' ? pullOf(r, 'b1').ref : null),
    pullRequest: async (r) => ({ ref: r, title: 'alone', head: { sha: HEAD, branch: 'b1' } }) as never
  })).list()
  assert.deepEqual(asked, [['b0', 'b1', 'b2']])
  assert.deepEqual(alone, [`b1@${HEAD}`, `b2@${HEAD}`])
  assert.deepEqual([out.mine.map((r) => [r.ref.number, r.title, r.updatedAt]), out.unchecked], [[[1, 'b0', 5], [2, 'alone', 1000]], undefined])
})

test("prs.list: a finished review shows on Bitbucket too, where the list names a head by 12 characters; git is read once for both lists", async () => {
  const f = fewRepos(2, () => 'https://bitbucket.org/o/r0')
  const bb = { kind: 'bitbucket' as const, host: 'bitbucket.org', path: 'o/r0' }
  f.deps.store.set('run:bitbucket.org/o/r0#1', { ref: { ...bb, number: 1 }, headSha: HEAD, state: 'done', risks: 2 })
  const read: number[] = []
  const given: unknown[] = []
  const adapter = fakeAdapter({
    pullRequestsForBranches: async (r, branches) => new Map(branches.map((b) => [b, [pullOf(r, b, HEAD.slice(0, 12))]])),
    pullRequest: async (r) => (read.push(r.number), { head: { sha: HEAD } } as never),
    awaitingMyReview: async (repos) => (given.push(repos), { rows: [], complete: true })
  })
  const out = await createPulls(f.deps.deps, async (repo) => (repo.kind === 'bitbucket' ? adapter : onGitHub({})(repo))).list()
  assert.deepEqual(out.mine.map((r) => r.review), [{ state: 'done', risks: 2 }, undefined])
  assert.deepEqual([read, given, f.gits()], [[1], [[bb]], 2])
})

// ---- answers of at most 1 MiB, and the workspace the tab opens in ----

const MIB = 1024 * 1024
test('pr.get: 300 comments of 20,000 characters still open the pull request: each is cut, and what does not fit is counted as not shown', async () => {
  const ask = async (text: string, more: number | null) => {
    const threads: Thread[] = Array.from({ length: 300 }, (_, i) => ({ id: `t${i}`, outdated: false, resolved: false, comments: [{ ...comment(text), id: String(i) }] }))
    return createPulls(fakeDeps([]).deps, async () => fakeAdapter({ threads: async () => ({ threads, more }) })).get({ ref })
  }
  for (const text of ['x'.repeat(20_000), '\u0939'.repeat(20_000), '"'.repeat(20_000)]) { // three bytes a letter, two a quote in JSON
    const out = await ask(text, 4)
    assert.ok(Buffer.byteLength(JSON.stringify(out)) < MIB)
    assert.ok(out.threads.length > 10)
    assert.equal(out.threads.length + out.moreComments!, 304)
    assert.deepEqual(out.threads.map((t) => t.id), out.threads.map((_, i) => `t${i}`), 'the first ones, in order')
  }
  assert.equal((await ask('x'.repeat(20_000), null)).moreComments, null)
  const small = await ask('x', 0)
  assert.deepEqual([small.threads.length, small.moreComments], [300, 0])
})

test('pr.file: a new file of 18,000 short lines is "not shown", a shorter one is', async () => {
  const handlers: Record<string, (input: unknown) => Promise<any>> = {}
  const { deps } = fakeDeps([], { secrets: { get: async () => '{"token":"made-up"}' } as never, fetch: (async (url: URL) => Response.json(String(url).includes('/files') ? [file(18_000), file(1_000)] : {})) as never, run: async () => ({ code: 1, stdout: '', stderr: '' }) })
  const file = (n: number) => ({ filename: `f${n}`, status: 'added', additions: n, deletions: 0, patch: `@@ -0,0 +1,${n} @@\n${Array.from({ length: n }, (_, i) => `+line number ${i}`).join('\n')}` })
  register({ panels: { handle: (name: string, h: never) => (handlers[name] = h) }, host: {} } as never, deps)
  const long = await handlers['pr.file']!({ ref, path: 'f18000' })
  assert.deepEqual(long.rows, [])
  assert.match(long.notShown, /too long/)
  const short = await handlers['pr.file']!({ ref, path: 'f1000' })
  assert.deepEqual([short.rows.length, short.notShown], [1_000, undefined])
})

test("review.open: in the focused workspace of the repository, else one on the pull request's branch, else the first; one that is not in focus is shown", async (t) => {
  const dirs = [gitRepo(), gitRepo(), gitRepo(), gitRepo('https://github.com/x/y')]
  t.after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))
  const all = dirs.map((d, i) => ({ ...ws(d, `w${i}`), branch: ['main', 'feature', 'other', 'feature'][i]! }))
  const opens = async (focus: string | undefined, over: object | null, workspaces = all) => {
    const { deps, opened } = fakeDeps(workspaces)
    const shown: string[] = []
    const pullRequest = async () => { if (!over) throw new HostError('502'); return { head: { sha: HEAD, branch: 'feature' }, fromFork: false, ...over } as never }
    await createPulls(deps, async () => fakeAdapter({ pullRequest }), async () => focus, undefined, async (id) => void shown.push(id)).open({ ref })
    return [opened.map((o) => o.workspaceId), shown]
  }
  assert.deepEqual(await opens('w2', {}), [['w2'], []])
  assert.deepEqual(await opens('w3', {}), [['w1'], ['w1']], 'the focused one is of another repository')
  assert.deepEqual(await opens(undefined, {}), [['w1'], ['w1']])
  assert.deepEqual(await opens('w3', { fromFork: true }), [['w0'], ['w0']], "a fork's branch of that name is not this one")
  assert.deepEqual(await opens('w3', null), [['w0'], ['w0']], 'a pull request that cannot be read stops nothing')
})

test('review.open reads the workspaces with the same limit as prs.list, and says so when not all could be read', async () => {
  const f = manyWorkspaces(40, { remote: () => 'https://github.com/x/y', hang: 39, delayMs: 5 })
  const open = createPulls(fakeDeps(f.workspaces, { run: f.fakeRun }).deps, async () => fakeAdapter(), undefined, { EACH_MS: 100 }).open({ ref })
  await assert.rejects(open, /could be read in time/)
  assert.equal(f.most(), LIST_LIMITS.LOOKUPS)
})

// ---- a host or a git that does not do its part ----

// Bitbucket's own adapter over a host that refuses a long address, as bitbucket.org did at 4,700 characters, and any question with `bad` in it.
function bitbucketHost(bad?: string) {
  const asked: { names: string[]; chars: number }[] = []
  let running = 0
  let most = 0
  const transport: Transport = async (r) => {
    if (r.path === '/user') return { status: 200, headers: {}, body: '{"account_id":"me","uuid":"{00000000-0000-4000-8000-000000000001}"}' }
    const q = new URL(r.path, 'https://x').searchParams.get('q')!
    if (q.includes('reviewers.uuid')) return { status: 200, headers: {}, body: '{"values":[]}' }
    const names = [...q.matchAll(/"([^"]+)"/g)].map((m) => m[1]!).filter((n) => n !== 'OPEN')
    asked.push({ names, chars: r.path.length })
    most = Math.max(most, ++running)
    await new Promise((resolve) => setTimeout(resolve, 2))
    running--
    if (r.path.length > 4_000 || (bad !== undefined && names.includes(bad))) return { status: 400, headers: {}, body: '{}' }
    const end = (hash: string, name = 'main') => ({ branch: { name }, commit: { hash }, repository: { full_name: 'o/r0' } })
    return { status: 200, headers: {}, body: JSON.stringify({ values: names.map((n) => ({ id: Number(/\d+/.exec(n)![0]) + 1, title: n, updated_on: '2026-01-01T00:00:00Z', source: end(HEAD.slice(0, 12), n), destination: end('d'.repeat(12)) })) }) }
  }
  return { asked, most: () => most, adapterFor: async (repo: { kind: string }) => (repo.kind === 'bitbucket' ? bitbucket(transport) : onGitHub({})(repo)) }
}

test('prs.list: long branch names, plain or not Latin, go in smaller questions, none refused and none alone; at most 8 at once to one host', async () => {
  for (const name of [(i: number) => `b${i}-${'x'.repeat(70)}`, (i: number) => `b${i}-${'\u0939'.repeat(25)}`]) {
    const f = fewRepos(300, () => 'https://bitbucket.org/o/r0')
    f.workspaces.forEach((w, i) => (w.branch = name(i)))
    const host = bitbucketHost()
    const { deps } = fakeDeps(f.workspaces, { run: async () => ({ code: 0, stdout: 'https://bitbucket.org/o/r0', stderr: '' }) })
    const out = await createPulls(deps, host.adapterFor).list()
    assert.deepEqual([out.mine.length, out.unchecked], [300, undefined])
    assert.ok(host.asked.every(({ names, chars }) => chars < 3_700 && names.length > 1 && names.length <= 50))
    assert.equal(host.most(), LIST_LIMITS.LOOKUPS)
  }
})

test('prs.list: one branch the host refuses leaves only its own workspace unchecked', async () => {
  const f = fewRepos(50, () => 'https://bitbucket.org/o/r0')
  const host = bitbucketHost('b7')
  const { deps } = fakeDeps(f.workspaces, { run: async () => ({ code: 0, stdout: 'https://bitbucket.org/o/r0', stderr: '' }) })
  const out = await createPulls(deps, host.adapterFor).list()
  assert.deepEqual([out.mine.length, out.unchecked], [49, 1])
  assert.ok(host.asked.length < 15, `${host.asked.length} questions`)
})

test("prs.list: Bitbucket's waiting list is not whole when a workspace's git did not answer; without Bitbucket nothing is missing", async () => {
  const f = manyWorkspaces(2, { hang: 1, remote: () => 'https://bitbucket.org/o/r0' })
  const ask = async (adapterFor: Parameters<typeof createPulls>[1]) => (await createPulls(fakeDeps(f.workspaces, { run: f.fakeRun }).deps, adapterFor, undefined, { GIT_MS: 50 }).list()).waitingIncomplete
  assert.equal(await ask(bitbucketHost().adapterFor), true)
  assert.equal(await ask(onGitHub({})), undefined)
})

test('prs.list: eight git reads that hang, as many as run at once, leave only their own workspaces unchecked', async (t) => {
  const f = manyWorkspaces(40, { delayOf: (i) => (i < 8 ? 60_000 : 75) })
  const { out, ms } = await onFakeClock(t, () => createPulls(fakeDeps(f.workspaces, { run: f.fakeRun }).deps, f.adapterFor).list())
  assert.deepEqual([out.mine.length, out.unchecked], [32, 8])
  assert.ok(ms < LIST_LIMITS.ALL_MS)
})

test('review.open: a host that does not answer, and a workspace that cannot be shown, do not keep the tab from opening', async (t) => {
  const dirs = [gitRepo(), gitRepo()]
  t.after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))
  const broken = { hangs: never, fails: () => Promise.reject(new Error('no window')), throws: () => { throw new Error('no such call') } }
  for (const [how, show] of Object.entries(broken)) {
    const { deps, opened, logs } = fakeDeps(dirs.map((d, i) => ws(d, `w${i}`)))
    const pulls = createPulls(deps, async () => fakeAdapter({ pullRequest: never }), undefined, { SOON_MS: 30 }, show)
    assert.deepEqual(await pulls.open({ ref }), { opened: true }, how)
    assert.deepEqual(opened.map((o) => o.workspaceId), ['w0'])
    assert.match(logs.join(), /the workspace was not shown/)
  }
  const { deps, opened } = fakeDeps([ws(dirs[0]!)])
  await assert.rejects(createPulls(deps, never, undefined, { EACH_MS: 30 }).open({ ref }), /timed out/)
  assert.deepEqual(opened, [])
})

test('pr.get stays under 1 MiB whatever is long: the file list, the description, or both with comments; what is cut is said', async () => {
  const files = Array.from({ length: 3_000 }, (_, i) => ({ path: `${i}/${'p'.repeat(170)}`, oldPath: `${i}/${'q'.repeat(170)}`, status: 'renamed' as const, additions: 0, deletions: 0 }))
  const ask = async (body: string, list: typeof files, comments: string[]) => {
    const pullRequest = async () => ({ ref, title: 'T', body, head: { sha: HEAD, branch: 'b' }, base: { sha: 'd'.repeat(40), branch: 'main' } }) as never
    const threads: Thread[] = comments.map((text, i) => ({ id: `t${i}`, outdated: false, resolved: false, comments: [{ ...comment(text), id: String(i) }] }))
    const out = await createPulls(fakeDeps([]).deps, async () => fakeAdapter({ pullRequest, files: async () => ({ files: list, complete: true }), threads: async () => ({ threads, more: 0 }) })).get({ ref })
    assert.ok(Buffer.byteLength(JSON.stringify(out)) < MIB)
    return out
  }
  const all = await ask('\u0939'.repeat(MIB), files, Array(60).fill('y'.repeat(20_000)))
  assert.ok(all.files.length > 1_000 && all.files.length < 3_000)
  assert.equal(all.complete, false)
  assert.match(all.pr.body, /^\u0939{10000,}\n\n\[The rest of the description is not shown/)
  assert.equal(all.threads.length + all.moreComments!, 60)
  const usual = await ask('\u0939'.repeat(65_536), files.slice(0, 500), [])
  assert.deepEqual([usual.pr.body.length, usual.files.length, usual.complete], [65_536, 500, true], 'the longest description GitHub takes is whole')
  const huge = await ask('', [], ['z'.repeat(1_000_000), ...Array(50).fill('short')])
  assert.deepEqual([huge.threads.length, huge.moreComments], [51, 0], 'one huge comment is cut and hides nothing')
})

test('pr.get: a title of 1.5 MB, and any other single text as long, still give an answer under 1 MiB, and what is cut says so', async () => {
  const long = 'L'.repeat(1_500_000)
  const usual = { ref, url: 'https://github.com/o/r/pull/7', title: 'T', body: '', author: 'a', head: { sha: HEAD, branch: 'b' }, base: { sha: 'd'.repeat(40), branch: 'main' }, reviewers: [{ login: 'r', verdict: 'none' }] }
  const ask = async (over: object, me = 'me') => {
    const out = await createPulls(fakeDeps([]).deps, async () => fakeAdapter({ me: async () => me, pullRequest: async () => ({ ...usual, ...over }) as never })).get({ ref })
    assert.ok(Buffer.byteLength(JSON.stringify(out)) < MIB)
    return out.pr
  }
  const all = { title: long, author: long, body: long, head: { sha: HEAD, branch: long }, base: { ...usual.base, branch: long } }
  for (const [name, value] of Object.entries(all)) await ask({ [name]: value })
  const pr = await ask({ ...all, url: `https://github.com/${long}`, reviewers: Array(5_000).fill({ login: long, verdict: 'none' }) }, long)
  for (const text of [pr.title, pr.author, pr.head.branch, pr.base.branch]) assert.match(text, /^L{1000}… \[cut: open it on the host\]$/)
  assert.deepEqual([pr.head.sha, pr.url, pr.reviewers.at(-1)], [HEAD, '', { login: '[4800 more not shown]', verdict: 'none' }])
  assert.deepEqual(await ask({}), usual)
})

test("pr.get: a stranger's long comments, however sized, do not push a later short one out; a cut one says so and keeps its address and agent; the summary is whole", async () => {
  const text = (bytes: number) => 'x'.repeat(bytes)
  const asThread = (body: string, i: number): Thread => ({ id: `t${i}`, outdated: false, resolved: false, comments: [{ id: String(i), login: 'stranger', body, createdAt: '', url: `https://github.com/o/r/pull/7#c${i}` }] })
  for (const sizes of [[900_000], Array(14).fill(64_000), [...Array(14).fill(64_000), 20_000, 4_000, 900, 300, 100]]) {
    const threads = [...sizes.map(text), `${text(50_000)}\n\n[//]: # (tandem:v1 actor=agent name=claude)`, 'DO NOT MERGE'].map(asThread)
    const out = await createPulls(fakeDeps([]).deps, async () => fakeAdapter({ threads: async () => ({ threads, more: 0 }) })).get({ ref })
    const [first, agent, last] = [out.threads[0]!, out.threads.at(-2)!, out.threads.at(-1)!].map((t) => t.comments[0]!)
    assert.equal(out.moreComments, 0)
    assert.deepEqual([last!.body, last!.cut], ['DO NOT MERGE', undefined])
    assert.deepEqual([first!.cut, first!.url], [true, 'https://github.com/o/r/pull/7#c0'])
    assert.match(first!.body, /^x{4000,}\n\n\[The rest of the comment is not shown/)
    assert.deepEqual([agent!.agent, agent!.cut], ['claude', true])
  }
  // Tandem's own summary is given apart, whole, however long its comment is.
  const summary: Summary = { headSha: HEAD, agent: 'claude', bullets: [{ topic: 'change', text: 'Adds.' }, { topic: 'size', text: 'One.' }], recommendation: 'comment', notRead: Array.from({ length: 50 }, (_, i) => `${i}/${'p'.repeat(280)}`), moreRisks: 0 }
  const threads = [...Array(200).fill(text(64_000)), renderSummary(summary)].map(asThread)
  threads.at(-1)!.comments[0] = { ...threads.at(-1)!.comments[0]!, login: 'me', editedByOther: false }
  const out = await createPulls(fakeDeps([]).deps, async () => fakeAdapter({ threads: async () => ({ threads, more: 0 }) })).get({ ref })
  assert.ok(Buffer.byteLength(renderSummary(summary)) > 16 * 1024)
  assert.deepEqual(out.summary, summary)
  assert.ok(out.moreComments! > 0)
})

test('a comment author\'s login over 1,000 characters is cut like the other long fields', async () => {
  const long = 'x'.repeat(5000)
  const threads = [{ id: 't', outdated: false, resolved: false, comments: [comment('fine', long)] }]
  const out = await createPulls(fakeDeps([]).deps, async () => fakeAdapter({ threads: async () => ({ threads, more: 0 }) })).get({ ref })
  const login = out.threads[0]!.comments[0]!.login
  assert.ok(login.length < 1100 && login.startsWith('x'.repeat(1000)) && login.endsWith('[cut: open it on the host]'), String(login.length))
})

// ---- Projects hidden in Orca (0.1.1) ----
// Workspace i is of project p<i>, in repository o/r<i> unless `remote` says otherwise; the waiting list has one row in each of `waiting`.
function withHidden(n: number, hidden: string[] | null | Error, opts: { waiting?: string[]; remote?: (i: number) => string | null; hang?: number; delayMs?: number; delayOf?: (i: number) => number; allMs?: number } = {}) {
  const f = manyWorkspaces(n, opts)
  const { deps, logs } = fakeDeps(f.workspaces.map((w, i) => ({ ...w, projectId: `p${i}` })), {
    run: f.fakeRun,
    hiddenProjects: async () => {
      if (hidden instanceof Error) throw hidden
      return hidden
    }
  })
  const asked: string[] = []
  const adapterFor = async (repo: { kind: string; path: string }) => {
    if (repo.path !== '') return (asked.push(repo.path), f.adapterFor(repo))
    if (repo.kind !== 'github') throw new HostError('Not signed in', 401)
    return fakeAdapter({ awaitingMyReview: async () => ({ rows: (opts.waiting ?? []).map((path) => ({ ref: { ...ref, path, number: 9 }, title: path, updatedAt: 0 })), complete: true }) })
  }
  return { pulls: createPulls(deps, adapterFor as never, async () => undefined, { ...LIST_LIMITS, GIT_MS: 500, ALL_MS: opts.allMs ?? 4_000 }), asked, logs }
}
const paths = (rows: { ref: PullRequestRef }[]) => rows.map((r) => r.ref.path).sort()

test('prs.list skips projects hidden in Orca: neither yours nor waiting, the host is not asked about them, and what was left out is counted', async () => {
  const w = withHidden(3, ['p1'], { waiting: ['o/r0', 'O/R1', 'x/y'] })
  const out = await w.pulls.list()
  assert.deepEqual(paths(out.mine), ['o/r0', 'o/r2'])
  assert.deepEqual(paths(out.waiting), ['o/r0', 'x/y'], 'a repository not in Orca at all is still listed')
  assert.equal(out.hiddenWaiting, 1)
  assert.equal(out.hiddenUnknown, undefined)
  assert.equal(out.unchecked, undefined, 'a hidden workspace is not "not checked"')
  assert.ok(!w.asked.includes('o/r1'))
  assert.deepEqual(paths((await w.pulls.awaiting()).rows), ['o/r0', 'x/y'], 'the hourly check leaves them out too')
})

test('prs.list: nothing hidden says nothing; a repository that is also in a shown project stays', async () => {
  const none = await withHidden(2, [], { waiting: ['o/r1'] }).pulls.list()
  assert.deepEqual([none.hiddenWaiting, none.hiddenUnknown, none.waiting.length, none.mine.length], [undefined, undefined, 1, 2])
  const twice = await withHidden(2, ['p1'], { waiting: ['o/r7'], remote: () => 'https://github.com/o/r7' }).pulls.list()
  assert.deepEqual([twice.waiting.length, twice.mine.length, twice.hiddenWaiting], [1, 1, undefined])
})

test("prs.list: Orca does not say which are hidden, fails, or a hidden one's repository cannot be read: everything is listed and the panel is told", async () => {
  for (const hidden of [null, new Error('unknown_method')]) {
    const out = await withHidden(2, hidden, { waiting: ['o/r1'] }).pulls.list()
    assert.deepEqual([out.mine.length, out.waiting.length, out.hiddenUnknown], [2, 1, 'orca'])
  }
  const out = await withHidden(2, ['p1'], { waiting: ['o/r1'], hang: 1 }).pulls.list()
  assert.deepEqual([out.mine.length, out.waiting.length, out.hiddenUnknown], [1, 1, 'git'])
})

test('prs.list: a waiting pull request in a hidden project is left out and counted on every host, Bitbucket included, which is asked about the hidden repository too', async () => {
  for (const [kind, host] of [['github', 'github.com'], ['gitlab', 'gitlab.com'], ['bitbucket', 'bitbucket.org']] as const) {
    const f = manyWorkspaces(2, { remote: (i) => `https://${host}/o/r${i}` })
    const { deps } = fakeDeps(f.workspaces.map((w, i) => ({ ...w, projectId: `p${i}` })), { run: f.fakeRun, hiddenProjects: async () => ['p1'] })
    const row = (path: string) => ({ ref: { kind, host, path, number: 9 }, title: path, updatedAt: 0 })
    const adapterFor = async (repo: { kind: string; path: string }) => {
      if (repo.kind !== kind) throw new HostError('Not signed in', 401)
      return fakeAdapter({
        pullRequestForBranch: async () => null,
        // As the real ones: Bitbucket answers for the repositories it is asked about, the others for all there are.
        awaitingMyReview: async (repos) => ({ rows: kind === 'bitbucket' ? repos.map((r) => row(r.path)) : [row('o/r0'), row('o/r1')], complete: true })
      })
    }
    const out = await createPulls(deps, adapterFor as never).list()
    assert.deepEqual([paths(out.waiting), out.hiddenWaiting, out.hiddenUnknown], [['o/r0'], 1, undefined], kind)
  }
})

test("prs.list: a hidden project's git may take longer than a shown one's before it is given up, so the filter holds", async () => {
  const slow = () => 800 // over GIT_MS (500 here), within the time the list has
  const out = await withHidden(2, ['p1'], { waiting: ['o/r1'], delayOf: slow }).pulls.list()
  assert.equal(out.unchecked, 1, 'the shown one was given up')
  assert.deepEqual([out.waiting, out.hiddenWaiting, out.hiddenUnknown], [[], 1, undefined])
})

test('prs.list on a full, slow computer: the hidden projects are read before the shown ones, so what is cut is "not checked", never the filter', async () => {
  const w = withHidden(200, ['p199'], { waiting: ['o/r199'], delayMs: 100, allMs: 2_000 })
  const out = await w.pulls.list()
  assert.ok((out.unchecked ?? 0) > 0, 'time did run out')
  assert.deepEqual([out.waiting, out.hiddenWaiting, out.hiddenUnknown], [[], 1, undefined])
})
