// Task 3: a person's line comment. Stub from task 1: every request throws "not built".
import type { OrcaWorkerApi } from 'orca/worker'
import type { Deps } from '../core/deps.ts'
import type { Anchor, Comment, PullRequestRef } from '../core/model.ts'

declare module 'orca' {
  interface PluginRequests {
    'comment.post': { input: { ref: PullRequestRef; anchor: Anchor; body: string }; output: Comment }
  }
}

const notBuilt = (): never => {
  throw new Error('not built')
}

export function register(orca: OrcaWorkerApi, _deps: Deps): void {
  orca.panels.handle('comment.post', notBuilt)
}
