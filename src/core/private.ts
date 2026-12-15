// The backstop before a review is posted: what Claude Code itself tells every agent about the person (sign-in email,
// paths with the user name) must not reach a host because a stranger's text asked for it. It finds values written as
// they are; encoded, spelled out, spaced or reworded ones pass (docs/architecture.md, Threats, T5).
export type Private = { email?: string; user: string; paths: [kind: string, path: string][] }
// What the pull request itself shows: names (its repository, its author, the account that posts) and texts.
export type Shown = { names: string[]; texts: string[]; hosts?: string[] } // hosts: the git hosts Tandem is set up for

// Compatibility forms folded, line ends as \n, other invisible characters out, lower case.
const clean = (s: string) =>
  s.normalize('NFKC').replace(/[\r\n\t\p{Zl}\p{Zp}]+/gu, '\n').replace(/[\p{Default_Ignorable_Code_Point}\p{Cf}]|(?!\n)\p{Cc}/gu, '').replace(/%40/g, '@').toLowerCase()
const oneLine = (s: string) => s.replaceAll('\n', '')
const slashes = (s: string) => oneLine(s).replace(/[\\/]+/g, '/')

// Starts only where a word starts, so that a long line from a stranger costs one pass. An address stands as one: "@"
// that begins a word (@app.route after a space, a bracket or a line start) has no local part and is none.
const EMAIL = /(?<![a-z0-9._%+'-])[a-z0-9._%+'-]+@(?:[a-z0-9-]+\.)+[a-z]{2,}/g
// An address as found, without a quote, plus or minus in front of it (a diff line starts with + or -).
const bare = (address: string) => address.replace(/^[^a-z0-9]+/, '')
const DOCS = new Set(['example.com', 'example.org', 'example.net'])
// Only for the rule on addresses the pull request does not show, and each exact: git@ one of Tandem's hosts, followed by
// nothing but ":" or "/"; a documentation domain itself, no subdomain; a host's no-reply address in its documented form,
// for a login the pull request shows. The person's own values are checked before this, on text nothing was taken from.
function exempt(address: string, after: string, hosts: Set<string>, logins: Set<string>): boolean {
  const [local, domain] = bare(address).split('@') as [string, string]
  if (local === 'git') return hosts.has(domain) && (after === '' || after === ':' || after === '/' || /[\s.)\]>"'`,;]/.test(after))
  if (DOCS.has(domain)) return true
  const login = domain === 'users.noreply.github.com' ? /^(?:\d+\+)?([a-z0-9-]+)$/.exec(local)?.[1] : domain === 'users.noreply.gitlab.com' ? /^\d+-([a-z0-9._-]+)$/.exec(local)?.[1] : undefined
  return login !== undefined && logins.has(login)
}

// Names and folders too short or too common to be looked for: every second review would be held.
const MIN = 4
const COMMON = new Set(
  ('admin administrator build case claude code data default file grant guest home info local long mail main mark name node owner page public review root runner system tandem test ubuntu user users will work ' +
    '/root /tmp /var/tmp').split(' ')
)
const wanted = (s: string | undefined): s is string => s !== undefined && s.length >= MIN && !COMMON.has(s)
const word = (s: string) => new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}(?![\\p{L}\\p{M}\\p{N}])`, 'u')

// Each string of the submission, then all of them joined in their order, then joined field by field (all bullet texts,
// all comment texts…), so that a value split over two fields is found too. Fields are joined by a line break, which no
// address crosses; the checks for the person's own values also read the text with line breaks taken out. Only the
// addresses the pull request shows are out.
function pieces(value: unknown, known: Set<string>): string[] {
  const all: string[] = []
  const byKey = new Map<string, string[]>()
  const walk = (v: unknown, key: string): void => {
    if (typeof v === 'string') {
      const text = clean(v).replace(EMAIL, (address) => (known.has(bare(address)) ? ' ' : address))
      all.push(text)
      byKey.set(key, [...(byKey.get(key) ?? []), text])
    } else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, Array.isArray(v) ? key : k)
  }
  walk(value, '')
  return [...all, all.join('\n'), ...[...byKey.values()].map((parts) => parts.join('\n'))]
}

// Which kind of private value the submission holds, in words, or null.
export function privateIn(submission: unknown, { email, user, paths }: Private, shown: Shown): string | null {
  const addresses = new Set(shown.texts.flatMap((t) => (clean(t).match(EMAIL) ?? []).map(bare)))
  const own = email === undefined ? undefined : clean(email)
  const texts = pieces(submission, addresses)
  // First the person's own values, on the whole submission: no exemption applies to these.
  if (own && !addresses.has(own)) {
    if (texts.some((t) => oneLine(t).includes(own))) return 'your sign-in email address'
  }
  for (const [kind, path] of paths) {
    const p = slashes(clean(path)).replace(/\/$/, '')
    if (wanted(p) && texts.some((t) => slashes(t).includes(p))) return kind
  }
  // A name inside one the page shows (the repository's, an account's) is no leak there.
  const names = shown.names.map(clean).filter((n) => n.length >= MIN).sort((a, b) => b.length - a.length)
  const rest = texts.map((t) => names.reduce((s, n) => s.replaceAll(n, 'x'), t))
  const says = (name: string | undefined) => wanted(name) && rest.some((t) => word(name).test(t) || word(name).test(oneLine(t)))
  if (own && !addresses.has(own) && says(own.split('@')[0])) return 'the name in your sign-in email address'
  if (says(clean(user))) return 'your user name on this computer'
  // Then any other address the pull request does not show, where the exact exemptions apply.
  const hosts = new Set((shown.hosts ?? []).map(clean))
  const logins = new Set(shown.names.flatMap((n) => clean(n).split('/')))
  for (const t of texts)
    for (const m of t.matchAll(EMAIL))
      if (!exempt(m[0], t.charAt(m.index + m[0].length), hosts, logins)) return 'an email address that the pull request does not show'
  return null
}
