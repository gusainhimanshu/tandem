// Task 9: the review-terminal guard (docs/architecture.md, "A review agent is boxed in"). A review agent
// reads text written by strangers with nobody watching, so it is held, not asked: here by the deny in
// agent.tool.before and by launch flags, and once more inside each Tandem tool (src/handlers/tools.ts).
import { lstat, mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir, userInfo } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { HostError } from '../hosts/transport.ts'
import type { Deny, Deps, Json, LaunchEvent, ToolEvent } from './deps.ts'
import { HOST } from '../mcp/http.ts'
import { denyCall } from '../mcp/server.ts'
import { TOOL_NAMES } from '../mcp/tools.ts'
import type { Private } from './private.ts'

// The four tools a review needs, by exact full name, as Orca's hook reports them.
export const REVIEW_TOOLS: readonly string[] = ['get_pull_request', 'get_diff', 'get_context', 'submit_review'].map((t) => `mcp__tandem__tandem_${t}`)

// A terminal Tandem launched for a review, for as long as that terminal exists. `pr` is the run's ledger key.
export type ReviewTerminal = { pr: string; runId: string; workspaceId: string }
export const TERMINALS_KEY = 'reviewTerminals'
export const LIST_MAX = 50 // terminal.list answers at most this many, so a full answer may leave some out

let terminals = new Map<string, ReviewTerminal>()
let running = new Set<string>() // run ids whose agent may still call the four tools
let ready = false
let onLoaded: (() => void) | undefined
type Pending = ReviewTerminal & { agent: string; path: string; seen: Set<string>; flagged: Set<string | undefined> }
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
    list.set(id, { pr: t.pr, runId: t.runId, workspaceId: typeof t.workspaceId === 'string' ? t.workspaceId : '' })
    const run = await deps.storage.get(t.pr)
    if (isRecord(run) && run.state === 'running' && run.runId === t.runId && run.result === undefined) active.add(t.runId)
  }
  terminals = list
  running = active
  pending = []
  ready = true
  void sweep()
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
// and only if the script got there. Beside that folder: the script, the prompt, the MCP config, and who.json, what
// Claude Code says about its sign-in, asked by the script and never by the agent.
// The terminal opens in a checkout that may hold a stranger's files, so nothing is looked up there: the shell is named by
// its full path, cmd is told not to search the current folder, and the script runs no program before it is in `empty`.
const WINDOWS = process.platform === 'win32'
const SCRIPT = WINDOWS ? 'start.cmd' : 'start.sh'
const SAYS = 'echo Tandem is reviewing a pull request here. There is nothing to answer.'
// Doubled, so that Git Bash reads one backslash; cmd and PowerShell take two as one.
const CMD = `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\cmd.exe`.replaceAll('\\', '\\\\')
const START = WINDOWS
  ? [
      '@echo off',
      'cd /d "%~dp0empty" || exit',
      '"%SystemRoot%\\System32\\chcp.com" 65001 >nul', // a program file that holds a path with an accent is UTF-8
      // PATH without the entries that are no full path; only built-in commands, and quotes around an entry go.
      'set "KEPT="',
      'set "ENTRIES=%PATH:"=%"',
      'for %%d in ("%ENTRIES:;=" "%") do call :keep "%%~d"',
      'set "PATH=%KEPT%"',
      SAYS,
      `for /f "delims==" %%v in ('set GIT_ 2^>nul') do set "%%v="`, // a GIT_DIR would hand the agent a repository
      'set CLAUDE_CODE_DISABLE_AUTO_MEMORY=1',
      'call "%TANDEM_CLAUDE%" auth status --json > "%~dp0who.json" || exit',
      `"%TANDEM_CLAUDE%" ${FLAGS} "--mcp-config=%~dp0mcp.json" < "%~dp0prompt.txt" & exit`, // on one line: the folder can be gone when the agent ends
      ':keep',
      'set "ENTRY=%~1"',
      'if not defined ENTRY exit /b',
      'if "%ENTRY:~1,2%"==":\\" set "KEPT=%KEPT%%ENTRY%;"',
      'if "%ENTRY:~1,2%"==":/" set "KEPT=%KEPT%%ENTRY%;"',
      'if "%ENTRY:~0,2%"=="\\\\" set "KEPT=%KEPT%%ENTRY%;"',
      'exit /b',
      ''
    ].join('\r\n')
  : [
      'dir=${0%/*}',
      // PATH without the entries that are no full path, by built-in commands only.
      'kept=; IFS=:; set -f; for d in $PATH; do case $d in /*) kept=$kept${kept:+:}$d;; esac; done; set +f; unset IFS',
      'PATH=${kept:-/usr/bin:/bin}',
      'cd "$dir/empty" || exit 1',
      SAYS,
      `unset $(env | sed -n 's/^\\(GIT_[A-Za-z0-9_]*\\)=.*/\\1/p')`,
      'export CLAUDE_CODE_DISABLE_AUTO_MEMORY=1',
      '"$TANDEM_CLAUDE" auth status --json > "$dir/who.json" || exit 1',
      `exec "$TANDEM_CLAUDE" ${FLAGS} "--mcp-config=$dir/mcp.json" < "$dir/prompt.txt"`,
      ''
    ].join('\n')

