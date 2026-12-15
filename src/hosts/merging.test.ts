// Merging on each host (task 15): the ways and their words, the checks, the reasons not to merge, the two outcomes and
// the host's refusal. Every answer is made up; the shapes are the ones docs/domain.md names.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PullRequest } from '../core/model.ts'
import { countChecks } from './adapter.ts'
import { bitbucket } from './bitbucket.ts'
import { github } from './github.ts'
import { gitlab, whyNotMerged } from './gitlab.ts'
import { HostError, type Request, type Response, type Transport } from './transport.ts'

const H = '1'.repeat(40)
const OTHER = '9'.repeat(40)
const json = (status: number, body: unknown = {}): Response => ({ status, headers: {}, body: JSON.stringify(body) })
const pr = (over: Partial<PullRequest> = {}) => ({ head: { sha: H, branch: 'feature' }, base: { sha: '2'.repeat(40), branch: 'main' }, ...over }) as PullRequest

// Answers by "METHOD path" (query left out); a Response as it is, a value as a 200, undefined a 404. Records what was sent.
function fake(routes: (call: string, r: Request) => unknown): { transport: Transport; sent: Request[] } {
  const sent: Request[] = []
  return {
    sent,
    transport: async (r) => {
      sent.push(r)
      if (r.path === '/version') return json(200, { version: '19.8.0' })
      const said = routes(`${r.method} ${r.path.split('?')[0]}`, r)
      if (said instanceof Error) throw said
      return said === undefined ? json(404, { message: 'Not Found' }) : typeof (said as Response).headers === 'object' ? (said as Response) : json(200, said)
    }
  }
}
const timeout = () => Object.assign(new HostError('no answer in time'), { code: 'timeout' as const })

test('checks: failed, running and passed by state; STARTUP_FAILURE, STALE, COMPLETED and an unknown state are never passed', () => {
  assert.deepEqual(countChecks([{ state: 'SUCCESS', count: 5 }, { state: 'FAILURE', count: 2 }, { state: 'IN_PROGRESS', count: 1 }]), { failed: 2, running: 1, passed: 5 })
  for (const state of ['STARTUP_FAILURE', 'STALE', 'COMPLETED', 'TIMED_OUT', 'ACTION_REQUIRED', 'whatever', undefined])
    assert.deepEqual(countChecks([{ state, count: 1 }]), { failed: 1, running: 0, passed: 0 }, String(state))
  assert.deepEqual(countChecks([{ state: 'NEUTRAL' }, { state: 'SKIPPED' }, { state: 'successful' }]), { failed: 0, running: 0, passed: 3 })
  assert.deepEqual(countChecks([{ state: 'INPROGRESS' }, { state: 'running' }, { state: 'EXPECTED' }, { state: 'manual' }]), { failed: 0, running: 4, passed: 0 })
  assert.deepEqual(countChecks([]), { failed: 0, running: 0, passed: 0 })
  // CheckStatusState REQUESTED: "The check suite or run has been requested" (GitHub's schema): not started, so running.
  assert.deepEqual(countChecks([{ state: 'REQUESTED', count: 2 }]), { failed: 0, running: 2, passed: 0 })
})

// ---- GitHub ----

const ghRef = { kind: 'github' as const, host: 'github.com', path: 'o/r', number: 7 }
function gh(over: { repo?: object; rules?: unknown; checks?: unknown; merge?: unknown } = {}) {
  return fake((call, r) => {
    if (call === 'POST /graphql') {
      const q = String((r.body as any).query)
      if (q.includes('mergeCommitAllowed'))
        return { data: { repository: { mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: true, viewerDefaultMergeMethod: 'SQUASH', pullRequest: { isMergeQueueEnabled: false }, ...over.repo } } }
      return over.checks ?? { data: { repository: { object: { statusCheckRollup: null } } } }
    }
    if (call === 'GET /repos/o/r/rules/branches/main') return over.rules ?? json(403, { message: 'Upgrade to GitHub Pro or make this repository public to enable this feature.' })
    if (call === 'PUT /repos/o/r/pulls/7/merge') return over.merge ?? { merged: true, sha: 'f'.repeat(40) }
  })
}

