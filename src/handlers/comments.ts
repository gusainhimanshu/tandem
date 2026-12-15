// Task 3: a person's line comment. It arrives through plugin.request, so the actor is the person.
import type { OrcaWorkerApi } from 'orca/worker'
import { createActions, refused } from '../core/actions.ts'
import type { Deps } from '../core/deps.ts'
import type { Anchor, Comment, PullRequestRef, Repo } from '../core/model.ts'
import type { HostAdapter } from '../hosts/adapter.ts'
import { authFor } from '../hosts/auth.ts'
import { HostError, MAY_HAVE_POSTED } from '../hosts/transport.ts'
import { checkRef } from './pulls.ts'

declare module 'orca' {
  interface PluginRequests {
    'comment.post': { input: { ref: PullRequestRef; anchor: Anchor; body: string }; output: Comment }
  }
}

// The tab gives comment.post COMMENT_WAIT_MS (editor/review.ts); the worker answers first, so its own words are shown.
export const COMMENT_MS = 100_000

export function createComments(adapterFor: (repo: Repo) => Promise<HostAdapter>, ms = COMMENT_MS) {
  const actions = createActions(adapterFor)
  return {
    async post(input: unknown): Promise<Comment> {
      const ref = checkRef(input)
      const { anchor, body } = input as { anchor: unknown; body: string }
      if (typeof anchor !== 'object' || anchor === null) throw refused('a line comment needs its line') // the tab only comments on lines
      let timer: ReturnType<typeof setTimeout> | undefined
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new HostError(MAY_HAVE_POSTED), { code: 'timeout' as const })), ms)
      })
      try {
        return await Promise.race([actions.comment({ kind: 'person' }, ref, anchor as Anchor, body), late])
      } finally {
        clearTimeout(timer)
      }
    }
  }
}

export function register(orca: OrcaWorkerApi, deps: Deps): void {
  const comments = createComments((repo) => authFor(deps).adapter(repo))
  orca.panels.handle('comment.post', (input) => comments.post(input))
}
