// Task 5: the review tab, built to the Risk first look (docs/looks/README.md).
// Everything from the host (titles, bodies, logins, paths, diff lines) is untrusted text. It reaches the
// page only as text nodes or ordinary attributes through h() below: never parsed as HTML, never an href,
// never an event attribute (Threats, T8). Links open only https URLs on the pull request's own host.
import type { PluginRequestOutput } from 'orca'
import type { Anchor, Bullet, ChangedFile, Checks, Comment, Conflicts, HostKind, MergeOutcome, PullRequestRef, ReviewState, Summary, Thread } from '../src/core/model.ts'
import { summaryProblem, TOPIC_MAX } from '../src/core/summary.ts'

type PrAnswer = PluginRequestOutput<'pr.get'>
type Row = PluginRequestOutput<'pr.file'>['rows'][number]

export type Env = {
  doc: Document
  root: HTMLElement
  pointer: () => Promise<string> // the .tandem-review file's text
  request: (name: string, input: unknown, options?: { timeoutMs?: number }) => Promise<unknown>
  openExternal: (url: string) => Promise<unknown>
  now?: () => number
}

// ---- DOM: the only way this file makes nodes. Strings become text nodes. ----
type Child = Node | string | number | null | undefined | false
type Attrs = Record<string, string | number | boolean | undefined | ((e: Event) => void)>
let D: Document
function h(tag: string, attrs: Attrs = {}, ...children: Child[]): HTMLElement {
  const el = D.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (typeof v === 'function') el.addEventListener(k.slice(2), v)
    else if (v === true) el.setAttribute(k, '')
    else if (v !== undefined && v !== false) el.setAttribute(k, String(v))
  }
  append(el, children)
  return el
}
function append(el: Node, children: Child[]) {
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.appendChild(typeof c === 'object' ? c : D.createTextNode(String(c)))
}

