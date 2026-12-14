// Task 9: a review run started from the tab's button. Stub from task 1: every request throws "not built".
import type { OrcaWorkerApi } from 'orca/worker'
import type { Deps } from '../core/deps.ts'
import type { PullRequestRef, ReviewState } from '../core/model.ts'

declare module 'orca' {
  interface PluginRequests {
    'review.run': { input: { ref: PullRequestRef }; output: ReviewState }
  }
}

const notBuilt = (): never => {
  throw new Error('not built')
}

export function register(orca: OrcaWorkerApi, _deps: Deps): void {
  orca.panels.handle('review.run', notBuilt)
}