// On Windows not the temporary folder: other accounts can be given rights there (Codex does it for its sandbox), and cmd
// reads a script again while it runs. The local app data folder is the person's, with SYSTEM and Administrators.
// Elsewhere the mode keeps everyone else out.
// All of them are in one folder that is Tandem's own, each with a file that says Tandem made it.
const parent = () => (WINDOWS ? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'tandem-reviews') : join(tmpdir(), `tandem-reviews-${userInfo().uid}`))
const MADE = 'made-by-tandem'
const folderOf = (runId: string) => join(parent(), runId)

// The parent: a real folder of this user's alone. Elsewhere than on Windows its place is shared, and someone else can be first.
async function ownParent(): Promise<void> {
  await mkdir(parent(), { mode: 0o700 }).catch((error) => {
    if (error?.code !== 'EEXIST') throw error
  })
  const s = await lstat(parent())
  if (!s.isDirectory() || (!WINDOWS && (s.uid !== userInfo().uid || (s.mode & 0o077) !== 0))) throw new HostError(`the folder Tandem keeps for reviews (${basename(parent())}, with the temporary files) is not yours alone. Remove it and try again`)
}

async function makeFolder(runId: string, prompt: string): Promise<void> {
  const folder = folderOf(runId)
  await ownParent()
  await mkdir(folder, { mode: 0o700 }) // fails if it is there: a run's id is new
  await writeFile(join(folder, MADE), '')
  await mkdir(join(folder, 'empty'))
  if (await inRepository(await realpath(join(folder, 'empty'))))
    throw new HostError('the folder Tandem makes for the review agent is inside a git repository, so the agent would be told about that repository. Look for a .git in your home folder or above the folder for temporary files')
  await writeFile(join(folder, 'prompt.txt'), prompt)
  await writeFile(join(folder, 'mcp.json'), JSON.stringify({ mcpServers: { tandem: { type: 'http', url: `http://${HOST}/mcp` } } }))
  await writeFile(join(folder, SCRIPT), START)
}

// Looks itself instead of asking git, whose refusal or timeout is no answer. A folder that cannot be looked into throws.
async function inRepository(folder: string): Promise<boolean> {
  const has = (name: string) => lstat(join(folder, name)).then(() => true, (error) => {
    if (error?.code === 'ENOENT') return false
    throw new HostError('Tandem could not tell whether the folder it makes for the review agent is inside a git repository')
  })
  if ((await has('.git')) || ((await has('HEAD')) && (await has('objects')))) return true // the second: a bare repository
  return dirname(folder) === folder ? false : inRepository(dirname(folder))
}

// Who is signed in goes first. The mark goes last: while a program still holds `empty`, the folder stays recognisable.
// Only a real folder with Tandem's own mark in it is removed, at the end of a run as in the sweep.
async function remove(folder: string, maxRetries = 0): Promise<void> {
  const [it, mark] = await Promise.all([lstat(folder).catch(() => null), lstat(join(folder, MADE)).catch(() => null)])
  if (!it?.isDirectory() || !mark?.isFile()) return
  await rm(join(folder, 'who.json'), { force: true })
  await rm(join(folder, 'empty'), { recursive: true, force: true, maxRetries, retryDelay: 1000 })
  await rm(folder, { recursive: true, force: true })
}

