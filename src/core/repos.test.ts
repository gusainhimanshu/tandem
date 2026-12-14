import assert from 'node:assert/strict'
import { test } from 'node:test'
import { repoFromRemote } from './repos.ts'

test('the https and both SSH forms resolve to github.com', () => {
  for (const remote of ['git@github.com:o/r', 'ssh://git@github.com:2222/o/r', 'https://GitHub.com./o/r', 'https://github.com/o/r.git', 'git@github.com:o/r.git']) {
    assert.deepEqual(repoFromRemote(remote), { kind: 'github', host: 'github.com', path: 'o/r' }, remote)
  }
})

test('a host is compared whole after parsing, never as a prefix or substring', () => {
  for (const remote of [
    'https://github.com.evil.com/o/r',
    'https://github.com@evil.com/o/r',
    'git@github.com.evil.com:o/r',
    'https://evilgithub.com/o/r',
    'https://evil.com/github.com/o/r',
    'file:///github.com/o/r',
    'C:\\repos\\github.com\\o\\r',
    'https://github.com/o/../r',
    'https://github.com/o',
    'https://github.com/o/%E0%A4%A',
    'git@bitbuc\u212Aet.org:o/r', // KELVIN SIGN lower-cases to k
    'git@g\u0131thub.com:o/r'
  ]) {
    assert.equal(repoFromRemote(remote), null, remote)
  }
})

test('gitlab.com and bitbucket.org by name; another host is GitLab only once added', () => {
  assert.deepEqual(repoFromRemote('git@gitlab.com:group/sub/project.git'), { kind: 'gitlab', host: 'gitlab.com', path: 'group/sub/project' })
  assert.deepEqual(repoFromRemote('https://user@bitbucket.org/ws/repo.git'), { kind: 'bitbucket', host: 'bitbucket.org', path: 'ws/repo' })
  assert.equal(repoFromRemote('git@git.fixture.test:team/app.git'), null)
  assert.deepEqual(repoFromRemote('git@git.fixture.test:team/app.git', ['git.fixture.test']), { kind: 'gitlab', host: 'git.fixture.test', path: 'team/app' })
})

test('an added GitLab host with a port matches its https and ssh remotes, and the Repo keeps the host as stored', () => {
  const added = ['gitlab.fixture.test:8443']
  for (const remote of ['https://gitlab.fixture.test:8443/g/p', 'ssh://git@gitlab.fixture.test:2222/g/p', 'git@gitlab.fixture.test:g/p.git']) {
    assert.deepEqual(repoFromRemote(remote, added), { kind: 'gitlab', host: 'gitlab.fixture.test:8443', path: 'g/p' }, remote)
  }
  // Two GitLabs on one name: an https remote picks the one on its own port.
  assert.equal(repoFromRemote('https://gitlab.fixture.test/g/p', ['gitlab.fixture.test:8443', 'gitlab.fixture.test'])!.host, 'gitlab.fixture.test')
  assert.equal(repoFromRemote('https://other.fixture.test:8443/g/p', added), null)
})
