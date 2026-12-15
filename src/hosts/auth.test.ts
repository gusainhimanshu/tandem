import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Deps, Json, RunResult } from '../core/deps.ts'
import { register } from '../handlers/auth.ts'
import { createAuth, IN_MEMORY, NONE_MS, tokenKey } from './auth.ts'

const TOKEN = 'fixture-token-not-real-123'
const WRONG = 'fixture-token-wrong-456'

type Options = { gh?: 'in' | 'out' | 'missing'; glab?: 'in' | 'out' | 'missing'; protection?: 'os-keyring' | 'unavailable'; secrets?: Record<string, string>
  remotes?: Record<string, string> } // workspace folder: its origin URL

function fakeDeps(o: Options = {}) {
  const runs: { cmd: string; args: string[]; input?: string }[] = []
  const fetches: { url: string; headers: Record<string, string> }[] = []
  const logs: string[] = []
  const posts: Json[] = []
  const secrets = new Map(Object.entries(o.secrets ?? {}))
  const secretSets: string[] = []
  const storage = new Map<string, Json>()
  const cli = (state: Options['gh']): RunResult =>
    state === 'in' ? { code: 0, stdout: '', stderr: '' } : state === 'out' ? { code: 1, stdout: '', stderr: 'not logged in' } : { code: 'ENOENT', stdout: '', stderr: '' }
  const clock = { t: 0 }
  const deps = {
    now: () => clock.t,
    log: (m: string) => logs.push(m),
    storage: {
      get: async (k: string) => storage.get(k) ?? null,
      set: async (k: string, v: Json) => void storage.set(k, v),
      delete: async (k: string) => void storage.delete(k),
      keys: async () => [...storage.keys()]
    },
    secrets: {
      get: async (k: string) => secrets.get(k) ?? null,
      set: async (k: string, v: string) => {
        secretSets.push(k)
        if ((o.protection ?? 'os-keyring') === 'unavailable') throw new Error('no keychain')
        secrets.set(k, v)
      },
      delete: async (k: string) => void secrets.delete(k),
      protection: async () => o.protection ?? 'os-keyring'
    },
    settings: { get: async () => undefined },
    run: async (cmd: string, args: string[], options: { input?: string; withoutEnv?: string[] } = {}) => {
      runs.push({ cmd, args, input: options.input })
      if (args[0] === 'auth') return cli(cmd === 'gh' ? o.gh : o.glab)
      if (cmd === 'git') {
        const url = o.remotes?.[(options as { cwd?: string }).cwd ?? '']
        return url ? { code: 0, stdout: `${url}\n`, stderr: '' } : { code: 2, stdout: '', stderr: '' }
      }
      if (cmd === 'gh' && args.at(-1) === '/user') return { code: 0, stdout: 'HTTP/2.0 200 OK\n\n{"login":"cli-fixture"}', stderr: '' }
      return { code: 'ENOENT', stdout: '', stderr: '' }
    },
    fetch: (async (input: URL, init: RequestInit) => {
      const headers = init.headers as Record<string, string>
      fetches.push({ url: String(input), headers })
      return headers.Authorization === `Bearer ${TOKEN}` ? new Response('{"login":"token-fixture","username":"token-fixture"}') : new Response('{"message":"Bad credentials"}', { status: 401 })
    }) as typeof fetch,
    workspaces: async () => [
      // As a live workspace.list sends them: a local worktree is hostId 'local', a project-group folder null.
      ...Object.keys(o.remotes ?? {}).map((path) => ({ id: path, kind: 'worktree' as const, path, branch: 'main', hostId: path === '/w/folder' ? null : 'local' })),
      { id: 'remote-machine', kind: 'worktree' as const, path: '/srv/x', branch: 'main', hostId: 'ssh-box' }
    ],
    terminals: async () => [],
    launchAgent: async () => ({ terminalId: '' }),
    openEditor: async () => {},
    setStatus: async () => {},
    post: (_e: string, p: Json) => void posts.push(p)
  } satisfies Deps
  return { deps, runs, fetches, logs, posts, secrets, secretSets, storage, clock }
}

const row = async (deps: Deps, host: string) => (await createAuth(deps).status()).find((r) => r.host === host)!

