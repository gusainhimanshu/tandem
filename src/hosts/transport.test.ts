import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import { test } from 'node:test'
import type { Run } from '../core/deps.ts'
import { run } from '../worker.ts'
import { github } from './github.ts'
import { cliTransport, HostError, httpsTransport, parseIncluded } from './transport.ts'

const HOSTILE = 'body `$(touch pwned)` && rm -rf / | --hostname evil.example "quoted" %PATH% \n-X DELETE'
const SHA = '1111111111111111111111111111111111111111'
const ref = { kind: 'github' as const, host: 'github.com', path: 'fixture-owner/fixture-repo', number: 7 }

function fakeRun(stdout = 'HTTP/2.0 201 Created\r\nContent-Type: application/json\r\n\r\n{"id":1,"user":{"login":"alice-fixture"},"body":"x"}') {
  const calls: { cmd: string; args: string[]; input?: string }[] = []
  const r: Run = async (cmd, args, options = {}) => {
    calls.push({ cmd, args, input: options.input })
    return { code: 0, stdout, stderr: '' }
  }
  return { run: r, calls }
}

test('CLI: pull request text goes on stdin, never into an argument', async () => {
  const { run: r, calls } = fakeRun()
  const adapter = github(cliTransport(r, 'gh', 'github.com'))
  await adapter.comment(ref, { path: 'src/a file; rm -rf.ts', side: 'new', newLine: 3, headSha: SHA, baseSha: SHA }, HOSTILE)
  await adapter.comment(ref, null, HOSTILE)
  assert.equal(calls.length, 2)
  for (const call of calls) {
    assert.equal(call.cmd, 'gh')
    assert.deepEqual(call.args.slice(0, 6), ['api', '--hostname', 'github.com', '--include', '-X', 'POST'])
    for (const arg of call.args) {
      assert.ok(!arg.includes('rm -rf') && !arg.includes('pwned') && !arg.includes('evil'), `argument carries pull request text: ${arg}`)
    }
    assert.equal(JSON.parse(call.input!).body, HOSTILE)
  }
  assert.deepEqual(calls[0]!.args.slice(-3), ['--input', '-', '/repos/fixture-owner/fixture-repo/pulls/7/comments'])
  assert.equal(JSON.parse(calls[0]!.input!).path, 'src/a file; rm -rf.ts')
})

test('CLI: glab is told that a body is JSON (before 1.123.0 it does not say so, and GitLab answers 415); gh, and a call with no body, are as before', async () => {
  const args = async (cmd: 'gh' | 'glab', body?: { body: string }) => {
    const { run: r, calls } = fakeRun()
    await cliTransport(r, cmd, 'gitlab.com')({ method: 'POST', path: '/x', ...(body ? { body } : {}) })
    return calls[0]!.args
  }
  const start = ['api', '--hostname', 'gitlab.com', '--include', '-X', 'POST']
  assert.deepEqual(await args('glab', { body: 'x' }), [...start, '--header', 'Content-Type: application/json', '--input', '-', '/x'])
  assert.deepEqual(await args('glab'), [...start, '/x'])
  assert.deepEqual(await args('gh', { body: 'x' }), [...start, '--input', '-', '/x'])
})

test('CLI: GraphQL ids and cursors go in the body', async () => {
  const { run: r, calls } = fakeRun('HTTP/2.0 200 OK\n\n{"data":{"repository":{"pullRequest":{"baseRefOid":"b","reviewThreads":{"pageInfo":{"hasNextPage":false},"nodes":[]}}}}}')
  await github(cliTransport(r, 'gh', 'github.com'))
    .threads(ref)
    .catch(() => {}) // the REST pages after it are not faked here
  assert.deepEqual(calls[0]!.args.slice(-1), ['/graphql'])
  assert.equal(JSON.parse(calls[0]!.input!).variables.name, 'fixture-repo')
})

