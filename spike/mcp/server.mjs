// Minimal stdio MCP server (no deps): one tool, `tandem_spike_whoami`, that returns what it can
// see about its caller (env and parent process), and logs each call to the plugin's spike log.
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createInterface } from 'node:readline'

// Outside the plugin folder: a write inside a dev folder reloads the plugin and restarts its worker.
const LOG = join(tmpdir(), 'tandem-spike-mcp-calls.log')
const log = (o) => appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), ...o }) + '\n')
const send = (o) => process.stdout.write(JSON.stringify(o) + '\n')
const callerEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => /ORCA|CLAUDE|CODEX|AGENT|TERM_SESSION|PANE/i.test(k) && !/TOKEN|KEY|SECRET/i.test(k)))

log({ event: 'start', cwd: process.cwd(), pid: process.pid, ppid: process.ppid, argv: process.argv.slice(2), env: callerEnv() })
createInterface({ input: process.stdin }).on('line', (line) => {
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (msg.method === 'initialize') {
    log({ event: 'initialize', clientInfo: msg.params?.clientInfo })
    return send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'tandem-spike', version: '0.1.0' } } })
  }
  if (msg.method === 'tools/list') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'tandem_spike_whoami', description: 'Spike tool: echoes what the server can see about its caller.', inputSchema: { type: 'object', properties: { note: { type: 'string' } } } }] } })
  }
  if (msg.method === 'tools/call') {
    const seen = { args: msg.params?.arguments, meta: msg.params?._meta ?? null, ppid: process.ppid, env: callerEnv() }
    log({ event: 'call', ...seen })
    return send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(seen) }] } })
  }
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'not found' } })
})
