// The MCP JSON-RPC handler. initialize, ping and tools/list give out only the public tool list. Every
// tools/call, reads included, needs a ticket (tickets.ts) and runs on the ticket's input. A call that
// passed the listener's checks but has no ticket trips the wire: every later tools/call is refused until
// the person resumes the tools.
import type { Json, ToolEvent } from '../core/deps.ts'
import { TOOL_LIST } from './tools.ts'

// The open tickets, filled by tickets.ts from Orca's hook. In memory only.
export const MAX_TICKETS = 100
export const TICKET_MS = 10 * 60_000 // the hook fires before the person's permission prompt, which can wait
export const STALE_MS = 5_000 // a newer hook from the same terminal ends an older ticket (a refused call fires no after)
export const WAIT_MS = 2_000 // how long a call with an unknown callId waits for its hook (Codex only reports its calls)

export type Ticket = { agent: string; terminalId?: string; workspaceId: string | null; callId: string; tool: string; input: Json; canonical: string; at: number }

let open: Ticket[] = []
let late: string[] = [] // callIds of tickets that ran out of time: their call is a late approval, not an intruder
let waiting: (() => void)[] = []

// Only finite numbers: JSON.parse reads 1e400 as Infinity, which JSON writes as null.
export function finite(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value)
  if (value && typeof value === 'object') return Object.values(value).every(finite)
  return true
}

// Sorted keys at every depth, so key order never matters; numbers and strings as JSON writes them.
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort()
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(',')}}`
  }
  return JSON.stringify(value ?? null)
}

export function addTicket(event: ToolEvent, callId: string, at: number): void {
  if (!finite(event.input)) return
  const text = canonical(event.input)
  open = open.filter((t) => t.callId !== callId)
  // The input is kept as a copy: what was checked is what runs.
  open.push({ agent: event.agent, terminalId: event.terminalId, workspaceId: event.workspaceId, callId, tool: event.tool, input: JSON.parse(text) as Json, canonical: text, at })
  if (open.length > MAX_TICKETS) open = open.slice(-MAX_TICKETS)
  for (const wake of waiting) wake()
  waiting = []
}

export function dropTicket(callId: string): void {
  open = open.filter((t) => t.callId !== callId)
}

// Any tool's hook from a terminal ends that terminal's tickets older than STALE_MS: an agent asks for one
// call at a time at a prompt, so an older ticket there is a call the person refused, which fires no after.
export function dropStale(terminalId: string | undefined, now: number): void {
  if (terminalId) open = open.filter((t) => t.terminalId !== terminalId || now - t.at < STALE_MS)
}

export function clearTickets(): void {
  open = []
  late = []
}

export type Taken = { ticket: Ticket } | { refused: 'none' | 'mismatch' | 'late' }

// The open ticket with this callId, if its tool and input match. Used up either way: one call per ticket.
export function take(callId: unknown, name: string, args: unknown, now: number): Taken {
  for (const t of open) if (now - t.at >= TICKET_MS) late = [...late, t.callId].slice(-MAX_TICKETS)
  open = open.filter((t) => now - t.at < TICKET_MS)
  if (typeof callId !== 'string' || callId === '') return { refused: 'none' }
  if (late.includes(callId)) {
    late = late.filter((id) => id !== callId)
    return { refused: 'late' }
  }
  const ticket = open.find((t) => t.callId === callId)
  if (!ticket) return { refused: 'none' }
  dropTicket(callId)
  return ticket.tool === `mcp__tandem__${name}` && ticket.canonical === canonical(args ?? {}) ? { ticket } : { refused: 'mismatch' }
}

// Resolves when a ticket is added, or after ms.
function nextTicket(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    waiting.push(() => (clearTimeout(timer), resolve()))
  })
}

export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }
export type RunTool = (name: string, input: Json, ticket: Ticket) => Promise<ToolResult>

export const NOT_FROM_ORCA = "Tandem's tools work only from an agent in an Orca terminal."
export const TRIPPED = "Tandem's agent tools are off: a call came with no Orca announcement. The person can turn them back on in Tandem's panel."
export const LATE = 'Tandem refused this call: it was approved more than 10 minutes after it was asked. Make the call again.'
export const NOT_FINITE = 'Tandem refused this call: every number in its input must be finite.'

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26']

export function createServer(opts: { now(): number; runTool: RunTool; onTrip(): void; tripped?: boolean; waitMs?: number }) {
  let tripped = opts.tripped === true
  const refuse = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true })

  async function call(params: Record<string, unknown>): Promise<ToolResult> {
    if (tripped) return refuse(TRIPPED)
    const name = typeof params.name === 'string' ? params.name : ''
    const meta = (params._meta ?? {}) as Record<string, unknown>
    // Claude Code sends the hook's callId as claudecode/toolUseId, Codex as callId (task 6 probe).
    const callId = meta['claudecode/toolUseId'] ?? meta.callId
    if (!finite(params.arguments)) return refuse(NOT_FINITE)
    const deadline = Date.now() + (opts.waitMs ?? WAIT_MS)
    let taken = take(callId, name, params.arguments, opts.now())
    // A callId with no ticket yet may be ahead of its own hook: wait for the hook, at most WAIT_MS.
    while ('refused' in taken && taken.refused === 'none' && typeof callId === 'string' && callId !== '' && Date.now() < deadline) {
      await nextTicket(deadline - Date.now())
      if (tripped) return refuse(TRIPPED)
      taken = take(callId, name, params.arguments, opts.now())
    }
    if ('refused' in taken) {
      if (taken.refused === 'late') return refuse(LATE)
      if (!tripped) {
        tripped = true
        opts.onTrip()
      }
      return refuse(NOT_FROM_ORCA)
    }
    const { ticket } = taken
    try {
      return await opts.runTool(name, ticket.input, ticket)
    } catch (error) {
      return refuse(error instanceof Error ? error.message : 'refused')
    }
  }

  return {
    get tripped() {
      return tripped
    },
    resume() {
      tripped = false
    },
    // One parsed JSON-RPC message in; the answer, or null for a notification (HTTP 202).
    async handle(message: unknown): Promise<Json | null> {
      const msg = (message && typeof message === 'object' && !Array.isArray(message) ? message : {}) as Record<string, unknown>
      const id = msg.id as Json | undefined
      const ok = (result: unknown) => ({ jsonrpc: '2.0', id: id ?? null, result }) as Json
      const fail = (code: number, text: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message: text } }) as Json
      if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return fail(-32600, 'not a JSON-RPC request')
      if (id === undefined) return null
      const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>
      switch (msg.method) {
        case 'initialize': {
          const asked = params.protocolVersion
          return ok({
            protocolVersion: typeof asked === 'string' && VERSIONS.includes(asked) ? asked : VERSIONS[0],
            capabilities: { tools: {} },
            serverInfo: { name: 'tandem', version: '0.0.1' }
          })
        }
        case 'ping':
          return ok({})
        case 'tools/list':
          return ok({ tools: TOOL_LIST })
        case 'tools/call':
          return ok(await call(params))
        default:
          return fail(-32601, 'method not found')
      }
    }
  }
}

export type Server = ReturnType<typeof createServer>