// Folders of runs that ended while nobody could remove them: only in Tandem's own folder, and only with its mark. An hour:
// no run lasts that long, another Orca's included.
async function sweep(): Promise<void> {
  if (!(await ownParent().then(() => true, () => false))) return
  for (const name of await readdir(parent()).catch(() => [])) {
    const mark = await lstat(join(parent(), name, MADE)).catch(() => null)
    const folder = await lstat(join(parent(), name)).catch(() => null)
    if (folder?.isDirectory() && mark?.isFile() && Date.now() - mark.mtimeMs > 60 * 60_000) await remove(join(parent(), name)).catch(() => {})
  }
}

// What must not be in a review (private.ts). Throws when Claude Code's own answer about its sign-in is not there.
export async function privateOf(runId: string): Promise<Private> {
  const who = JSON.parse(await readFile(join(folderOf(runId), 'who.json'), 'utf8')) as { loggedIn?: unknown; email?: unknown }
  if (who.loggedIn !== true) throw new Error('not signed in')
  return { ...(typeof who.email === 'string' ? { email: who.email } : {}), user: userInfo().username, paths: [['the path of the folder Tandem made for the review', folderOf(runId)], ['the path of your folder for temporary files', tmpdir()], ['the path of your home folder', homedir()]] }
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
  const script = join(folderOf(p.runId), SCRIPT)
  return WINDOWS
    ? { ...event, command: `${CMD} /d /c %TANDEM_REVIEW%`, env: { ...event.env, TANDEM_REVIEW: `"${script}"`, TANDEM_CLAUDE: program, NoDefaultCurrentDirectoryInExePath: '1', MSYS_NO_PATHCONV: '1' } } // the last: Git Bash would turn /d and /c into paths
    : { ...event, command: '/bin/sh "$TANDEM_REVIEW"', env: { ...event.env, TANDEM_REVIEW: script, TANDEM_CLAUDE: program } }
}

// Launches a review agent: makes its folder, notes the pending launch, calls agent.launch, and registers the terminal in memory
// before the storage write, so a hook that arrives in between is already guarded. `flagged` false means the
// agent started without its limits.
export async function launch(deps: Deps, run: ReviewTerminal & { agent: string; path: string }, prompt: string): Promise<{ terminalId: string; flagged: boolean }> {
  const { agent, path: _, ...terminal } = run
  await makeFolder(run.runId, prompt)
  const p: Pending = { ...run, seen: new Set(), flagged: new Set() }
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

// The run is over: every later call from its terminal is denied, and its folder goes. Windows keeps a folder while a
// program runs in it, so that is tried for about a minute; what is left then goes at the next start (sweep).
export function end(runId: string): void {
  running.delete(runId)
  void remove(folderOf(runId), 10).catch(() => {})
}

export const terminalOf = (terminalId: string | undefined): ReviewTerminal | undefined => (terminalId === undefined ? undefined : terminals.get(terminalId))
export const isRunning = (runId: string): boolean => running.has(runId)

const save = (deps: Deps) => deps.storage.set(TERMINALS_KEY, Object.fromEntries(terminals) as Json)

// Forgets terminals Orca confirms are closed, and only those: its answer for their workspace holds other terminals, is
// not a full page, and does not hold them. A failed or an empty listing proves nothing, so the terminal stays guarded.
// Orca's list of workspaces says only whom to ask: a workspace that a whole, non-empty list does not have is not asked
// about (Orca logs an error for each such ask), and its terminals stay guarded. A missing workspace forgets nothing.
// shortcut: those terminals are kept for good, one small stored record and one read at load each; keep only their ids if a store ever nears a thousand.
export async function prune(deps: Deps): Promise<void> {
  let changed = false
  const ids = await (deps.workspaceIds?.() ?? Promise.resolve(null)).catch(() => null)
  const listed = (workspaceId: string) => ids === null || ids.length === 0 || ids.includes(workspaceId)
  for (const workspaceId of new Set([...terminals.values()].map((t) => t.workspaceId))) {
    if (workspaceId === '' || !listed(workspaceId)) continue // '': an old or damaged entry names no workspace, so no listing can speak for it
    const open = await deps.terminals(workspaceId).catch(() => [])
    if (open.length === 0 || open.length >= LIST_MAX) continue
    for (const [id, t] of terminals) {
      if (t.workspaceId !== workspaceId || running.has(t.runId) || open.some((o) => o.id === id)) continue
      terminals.delete(id)
      changed = true
    }
  }
  if (changed) await save(deps)
}
