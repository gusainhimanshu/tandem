// Throwaway spike worker: each handler probes one platform claim for docs/platform.md.
// Every event and hook it hears is appended to storage key 'log' (last 200) and to orca.log.
import type { OrcaWorkerApi } from 'orca/worker'
import { execFile } from 'node:child_process'

type Run = { code: number | string | null; stdout: string; stderr: string }
const run = (cmd: string, args: string[], cwd?: string): Promise<Run> =>
  new Promise((resolve) =>
    execFile(cmd, args, { cwd, timeout: 20000, windowsHide: true }, (err, stdout, stderr) =>
      resolve({ code: err ? ((err as NodeJS.ErrnoException).code ?? 1) : 0, stdout: String(stdout).slice(0, 2000), stderr: String(stderr).slice(0, 2000) })
    )
  )

export default function activate(orca: OrcaWorkerApi): void {
  const started = Date.now()
  const record = async (kind: string, payload: unknown) => {
    const line = JSON.parse(JSON.stringify({ at: Date.now(), kind, payload })) // storage refuses undefined
    orca.log(JSON.stringify(line).slice(0, 4000))
    const prev = ((await orca.storage.get('log')) as unknown[] | null) ?? []
    await orca.storage.set('log', [...prev, line].slice(-200) as never)
  }

  orca.log(`activate node=${process.version} pid=${process.pid} cwd=${process.cwd()}`)

  // 7. Timer: does a setInterval survive while the plugin is enabled (status bar item keeps it alive)?
  let ticks = 0
  // 2 (review): an MCP server inside the worker, for `mcpServers[].url` (no file path needed).
  // Minimal Streamable HTTP: JSON-RPC POST in, one JSON response out. Logs headers to see the caller.
  // Guards (review ask): refuse browser requests (Origin, DNS-rebinding Host, non-JSON body), and run a
  // tool call only when an Orca terminal agent announced that exact call in agent.tool.before just before.
  const PORT = 47811
  const HOSTS = [`127.0.0.1:${PORT}`, `localhost:${PORT}`]
  const announced: { tool: string; input: string; at: number; agent: string; terminalId?: string; callId?: string }[] = []
  // Valid until the matching agent.tool.after (the call ended, ran or not) or 10 min: agent.tool.before
  // fires before the person's permission prompt, and a call approved by hand comes later (16.7 s seen).
  const WINDOW_MS = 10 * 60_000
  const claim = (name: string, args: unknown) => {
    const now = Date.now(), input = JSON.stringify(args ?? {})
    const i = announced.findIndex((a) => now - a.at < WINDOW_MS && a.tool.endsWith('__' + name) && a.input === input)
    return i < 0 ? null : announced.splice(i, 1)[0] // one hook authorizes one call
  }
  void import('node:http').then(({ createServer }) => {
    const server = createServer((req, res) => {
      const deny = (code: number, why: string) => {
        void record('mcp.http.refused', { why, origin: req.headers.origin, host: req.headers.host, type: req.headers['content-type'] })
        res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify({ error: why }))
      }
      if (req.headers.origin !== undefined) return deny(403, 'origin header present')
      if (!HOSTS.includes(String(req.headers.host))) return deny(403, 'bad host')
      if (req.method !== 'POST') return deny(405, 'POST only')
      if (!/^application\/json(;|$)/i.test(String(req.headers['content-type'] ?? ''))) return deny(415, 'content-type must be application/json')
      let body = ''
      req.on('data', (c) => (body += c)).on('end', () => {
        let msg: { id?: number; method?: string; params?: { name?: string; arguments?: unknown } } = {}
        try { msg = JSON.parse(body) } catch { return deny(400, 'bad json') }
        const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !/authorization|cookie/i.test(k)))
        if (msg.id === undefined) { res.writeHead(202).end(); return }
        let caller = null
        if (msg.method === 'tools/call') {
          caller = claim(String(msg.params?.name), msg.params?.arguments)
          if (!caller) {
            void record('mcp.http.refused', { why: 'no matching agent.tool.before', tool: msg.params?.name })
            res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { isError: true, content: [{ type: 'text', text: 'refused: no matching agent.tool.before from an Orca terminal agent' }] } }))
            return
          }
          void record('mcp.http.call', { tool: msg.params?.name, caller })
        }
        const result =
          msg.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'tandem-http', version: '0.1.0' } }
          : msg.method === 'tools/list' ? { tools: [{ name: 'tandem_http_whoami', description: 'Spike tool served by the plugin worker over HTTP.', inputSchema: { type: 'object', properties: { note: { type: 'string' } } } }] }
          : msg.method === 'tools/call' ? { content: [{ type: 'text', text: JSON.stringify({ servedBy: `worker pid ${process.pid}`, caller, ua: headers['user-agent'] }) }] }
          : {}
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }))
      })
    })
    // Squatting: another program on the port gets the agents' calls; we can only notice and warn.
    server.on('error', (e: NodeJS.ErrnoException) => {
      orca.log(`mcp http listen failed: ${e.code}`)
      void orca.host.call('statusBar.update', { id: 'spike', text: `MCP port ${PORT} taken`, tone: 'danger' })
    })
    server.listen(PORT, '127.0.0.1', () => orca.log(`mcp http listening 127.0.0.1:${PORT}`))
  })

  setInterval(() => {
    ticks++
    orca.log(`tick ${ticks} pid=${process.pid}`)
    void orca.storage.set('ticks', { ticks, started, last: Date.now() })
    void orca.host.call('statusBar.update', { id: 'spike', text: `spike ${ticks}` })
  }, 60_000)

  // 5. Events and hooks.
  for (const ev of ['workspace.changed', 'agent.status.changed', 'workspace.created'] as const) {
    orca.events.on(ev, (p) => record(ev, p))
  }
  orca.hooks.on('agent.tool.before', (e) => {
    if (announced.length > 100) announced.shift()
    announced.push({ tool: e.tool, input: JSON.stringify(e.input ?? {}), at: Date.now(), agent: e.agent, terminalId: e.terminalId, callId: e.callId })
    void record('agent.tool.before', e)
  })
  orca.hooks.on('agent.tool.after', (e) => {
    const i = announced.findIndex((a) => a.callId !== undefined && a.callId === e.callId)
    if (i >= 0) announced.splice(i, 1)
    void record('agent.tool.after', e)
  })
  orca.hooks.on('agent.prompt.before', (e) => { void record('agent.prompt.before', e) })

  orca.panels.handle('probe.env', async () => ({ node: process.version, main: import.meta.url, pid: process.pid, cwd: process.cwd(), platform: process.platform, uptimeS: Math.round((Date.now() - started) / 1000), granted: orca.grantedCapabilities }))

  // 2a. HTTPS, unauthenticated.
  orca.panels.handle('probe.https', async () => {
    try {
      const r = await fetch('https://api.github.com/repos/gusainhimanshu/tandem', { headers: { 'user-agent': 'tandem-spike' } })
      const j = (await r.json()) as { full_name?: string; default_branch?: string }
      return { status: r.status, full_name: j.full_name, default_branch: j.default_branch, rateRemaining: r.headers.get('x-ratelimit-remaining') }
    } catch (e) {
      return { error: String(e) }
    }
  })

  // 2b. gh / glab.
  orca.panels.handle('probe.cli', async () => ({
    ghVersion: await run('gh', ['--version']),
    ghAuth: await run('gh', ['auth', 'status']),
    ghUser: await run('gh', ['api', 'user', '--jq', '.login']),
    glab: await run('glab', ['--version'])
  }))

  // 2c. Workspace files and git. Path comes from workspace.list (host API), not a guess.
  orca.panels.handle('probe.git', async (input) => {
    const ctx = await orca.host.call('workspace.readContext')
    const list = await orca.host.call('workspace.list')
    const wanted = (input as { path?: string } | undefined)?.path
    const ws = list.workspaces.find((w) => (wanted ? w.path === wanted : w.id === ctx?.workspaceId)) ?? list.workspaces[0]
    if (!ws) return { error: 'no workspace' }
    const { readdir } = await import('node:fs/promises')
    return {
      focused: ctx,
      workspace: { id: ws.id, path: ws.path, branch: ws.branch, hostId: ws.hostId },
      files: (await readdir(ws.path)).slice(0, 20),
      gitLog: await run('git', ['log', '--oneline', '-3'], ws.path),
      gitRemote: await run('git', ['remote', '-v'], ws.path)
    }
  })

  // 3. Secrets: dummy value only.
  orca.panels.handle('probe.secrets', async () => {
    const protection = await orca.host.call('secrets.protection')
    await orca.secrets.set('spike-dummy', 'not-a-real-token-123')
    const readBack = await orca.secrets.get('spike-dummy')
    await orca.secrets.delete('spike-dummy')
    const afterDelete = await orca.secrets.get('spike-dummy')
    return { protection, readBack, afterDelete }
  })

  // 6. Running AI.
  orca.panels.handle('probe.agents', async () => ({
    agents: await orca.host.call('agents.list').catch((e: Error) => String(e)),
    settings: await orca.settings.get()
  }))
  orca.panels.handle('probe.launch', async (input) => {
    const { workspaceId, agent, prompt } = input as { workspaceId: string; agent: string; prompt: string }
    const { terminalId } = await orca.host.call('agent.launch', { workspaceId, agent, prompt })
    return { terminalId }
  })
  orca.panels.handle('probe.read', async (input) => orca.host.call('terminal.read', { terminalId: (input as { terminalId: string }).terminalId, maxLines: 60 }))
  // 3 (review): where can a review file live? Writes the sample diff to `path`, then editor.open.
  orca.panels.handle('probe.open', async (input) => {
    const { workspaceId, path, abs } = input as { workspaceId: string; path: string; abs: string }
    const fs = await import('node:fs/promises')
    const { dirname } = await import('node:path')
    await fs.mkdir(dirname(abs), { recursive: true })
    await fs.writeFile(abs, '@@ -1 +1 @@\n-old\n+new\n')
    try {
      return { path, result: await orca.host.call('editor.open', { workspaceId, path }) }
    } catch (e) {
      return { path, error: (e as { code?: string }).code, message: (e as Error).message }
    }
  })
  orca.panels.handle('probe.close', async (input) => orca.host.call('terminal.close', { terminalId: (input as { terminalId: string }).terminalId }))

  orca.panels.handle('probe.log', async () => ({ log: await orca.storage.get('log'), ticks: await orca.storage.get('ticks') }))
}