// Lucide icons (ISC), as path data only.
const ICONS = {
  agent: ['M12 8V4H8', 'M6 8h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z', 'M2 14h2m16 0h2m-7-1v2m-6-2v2'],
  risk: ['m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3', 'M12 9v4m0 4h.01'],
  external: ['M15 3h6v6', 'M10 14 21 3', 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6'],
  check: ['M20 6 9 17l-5-5'],
}
function icon(name: keyof typeof ICONS): Node {
  const NS = 'http://www.w3.org/2000/svg'
  const svg = D.createElementNS(NS, 'svg')
  for (const [k, v] of Object.entries({ class: 'ico', viewBox: '0 0 24 24', 'aria-hidden': 'true', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }))
    svg.setAttribute(k, v)
  for (const d of ICONS[name]) {
    const p = D.createElementNS(NS, 'path')
    p.setAttribute('d', d)
    svg.appendChild(p)
  }
  return svg
}
const setText = (el: Node & ParentNode, text: string) => (el.replaceChildren(), append(el, [text]))
const vh = (text: string) => h('span', { class: 'vh' }, text)

// ---- Pure helpers, exported for the tests. ----
export function kindOf(host: string): HostKind {
  return host === 'github.com' ? 'github' : host === 'bitbucket.org' ? 'bitbucket' : 'gitlab' // any other host is a self-hosted GitLab
}

// The pointer is a file in the worktree, so a repository could ship one: read it as untrusted.
export function parsePointer(text: string): PullRequestRef | null {
  let p: unknown
  try {
    p = JSON.parse(text)
  } catch {
    return null
  }
  const o = p as Record<string, unknown> | null
  if (!o || o.v !== 1 || typeof o.host !== 'string' || typeof o.repo !== 'string' || !Number.isSafeInteger(o.number) || (o.number as number) <= 0) return null
  if (!/^[a-z0-9.-]+(:\d+)?$/i.test(o.host) || !/^[\x21-\x7e]{1,255}$/.test(o.repo)) return null
  const host = o.host.toLowerCase()
  return { kind: kindOf(host), host, path: o.repo, number: o.number as number }
}

// A link opens only over https, on the pull request's own host.
export function safeUrl(url: string, host: string): string | null {
  try {
    const u = new URL(url)
    return u.protocol === 'https:' && u.host.toLowerCase() === host.toLowerCase() && !u.username && !u.password ? u.toString() : null
  } catch {
    return null
  }
}

export function anchorFor(pr: PrAnswer['pr'], file: ChangedFile, row: Row): Anchor {
  return {
    path: file.path,
    ...(file.oldPath ? { oldPath: file.oldPath } : {}),
    side: row.kind === '-' ? 'old' : 'new',
    ...(row.newLine !== undefined ? { newLine: row.newLine } : {}),
    ...(row.oldLine !== undefined ? { oldLine: row.oldLine } : {}),
    headSha: pr.head.sha,
    baseSha: pr.base.sha,
    ...(pr.startSha ? { startSha: pr.startSha } : {}),
  }
}

// Is this line on this row? Old side matches removed and unchanged rows by old line, new side the rest by new line.
const hits = (side: 'old' | 'new', line: number | undefined, row: Row) =>
  side === 'old' ? row.kind !== '+' && line === row.oldLine : row.kind !== '-' && line === row.newLine
const onRow = (a: Anchor, file: ChangedFile, row: Row) => a.path === file.path && hits(a.side, a.side === 'old' ? a.oldLine : a.newLine, row)

// A comment typed but not sent. Drafts live in one model per tab, never in the page, so a reload neither loses
// nor repeats one. Each keeps the row it was typed on (file, side, both line numbers, the row's text) and leaves
// the model exactly when its comment.post succeeds, or when the person cancels or discards it.
export type Draft = { path: string; side: 'old' | 'new'; oldLine?: number; newLine?: number; row: string; text: string; sending?: boolean; open?: boolean }
const models = new WeakMap<Env, Set<Draft>>()
const draftsOf = (env: Env) => models.get(env) ?? (models.set(env, new Set()), models.get(env)!)
const sideOf = (r: Row): 'old' | 'new' => (r.kind === '-' ? 'old' : 'new')

// Where a kept draft goes back after a refresh, as a row index, or -1 to list it apart: only the exact line it
// was typed on, the same file, side, line number and line text. Moved text is never followed to another line.
export function placeFor(d: Draft, path: string, rows: Row[]): number {
  if (path !== d.path) return -1
  return rows.findIndex((r) => sideOf(r) === d.side && r.text === d.row && (d.side === 'old' ? r.oldLine === d.oldLine : r.newLine === d.newLine))
}

// ---- Refresh (per tab). The tab never redraws on its own: a pr.changed for its pull request shows a notice,
// and only the person's Refresh draws the new state. Until then the decision bar stays on the head on screen.
export type Tab = {
  ref?: PullRequestRef
  head?: string // the head on screen
  open?: boolean // the pull request on screen is open: only then is there anything to decide
  host?: { head: string; seq: number } // the head the host named in the read that began last (see heard)
  seq: number // counts reads of the pull request, in the order they began
  changed: boolean // a pr.changed arrived since the screen was drawn
  ready: boolean // the screen shows a pull request
  busy: number // comments, verdicts and allowances being sent: Refresh waits for them
  refreshing: boolean // a Refresh is reading
  sending: boolean // a verdict or the one-off allowance is on its way
  look: boolean // a Refresh drew a head this person had not seen, and they have not pressed "Decide on <head>" yet
  seen: number // counts what happened (a pr.changed, a send that went through, a head that moved): a Refresh reads again if it moved
  ticks?: { key: string; set: Set<number> } // ticked checks, kept while the head and the checks are the same
  verdict?: { head: string; kind: 'approve' | 'request_changes' } // the last verdict the host took from this person
  readable?: Set<string> // files whose diff is on screen
  unread?: boolean // the host could not list the changed files of the head on screen: nothing was drawn to approve
  note?: HTMLElement // the notice at the top
  noteSig?: string // what the notice says now: it is not rebuilt (nor its focus lost) when nothing changed
  gate?: () => void // draws the phase onto the bar's verdict controls; run again when the phase may have changed
  asks?: { text: string; open: boolean } // the "Ask for changes" text while its box is open
  outside?: string // someone else's open pull request in a repository you cannot write to, or Tandem could not find out: the short sentence that says so
  own?: boolean // the pull request on screen is your own (pr.get gave merging): Merge and "Ask the agent for changes"
  way?: string // the way chosen in "Merge as", kept across a Refresh while the repository still allows it
  // A merge sent from this tab, kept until the host says what became of it (merged or closed) or Merge is pressed again.
  // hold: every verdict control is off until the next Refresh (after 'pending' or 'merged').
  merge?: { head: string; outcome: 'pending' | 'merged'; actual?: string; hold: boolean }
  decided?: boolean // "Decide on" was pressed for the head on screen: its note is drawn again when what it says changes
  mergeOff?: () => string // why Merge is off beyond the phase and the files (a queue, no way chosen…), '' when it is not: the notice says it
}
const tabs = new WeakMap<Env, Tab>()
const tabOf = (env: Env) => tabs.get(env) ?? (tabs.set(env, { changed: false, ready: false, busy: 0, refreshing: false, sending: false, look: false, seen: 0, seq: 0 }), tabs.get(env)!)

// The one state that says what the tab may do (docs/architecture.md, The screens). The verdict controls act in
// 'fresh' only. The reason beside them, the notice and where the focus goes after a Refresh are read from it too:
// nothing else decides them.
export type Phase = 'refreshing' | 'stale' | 'look' | 'sending' | 'fresh'
type PhaseOf = Pick<Tab, 'refreshing' | 'sending' | 'look' | 'head' | 'host'>
const newerOf = (t: PhaseOf) => (t.head && t.host && t.host.head !== t.head ? t.host.head : undefined)
// When a Refresh puts the tab in 'look': whenever it draws something to decide on that the person has not had on
// screen: a new head; verdict controls that were not there (merged or closed, open again); or a diff where none could
// be drawn (the files were unread, and now are read). A "Decide" pressed with no diff on screen does not count for it.
// Also when it says for the first time that the person cannot write to the repository, or that this is not known: a first
// open too (start), so Approve is never on before "Decide on" was pressed beside that sentence.
export const lookOwed = (before: { head?: string; open?: boolean; unread?: boolean; outside?: string }, after: { head: string; open: boolean; unread: boolean; outside?: string }) =>
  after.head !== before.head || (before.open === false && after.open) || (!!before.unread && !after.unread) || (!!after.outside && !before.outside)
export const phaseOf = (t: PhaseOf): Phase => (t.refreshing ? 'refreshing' : newerOf(t) ? 'stale' : t.look ? 'look' : t.sending ? 'sending' : 'fresh')
// A box whose text is on its way (the "Ask for changes" box while the tab's phase is 'sending', a line comment while
// its comment.post is out) takes no more typing: what is typed after Send would not go with it. Editable again when
// the answer is a refusal; on success the box is gone. One rule for both boxes; a comment send is not a verdict, so it
// does not switch the bar to 'sending'.
export function holdTyping(area: HTMLTextAreaElement, sending: boolean) {
  area.readOnly = sending
  if (sending) area.setAttribute('aria-busy', 'true')
  else area.removeAttribute('aria-busy')
}
// Approve and the one-off allowance also need a diff on screen: with the files unread there is nothing to approve.
// Ask for changes and comments stay on ("too large, split it" is a fair answer). Read by gate and checked on the press.
export const mayApprove = (t: PhaseOf & Pick<Tab, 'unread'>) => phaseOf(t) === 'fresh' && !t.unread
const whyNot = (t: Tab): string => {
  const phase = phaseOf(t)
  return phase === 'fresh' && t.unread ? `The changed files could not be read, so there is nothing to ${t.own ? 'merge' : 'approve'} yet.`
    : phase === 'refreshing' ? 'Refreshing…'
    : phase === 'stale' ? `New commits (${short(newerOf(t)!)}): refresh to see them before you decide.`
    : phase === 'look' ? `Now showing ${short(t.head!)}: look at it, then press "Decide on ${short(t.head!)}" at the top.`
    : ''
}
// What a read of the pull request said its head is. The read that began last wins, so an answer that comes late
// from an earlier read never replaces a later one. True when the head the host names has moved.
function heard(t: Tab, head: string, seq: number): boolean {
  if (t.host && seq < t.host.seq) return false
  const moved = !!t.host && t.host.head !== head
  t.host = { head, seq }
  return moved
}
type Timer = ReturnType<typeof setTimeout> & { unref?: () => void }
const waits = new WeakMap<Env, { quiet?: Timer; max?: Timer }>()
export const PROBE_WAIT_MS = 300 // a review run posts several changes in a row: one look at the host for them
export const PROBE_MAX_MS = 2000 // but events that keep coming faster than that do not put the look off for ever
const sameRef = (a: PullRequestRef | undefined, b: PullRequestRef) =>
  !!a && a.host === b.host && a.path.toLowerCase() === b.path.toLowerCase() && a.number === b.number

// The worker says a pull request changed (pr.changed). For this tab's pull request: note it, ask the host for
// its head in the background (nothing on screen is replaced), and show the notice.
export function changed(env: Env, ref: PullRequestRef): void {
  const t = tabOf(env)
  if (!sameRef(t.ref, ref)) return
  t.changed = true
  t.seen++
  if (!t.ready) return // during the first load: the notice comes once the screen is drawn
  drawNote(env) // at once: a burst of events faster than the wait still says it changed
  lookSoon(env)
}
// A look at the host's head once things have been quiet for PROBE_WAIT_MS, and PROBE_MAX_MS after the first ask at the latest.
function lookSoon(env: Env) {
  const w = waits.get(env) ?? (waits.set(env, {}), waits.get(env)!)
  const look = () => {
    clearTimeout(w.quiet)
    clearTimeout(w.max)
    w.quiet = w.max = undefined
    void probe(env)
  }
  const timer = (ms: number) => {
    const t = setTimeout(look, ms) as Timer
    t.unref?.() // never keeps a test process alive
    return t
  }
  clearTimeout(w.quiet)
  w.quiet = timer(PROBE_WAIT_MS)
  w.max ??= timer(PROBE_MAX_MS)
}
async function probe(env: Env) {
  const t = tabOf(env)
  drawNote(env)
  const seq = ++t.seq
  try {
    const head = ((await env.request('pr.get', { ref: t.ref, look: true })) as PrAnswer).pr.head.sha
    // A later read has answered already. If the two disagree they cannot be put in order: look once more.
    if (t.host && seq < t.host.seq) return void (head !== t.host.head && lookSoon(env)) // not an event: the notice does not say "changed"
    if (heard(t, head, seq)) t.seen++ // the head moved: a Refresh that is reading reads again
    t.gate?.()
  } catch {
    // the notice already says it changed; the head is learnt at the next Refresh
  }
  drawNote(env)
}
function drawNote(env: Env, status?: string) {
  const t = tabOf(env)
  const n = t.note
  if (!n) return
  const newer = newerOf(t)
  const look = t.look && !!t.open // a pull request that is not open has nothing to decide: the press stays owed
  const sig = `${t.head}|${newer}|${t.changed}|${look}|${status}|${t.outside}`
  if (sig === t.noteSig) return
  t.noteSig = sig
  // The focus may be on a button of the notice that is about to be replaced: it goes to its successor, or stays on the notice.
  const active = env.doc.activeElement as HTMLElement | null
  const inside = !!active && active !== n && within(n, active)
  n.replaceChildren()
  if (newer) append(n, [h('strong', {}, 'New commits since you opened this: '), `${short(t.head!)} → ${short(newer)}. ${t.own ? 'Merge and Ask the agent for changes' : 'Approve and Ask for changes'} wait until you refresh. `, refreshButton(env, n)])
  else {
    // A head drawn by Refresh that the person has not looked at yet: the verdict controls wait for this second press.
    if (look) append(n, [t.outside ? h('strong', { class: 'outside' }, icon('risk'), t.outside) : null, h('strong', {}, `Now showing ${short(t.head!)}: look at it before you decide. `), decideButton(env), ' '])
    if (t.changed) append(n, [look ? 'It changed again. ' : 'This pull request changed. ', refreshButton(env, n)])
    else if (status && !look) append(n, [status])
  }
  n.setAttribute('class', newer ? 'notice changed moved' : look ? 'notice changed look' : t.changed ? 'notice changed' : status ? 'notice changed done' : 'notice changed none')
  if (inside) {
    const next = findKey(n, active!.getAttribute('data-k') ?? '') as HTMLElement | null
    if (!next) n.setAttribute('tabindex', '-1')
    ;(next ?? n).focus({ preventScroll: true })
  }
}
const within = (box: Node, n: Node | null): boolean => !!n && (n === box || within(box, n.parentNode))
// A held key is not a press: without this, Enter held on a button presses it again and again.
const onePress = (e: Event) => void ((e as KeyboardEvent).repeat && e.preventDefault())
// "Decide on <head>": the second, deliberate press after a Refresh that changed the head. Neither a held key nor the
// second click of a double-click (one that began on the Refresh button it replaced) counts. The focus then rests on
// the notice, never on a verdict control.
function decideButton(env: Env): HTMLElement {
  const t = tabOf(env)
  return h('button', {
    class: 'btn btn-secondary decide-on', type: 'button', 'data-k': 'decide', onkeydown: onePress,
    onclick: (e) => {
      if ((e as MouseEvent).detail > 1 || !t.look) return
      const n = t.note
      n?.setAttribute('tabindex', '-1')
      n?.focus({ preventScroll: true })
      t.look = false
      t.gate?.()
      t.decided = true
      drawNote(env, decidedNote(t))
    },
  }, `Decide on ${short(t.head!)}`)
}
// What the note says after "Decide on": read from the same gate that draws the controls, so it never says "on" for a
// control that is off; drawn again when that changes (a way chosen in "Merge as").
function decidedNote(t: Tab): string {
  const [yes, ask] = t.own ? ['Merge', 'Ask the agent for changes'] : ['Approve', 'Ask for changes']
  const off = t.own ? t.mergeOff?.() : ''
  // The host said a merge from this tab went through: every control stays off until a Refresh shows it merged.
  if (t.own && t.merge?.hold) return `${yes} and ${ask} stay off: ${HOST_NAME[t.ref?.kind ?? 'github']} said it merged ${short(t.merge.head)}. Refresh again.`
  return !mayApprove(t) ? `${ask} is on for ${short(t.head!)}. ${yes} waits until its files can be read.`
    : off ? `${ask} is on for ${short(t.head!)}. Merge stays off: ${off}`
    : `${yes} and ${ask} are on for ${short(t.head!)}.`
}
// A Refresh button; what it says (busy, failed) appears in `at`, where the person pressed it. While it works it is
// aria-disabled, not disabled: a disabled button loses the keyboard focus.
function refreshButton(env: Env, at: HTMLElement, label = 'Refresh', anyway = false): HTMLElement {
  const b = h('button', { class: 'btn btn-secondary refresh', type: 'button', 'data-k': `refresh:${(at.getAttribute('class') ?? '').split(' ')[0]}`, onkeydown: onePress, onclick: () => void refresh(env, at, b as HTMLButtonElement, anyway) }, label)
  return b
}

let run = 0 // the current load; an older one is dropped
let uid = 0

const MARKER = /\n?\[\/\/\]: # \(tandem:v1 [^\n]*\)\s*$/ // Tandem's marker line: hidden on screen, it is markdown's invisible comment
// An agent's body as Tandem wrote it (agentBody in src/core/marker.ts): escaped prose, then code and a
// suggestion, each in a backtick fence. Split back into prose and code, shown as text; nothing becomes markup.
export const CUT_NOTE = '[The rest of the comment is not shown. Open it on the host.]'
// Orca's limit for comment.post: above the worker's own (COMMENT_MS in src/handlers/comments.ts), within Orca's 120 s.
export const COMMENT_WAIT_MS = 120_000

// ---- Your own pull request (docs/architecture.md, "Your own pull request: Merge and send back"). Every sentence here
// is that section's, word for word.
const HOST_NAME: Record<HostKind, string> = { github: 'GitHub', gitlab: 'GitLab', bitbucket: 'Bitbucket' }
// The target branch is host text: cut at 40 characters, the whole of it in `title` where it is drawn.
export const branchText = (b: string) => (b.length > 40 ? `${b.slice(0, 39)}…` : b)
// The checks as the host reports them for the head on screen; warn: in the warning tone. Tandem decides nothing from them.
// Named for the host, so they are not read as the person's own checklist beside them.
export function checksSentence(c: Checks, host: string): { text: string; warn: boolean } {
  if ('problem' in c) return { text: `Tandem could not read ${host}'s checks: ${c.problem}`, warn: true }
  if (c.failed + c.running > 0) {
    const parts = [c.failed && `${c.failed} failed`, c.running && `${c.running} running`, c.passed && `${c.passed} passed`].filter(Boolean)
    return { text: `${host}'s checks: ${parts.join(', ')}. Merge may go through anyway.`, warn: true }
  }
  return c.passed ? { text: `${host}'s checks: all ${c.passed} passed.`, warn: false } : { text: `${host}'s checks: none ran on this commit.`, warn: false }
}
// What the host says about conflicts with the target branch, or null when there are none. "Not yet" and "could not find
// out" are said, never left silent; they do not turn Merge off, because the host answers the press itself.
export function conflictSentence(c: Conflicts | undefined, host: string, branch: string): string | null {
  const into = branchText(branch)
  if (c === 'none') return null
  if (c === 'conflicts') return `This conflicts with ${into}, so ${host} cannot merge it. Ask the agent to rebase it onto ${into}, then press Refresh.`
  if (c === 'not_yet') return `${host} has not worked out yet whether this conflicts with ${into}. Refresh in a moment to see.`
  return `Tandem could not find out whether this conflicts with ${into}: ${c?.problem ?? `${host} did not say.`}`
}
// Whether the person can write to someone else's repository, as the host says: null when they can. short: the notice at the
// top; long: the line that stays in the bar. Not writable is all the host says: whose it is, it does not.
export function outsideSentence(may: PrAnswer['mayWrite'], repo: string): { short: string; long: string } | null {
  if (may === true) return null
  const shown = 'what you post there, an approval too, shows under your name to everyone who can see it.'
  if (may === false) return { short: `You cannot write to ${repo}.`, long: `You cannot write to ${repo}: it is someone else's repository, or you may only read it. W${shown.slice(1)}` }
  return { short: `Tandem could not find out whether you can write to ${repo}.`, long: `Tandem could not find out whether you can write to ${repo} (${(may?.problem ?? 'no reason was given').replace(/\.$/, '')}). If it is someone else's, ${shown}` }
}
const outsideOf = (data: PrAnswer, ref: PullRequestRef) => (data.pr.state === 'open' && !data.merging ? outsideSentence(data.mayWrite, ref.path) : null)
// "Merged …" for the head that was named, or the alarm when the host merged another commit. Bitbucket names a commit by
// its first 12 characters: the same commit when the named head starts with it, and only then.
export function mergedSentence(named: string, actual: string, branch: string): string {
  const same = actual.length >= 7 && named.startsWith(actual)
  return same ? `Merged ${short(named)} into ${branchText(branch)}.` : `Merged ${short(actual)}, not ${short(named)}: a push came in during the merge.`
}
// The send-back's answer, always starting with what is certain.
// Tandem cannot see an agent read the comment on the host, so nothing here says that none has.
export function sentBackSentence(a: { kept: boolean; why?: string; dropped?: true; line?: string }, host: string): string {
  const failed = a.why === undefined ? '' : `, but Tandem could not keep it for its own tools: ${a.why.replace(/\.$/, '')}. Do not post it again`
  const dropped = a.dropped ? ` Your oldest waiting request is no longer kept for Tandem's tools; its comment stays on ${host}.` : ''
  const how = !a.line ? `Tandem could not build its address, so there is no line to paste: tell the agent to read your comment on ${host}.`
    : failed ? `The line still works, because the agent reads your comment on ${host}:`
    : 'To tell your agent, paste this line into its chat or its terminal:'
  return `Posted as your comment${failed}.${dropped} ${how}`
}
// The newest open request, as after a Refresh or in a reopened tab. Tandem cannot see an agent read the comment on the
// host, nor that the work is done, so it says neither.
export function requestSentence(r: { headSha: string; read: boolean; line?: string }, moved: boolean, host: string): string {
  const asked = `Asked the agent for changes at ${short(r.headSha)}.${moved ? ' Newer commits came since, so it may already be done.' : ''}`
  if (r.read) return `${asked} An agent read it through Tandem's tools.`
  const how = r.line ? 'paste this line into its chat or its terminal' : `tell it to read your comment on ${host}`
  return `${asked} Tandem cannot see whether your agent read your comment on ${host}. If you have not told it yet, ${how}${r.line ? ':' : '.'}`
}
const timedOut = (x: unknown) => (x as { code?: unknown } | null)?.code === 'timeout'
export function agentParts(body: string): { kind: 'text' | 'code' | 'suggestion'; text: string }[] {
  const out: { kind: 'text' | 'code' | 'suggestion'; text: string }[] = []
  const lines = body.replace(MARKER, '').split(/\r?\n/)
  // The worker's note on a comment it cut (pulls.ts, start): taken off first and shown after, as prose.
  const note = lines.at(-1) === CUT_NOTE ? lines.pop()! : null
  let prose: string[] = []
  const flush = () => {
    const text = prose.join('\n').trim().replace(/\\([\\`~[\]<&])/g, '$1')
    if (text) out.push({ kind: 'text', text })
    prose = []
  }
  for (let i = 0; i < lines.length; i++) {
    const open = /^(`{3,})([a-z]*)$/.exec(lines[i])
    if (!open) {
      prose.push(lines[i])
      continue
    }
    flush()
    const end = lines.indexOf(open[1], i + 1)
    // A fence with no end (the comment was cut inside it) runs to the end, as in Markdown, and is code: never a
    // suggestion, which only the agent's own complete fence is, and never prose, whose escapes it does not have.
    const body = lines.slice(i + 1, end >= 0 ? end : lines.length)
    if (end < 0) while (body.at(-1) === '') body.pop() // the gap before the worker's note is not code
    out.push({ kind: end >= 0 && open[2] === 'suggestion' ? 'suggestion' : 'code', text: body.join('\n') })
    if (end < 0) break
    i = end
  }
  flush()
  if (note) out.push({ kind: 'text', text: note })
  return out
}

// The host is limiting requests: the worker waited once and says when to try again (Orca's code, not the words).
const limited = (e: unknown) => (e as { code?: unknown } | null)?.code === 'rate_limited'
const message = (e: unknown) => (e instanceof Error ? e.message : typeof e === 'object' && e && 'message' in e ? String((e as { message: unknown }).message) : String(e))

function ago(iso: string, now: number) {
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return ''
  const s = Math.round((t - now) / 1000)
  const rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto' })
  for (const [unit, n] of [['year', 31536000], ['month', 2592000], ['day', 86400], ['hour', 3600], ['minute', 60]] as const)
    if (Math.abs(s) >= n) return rtf.format(Math.round(s / n), unit)
  return 'just now'
}

export const short = (sha: string) => sha.slice(0, 7)
const REC = { approve: 'approve', request_changes: 'ask for changes', comment: 'comment only' } as const

// The summary as the tab shows it. Every field may be missing or of the wrong type: what can be shown is kept, so a
// risk is never lost to a fault elsewhere. Risks and checks are never cut; the 7-bullet cap is for the other bullets.
// Whether it is a valid summary is not decided here, field by field: problem is the one strict answer.
export type Brief = {
  headSha: string | null
  agent: string | null
  recommendation: Summary['recommendation'] | null
  notRead: string[]
  risks: Bullet[]
  checks: Bullet[]
  others: Bullet[]
  moreRisks: number // risky parts the agent found and did not list; 0 when it gave no such count
  problem: string | null // why it is not a valid summary (src/core/summary.ts), or null: the green line needs null
}
export function readSummary(raw: unknown): Brief | undefined {
  if (raw === undefined || raw === null) return undefined
  const o = (typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>
  const str = (k: string) => (typeof o[k] === 'string' && o[k] !== '' ? (o[k] as string) : null)
  const recommendation = typeof o.recommendation === 'string' && Object.hasOwn(REC, o.recommendation) ? (o.recommendation as Summary['recommendation']) : null
  const notRead = Array.isArray(o.notRead) ? o.notRead.filter((x): x is string => typeof x === 'string') : []
  const bullets: Bullet[] = []
  for (const x of Array.isArray(o.bullets) ? o.bullets : []) {
    const b = x as Record<string, unknown> | null
    if (!b || typeof b !== 'object' || typeof b.topic !== 'string' || !Object.hasOwn(TOPIC_MAX, b.topic) || typeof b.text !== 'string') continue
    const w = b.where as Record<string, unknown> | null | undefined
    const where = w && typeof w === 'object' && typeof w.path === 'string' && Number.isSafeInteger(w.line) && (w.line as number) > 0 ? { path: w.path, line: w.line as number } : undefined
    bullets.push({ topic: b.topic as Bullet['topic'], text: b.text, ...(where ? { where } : {}) })
  }
  const risks = bullets.filter((b) => b.topic === 'risk')
  const checks = bullets.filter((b) => b.topic === 'check')
  const others = bullets.filter((b) => b.topic !== 'risk' && b.topic !== 'check').slice(0, Math.max(0, 7 - checks.length))
  const moreRisks = Number.isSafeInteger(o.moreRisks) && (o.moreRisks as number) > 0 ? (o.moreRisks as number) : 0
  return { headSha: str('headSha'), agent: str('agent'), recommendation, notRead, risks, checks, others, moreRisks, problem: summaryProblem(raw) }
}
const RISKS_SHOWN = 5 // more open behind "N more risky parts"

// The AI summary: the risk block (or the green line), the checks, the context box, and the review run's state.
function briefBlock(
  ref: PullRequestRef,
  summary: Brief | undefined,
  fresh: boolean,
  head: string,
  review: ReviewState | undefined,
  io: { goTo: (path: string, line: number) => void; ticked: Set<number>; countLeft: () => void; request: Env['request']; own?: boolean },
): HTMLElement {
  const of = (t: Bullet['topic']) => summary!.others.filter((b) => b.topic === t)
  const out = h('section', { class: 'brief', 'aria-label': 'AI summary' })

  // The run: queued, running, failed (with why), or the button.
  const run = h('div', { class: 'run', role: 'status' })
  const drawRun = (r: ReviewState | undefined, err?: string) => {
    const button = (label: string): HTMLElement => {
      const b = h('button', {
        class: 'btn btn-secondary', type: 'button',
        onclick: async () => {
          ;(b as HTMLButtonElement).disabled = true
          try {
            drawRun((await io.request('review.run', { ref })) as ReviewState)
          } catch (x) {
            drawRun(r, message(x))
          }
        },
      }, label)
      return b
    }
    const line =
      r?.state === 'queued' ? h('p', {}, 'AI review queued. It starts when the reviews before it finish.')
      : r?.state === 'running' ? h('p', {}, 'AI review running. The summary appears here when it is done.')
      : r?.state === 'failed' ? h('p', { class: 'failed' }, h('b', {}, 'AI review failed: '), r.why || 'no reason was given.')
      : !summary ? h('p', {}, 'No AI summary for this pull request yet.')
      : null
    const again = r?.state === 'queued' || r?.state === 'running' ? null
      : r?.state === 'failed' ? button('Run AI review again')
      : !summary || !fresh ? button('Run AI review')
      : null
    run.replaceChildren()
    append(run, [line, err ? h('p', { class: 'failed' }, `Could not start the AI review: ${err}`) : null, again])
  }
  drawRun(review)
  if (!summary) return (append(out, [run]), out)

  if (summary.problem) append(out, [h('p', { class: 'notice', role: 'note' }, `Part of the AI summary could not be read: ${summary.problem}. The rest is shown.`)])
  if (!fresh) append(out, [h('p', { class: 'notice', role: 'note' }, summary.headSha ? `This summary is for ${short(summary.headSha)}, not this head (${short(head)}). Its line links are off.` : 'This summary does not say which head it is for. Its line links are off.')])

  const { risks, checks, moreRisks } = summary
  const checkList = checks.length
    ? h('fieldset', { class: 'checks' },
        h('legend', {}, io.own ? 'Check before you merge' : 'Check before you approve'),
        ...checks.map((c, i) => {
          const id = `k${++uid}`
          const box = h('input', { type: 'checkbox', id, onchange: () => (box.checked ? io.ticked.add(i) : io.ticked.delete(i), io.countLeft()) }) as HTMLInputElement
          box.checked = io.ticked.has(i) // kept across a refresh at the same head
          return h('div', { class: 'check' }, box, h('label', { for: id }, c.text))
        }))
    : null
  // A long path is shortened in the middle, so its start, its file name and the line stay readable; the title holds all of it.
  const where = ({ path, line }: NonNullable<Bullet['where']>) => {
    const chars = [...path]
    const label = chars.length > 60 ? `${chars.slice(0, 24).join('')}…${chars.slice(-35).join('')}:${line}` : `${path}:${line}`
    return fresh
      ? h('button', { class: 'where mono', type: 'button', title: `${path}:${line}`, onclick: () => io.goTo(path, line) }, label)
      : h('span', { class: 'where mono', title: `${path}:${line}` }, label)
  }
  // Two blocks, the sentence and then its link: a path beside the sentence would take the width and leave the sentence none.
  const item = (b: Bullet) => h('li', {}, h('p', { class: 'text' }, b.text), b.where ? h('p', {}, where(b.where)) : null)
  const list = h('ul', { class: 'risks' }, ...risks.slice(0, RISKS_SHOWN).map(item))
  const rest = risks.length - RISKS_SHOWN
  const more: HTMLElement | null = rest > 0
    ? h('button', { class: 'btn btn-ghost more', type: 'button', onclick: () => {
        const shown = risks.slice(RISKS_SHOWN).map(item)
        append(list, shown)
        more!.parentNode?.removeChild(more!)
        shown[0]!.setAttribute('tabindex', '-1') // focus goes to the first risk it opened, not to the page
        shown[0]!.focus()
      } }, `${rest} more risky ${rest === 1 ? 'part' : 'parts'}`)
    : null
  // The green line claims an agent read this head and found nothing. It is drawn in one case only: a summary that is
  // valid as a whole (problem is null), for the head on screen, with zero risks listed and zero more. Every other
  // summary gets another line. The heading counts the listed risks and the ones left as line comments.
  const nothingRisky = summary.problem === null && fresh && risks.length === 0 && moreRisks === 0
  const parts = (n: number) => `${n} risky ${n === 1 ? 'part' : 'parts'}`
  const unlisted = moreRisks ? h('p', { class: 'unlisted' }, icon('risk'), `${risks.length ? `and ${moreRisks} more` : moreRisks} risky ${moreRisks === 1 ? 'part' : 'parts'} in the line comments`) : null
  const field = risks.length || moreRisks
    ? h('section', { class: 'field', 'aria-labelledby': 'risk-h' },
        h('h2', { id: 'risk-h' }, icon('risk'), parts(risks.length + moreRisks)), risks.length ? list : null, more, unlisted, checkList)
    : nothingRisky
      ? h('section', { class: 'clear-box', 'aria-label': 'Risks' }, h('p', { class: 'clear' }, icon('check'), 'Nothing risky found'), checkList)
    : summary.problem !== null
      ? h('section', { class: 'clear-box', 'aria-label': 'Risks' }, h('p', { class: 'unread' }, icon('risk'), 'The AI summary could not be read in full, so risks may be missing. Review the diff yourself.'), checkList)
      : h('section', { class: 'clear-box', 'aria-label': 'Risks' }, h('p', {}, 'No AI summary for this head: the summary is for another head, so it says nothing about the risks of this one.'), checkList)
  const facts = ([['product', 'Product'], ['recent', 'Lately'], ['size', 'Size']] as const).flatMap(([t, label]) =>
    of(t).map((b) => h('div', {}, h('dt', {}, label), h('dd', { class: 'text' }, b.text))))
  const notRead = summary.notRead.length ? h('div', {}, h('dt', {}, 'Not read by the agent'), h('dd', { class: 'mono text' }, summary.notRead.join('\n'))) : null
  const context = facts.length || notRead ? h('aside', { class: 'context', 'aria-labelledby': 'ctx-h' }, h('h2', { id: 'ctx-h' }, 'Context'), h('dl', {}, ...facts, notRead)) : null
  append(out, [h('div', { class: risks.length || moreRisks ? 'grid' : 'grid quiet' }, field, context), run])
  return out
}

// The bar that stays on screen: the agent's recommendation (never a verdict), checks left, the one-off allowance,
// Ask for changes and Approve. Approve is pressed only by a person: nothing here calls it on its own.
function decisionBar(env: Env, ref: PullRequestRef, data: PrAnswer, summary: Brief | undefined, fresh: boolean, left: HTMLElement, now: () => number): HTMLElement {
  const { pr } = data
  const head = pr.head.sha // fixed for this bar: a verdict always names the head on screen
  const tab = tabOf(env)
  tab.gate = undefined
  // Your own open pull request: the worker adds `merging` there and only there. Authorship unknown: the bar as before.
  const mine = pr.state === 'open' ? data.merging : undefined
  tab.own = !!mine
  // A merge sent from this tab: this read lets the controls go. It is settled only when the host says merged or closed;
  // while it stays open, the commit that was named is kept, so a merge of another commit later is still said.
  const sent = tab.merge
  if (sent?.outcome === 'pending') sent.hold = false // the host said merged: that stands until it shows merged
  if (pr.state !== 'open') tab.merge = undefined
  const rec = !summary ? null
    : !fresh ? h('p', { class: 'rec' }, icon('agent'), h('span', {}, `Agent's recommendation is for ${summary.headSha ? short(summary.headSha) : 'an unknown head'}, not this head.`, h('span', { class: 'sub' }, 'Run the AI review again for this head.')))
    : h('p', { class: 'rec' }, icon('agent'), h('span', {}, 'Agent recommends: ', h('b', {}, summary.recommendation ? REC[summary.recommendation] : 'comment only'), h('span', { class: 'sub' }, `${summary.agent ?? 'The agent'}. It has not approved; a person decides.`)))
  const bar = h('section', { class: 'decide', 'aria-label': 'Decision' })
  const result = h('p', { class: 'result', role: 'status', 'aria-live': 'polite', tabindex: '-1' })
  const said = h('span', {})
  append(result, [said])
  const say = (text: string, failed = false) => {
    result.setAttribute('role', failed ? 'alert' : 'status')
    result.setAttribute('aria-live', failed ? 'assertive' : 'polite')
    result.setAttribute('class', failed ? 'result failed' : 'result')
    setText(said, text)
    // A refusal may mean the head moved: the way on, beside it, is to see the new head.
    while (result.childNodes.length > 1) result.removeChild(result.lastChild!)
    if (failed) append(result, [' ', refreshButton(env, result)])
  }
  const acts = h('div', { class: 'acts' })
  const outside = outsideOf(data, ref)
  append(bar, [outside ? h('p', { class: 'outside' }, icon('risk'), h('span', {}, outside.long)) : null, rec, left, acts, result])

  // What the person was writing in "Ask for changes" is not lost with the box: its text, with no Send, to copy or
  // discard. If the pull request is opened again, a Refresh brings the box back with it.
  const keptBox = (state: string) => {
    const kept = tab.asks
    if (!kept?.text.trim()) return
    const id = `v${++uid}`
    const area = h('textarea', { id, rows: 3, 'data-k': 'ask', oninput: () => (kept.text = area.value) }) as HTMLTextAreaElement
    area.value = kept.text
    const box = h('div', { class: 'box ask' },
      h('label', { for: id }, `Your request for changes on #${ref.number}, not sent: this pull request is ${state}.`), area,
      h('div', { class: 'acts' }, h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => ((tab.asks = undefined), box.parentNode?.removeChild(box)) }, 'Discard')))
    bar.insertBefore(box, bar.childNodes[0] ?? null)
  }
  if (pr.state !== 'open') {
    left.replaceChildren() // no checks left to tick on a pull request with nothing to decide
    append(acts, [h('p', { class: 'muted' }, `This pull request is ${pr.state}: there is nothing to decide.`)])
    if (sent && pr.state === 'merged') say(mergedSentence(sent.head, sent.actual ?? head, pr.base.branch ?? ''))
    keptBox(pr.state)
    return bar
  }

  // Every verdict control (Approve, Ask for changes and its Send, the one-off allowance; on your own pull request Merge,
  // "Merge as", Ask the agent for changes and its Post request) acts in the 'fresh' phase only (phaseOf). `gate` draws
  // the phase onto them; `act` checks it again when one is pressed. Approve also stays off while the last verdict the
  // host took from this person is an approval of this head. After a merge was sent, all stay off until a Refresh.
  let onceBtn: HTMLElement | null = null
  let ready = false
  const held = () => phaseOf(tab) !== 'fresh' || !!tab.merge?.hold
  // The way sent: the only one, or the one chosen while it is still allowed; none when the repository allows none.
  const way = () => (!mine ? undefined : mine.ways.length === 1 ? mine.ways[0]!.id : mine.ways.some((w) => w.id === tab.way) ? tab.way : undefined)
  const mergeWhy = () => (!mine || tab.merge?.hold ? ''
    : mine.off ?? (!mine.ways.length ? `${HOST_NAME[ref.kind]} allows no way to merge this that Tandem can use. Merge on ${HOST_NAME[ref.kind]}.` : mine.conflicts === 'conflicts' ? `It conflicts with ${branchText(pr.base.branch ?? '')}.` : way() ? '' : 'Choose how to merge first.'))
  tab.mergeOff = mine ? mergeWhy : undefined
  const gate = () => {
    if (!ready) return // still being drawn
    const off = held()
    setText(why, whyNot(tab) || (phaseOf(tab) === 'fresh' && !tab.unread ? mergeWhy() : ''))
    for (const b of [ask, sendBtn, wayList]) if (b) (b as HTMLButtonElement).disabled = off
    if (onceBtn) (onceBtn as HTMLButtonElement).disabled = !mayApprove(tab)
    if (askArea) holdTyping(askArea, tab.sending)
    if (approve) (approve as HTMLButtonElement).disabled = !mayApprove(tab) || (tab.verdict?.kind === 'approve' && tab.verdict.head === head)
    if (mergeBtn) (mergeBtn as HTMLButtonElement).disabled = off || !mayApprove(tab) || !!mergeWhy()
  }
  // Every send from the bar: in the fresh phase only, one at a time, and a Refresh waits for it and reads what it changed.
  const act = async (send: () => Promise<void>, approving = false) => {
    if (held() || (approving && !mayApprove(tab))) return
    tab.sending = true
    tab.busy++
    gate()
    try {
      await send()
      tab.seen++
    } catch (x) {
      say(message(x), true) // the host's refusal, as it is
    } finally {
      tab.busy--
      tab.sending = false
      gate()
    }
  }
  let approve: HTMLElement | undefined
  let mergeBtn: HTMLElement | undefined
  let wayList: HTMLElement | undefined
  const why = h('span', { class: 'why' })

  // Ask for changes (or, on your own pull request, Ask the agent for changes) needs text: a box opens above the bar.
  // Its text lives in the tab, not the box: a Refresh, a refusal and a pull request that closed all keep it.
  let form: HTMLElement | null = null
  let sendBtn: HTMLElement | null = null
  let askArea: HTMLTextAreaElement | null = null
  const ask = h('button', {
    class: 'btn btn-secondary', type: 'button', 'aria-expanded': 'false', 'data-k': 'ask-open',
    onclick: () => void (!held() && openAsk()),
  }, mine ? 'Ask the agent for changes' : 'Ask for changes')
  const closeForm = () => {
    form?.parentNode?.removeChild(form)
    form = sendBtn = askArea = null
    ask.setAttribute('aria-expanded', 'false')
  }
  function openAsk(focus = true) {
    if (form) return
    const id = `v${++uid}`
    const kept = (tab.asks ??= { text: '', open: true })
    kept.open = true
    const area = h('textarea', { id, rows: 3, 'data-k': 'ask', oninput: () => (kept.text = area.value) }) as HTMLTextAreaElement
    area.value = kept.text
    askArea = area
    sendBtn = h('button', { class: 'btn btn-secondary', type: 'submit', 'data-k': 'ask-send' }, mine ? 'Post request' : 'Send: ask for changes')
    const err = h('p', { class: 'err', role: 'alert' })
    const send = async (e?: Event) => {
      e?.preventDefault()
      if (held()) return // the box takes text in every phase; it sends in the fresh one only, from the button or Ctrl+Enter
      if (!area.value.trim()) return setText(err, 'Say what needs to change first.')
      err.replaceChildren()
      await (mine ? sendBack(area.value) : post('request_changes', area.value))
    }
    area.addEventListener('keydown', (e) => {
      const k = e as KeyboardEvent
      if (k.key === 'Enter' && (k.ctrlKey || k.metaKey) && !k.isComposing && !k.repeat) void send(k) // a held key is not a press
    })
    const close = () => {
      tab.asks = undefined
      closeForm()
      ask.focus()
    }
    form = h('form', { class: 'box ask', onsubmit: (e) => void send(e) },
      h('label', { for: id }, mine ? `What should the agent change in #${ref.number}?` : `What needs to change in #${ref.number}`), area, err,
      h('div', { class: 'acts' }, sendBtn, h('button', { class: 'btn btn-ghost', type: 'button', onclick: close }, 'Cancel')),
      mine ? h('p', { class: 'muted hint' }, 'Posted as your comment. Tandem then gives you one line to paste to your agent, in its chat or its terminal.') : null)
    bar.insertBefore(form, bar.childNodes[0] ?? null)
    ask.setAttribute('aria-expanded', 'true')
    gate()
    if (focus) area.focus()
  }

  if (mine) {
    // ---- Your own pull request: Merge and Ask the agent for changes; Approve, Ask for changes and the one-off are not drawn.
    const host = HOST_NAME[ref.kind]
    const branch = pr.base.branch ?? ''
    const into = h('span', { class: 'into', title: branch }, `into ${branchText(branch)}`)
    // The way: none to choose with one; with several, "Merge as" starts on the last way used here, else the host's pick.
    let wayRow: HTMLElement | null = null
    if (mine.ways.length === 1) append(into, [`, as ${mine.ways[0]!.words}`])
    else if (mine.ways.length > 1) {
      if (!mine.ways.some((w) => w.id === tab.way)) tab.way = mine.chosen && mine.ways.some((w) => w.id === mine.chosen) ? mine.chosen : undefined
      const id = `v${++uid}`
      const list = h('select', { id, 'data-k': 'merge-as', onchange: () => ((tab.way = (list as HTMLSelectElement).value || undefined), gate(), tab.decided && !tab.look && drawNote(env, decidedNote(tab))) },
        tab.way ? null : h('option', { value: '' }, ''), ...mine.ways.map((w) => h('option', { value: w.id }, w.words)))
      ;(list as HTMLSelectElement).value = tab.way ?? ''
      wayList = list
      wayRow = h('span', { class: 'way' }, h('label', { for: id }, 'Merge as'), list)
    }
    const checks = checksSentence(mine.checks, host)
    const clash = conflictSentence(mine.conflicts, host, branch)
    const where = h('span', { class: 'mergeto' }, into, wayRow, clash ? h('span', { class: 'mergechecks warn' }, clash) : null, h('span', { class: checks.warn ? 'mergechecks warn' : 'mergechecks muted' }, checks.text))
    // One press, with the head on the button. A held key and the second click of a double-click are not presses.
    mergeBtn = h('button', {
      class: 'btn btn-primary', type: 'button', 'data-k': 'merge', onkeydown: onePress,
      onclick: (e) => {
        if ((e as MouseEvent).detail > 1 || !mayApprove(tab) || mergeWhy()) return
        const chosen = way()!
        void act(async () => {
          say(`Merging ${short(head)}…`) // from the press until the answer, in place of an old refusal
          let out: MergeOutcome
          try {
            out = (await env.request('merge.post', { ref, headSha: head, way: chosen }, { timeoutMs: COMMENT_WAIT_MS })) as MergeOutcome
          } catch (x) {
            if (!timedOut(x)) throw x
            out = { outcome: 'pending' } // any timeout of merge.post: the host may have merged it
          }
          if (out.outcome === 'pending') {
            tab.merge = { head, outcome: 'pending', hold: true }
            return say(`${host} has not said whether this merged. Refresh to see.`)
          }
          tab.merge = { head, outcome: 'merged', actual: out.head, hold: true }
          closeForm()
          acts.replaceChildren() // merged: nothing more to offer, and no checks left to tick
          left.replaceChildren()
          keptBox('merged') // the request box's text stays, to copy or discard
          say(mergedSentence(head, out.head, branch))
          const at = D.activeElement // the controls go: the focus follows only from Merge itself, or from nowhere; never from a box being typed in
          if (!at || at === mergeBtn || at === D.body) result.focus({ preventScroll: true }) // the diff stays where it was
        }, true)
      },
    }, icon('check'), `Merge ${short(head)}`)
    append(acts, [where, why, ask, mergeBtn])
  } else {
    // ---- Someone else's pull request: as before.
    const drawOnce = () => {
      once.replaceChildren()
      const mins = Math.ceil((until - now()) / 60_000)
      if (mins > 0) {
        append(once, [h('span', { class: 'muted' }, icon('agent'), `An agent may approve ${short(head)} once, for ${mins} more ${mins === 1 ? 'minute' : 'minutes'}`)])
        const t = setTimeout(() => once.isConnected !== false && drawOnce(), 30_000) as { unref?: () => void }
        t.unref?.() // never keeps a test process alive
        return
      }
      if (data.agentsMayApprove && !pr.fromFork) return append(once, [h('span', { class: 'muted' }, 'Agents may approve in this repository.')])
      const b = h('button', {
        class: 'btn btn-ghost', type: 'button', 'data-k': 'once',
        onclick: () =>
          act(async () => {
            until = ((await env.request('approval.allowOnce', { ref, headSha: head })) as { until: number }).until
            onceBtn = null
            drawOnce()
          }, true),
      }, icon('agent'), 'Let an agent approve this head once')
      onceBtn = b
      append(once, [b])
      gate()
    }
    // The one-off allowance: an agent may approve this head once, for its time left.
    const once = h('span', { class: 'once' })
    let until = data.allowanceUntil ?? 0
    drawOnce()
    approve = h('button', { class: 'btn btn-primary', type: 'button', 'data-k': 'approve', onclick: () => void post('approve') }, icon('check'), 'Approve')
    append(acts, [once, h('span', { class: 'at muted' }, `On ${short(head)}`), why, ask, approve])
  }

  // What the host last took from this person at this head; kept across a Refresh at the same head.
  const sayVerdict = () => tab.verdict?.head === head && say(tab.verdict.kind === 'approve' ? `Approved at ${short(head)}.` : `Asked for changes at ${short(head)}.`)
  const post = (verdict: 'approve' | 'request_changes', body?: string) =>
    act(async () => {
      say(verdict === 'approve' ? 'Approving…' : 'Asking for changes…')
      await env.request('verdict.post', { ref, verdict, headSha: head, ...(body !== undefined ? { body } : {}) })
      tab.verdict = { head, kind: verdict }
      if (verdict === 'request_changes') tab.asks = undefined
      sayVerdict()
      closeForm()
    }, verdict === 'approve')

  // Ask the agent for changes: the person's comment, and the request kept for the agent. A timeout is told as a
  // timed-out comment is; a refusal is the host's words, and the text stays in its box.
  const pasteBox = (line: string) => {
    // Wraps, so the whole line can be read; copied, it is still one line.
    const box = h('textarea', { class: 'paste', rows: 4, readonly: true, 'aria-label': 'The line to paste to your agent', 'data-k': 'paste', onfocus: () => (box as HTMLTextAreaElement).select?.() }) as HTMLTextAreaElement
    box.value = line
    box.readOnly = true
    return box
  }
  const sayRequest = (sentence: string, line?: string) => {
    say(sentence)
    if (line) append(result, [' ', pasteBox(line)])
  }
  const sendBack = (text: string) =>
    act(async () => {
      let a: { kept: boolean; why?: string; dropped?: true; line?: string }
      say('Sending your request…')
      try {
        a = (await env.request('changes.ask', { ref, headSha: head, body: text }, { timeoutMs: COMMENT_WAIT_MS })) as typeof a
      } catch (x) {
        if (timedOut(x)) throw new Error(`No answer in time. It may have been posted: look on ${HOST_NAME[ref.kind]} before you send it again. If it is there, press Refresh for the line to paste, or tell your agent to read that comment. Your text is kept.`)
        throw x
      }
      tab.asks = undefined
      closeForm()
      sayRequest(sentBackSentence(a, HOST_NAME[ref.kind]), a.line)
    })

  ready = true
  tab.gate = gate
  if (tab.asks?.open) openAsk(false) // the box was open before the refresh: open it again with its text
  sayVerdict()
  if (mine) {
    // After a Refresh, first what became of a merge sent from here, then the newest open request and whether an agent has
    // read it, with its line to paste while it is unread.
    const host = HOST_NAME[ref.kind]
    const merging = !sent ? ''
      : sent.outcome === 'merged' ? `${host} said it merged ${short(sent.head)} but still shows it open. Refresh again.`
      : `${host} has not merged ${short(sent.head)} yet. It may still go through.`
    const last = data.requests?.at(-1)
    const line = last && !last.read ? last.line : undefined
    const asked = last ? requestSentence(last, last.headSha !== head, host) : ''
    if (merging || asked) sayRequest([merging, asked].filter(Boolean).join(' '), line)
  }
  gate()
  return bar
}

// ---- The tab ----
// A kept draft that is not on a line: its text in a box of its own, to copy, or to paste into a box the person
// opens on the row they mean. It has no Comment button: it is never sent to a row the person did not choose.
function draftBox(env: Env, d: Draft, why: string) {
  const drafts = draftsOf(env)
  const id = `d${++uid}`
  const area = h('textarea', { id, rows: 3, 'data-k': `draft:${draftKey(d)}`, oninput: () => (d.text = area.value) }) as HTMLTextAreaElement
  area.value = d.text
  const line = d.side === 'old' ? d.oldLine : d.newLine
  const box = h(
    'div',
    { class: 'box draft' },
    h('label', { for: id }, `Your comment on ${d.side} line ${line} of ${d.path} (${d.row.trim() || 'a blank line'}), not sent: ${why}`),
    area,
    h('div', { class: 'acts' }, h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => (drafts.delete(d), box.parentNode?.removeChild(box)) }, 'Discard')),
  )
  return box
}
// Each draft's own key, so its box (on a row or listed apart) gets the focus and caret back, and never another's.
const draftIds = new WeakMap<Draft, number>()
const draftKey = (d: Draft) => draftIds.get(d) ?? (draftIds.set(d, ++uid), draftIds.get(d)!)
// Drafts to draw: those with text, and every box that is open, empty or not (the person may be about to type).
const keptOf = (env: Env) => [...draftsOf(env)].filter((d) => d.text.trim() || d.open)

