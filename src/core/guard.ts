// Task 9: the review-terminal guard (docs/architecture.md, "A review agent is boxed in").
// Stub from task 1: every hook function passes.
import type { Deps, Deny, LaunchEvent, ToolEvent } from './deps.ts'

// Reads the stored review terminals. src/worker.ts awaits it before any hook is registered.
export async function load(_deps: Deps): Promise<void> {}

// agent.tool.before, step 1. Synchronous: no awaited call before the answer. A deny stops the chain.
export function decide(_event: ToolEvent, _deps: Deps): Deny | undefined {
  return undefined
}

// agent.launch.before: the changed launch for a pending review launch, else undefined (pass).
export function launchFlags(_event: LaunchEvent, _deps: Deps): LaunchEvent | undefined {
  return undefined
}
