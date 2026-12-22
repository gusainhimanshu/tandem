// The host-neutral model, in the glossary's words (docs/architecture.md, "One model, three hosts").

export type HostKind = 'github' | 'gitlab' | 'bitbucket'
export type Repo = { kind: HostKind; host: string; path: string } // 'owner/repo', 'group/sub/project', 'workspace/repo'
export type PullRequestRef = Repo & { number: number } // GitLab iid, Bitbucket id
export type Verdict = 'approved' | 'changes_requested' | 'none'
export type PullRequest = {
  ref: PullRequestRef
  url: string
  title: string
  body: string
  author: string
  state: 'open' | 'merged' | 'closed'
  draft: boolean
  fromFork: boolean // true also when the source repository cannot be read
  head: { sha: string; branch: string }
  base: { sha: string; branch: string }
  startSha?: string
  reviewers: { login: string; verdict: Verdict }[]
  size?: { files: number; additions: number; deletions: number } // absent = the host could not give all of it, never 0
}
export type ChangedFile = {
  path: string
  oldPath?: string
  status: 'added' | 'modified' | 'deleted' | 'renamed'
  additions: number
  deletions: number
  patch?: string // no patch = not shown, never "empty"
}
export type Anchor = {
  path: string
  oldPath?: string
  side: 'new' | 'old'
  newLine?: number
  oldLine?: number
  headSha: string
  baseSha: string
  startSha?: string
}
export type Actor = { kind: 'person' } | { kind: 'agent'; name: string }
// cut: pr.get gives only the start of a long body; the rest is at `url`.
// notice: only on the answer to a post: what was posted otherwise than asked, for the agent that asked.
// editedByOther: false only when the host showed that nobody but its author ever edited the comment. Absent or true: not shown.
export type Comment = { id: string; login: string; agent?: string; body: string; createdAt: string; url: string; editedByOther?: boolean; notice?: string; cut?: true }
export type Thread = { id: string; anchor?: Anchor; outdated: boolean; resolved: boolean; comments: Comment[] }
export type Bullet = {
  topic: 'product' | 'recent' | 'change' | 'risk' | 'check' | 'size'
  text: string
  where?: { path: string; line: number } // risks point at a line of the diff
}
export type Summary = {
  headSha: string
  agent: string
  bullets: Bullet[]
  recommendation: 'approve' | 'request_changes' | 'comment'
  notRead: string[]
  moreRisks: number // risky parts found beyond the listed risks, left as line comments
}

// A review run's state as the screens show it (prs.list rows, pr.get, review.run).
export type ReviewState = { state: 'queued' | 'running' | 'done' | 'failed'; risks?: number; why?: string }
export type Row = { ref: PullRequestRef; title: string; updatedAt: number; review?: ReviewState }

// Merging your own pull request (task 15, docs/architecture.md "Your own pull request"). ways: what this repository
// allows for this target branch (one on GitLab); suggested: the host's own pick among them; off: why Tandem does not
// merge this one at all (a merge queue or train, ways that could not be read).
export type Checks = { failed: number; running: number; passed: number } | { problem: string }
// conflicts: with the target branch, as the host says. not_yet: it is still working it out. A host's other reasons to
// refuse a merge (checks, reviews, a draft, behind the target) are never told as a conflict.
export type Conflicts = 'none' | 'conflicts' | 'not_yet' | { problem: string }
export type Merging = { ways: { id: string; words: string }[]; suggested?: string; checks: Checks; conflicts: Conflicts; off?: string }
// merged: only when the host's answer says so; head is the commit it names as merged. pending: the host has not said.
export type MergeOutcome = { outcome: 'merged'; head: string } | { outcome: 'pending' }
