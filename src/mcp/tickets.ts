// Task 6: tickets for the agent endpoint (docs/architecture.md, "The agent endpoint").
// Stub from task 1: every hook function passes.
import type { Deps, ToolEvent } from '../core/deps.ts'

// agent.tool.before, step 2. Returns the changed event (Claude Code's `_ticket`), else undefined (pass).
export function record(_event: ToolEvent, _deps: Deps): ToolEvent | undefined {
  return undefined
}

// agent.tool.after, step 1.
export function close(_event: ToolEvent, _deps: Deps): void {}
