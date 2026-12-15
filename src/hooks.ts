// The only file that registers a hook or the event: one handler each, in the order
// docs/architecture.md fixes ("Hooks and the event"). Later tasks fill the functions in their own files.
import type { OrcaWorkerApi } from 'orca/worker'
import type { Deny, Deps, ToolEvent } from './core/deps.ts'
import * as guard from './core/guard.ts'
import * as review from './core/review.ts'
import * as triggers from './core/triggers.ts'
import { denyCall } from './mcp/server.ts'
import * as tickets from './mcp/tickets.ts'
import { TOOL_NAMES } from './mcp/tools.ts'

export type Parts = { guard: typeof guard; tickets: typeof tickets; triggers: typeof triggers; review: typeof review }
export const parts: Parts = { guard, tickets, triggers, review }

// When the guard failed or the review terminals did not load: refuse Tandem's own tools, so a Tandem bug
// never posts or approves, and pass every other tool, so it never blocks the user's agents. Review
// terminals cannot be told apart then; their other tools are held by the launch flags alone.
export function failSafe(event: ToolEvent): Deny | undefined {
  if (!TOOL_NAMES.has(event.tool)) return undefined
  const deny = "Tandem's review guard is not ready, so its tools are off. Try again shortly."
  if (event.callId !== undefined) denyCall(event.callId, deny) // the call may come all the same: refused, not an intruder's
  return { deny }
}

export function register(orca: OrcaWorkerApi, deps: Deps, p: Parts = parts, guardReady: () => boolean = () => true): void {
  // One step's failure must not skip the next (a missed push, a missed status).
  const safely = (what: string, step: () => void) => {
    try {
      step()
    } catch (error) {
      deps.log(`${what} failed: ${String(error)}`)
    }
  }

  orca.hooks.on('agent.tool.before', (event, next) => {
    const tool = event as ToolEvent
    if (!guardReady()) return failSafe(tool)
    try {
      // Decide before anything else; a denied call makes no ticket.
      const denied = p.guard.decide(tool, deps)
      if (denied) return denied
      const changed = p.tickets.record(tool, deps)
      return changed ? next(changed as typeof event) : undefined
    } catch (error) {
      deps.log(`agent.tool.before failed: ${String(error)}`)
      return failSafe(tool)
    }
  })
  orca.hooks.on('agent.tool.after', (event) => {
    safely('tickets.close', () => p.tickets.close(event as ToolEvent, deps))
    safely('triggers.notePush', () => p.triggers.notePush(event as ToolEvent, deps))
  })
  orca.hooks.on('agent.launch.before', (event, next) => {
    const changed = p.guard.launchFlags(event, deps)
    return changed ? next(changed) : undefined
  })
  orca.events.on('agent.status.changed', (event) => {
    safely('review.noteStatus', () => p.review.noteStatus(event, deps))
    safely('triggers.noteDone', () => p.triggers.noteDone(event, deps))
  })
}
