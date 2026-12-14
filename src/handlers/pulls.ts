// Task 3: the pull request list, one pull request, one file's diff rows, and opening the review tab.
// Stub from task 1: every request throws "not built".
import type { OrcaWorkerApi } from 'orca/worker'
import type { Deps } from '../core/deps.ts'
import type { ChangedFile, PullRequest, PullRequestRef, ReviewState, Row, Summary, Thread } from '../core/model.ts'

declare module 'orca' {
  interface PluginRequests {
    'prs.list': { output: { mine: Row[]; waiting: Row[]; nextCheckAt: number; toolsOff?: 'port' | 'tripwire' } }
    'review.open': { input: { ref: PullRequestRef }; output: { opened: true } }
    'pr.get': {
      input: { ref: PullRequestRef }
      output: {
        pr: PullRequest
        files: ChangedFile[]
        complete: boolean
        threads: Thread[]
        me: string
        summary?: Summary
        review?: ReviewState
        agentsMayApprove: boolean
        allowanceUntil?: number
      }
    }
    'pr.file': {
      input: { ref: PullRequestRef; path: string }
      output: { rows: { kind: '+' | '-' | ' '; oldLine?: number; newLine?: number; text: string }[]; notShown?: string }
    }
  }
  interface PluginPanelEvents {
    'prs.changed': null
    'pr.changed': { ref: PullRequestRef }
  }
}

const notBuilt = (): never => {
  throw new Error('not built')
}

export function register(orca: OrcaWorkerApi, _deps: Deps): void {
  orca.panels.handle('prs.list', notBuilt)
  orca.panels.handle('review.open', notBuilt)
  orca.panels.handle('pr.get', notBuilt)
  orca.panels.handle('pr.file', notBuilt)
}