test('GitHub: the ways the repository allows, in words, with the suggestion; rules it cannot read change nothing', async () => {
  const m = await github(gh().transport).merging(ghRef, pr())
  assert.deepEqual(m.ways, [{ id: 'merge', words: 'a merge commit' }, { id: 'squash', words: 'one squashed commit' }, { id: 'rebase', words: 'a rebase' }])
  assert.equal(m.suggested, 'squash')
  assert.equal(m.off, undefined)
  const one = await github(gh({ repo: { mergeCommitAllowed: false, rebaseMergeAllowed: false } }).transport).merging(ghRef, pr())
  assert.deepEqual(one.ways.map((w) => w.id), ['squash'])
})

test("GitHub: a rule removes a way: required linear history rules out the merge commit, a pull request rule's list keeps only its own", async () => {
  const linear = await github(gh({ rules: [{ type: 'required_linear_history' }] }).transport).merging(ghRef, pr())
  assert.deepEqual(linear.ways.map((w) => w.id), ['squash', 'rebase'])
  const listed = await github(gh({ rules: [{ type: 'pull_request', parameters: { allowed_merge_methods: ['rebase'] } }] }).transport).merging(ghRef, pr())
  assert.deepEqual(listed.ways.map((w) => w.id), ['rebase'])
  assert.equal(listed.suggested, undefined, 'a suggestion the rules rule out is not suggested')
  const none = await github(gh({ repo: { mergeCommitAllowed: false, squashMergeAllowed: false, rebaseMergeAllowed: false } }).transport).merging(ghRef, pr())
  assert.match(none.off!, /allow no way to merge into main/)
})

test('GitHub: the ways cannot be read at all: merging throws, so the tab gets no way', async () => {
  const { transport } = fake((call) => (call === 'POST /graphql' ? { errors: [{ message: 'x' }] } : []))
  await assert.rejects(github(transport).merging(ghRef, pr()), /GraphQL answered with errors/)
})

test('GitHub: a merge queue turns Merge off, in words', async () => {
  const m = await github(gh({ repo: { pullRequest: { isMergeQueueEnabled: true } } }).transport).merging(ghRef, pr())
  assert.equal(m.off, "main merges through GitHub's merge queue. Tandem does not add to a queue: merge on GitHub.")
})

test("GitHub: the head's checks counted, none, and unreadable", async () => {
  const rollup = (runs: unknown[], statuses: unknown[] = []) => ({ data: { repository: { object: { statusCheckRollup: { contexts: { checkRunCountsByState: runs, statusContextCountsByState: statuses } } } } } })
  const counted = await github(gh({ checks: rollup([{ state: 'FAILURE', count: 2 }, { state: 'QUEUED', count: 1 }, { state: 'SUCCESS', count: 4 }, { state: 'STALE', count: 1 }], [{ state: 'SUCCESS', count: 1 }]) }).transport).merging(ghRef, pr())
  assert.deepEqual(counted.checks, { failed: 3, running: 1, passed: 5 })
  assert.deepEqual((await github(gh().transport).merging(ghRef, pr())).checks, { failed: 0, running: 0, passed: 0 })
  const unreadable = await github(gh({ checks: json(502) }).transport).merging(ghRef, pr())
  assert.match((unreadable.checks as { problem: string }).problem, /answered 502/)
  const asked = gh()
  await github(asked.transport).merging(ghRef, pr())
  assert.ok(asked.sent.some((r) => (r.body as any)?.variables?.head === H), "the checks are the named head's")
})

test('GitHub: the merge sends the head and the way and nothing else; merged only when GitHub says merged', async () => {
  const host = gh()
  assert.deepEqual(await github(host.transport).merge(ghRef, H, 'squash'), { outcome: 'merged', head: H })
  const put = host.sent.find((r) => r.method === 'PUT')!
  assert.equal(put.path, '/repos/o/r/pulls/7/merge')
  assert.deepEqual(put.body, { sha: H, merge_method: 'squash' })
  assert.deepEqual(await github(gh({ merge: { merged: false, message: 'x' } }).transport).merge(ghRef, H, 'merge'), { outcome: 'pending' })
  assert.deepEqual(await github(gh({ merge: timeout() }).transport).merge(ghRef, H, 'merge'), { outcome: 'pending' })
  await assert.rejects(github(gh().transport).merge(ghRef, H, 'fast-forward'), /not a way to merge/)
})

