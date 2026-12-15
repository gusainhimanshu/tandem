// The one description of a valid Summary (docs/architecture.md, "A valid summary"). The worker refuses a
// submit that does not match it and tells the agent why; the tab draws "Nothing risky found" only for a
// summary that matches it. Whatever is not named here is not valid: a field nobody thought of is never fine.
// It imports nothing at run time, because the review tab loads it too.
import type { Bullet, Summary } from './model.ts'

// How many bullets of each topic a summary may hold. A topic that is not a key here does not exist. The required
// ones must be there exactly once: a summary that does not say what changed and how big cannot claim "nothing risky".
export const TOPIC_MAX: Record<Bullet['topic'], number> = { product: 1, recent: 1, change: 1, size: 1, risk: 3, check: 3 }
export const TOPIC_REQUIRED: readonly Bullet['topic'][] = ['change', 'size']
export const RECOMMENDATIONS: readonly Summary['recommendation'][] = ['approve', 'request_changes', 'comment']
// Counts are items, lengths are characters (UTF-16 units). A bullet is short: the brief asks for 7 that are easy to skim.
export const LIMITS = { bullets: 7, text: 240, path: 300, notRead: 50, agent: 64, headSha: 64, moreRisks: 99, marks: 4 } as const
const SAYS_SOMETHING = /[\p{L}\p{N}\p{P}\p{S}]/u // not only spaces, marks or invisible characters
// Marks stacked this high draw over the lines beside them. Format characters between marks (a zero-width joiner) do not
// break the stack on screen, so they do not break the run here.
const STACKED = new RegExp(`(?:\\p{M}\\p{Cf}*){${LIMITS.marks + 1},}`, 'u')

// A check says why a value is not valid, in words an agent can act on, or null when it is valid.
type Check = (v: unknown, at: string) => string | null
const text = (max: number): Check => (v, at) =>
  typeof v !== 'string' ? `${at} is not a string`
  : v.length > max ? `${at} is longer than ${max} characters`
  : !SAYS_SOMETHING.test(v) ? `${at} is blank`
  : STACKED.test(v) ? `${at} has more than ${LIMITS.marks} combining marks in a row`
  : null
const oneOf = (allowed: readonly string[]): Check => (v, at) => (typeof v === 'string' && allowed.includes(v) ? null : `${at} is not one of: ${allowed.join(', ')}`)
const count = (max: number): Check => (v, at) => (Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= max ? null : `${at} is not a whole number from 0 to ${max}`)
const lineNumber: Check = (v, at) => (Number.isSafeInteger(v) && (v as number) >= 1 ? null : `${at} is not a line number`)
const list = (max: number, item: Check): Check => (v, at) => {
  if (!Array.isArray(v)) return `${at} is not a list`
  if (v.length > max) return `${at} has more than ${max} items`
  for (let i = 0; i < v.length; i++) {
    const why = item(v[i], `${at}[${i}]`)
    if (why) return why
  }
  return null
}
// Exactly these fields: one missing is a reason, and so is one more. A reason never repeats a key or a value from the
// summary: it is shown to a person and sent back to the agent, so it holds Tandem's own words only.
const object = (fields: Record<string, Check>, optional: readonly string[] = []): Check => (v, at) => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return `${at || 'the summary'} is not an object`
  const o = v as Record<string, unknown>
  const name = (k: string) => (at ? `${at}.${k}` : k)
  if (Object.keys(o).some((k) => !Object.hasOwn(fields, k))) return `${at || 'the summary'} has an unknown field`
  for (const [k, check] of Object.entries(fields)) {
    if (!Object.hasOwn(o, k)) {
      if (optional.includes(k)) continue
      return `${name(k)} is missing`
    }
    const why = check(o[k], name(k))
    if (why) return why
  }
  return null
}

const bullet = object(
  { topic: oneOf(Object.keys(TOPIC_MAX)), text: text(LIMITS.text), where: object({ path: text(LIMITS.path), line: lineNumber }) },
  ['where'],
)
const shape = object({
  headSha: text(LIMITS.headSha), // which head: the caller compares it with the head it has
  agent: text(LIMITS.agent),
  bullets: list(LIMITS.bullets, bullet),
  recommendation: oneOf(RECOMMENDATIONS),
  notRead: list(LIMITS.notRead, text(LIMITS.path)),
  moreRisks: count(LIMITS.moreRisks), // required: the cap on listed risks must never drop one without a trace
})

// Why raw is not a valid Summary, or null when it is one. The first reason found, naming the field.
export function summaryProblem(raw: unknown): string | null {
  const why = shape(raw, '')
  if (why) return why
  const { bullets } = raw as Summary
  for (const [i, b] of bullets.entries()) if (b.where && b.topic !== 'risk') return `bullets[${i}].where is only for a risk`
  for (const [topic, max] of Object.entries(TOPIC_MAX)) if (bullets.filter((b) => b.topic === topic).length > max) return `bullets has more than ${max} of topic ${topic}`
  for (const topic of TOPIC_REQUIRED) if (!bullets.some((b) => b.topic === topic)) return `bullets has no ${topic} bullet`
  return null
}
