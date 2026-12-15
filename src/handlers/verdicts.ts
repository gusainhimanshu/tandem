// Task 7: verdicts, the per-repository switch and the one-off allowance. These requests arrive through
// plugin.request, so the actor is the person: they are person-only doors, and no agent tool reaches them.
import type { OrcaWorkerApi } from 'orca/worker'
import { createActions, refused } from '../core/actions.ts'
import type { Deps } from '../core/deps.ts'
import type { PullRequestRef, Repo } from '../core/model.ts'
import { giveAllowance, repoKey, setSwitch } from '../core/policy.ts'
import { repoFromRemote } from '../core/repos.ts'
import type { HostAdapter } from '../hosts/adapter.ts'
import { authFor } from '../hosts/auth.ts'
import { checkRef } from './pulls.ts'

declare module 'orca' {
  interface PluginRequests {
    'verdict.post': {
      input: { ref: PullRequestRef; verdict: 'approve' | 'request_changes'; body?: string; headSha: string }
      output: { ok: true }
    }
    'repo.setAgentsMayApprove': { input: { repo: Repo; value: boolean }; output: { ok: true } }
    'approval.allowOnce': { input: { ref: PullRequestRef; headSha: string }; output: { until: number } }
  }
}

export function createVerdicts(deps: Deps, adapterFor: (repo: Repo) => Promise<HostAdapter>) {
  const actions = createActions(adapterFor, deps)
  const headOf = (input: unknown) => (input as { headSha?: unknown }).headSha as string // actions refuse a missing or moved head

  // A repository Tandem lists: the origin of a local workspace (prs.list's rows come from these), as written there.
  async function known(want: Repo): Promise<Repo> {
    const added = await deps.storage.get('hosts')
    const gitlabHosts = (Array.isArray(added) ? added : []).flatMap((h: any) => (typeof h?.host === 'string' ? [h.host] : []))
    for (const ws of (await deps.workspaces()).filter((w) => w.hostId === null || w.hostId === 'local')) {
      const remote = await deps.run('git', ['remote', 'get-url', 'origin'], { cwd: ws.path, timeoutMs: 10_000 })
      const r = remote.code === 0 ? repoFromRemote(remote.stdout.trim(), gitlabHosts) : null
      if (r && r.kind === want.kind && repoKey(r) === repoKey(want)) return r
    }
    throw refused('not a repository Tandem lists')
  }

  return {
    // The head is read again from the host just before the verdict, whatever the screen sent.
    async post(input: unknown): Promise<{ ok: true }> {
      const ref = checkRef(input)
      const { verdict, body } = input as { verdict?: unknown; body?: unknown }
      if (verdict !== 'approve' && verdict !== 'request_changes') throw refused('a verdict is approve or request_changes')
      if (body !== undefined && typeof body !== 'string') throw refused('the text must be text')
      const person = { kind: 'person' as const, login: await (await adapterFor(ref)).me() }
      if (verdict === 'approve') await actions.approve(person, ref, headOf(input), body)
      else await actions.requestChanges(person, ref, headOf(input), body ?? '')
      deps.post('pr.changed', { ref })
      deps.post('prs.changed', null) // it no longer waits for this review
      return { ok: true }
    },

    async setAgentsMayApprove(input: unknown): Promise<{ ok: true }> {
      const { repo, value } = (input ?? {}) as { repo?: unknown; value?: unknown }
      if (typeof value !== 'boolean') throw refused('the switch is true or false')
      const { number: _, ...asked } = checkRef({ ref: { ...(repo as object), number: 1 } })
      // Off only narrows, so it is always allowed: a switch left on must stay reversible after its workspace is gone.
      await setSwitch(deps, value ? await known(asked) : asked, value)
      return { ok: true }
    },

    // For the head the person sees, which must still be the head: one pull request, one head, one use, an hour.
    async allowOnce(input: unknown): Promise<{ until: number }> {
      const ref = checkRef(input)
      const headSha = headOf(input)
      const pr = await (await adapterFor(ref)).pullRequest(ref)
      if (typeof headSha !== 'string' || pr.head.sha !== headSha) throw refused('the pull request changed since it was read. Read it again.')
      return { until: await giveAllowance(deps, ref, headSha) }
    }
  }
}

export function register(orca: OrcaWorkerApi, deps: Deps): void {
  const verdicts = createVerdicts(deps, (repo) => authFor(deps).adapter(repo))
  orca.panels.handle('verdict.post', (input) => verdicts.post(input))
  orca.panels.handle('repo.setAgentsMayApprove', (input) => verdicts.setAgentsMayApprove(input))
  orca.panels.handle('approval.allowOnce', (input) => verdicts.allowOnce(input))
}