test("GitHub: a refusal is shown in GitHub's own words", async () => {
  await assert.rejects(github(gh({ merge: json(405, { message: 'Pull Request is not mergeable' }) }).transport).merge(ghRef, H, 'merge'), /answered 405: Pull Request is not mergeable/)
  await assert.rejects(github(gh({ merge: json(409, { message: 'Head branch was modified. Review and try the merge again.' }) }).transport).merge(ghRef, OTHER, 'merge'), /409: Head branch was modified/)
})

// ---- GitLab ----

const glRef = { kind: 'gitlab' as const, host: 'gitlab.com', path: 'g/r', number: 7 }
const P = '/projects/g%2Fr'
const M = `${P}/merge_requests/7`
function gl(over: { project?: object; mr?: object; merge?: unknown; status?: string } = {}) {
  return fake((call) => {
    if (call === `GET ${P}`) return { merge_method: 'merge', merge_trains_enabled: false, ...over.project }
    if (call === `GET ${M}`) return { squash: true, squash_on_merge: false, head_pipeline: { sha: H, status: 'success' }, detailed_merge_status: over.status ?? 'mergeable', ...over.mr }
    if (call === `PUT ${M}/merge`) return over.merge ?? { state: 'merged', sha: H }
  })
}

test("GitLab: one way, the project's method, in words; ', squashed first' follows squash_on_merge, not squash", async () => {
  const words = async (method: string, mr = {}) => (await gitlab(gl({ project: { merge_method: method }, mr }).transport).merging(glRef, pr())).ways
  assert.deepEqual(await words('merge'), [{ id: 'merge', words: 'a merge commit' }])
  assert.deepEqual(await words('rebase_merge'), [{ id: 'rebase_merge', words: 'a merge commit, with the branch up to date first' }])
  assert.deepEqual(await words('ff', { squash: false, squash_on_merge: true }), [{ id: 'ff', words: 'a fast-forward, squashed first' }])
  const unknown = await gitlab(gl({ project: { merge_method: 'semi_linear_x' } }).transport).merging(glRef, pr())
  assert.deepEqual(unknown.ways, [])
  assert.match(unknown.off!, /does not know \(semi_linear_x\)/)
})

test("GitLab: merge trains turn Merge off; the head pipeline is the checks; only no pipeline is none, another commit's or a hidden one is unknown", async () => {
  assert.equal((await gitlab(gl({ project: { merge_trains_enabled: true } }).transport).merging(glRef, pr())).off, "main merges through GitLab's merge queue. Tandem does not add to a queue: merge on GitLab.")
  const checks = async (head_pipeline: unknown) => (await gitlab(gl({ mr: { head_pipeline } }).transport).merging(glRef, pr())).checks
  assert.deepEqual(await checks({ sha: H, status: 'failed' }), { failed: 1, running: 0, passed: 0 })
  assert.deepEqual(await checks({ sha: H, status: 'running' }), { failed: 0, running: 1, passed: 0 })
  assert.deepEqual(await checks({ sha: H, status: 'success' }), { failed: 0, running: 0, passed: 1 })
  assert.deepEqual(await checks(null), { failed: 0, running: 0, passed: 0 })
  assert.match((await checks({ sha: OTHER, status: 'failed' }) as { problem: string }).problem, /not for this commit/, 'a merged results pipeline')
  const hidden = await gitlab(fake((call) => (call === `GET ${P}` ? { merge_method: 'merge' } : call === `GET ${M}` ? { squash_on_merge: false } : undefined)).transport).merging(glRef, pr())
  assert.match((hidden.checks as { problem: string }).problem, /did not show/, 'a field left out: an account that may not view pipelines')
})

test('GitLab: the merge sends only the head; merged when GitLab says merged; no answer is pending', async () => {
  const host = gl()
  assert.deepEqual(await gitlab(host.transport).merge(glRef, H, 'merge'), { outcome: 'merged', head: H })
  const put = host.sent.find((r) => r.method === 'PUT')!
  assert.deepEqual(put.body, { sha: H }, 'no squash, method, branch removal, auto-merge or pipeline wait')
  assert.deepEqual(await gitlab(gl({ merge: { state: 'opened' } }).transport).merge(glRef, H, 'merge'), { outcome: 'pending' })
  assert.deepEqual(await gitlab(gl({ merge: timeout() }).transport).merge(glRef, H, 'merge'), { outcome: 'pending' })
})

