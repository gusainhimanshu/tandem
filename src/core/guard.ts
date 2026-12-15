// Task 9: the review-terminal guard (docs/architecture.md, "A review agent is boxed in"). A review agent
// reads text written by strangers with nobody watching, so it is held, not asked: here by the deny in
// agent.tool.before and by launch flags, and once more inside each Tandem tool (src/handlers/tools.ts).
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Deny, Deps, Json, LaunchEvent, StatusEvent, ToolEvent } from './deps.ts'
import { HOST } from '../mcp/http.ts'
import { denyCall } from '../mcp/server.ts'
import { TOOL_NAMES } from '../mcp/tools.ts'

// The four tools a review needs, by exact full name, as Orca's hook reports them.
export const REVIEW_TOOLS: readonly string[] = ['get_pull_request', 'get_diff', 'get_context', 'submit_review'].map((t) => `mcp__tandem__tandem_${t}`)

// A terminal Tandem launched for a review, for as long as that terminal exists. `pr` is the run's ledger key.
// `sessions` are all its agent ever had there (/clear starts another): resumed elsewhere, one can still hold the stranger's text.
export type ReviewTerminal = { pr: string; runId: string; workspaceId: string; sessions?: string[] }
export const TERMINALS_KEY = 'reviewTerminals'
export const LIST_MAX = 50 // terminal.list answers at most this many, so a full answer may leave some out

let terminals = new Map<string, ReviewTerminal>()
let running = new Set<string>() // run ids whose agent may still call the four tools
let ready = false
let onLoaded: (() => void) | undefined
type Pending = ReviewTerminal & { agent: string; path: string; folder: string; seen: Set<string>; flagged: Set<string | undefined> }
let pending: Pending[] = []

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

// Reads the stored review terminals. src/worker.ts awaits it before any hook is registered. A list that
// cannot be read throws: the hooks then run fail-safe and no review starts.
export async function load(deps: Deps): Promise<void> {
  ready = false
  const stored = (await deps.storage.get(TERMINALS_KEY)) ?? {}
  if (!isRecord(stored)) throw new Error('the stored review terminals cannot be read')
  const list = new Map<string, ReviewTerminal>()
  const active = new Set<string>()
  for (const [id, t] of Object.entries(stored)) {
    if (!isRecord(t) || typeof t.pr !== 'string' || typeof t.runId !== 'string') throw new Error('a stored review terminal cannot be read')
    list.set(id, { pr: t.pr, runId: t.runId, workspaceId: typeof t.workspaceId === 'string' ? t.workspaceId : '', ...(Array.isArray(t.sessions) ? { sessions: t.sessions.filter((s) => typeof s === 'string') } : {}) })
    const run = await deps.storage.get(t.pr)
    if (isRecord(run) && run.state === 'running' && run.runId === t.runId && run.result === undefined) active.add(t.runId)
  }
  terminals = list
  running = active
  pending = []
  ready = true
  onLoaded?.()
}
export const loaded = (): boolean => ready
// Runs `then` each time the list has been loaded, now if it is: src/worker.ts goes on without a load that takes over 2 s.
export function whenLoaded(then: () => void): void {
  onLoaded = then
  if (ready) then()
}

// Which automatic runs may start (task 10): 'all' only when both the hook deny and the refusing permission mode
// are proven live, 'no-forks' while they are not tried, 'none' if either failed. The button is not affected.
// The permission mode holds; the deny does not: Orca 1.4.309 answers Claude Code before it asks a plugin (docs/architecture.md,
// "Unproven facts"). Change this only with a live run in which a denied Bash call does not run.
export const autoAllowed = (): 'all' | 'no-forks' | 'none' => 'none'

// agent.tool.before, step 1. Synchronous: no awaited call before the answer. A deny stops the chain.
export function decide(event: ToolEvent, _deps: Deps): Deny | undefined {
  const t = event.terminalId === undefined ? undefined : terminals.get(event.terminalId)
  if (!t) return undefined
  const deny = !running.has(t.runId) ? 'This Tandem review has ended. Stop here: no tool runs in this terminal any more.'
    : !REVIEW_TOOLS.includes(event.tool) ? "A Tandem review uses Tandem's four review tools only. Finish with tandem_submit_review."
    : null
  if (deny === null) return undefined
  if (event.callId !== undefined && TOOL_NAMES.has(event.tool)) denyCall(event.callId, deny)
  return { deny }
}