test('GitHub: a signed-in gh comes first, even with a token stored', async () => {
  const f = fakeDeps({ gh: 'in', secrets: { [tokenKey('https://github.com')]: JSON.stringify({ token: TOKEN }) } })
  assert.deepEqual(await row(f.deps, 'github.com'), { host: 'github.com', kind: 'github', source: 'cli', needed: false, tokenStored: true, login: 'cli-fixture' })
  assert.equal(f.fetches.length, 0)
  assert.deepEqual(f.runs[0]!.args, ['auth', 'status', '--hostname', 'github.com'])
})

test('GitHub: gh signed out or missing → the stored token → none', async () => {
  for (const gh of ['out', 'missing'] as const) {
    const f = fakeDeps({ gh, secrets: { [tokenKey('https://github.com')]: JSON.stringify({ token: TOKEN }) } })
    assert.deepEqual(await row(f.deps, 'github.com'), { host: 'github.com', kind: 'github', source: 'token', needed: false, tokenStored: true, login: 'token-fixture' })
    assert.equal(f.fetches[0]!.url, 'https://api.github.com/user')
    assert.equal(f.fetches[0]!.headers.Authorization, `Bearer ${TOKEN}`)
    assert.equal((await row(fakeDeps({ gh }).deps, 'github.com')).source, 'none')
  }
})

test('GitLab: a signed-in glab first, then a stored token, then none', async () => {
  const key = tokenKey('https://gitlab.com')
  assert.equal((await row(fakeDeps({ glab: 'in' }).deps, 'gitlab.com')).source, 'cli')
  const f = fakeDeps({ glab: 'missing', secrets: { [key]: JSON.stringify({ token: TOKEN }) } })
  const r = await row(f.deps, 'gitlab.com')
  assert.equal(r.source, 'token')
  assert.equal(r.login, 'token-fixture')
  assert.equal((await row(fakeDeps({ glab: 'out' }).deps, 'gitlab.com')).source, 'none')
  assert.ok(fakeDeps().runs.every((x) => x.cmd !== 'glab' || x.args.includes('gitlab.com')))
})

test('Bitbucket: no CLI step; a stored token, else none', async () => {
  const f = fakeDeps({ gh: 'in', glab: 'in', secrets: { [tokenKey('https://bitbucket.org')]: JSON.stringify({ token: TOKEN, email: 'a@fixture.test' }) } })
  // Bitbucket takes email and token as Basic, and only its API host is ever asked.
  const asked: string[] = []
  f.deps.fetch = (async (input: URL, init: RequestInit) => {
    asked.push(String(input))
    const ok = (init.headers as Record<string, string>).Authorization === `Basic ${Buffer.from(`a@fixture.test:${TOKEN}`).toString('base64')}`
    return ok ? new Response('{"account_id":"token-fixture"}') : new Response('{}', { status: 401 })
  }) as typeof fetch
  const auth = createAuth(f.deps)
  const before = f.runs.length
  const { source, login } = (await auth.status()).find((r) => r.host === 'bitbucket.org')!
  assert.deepEqual([source, login, asked], ['token', 'token-fixture', ['https://api.bitbucket.org/2.0/user']])
  assert.ok(f.runs.slice(before).every((x) => !x.args.includes('bitbucket.org')))
  assert.equal((await row(fakeDeps().deps, 'bitbucket.org')).source, 'none')
})

test('a token is refused for a host the user did not add, or of another kind; nothing is sent', async () => {
  const f = fakeDeps()
  const auth = createAuth(f.deps)
  await assert.rejects(auth.setToken({ host: 'git.fixture.test', kind: 'gitlab', token: TOKEN }), /not a GitLab host you added/)
  await assert.rejects(auth.setToken({ host: 'gitlab.com', kind: 'github', token: TOKEN }), /not a GitHub host you added/)
  await assert.rejects(auth.setToken({ host: 'github.com.evil.example', kind: 'github', token: TOKEN }), /not a GitHub host you added/)
  await assert.rejects(auth.setToken({ host: 'github.com', kind: 'nope', token: TOKEN }), /not a host kind/)
  await assert.rejects(auth.setToken({ host: 'github.com', kind: 'github', token: 'has space' }), /does not look like a token/)
  assert.equal(f.fetches.length, 0)
  assert.equal(f.secretSets.length, 0)
  // Once added, the host is known, and its token goes there and nowhere else.
  assert.deepEqual(await auth.addHost({ webUrl: 'https://git.fixture.test/' }), { host: 'git.fixture.test', added: true })
  await auth.setToken({ host: 'git.fixture.test', kind: 'gitlab', token: TOKEN })
  assert.deepEqual(f.fetches.map((x) => x.url), ['https://git.fixture.test/api/v4/user'])
  assert.deepEqual(f.secretSets, [tokenKey('https://git.fixture.test')])
})

