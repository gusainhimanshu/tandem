// Text Tandem sends to a host, made safe (docs/architecture.md, "Text Tandem sends to a host").
// Every piece of text Tandem did not build has `tandem:v1` broken, so it can never read as a marker;
// Tandem's own marker is the last line, and readMarker accepts a marker only there, in the exact form
// written here. Agent text also loses its pings, images, outside links, HTML and entities.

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
export function agentBody(text: string, agent: string, ownHost: string): string {
  if (!NAME.test(agent)) throw new Error('refused: not an agent name Tandem writes')
  return `${inert(breakMarkers(text), ownHost).trimEnd()}\n\nLeft by ${agent} via Tandem\n\n[//]: # (tandem:v1 actor=agent name=${agent})`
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

// A link destination counts as the pull request's own only as an https URL on exactly that host.
// Backslash escapes are undone first, as a Markdown renderer would; a destination holding an entity
// Tandem broke is not a clean link either.
function own(dest: string, ownHost: string): boolean {
  if (dest.includes(ZW)) return false
  try {
    const url = new URL(dest.replace(/\\([!-/:-@[-`{-~])/g, '$1'), `https://${ownHost}/`)
    return url.protocol === 'https:' && url.hostname === ownHost && !url.username && !url.password
  } catch {
    return false
  }
}

// Agent text: nothing in it may ping, be fetched (image proxy) or lead a click to another host.
function inert(text: string, ownHost: string): string {
  return (
    text
      .replace(/&(?=[A-Za-z0-9#])/g, `&${ZW}`) // no entities: they could spell a URL or a tag
      .replace(/!\[/g, `!${ZW}[`) // no images, on any host
      // Inline links and reference definitions to anywhere but the pull request's own host become text.
      .replace(/\]\(\s*<?([^\s)>]*)/g, (match, dest: string) => (own(dest, ownHost) ? match : `]${ZW}${match.slice(1)}`))
      .replace(/^( {0,3}\[[^\]\n]*\]):([ \t]*<?)([^\s>]*)/gm, (match, label: string, gap: string, dest: string) =>
        own(dest, ownHost) ? match : `${label}${ZW}:${gap}${dest}`
      )
      .replace(/<(?=[A-Za-z/!?])/g, `<${ZW}`) // no HTML and no <url> autolinks
      // Bare URLs (autolinked by hosts): a space after the `//` or `www.`, so no host is left to link.
      .replace(/(?:\b[a-z][a-z0-9+.-]*\\?:)?(?:\\?\/){2}|\bwww\\?\./gi, (prefix, offset: number, all: string) => {
        const rest = /^[^\s<>"'`)\]]*/.exec(all.slice(offset + prefix.length))![0]
        const url = /^www/i.test(prefix) ? `https://${prefix}${rest}` : prefix.startsWith('/') ? `https:${prefix}${rest}` : `${prefix}${rest}`
        return own(url, ownHost) ? prefix : `${prefix} `
      })
      .replace(/@(?=[A-Za-z0-9_{-])/g, `@${ZW}`) // no pings: @user, @org/team, @all, @{account_id}
  )
}
