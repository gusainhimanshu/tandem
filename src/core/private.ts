// The backstop before a review is posted: what Claude Code itself tells every agent about the person (sign-in email,
// paths with the user name) must not reach a host because a stranger's text asked for it. It finds values written as
// they are; encoded, spelled out, spaced or reworded ones pass (docs/architecture.md, Threats, T5).
export type Private = { email?: string; user: string; paths: [kind: string, path: string][] }
// What the pull request itself shows: names (its repository, its author, the account that posts) and texts.
export type Shown = { names: string[]; texts: string[] }

// Compatibility forms folded, line ends as \n, other invisible characters out, lower case.
const clean = (s: string) =>
  s.normalize('NFKC').replace(/[\r\n\t\p{Zl}\p{Zp}]+/gu, '\n').replace(/[\p{Default_Ignorable_Code_Point}\p{Cf}]|(?!\n)\p{Cc}/gu, '').replace(/%40/g, '@').toLowerCase()
const oneLine = (s: string) => s.replaceAll('\n', '')
const slashes = (s: string) => oneLine(s).replace(/[\\/]+/g, '/')

// Starts only where a word starts, so that a long line from a stranger costs one pass.
const EMAIL = /(?<![a-z0-9._%+'-])[a-z0-9._%+'-]+@(?:[a-z0-9-]+\.)+[a-z]{2,}/g
// An address as found, without a quote, plus or minus in front of it (a diff line starts with + or -).
const bare = (address: string) => address.replace(/^[^a-z0-9]+/, '')
// Addresses that are never anyone's private value: git@<host>, the documentation domains, the hosts' no-reply addresses.
const PUBLIC = /^git@|@(?:[a-z0-9-]+\.)*(?:example\.(?:com|org|net)|users\.noreply\.github\.com|noreply\.gitlab\.com)$|^noreply@(?:github\.com|gitlab\.com|bitbucket\.org)$/
// The person's own sign-in address is never ignored, wherever it is.
const ignored = (address: string, known: Set<string>, own?: string) => known.has(bare(address)) || (PUBLIC.test(bare(address)) && bare(address) !== own)
// Fixed words of a submission (a bullet's topic, a comment's side, the recommendation): never part of an address, so
// they are not joined to the text around them ("risk" + "@app.route has no auth check" is no address).
const FIXED = new Set(['topic', 'side', 'recommendation', 'lang'])

// Names and folders too short or too common to be looked for: every second review would be held.
const MIN = 4
const COMMON = new Set(
  ('admin administrator build case claude code data default file grant guest home info local long mail main mark name node owner page public review root runner system tandem test ubuntu user users will work ' +
    '/root /tmp /var/tmp').split(' ')
)
const wanted = (s: string | undefined): s is string => s !== undefined && s.length >= MIN && !COMMON.has(s)
const word = (s: string) => new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}(?![\\p{L}\\p{M}\\p{N}])`, 'u')

// Each string of the submission, then all of them joined in their order, then joined field by field (all bullet texts,
// all comment texts…), so that a value split over two fields is found too. The addresses the pull request shows are out.
function pieces(value: unknown, known: Set<string>, own?: string): string[] {
  const all: string[] = []
  const byKey = new Map<string, string[]>()
  const walk = (v: unknown, key: string): void => {
    if (typeof v === 'string') {
      if (FIXED.has(key)) return
      const text = clean(v).replace(EMAIL, (address) => (ignored(address, known, own) ? ' ' : address))
      // Code that starts with a decorator (@app.route) is no second half of an address.
      const part = (key === 'code' || key === 'suggestion') && text.startsWith('@') ? `\n${text}` : text
      all.push(part)
      byKey.set(key, [...(byKey.get(key) ?? []), part])
    } else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, Array.isArray(v) ? key : k)
  }
  walk(value, '')
  return [...all, all.join(''), ...[...byKey.values()].map((parts) => parts.join(''))]
}

// Which kind of private value the submission holds, in words, or null.
export function privateIn(submission: unknown, { email, user, paths }: Private, shown: Shown): string | null {
  const addresses = new Set(shown.texts.flatMap((t) => (clean(t).match(EMAIL) ?? []).map(bare)))
  const own = email === undefined ? undefined : clean(email)
  const texts = pieces(submission, addresses, own)
  if (own && !addresses.has(own)) {
    if (texts.some((t) => oneLine(t).includes(own))) return 'your sign-in email address'
  }
  if (texts.some((t) => (t.match(EMAIL) ?? []).some((a) => !ignored(a, addresses, own)))) return 'an email address that the pull request does not show'
  for (const [kind, path] of paths) {
    const p = slashes(clean(path)).replace(/\/$/, '')
    if (wanted(p) && texts.some((t) => slashes(t).includes(p))) return kind
  }
  // A name inside one the page shows (the repository's, an account's) is no leak there.
  const names = shown.names.map(clean).filter((n) => n.length >= MIN).sort((a, b) => b.length - a.length)
  const rest = texts.map((t) => names.reduce((s, n) => s.replaceAll(n, 'x'), t))
  const says = (name: string | undefined) => wanted(name) && rest.some((t) => word(name).test(t) || word(name).test(oneLine(t)))
  if (own && !addresses.has(own) && says(own.split('@')[0])) return 'the name in your sign-in email address'
  return says(clean(user)) ? 'your user name on this computer' : null
}
