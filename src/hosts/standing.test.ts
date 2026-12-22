// What each host says before a decision (0.1.1): whether the pull request conflicts with its target branch, and whether the
// signed-in person can write to its repository. Every answer is made up; the shapes are the ones docs/domain.md names.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Conflicts, PullRequest } from '../core/model.ts'
import { AGAIN } from './adapter.ts'
import { bitbucket } from './bitbucket.ts'
import { github } from './github.ts'
import { gitlab } from './gitlab.ts'
import { HostError, type Request, type Response, type Transport } from './transport.ts'

AGAIN.MS = 1 // the one wait before the second read
const H = '1'.repeat(40)
const json = (status: number, body: unknown = {}): Response => ({ status, headers: {}, body: JSON.stringify(body) })
const pr = { head: { sha: H, branch: 'feature' }, base: { sha: '2'.repeat(40), branch: 'main' } } as PullRequest
const bare = (kind: 'github' | 'gitlab' | 'bitbucket', host: string) => ({ kind, host, path: 'acme/kettle' })
const [GH, GL, BB] = [bare('github', 'github.com'), bare('gitlab', 'gitlab.com'), bare('bitbucket', 'bitbucket.org')]

function fake(answer: (r: Request) => unknown): { transport: Transport; sent: Request[] } {
  const sent: Request[] = []
  return { sent, transport: async (r) => {
    sent.push(r)
    const said = answer(r)
    if (said instanceof Error) throw said
    return typeof (said as Response)?.headers === 'object' ? (said as Response) : json(200, said)
  } }
}
const query = (r: Request) => String((r.body as { query?: unknown } | undefined)?.query ?? '')
const problem = (c: Conflicts) => (typeof c === 'object' ? c.problem : assert.fail(`not a problem: ${c}`))

// ---- Conflicts ----

// `states`: what mergeable is at each read.
const ghHost = (...states: unknown[]) => {
  let n = 0
  return fake((r) => {
    if (!query(r).includes('mergeable')) return r.path === '/graphql' ? { data: { repository: { object: { statusCheckRollup: null } } } } : []
    const mergeable = states[Math.min(n++, states.length - 1)]
    if (mergeable instanceof Error) return mergeable
    return { data: { repository: { mergeCommitAllowed: true, viewerDefaultMergeMethod: 'MERGE', pullRequest: { isMergeQueueEnabled: false, mergeable } } } }
  })
}
const ghConflicts = async (...states: unknown[]) => {
  const host = ghHost(...states)
  const { conflicts, off } = await github(host.transport).merging({ ...GH, number: 7 }, pr)
  assert.equal(off, undefined, 'a conflict is told apart from the reasons Tandem does not merge')
  return { conflicts, reads: host.sent.filter((r) => query(r).includes('mergeable')).length }
}

test('GitHub conflicts: conflicting and mergeable are read once, in the question that asks for the ways', async () => {
  assert.deepEqual(await ghConflicts('CONFLICTING'), { conflicts: 'conflicts', reads: 1 })
  assert.deepEqual(await ghConflicts('MERGEABLE'), { conflicts: 'none', reads: 1 })
})

test('GitHub conflicts: not worked out yet is asked once more, never a third time, and stays "not yet"', async () => {
  assert.deepEqual(await ghConflicts('UNKNOWN', 'CONFLICTING'), { conflicts: 'conflicts', reads: 2 })
  assert.deepEqual(await ghConflicts('UNKNOWN', 'MERGEABLE'), { conflicts: 'none', reads: 2 })
  assert.deepEqual(await ghConflicts('UNKNOWN', 'UNKNOWN', 'MERGEABLE'), { conflicts: 'not_yet', reads: 2 })
  assert.deepEqual(await ghConflicts('UNKNOWN', new HostError('GitHub answered 502', 502)), { conflicts: 'not_yet', reads: 2 }, 'a second read that fails changes nothing')
})

test('GitHub conflicts: no such field, or a word Tandem does not know, is said as not known', async () => {
  for (const state of [undefined, null, 'SOMETHING_NEW']) assert.match(problem((await ghConflicts(state)).conflicts), /GitHub did not say/)
})

const glConflicts = async (...mrs: (object | Error)[]) => {
  let n = 0
  const host = fake((r) => (r.path.includes('/merge_requests/') ? mrs[Math.min(n++, mrs.length - 1)] : { merge_method: 'merge' }))
  const { conflicts } = await gitlab(host.transport).merging({ ...GL, number: 7 }, pr)
  return { conflicts, reads: n }
}

test('GitLab conflicts: said also when another reason hides it in detailed_merge_status', async () => {
  assert.deepEqual(await glConflicts({ has_conflicts: true, merge_status: 'cannot_be_merged', detailed_merge_status: 'conflict' }), { conflicts: 'conflicts', reads: 1 })
  assert.equal((await glConflicts({ has_conflicts: true, merge_status: 'cannot_be_merged', detailed_merge_status: 'draft_status' })).conflicts, 'conflicts')
})