type Loaded = { data: PrAnswer; files: Map<string, PluginRequestOutput<'pr.file'> | { failed: string }>; seq: number }
// Everything a screen needs, asked for before anything on screen changes.
// A newer load stops this one between files (`alive`), so two never ask for the same files at once.
async function load(env: Env, ref: PullRequestRef, alive: () => boolean): Promise<Loaded> {
  const seq = ++tabOf(env).seq
  const data = (await env.request('pr.get', { ref })) as PrAnswer
  const files = new Map<string, PluginRequestOutput<'pr.file'> | { failed: string }>()
  for (const f of data.files) {
    if (!alive()) throw new Error('superseded')
    try {
      files.set(f.path, (await env.request('pr.file', { ref, path: f.path, head: data.pr.head.sha })) as PluginRequestOutput<'pr.file'>)
    } catch (e) {
      files.set(f.path, { failed: message(e) })
    }
  }
  return { data, files, seq }
}

// The first load: the loading screen, then the pull request. Only this and Refresh ever draw the screen.
export async function start(env: Env): Promise<void> {
  D = env.doc
  const runId = ++run
  const tab = tabOf(env)
  const root = env.root
  const show = (...nodes: Child[]) => {
    root.replaceChildren()
    append(root, nodes)
  }
  const keptNow = (why: string) => (keptOf(env).length ? h('section', { class: 'loose', 'aria-label': 'Comments not sent' }, ...keptOf(env).map((d) => draftBox(env, d, why))) : null)
  const status = (title: string, text: string, action?: Node) =>
    show(h('div', { class: 'state', role: 'status' }, h('h1', {}, title), h('p', {}, text), action), keptNow('the pull request is not shown'))

  root.setAttribute('aria-busy', 'true')
  status('Loading pull request…', 'Asking the host for the pull request and its files.')

  const ref = parsePointer(await env.pointer().catch(() => ''))
  if (runId !== run) return
  if (!ref) {
    root.removeAttribute('aria-busy')
    return status('Not a Tandem review', 'This file does not point at a pull request. Open reviews from the Tandem panel.')
  }
  tab.ref = ref // from here a pr.changed for it is noted, also while this load is out

  let loaded: Loaded
  try {
    loaded = await load(env, ref, () => runId === run)
  } catch (e) {
    if (runId !== run) return
    root.removeAttribute('aria-busy')
    const retry = h('button', { class: 'btn btn-secondary', type: 'button', onclick: () => void start(env) }, 'Try again')
    show(h('div', { class: 'state', role: 'alert' }, h('h1', {}, limited(e) ? 'The host is limiting requests' : 'Could not load the pull request'), h('p', {}, message(e)), retry), keptNow('the pull request did not load'))
    return
  }
  if (runId !== run) return
  root.removeAttribute('aria-busy')
  if (outsideOf(loaded.data, ref)) tab.look = true
  show(...render(env, ref, loaded))
  tab.ready = true
  if (tab.changed) void probe(env) // a pr.changed during the load: the notice, and a look at the head
}