test("GitLab: a bare refusal gets its reason from detailed_merge_status; one with text keeps GitLab's words", async () => {
  await assert.rejects(gitlab(gl({ merge: json(405, {}), status: 'draft_status' }).transport).merge(glRef, H, 'merge'), /GitLab did not merge it\. It is a draft\./)
  await assert.rejects(gitlab(gl({ merge: json(405, {}), status: 'ci_still_running' }).transport).merge(glRef, H, 'merge'), /Its pipeline is still running\./)
  await assert.rejects(gitlab(gl({ merge: json(409, { message: 'SHA does not match HEAD of source branch' }) }).transport).merge(glRef, OTHER, 'merge'), /409: SHA does not match HEAD/)
})

test('GitLab: each detailed_merge_status value gives its sentence, and an unknown one gives the word', () => {
  const said: Record<string, string> = {
    draft_status: 'It is a draft.',
    ci_must_pass: 'Its pipeline must pass first.',
    ci_still_running: 'Its pipeline is still running.',
    not_approved: 'It needs an approval first.',
    requested_changes: 'A reviewer asked for changes.',
    discussions_not_resolved: 'All threads must be resolved first.',
    conflict: 'It has conflicts with the target branch.',
    need_rebase: 'The branch must be rebased first.',
    merge_request_blocked: 'Another merge request blocks it.',
    not_open: 'It is not open.',
    merge_time: 'It may not be merged before a set time.',
    commits_status: 'Its source branch is missing or has no commits.',
    checking: 'GitLab is still working out whether it can merge. Try again shortly.',
    unchecked: 'GitLab is still working out whether it can merge. Try again shortly.',
    preparing: 'GitLab is still working out whether it can merge. Try again shortly.',
    approvals_syncing: 'GitLab is still working out whether it can merge. Try again shortly.',
    mergeable: 'GitLab says it can be merged, but refused. Try again.',
    jira_association_missing: 'GitLab will not merge it: jira_association_missing.',
    security_policy_violations: 'GitLab will not merge it: security_policy_violations.',
    locked_paths: 'GitLab will not merge it: locked_paths.',
    locked_lfs_files: 'GitLab will not merge it: locked_lfs_files.',
    title_regex: 'GitLab will not merge it: title_regex.',
    brand_new_reason: 'GitLab will not merge it: brand_new_reason.'
  }
  for (const [value, sentence] of Object.entries(said)) assert.equal(whyNotMerged(value), sentence, value)
  assert.equal(whyNotMerged('<b>x</b>'), 'GitLab will not merge it: unknown.', 'only letters and underscores are repeated')
  assert.equal(whyNotMerged('constructor'), 'GitLab will not merge it: constructor.', 'no inherited key is a sentence')
})

// ---- Bitbucket ----

const bbRef = { kind: 'bitbucket' as const, host: 'bitbucket.org', path: 'w/r', number: 7 }
const R = '/repositories/w/r'
const B = `${R}/pullrequests/7`
// `head`: what Bitbucket gives as the pull request's source commit at each read; `step` counts the calls made so far.
function bb(over: { branch?: object; statuses?: unknown; merge?: unknown; head?: (step: number) => string } = {}) {
  let step = 0
  return fake((call) => {
    step++
    if (call === `GET ${B}`) return { id: 7, state: 'OPEN', source: { commit: { hash: (over.head?.(step) ?? H).slice(0, 12) } } }
    if (call === `GET ${R}/refs/branches/main`) return { merge_strategies: ['merge_commit', 'squash', 'fast_forward', 'octopus'], default_merge_strategy: 'squash', ...over.branch }
    if (call === `GET ${B}/statuses`) return over.statuses ?? { values: [] }
    if (call === `POST ${B}/merge`) return over.merge ?? { state: 'MERGED', source: { commit: { hash: H.slice(0, 12) } } }
    if (call === `GET ${B}/commits`) return { values: [{ hash: H }, { hash: OTHER }] }
  })
}

