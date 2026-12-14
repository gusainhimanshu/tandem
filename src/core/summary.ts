// The one description of a valid Summary (docs/architecture.md, "A valid summary"). The worker refuses a
// submit that does not match it and tells the agent why; the tab draws "Nothing risky found" only for a
// summary that matches it. Whatever is not named here is not valid: a field nobody thought of is never fine.
// It imports nothing at run time, because the review tab loads it too.
import type { Bullet, Summary } from './model.ts'

// How many bullets of each topic a summary may hold. A topic that is not a key here does not exist.
export const TOPIC_MAX: Record<Bullet['topic'], number> = { product: 1, recent: 1, change: 1, size: 1, risk: 3, check: 3 }
export const RECOMMENDATIONS: readonly Summary['recommendation'][] = ['approve', 'request_changes', 'comment']
// Counts are items, lengths are characters (UTF-16 units). Small enough that a summary fits in one host comment.
export const LIMITS = { bullets: 7, text: 500, path: 300, notRead: 50, agent: 64, headSha: 64, moreRisks: 99 } as const

// A check says why a value is not valid, in words an agent can act on, or null when it is valid.
type Check = (v: unknown, at: string) => string | null
const text = (max: number): Check => (v, at) =>
  typeof v !== 'string' ? `${at} is not a string` : v === '' ? `${at} is empty` : v.length > max ? `${at} is longer than ${max} characters` : null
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
// Exactly these fields: one missing is a reason, and so is one more.
const object = (fields: Record<string, Check>, optional: readonly string[] = []): Check => (v, at) => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return `${at || 'the summary'} is not an object`
  const o = v as Record<string, unknown>
  const name = (k: string) => (at ? `${at}.${k}` : k)
  for (const k of Object.keys(o)) if (!Object.hasOwn(fields, k)) return `${name(k.slice(0, 40))} is not a field of ${at || 'a summary'}`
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
  return null
}