// Refresh, pressed by the person: everything is read first; the screen is swapped in one step only if that
// worked, with every open box, its text and caret, the focus and the scroll kept. It waits for any send.
// A Refresh that changed the head puts the tab in the 'look' phase: the verdict controls are off until the person
// presses "Decide on <head>", so the focus cannot rest on them and no press that began before the draw reaches them.
// `anyway`: draw the new state although a file that is on screen cannot be read now.
async function refresh(env: Env, at: HTMLElement, button: HTMLButtonElement, anyway = false): Promise<void> {
  const tab = tabOf(env)
  const tell = (text: string, retry = false, orAnyway: false | string = false) => {
    for (const c of [...at.childNodes]) if ((c as HTMLElement).getAttribute?.('class') === 'told') at.removeChild(c)
    append(at, [h('span', { class: 'told', role: 'alert' }, ` ${text} `, retry ? refreshButton(env, at, 'Try again') : null, orAnyway ? refreshButton(env, at, orAnyway, true) : null)])
  }
  if (tab.busy) return tell('Refresh waits until your comment or verdict has been sent.')
  if (tab.refreshing) return
  // Where the person was when they pressed it: the verdict controls are about to be disabled, which drops their focus.
  const pressedIn = (env.doc.activeElement as HTMLElement | null)?.getAttribute?.('data-k') ?? null
  const label = button.textContent ?? 'Refresh'
  const done = () => {
    tab.refreshing = false
    button.removeAttribute('aria-disabled')
    setText(button, label)
    tab.gate?.()
  }
  tab.refreshing = true
  button.setAttribute('aria-disabled', 'true')
  setText(button, 'Refreshing…')
  tab.gate?.() // no verdict control acts while the new state is being read
  const runId = ++run
  let loaded: Loaded
  try {
    // What happens meanwhile (a pr.changed, a send that went through) is read too: read again, a few times at most.
    let seen = tab.seen
    loaded = await load(env, tab.ref!, () => runId === run)
    for (let again = 0; again < 2 && tab.seen !== seen && runId === run; again++) {
      seen = tab.seen
      loaded = await load(env, tab.ref!, () => runId === run)
    }
    tab.changed = tab.seen !== seen // still moving: the notice stays after the swap
  } catch (e) {
    if (runId === run) tell(limited(e) ? `Not refreshed: ${message(e)} What is on screen stays.` : `Could not refresh: ${message(e)}`, true)
    done()
    return
  }
  if (runId !== run) return done()
  if (tab.busy) return (done(), tell('Not refreshed: a comment or verdict was being sent. Press Refresh again.'))
  // The file list cannot be read now, for the head on screen: keep the good screen. (A new head whose files cannot be
  // read is drawn as such: there is no diff of it to keep.)
  const listGone = !loaded.data.files.length && !loaded.data.complete
  if (!anyway && listGone && tab.readable?.size && loaded.data.pr.head.sha === tab.head)
    return (done(), tell(`Could not refresh: the changed files could not be read (${loaded.data.filesProblem ?? 'the host did not list them'}).`, true, 'Show it without the files'))
  // A file whose diff is on screen but cannot be read now: keep the good screen.
  const lost = anyway ? undefined : [...loaded.files].find(([path, got]) => 'failed' in got && tab.readable?.has(path))
  if (lost) return (done(), tell(`Could not refresh: ${lost[0]} could not be read (${(lost[1] as { failed: string }).failed}).`, true, 'Show it without that file'))
  // What the person is in: the focused element (by its key) and, in a text box, the caret.
  const active = env.doc.activeElement as (HTMLElement & Partial<HTMLTextAreaElement>) | null
  const key = active?.getAttribute?.('data-k') ?? pressedIn
  const caret = active && key && typeof active.selectionStart === 'number' ? [active.selectionStart, active.selectionEnd ?? active.selectionStart] : null
  const view = env.doc.defaultView
  const y = view?.scrollY ?? 0
  const newHead = loaded.data.pr.head.sha
  const state = loaded.data.pr.state
  // A head this person has not seen, or verdict controls that were not there (it was merged or closed, and is open
  // again): 'look' until they press "Decide on <head>".
  if (lookOwed(tab, { head: newHead, open: state === 'open', unread: !loaded.data.files.length && !loaded.data.complete, outside: outsideOf(loaded.data, tab.ref!)?.short })) tab.look = true
  const status = `Refreshed. ${newHead === tab.head ? 'Still at' : 'Now showing'} ${short(newHead)}.${state === 'open' ? '' : ` This pull request is ${state}.`}`
  tab.refreshing = false
  const nodes = render(env, tab.ref!, loaded)
  env.root.replaceChildren()
  append(env.root, nodes)
  view?.scrollTo?.(0, y)
  drawNote(env, status)
  if (key) {
    // The focus goes back where the person was. A Refresh button that is gone after the swap (the notice's) hands it
    // to the one in the header. A control that is off now (a verdict control at a new head) cannot take it: the
    // notice, which says why, takes it then.
    const again = (findKey(env.root, key) ?? (key.startsWith('refresh:') ? findKey(env.root, 'refresh:meta') : null)) as (HTMLElement & Partial<HTMLTextAreaElement>) | null
    const to = again && key !== 'decide' && !(again as Partial<HTMLButtonElement>).disabled ? again : tab.note
    if (to === tab.note) to?.setAttribute('tabindex', '-1')
    to?.focus({ preventScroll: true })
    if (to === again && caret) again.setSelectionRange?.(caret[0]!, caret[1]!)
  }
  if (tab.changed) void probe(env) // something happened during the last read: the notice says so, and the head is looked at
}
function findKey(n: Node, key: string): Node | null {
  for (const c of n.childNodes) {
    if ((c as HTMLElement).getAttribute?.('data-k') === key) return c
    const deep = findKey(c, key)
    if (deep) return deep
  }
  return null
}