test('GitLab conflicts: a failed pipeline, a missing approval, a draft and a needed rebase are not conflicts', async () => {
  for (const detailed_merge_status of ['ci_must_pass', 'not_approved', 'draft_status', 'need_rebase', 'mergeable'])
    assert.deepEqual(await glConflicts({ has_conflicts: false, merge_status: 'can_be_merged', detailed_merge_status }), { conflicts: 'none', reads: 1 }, detailed_merge_status)
})

test('GitLab conflicts: has_conflicts false says nothing while GitLab has not looked: asked once more, then "not yet"', async () => {
  for (const merge_status of ['unchecked', 'checking', 'cannot_be_merged_recheck'])
    assert.deepEqual(await glConflicts({ has_conflicts: false, merge_status, detailed_merge_status: 'draft_status' }), { conflicts: 'not_yet', reads: 2 }, merge_status)
  assert.equal((await glConflicts({ has_conflicts: false, merge_status: 'checking' }, { has_conflicts: true, merge_status: 'cannot_be_merged' })).conflicts, 'conflicts')
  assert.equal((await glConflicts({ has_conflicts: false, merge_status: 'checking' }, new HostError('GitLab answered 502', 502))).conflicts, 'not_yet')
})

test('GitLab conflicts: a missing source branch, or one with no commits, is not a conflict though has_conflicts is true', async () => {
  for (const has_conflicts of [true, false])
    assert.match(problem((await glConflicts({ has_conflicts, merge_status: 'cannot_be_merged', detailed_merge_status: 'commits_status' })).conflicts), /source branch is missing or has no commits/)
})

test('GitLab conflicts: a branch that needs a rebase with has_conflicts false has no conflict, also without merge_status (deprecated)', async () => {
  for (const rest of [{ merge_status: 'can_be_merged' }, { merge_status: 'cannot_be_merged' }, {}])
    assert.deepEqual(await glConflicts({ has_conflicts: false, detailed_merge_status: 'need_rebase', ...rest }), { conflicts: 'none', reads: 1 }, JSON.stringify(rest))
  assert.equal((await glConflicts({ has_conflicts: false, merge_status: 'unchecked', detailed_merge_status: 'need_rebase' })).conflicts, 'not_yet')
})

test('GitLab conflicts: a reason Tandem does not know is not known, never "none", unless GitLab says it can be merged', async () => {
  for (const detailed_merge_status of ['something_new', 'not_open', 'constructor'])
    assert.match(problem((await glConflicts({ has_conflicts: false, detailed_merge_status })).conflicts), /GitLab did not say/, detailed_merge_status)
  assert.equal((await glConflicts({ has_conflicts: false, merge_status: 'can_be_merged', detailed_merge_status: 'something_new' })).conflicts, 'none')
})

test('GitLab conflicts: no status at all is not known, never "none"', async () => {
  assert.match(problem((await glConflicts({})).conflicts), /GitLab did not say/)
})

const bbConflicts = async (checks: unknown) => {
  const host = fake((r) => (r.path.endsWith('/mergeability/checks') ? checks : r.path.includes('/refs/branches/') ? { merge_strategies: ['merge_commit'] } : { values: [] }))
  const { conflicts, ways } = await bitbucket(host.transport).merging({ ...BB, number: 7 }, pr)
  assert.equal(ways.length, 1, 'the ways are read whatever the checks say')
  assert.equal(host.sent.filter((r) => r.path.endsWith('/mergeability/checks')).length, 1, 'asked once: Bitbucket works it out while it answers')
  return conflicts
}
const git = (over: object) => ({ values: [{ type: 'pullrequest_state_check', status: 'PASSED', blocking: false }, { type: 'git_mergeability_check', required: true, blocking: false, ...over }] })

test('Bitbucket conflicts: from the git check alone; a failed build or a missing approval is not one', async () => {
  assert.equal(await bbConflicts(git({ status: 'FAILED', reason: 'conflicts', blocking: true })), 'conflicts')
  assert.equal(await bbConflicts(git({ status: 'PASSED', reason: 'clean' })), 'none')
  const blocked = git({ status: 'PASSED', reason: 'clean' })
  assert.equal(await bbConflicts({ values: [...blocked.values, { type: 'standard_merge_check', status: 'FAILED', blocking: true }, { type: 'current_user_permission_check', status: 'FAILED', blocking: true }] }), 'none')
})

test('Bitbucket conflicts: still pending is "not yet"; unknown, left out, refused and failed are said as not known', async () => {
  assert.equal(await bbConflicts(git({ status: 'PENDING' })), 'not_yet')
  assert.match(problem(await bbConflicts(git({ status: 'UNKNOWN' }))), /could not work it out/)
  assert.match(problem(await bbConflicts(git({ status: 'FAILED', reason: 'merge_impossible' }))), /not possible, and not why/)
  assert.match(problem(await bbConflicts({ values: [] })), /could not work it out/)
  assert.match(problem(await bbConflicts(json(500))), /answered 500/)
  assert.match(problem(await bbConflicts(json(403, { error: { message: 'No access' } }))), /answered 403: No access/)
  assert.match(problem(await bbConflicts(json(555))), /did not answer in time/)
})

