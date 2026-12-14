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
// escaped, so it renders as itself: `[` and `]` (links, images, references, footnotes), `<` (tags and
// <url> autolinks), `&` (entities that could spell either) and `\` (so an escape cannot be undone).
// What GitHub links with no syntax at all, `scheme:` and `www.`, is broken wherever it appears.
function inert(text: string): string {
  return text
    .replace(/[\\[\]<&]/g, '\\$&')
    .replace(/(?<=[A-Za-z]):(?=\S)/g, `:${ZW}`) // every scheme: https://, mailto:, xmpp:, and any GitHub adds
    .replace(/(www)\./gi, `$1${ZW}.`)
    .replace(/(?<![A-Za-z0-9])@(?=[A-Za-z0-9_{-])/g, `@${ZW}`) // no pings (@user, @org/team, @all, @{id}); a@b.com stays
}
