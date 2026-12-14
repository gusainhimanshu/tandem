// The MCP JSON-RPC handler. initialize, ping and tools/list give out only the public tool list. Every
// tools/call, reads included, needs a ticket (tickets.ts) and runs on the ticket's input. A call that
// passed the listener's checks but has no ticket trips the wire: every later tools/call is refused until
// the person resumes the tools.
import type { Json, ToolEvent } from '../core/deps.ts'
import { TOOL_LIST } from './tools.ts'

// The open tickets, filled by tickets.ts from Orca's hook. In memory only.
export const MAX_TICKETS = 100
export const TICKET_MS = 10 * 60_000 // the hook fires before the person's permission prompt, which can wait

export type Ticket = { agent: string; terminalId?: string; workspaceId: string | null; callId: string; tool: string; input: Json; canonical: string; at: number }

let open: Ticket[] = []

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
  const text = canonical(event.input)
  open = open.filter((t) => t.callId !== callId)
  // The input is kept as a copy: what was checked is what runs.
  open.push({ agent: event.agent, terminalId: event.terminalId, workspaceId: event.workspaceId, callId, tool: event.tool, input: JSON.parse(text) as Json, canonical: text, at })
  if (open.length > MAX_TICKETS) open = open.slice(-MAX_TICKETS)
}

export function dropTicket(callId: string): void {
  open = open.filter((t) => t.callId !== callId)
}

export function clearTickets(): void {
  open = []
}

// The open ticket with this callId, if its tool and input match. Used up either way: one call per ticket.
export function take(callId: unknown, name: string, args: unknown, now: number): Ticket | null {
  open = open.filter((t) => now - t.at < TICKET_MS)
  if (typeof callId !== 'string' || callId === '') return null
  const ticket = open.find((t) => t.callId === callId)
  if (!ticket) return null
  dropTicket(callId)
  return ticket.tool === `mcp__tandem__${name}` && ticket.canonical === canonical(args ?? {}) ? ticket : null
}

export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }
export type RunTool = (name: string, input: Json, ticket: Ticket) => Promise<ToolResult>

export const NOT_FROM_ORCA = "Tandem's tools work only from an agent in an Orca terminal."
export const TRIPPED = "Tandem's agent tools are off: a call came with no Orca announcement. The person can turn them back on in Tandem's panel."

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26']

export function createServer(opts: { now(): number; runTool: RunTool; onTrip(): void }) {
  let tripped = false
  const refuse = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true })

  async function call(params: Record<string, unknown>): Promise<ToolResult> {
    if (tripped) return refuse(TRIPPED)
    const name = typeof params.name === 'string' ? params.name : ''
    const meta = (params._meta ?? {}) as Record<string, unknown>
    // Claude Code sends the hook's callId as claudecode/toolUseId, Codex as callId (task 6 probe).
    const callId = meta['claudecode/toolUseId'] ?? meta.callId
    const ticket = take(callId, name, params.arguments, opts.now())
    if (!ticket) {
      tripped = true
      opts.onTrip()
      return refuse(NOT_FROM_ORCA)
    }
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