// ---- Can the person write to the repository ----

test('GitHub: write, maintain and admin can write; read, triage and moderate cannot; one call', async () => {
  for (const [viewerPermission, may] of [['ADMIN', true], ['MAINTAIN', true], ['WRITE', true], ['MODERATE', false], ['TRIAGE', false], ['READ', false]] as const) {
    const host = fake(() => ({ data: { repository: { viewerPermission } } }))
    assert.equal(await github(host.transport).mayWrite(GH), may, viewerPermission)
    assert.equal(host.sent.length, 1)
  }
})

test('GitHub: no permission named, an unknown one, an error and a refusal are never yes or no', async () => {
  for (const said of [{ data: { repository: { viewerPermission: null } } }, { data: { repository: { viewerPermission: 'NEW_ROLE' } } }, { data: { repository: null } }, { errors: [{ message: 'x' }] }, json(502)])
    await assert.rejects(github(fake(() => said).transport).mayWrite(GH), HostError, JSON.stringify(said))
})

test("GitLab: pushCode is GitLab's own answer; one call, and it needs no version check", async () => {
  for (const pushCode of [true, false]) {
    const host = fake(() => ({ data: { project: { userPermissions: { pushCode } } } }))
    assert.equal(await gitlab(host.transport).mayWrite(GL), pushCode)
    assert.deepEqual(host.sent.map((r) => (r.body as any).variables), [{ path: 'acme/kettle' }])
  }
})

test('GitLab: a project it does not show, an error and a refusal are never yes or no', async () => {
  for (const said of [{ data: { project: null } }, { errors: [{ message: 'x' }] }, { data: { project: { userPermissions: {} } } }, json(401), json(500)])
    await assert.rejects(gitlab(fake(() => said).transport).mayWrite(GL), HostError, JSON.stringify(said))
})

const permission = (full_name: string, permission: unknown) => ({ repository: { full_name }, permission })
test('Bitbucket: admin and write can write; read, none and a repository not on the person\'s list cannot; one call', async () => {
  for (const [values, may] of [[[permission('acme/kettle', 'admin')], true], [[permission('Acme/Kettle', 'write')], true], [[permission('acme/kettle', 'read')], false], [[permission('acme/kettle', 'none')], false], [[], false]] as const) {
    const host = fake(() => ({ values }))
    assert.equal(await bitbucket(host.transport).mayWrite(BB), may, JSON.stringify(values))
    assert.deepEqual(host.sent.map((r) => decodeURIComponent(r.path)), ['/user/workspaces/acme/permissions/repositories?q=repository.full_name~"acme/kettle"&pagelen=100'])
  }
})

test('Bitbucket: a refusal, an unknown word, and a list cut short without the repository are never yes or no', async () => {
  const cut = { values: [permission('acme/other', 'admin')], next: 'https://api.bitbucket.org/2.0/user/workspaces/acme/permissions/repositories?page=2' }
  for (const said of [json(403), json(500), { values: [permission('acme/kettle', 'owner')] }, cut, {}])
    await assert.rejects(bitbucket(fake(() => said).transport).mayWrite(BB), HostError, JSON.stringify(said))
})

test('a repository address that is not one is refused on every host before anything is sent', async () => {
  for (const [make, repo] of [[github, GH], [gitlab, GL], [bitbucket, BB]] as const) {
    const host = fake(() => ({}))
    await assert.rejects(make(host.transport).mayWrite({ ...repo, path: 'acme/ket"tle?x' }), /refused/)
    assert.equal(host.sent.length, 0)
  }
})

test('Bitbucket: an address in another letter case finds the repository; one whose name only contains it is not it', async () => {
  // As Bitbucket documents its filter: = compares as written, ~ is "case-insensitive text contains".
  const all = [permission('acme/kettle', 'write'), permission('acme/kettle-docs', 'read')]
  const host = fake((r) => {
    const [, op, want] = /full_name(=|~)"([^"]+)"/.exec(decodeURIComponent(r.path))!
    return { values: all.filter((p) => (op === '=' ? p.repository.full_name === want : p.repository.full_name.includes(want!.toLowerCase()))) }
  })
  assert.equal(await bitbucket(host.transport).mayWrite({ ...BB, path: 'Acme/Kettle' }), true)
  assert.equal(await bitbucket(host.transport).mayWrite({ ...BB, path: 'acme/kettle-docs' }), false)
  assert.equal(await bitbucket(host.transport).mayWrite({ ...BB, path: 'acme/kett' }), false)
})
