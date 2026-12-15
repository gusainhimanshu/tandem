// Task 10: automatic review triggers (docs/architecture.md, "Triggers"): a push, a finished agent, and an hourly check.
// Each ends in the one request() of src/core/review.ts. guard.autoAllowed() decides whether any may start: while it says
// 'none', nothing here starts a run and only the button does.
import { createPulls, gitlabHosts } from '../handlers/pulls.ts'
import { reviewsOf } from '../handlers/review.ts'
import { endpointOff } from '../handlers/tools.ts'
import type { HostAdapter } from '../hosts/adapter.ts'
import { authFor } from '../hosts/auth.ts'
import { HostError } from '../hosts/transport.ts'
import type { Deps, StatusEvent, ToolEvent } from './deps.ts'
import * as guard from './guard.ts'
import type { Repo } from './model.ts'
import { repoFromRemote } from './repos.ts'
import { runKey, type Reviews } from './review.ts'

export const HOUR_MS = 60 * 60_000
export const WAKE_MS = 5 * 60_000
export const FIRST_MS = 10_000 // after a start: the agent endpoint is up by then, and a review needs it
export const MAX_PER_CHECK = 3
const HOURLY_KEY = 'hourly'

async function lastCheck(deps: Pick<Deps, 'storage'>): Promise<number> {
  const at = ((await deps.storage.get(HOURLY_KEY)) as { lastAt?: unknown } | null)?.lastAt
  return typeof at === 'number' ? at : 0
}

// For the panel.
export const nextCheckAt = async (deps: Pick<Deps, 'now' | 'storage'>): Promise<number> => Math.max(deps.now(), (await lastCheck(deps)) + HOUR_MS)

// A push, or a new pull request, in a shell command. Only ever text to match on: nothing is run from it. It may match too
// much (`git stash push`), which costs one lookup: what decides is the commit on origin, not the command.
// The gap after `git` is bounded, so a huge command cannot hold the worker.
const PUSH = /\bgit\b[^\n;&|]{0,300}?[ \t]push\b|\bgh\s{1,9}pr\s{1,9}create\b|\bglab\s{1,9}mr\s{1,9}create\b/

export function isPush(event: ToolEvent): boolean {
  const input = event.input
  // Claude Code and Codex both report a shell call as { command } (docs/platform.md).
  const command = input && typeof input === 'object' && !Array.isArray(input) ? input.command : undefined
  return typeof command === 'string' && PUSH.test(command)
}

const reason = (error: unknown) => (error instanceof HostError ? error.message : 'error')

type Options = { autoAllowed?: typeof guard.autoAllowed; ready?: () => boolean }

