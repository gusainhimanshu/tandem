// What pure modules (src/core, src/hosts, src/mcp) get instead of Orca. src/worker.ts fills one
// Deps from the real `orca` object; tests fill it with fakes. Pure modules never import 'orca'.

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

export type RunResult = { code: number | string | null; stdout: string; stderr: string } // code 0 = ok; 'ENOENT' = no such program
// Started with execFile, never through a shell; `input` goes to stdin.
// withoutEnv: variables of the worker's environment the program must not get (names compared without case, as Windows does).
export type Run = (cmd: string, args: string[], options?: { cwd?: string; input?: string; timeoutMs?: number; withoutEnv?: string[] }) => Promise<RunResult>

export type Workspace = { id: string; kind: 'worktree' | 'folder'; path: string; branch: string | null; hostId: string | null; projectId?: string | null }

export type Deps = {
  now(): number
  log(message: string): void
  storage: {
    get(key: string): Promise<Json | null>
    set(key: string, value: Json): Promise<void>
    delete(key: string): Promise<void>
    keys(): Promise<string[]>
  }
  secrets: {
    get(key: string): Promise<string | null>
    set(key: string, value: string): Promise<void>
    delete(key: string): Promise<void>
    protection(): Promise<'os-keyring' | 'unavailable'>
  }
  settings: { get(key: string): Promise<Json | undefined> }
  run: Run
  fetch: typeof fetch
  workspaces(): Promise<Workspace[]>
  // Every workspace id Orca has, or null when its answer was cut short: only a whole list says which workspaces to ask about.
  workspaceIds?(): Promise<string[] | null>
  // The ids of this computer's projects that are hidden in Orca's sidebar, or null when Orca did not say for all of them.
  // Absent: a fake with nothing hidden.
  hiddenProjects?(): Promise<string[] | null>
  terminals(workspaceId: string): Promise<{ id: string; title?: string }[]>
  launchAgent(params: { workspaceId: string; agent: string; prompt?: string }): Promise<{ terminalId: string }>
  openEditor(params: { workspaceId: string; path: string }): Promise<void>
  // One status bar item for every part: the most severe part's status shows (src/worker.ts).
  setStatus(params: { part: 'guard' | 'tools'; text?: string; tone?: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'; tooltip?: string }): Promise<void>
  post(event: string, payload: Json): void // to every open panel and tab
}

// Hook and event payloads, as Orca sends them (orca/host PluginHooks and PluginEvents).
export type ToolEvent = {
  agent: string
  workspaceId: string | null
  terminalId?: string
  tool: string
  input: Json
  callId?: string
  output?: Json // agent.tool.after only
}
export type LaunchEvent = {
  agent: string
  workspaceId: string | null
  workspaceKind: 'worktree' | 'folder' | null
  terminalId?: string
  command: string
  env: Record<string, string>
}
export type StatusEvent = {
  workspaceId: string | null
  paneKey: string
  terminalId?: string
  state: 'working' | 'blocked' | 'waiting' | 'done'
  receivedAt: number
}
export type Deny = { deny: string }