test('hosts.add takes only an https web address that is not a built-in host', async () => {
  const auth = createAuth(fakeDeps().deps)
  for (const webUrl of [
    'http://git.fixture.test', 'https://u:p@git.fixture.test', 'https://git.fixture.test/?x=1', 'not a url', 'https://GitHub.com./', 42,
    'https://api.github.com', 'https://gitlab.com.:443', 'https://127.0.0.1:47811', 'https://localhost', 'https://[::1]/',
    'https://xn--gthub-n4a.com', 'https://g\u0131thub.com', 'https://' + 'a'.repeat(2050) + '.test', { toString: () => 'https://git.fixture.test' }
  ]) {
    await assert.rejects(auth.addHost({ webUrl }))
  }
  assert.deepEqual(await auth.addHost({ webUrl: 'https://Git.Fixture.test:8443/gitlab/' }), { host: 'git.fixture.test:8443', added: true })
  assert.deepEqual(await auth.addHost({ webUrl: 'https://git2.fixture.test.:8443' }), { host: 'git2.fixture.test:8443', added: true })
})

test('a token is checked with me(); a refused one is not kept', async () => {
  const f = fakeDeps({ gh: 'out' })
  const auth = createAuth(f.deps)
  await assert.rejects(auth.setToken({ host: 'github.com', kind: 'github', token: WRONG }), /answered 401/)
  assert.equal(f.secrets.size, 0)
  assert.deepEqual(await auth.setToken({ host: 'github.com', kind: 'github', token: TOKEN }), { ok: true })
  assert.deepEqual([...f.secrets.keys()], ['token:https://github.com:443'])
  assert.equal((await auth.status()).find((r) => r.host === 'github.com')!.source, 'token')
  await auth.clearToken({ host: 'github.com' })
  assert.equal(f.secrets.size, 0)
  assert.equal((await auth.status()).find((r) => r.host === 'github.com')!.source, 'none')
})

test('with no keychain the token is kept in memory only, never stored, and status says it will be asked for again', async () => {
  const f = fakeDeps({ gh: 'missing', protection: 'unavailable' })
  const auth = createAuth(f.deps)
  await auth.setToken({ host: 'github.com', kind: 'github', token: TOKEN })
  assert.deepEqual(f.secretSets, [])
  assert.equal(f.secrets.size, 0)
  assert.ok(!JSON.stringify([...f.storage]).includes(TOKEN))
  assert.deepEqual((await auth.status()).find((r) => r.host === 'github.com'), {
    host: 'github.com', kind: 'github', source: 'token', needed: false, tokenStored: true, login: 'token-fixture', problem: IN_MEMORY
  })
  assert.equal((await row(f.deps, 'github.com')).source, 'none') // a new worker (Orca restarted) has it no more
})

test('a token is found only under its own scheme, host and port', async () => {
  assert.equal(tokenKey('https://git.fixture.test/gitlab'), 'token:https://git.fixture.test:443')
  assert.equal(tokenKey('https://git.fixture.test:8443'), 'token:https://git.fixture.test:8443')
  const f = fakeDeps({
    glab: 'missing',
    secrets: {
      'token:https://git.fixture.test:8443': JSON.stringify({ token: TOKEN }),
      'token:http://git.fixture.test:443': JSON.stringify({ token: TOKEN }),
      'token:https://fixture.test:443': JSON.stringify({ token: TOKEN })
    }
  })
  const auth = createAuth(f.deps)
  await auth.addHost({ webUrl: 'https://git.fixture.test' })
  assert.equal((await auth.status()).find((r) => r.host === 'git.fixture.test')!.source, 'none')
  assert.equal(f.fetches.length, 0)
})

