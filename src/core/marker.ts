// Text Tandem sends to a host, made safe (docs/architecture.md, "Text Tandem sends to a host").
// Every piece of text Tandem did not build has `tandem:v1` broken, so it can never read as a marker;
// Tandem's own marker is the last line, and readMarker accepts a marker only there, in the exact form
// written here. Agent text also loses its pings, images, links, HTML and entities.

const ZW = '​' // zero-width space

const AGENT = /^\[\/\/\]: # \(tandem:v1 actor=agent name=([a-z0-9][a-z0-9._-]{0,31})\)$/
const SUMMARY = /^\[\/\/\]: # \(tandem:v1 summary head=([0-9a-f]{40}|[0-9a-f]{64}) actor=agent name=([a-z0-9][a-z0-9._-]{0,31}) data=([A-Za-z0-9_-]*)\)$/
const NAME = /^[a-z0-9][a-z0-9._-]{0,31}$/

export const breakMarkers = (text: string): string => text.replace(/(tandem:)(v1)/gi, `$1${ZW}$2`)

// A person's typed body: as typed, except that a typed marker is broken.
export function personBody(text: string): string {
  return breakMarkers(text)
}

// An agent's body: its text made inert, a visible line, then the marker as the last line.
export function agentBody(text: string, agent: string): string {
  if (!NAME.test(agent)) throw new Error('refused: not an agent name Tandem writes')
  return `${inert(breakMarkers(text)).trimEnd()}\n\nLeft by ${agent} via Tandem\n\n[//]: # (tandem:v1 actor=agent name=${agent})`
}

// The marker on a body's last line, if it is exactly one Tandem writes. A summary's data is left
// for its reader (task 9) to decode and check.
export function readMarker(body: string): { agent?: string; summary?: { head: string; agent: string; data: string } } {
  const last = body.replace(/\s+$/, '').split(/\r\n|\r|\n/).at(-1) ?? ''
  const agent = AGENT.exec(last)
  if (agent) return { agent: agent[1]! }
  const summary = SUMMARY.exec(last)
  return summary ? { summary: { head: summary[1]!, agent: summary[2]!, data: summary[3]! } } : {}
}

// Agent text: nothing in it may ping, be fetched (image proxy) or lead a click anywhere, the pull request's
// own host included. Rather than recognise link syntaxes one by one, every character that starts one is
// escaped in prose, so it renders as itself: `[` and `]` (links, images, references, footnotes), `<` (tags
// and <url> autolinks), `&` (entities that could spell either) and `\` (so an escape cannot be undone).
// What GitHub links with no syntax at all, `scheme:` and `www.`, is broken wherever it appears in prose.
function prose(text: string): string {
  return text
    .replace(/[\\[\]<&]/g, '\\$&')
    .replace(/(?<=[A-Za-z]):(?=\S)/g, `:${ZW}`) // every scheme: https://, mailto:, xmpp:, and any GitHub adds
    .replace(/(www)\./gi, `$1${ZW}.`)
    .replace(/(?<![A-Za-z0-9])@(?=[A-Za-z0-9_{-])/g, `@${ZW}`) // no pings (@user, @org/team, @all, @{id}); a@b.com stays
}

// Code renders no link, image, tag, entity or ping, so it passes through as written (an applied suggestion
// commits exactly it). Code is taken only where GitHub cannot read it otherwise; a miss leaves code escaped,
// which is ugly but never unsafe:
// - a fence opened at column 0 (inside a list or a quote GitHub pairs fences differently), closed by the
//   CommonMark rule and, if left open, closed here before Tandem's footer. If any other line looks like a
//   fence (indented, after `>` or a list marker), nothing passes through.
// - code spans paired within one line, and only when every backtick run in the prose is paired on its own
//   line (else GitHub may pair across lines) and no span holds a `|` (a table splits cells on it first).
const OPEN = /^(`{3,}|~{3,})(.*)$/
const LOOSE = /^[ \t>*+\-0-9.)]+(`{3,}|~{3,})/
const VIEWERS = /mermaid|geojson|topojson|stl|math/i // fences GitHub hands to a diagram, map, model or math viewer

function inert(text: string): string {
  const parts: { code: boolean; line: string }[] = []
  let fence: { char: string; length: number } | null = null
  let loose = false
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (fence) {
      parts.push({ code: true, line })
      const close = /^ {0,3}(`+|~+)[ \t]*$/.exec(line)
      if (close && close[1]![0] === fence.char && close[1]!.length >= fence.length) fence = null
      continue
    }
    const open = OPEN.exec(line)
    if (open && (open[1]![0] === '~' || !open[2]!.includes('`'))) {
      fence = { char: open[1]![0]!, length: open[1]!.length }
      parts.push({ code: true, line: VIEWERS.test(open[2]!) ? `${open[1]}text` : line })
      continue
    }
    if (LOOSE.test(line)) loose = true
    parts.push({ code: false, line })
  }
  if (fence) parts.push({ code: true, line: fence.char.repeat(fence.length) })
  if (loose) return parts.map((p) => prose(p.line)).join('\n')
  const lines = parts.map((p) => (p.code ? null : spans(p.line)))
  const paired = lines.every((l) => l !== undefined)
  return parts
    .map((p, i) => (p.code ? p.line : paired ? lines[i]!.map(([code, t]) => (code ? t : prose(t))).join('') : prose(p.line)))
    .join('\n')
}

// A line cut into prose and code spans; undefined when a backtick run has no partner on the line, or a span holds `|`.
function spans(line: string): [boolean, string][] | undefined {
  const runs = [...line.matchAll(/`+/g)].map((m) => ({ at: m.index, length: m[0].length }))
  const out: [boolean, string][] = []
  let from = 0
  for (let i = 0; i < runs.length; i++) {
    const j = runs.findIndex((r, k) => k > i && r.length === runs[i]!.length)
    if (j < 0) return undefined
    const end = runs[j]!.at + runs[j]!.length
    const code = line.slice(runs[i]!.at, end)
    if (code.includes('|')) return undefined
    out.push([false, line.slice(from, runs[i]!.at)], [true, code])
    from = end
    i = j
  }
  out.push([false, line.slice(from)])
  return out
}
