// The worker trusts the operating system's certificate authorities besides Node's own, and nothing else. A file of its
// own: it changes what this process trusts, and node --test runs each file in its own process.
import assert from 'node:assert/strict'
import { X509Certificate } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import tls from 'node:tls'
import { trustSystemCertificates } from './worker.ts'

// A self-signed certificate for localhost, made here so that no private key is in the repository.
function selfSigned(): { key: string; cert: string } | null {
  const dir = mkdtempSync(join(tmpdir(), 'tandem-cert-'))
  const [key, cert, config] = ['key.pem', 'cert.pem', 'openssl.cnf'].map((f) => join(dir, f)) as [string, string, string]
  try {
    writeFileSync(config, '[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=localhost\n[ext]\nsubjectAltName=DNS:localhost\nbasicConstraints=critical,CA:TRUE\n')
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-config', config, '-keyout', key, '-out', cert], { stdio: 'ignore' })
    return { key: readFileSync(key, 'utf8'), cert: readFileSync(cert, 'utf8') }
  } catch {
    return null
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
const pair = selfSigned()
if (!pair && process.env.CI) throw new Error('openssl is needed in CI')

const prints = (certificates: string[]) => certificates.map((c) => new X509Certificate(c).fingerprint256) // Node writes the same certificate in more than one way
const answer = (url: string) => fetch(url, { headers: { connection: 'close' } }).then((r) => r.status, (e) => e.cause?.code)

test("a self-signed server is refused, before and after the system's list is added; one whose issuer is on that list is accepted, for its own name only", { skip: pair ? false : 'no openssl here' }, async () => {
  let requests = 0
  const server = createServer(pair!, (_req, res) => {
    requests++
    res.end('ok')
  })
  await new Promise<void>((resolve) => server.listen(0, resolve))
  const { port } = server.address() as AddressInfo
  const logs: string[] = []
  try {
    const before = tls.getCACertificates('default')
    assert.equal(await answer(`https://localhost:${port}/`), 'DEPTH_ZERO_SELF_SIGNED_CERT')

    trustSystemCertificates((m) => logs.push(m)) // the real one, with this computer's own list
    const after = new Set(prints(tls.getCACertificates('default')))
    assert.ok(prints([...before, ...tls.getCACertificates('system')]).every((c) => after.has(c)), 'added to, never replaced')
    assert.equal(await answer(`https://localhost:${port}/`), 'DEPTH_ZERO_SELF_SIGNED_CERT')
    assert.equal(requests, 0, 'refused before any request, so before any token')

    // The same server once the system's list holds its issuer, as an inspecting proxy's is.
    trustSystemCertificates((m) => logs.push(m), { ...tls, getCACertificates: (type) => (type === 'system' ? [pair!.cert] : tls.getCACertificates(type)) })
    assert.equal(await answer(`https://localhost:${port}/`), 200)
    assert.equal(await answer(`https://127.0.0.1:${port}/`), 'ERR_TLS_CERT_ALTNAME_INVALID') // the name is still checked
    assert.equal(requests, 1)
    assert.deepEqual(logs, [])
  } finally {
    server.close()
  }
})

test('a system list that cannot be read leaves the trust as it was, says so, and stops nothing', () => {
  const before = tls.getCACertificates('default').length
  const logs: string[] = []
  trustSystemCertificates((m) => logs.push(m), { ...tls, getCACertificates: () => { throw new Error('no') } })
  trustSystemCertificates((m) => logs.push(m), {} as typeof tls) // a Node without these calls
  assert.equal(tls.getCACertificates('default').length, before)
  assert.equal(logs.length, 2)
})
