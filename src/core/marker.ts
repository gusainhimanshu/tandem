// Text Tandem sends to a host, made safe (docs/architecture.md, "Text Tandem sends to a host").
// Every piece of text Tandem did not build has `tandem:v1` broken, so it can never read as a marker;
// Tandem's own marker is the last line, and readMarker accepts a marker only there, in the exact form
// written here. An agent sends plain text and code as separate fields, never Markdown.

const ZW = '​' // zero-width space

const AGENT = /^\[\/\/\]: # \(tandem:v1 actor=agent name=([a-z0-9][a-z0-9._-]{0,31})\)$/
const SUMMARY = /^\[\/\/\]: # \(tandem:v1 summary head=([0-9a-f]{40}|[0-9a-f]{64}) actor=agent name=([a-z0-9][a-z0-9._-]{0,31}) data=([A-Za-z0-9_-]*)\)$/
const NAME = /^[a-z0-9][a-z0-9._-]{0,31}$/

export const breakMarkers = (text: string): string => text.replace(/(tandem:)(v1)/gi, `$1${ZW}$2`)

// A person's typed body: as typed, except that a typed marker is broken.
export function personBody(text: string): string {
  return breakMarkers(text)
}

// What an agent sends: plain text, and code only in its own fields. It is never Markdown: Tandem does not
// decide which part of agent text is code, so there is no reading of it that can differ from the host's.
export type AgentText = { text?: string; code?: string; lang?: string; suggestion?: string }
const FIELDS = ['text', 'code', 'lang', 'suggestion']
// Info strings Tandem writes besides `suggestion`. None is handed to a viewer (mermaid, geojson, stl, math).
export const LANGS = 'c cpp cs css diff go html java js json jsx kt md php py rb rs sh sql swift toml ts tsx xml yaml'

// An agent's body: its text escaped whole, its code and suggestion each in a fence built here, a visible
// line, then the marker as the last line.
export function agentBody(input: AgentText, agent: string): string {
  if (!NAME.test(agent)) throw new Error('refused: not an agent name Tandem writes')
  const given: Record<string, unknown> = typeof input === 'object' && input !== null ? { ...input } : { markdown: input }
  if (Object.keys(given).some((key) => !FIELDS.includes(key) || (given[key] !== undefined && typeof given[key] !== 'string'))) {
    throw new Error("refused: an agent's comment is { text?, code?, lang?, suggestion? }, each a string: plain text, with code in its own field, never Markdown")
  }
  const { text = '', code, lang = '', suggestion } = given as AgentText
  const parts = [
    agentProse(text).trim(),
    code === undefined ? '' : fence(LANGS.split(' ').includes(lang) ? lang : '', code),
    suggestion === undefined ? '' : fence('suggestion', suggestion)
  ].filter(Boolean)
  if (parts.length === 0) throw new Error('refused: a comment needs text')
  return `${parts.join('\n\n')}\n\nLeft by ${agent} via Tandem\n\n[//]: # (tandem:v1 actor=agent name=${agent})`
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

// Agent prose: nothing in it may ping, be fetched (image proxy), lead a click anywhere or read as a marker.
// No syntax is recognised. Every character that starts a link, image, reference, footnote, tag, autolink,
// entity, code span or fence is escaped, so it renders as itself: `[` `]` `<` `&` `\`` `~`, and `\\` so
// that an escape cannot be undone. What GitHub links with no syntax, `scheme:` and `www.`, is broken.
// `$` becomes the fullwidth sign: GitHub finds math after it has undone the escapes, so `\\$` is still math.
export function agentProse(text: string): string {
  return breakMarkers(text)
    .replace(/\$/g, '\uFF04')
    .replace(/[\\`~[\]<&]/g, '\\$&')
    .replace(/(?<=[A-Za-z]):(?=\S)/g, `:${ZW}`) // every scheme: https://, mailto:, xmpp:, and any GitHub adds
    .replace(/(www)\./gi, `$1${ZW}.`)
    .replace(/(?<![A-Za-z0-9])@(?=[A-Za-z0-9_{-])/g, `@${ZW}`) // no pings (@user, @org/team, @all, @{id}); a@b.com stays
    .replace(/#(?=\d)/g, `#${ZW}`) // no issue reference (#12, owner/repo#12): it would add an event to that issue
}

// Code, exactly as written (an applied suggestion commits it), in a fence no line of it can close: backticks,
// one longer than the longest run in the code. The caller puts it at column 0 after a blank line, and escaped
// prose opens nothing that lasts past one, so the host reads this fence where it stands.
// The code is its lines: a final newline ends the last line and adds no blank one ('x' and 'x\n' are the
// same line; '\n' is one blank line, '' is none). Line ends are sent as \n: a host reads CRLF, CR and LF
// in a body as the same line end, and a CR left next to the \n added here would merge with it and lose a line.
function fence(info: string, code: string): string {
  if (/\0|tandem:v1/i.test(code)) throw new Error('refused: code that holds a NUL character or "tandem:v1" cannot be posted unchanged')
  const lines = code.replace(/\r\n?/g, '\n')
  let longest = 2
  for (const run of lines.matchAll(/`+/g)) longest = Math.max(longest, run[0].length)
  const ticks = '`'.repeat(longest + 1)
  return `${ticks}${info}\n${lines}${lines === '' || lines.endsWith('\n') ? '' : '\n'}${ticks}`
}