export function createTriggers(deps: Deps, adapterFor: (repo: Repo) => Promise<HostAdapter>, reviews: Pick<Reviews, 'request'>, options: Options = {}) {
  const allowed = options.autoAllowed ?? guard.autoAllowed
  const ready = options.ready ?? (() => guard.loaded() && endpointOff() === null)
  const pulls = createPulls(deps, adapterFor)
  // The pushed head of each workspace for which a pull request was last found. In memory: after a restart it is looked up
  // once more, and the ledger stops a second run.
  const found = new Map<string, string>()

  // Why nothing automatic may start, or null.
  async function off(): Promise<string | null> {
    if ((await deps.settings.get('autoReview')) === false) return '"Review automatically" is off in settings'
    return allowed() === 'none' ? 'automatic reviews are off in this version' : null
  }

  // The pull request of the workspace's branch whose head is the commit on origin. git's own record of the last push is
  // read, so a commit that was not pushed, or a push that failed, finds nothing new.
  // shortcut: the branch must have its own name on origin, and git must track it there; read the upstream if others are seen.
  async function lookup(workspaceId: string | null, pushed: boolean): Promise<void> {
    if (workspaceId === null || (await off()) !== null) return
    // Orca's hooks name a workspace <repository id>::<path>, not by the id workspace.list gives.
    const ws = (await deps.workspaces()).find((w) => (w.hostId === null || w.hostId === 'local') && (w.id === workspaceId || workspaceId.endsWith(`::${w.path}`)))
    if (!ws) return
    const git = async (args: string[]) => {
      const out = await deps.run('git', args, { cwd: ws.path, timeoutMs: 10_000 })
      return out.code === 0 ? out.stdout.trim() : ''
    }
    const branch = await git(['symbolic-ref', '--quiet', '--short', 'HEAD'])
    const headSha = branch && (await git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`]))
    if (!headSha || (!pushed && found.get(ws.id) === headSha)) return
    const repo = repoFromRemote(await git(['remote', 'get-url', 'origin']), await gitlabHosts(deps))
    if (!repo) return
    const adapter = await adapterFor(repo)
    const ref = await adapter.pullRequestForBranch(repo, branch, headSha)
    // Another head is what the branch lookup's fallback gives: never reviewed on its own. A later `done` looks again.
    if (!ref || (await adapter.pullRequest(ref)).head.sha !== headSha) return
    found.set(ws.id, headSha)
    await reviews.request(ref, { by: 'push', headSha })
  }
  const note = (workspaceId: string | null, pushed: boolean) => void lookup(workspaceId, pushed).catch((error) => deps.log(`automatic review not started: ${reason(error)}`))

  // Says it in the status bar, since the setting is on by default and nothing would show that it does nothing yet.
  // A warning, because a neutral part's text is never shown (src/worker.ts).
  // shortcut: read at each wake, so a changed setting shows within 5 minutes; Deps has no settings event.
  async function showStatus(): Promise<void> {
    const on = (await deps.settings.get('autoReview')) !== false
    await deps.setStatus(
      on && allowed() === 'none'
        ? { part: 'triggers', text: 'Tandem: automatic reviews off', tone: 'warning', tooltip: 'Automatic reviews are off in this version, also with "Review automatically" on. Start one with Run AI review. Turn the setting off to hide this.' }
        : { part: 'triggers', tone: 'neutral' }
    )
  }

  // Starts at most MAX_PER_CHECK runs. A pull request whose head was reviewed, or that may not be reviewed on its own, does
  // not use one up, so the rest get their turn at the next check.
  async function startWaiting(): Promise<string> {
    const since = deps.now()
    const { refs, failed } = await pulls.awaiting()
    let started = 0
    for (const ref of refs) {
      if (started === MAX_PER_CHECK) break
      try {
        const { state } = await reviews.request(ref, { by: 'hourly' })
        // A launch that failed counts too, or one that always fails would be tried for every pull request there is.
        const at = ((await deps.storage.get(runKey(ref))) as { startedAt?: number } | null)?.startedAt ?? 0
        if (state === 'queued' || (state !== 'done' && at >= since)) started++
      } catch (error) {
        deps.log(`hourly check: ${ref.host}/${ref.path}#${ref.number} not started: ${reason(error)}`)
        if (error instanceof HostError && error.retryAfter !== undefined) break // the host asks to wait
      }
    }
    return `${refs.length} waiting${failed ? ' (a host did not answer)' : ''}, ${started} started`
  }

  return {
    push: (event: ToolEvent): void => {
      if (isPush(event)) note(event.workspaceId, true)
    },
    done: (event: StatusEvent): void => {
      if (event.state === 'done') note(event.workspaceId, false)
    },

    // Every WAKE_MS: the hourly check, when the last one is an hour old (or lies in the future: the clock was set back).
    async wake(): Promise<void> {
      await showStatus().catch((error) => deps.log(`status bar: ${String(error)}`))
      const age = deps.now() - (await lastCheck(deps))
      if (age >= 0 && age < HOUR_MS) return
      const why = await off()
      if (why === null && !ready()) return // the guard or the agent endpoint is not up: the next wake tries again
      await deps.storage.set(HOURLY_KEY, { lastAt: deps.now() })
      deps.log(`hourly check: ${why === null ? await startWaiting() : `started nothing: ${why}`}`)
      deps.post('prs.changed', null) // the panel reads the waiting list again
    }
  }
}

export type Triggers = ReturnType<typeof createTriggers>
const byDeps = new WeakMap<Deps, Triggers>()

// Called once by src/worker.ts: starts the hourly check's timer.
export function start(deps: Deps, triggers?: Triggers): void {
  const adapterFor = (repo: Repo) => authFor(deps).adapter(repo)
  triggers ??= createTriggers(deps, adapterFor, reviewsOf(deps, adapterFor))
  byDeps.set(deps, triggers)
  const wake = () => void triggers!.wake().catch((error) => deps.log(`hourly check failed: ${reason(error)}`))
  setTimeout(wake, FIRST_MS).unref()
  setInterval(wake, WAKE_MS).unref()
}

// agent.tool.after, step 2. Notes the event and returns: the rest happens after.
export const notePush = (event: ToolEvent, deps: Deps): void => byDeps.get(deps)?.push(event)

// agent.status.changed, step 2.
export const noteDone = (event: StatusEvent, deps: Deps): void => byDeps.get(deps)?.done(event)