test('CLI: a path that could read as a flag or split into words is refused before anything runs', async () => {
  const { run: r, calls } = fakeRun()
  const t = cliTransport(r, 'gh', 'github.com')
  for (const path of ['--hostname=evil', 'repos/x', '/repos/a b', '/repos/a\nb']) {
    await assert.rejects(t({ method: 'GET', path }), HostError)
  }
  assert.throws(() => cliTransport(r, 'gh', '--evil'), HostError)
  assert.equal(calls.length, 0)
})

test('CLI: ids that would leave the repository are refused', async () => {
  const { run: r, calls } = fakeRun()
  const adapter = github(cliTransport(r, 'gh', 'github.com'))
  for (const path of ['o/..', 'o/r/../../x', '../r', 'o r/x']) {
    await assert.rejects(adapter.pullRequest({ ...ref, path }), HostError)
  }
  await assert.rejects(adapter.pullRequest({ ...ref, number: -1 }), HostError)
  await assert.rejects(adapter.pullRequest({ ...ref, host: 'github.com.evil.example' }), HostError)
  await assert.rejects(adapter.comment(ref, { path: 'a', side: 'new', newLine: 1, headSha: 'main', baseSha: SHA }, 'x'), HostError)
  assert.equal(calls.length, 0)
})

test('CLI: the response is read from --include output, a failure names no detail', async () => {
  assert.deepEqual(parseIncluded('HTTP/2.0 404 Not Found\r\nLink: <x>; rel="next"\r\n\r\n{"message":"Not Found"}'), {
    status: 404,
    headers: { link: '<x>; rel="next"' },
    body: '{"message":"Not Found"}'
  })
  const { run: r } = fakeRun('')
  await assert.rejects(cliTransport(r, 'gh', 'github.com')({ method: 'GET', path: '/user' }), /^HostError: gh api GET failed \(exit 0\)$/)
})

// The real runner, the one the transports get: execFile, no shell, so metacharacters stay text.
test('the CLI is started with execFile, never a shell', async () => {
  const echo = await run(process.execPath, ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))', '$(echo pwned) & echo pwned | x %OS%'])
  assert.deepEqual(JSON.parse(echo.stdout), ['$(echo pwned) & echo pwned | x %OS%'])
  const worker = readFileSync(new URL('../worker.ts', import.meta.url), 'utf8')
  assert.match(worker, /import \{ execFile \} from 'node:child_process'/)
  assert.doesNotMatch(worker, /shell\s*:|\bexec\(|spawn\(/)
  for (const file of ['transport.ts', 'github.ts', 'auth.ts']) {
    assert.doesNotMatch(readFileSync(new URL(file, import.meta.url), 'utf8'), /child_process/, `${file} runs programs only through deps.run`)
  }
})

// Two local servers stand in for https://a.test (the host) and https://b.test (somewhere else).
// The fetch given to the transport only maps those origins to the servers; redirects are the transport's.
async function servers() {
  const seen: { server: 'a' | 'b'; url: string; headers: IncomingHttpHeaders }[] = []
  const listen = (name: 'a' | 'b', handle: (url: string, res: any) => void) =>
    new Promise<Server>((resolve) => {
      const s = createServer((req, res) => {
        seen.push({ server: name, url: req.url!, headers: req.headers })
        handle(req.url!, res)
      })
      s.listen(0, '127.0.0.1', () => resolve(s))
    })
  const redirect = (res: any, status: number, location: string) => res.writeHead(status, { location }).end()
  const a = await listen('a', (url, res) => {
    if (url === '/api/other') redirect(res, 302, 'https://b.test/steal')
    else if (url === '/api/http') redirect(res, 301, 'http://a.test/api/ok')
    else if (url === '/api/port') redirect(res, 307, 'https://a.test:8443/api/ok')
    else if (url === '/api/same') redirect(res, 307, '/api/ok')
    else res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}')
  })
  const b = await listen('b', (_url, res) => res.writeHead(200).end('{}'))
  const port = (s: Server) => (s.address() as { port: number }).port
  const fetchFn: typeof fetch = (input, init) =>
    fetch(
      String(input)
        .replace(/^https:\/\/a\.test(?=\/)/, `http://127.0.0.1:${port(a)}`)
        .replace(/^https:\/\/b\.test(?=\/)/, `http://127.0.0.1:${port(b)}`),
      init
    )
  return { seen, fetchFn, close: () => (a.close(), b.close()) }
}