test('no handler returns a token, and nothing logs one or puts one in an argument, an error or storage', async () => {
  const f = fakeDeps({ gh: 'out', protection: 'unavailable' })
  const handlers: Record<string, (input: unknown) => unknown> = {}
  register({ panels: { handle: (name: string, h: any) => void (handlers[name] = h) } } as any, f.deps)
  const outputs: unknown[] = []
  const call = async (name: string, input?: unknown) => {
    try {
      outputs.push(await handlers[name]!(input))
    } catch (error) {
      outputs.push(String(error), (error as Error).stack)
    }
  }
  await call('auth.setToken', { host: 'github.com', kind: 'github', token: WRONG })
  await call('auth.setToken', { host: 'gitlab.com', kind: 'gitlab', token: WRONG })
  await call('auth.setToken', { host: 'bitbucket.org', kind: 'bitbucket', token: WRONG, email: 'a@fixture.test' })
  await call('auth.setToken', { host: 'nowhere.fixture.test', kind: 'gitlab', token: WRONG })
  await call('auth.setToken', { host: 'github.com', kind: 'github', token: TOKEN })
  await call('auth.status')
  await call('hosts.add', { webUrl: 'https://git.fixture.test' })
  await call('auth.clearToken', { host: 'github.com' })
  await call('auth.status')
  const everything = JSON.stringify({ outputs, logs: f.logs, posts: f.posts, storage: [...f.storage], runs: f.runs })
  for (const token of [TOKEN, WRONG, Buffer.from(`a@fixture.test:${WRONG}`).toString('base64')]) {
    assert.ok(!everything.includes(token), 'a token leaked')
  }
  assert.ok(outputs.some((o) => JSON.stringify(o)?.includes('token-fixture')), 'the token was used')
})

test('a failed connect leaves one log line with the reason, with no token, email or unknown host in it; one that works leaves none', async () => {
  const f = fakeDeps()
  const auth = createAuth(f.deps)
  const line = async (input: Record<string, unknown>) => {
    f.logs.length = 0
    await assert.rejects(auth.setToken({ kind: 'bitbucket', host: 'bitbucket.org', token: WRONG, email: 'a@fixture.test', ...input }))
    assert.equal(f.logs.length, 1)
    for (const secret of [WRONG, TOKEN, 'a@fixture.test']) assert.ok(!f.logs[0]!.includes(secret), f.logs[0])
    return f.logs[0]
  }
  assert.equal(await line({}), 'connect to bitbucket.org failed: Bitbucket GET /user answered 401')
  assert.match((await line({ email: 'no-address' }))!, /needs your Atlassian account email/)
  assert.equal(await line({ host: TOKEN }), 'connect to a host failed: not a host the user added') // pasted into the wrong field
  f.deps.fetch = (async () => new Response(JSON.stringify({ error: { message: `no ${WRONG} for a@fixture.test` } }), { status: 403 })) as typeof fetch
  assert.equal(await line({}), 'connect to bitbucket.org failed: Bitbucket GET /user answered 403: no ••• for •••')
  f.deps.fetch = (async () => new Response('{"account_id":"x"}')) as typeof fetch
  f.logs.length = 0
  await auth.setToken({ kind: 'bitbucket', host: 'bitbucket.org', token: TOKEN, email: 'a@fixture.test' })
  assert.deepEqual(f.logs, [])
})

test('needed: a host an open workspace\'s remote points at, or one the user added; every built-in host is still listed', async () => {
  const f = fakeDeps({ remotes: { '/w/one': 'git@github.com:fixture-owner/fixture-repo.git', '/w/two': 'ssh://git@git.fixture.test:2222/g/p', '/w/three': 'not a remote', '/w/folder': 'https://bitbucket.org/w/r' } })
  const auth = createAuth(f.deps)
  await auth.addHost({ webUrl: 'https://git.fixture.test:8443' })
  await auth.addHost({ webUrl: 'https://unused.fixture.test' })
  const needed = Object.fromEntries((await auth.status()).map((r) => [r.host, r.needed]))
  assert.deepEqual(needed, { 'github.com': true, 'gitlab.com': false, 'bitbucket.org': true, 'git.fixture.test:8443': true, 'unused.fixture.test': true })
  assert.ok(!f.runs.some((r) => r.cmd === 'git' && r.args.includes('/srv/x'))) // not run for a workspace on another machine
})

