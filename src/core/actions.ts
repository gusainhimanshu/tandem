// Tasks 3, 7: the one set of actions (comment, approve, requestChanges); the only caller of HostAdapter.approve.
// Screens call them as a person, agent tools as an agent; who is acting is decided by the caller's door.
import type { HostAdapter } from '../hosts/adapter.ts'
import { HostError } from '../hosts/transport.ts'
import { parsePatch } from './diff.ts'
import { agentBody, personBody, readMarker, type AgentText } from './marker.ts'
import type { Actor, Anchor, Comment, PullRequestRef, Repo } from './model.ts'

const MAX_BODY = 65_536 // GitHub's limit, on the body as sent (UTF-16 units, never fewer than GitHub's characters)

export const refused = (why: string) => new HostError(`refused: ${why}`)

export function createActions(adapterFor: (repo: Repo) => Promise<HostAdapter>) {
  return {
    // A line comment (anchor) or a comment on the whole pull request (null). The anchor sent is built
    // here from the diff at the head the caller read, never taken as given. A person's body is the text
    // they typed; an agent's is plain text with code in its own fields, never Markdown (marker.ts).
    async comment(actor: Actor, ref: PullRequestRef, anchor: Anchor | null, body: string | AgentText): Promise<Comment> {
      if (anchor !== null && !shapeOk(anchor)) throw refused('not a line anchor')
      if (actor.kind === 'person' && (typeof body !== 'string' || body.trim() === '')) throw refused('a comment needs text')
      if (actor.kind === 'agent' && anchor === null && (body as AgentText)?.suggestion !== undefined) throw refused('a suggestion needs a line to replace')
      // Measured on what is sent: making text safe makes it longer, and nothing is ever cut.
      const typed = typeof body === 'string' ? body.length : Object.values(body ?? {}).join('').length
      const text = typed > MAX_BODY ? null : actor.kind === 'agent' ? made(() => agentBody(body as AgentText, actor.name)) : personBody(body as string)
      const length = text?.length ?? typed
      if (text === null || length > MAX_BODY) throw refused(`the comment is too long to post: ${length} characters once made safe, and GitHub takes 65,536`)
      const adapter = await adapterFor(ref)
      const sent = anchor === null ? null : await onDiff(adapter, ref, anchor)
      const comment = await adapter.comment(ref, sent, text)
      const { agent } = readMarker(comment.body)
      return agent ? { ...comment, agent } : comment
    }
  }
}

export type Actions = ReturnType<typeof createActions>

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
  const { files } = await adapter.files(ref)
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