const TOKEN = 'fixture-token-not-real'

test('HTTPS: a redirect to another origin is not followed and that origin gets no credential', async () => {
  const { seen, fetchFn, close } = await servers()
  try {
    const t = httpsTransport(fetchFn, 'https://a.test/api', `Bearer ${TOKEN}`)
    await assert.rejects(t({ method: 'GET', path: '/other' }), /redirect to another origin not followed/)
    await assert.rejects(t({ method: 'GET', path: '/http' }), /redirect to another origin not followed/)
    await assert.rejects(t({ method: 'GET', path: '/port' }), /redirect to another origin not followed/)
    assert.deepEqual(
      seen.map((s) => `${s.server} ${s.url}`),
      ['a /api/other', 'a /api/http', 'a /api/port']
    )
    assert.equal(seen.filter((s) => s.server === 'b').length, 0)
  } finally {
    close()
  }
})

test('HTTPS: a redirect on the same origin is followed; the token is only ever in Authorization', async () => {
  const { seen, fetchFn, close } = await servers()
  try {
    const t = httpsTransport(fetchFn, 'https://a.test/api', `Bearer ${TOKEN}`)
    const response = await t({ method: 'POST', path: '/same', body: { body: 'x' } })
    assert.equal(response.status, 200)
    assert.deepEqual(seen.map((s) => s.url), ['/api/same', '/api/ok'])
    for (const s of seen) {
      assert.equal(s.headers.authorization, `Bearer ${TOKEN}`)
      const elsewhere = Object.entries(s.headers).filter(([k, v]) => k !== 'authorization' && String(v).includes(TOKEN))
      assert.deepEqual(elsewhere, [])
      assert.equal(s.headers['private-token'], undefined)
    }
  } finally {
    close()
  }
})

test('HTTPS: only an https API root; every path stays on its origin', async () => {
  const urls: string[] = []
  const fetchFn = (async (input: URL) => {
    urls.push(String(input))
    return new Response('{}')
  }) as typeof fetch
  assert.throws(() => httpsTransport(fetchFn, 'http://a.test/api', 'Bearer x'), HostError)
  assert.throws(() => httpsTransport(fetchFn, 'https://a.test/api/', 'Bearer x'), HostError)
  const t = httpsTransport(fetchFn, 'https://a.test', 'Bearer x')
  await t({ method: 'GET', path: '//b.test/x' })
  await t({ method: 'GET', path: '/@b.test/x' })
  assert.deepEqual(urls.map((u) => new URL(u).origin), ['https://a.test', 'https://a.test'])
})

test('a 429 or a secondary rate limit keeps the retry-after value on the HostError', async () => {
  for (const status of [429, 403]) {
    const adapter = github(async () => ({ status, headers: { 'retry-after': '37' }, body: '{"message":"rate limit"}' }))
    const error = await adapter.me().then(() => assert.fail('no error'), (e) => e as HostError)
    assert.equal(error.status, status)
    assert.equal(error.retryAfter, 37)
  }
  const plain = (await github(async () => ({ status: 404, headers: {}, body: '{}' })).me().catch((e) => e)) as HostError
  assert.equal(plain.retryAfter, undefined)
})