// One screen of a pull request, drawn from what load() read. Synchronous: nothing on it waits on the host.
function render(env: Env, ref: PullRequestRef, loaded: Loaded): Node[] {
  const tab = tabOf(env)
  const drafts = draftsOf(env)
  for (const d of drafts) if (!d.text.trim() && !d.open && !d.sending) drafts.delete(d) // nothing typed, no box open
  const now = env.now ?? Date.now
  const { data } = loaded
  tab.head = data.pr.head.sha
  tab.open = data.pr.state === 'open'
  tab.outside = outsideOf(data, ref)?.short
  tab.decided = false
  heard(tab, tab.head, loaded.seq) // a look that began after this read and named another head still stands: 'stale'
  tab.readable = new Set([...loaded.files].filter(([, got]) => !('failed' in got)).map(([path]) => path))
  tab.unread = !data.files.length && !data.complete
  const kept = () => keptOf(env)
  const { pr, files, threads, me } = data
  const hostUrl = safeUrl(pr.url, ref.host)
  const toHost = (label: string) =>
    hostUrl
      ? h('button', { class: 'link', type: 'button', onclick: () => void env.openExternal(hostUrl) }, label, icon('external'))
      : null
  const onHost = `Open on ${ref.host}`

  // The summary is the agent's: untrusted text, at most 7 bullets. Its line marks hold only at the head it was written for.
  const summary = readSummary(data.summary)
  const fresh = !!summary && summary.headSha === pr.head.sha
  const risks = fresh ? summary.risks.filter((b) => b.where) : []
  const riskyLine = (path: string, line?: number) => line !== undefined && risks.some((b) => b.where!.path === path && b.where!.line === line)
  const riskyFile = (path: string) => risks.some((b) => b.where!.path === path)
  const ordered = [...files].sort((a, b) => Number(riskyFile(b.path)) - Number(riskyFile(a.path)))

  // The worker cut a long comment, and its text says so: the rest is one press away.
  const rest = (c: Comment) => {
    const url = c.cut ? safeUrl(c.url, ref.host) : null
    return url ? h('p', {}, h('button', { class: 'link', type: 'button', onclick: () => void env.openExternal(url) }, 'Open the whole comment', icon('external'))) : null
  }
  // A comment: an agent's is the labelled teal band; anything else is a bubble with the account name.
  const note = (c: Comment) => {
    const when = h('span', { title: c.createdAt }, ago(c.createdAt, now()))
    const body = h('p', { class: 'text' }, c.body) // a person's body as written: a marker-shaped line of theirs stays visible
    if (c.agent) {
      const parts = agentParts(c.body).map((p) =>
        p.kind === 'text' ? h('p', { class: 'text' }, p.text) : h('div', { class: 'code' }, p.kind === 'suggestion' ? h('p', { class: 'muted' }, 'Suggested change') : null, h('pre', { class: 'mono' }, p.text)),
      )
      return h('div', { class: 'agent' }, h('div', { class: 'band' }, icon('agent'), `Agent · ${c.agent}`, h('span', { class: 'when' }, when)), h('div', { class: 'body' }, ...parts, rest(c)))
    }
    const mine = c.login === me
    return h(
      'div',
      { class: 'person' },
      h('span', { class: 'av', 'aria-hidden': 'true' }, c.login.slice(0, 2).toUpperCase()),
      h(
        'div',
        { class: 'bubble' },
        h('div', { class: 'who' }, h('b', {}, c.login), h('span', {}, mine ? 'you' : h('span', { title: 'Not marked by Tandem: a person or an agent' }, 'unknown'), ' · ', when)),
        body,
        rest(c),
      ),
    )
  }
  const thread = (t: Thread) => h('div', { class: 'thread' }, ...t.comments.map(note))
  const placed = new Set<Thread>()

  // Header, then the summary's place (batch 3), then any comments not on a shown line.
  const size = pr.size ? ` · ${pr.size.files} ${pr.size.files === 1 ? 'file' : 'files'}, +${pr.size.additions} −${pr.size.deletions}` : '' // unknown is not 0
  const state = pr.state !== 'open' ? ` · ${pr.state}` : pr.draft ? ' · draft' : ''
  const meta = h('p', { class: 'meta' }, `${ref.path} · ${pr.head.branch} into ${pr.base.branch} · by ${pr.author}${size}${state}`, ' ', toHost(onHost), ' ')
  meta.appendChild(refreshButton(env, meta))
  const header = h(
    'header',
    { class: 'head' },
    h('h1', {}, pr.title, ' ', h('span', { class: 'num' }, `#${ref.number}`)),
    meta,
    ...(fresh ? summary.others.filter((b) => b.topic === 'change') : []).map((b) => h('p', { class: 'does' }, h('span', { class: 'by' }, icon('agent'), "Agent's summary: "), h('span', { class: 'text' }, b.text))),
    h('details', { class: 'desc' }, h('summary', {}, 'Description'), h('p', { class: 'text' }, pr.body.trim() || 'No description.')),
  )
  const riskRows = new Map<string, HTMLElement>() // 'path:line' → its diff row, filled as each file loads
  const goTo = (path: string, line: number) => {
    const tr = riskRows.get(`${path}:${line}`)
    tr?.scrollIntoView?.({ block: 'center' })
    tr?.focus()
  }
  const checks = summary?.checks ?? []
  // Ticks live in this tab only: never stored, never posted, never block Approve. A refresh at the same head with
  // the same checks keeps them.
  const tickKey = `${pr.head.sha}\n${checks.map((c) => c.text).join('\n')}`
  if (tab.ticks?.key !== tickKey) tab.ticks = { key: tickKey, set: new Set<number>() }
  const ticked = tab.ticks.set
  const left = h('p', { class: 'left', 'aria-live': 'polite' })
  const countLeft = () => {
    if (data.pr.state !== 'open' || (tab.merge?.outcome === 'merged' && tab.merge.hold)) return left.replaceChildren() // nothing left to decide
    const n = checks.length - ticked.size
    setText(left, checks.length ? (n ? `${n} ${n === 1 ? 'check' : 'checks'} left` : 'All checks done') : '')
  }
  countLeft()
  const brief = briefBlock(ref, summary, fresh, pr.head.sha, data.review, { goTo, ticked, countLeft, request: env.request, own: pr.state === 'open' && !!data.merging })
  const bar = decisionBar(env, ref, data, summary, fresh, left, now)
  const loose = h('section', { class: 'loose', 'aria-labelledby': 'loose-h', hidden: true }, h('h2', { id: 'loose-h' }, 'Comments not on a shown line'))
  const more = data.moreComments
  const moreNote =
    more === null || (typeof more === 'number' && more > 0)
      ? h('p', { class: 'notice', role: 'note' }, more === null ? 'More comments not shown.' : `${more} more ${more === 1 ? 'comment' : 'comments'} not shown.`, ' ', toHost(onHost))
      : null

  // Files: the list on the left, each file's diff on the right, loaded one file at a time.
  const nav = h('nav', { class: 'files', 'aria-label': 'Changed files' })
  const diffs = h('section', { class: 'diffs', 'aria-label': 'Diff' })
  const list = h('ul', {})
  append(nav, [h('h2', {}, `Files · ${files.length}`), list])
  if (!data.complete) append(nav, [h('p', { class: 'notice' }, 'The host listed only some files.', ' ', toHost(onHost))])

  const work = h('div', { class: 'work' }, nav, diffs)
  const top = h('div', { class: 'notice changed none', role: 'status', 'aria-live': 'polite' })
  tab.note = top
  drawNote(env)
  // No files: either the pull request changes none, or the host could not list them (then say why, and offer to try again).
  const noFiles = () => {
    if (data.complete) return h('div', { class: 'state' }, h('h2', {}, 'No changed files'), h('p', {}, 'This pull request changes no files.'))
    const box = h('div', { class: 'state files-unread', role: 'alert' }, h('h2', {}, 'The changed files could not be read'), h('p', {}, data.filesProblem ?? 'The host did not list them.'))
    append(box, [refreshButton(env, box, 'Try again')])
    return box
  }
  const screen: Node[] = [top, header, brief, moreNote, loose, files.length ? work : noFiles(), bar].filter((x): x is HTMLElement => !!x)

  const articles = ordered.map((f, i) => {
    const id = `f${i}`
    const label = f.status === 'renamed' && f.oldPath ? `${f.oldPath} → ${f.path}` : f.path
    const flag = riskyFile(f.path) ? h('span', { class: 'tag' }, icon('risk'), 'Risky') : null
    const art = h('article', { class: 'file', id, 'aria-label': label }, h('header', {}, h('h3', { class: 'mono' }, label), h('span', { class: 'st' }, f.status === 'modified' ? '' : f.status), flag), h('p', { class: 'muted' }, 'Loading diff…'))
    const mark = h('span', { class: 'mark' })
    list.appendChild(
      h(
        'li',
        { class: riskyFile(f.path) ? 'risky' : undefined },
        h(
          'button',
          { type: 'button', title: label, onclick: () => (art.scrollIntoView?.({ block: 'start' }), (art.querySelector?.('tr[tabindex="0"]') as HTMLElement | null)?.focus()) },
          h('span', { class: 'path' }, f.path),
          h('span', { class: 'n' }, riskyFile(f.path) ? icon('risk') : null, riskyFile(f.path) ? vh('risky, ') : null, `+${f.additions} −${f.deletions}`),
          mark,
        ),
      ),
    )
    diffs.appendChild(art)
    return { f, art, mark }
  })

  const placedDrafts = new Set<Draft>() // in this run; each draft is drawn once, on its row or apart
  for (const { f, art, mark } of articles) {
    const got = loaded.files.get(f.path)!
    if ('failed' in got) {
      art.removeChild(art.lastChild!)
      append(art, [h('p', { class: 'notice', role: 'alert' }, `Could not load this file: ${got.failed}`)])
      continue
    }
    const answer = got
    art.removeChild(art.lastChild!)
    if (answer.notShown !== undefined) {
      append(mark, ['not shown'])
      append(art, [h('p', { class: 'notice' }, answer.notShown, ' ', toHost(onHost))])
      continue
    }
    if (!answer.rows.length) {
      append(art, [h('p', { class: 'muted' }, 'No line changes.')])
      continue
    }
    append(art, [table(f, answer.rows)])
  }
  for (const t of threads) if (!placed.has(t)) loose.appendChild(h('div', { class: 'loose-item' }, t.anchor ? h('p', { class: 'mono muted' }, `${t.anchor.path}:${t.anchor.newLine ?? t.anchor.oldLine ?? ''}${t.outdated ? ' (outdated)' : ''}`) : null, thread(t)))
  const apart = kept().filter((d) => !placedDrafts.has(d))
  const unread = (path: string) => { const got = loaded.files.get(path); return !!got && 'failed' in got }
  for (const d of apart) loose.appendChild(draftBox(env, d, unread(d.path) || tab.unread ? 'its file could not be read, so its line could not be found' : 'that line changed or is gone since you wrote this'))
  if (threads.some((t) => !placed.has(t)) || apart.length) loose.removeAttribute('hidden')
  return screen

  // One file's diff: one tab stop; arrows move between lines; Enter, Space or a click opens a comment box.
  function table(f: ChangedFile, rows: Row[]) {
    const body = h('tbody', {})
    const trs: HTMLElement[] = []
    const label = (r: Row) => (r.kind === '+' ? 'added line' : r.kind === '-' ? 'removed line' : 'unchanged line')
    // The last old and new line numbers. Lines skipped between hunks are unchanged, so a jump on one side
    // moves the other side by the same amount; any jump is a gap.
    let lastOld = 0
    let lastNew = 0
    rows.forEach((r, i) => {
      const skip = Math.max(r.oldLine !== undefined ? r.oldLine - lastOld - 1 : 0, r.newLine !== undefined ? r.newLine - lastNew - 1 : 0)
      const gap = skip > 0
      lastOld += Math.max(skip, 0)
      lastNew += Math.max(skip, 0)
      lastOld = r.oldLine ?? lastOld
      lastNew = r.newLine ?? lastNew
      if (gap)
        body.appendChild(h('tr', { class: 'gap' }, h('td', { colspan: 4 }, h('span', { 'aria-hidden': 'true' }, '⋯'), vh('Lines not changed are skipped here'))))
      const risky = r.kind !== '-' && riskyLine(f.path, r.newLine)
      const tr = h(
        'tr',
        { class: `line ${r.kind === '+' ? 'add' : r.kind === '-' ? 'del' : ''}${risky ? ' risky' : ''}`, tabindex: i === 0 ? 0 : -1, 'data-k': `row:${f.path}:${sideOf(r)}:${sideOf(r) === 'old' ? r.oldLine : r.newLine}`, onclick: () => open(tr, r), onkeydown: (e) => key(e as KeyboardEvent, i) },
        h('td', { class: 'no' }, r.oldLine ?? ''),
        h('td', { class: 'no' }, risky ? icon('risk') : null, risky ? vh('Risky line ') : null, r.newLine ?? ''),
        h('td', { class: 'sign' }, h('span', { 'aria-hidden': 'true' }, r.kind.trim()), vh(label(r))),
        h('td', { class: 'code' }, r.text),
      )
      trs.push(tr)
      if (risky) riskRows.set(`${f.path}:${r.newLine}`, tr)
      body.appendChild(tr)
      for (const t of threads)
        if (t.anchor && !placed.has(t) && !t.outdated && onRow(t.anchor, f, r)) {
          placed.add(t)
          body.appendChild(h('tr', { class: 'cm' }, h('td', { colspan: 4 }, thread(t))))
        }
    })
    function key(e: KeyboardEvent, i: number) {
      if (e.target !== trs[i]) return // keys typed in a comment box are not for the row
      const to = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: trs.length - 1 }[e.key]
      if (to !== undefined) {
        e.preventDefault()
        const next = trs[Math.max(0, Math.min(trs.length - 1, to))]
        trs[i].setAttribute('tabindex', '-1')
        next.setAttribute('tabindex', '0')
        next.focus()
      } else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        open(trs[i], rows[i])
      }
    }
    const boxes = new Map<HTMLElement, HTMLTextAreaElement>()
    // A box on a row, for a new draft or a kept one put back here (which then takes this row's place).
    function open(tr: HTMLElement, r: Row, kept?: Draft) {
      const existing = boxes.get(tr)
      if (existing) return existing.focus()
      for (const t of trs) t.setAttribute('tabindex', t === tr ? '0' : '-1')
      const d: Draft = Object.assign(kept ?? { text: '' }, { path: f.path, side: sideOf(r), oldLine: r.oldLine, newLine: r.newLine, row: r.text, open: true })
      drafts.add(d)
      placedDrafts.add(d) // drawn here in this run, so never also listed apart
      const where = `${d.side} line ${d.side === 'old' ? r.oldLine : r.newLine} of ${f.path}`
      const id = `c${++uid}`
      const area = h('textarea', { id, rows: 3, placeholder: 'Leave a comment', 'data-k': `draft:${draftKey(d)}`, oninput: () => (d.text = area.value) }) as HTMLTextAreaElement
      area.value = d.text
      const err = h('p', { class: 'err', role: 'alert' })
      const send = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Comment') as HTMLButtonElement
      const close = () => {
        boxes.delete(tr)
        drafts.delete(d)
        body.removeChild(row)
        tr.focus()
      }
      const cancel = h('button', { class: 'btn btn-ghost', type: 'button', onclick: close }, 'Cancel')
      const submit = async (e?: Event) => {
        e?.preventDefault()
        d.text = area.value
        // One send at a time per draft, from any box of any run; a draft already sent has left the model.
        if (!d.text.trim() || send.disabled || d.sending || !drafts.has(d)) return
        send.disabled = true
        d.sending = true
        holdTyping(area, true)
        tab.busy++
        err.replaceChildren()
        try {
          const c = (await env.request('comment.post', { ref, anchor: anchorFor(pr, f, r), body: d.text }, { timeoutMs: COMMENT_WAIT_MS })) as Comment
          tab.seen++ // a Refresh reading meanwhile reads again, so the comment is not lost from the screen
          drafts.delete(d)
          boxes.delete(tr)
          if (row.parentNode) body.replaceChild(h('tr', { class: 'cm' }, h('td', { colspan: 4 }, h('div', { class: 'thread' }, note({ ...c, agent: undefined, login: c.login || me })))), row)
          tr.focus()
        } catch (x) {
          // A write that got no answer may have been posted: say only that, not "Not sent". Told by the code (the worker's or
          // Orca's own timeout), never by the words, which can quote a host.
          const maybe = (x as { code?: unknown } | null)?.code === 'timeout'
          append(err, [maybe ? `No answer in time. It may have been posted: look on the host before you send it again. Your text is kept.` : `Not sent: ${message(x)} Your text is kept.`, ' '])
          err.appendChild(refreshButton(env, err))
          send.disabled = false
        } finally {
          d.sending = false
          holdTyping(area, false)
          tab.busy--
        }
      }
      area.addEventListener('keydown', (e) => {
        const k = e as KeyboardEvent
        if (k.key === 'Enter' && (k.ctrlKey || k.metaKey) && !k.isComposing && !k.repeat) void submit(k) // a held key sends once
        else if (k.key === 'Escape' && !k.isComposing && !area.value.trim()) close() // Escape never throws away typed text
      })
      const form = h('form', { class: 'box', onsubmit: (e) => void submit(e) }, h('label', { for: id }, `Comment on ${where}`), area, err, h('div', { class: 'acts' }, send, cancel))
      const row = h('tr', { class: 'cm' }, h('td', { colspan: 4 }, form))
      boxes.set(tr, area)
      let after: Node = tr
      while (after.nextSibling && (after.nextSibling as HTMLElement).getAttribute?.('class') === 'cm') after = after.nextSibling
      body.insertBefore(row, after.nextSibling)
      if (!kept) area.focus()
    }
    for (const d of kept()) {
      const i = placedDrafts.has(d) ? -1 : placeFor(d, f.path, rows)
      if (i >= 0 && !boxes.has(trs[i]!)) {
        placedDrafts.add(d)
        open(trs[i]!, rows[i]!, d)
      }
    }
    return h('div', { class: 'scroll' }, h('table', { class: 'diff', 'aria-label': `Diff of ${f.path}. Arrow keys move between lines; Enter opens a comment box.` }, body))
  }
}

// In Orca: the frame shell defines `orca` before this runs.
const o = (globalThis as { orca?: typeof orca }).orca
if (o?.document && typeof document !== 'undefined') {
  const root = document.getElementById('app')!
  const env: Env = {
    doc: document,
    root,
    pointer: async () => {
      const d = await o.document!.get()
      return d.content.kind === 'text' ? d.content.text : ''
    },
    request: (name, input, options) => o.plugin.request(name as never, input as never, options as never),
    openExternal: (url) => o.shell?.openExternal(url) ?? Promise.resolve(),
  }
  o.plugin.on('pr.changed', (p) => changed(env, p.ref))
  void start(env)
}
