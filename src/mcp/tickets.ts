// Tickets for the agent endpoint (docs/architecture.md, "The agent endpoint"). Orca's agent.tool.before
// says an agent in one of its terminals is about to call one of Tandem's tools; that makes a ticket. The
// store and the HTTP side's `take` are in server.ts: hooks.ts types this file's exports as exactly these two.
import type { Deps, ToolEvent } from '../core/deps.ts'
import { addTicket, dropStale, dropTicket } from './server.ts'
import { TOOL_NAMES } from './tools.ts'

// agent.tool.before, step 2, for every tool. Tickets only for exact full names: no suffix or pattern.
// The event is never changed.
export function record(event: ToolEvent, deps: Deps): ToolEvent | undefined {
  dropStale(event.terminalId, deps.now())
  if (TOOL_NAMES.has(event.tool) && typeof event.callId === 'string' && event.callId !== '') addTicket(event, event.callId, deps.now())
  return undefined
}

// agent.tool.after, step 1. A refused call fires no after (probed): the terminal's next hook ends its ticket.
export function close(event: ToolEvent, _deps: Deps): void {
  if (typeof event.callId === 'string') dropTicket(event.callId)
}