test('a revoked or rejected stored token shows as not signed in', async () => {
  const f = fakeDeps({ gh: 'out', secrets: { [tokenKey('https://github.com')]: JSON.stringify({ token: WRONG }) } })
  const r = await row(f.deps, 'github.com')
  assert.equal(r.source, 'none')
  assert.equal(r.login, undefined)
  assert.match(r.problem!, /refused the sign-in \(401\)/)
  assert.equal(r.tokenStored, true, 'so the panel can still forget it')
})

test('tokenStored: true with gh signed in and a token kept, false with none kept', async () => {
  const key = tokenKey('https://github.com')
  assert.equal((await row(fakeDeps({ gh: 'in', secrets: { [key]: JSON.stringify({ token: TOKEN }) } }).deps, 'github.com')).tokenStored, true)
  assert.equal((await row(fakeDeps({ gh: 'in' }).deps, 'github.com')).tokenStored, false)
  assert.equal((await row(fakeDeps({ gh: 'out' }).deps, 'gitlab.com')).tokenStored, false)
})

test('a 401 from any call checks the auth order again on the next call, not only through status', async () => {
  const key = tokenKey('https://github.com')
  const repo = { kind: 'github' as const, host: 'github.com', path: 'fixture-owner/fixture-repo' }
  const revoked = fakeDeps({ gh: 'out', secrets: { [key]: JSON.stringify({ token: WRONG }) } })
  const auth2 = createAuth(revoked.deps)
  await assert.rejects((await auth2.adapter(repo)).me(), /answered 401/)
  revoked.secrets.delete(key)
  await assert.rejects(auth2.adapter(repo), /Not signed in/) // after the 401 the order was checked again
})

test('a stored Bitbucket token without its email is not used', async () => {
  const f = fakeDeps({ secrets: { [tokenKey('https://bitbucket.org')]: JSON.stringify({ token: TOKEN }) } })
  assert.equal((await row(f.deps, 'bitbucket.org')).source, 'none')
})


test('status asks every host at the same time, so one host that does not answer holds up no other', async () => {
  const f = fakeDeps()
  const auth = createAuth(f.deps)
  await auth.addHost({ webUrl: 'https://git.fixture.test' })
  // Each CLI check answers only once all three (gh, glab for gitlab.com and for the added host) have started.
  let started = 0
  let serial = false
  let release!: () => void
  const all = new Promise<void>((r) => (release = r))
  const inner = f.deps.run
  f.deps.run = async (cmd, args, options) => {
    if (args[0] !== 'auth') return inner(cmd, args, options)
    if (++started === 3) release()
    const ok = await Promise.race([all.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 1000))])
    if (!ok) serial = true
    return { code: 1, stdout: '', stderr: '' }
  }
  const rows = await auth.status()
  assert.equal(serial, false, 'the host checks ran one after another')
  assert.equal(started, 3)
  assert.deepEqual(rows.map((r) => r.host), ['github.com', 'gitlab.com', 'bitbucket.org', 'git.fixture.test']) // order kept
})


test('status reads every workspace\'s remote, at most 8 git processes at a time', async () => {
  const remotes = Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`/w/${i}`, i === 149 ? 'git@github.com:fixture-owner/last.git' : 'not a remote']))
  const f = fakeDeps({ remotes })
  const inner = f.deps.run
  let running = 0
  let most = 0
  f.deps.run = async (cmd, args, options) => {
    if (cmd !== 'git') return inner(cmd, args, options)
    most = Math.max(most, ++running)
    await new Promise((r) => setTimeout(r, 1))
    running--
    return inner(cmd, args, options)
  }
  const rows = await createAuth(f.deps).status()
  assert.equal(f.runs.filter((r) => r.cmd === 'git').length, 150)
  assert.equal(most, 8)
  assert.equal(rows.find((r) => r.host === 'github.com')!.needed, true) // the last workspace was read too
})

