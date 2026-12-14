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
    'https://github.com/o'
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