test("Bitbucket: the target branch's strategies in words, its default suggested; one Tandem has no words for is not offered", async () => {
  const m = await bitbucket(bb().transport).merging(bbRef, pr())
  assert.deepEqual(m.ways, [{ id: 'merge_commit', words: 'a merge commit' }, { id: 'squash', words: 'one squashed commit' }, { id: 'fast_forward', words: 'a fast-forward' }])
  assert.equal(m.suggested, 'squash')
  const all = await bitbucket(bb({ branch: { merge_strategies: ['squash_fast_forward', 'rebase_fast_forward', 'rebase_merge'] } }).transport).merging(bbRef, pr())
  assert.deepEqual(all.ways.map((w) => w.words), ['one squashed commit, fast-forwarded', 'a rebase, fast-forwarded', 'a rebase, then a merge commit'])
  const none = await bitbucket(bb({ branch: { merge_strategies: ['octopus'] } }).transport).merging(bbRef, pr())
  assert.match(none.off!, /no way to merge into main/)
})

test("Bitbucket: the pull request's build statuses counted, none, and unreadable", async () => {
  const states = (...s: string[]) => ({ values: s.map((state) => ({ state })) })
  assert.deepEqual((await bitbucket(bb({ statuses: states('FAILED', 'INPROGRESS', 'SUCCESSFUL', 'STOPPED') }).transport).merging(bbRef, pr())).checks, { failed: 2, running: 1, passed: 1 })
  assert.deepEqual((await bitbucket(bb().transport).merging(bbRef, pr())).checks, { failed: 0, running: 0, passed: 0 })
  assert.match(((await bitbucket(bb({ statuses: json(500) }).transport).merging(bbRef, pr())).checks as { problem: string }).problem, /answered 500/)
})

test('Bitbucket: the merge sends the strategy; its 12-character name of the named head is the named head, another commit is said', async () => {
  const host = bb()
  assert.deepEqual(await bitbucket(host.transport).merge(bbRef, H, 'squash'), { outcome: 'merged', head: H })
  assert.deepEqual(host.sent.find((r) => r.method === 'POST')!.body, { merge_strategy: 'squash' }, 'nothing about the branch')
  const moved = await bitbucket(bb({ merge: { state: 'MERGED', source: { commit: { hash: OTHER.slice(0, 12) } } } }).transport).merge(bbRef, H, 'squash')
  assert.deepEqual(moved, { outcome: 'merged', head: OTHER }, 'made whole from the pull request commits')
})