test('signing in to gh after Tandem started counts at the next panel load; within one load gh is asked once', async () => {
  const o: Options = { gh: 'out' }
  const f = fakeDeps(o)
  const auth = createAuth(f.deps)
  const asks = () => f.runs.filter((r) => r.cmd === 'gh' && r.args[0] === 'auth').length
  const repo = { kind: 'github' as const, host: 'github.com', path: 'fixture-owner/fixture-repo' }
  const github = async () => (await auth.status()).find((r) => r.host === 'github.com')!
  // One panel load, signed out: auth.status and one adapter() per workspace share one ask.
  assert.equal((await github()).source, 'none')
  await Promise.all(Array.from({ length: 150 }, () => auth.adapter(repo).catch(() => null)))
  assert.equal(asks(), 1)
  o.gh = 'in' // `gh auth login` in a terminal, with the plugin running
  f.clock.t += NONE_MS // the next load
  assert.deepEqual([(await github()).source, (await github()).login], ['cli', 'cli-fixture'])
  assert.equal(await (await auth.adapter(repo)).me(), 'cli-fixture')
  // A signed-in answer is kept: gh is not asked again, however late.
  const before = asks()
  f.clock.t += 10 * NONE_MS
  await auth.adapter(repo)
  assert.equal(asks(), before)
})

test('a failed connect leaves the host list alone: the worker keeps a host it did not add in that call', async () => {
  const f = fakeDeps({ glab: 'out' })
  const auth = createAuth(f.deps)
  await auth.addHost({ webUrl: 'https://git.fixture.test/gitlab' })
  await assert.rejects(auth.setToken({ host: 'git.fixture.test', kind: 'gitlab', token: WRONG }))
  assert.deepEqual(await f.deps.storage.get('hosts'), [{ host: 'git.fixture.test', web: 'https://git.fixture.test/gitlab' }]) // the path too
  // Forget drops an added host (with or without a token); on a built-in host only the token.
  await auth.clearToken({ host: 'git.fixture.test' })
  assert.deepEqual(await f.deps.storage.get('hosts'), [])
  await auth.clearToken({ host: 'github.com' })
  assert.ok((await auth.status()).some((r) => r.host === 'github.com'))
})

test('Forget fails, and keeps the host, when the token cannot be deleted', async () => {
  const key = tokenKey('https://git.fixture.test')
  const f = fakeDeps({ glab: 'out', secrets: { [key]: JSON.stringify({ token: TOKEN }) } })
  f.deps.secrets.delete = async () => {
    throw new Error('keychain locked')
  }
  const auth = createAuth(f.deps)
  await auth.addHost({ webUrl: 'https://git.fixture.test' })
  await assert.rejects(auth.clearToken({ host: 'git.fixture.test' }), /could not forget the token for git.fixture.test: it is still stored/)
  assert.deepEqual(((await f.deps.storage.get('hosts')) as { host: string }[]).map((h) => h.host), ['git.fixture.test'])
  assert.equal((await auth.status()).find((r) => r.host === 'git.fixture.test')!.tokenStored, true)
})

