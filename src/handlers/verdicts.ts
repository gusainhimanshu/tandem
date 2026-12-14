// Task 7: verdicts, the per-repository switch and the one-off allowance. Only a person's request writes
// the switch or an allowance. Stub from task 1: every request throws "not built".
import type { OrcaWorkerApi } from 'orca/worker'
import type { Deps } from '../core/deps.ts'
import type { PullRequestRef, Repo } from '../core/model.ts'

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

const notBuilt = (): never => {
  throw new Error('not built')
}

export function register(orca: OrcaWorkerApi, _deps: Deps): void {
  orca.panels.handle('verdict.post', notBuilt)
  orca.panels.handle('repo.setAgentsMayApprove', notBuilt)
  orca.panels.handle('approval.allowOnce', notBuilt)
}
