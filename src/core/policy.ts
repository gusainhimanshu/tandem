// Task 7: the approval rule for agents (docs/architecture.md, "The approval rule"). The switch and the
// one-off allowance are written only by a person's request (src/handlers/verdicts.ts); no agent tool
// writes them. An agent's permission is read here, and an allowance is used up here, before any host call.
import type { Deps } from './deps.ts'
import type { PullRequest, PullRequestRef, Repo } from './model.ts'

export const ALLOWANCE_MS = 60 * 60_000

export const switchKey = (repo: Repo) => `repo:${repo.host}/${repo.path}` // pr.get reads the same key
const allowanceKey = (ref: PullRequestRef) => `allowance:${ref.host}/${ref.path}#${ref.number}`

type Store = Pick<Deps, 'now' | 'storage'>

export async function setSwitch(deps: Store, repo: Repo, value: boolean): Promise<void> {
  await deps.storage.set(switchKey(repo), { agentsMayApprove: value })
}

// One pull request, one head, one use, at most an hour.
export async function giveAllowance(deps: Store, ref: PullRequestRef, headSha: string): Promise<number> {
  const until = deps.now() + ALLOWANCE_MS
  await deps.storage.set(allowanceKey(ref), { headSha, until })
  return until
}

// Why this agent may approve this pull request at its head just read, or null. The switch never covers a
// fork (fromFork is also true when the source repository is unknown); an allowance is deleted from storage
// before this returns, so it is spent even if the host call then fails. Callers serialise per pull request.
export async function takeAgentPermission(deps: Store, { ref, pr }: { ref: PullRequestRef; pr: PullRequest }): Promise<string | null> {
  const repoSwitch = (await deps.storage.get(switchKey(ref))) as { agentsMayApprove?: unknown } | null
  if (repoSwitch?.agentsMayApprove === true && pr.fromFork === false) return 'this repository lets agents approve'
  const allowance = (await deps.storage.get(allowanceKey(ref))) as { headSha?: unknown; until?: unknown } | null
  if (!allowance) return null
  await deps.storage.delete(allowanceKey(ref)) // used, expired or for another head: gone either way
  const fresh = typeof allowance.until === 'number' && deps.now() < allowance.until
  return fresh && allowance.headSha === pr.head.sha ? 'a one-off allowance from the user' : null
}

// A terminal Tandem launched for a review stays one for its whole life (task 9 writes the list).
export async function isReviewTerminal(deps: Store, terminalId: string): Promise<boolean> {
  const list = await deps.storage.get('reviewTerminals')
  return !!list && typeof list === 'object' && !Array.isArray(list) && Object.hasOwn(list, terminalId)
}