test('a refused certificate is named, in Node\'s own fixed word; any other failure stays "no answer"', async () => {
  const failing = (code: unknown) => httpsTransport((async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code, message: '<b>their text</b>' } }) }) as typeof fetch, 'https://a.test', 'Bearer made-up')
  const said = (code: unknown) => failing(code)({ method: 'GET', path: '/x' }).then(() => assert.fail('not refused'), (e: Error) => e.message)
  for (const code of ['SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'INVALID_CA']) {
    assert.ok((await said(code)).startsWith(`GET a.test failed: its certificate was refused (${code})`), code)
  }
  for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT', undefined, 5, '<img src=x> CERT', 'CERT '.repeat(50)]) assert.equal(await said(code), 'GET a.test failed: no answer')
})

test('HTTPS: a host that takes the connection and never answers ends in time with "no answer", and no token in the error', async () => {
  const sockets: import('node:net').Socket[] = []
  const silent = createServer(() => {}) // accepts, never answers
  silent.on('connection', (s) => sockets.push(s))
  await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r))
  const port = (silent.address() as { port: number }).port
  const fetchFn: typeof fetch = (input, init) => fetch(String(input).replace('https://a.test', `http://127.0.0.1:${port}`), init)
  try {
    const t = httpsTransport(fetchFn, 'https://a.test', `Bearer ${TOKEN}`, 50)
    const started = Date.now()
    const error = await t({ method: 'GET', path: '/user' }).then(() => assert.fail('answered'), (e) => e as Error)
    assert.ok(error instanceof HostError)
    assert.match(error.message, /no answer/)
    assert.ok(!String(error).includes(TOKEN))
    assert.ok(Date.now() - started < 5000)
  } finally {
    for (const s of sockets) s.destroy()
    silent.close()
  }
})

test('a write with no answer says it may have been posted, never only "no answer"; a read stays "no answer"', async () => {
  const silent = (async () => {
    throw new Error('timed out')
  }) as typeof fetch
  const t = httpsTransport(silent, 'https://a.test', `Bearer ${TOKEN}`)
  await assert.rejects(t({ method: 'GET', path: '/user' }), /^HostError: GET a.test failed: no answer$/)
  for (const method of ['POST', 'PATCH', 'PUT', 'DELETE'] as const) {
    await assert.rejects(t({ method, path: '/x', body: {} }), (e: HostError) => /no answer in time\. It may have been posted: look on the host before you send it again\./.test(e.message) && e.code === 'timeout')
  }
  await assert.rejects(t({ method: 'GET', path: '/user' }), (e: HostError) => e.code === undefined, 'a read with no answer has no such code')
})

test('"may have been posted" is for writes only, on both transports: not for GitHub GraphQL reads, and also for a stopped gh or glab', async () => {
  const silent = (async () => {
    throw new Error('timed out')
  }) as typeof fetch
  const https = httpsTransport(silent, 'https://a.test', `Bearer ${TOKEN}`)
  await assert.rejects(https({ method: 'POST', path: '/graphql', body: { query: 'q' } }), /^HostError: POST a.test failed: no answer$/)
  const stopped: Run = async () => ({ code: null, stdout: '', stderr: '' }) // killed when its time ran out
  for (const cmd of ['gh', 'glab'] as const) {
    const cli = cliTransport(stopped, cmd, 'github.com')
    await assert.rejects(cli({ method: 'POST', path: '/repos/o/r/issues/1/comments', body: { body: 'x' } }), new RegExp(`^HostError: ${cmd} api POST failed: no answer in time\\. It may have been posted: look on the host before you send it again\\.$`))
    await assert.rejects(cli({ method: 'GET', path: '/user' }), new RegExp(`^HostError: ${cmd} api GET failed: no answer$`))
    await assert.rejects(cli({ method: 'POST', path: '/graphql', body: { query: 'q' } }), new RegExp(`^HostError: ${cmd} api POST failed: no answer$`))
  }
  const exited: Run = async () => ({ code: 1, stdout: '', stderr: '' })
  await assert.rejects(cliTransport(exited, 'gh', 'github.com')({ method: 'POST', path: '/x', body: {} }), /^HostError: gh api POST failed \(exit 1\)$/)
})