test('a host that does not answer shows "did not answer" on its own row; the others come at once', async () => {
  const f = fakeDeps({ gh: 'in' })
  const inner = f.deps.run
  f.deps.run = (cmd, args, options) => (cmd === 'glab' && args.includes('git.fixture.test') ? new Promise(() => {}) : inner(cmd, args, options)) // silent
  const auth = createAuth(f.deps, 50)
  await auth.addHost({ webUrl: 'https://git.fixture.test' })
  const started = Date.now()
  const rows = await auth.status()
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`)
  assert.deepEqual(rows.find((r) => r.host === 'github.com'), { host: 'github.com', kind: 'github', source: 'cli', needed: false, tokenStored: false, login: 'cli-fixture' })
  const silent = rows.find((r) => r.host === 'git.fixture.test')!
  assert.equal(silent.source, 'none')
  assert.match(silent.problem!, /git.fixture.test did not answer within 0.05 seconds/)
  assert.equal(silent.needed, true)
})

test('an added host whose name repeats a built-in host as labels is refused', async () => {
  const auth = createAuth(fakeDeps().deps)
  for (const webUrl of ['https://gitlab.com.evil.example', 'https://github.com.x.example', 'https://code.bitbucket.org.example']) {
    await assert.rejects(auth.addHost({ webUrl }), /belongs to a host Tandem already knows|repeats/, webUrl)
  }
  assert.deepEqual(await auth.addHost({ webUrl: 'https://gitlab.example.com' }), { host: 'gitlab.example.com', added: true })
})

test('a person asking (fresh) gets past a kept "not signed in" at once: at 1 s, 4 s and 9.999 s; a passive load still shares it', async () => {
  for (const later of [1000, 4000, NONE_MS - 1]) {
    const o: Options = { gh: 'out' }
    const f = fakeDeps(o)
    const auth = createAuth(f.deps)
    const asks = () => f.runs.filter((r) => r.cmd === 'gh' && r.args[0] === 'auth').length
    const github = async (input?: unknown) => (await auth.status(input)).find((r) => r.host === 'github.com')!
    const repo = { kind: 'github' as const, host: 'github.com', path: 'fixture-owner/fixture-repo' }
    // A signed-out panel load with 150 workspaces: one gh ask.
    assert.equal((await github()).source, 'none')
    await Promise.all(Array.from({ length: 150 }, () => auth.adapter(repo).catch(() => null)))
    assert.equal(asks(), 1)
    o.gh = 'in' // `gh auth login`
    f.clock.t = later
    assert.equal((await github()).source, 'none', 'a passive load shares the kept answer')
    assert.equal(asks(), 1)
    assert.deepEqual([(await github({ fresh: true })).source, asks()], ['cli', 2], `Check now at ${later} ms`)
    assert.equal(await (await auth.adapter(repo)).me(), 'cli-fixture')
  }
})

test('hosts.add says whether the host is new: listed already, with a trailing dot or other case, is not', async () => {
  const auth = createAuth(fakeDeps().deps)
  assert.deepEqual(await auth.addHost({ webUrl: 'https://git.fixture.test' }), { host: 'git.fixture.test', added: true })
  for (const webUrl of ['https://git.fixture.test.', 'https://GIT.fixture.test/', 'https://git.fixture.test./']) {
    assert.deepEqual(await auth.addHost({ webUrl }), { host: 'git.fixture.test', added: false }, webUrl)
  }
})

test('Forget does not say done when the keychain cannot be read; with no keychain at all it may', async () => {
  for (const protection of ['os-keyring', 'unavailable'] as const) {
    const f = fakeDeps({ glab: 'out', protection })
    f.deps.secrets.delete = async () => {
      throw new Error('locked')
    }
    f.deps.secrets.get = async () => {
      throw new Error('locked')
    }
    const auth = createAuth(f.deps)
    await auth.addHost({ webUrl: 'https://git.fixture.test' })
    const forget = auth.clearToken({ host: 'git.fixture.test' })
    if (protection === 'os-keyring') {
      await assert.rejects(forget, /the keychain could not be read, so Tandem cannot tell whether it is gone/)
      assert.deepEqual(((await f.deps.storage.get('hosts')) as { host: string }[]).map((h) => h.host), ['git.fixture.test'])
    } else {
      assert.deepEqual(await forget, { ok: true })
      assert.deepEqual(await f.deps.storage.get('hosts'), [])
    }
  }
})

test('glab gets no GitLab token from the environment for a host the person added; gitlab.com is unchanged', async () => {
  const f = fakeDeps({ glab: 'in' })
  const seen: { host: string; withoutEnv?: string[] }[] = []
  const inner = f.deps.run
  f.deps.run = async (cmd, args, options = {}) => {
    if (cmd === 'glab') seen.push({ host: args[args.indexOf('--hostname') + 1]!, withoutEnv: options.withoutEnv })
    return inner(cmd, args, options)
  }
  const auth = createAuth(f.deps)
  await auth.addHost({ webUrl: 'https://git.fixture.test' })
  await auth.status()
  const added = seen.filter((s) => s.host === 'git.fixture.test')
  assert.ok(added.length > 0 && added.every((s) => ['GITLAB_TOKEN', 'GITLAB_ACCESS_TOKEN', 'OAUTH_TOKEN'].every((n) => s.withoutEnv?.includes(n))), JSON.stringify(added))
  assert.ok(seen.filter((s) => s.host === 'gitlab.com').every((s) => s.withoutEnv === undefined), 'gitlab.com: as before')
  // The API calls through glab for that host go without them too.
  const transportRuns = seen.length
  await (await auth.adapter({ kind: 'gitlab', host: 'git.fixture.test', path: 'g/p' })).me().catch(() => {})
  assert.ok(seen.slice(transportRuns).every((s) => s.withoutEnv?.includes('GITLAB_TOKEN')), JSON.stringify(seen.slice(transportRuns)))
})
