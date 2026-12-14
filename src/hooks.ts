// The only file that registers a hook or the event: one handler each, in the order
// docs/architecture.md fixes ("Hooks and the event"). Later tasks fill the functions in their own files.
import type { OrcaWorkerApi } from 'orca/worker'
import type { Deps, ToolEvent } from './core/deps.ts'
import * as guard from './core/guard.ts'
import * as review from './core/review.ts'
import * as triggers from './core/triggers.ts'
import * as tickets from './mcp/tickets.ts'

export type Parts = { guard: typeof guard; tickets: typeof tickets; triggers: typeof triggers; review: typeof review }
export const parts: Parts = { guard, tickets, triggers, review }

export function register(orca: OrcaWorkerApi, deps: Deps, p: Parts = parts): void {
  orca.hooks.on('agent.tool.before', (event, next) => {
    // Decide before anything else; a denied call makes no ticket.
    const denied = p.guard.decide(event as ToolEvent, deps)
    if (denied) return denied
    const changed = p.tickets.record(event as ToolEvent, deps)
    return changed ? next(changed as typeof event) : undefined
  })
  orca.hooks.on('agent.tool.after', (event) => {
    p.tickets.close(event as ToolEvent, deps)
    p.triggers.notePush(event as ToolEvent, deps)
  })
  orca.hooks.on('agent.launch.before', (event, next) => {
    const changed = p.guard.launchFlags(event, deps)
    return changed ? next(changed) : undefined
  })
  orca.events.on('agent.status.changed', (event) => {
    p.review.noteStatus(event, deps)
    p.triggers.noteDone(event, deps)
  })
}
