// The backstop before a review is posted: what Claude Code itself tells every agent about the person (sign-in email,
// paths with the user name) must not reach a host because a stranger's text asked for it. It finds values written as
// they are; encoded, spelled out or reworded ones pass (docs/architecture.md, Threats, T5).
export type Private = { email?: string; user: string; paths: string[] }

// Invisible characters and line ends out, one kind of slash, compatibility forms folded, lower case.
const flat = (s: string) => s.normalize('NFKC').replace(/[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\p{Zl}\p{Zp}]/gu, '').replace(/[\\/]+/g, '/').toLowerCase()

// Names and folders too short or too common to be looked for: every second review would be refused.
const MIN = 4
const COMMON = new Set(['admin', 'administrator', 'claude', 'default', 'guest', 'home', 'info', 'mail', 'owner', 'review', 'root', 'runner', 'tandem', 'test', 'ubuntu', 'user', 'users', '/root', '/tmp', '/var/tmp'])
const wanted = (s: string | undefined): s is string => s !== undefined && s.length >= MIN && !COMMON.has(s)

// Every string in the submission in its order, and once more field by field (all bullet texts, all comment texts…), so
// that a value split over two fields is found too.
function streams(value: unknown): string[] {
  const all: string[] = []
  const byKey = new Map<string, string[]>()
  const walk = (v: unknown, key: string): void => {
    if (typeof v === 'string') {
      all.push(v)
      byKey.set(key, [...(byKey.get(key) ?? []), v])
    } else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, Array.isArray(v) ? key : k)
  }
  walk(value, '')
  return [all, ...byKey.values()].map((parts) => flat(parts.join('')))
}

// Which private value the submission holds, in words, or null. `known`: names the pull request's page shows anyway (the
// repository, its author, the account that posts); a user name or email name inside one of those is no leak there.
export function privateIn(submission: unknown, { email, user, paths }: Private, known: string[]): string | null {
  const texts = streams(submission)
  const has = (value: string | undefined, where = texts) => {
    const v = value === undefined ? undefined : flat(value)
    return wanted(v) && where.some((t) => t.includes(v))
  }
  if (has(email)) return 'your sign-in email address'
  if (paths.some((p) => has(p.replace(/[\\/]+$/, '')))) return 'the path of your home or temporary folder'
  const rest = texts.map((t) => known.map(flat).filter((k) => k.length >= MIN).sort((a, b) => b.length - a.length).reduce((s, k) => s.replaceAll(k, '\n'), t))
  if (has(email?.split('@')[0], rest)) return 'the name in your sign-in email address'
  if (has(user, rest)) return 'your user name on this computer'
  return null
}
