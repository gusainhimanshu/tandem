// Task 9: a review run started from the tab's button, and the one Reviews every area of the worker shares.
import type { OrcaWorkerApi } from 'orca/worker'
import type { Deps } from '../core/deps.ts'
import { whenLoaded } from '../core/guard.ts'
import type { PullRequestRef, Repo, ReviewState } from '../core/model.ts'
import { reviewsFor, type Reviews } from '../core/review.ts'
import type { HostAdapter } from '../hosts/adapter.ts'
import { authFor } from '../hosts/auth.ts'
import { checkRef } from './pulls.ts'
import { endpointOff } from './tools.ts'

declare module 'orca' {
  interface PluginRequests {
    'review.run': { input: { ref: PullRequestRef }; output: ReviewState }
  }
}

export const reviewsOf = (deps: Deps, adapterFor: (repo: Repo) => Promise<HostAdapter>): Reviews => reviewsFor(deps, adapterFor, { endpointOff })

export function register(orca: OrcaWorkerApi, deps: Deps): void {
  const reviews = reviewsOf(deps, (repo) => authFor(deps).adapter(repo))
  orca.panels.handle('review.run', (input) => reviews.request(checkRef(input), { by: 'request' }))
  whenLoaded(() => void reviews.resume().catch((error) => deps.log(`review: could not take up earlier runs: ${String(error)}`)))
}
