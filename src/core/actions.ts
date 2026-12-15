// Tasks 3, 7: the one set of actions (comment, approve, requestChanges); the only caller of HostAdapter.approve.
// Screens call them as a person, agent tools as an agent; who is acting is decided by the caller's door.
import type { HostAdapter } from '../hosts/adapter.ts'
import { HostError } from '../hosts/transport.ts'
import { parsePatch } from './diff.ts'
import { agentBody, personBody, readMarker, type AgentText } from './marker.ts'
import type { Actor, Anchor, ChangedFile, Comment, PullRequest, PullRequestRef, Repo } from './model.ts'
import type { Deps } from './deps.ts'
import { repoKey, takeAgentPermission } from './policy.ts'

export const MAX_BODY = 65_536 // GitHub's limit, on the body as sent (UTF-16 units, never fewer than GitHub's characters)

export const refused = (why: string) => new HostError(`refused: ${why}`)

// Verdicts run one at a time per pull request, across every caller: two approvals cannot share an allowance.
const queue = new Map<string, Promise<unknown>>()
function oneAtATime<T>(ref: PullRequestRef, work: () => Promise<T>): Promise<T> {
  const key = `${repoKey(ref)}#${ref.number}`
  const run = (queue.get(key) ?? Promise.resolve()).catch(() => {}).then(work)
  queue.set(key, run)
  run.finally(() => queue.get(key) === run && queue.delete(key)).catch(() => {})
  return run
}

// The head the caller decided on, checked against the head just read from the host, whatever a screen showed.
async function atHead(adapter: HostAdapter, ref: PullRequestRef, expectedHead: string) {
  if (typeof expectedHead !== 'string' || expectedHead === '') throw refused('a verdict names the head it was decided on')
  const pr = await adapter.pullRequest(ref)
  if (pr.head.sha !== expectedHead) throw refused('the pull request changed since it was read. Read it again.')
  return pr
}

// `deps` (storage and clock) is needed only for an agent's approval: without it, every agent approval is refused.
export function createActions(adapterFor: (repo: Repo) => Promise<HostAdapter>, deps?: Pick<Deps, 'now' | 'storage'>) {
  return {
    // The only caller of HostAdapter.approve. A person may add a typed body; an agent's note names the
    // agent, the head and why it may approve.
    approve(actor: Actor, ref: PullRequestRef, expectedHead: string, body?: string): Promise<void> {
      return oneAtATime(ref, async () => {
        const adapter = await adapterFor(ref)
        const pr = await atHead(adapter, ref, expectedHead)
        let note = actor.kind === 'person' && body?.trim() ? textOf(actor, body) : undefined
        if (actor.kind === 'agent') {
          const why = deps ? await takeAgentPermission(deps, { ref, pr }) : null
          if (!why) throw refused('Only people approve here. Ask the user to allow it in Tandem.')
          note = textOf(actor, { text: `Approved at ${expectedHead}: ${why}.` })
        }
        await adapter.approve(ref, expectedHead, note)
      })
    },

    requestChanges(actor: Actor, ref: PullRequestRef, expectedHead: string, body: string | AgentText): Promise<void> {
      return oneAtATime(ref, async () => {
        if (actor.kind === 'person' && (typeof body !== 'string' || body.trim() === '')) throw refused('asking for changes needs text')
        const text = textOf(actor, body)
        const adapter = await adapterFor(ref)
        await atHead(adapter, ref, expectedHead)
        await adapter.requestChanges(ref, expectedHead, text)
      })
    },

    // A line comment (anchor) or a comment on the whole pull request (null). The anchor sent is built
    // here from the diff at the head the caller read, never taken as given. A person's body is the text
    // they typed; an agent's is plain text with code in its own fields, never Markdown (marker.ts).
    async comment(actor: Actor, ref: PullRequestRef, anchor: Anchor | null, body: string | AgentText): Promise<Comment> {
      if (anchor !== null && !shapeOk(anchor)) throw refused('not a line anchor')
      if (actor.kind === 'person' && (typeof body !== 'string' || body.trim() === '')) throw refused('a comment needs text')
      if (actor.kind === 'agent' && anchor === null && (body as AgentText)?.suggestion !== undefined) throw refused('a suggestion needs a line to replace')
      const text = textOf(actor, body)
      const adapter = await adapterFor(ref)
      const sent = anchor === null ? null : await onDiff(adapter, ref, anchor)
      const comment = await adapter.comment(ref, sent, text)
      const { agent } = readMarker(comment.body)
      return agent ? { ...comment, agent } : comment
    }
  }
}

export type Actions = ReturnType<typeof createActions>

// A person's typed body, or an agent's plain text made safe (marker.ts). Measured on what is sent: making
// text safe makes it longer, and nothing is ever cut.
export function textOf(actor: Actor, body: string | AgentText): string {
  const typed = typeof body === 'string' ? body.length : Object.values(body ?? {}).join('').length
  const text = typed > MAX_BODY ? null : actor.kind === 'agent' ? made(() => agentBody(body as AgentText, actor.name)) : personBody(body as string)
  const length = text?.length ?? typed
  if (text === null || length > MAX_BODY) throw refused(`the text is too long to post: ${length} characters once made safe, and GitHub takes 65,536`)
  return text
}

// marker.ts refuses with a plain Error; a refusal's reason must reach the caller, as a HostError's does.
function made(build: () => string): string {
  try {
    return build()
  } catch (error) {
    throw new HostError((error as Error).message)
  }
}

const line = (n: unknown) => n === undefined || (Number.isSafeInteger(n) && (n as number) > 0)

function shapeOk(a: Anchor): boolean {
  return (
    typeof a === 'object' && a !== null && typeof a.path === 'string' && a.path !== '' && (a.side === 'new' || a.side === 'old') &&
    line(a.newLine) && line(a.oldLine) && typeof a.headSha === 'string'
  )
}

// The anchor's line must be a row of the diff at the head the caller read.
async function onDiff(adapter: HostAdapter, ref: PullRequestRef, anchor: Anchor): Promise<Anchor> {
  const pr = await adapter.pullRequest(ref)
  if (pr.head.sha !== anchor.headSha) throw refused('the pull request changed since it was read. Read it again.')
  return anchorOn(pr, (await adapter.files(ref)).files, anchor)
}

// The anchor for a line of the diff, built from the diff itself, or a refusal.
export function anchorOn(pr: PullRequest, files: ChangedFile[], anchor: Pick<Anchor, 'path' | 'side' | 'newLine' | 'oldLine'>): Anchor {
  const file = files.find((f) => f.path === anchor.path)
  const want = anchor.side === 'new' ? anchor.newLine : anchor.oldLine
  const row = file && want !== undefined
    ? parsePatch(file).rows.find((r) => (anchor.side === 'new' ? r.kind !== '-' && r.newLine === want : r.kind !== '+' && r.oldLine === want))
    : undefined
  if (!file || !row) throw refused('that line is not on a line of the diff')
  const built: Anchor = { path: file.path, side: anchor.side, headSha: pr.head.sha, baseSha: pr.base.sha }
  if (file.oldPath) built.oldPath = file.oldPath
  if (row.oldLine !== undefined) built.oldLine = row.oldLine
  if (row.newLine !== undefined) built.newLine = row.newLine
  if (pr.startSha) built.startSha = pr.startSha
  return built
}
