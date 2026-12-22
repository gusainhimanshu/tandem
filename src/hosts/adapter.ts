// The HostAdapter interface (docs/architecture.md, "One model, three hosts"). Every call is the one
// named for that host in docs/domain.md; host quirks stay inside the adapter that has them.
import type { Anchor, ChangedFile, Comment, Conflicts, Merging, MergeOutcome, PullRequest, PullRequestRef, Repo, Row, Thread } from '../core/model.ts'
import { STATUS_CODES } from 'node:http'
import { HostError, type Transport } from './transport.ts'

// headSha as the host's list gives it: Bitbucket's has 12 characters.
export type OpenPull = Row & { headSha: string }
// One question holds at most this many branches, and their names at most this many characters once encoded for an address:
// Bitbucket takes them there, and refused an address of 4,700 (3,700 was fine).
export const BRANCHES = { COUNT: 50, CHARS: 3_000 }

export interface HostAdapter {
  // me(), Comment.login and reviewers[].login are the same kind of identifier on a host (GitHub and
  // GitLab: the username; Bitbucket: pick one, such as account_id, and use it in all three), so T9 can
  // compare a comment's author with me().
  me(): Promise<string>
  pullRequestForBranch(repo: Repo, branch: string, headSha: string): Promise<PullRequestRef | null>
  // The same question for many branches of one repository at once (the caller keeps to BRANCHES): every open pull request
  // of each, a fork's branch of the same name left out. A branch that was not answered whole is not in the map, and is asked
  // alone; so is every branch when the method is absent. Throws when the host fails: that is never "no pull request".
  pullRequestsForBranches?(repo: Repo, branches: string[]): Promise<Map<string, OpenPull[]>>
  // GitHub and GitLab: one list for every repository; Bitbucket asks each of `repos`. GitLab takes only the host from the first
  // one, for its rows: it is the one adapter with many hosts. Rows carry no review state.
  // complete: false when the list was cut short or the host says it did not search everything.
  awaitingMyReview(repos: Repo[]): Promise<{ rows: Row[]; complete: boolean }>
  pullRequest(ref: PullRequestRef): Promise<PullRequest>
  files(ref: PullRequestRef): Promise<{ files: ChangedFile[]; complete: boolean }>
  // Line threads and pull-request-level comments, read within a bound the adapter sets (a request must
  // answer in time). more: 0 = all read; n = exactly n comments not read; null = more exist, count unknown
  // (a host that cannot count what it did not read without more requests says null, never spends them).
  threads(ref: PullRequestRef): Promise<{ threads: Thread[]; more: number | null }>
  comment(ref: PullRequestRef, anchor: Anchor | null, body: string): Promise<Comment>
  editComment(ref: PullRequestRef, id: string, body: string): Promise<void>
  approve(ref: PullRequestRef, headSha: string, note?: string): Promise<void> // called only by actions.approve, right after it re-read the head
  requestChanges(ref: PullRequestRef, headSha: string, body: string): Promise<void>
  // How this pull request may be merged, as the host says now: read for your own open pull request by pr.get, and again by
  // actions.merge. `pr` is the pull request just read, for its target branch and head.
  merging(ref: PullRequestRef, pr: PullRequest): Promise<Merging>
  // Called only by actions.merge, right after it re-read everything. The host is given the head where it takes one. Never
  // sends anything about the branch, waiting for checks or an override. A write with no answer is { outcome: 'pending' }.
  merge(ref: PullRequestRef, headSha: string, way: string): Promise<MergeOutcome>
  // Whether the signed-in person can write to (push to) this repository, from the host's own answer about them, never from
  // comparing names. Throws when the host did not say: unknown is neither yes nor no.
  mayWrite(repo: Repo): Promise<boolean>
  // Throws the refusal every write would meet on this host, so that a review is not run for nothing. Absent: nothing to ask.
  canWrite?(): Promise<void>
  context(ref: PullRequestRef): Promise<{
    readme: string
    docs: { path: string; text: string }[]
    merged: { number: number; title: string }[]
    issues: { title: string; body: string; url: string }[] // issues of this repository only
  }>
}

// A host that works conflicts out on request says "not yet" at first (GitHub: under 2 s, seen live on a small repository).
// Asked once more after this long, and never again: then the bar says it is not known yet.
export const AGAIN = { MS: 2_000 }
export async function onceMore(first: Conflicts, read: () => Promise<Conflicts>): Promise<Conflicts> {
  if (first !== 'not_yet') return first
  await new Promise((r) => setTimeout(r, AGAIN.MS))
  return read().catch(() => first)
}

export type MakeAdapter = (transport: Transport) => HostAdapter

// Check states of every host, written lower case without '_' (GitHub's IN_PROGRESS, Bitbucket's INPROGRESS). A state in
// neither list (failure, error, timed out, cancelled, stopped, action required, GitHub's STARTUP_FAILURE, STALE and
// COMPLETED, and any other) is counted as failed, never as passed: "all passed" is said only when each one is known to have passed.
// GitHub's REQUESTED: "The check suite or run has been requested" (CheckStatusState), not started yet.
const RUNNING = new Set('requested pending queued inprogress waiting expected created manual running preparing scheduled waitingforresource'.split(' '))
const PASSED = new Set('success successful neutral skipped'.split(' '))
export function countChecks(states: { state: unknown; count?: unknown }[]): { failed: number; running: number; passed: number } {
  const out = { failed: 0, running: 0, passed: 0 }
  for (const { state, count = 1 } of states) {
    const n = Number.isSafeInteger(count) && (count as number) > 0 ? (count as number) : 0
    const s = typeof state === 'string' ? state.toLowerCase().replace(/_/g, '') : ''
    out[PASSED.has(s) ? 'passed' : RUNNING.has(s) ? 'running' : 'failed'] += n // FAILED and every unknown state
  }
  return out
}

// After a merge call has been sent, only a host's 4xx answer is a refusal. Anything else (no answer, a lost gh or glab
// connection, a 5xx, a 2xx Tandem cannot read) may have merged, so it is "the host has not said", never "refused".
// 408 is the host saying it timed out waiting: it may still have merged, so it is pending too.
export const refusedByHost = (error: unknown): boolean => error instanceof HostError && error.status >= 400 && error.status < 500 && error.status !== 408

// A host's words for a refusal, or '' when they only repeat the status: "405 Method Not Allowed" (GitLab's usual 405 body)
// says nothing, so the caller then asks the host why, where it can.
export function ownWords(status: number, words: string): string {
  const rest = words.toLowerCase().replace(String(status), '').replace((STATUS_CODES[status] ?? '').toLowerCase(), '')
  return /[a-z0-9]/.test(rest) ? words : ''
}