// Claude Code's flags for a review. No value holds a space, comma or quote, so cmd and sh read them the same.
// -p: it runs once and exits, so no agent stays behind with a stranger's text, its session is not kept for anyone to
// resume, and it asks no trust question about the folder, which is Tandem's own and empty. --strict-mcp-config: only
// the one server in the file Tandem gives it. Built-in tools are
// both left out (--tools=) and refused by name, with Tandem's other tools: a deny rule beats the user's own allow rules.
const BUILT_IN = 'Agent Bash Edit Glob Grep KillShell Monitor NotebookEdit PowerShell Read Skill Task WebFetch WebSearch Write'.split(' ')
const FLAGS = [
  '-p',
  '--no-session-persistence',
  '--permission-mode dontAsk',
  '--setting-sources user',
  '--strict-mcp-config',
  '--no-chrome', // its browser tools are no MCP config's, and stay without this
  '--tools=',
  `--allowedTools ${REVIEW_TOOLS.join(' ')}`,
  `--disallowedTools ${[...BUILT_IN, ...[...TOOL_NAMES].filter((t) => !REVIEW_TOOLS.includes(t))].join(' ')}`
].join(' ')

// Claude Code puts its starting folder's path, git branch, changed file names and last commits into the agent's context,
// where a stranger's text could ask for them. So a review starts in an empty folder made for it, in no git repository,
// and only if the script got there. Beside that folder: the script, the prompt and the MCP config.
const WINDOWS = process.platform === 'win32'
const SCRIPT = WINDOWS ? 'start.cmd' : 'start.sh'
const SAYS = 'echo Tandem is reviewing a pull request here. There is nothing to answer.'
const START = WINDOWS
  ? ['@echo off', 'cd /d "%~dp0empty" || exit /b 1', SAYS, 'set CLAUDE_CODE_DISABLE_AUTO_MEMORY=1', `"%TANDEM_CLAUDE%" ${FLAGS} "--mcp-config=%~dp0mcp.json" < "%~dp0prompt.txt"`, ''].join('\r\n')
  : ['dir=$(dirname "$0")', 'cd "$dir/empty" || exit 1', SAYS, 'export CLAUDE_CODE_DISABLE_AUTO_MEMORY=1', `exec "$TANDEM_CLAUDE" ${FLAGS} "--mcp-config=$dir/mcp.json" < "$dir/prompt.txt"`, ''].join('\n')

let last: string | undefined // the folder of the run before this one, whose agent has exited
async function startFolder(deps: Deps, prompt: string): Promise<string> {
  if (last) await rm(last, { recursive: true, force: true }).catch(() => {})
  const folder = (last = await mkdtemp(join(tmpdir(), 'tandem-review-'))) // readable by this user only
  const empty = join(folder, 'empty')
  await mkdir(empty)
  // A repository around the temporary folder would be the agent's again.
  if ((await deps.run('git', ['rev-parse', '--git-dir'], { cwd: empty, timeoutMs: 10_000 })).code === 0) throw new Error('the temporary folder is inside a git repository')
  await writeFile(join(folder, 'prompt.txt'), prompt)
  await writeFile(join(folder, 'mcp.json'), JSON.stringify({ mcpServers: { tandem: { type: 'http', url: `http://${HOST}/mcp` } } }))
  await writeFile(join(folder, SCRIPT), START)
  return folder
}

// agent.launch.before: the changed launch for a pending review launch, else undefined (pass). Every argument
// the launch had is dropped (Orca's own default is --dangerously-skip-permissions): only the program is kept, and
// the script above starts it. The paths go through the environment, so the command reads the same in every shell.
// A command that is not plainly Claude Code cannot be held, so it is replaced by one that starts no agent; a launch that
// took no flags ends the run (src/core/review.ts).
export function launchFlags(event: LaunchEvent, _deps: Deps): LaunchEvent | undefined {
  // The hook names a workspace <repository id>::<path>, not by the id workspace.list gives (seen live, Orca 1.4.309).
  const p = pending.find((x) => x.agent === event.agent && (event.workspaceId === x.workspaceId || event.workspaceId?.endsWith(`::${x.path}`)))
  if (!p || event.workspaceKind === null) return undefined
  // Guarded from here on: the hook names the terminal before its agent runs.
  if (event.terminalId !== undefined) {
    p.seen.add(event.terminalId)
    terminals.set(event.terminalId, { pr: p.pr, runId: p.runId, workspaceId: p.workspaceId })
  }
  const m = /^(?:& )?(?:'([^']+)'|"([^"]+)"|([^\s'"]+))(?=\s|$)/.exec(event.command.trim())
  const program = m?.[1] ?? m?.[2] ?? m?.[3]?.replace(/^~(?=[\\/])/, homedir())
  if (!program || !/(?:^|[\\/])claude(?:\.exe|\.cmd)?$/i.test(program)) return { ...event, command: 'echo Tandem cannot hold this agent command to its limits so it did not start the review' }
  p.flagged.add(event.terminalId)
  const script = join(p.folder, SCRIPT)
  return WINDOWS
    ? { ...event, command: 'cmd.exe /d /c %TANDEM_REVIEW%', env: { ...event.env, TANDEM_REVIEW: `"${script}"`, TANDEM_CLAUDE: program, MSYS_NO_PATHCONV: '1' } } // the last: Git Bash would turn /d and /c into paths
    : { ...event, command: 'sh "$TANDEM_REVIEW"', env: { ...event.env, TANDEM_REVIEW: script, TANDEM_CLAUDE: program } }
}

