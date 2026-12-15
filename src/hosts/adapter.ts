// The HostAdapter interface (docs/architecture.md, "One model, three hosts"). Every call is the one
// named for that host in docs/domain.md; host quirks stay inside the adapter that has them.
import type { Anchor, ChangedFile, Comment, PullRequest, PullRequestRef, Repo, Row, Thread } from '../core/model.ts'
import type { Transport } from './transport.ts'

// headSha as the host's list gives it: Bitbucket's has 12 characters.
export type OpenPull = Row & { headSha: string }
export const BRANCHES = 50

export interface HostAdapter {
  // me(), Comment.login and reviewers[].login are the same kind of identifier on a host (GitHub and
  // GitLab: the username; Bitbucket: pick one, such as account_id, and use it in all three), so T9 can
  // compare a comment's author with me().
  me(): Promise<string>
  pullRequestForBranch(repo: Repo, branch: string, headSha: string): Promise<PullRequestRef | null>
  // The same question for many branches of one repository, in one call per BRANCHES of them: every open pull request of each,
  // a fork's branch of the same name left out. A branch that was not answered whole is not in the map, and is asked alone;
  // so is every branch when the method is absent. Throws when the host fails: that is never "no pull request".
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
  // Throws the refusal every write would meet on this host, so that a review is not run for nothing. Absent: nothing to ask.
  canWrite?(): Promise<void>
  context(ref: PullRequestRef): Promise<{
    readme: string
    docs: { path: string; text: string }[]
    merged: { number: number; title: string }[]
    issues: { title: string; body: string; url: string }[] // issues of this repository only
  }>
}

export type MakeAdapter = (transport: Transport) => HostAdapter

// Asks for BRANCHES at a time, side by side. `ask` gives the pull requests of these branches and whether that is all of them.
export async function byBranch(branches: string[], ask: (some: string[]) => Promise<{ pulls: (OpenPull & { branch: string })[]; whole: (branch: string) => boolean }>): Promise<Map<string, OpenPull[]>> {
  const chunks = Array.from({ length: Math.ceil(branches.length / BRANCHES) }, (_, i) => branches.slice(i * BRANCHES, (i + 1) * BRANCHES))
  const answers = await Promise.all(
    chunks.map(async (some) => {
      const { pulls, whole } = await ask(some)
      return some.filter(whole).map((name): [string, OpenPull[]] => [name, pulls.flatMap(({ branch, ...pull }) => (branch === name ? [pull] : []))])
    })
  )
  return new Map(answers.flat())
}