test("Bitbucket: 202, 555 and no answer are pending, never merged; a refusal keeps Bitbucket's words", async () => {
  const unparsed: Response = { status: 200, headers: {}, body: '<html>' }
  for (const merge of [json(202, { task_id: 'x' }), json(555, {}), json(500), json(502), json(504), unparsed, timeout(), new HostError('POST api.bitbucket.org failed: socket hang up'), { state: 'OPEN' }])
    assert.deepEqual(await bitbucket(bb({ merge }).transport).merge(bbRef, H, 'merge_commit'), { outcome: 'pending' }, JSON.stringify(merge))
  await assert.rejects(bitbucket(bb({ merge: json(503, { type: 'error', error: { message: 'Merge queue could not be checked' } }) }).transport).merge(bbRef, H, 'merge_commit'), /503: Merge queue could not be checked/, '503: it could not check its queue, so it did not merge')
  await assert.rejects(bitbucket(bb({ merge: json(400, { type: 'error', error: { message: 'You can\'t merge until you resolve all merge checks.' } }) }).transport).merge(bbRef, H, 'merge_commit'), /400: You can't merge until/)
  await assert.rejects(bitbucket(bb().transport).merge(bbRef, H, 'octopus'), /not a way to merge/)
})

// ---- Once the merge call is out, anything short of a clear answer is pending ----

test('GitHub and GitLab: a lost gh or glab connection, a 500, 502 or 504, or a 200 Tandem cannot read is pending; a 4xx is a refusal', async () => {
  const unparsed: Response = { status: 200, headers: {}, body: '<html>' }
  // gh and glab exit 1 with no HTTP answer when the connection drops: the transport's own error, no timeout code.
  const lost = new HostError('gh api PUT failed (exit 1)')
  for (const merge of [json(500), json(502), json(504), unparsed, lost, timeout()]) {
    assert.deepEqual(await github(gh({ merge }).transport).merge(ghRef, H, 'merge'), { outcome: 'pending' }, `GitHub ${JSON.stringify(merge)}`)
    assert.deepEqual(await gitlab(gl({ merge }).transport).merge(glRef, H, 'merge'), { outcome: 'pending' }, `GitLab ${JSON.stringify(merge)}`)
  }
  await assert.rejects(github(gh({ merge: json(422, { message: 'Merge method squash is not allowed' }) }).transport).merge(ghRef, H, 'squash'), /422: Merge method squash is not allowed/)
})

test('a lost connection through the real gh transport is pending', async () => {
  const { cliTransport } = await import('./transport.ts')
  const run = async () => ({ code: 1, stdout: '', stderr: 'error connecting to api.github.com' })
  const host = fake(() => undefined)
  const transport: Transport = async (r) => (r.method === 'PUT' ? cliTransport(run as any, 'gh', 'github.com')(r) : host.transport(r))
  assert.deepEqual(await github(transport).merge(ghRef, H, 'merge'), { outcome: 'pending' })
})

test("GitLab: a 405 with GitLab's own words keeps them; only a refusal with none gets detailed_merge_status", async () => {
  await assert.rejects(gitlab(gl({ merge: json(405, { message: 'Branch cannot be merged' }), status: 'mergeable' }).transport).merge(glRef, H, 'merge'), /405: Branch cannot be merged/)
  await assert.rejects(gitlab(gl({ merge: json(405, {}), status: 'mergeable' }).transport).merge(glRef, H, 'merge'), /GitLab says it can be merged, but refused/)
})

test('GitLab: a 401 on the merge (this account may not merge here) keeps GitLab\'s words, and with none says so, never "can be merged"', async () => {
  await assert.rejects(gitlab(gl({ merge: json(401, { message: 'You may not merge into main' }), status: 'mergeable' }).transport).merge(glRef, H, 'merge'), /401: You may not merge into main/)
  await assert.rejects(gitlab(gl({ merge: json(401, {}), status: 'mergeable' }).transport).merge(glRef, H, 'merge'), (e: Error) => e.message === 'GitLab did not merge it. Your GitLab account may not merge here.')
})

test('GitLab: the version read before the merge failing is a refusal and sends nothing', async () => {
  const sent: Request[] = []
  const adapter = gitlab(async (r) => (sent.push(r), r.path === '/version' ? json(500) : json(200, { state: 'merged' })))
  await assert.rejects(adapter.merge(glRef, H, 'merge'))
  assert.equal(sent.filter((r) => r.method === 'PUT').length, 0)
})

test("Bitbucket: the head is read as the last thing before the merge; a push at any earlier step is refused and nothing is sent", async () => {
  const { merge } = await import('../core/actions.ts')
  // Steps of one merge, in order: the pull request and the account, the branch and statuses (merging), then the last read.
  // A head that moves at read n means every read from n on gives OTHER.
  const pull = (head: string) => ({ id: 7, state: 'OPEN', author: { account_id: 'me' }, source: { commit: { hash: head.slice(0, 12) }, branch: { name: 'feature' } }, destination: { branch: { name: 'main' }, commit: { hash: B12 } } })
  const B12 = '2'.repeat(12)
  // Read 1: actions.merge reads the pull request. Read 2: the last read, after the branch and statuses. A push from read 3 on
  // lands after the last read: that is T16's window, and it is merged.
  const expected = ['refused', 'refused', 'merged']
  for (let pushAt = 1; pushAt <= 3; pushAt++) {
    let reads = 0
    const sent: Request[] = []
    const transport: Transport = async (r) => {
      sent.push(r)
      const call = `${r.method} ${r.path.split('?')[0]}`
      if (call === `GET ${B}`) return json(200, pull(++reads >= pushAt ? OTHER : H))
      if (call === 'GET /user') return json(200, { account_id: 'me' })
      if (call === `GET ${B}/commits`) return json(200, { values: [{ hash: H }, { hash: OTHER }] })
      if (call === `GET ${R}/commit/${B12}`) return json(200, { hash: '2'.repeat(40) })
      if (call === `GET ${R}/refs/branches/main`) return json(200, { merge_strategies: ['merge_commit'] })
      if (call === `GET ${B}/statuses`) return json(200, { values: [] })
      if (call === `GET ${B}/diffstat`) return json(200, { values: [] })
      if (call === `POST ${B}/merge`) return json(200, { state: 'MERGED', source: { commit: { hash: H.slice(0, 12) } } })
      return json(404)
    }
    const adapter = bitbucket(transport)
    const outcome = await merge(async () => adapter, bbRef, H, 'merge_commit', () => true).then((o) => o.outcome, (e) => e.message)
    const posted = sent.some((r) => r.method === 'POST')
    if (expected[pushAt - 1] === 'refused') {
      assert.match(String(outcome), /changed since it was read/, `a push seen at read ${pushAt}`)
      assert.equal(posted, false, `a push seen at read ${pushAt}: nothing sent`)
    } else assert.equal(outcome, 'merged', 'a push after the last read')
  }
})

test("GitLab's usual 405 body, \"405 Method Not Allowed\", is no words: a draft and a missing approval get their reason", async () => {
  const usual = json(405, { message: '405 Method Not Allowed' }) // GitLab's documentation and source
  await assert.rejects(gitlab(gl({ merge: usual, status: 'draft_status' }).transport).merge(glRef, H, 'merge'), (e: Error) => e.message === 'GitLab did not merge it. It is a draft.')
  await assert.rejects(gitlab(gl({ merge: usual, status: 'not_approved' }).transport).merge(glRef, H, 'merge'), (e: Error) => e.message === 'GitLab did not merge it. It needs an approval first.')
})

test('on every host, text that only repeats the status or its standard phrase is no words; real words are kept', async () => {
  const { ownWords } = await import('./adapter.ts')
  for (const said of ['405 Method Not Allowed', 'Method Not Allowed', '405', 'method not allowed.', ' 405: Method Not Allowed '])
    assert.equal(ownWords(405, said), '', said)
  assert.equal(ownWords(409, '409 Conflict'), '')
  assert.equal(ownWords(405, 'Pull Request is not mergeable'), 'Pull Request is not mergeable')
  assert.equal(ownWords(405, '405 Branch cannot be merged'), '405 Branch cannot be merged')
  await assert.rejects(github(gh({ merge: json(405, { message: 'Method Not Allowed' }) }).transport).merge(ghRef, H, 'merge'), (e: Error) => /answered 405$/.test(e.message))
  await assert.rejects(bitbucket(bb({ merge: json(405, { type: 'error', error: { message: '405 Method Not Allowed' } }) }).transport).merge(bbRef, H, 'merge_commit'), (e: Error) => /answered 405$/.test(e.message))
})

test('a 408 after the merge call was sent is pending on every host', async () => {
  const late = json(408, { message: 'Request Timeout' })
  assert.deepEqual(await github(gh({ merge: late }).transport).merge(ghRef, H, 'merge'), { outcome: 'pending' })
  assert.deepEqual(await gitlab(gl({ merge: late }).transport).merge(glRef, H, 'merge'), { outcome: 'pending' })
  assert.deepEqual(await bitbucket(bb({ merge: late }).transport).merge(bbRef, H, 'merge_commit'), { outcome: 'pending' })
})

test("every 4xx refusal of a merge shows the host's own words, on each host, and never the request path", async () => {
  for (const status of [400, 401, 404, 406, 422]) {
    const said = (e: Error) => e.message.includes('Validation Failed') && !e.message.includes('/repos') && !e.message.includes('/projects') && !e.message.includes('/repositories')
    await assert.rejects(github(gh({ merge: json(status, { message: 'Validation Failed' }) }).transport).merge(ghRef, H, 'merge'), said, `GitHub ${status}`)
    await assert.rejects(gitlab(gl({ merge: json(status, { message: 'Validation Failed' }) }).transport).merge(glRef, H, 'merge'), said, `GitLab ${status}`)
    await assert.rejects(bitbucket(bb({ merge: json(status, { type: 'error', error: { message: 'Validation Failed' } }) }).transport).merge(bbRef, H, 'merge_commit'), said, `Bitbucket ${status}`)
  }
  await assert.rejects(gitlab(gl({ merge: json(404, { message: '404 Merge request Not Found' }) }).transport).merge(glRef, H, 'merge'), (e: Error) => e.message === 'GitLab answered 404: 404 Merge request Not Found')
})

test('GitLab: a head pipeline that names the head but no status is unknown, not a failed check', async () => {
  const m = await gitlab(gl({ mr: { head_pipeline: { sha: H } } }).transport).merging(glRef, pr())
  assert.match((m.checks as { problem: string }).problem, /did not say the state/)
})