// Launches a review agent: makes its folder, notes the pending launch, calls agent.launch, and registers the terminal in memory
// before the storage write, so a hook that arrives in between is already guarded. `flagged` false means the
// agent started without its limits.
export async function launch(deps: Deps, run: ReviewTerminal & { agent: string; path: string }, prompt: string): Promise<{ terminalId: string; flagged: boolean }> {
  const { agent, path: _, ...terminal } = run
  const p: Pending = { ...run, folder: await startFolder(deps, prompt), seen: new Set(), flagged: new Set() }
  pending.push(p)
  running.add(run.runId)
  try {
    const { terminalId } = await deps.launchAgent({ workspaceId: run.workspaceId, agent })
    // Another launch of this agent here in the same instant was taken for it: it is the person's, not a review.
    for (const id of p.seen) if (id !== terminalId) terminals.delete(id)
    terminals.set(terminalId, terminal)
    const flagged = p.flagged.has(terminalId) || p.flagged.has(undefined)
    if (!flagged) end(run.runId) // at once: without its limits it must learn nothing, not even which pull request
    return { terminalId, flagged }
  } finally {
    pending = pending.filter((x) => x !== p)
    await save(deps)
  }
}

// The run is over: every later call from its terminal is denied.
export const end = (runId: string): void => void running.delete(runId)

export const terminalOf = (terminalId: string | undefined): ReviewTerminal | undefined => (terminalId === undefined ? undefined : terminals.get(terminalId))
export const isRunning = (runId: string): boolean => running.has(runId)

// From agent.status.changed: learns a review terminal's sessions, and makes any other terminal that runs one of them
// (Orca restores and resumes sessions without the launch hook) a review terminal too.
export function noteSession(event: StatusEvent & { sessionId?: string }, deps: Deps): void {
  const { terminalId, sessionId } = event
  if (terminalId === undefined || sessionId === undefined) return
  const known = terminals.get(terminalId)
  const t = known ?? [...terminals.values()].find((x) => x.sessions?.includes(sessionId))
  if (!t || known?.sessions?.includes(sessionId)) return
  terminals.set(terminalId, { ...t, sessions: [...new Set([...(t.sessions ?? []), sessionId])] })
  save(deps).catch((error) => deps.log(`guard: the review terminals could not be stored: ${String(error)}`))
}

const save = (deps: Deps) => deps.storage.set(TERMINALS_KEY, Object.fromEntries(terminals) as Json)

// Forgets terminals Orca confirms are closed: its answer for their workspace holds other terminals, is not a full
// page, and does not hold them. A failed or an empty listing proves nothing, so the terminal stays guarded. One whose
// sessions are known is kept even then: a session can be resumed in another terminal (noteSession).
// shortcut: so the list grows by one small entry a review; give entries an age if it ever gets large.
export async function prune(deps: Deps): Promise<void> {
  let changed = false
  for (const workspaceId of new Set([...terminals.values()].map((t) => t.workspaceId))) {
    const open = await deps.terminals(workspaceId).catch(() => [])
    if (open.length === 0 || open.length >= LIST_MAX) continue
    for (const [id, t] of terminals) {
      if (t.workspaceId !== workspaceId || t.sessions !== undefined || running.has(t.runId) || open.some((o) => o.id === id)) continue
      terminals.delete(id)
      changed = true
    }
  }
  if (changed) await save(deps)
}
