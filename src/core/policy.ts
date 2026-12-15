// Task 7: the approval rule for agents (docs/architecture.md, "The approval rule"). The switch and the
// one-off allowance are written only by a person's request (src/handlers/verdicts.ts); no agent tool
// writes them. An agent's permission is read here, and an allowance is used up here, before any host call.
import type { Deps } from './deps.ts'
import type { PullRequest, PullRequestRef, Repo } from './model.ts'

export const ALLOWANCE_MS = 60 * 60_000

// A repository's identity on its host, the one key for the switch, the allowance and the verdict queue, so a
// remote cloned as O/R and GitHub's html_url for o/r are one repository. GitHub owners and names are
// case-insensitive, so the lower-cased path is its identity. GitLab must give the same for a project path
// (paths are case-insensitive there too) and Bitbucket its lower-case workspace/repo_slug; an adapter whose
// host is case-sensitive must not be keyed through here until it says so.
// ASCII letters only: toLowerCase would fold look-alikes such as the Kelvin sign (U+212A) into a plain k.
export const repoKey = (repo: Repo) => `${repo.host}/${repo.path.replace(/[A-Z]/g, (c) => c.toLowerCase())}`
export const switchKey = (repo: Repo) => `repo:${repoKey(repo)}`
const allowanceKey = (ref: PullRequestRef) => `allowance:${repoKey(ref)}#${ref.number}`

type Store = Pick<Deps, 'now' | 'storage'>

// On stores the repository too, so a switch left on stays listed (prs.list) after its workspace is gone. Off deletes.
export async function setSwitch(deps: Store, repo: Repo, value: boolean): Promise<void> {
  if (value) await deps.storage.set(switchKey(repo), { agentsMayApprove: true, repo: { kind: repo.kind, host: repo.host, path: repo.path } })
  else await deps.storage.delete(switchKey(repo))
}

export async function switchOn(deps: Pick<Deps, 'storage'>, repo: Repo): Promise<boolean> {
  return ((await deps.storage.get(switchKey(repo))) as { agentsMayApprove?: unknown } | null)?.agentsMayApprove === true
}

// Every repository whose switch is on, with or without a listed pull request.
export async function switchesOn(deps: Pick<Deps, 'storage'>): Promise<Repo[]> {
  const out: Repo[] = []
  for (const key of (await deps.storage.keys()).filter((k) => k.startsWith('repo:'))) {
    const value = (await deps.storage.get(key)) as { agentsMayApprove?: unknown; repo?: Repo } | null
    if (value?.agentsMayApprove === true && value.repo && typeof value.repo.path === 'string') out.push(value.repo)
  }
  return out
}

// When the live allowance for this pull request at this head ends, if there is one (pr.get shows it).
export async function allowanceUntil(deps: Store, ref: PullRequestRef, headSha: string): Promise<number | undefined> {
  const allowance = (await deps.storage.get(allowanceKey(ref))) as { headSha?: unknown; until?: unknown } | null
  const until = allowance?.until
  return allowance?.headSha === headSha && typeof until === 'number' && deps.now() < until ? until : undefined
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
  if ((await switchOn(deps, ref)) && pr.fromFork === false) return 'this repository lets agents approve'
  const allowance = (await deps.storage.get(allowanceKey(ref))) as { headSha?: unknown; until?: unknown } | null
  if (!allowance) return null
  await deps.storage.delete(allowanceKey(ref)) // used, expired or for another head: gone either way
  const fresh = typeof allowance.until === 'number' && deps.now() < allowance.until
  return fresh && allowance.headSha === pr.head.sha ? 'a one-off allowance from the user' : null
}

// A terminal Tandem launched for a review stays one for its whole life. This check is only as good as the
// `reviewTerminals` list task 9 writes to storage: until task 9, nothing writes it and no terminal is refused here.
export async function isReviewTerminal(deps: Store, terminalId: string): Promise<boolean> {
  const list = await deps.storage.get('reviewTerminals')
  return !!list && typeof list === 'object' && !Array.isArray(list) && Object.hasOwn(list, terminalId)
}
