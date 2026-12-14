// The review tab against mocked worker answers, on a small fake DOM where every node the tab makes is visible.
// Its innerHTML and friends parse tags and attributes as a browser would, so if the tab ever wrote host text as
// markup, the hostile <img onerror>, <svg onload> and <script> would become elements here and unsafe() would
// list them. Nothing can run in this DOM, so the proof is structural, not "a script did not run".
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { agentBody } from '../src/core/marker.ts'
import { anchorFor, parsePointer, safeUrl, start, type Env } from './review.ts'

class FNode {
  childNodes: FNode[] = []
  parentNode: FNode | null = null
  doc: FDoc
  constructor(doc: FDoc) {
    this.doc = doc
  }
  appendChild(c: FNode) {
    c.parentNode?.removeChild(c)
    c.parentNode = this
    this.childNodes.push(c)
    return c
  }
  removeChild(c: FNode) {
    const i = this.childNodes.indexOf(c)
    if (i < 0) throw new Error('not a child')
    this.childNodes.splice(i, 1)
    c.parentNode = null
    return c
  }
  insertBefore(c: FNode, ref: FNode | null) {
    if (!ref) return this.appendChild(c)
    c.parentNode?.removeChild(c)
    c.parentNode = this
    this.childNodes.splice(this.childNodes.indexOf(ref), 0, c)
    return c
  }
  replaceChild(n: FNode, old: FNode) {
    this.insertBefore(n, old)
    return this.removeChild(old)
  }
  replaceChildren(...n: FNode[]) {
    for (const c of [...this.childNodes]) this.removeChild(c)
    for (const c of n) this.appendChild(c)
  }
  get lastChild(): FNode | null {
    return this.childNodes.at(-1) ?? null
  }
  get nextSibling(): FNode | null {
    const s = this.parentNode?.childNodes
    return s ? (s[s.indexOf(this) + 1] ?? null) : null
  }
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('')
  }
}
class FText extends FNode {
  data: string
  constructor(doc: FDoc, data: string) {
    super(doc)
    this.data = data
  }
  override get textContent() {
    return this.data
  }
}
class FEl extends FNode {
  attrs = new Map<string, string>()
  listeners: Record<string, ((e: unknown) => unknown)[]> = {}
  value = ''
  disabled = false
  tagName: string
  constructor(doc: FDoc, tagName: string) {
    super(doc)
    this.tagName = tagName
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v))
  }
  getAttribute(k: string) {
    return this.attrs.get(k) ?? null
  }
  removeAttribute(k: string) {
    this.attrs.delete(k)
  }
  addEventListener(type: string, fn: (e: unknown) => unknown) {
    ;(this.listeners[type] ??= []).push(fn)
  }
  async fire(type: string, init: Record<string, unknown> = {}) {
    const e = { type, target: this, isComposing: false, ctrlKey: false, metaKey: false, preventDefault() {}, ...init }
    await Promise.all((this.listeners[type] ?? []).map((fn) => fn(e)))
  }
  focus() {
    this.doc.activeElement = this
  }
  // A tiny tag parser: enough to turn markup into the elements and attributes a browser would make.
  set innerHTML(html: string) {
    this.replaceChildren()
    this.insertAdjacentHTML('beforeend', html)
  }
  insertAdjacentHTML(_where: string, html: string) {
    for (const part of html.split(/(<[^>]*>)/)) {
      const tag = /^<([a-z][\w-]*)([^>]*)>$/i.exec(part)
      if (tag) {
        const el = this.doc.createElement(tag[1].toLowerCase())
        for (const a of tag[2].matchAll(/([^\s=/]+)(?:=("[^"]*"|'[^']*'|[^\s>]+))?/g)) el.setAttribute(a[1].toLowerCase(), (a[2] ?? '').replace(/^["']|["']$/g, ''))
        this.appendChild(el)
      } else if (part && !part.startsWith('<')) this.appendChild(this.doc.createTextNode(part))
    }
  }
}
class FDoc {
  activeElement: FEl | null = null
  createElement(tag: string) {
    return new FEl(this, tag)
  }
  createElementNS(_ns: string, tag: string) {
    return new FEl(this, tag)
  }
  createTextNode(data: string) {
    return new FText(this, data)
  }
}

const els = (n: FNode): FEl[] => n.childNodes.flatMap((c) => (c instanceof FEl ? [c, ...els(c)] : []))
const texts = (n: FNode): string[] => n.childNodes.flatMap((c) => (c instanceof FText ? [c.data] : texts(c)))
const byClass = (n: FNode, cls: string) => els(n).filter((e) => (e.getAttribute('class') ?? '').split(' ').includes(cls))
const byTag = (n: FNode, tag: string) => els(n).filter((e) => e.tagName === tag)
const button = (n: FNode, text: string | RegExp) => {
  const b = byTag(n, 'button').find((e) => (typeof text === 'string' ? e.textContent === text : text.test(e.textContent)))
  assert.ok(b, `a button ${text}`)
  return b
}
const tick = () => new Promise((r) => setTimeout(r, 0))
const settle = async () => {
  for (let i = 0; i < 20; i++) await tick()
}

// What would let host text act: an element outside the tab's own set, an svg that is not one of our icons,
// or an attribute that runs script, loads or links. Empty means safe.
const ALLOWED = new Set(['div', 'section', 'header', 'h1', 'h2', 'h3', 'p', 'span', 'b', 'button', 'details', 'summary', 'nav', 'ul', 'li', 'article', 'table', 'tbody', 'tr', 'td', 'svg', 'path', 'form', 'label', 'textarea', 'pre'])
function unsafe(root: FNode): string[] {
  const out: string[] = []
  for (const e of els(root)) {
    if (!ALLOWED.has(e.tagName)) out.push(`<${e.tagName}>`)
    if (e.tagName === 'svg' && e.getAttribute('class') !== 'ico') out.push('an svg that is not an icon')
    for (const k of e.attrs.keys()) if (/^on|^href$|^src$|^style$|^srcdoc$/i.test(k)) out.push(`${k}= on <${e.tagName}>`)
  }
  return out
}

// Made-up data only.
const ref = { kind: 'github' as const, host: 'github.com', path: 'acme-kitchen/kettle', number: 214 }
const pointer = JSON.stringify({ v: 1, host: 'github.com', repo: 'acme-kitchen/kettle', number: 214 })
const pr = (over: Record<string, unknown> = {}) => ({
  ref,
  url: 'https://github.com/acme-kitchen/kettle/pull/214',
  title: 'Rate-limit public share links',
  body: 'Limits each share link to 60 views a minute.',
  author: 'sample-author',
  state: 'open',
  draft: false,
  fromFork: false,
  head: { sha: 'h'.repeat(40), branch: 'share-rate-limit' },
  base: { sha: 'b'.repeat(40), branch: 'main' },
  reviewers: [],
  size: { files: 1, additions: 2, deletions: 1 },
  ...over,
})
const file = { path: 'server/app.ts', status: 'modified', additions: 2, deletions: 1 }
const rows = [
  { kind: ' ', oldLine: 14, newLine: 14, text: 'app.use(helmet())' },
  { kind: '-', oldLine: 15, text: 'app.use(session(sessionOptions))' },
  { kind: '+', newLine: 15, text: "app.use('/s', rateLimitShare, shareRouter)" },
]
const comment = (id: string, login: string, body: string, agent?: string) => ({ id, login, body, createdAt: '2026-12-14T10:00:00Z', url: 'https://github.com/x', ...(agent ? { agent } : {}) })
const anchorAt = (side: 'new' | 'old', line: number, path = 'server/app.ts') => ({ path, side, ...(side === 'new' ? { newLine: line } : { oldLine: line }), headSha: 'h'.repeat(40), baseSha: 'b'.repeat(40) })

type Answers = Record<string, unknown>
async function open(answers: Answers = {}, opts: { pointer?: string } = {}) {
  const doc = new FDoc()
  const root = doc.createElement('main')
  const calls: { name: string; input: any }[] = []
  const opened: string[] = []
  const all: Answers = {
    'pr.get': { pr: pr(), files: [file], complete: true, threads: [], me: 'sample-reviewer', agentsMayApprove: false, moreComments: 0 },
    'pr.file': { rows },
    'comment.post': (input: any) => comment('c9', 'sample-reviewer', input.body),
    ...answers,
  }
  const env: Env = {
    doc: doc as unknown as Document,
    root: root as unknown as HTMLElement,
    pointer: async () => opts.pointer ?? pointer,
    request: async (name, input) => {
      calls.push({ name, input })
      const a = all[name]
      if (a instanceof Error) throw a
      return typeof a === 'function' ? a(input) : a
    },
    openExternal: async (url) => void opened.push(url),
    now: () => Date.parse('2026-12-14T12:00:00Z'),
  }
  await start(env)
  return { doc, root, calls, opened, env }
}

const HOSTILE = '<img src=x onerror="globalThis.pwned=1"><svg onload="globalThis.pwned=2"></svg><script>globalThis.pwned=3</script>[click](javascript:globalThis.pwned=4)'

test('host text stays text everywhere it reaches the page: no markup, no script attributes, no links', async () => {
  const path = `src/${HOSTILE}.ts`
  const files = [
    { ...file, path },
    { ...file, path: `failed/${HOSTILE}` },
    { ...file, path: `binary/${HOSTILE}` },
  ]
  let posts = 0
  const t = await open({
    'pr.get': {
      pr: pr({ title: HOSTILE, body: HOSTILE, author: HOSTILE, url: 'javascript:globalThis.pwned=5', head: { sha: 'h'.repeat(40), branch: HOSTILE } }),
      files,
      complete: false,
      threads: [
        { id: 't1', anchor: anchorAt('new', 15, path), outdated: false, resolved: false, comments: [comment('1', HOSTILE, HOSTILE, HOSTILE)] },
        { id: 't2', outdated: false, resolved: false, comments: [comment('2', HOSTILE, HOSTILE)] },
      ],
      me: 'sample-reviewer',
      agentsMayApprove: false,
      moreComments: 2,
    },
    'pr.file': (i: { path: string }) => {
      if (i.path.startsWith('failed/')) throw new Error(HOSTILE) // a pr.file refusal message
      if (i.path.startsWith('binary/')) return { rows: [], notShown: HOSTILE } // notShown
      return { rows: rows.map((r) => ({ ...r, text: HOSTILE })) }
    },
    // The first post is refused with host text in the reason; the second returns a comment made of host text.
    'comment.post': () => {
      if (++posts === 1) throw new Error(HOSTILE)
      return comment('c9', HOSTILE, HOSTILE)
    },
  })
  await byClass(t.root, 'line')[0].fire('click') // the box label holds the path
  assert.equal(byTag(t.root, 'label')[0].textContent, `Comment on new line 14 of ${path}`)
  byTag(t.root, 'textarea')[0].value = 'first'
  await byTag(t.root, 'form')[0].fire('submit')
  await tick()
  assert.equal(byClass(t.root, 'err')[0].textContent, `Not sent: ${HOSTILE} Your text is kept. Reload the pull request`)
  assert.deepEqual(unsafe(t.root), [], 'after the refusal')
  await byTag(t.root, 'form')[0].fire('submit')
  await tick()
  assert.equal(byTag(t.root, 'textarea').length, 0, 'the second post went through')

  assert.deepEqual(unsafe(t.root), [])
  const shown = texts(t.root)
  for (const want of [HOSTILE, path, `Agent · ${HOSTILE}`, `Could not load this file: ${HOSTILE}`, `#214`]) assert.ok(shown.includes(want), want)
  assert.equal(shown.filter((x) => x === HOSTILE).length > 8, true, 'title, body, author, branch, diff lines, notShown, comment bodies and logins')
  assert.equal(byClass(t.root, 'link').length, 0, 'a javascript: pull request URL is never a link')

  // A pr.get refusal message.
  const failed = await open({ 'pr.get': new Error(HOSTILE) })
  assert.ok(texts(failed.root).includes(HOSTILE))
  assert.deepEqual(unsafe(failed.root), [])
})

test('the checks fail when the escaping is removed', () => {
  // Writing the same host text as markup, as a tab without the rule would, is caught by unsafe().
  const doc = new FDoc()
  const root = doc.createElement('main')
  root.innerHTML = `<h1>${HOSTILE}</h1>`
  assert.deepEqual(unsafe(root), ['<img>', 'src= on <img>', 'onerror= on <img>', 'an svg that is not an icon', 'onload= on <svg>', '<script>'])
  assert.ok(!texts(root).includes(HOSTILE), 'and the text is no longer shown as typed')
})

test('the source never writes markup from a string', () => {
  const src = readFileSync(new URL('./review.ts', import.meta.url), 'utf8')
  for (const sink of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function', '.href', 'srcdoc', 'DOMParser', 'createContextualFragment'])
    assert.ok(!src.includes(sink), `review.ts uses ${sink}`)
})

test('links open only https on the pull request host', async () => {
  assert.equal(safeUrl('https://github.com/a/b/pull/1', 'github.com'), 'https://github.com/a/b/pull/1')
  for (const bad of ['http://github.com/a', 'javascript:alert(1)', 'https://github.com.evil.com/a', 'https://evil.com@github.com.evil.com/', 'https://u:p@github.com/a', 'data:text/html,<svg onload=1>', 'not a url'])
    assert.equal(safeUrl(bad, 'github.com'), null, bad)
  const t = await open({ 'pr.get': { pr: pr(), files: [file], complete: true, threads: [], me: 'me', agentsMayApprove: false, moreComments: 0 }, 'pr.file': { rows: [], notShown: 'Not shown: binary.' } })
  const links = byClass(t.root, 'link')
  assert.equal(links.length, 2, 'the header and the file not shown')
  await links[1].fire('click')
  assert.deepEqual(t.opened, ['https://github.com/acme-kitchen/kettle/pull/214'])
})

test('a click on an added, a removed and an unchanged line posts the right anchor', async () => {
  const t = await open()
  const trs = byClass(t.root, 'line')
  assert.equal(trs.length, 3)
  const expected = [
    { side: 'new', newLine: 14, oldLine: 14 },
    { side: 'old', oldLine: 15 },
    { side: 'new', newLine: 15 },
  ]
  for (const [i, tr] of trs.entries()) {
    await tr.fire('click')
    const area = byTag(t.root, 'textarea')[0]
    assert.equal(t.doc.activeElement, area, 'the box takes focus')
    area.value = `note ${i}`
    await byTag(t.root, 'form')[0].fire('submit')
    await tick()
    const post = t.calls.filter((c) => c.name === 'comment.post').at(-1)!
    assert.deepEqual(post.input, { ref, body: `note ${i}`, anchor: { path: 'server/app.ts', headSha: 'h'.repeat(40), baseSha: 'b'.repeat(40), ...expected[i] } })
    assert.equal(byTag(t.root, 'textarea').length, 0, 'the box is replaced by the comment')
    assert.ok(texts(t.root).includes(`note ${i}`))
  }
  assert.deepEqual(anchorFor(pr({ startSha: 's1' }) as never, { ...file, oldPath: 'old.ts', status: 'renamed' } as never, rows[2] as never).startSha, 's1')
})

// Sends one comment from a row and returns the anchor comment.post got.
async function postFrom(t: Awaited<ReturnType<typeof open>>, tr: FEl, text: string) {
  await tr.fire('click')
  byTag(t.root, 'textarea')[0].value = text
  await byTag(t.root, 'form')[0].fire('submit')
  await tick()
  return t.calls.filter((c) => c.name === 'comment.post').at(-1)!.input.anchor
}
const shas = { headSha: 'h'.repeat(40), baseSha: 'b'.repeat(40) }

test('a file with two hunks: a gap row between them, and the right anchor from the first and last row of each', async () => {
  const two = [
    { kind: ' ', oldLine: 1, newLine: 1, text: 'import a' },
    { kind: '+', newLine: 2, text: 'import b' },
    { kind: ' ', oldLine: 2, newLine: 3, text: '' },
    { kind: '-', oldLine: 40, text: 'old()' },
    { kind: '+', newLine: 41, text: 'new()' },
    { kind: ' ', oldLine: 41, newLine: 42, text: 'end()' },
  ]
  const t = await open({ 'pr.file': { rows: two } })
  const kinds = (byTag(t.root, 'tbody')[0].childNodes as FEl[]).map((r) => r.getAttribute('class')!.split(' ')[0])
  assert.deepEqual(kinds, ['line', 'line', 'line', 'gap', 'line', 'line', 'line'])
  const trs = byClass(t.root, 'line')
  const at = (i: number) => postFrom(t, trs[i], `on ${i}`)
  assert.deepEqual(await at(0), { path: 'server/app.ts', side: 'new', newLine: 1, oldLine: 1, ...shas })
  assert.deepEqual(await at(2), { path: 'server/app.ts', side: 'new', newLine: 3, oldLine: 2, ...shas })
  assert.deepEqual(await at(3), { path: 'server/app.ts', side: 'old', oldLine: 40, ...shas })
  assert.deepEqual(await at(5), { path: 'server/app.ts', side: 'new', newLine: 42, oldLine: 41, ...shas })
})

test('a gap row before a hunk that does not start at line 1, and between a removed-only and an added-only hunk', async () => {
  const t = await open({ 'pr.file': { rows: [{ kind: '-', oldLine: 10, text: 'a' }, { kind: '+', newLine: 30, text: 'b' }] } })
  const kinds = (byTag(t.root, 'tbody')[0].childNodes as FEl[]).map((r) => r.getAttribute('class')!.split(' ')[0])
  assert.deepEqual(kinds, ['gap', 'line', 'gap', 'line'])
})

test('a click in a renamed file posts both path and oldPath', async () => {
  const renamed = { path: 'server/limits.ts', oldPath: 'server/rateLimit.ts', status: 'renamed', additions: 1, deletions: 1 }
  const t = await open({ 'pr.get': { pr: pr(), files: [renamed], complete: true, threads: [], me: 'me', agentsMayApprove: false, moreComments: 0 } })
  assert.equal(byTag(t.root, 'h3')[0].textContent, 'server/rateLimit.ts → server/limits.ts')
  const trs = byClass(t.root, 'line')
  assert.deepEqual(await postFrom(t, trs[1], 'x'), { path: 'server/limits.ts', oldPath: 'server/rateLimit.ts', side: 'old', oldLine: 15, ...shas })
  assert.deepEqual(await postFrom(t, trs[2], 'y'), { path: 'server/limits.ts', oldPath: 'server/rateLimit.ts', side: 'new', newLine: 15, ...shas })
})

test('keyboard: one tab stop per diff, arrows move, Enter opens the box, Ctrl+Enter sends, Escape closes', async () => {
  const t = await open()
  const trs = byClass(t.root, 'line')
  assert.deepEqual(trs.map((r) => r.getAttribute('tabindex')), ['0', '-1', '-1'])
  await trs[0].fire('keydown', { key: 'ArrowDown' })
  assert.equal(t.doc.activeElement, trs[1])
  assert.deepEqual(trs.map((r) => r.getAttribute('tabindex')), ['-1', '0', '-1'])
  await trs[1].fire('keydown', { key: 'Enter' })
  const area = byTag(t.root, 'textarea')[0]
  const label = byTag(t.root, 'label')[0]
  assert.equal(label.getAttribute('for'), area.getAttribute('id'))
  assert.equal(label.textContent, 'Comment on old line 15 of server/app.ts')
  area.value = 'half a thought'
  await area.fire('keydown', { key: 'Escape' })
  assert.equal(byTag(t.root, 'textarea').length, 1, 'Escape keeps a box with text')
  area.value = ''
  await area.fire('keydown', { key: 'Escape' })
  assert.equal(byTag(t.root, 'textarea').length, 0)
  assert.equal(t.doc.activeElement, trs[1], 'focus goes back to the line')
  await trs[1].fire('keydown', { key: ' ' })
  const again = byTag(t.root, 'textarea')[0]
  again.value = 'typed'
  await again.fire('keydown', { key: 'Enter', ctrlKey: true, isComposing: true })
  assert.equal(t.calls.filter((c) => c.name === 'comment.post').length, 0, 'not while an IME is composing')
  await again.fire('keydown', { key: 'Enter', ctrlKey: true })
  await tick()
  assert.equal(t.calls.filter((c) => c.name === 'comment.post').length, 1)
  // Each line is named for a screen reader.
  assert.deepEqual(trs.map((r) => byClass(r, 'vh').map((e) => e.textContent).join()), ['unchanged line', 'removed line', 'added line'])
})

test('head moved: the comment is refused with the reason, and the text is kept', async () => {
  const t = await open({ 'comment.post': new Error('refused: the pull request has new commits since this tab opened.') })
  await byClass(t.root, 'line')[2].fire('click')
  const area = byTag(t.root, 'textarea')[0]
  area.value = 'please add a TTL'
  await byTag(t.root, 'form')[0].fire('submit')
  await tick()
  const err = byClass(t.root, 'err')[0]
  assert.equal(err.getAttribute('role'), 'alert')
  assert.match(err.textContent, /new commits since this tab opened/)
  assert.equal(byTag(t.root, 'textarea')[0].value, 'please add a TTL')
  assert.ok(button(t.root, 'Reload the pull request'))
})

test('threads: agent band, your bubble, unknown for an unmarked other, under their lines; marker hidden', async () => {
  const t = await open({
    'pr.get': {
      pr: pr(),
      files: [file],
      complete: true,
      threads: [
        { id: 'a', anchor: anchorAt('new', 15), outdated: false, resolved: false, comments: [comment('1', 'sample-reviewer', 'Set an expiry.\n[//]: # (tandem:v1 actor=agent name=claude)', 'Claude Code')] },
        { id: 'b', anchor: anchorAt('old', 15), outdated: false, resolved: false, comments: [comment('2', 'sample-reviewer', 'Mine.'), comment('3', 'another-person', 'Theirs.')] },
        { id: 'c', anchor: anchorAt('new', 99), outdated: true, resolved: false, comments: [comment('4', 'another-person', 'Old one.')] },
      ],
      me: 'sample-reviewer',
      agentsMayApprove: false,
      moreComments: 3,
    },
  })
  const body = byTag(t.root, 'tbody')[0].childNodes as FEl[]
  const kinds = body.map((r) => r.getAttribute('class')?.trim())
  assert.deepEqual(kinds, ['gap', 'line', 'line del', 'cm', 'line add', 'cm'])
  assert.deepEqual(byClass(body[3], 'who').map((w) => w.textContent), ['sample-revieweryou · 2 hours ago', 'another-personunknown · 2 hours ago'])
  assert.equal(byClass(body[5], 'band')[0].textContent, 'Agent · Claude Code2 hours ago')
  assert.ok(!texts(t.root).some((s) => s.includes('tandem:v1')), 'the marker line is not shown')
  assert.ok(texts(byClass(t.root, 'loose')[0]).includes('Old one.'), 'an outdated thread is listed apart')
  assert.ok(texts(t.root).includes('3 more comments not shown.'))
})

test('states: bad pointer, load error with retry, no files, file not shown, unknown comment count', async () => {
  let t = await open({}, { pointer: '{"v":1,"host":"github.com/../x","repo":"a/b","number":1}' })
  assert.equal(byTag(t.root, 'h1')[0].textContent, 'Not a Tandem review')
  assert.equal(t.calls.length, 0)
  assert.equal(parsePointer('{"v":1,"host":"gitlab.example.com","repo":"g/p","number":3}')?.kind, 'gitlab')

  t = await open({ 'pr.get': new Error('github.com answered 502.') })
  assert.equal(byTag(t.root, 'h1')[0].textContent, 'Could not load the pull request')
  assert.ok(texts(t.root).includes('github.com answered 502.'))
  assert.ok(button(t.root, 'Try again'))

  t = await open({ 'pr.get': { pr: pr(), files: [], complete: true, threads: [], me: 'me', agentsMayApprove: false, moreComments: null } })
  assert.ok(texts(t.root).includes('No changed files'))
  assert.ok(texts(t.root).includes('More comments not shown.'))

  t = await open({ 'pr.file': { rows: [], notShown: 'Not shown: the host sent no diff for this file.' } })
  assert.ok(texts(t.root).includes('Not shown: the host sent no diff for this file.'))
  assert.ok(texts(byTag(t.root, 'nav')[0]).includes('not shown'))
  assert.equal(byTag(t.root, 'table').length, 0)
})

test('a refused comment survives Reload: every draft comes back on its line, or apart when its line is gone', async () => {
  const two = { ...file, path: 'server/redis.ts' }
  let gets = 0
  const before = { pr: pr(), files: [file, two], complete: true, threads: [], me: 'me', agentsMayApprove: false, moreComments: 0 }
  const t = await open({
    'pr.get': () => (++gets === 2 ? Promise.reject(new Error('github.com answered 502.')) : before),
    // After the reload, the removed line 15 of redis.ts is no longer in its diff.
    'pr.file': (i: { path: string }) => ({ rows: gets > 1 && i.path === 'server/redis.ts' ? rows.filter((r) => r.kind !== '-') : rows }),
    'comment.post': new Error('refused: the pull request changed since it was read. Read it again.'),
  })
  const trs = byClass(t.root, 'line')
  await trs[2].fire('click') // app.ts, new line 15
  byTag(t.root, 'textarea')[0].value = 'please add a TTL'
  await byTag(t.root, 'form')[0].fire('submit')
  await tick()
  await trs[4].fire('click') // redis.ts, old line 15
  byTag(t.root, 'textarea')[1].value = 'why remove this?'
  await trs[0].fire('click') // an empty box: nothing to keep
  assert.equal(byTag(t.root, 'textarea').length, 3)

  // Reload, and the reload itself fails: the drafts stay on screen, as text that can be copied.
  await button(t.root, 'Reload the pull request').fire('click')
  await settle()
  assert.ok(texts(t.root).includes('Could not load the pull request'))
  assert.deepEqual(byTag(t.root, 'textarea').map((a) => a.value), ['please add a TTL', 'why remove this?'])

  // Try again: the first draft is back in a box on its line, ready to send; the second is listed apart.
  await button(t.root, 'Try again').fire('click')
  await settle()
  const app = byTag(t.root, 'article')[0]
  const box = byTag(app, 'textarea')
  assert.equal(box.length, 1)
  assert.equal(box[0].value, 'please add a TTL')
  assert.equal(byTag(app, 'label')[0].textContent, 'Comment on new line 15 of server/app.ts')
  const loose = byClass(t.root, 'loose').find((s) => s.getAttribute('aria-labelledby') === 'loose-h')!
  assert.equal(loose.getAttribute('hidden'), null)
  assert.equal(byTag(loose, 'textarea')[0].value, 'why remove this?')
  assert.match(byTag(loose, 'label')[0].textContent, /old line 15 of server\/redis\.ts, not sent: that line is not in the diff now/)
})

test('a reload stops the run before it: no more pr.file calls from the first loop', async () => {
  const doc = new FDoc()
  const root = doc.createElement('main')
  const calls: string[] = []
  const waiting: (() => void)[] = []
  const env: Env = {
    doc: doc as unknown as Document,
    root: root as unknown as HTMLElement,
    pointer: async () => pointer,
    request: async (name, input) => {
      if (name === 'pr.get') return { pr: pr(), files: [file, { ...file, path: 'b.ts' }, { ...file, path: 'c.ts' }], complete: true, threads: [], me: 'me', agentsMayApprove: false, moreComments: 0 }
      calls.push((input as { path: string }).path)
      await new Promise<void>((r) => waiting.push(r))
      return { rows }
    },
    openExternal: async () => {},
  }
  const first = start(env)
  await settle()
  assert.deepEqual(calls, ['server/app.ts'], 'the first run waits on its first file')
  const second = start(env)
  await settle()
  while (waiting.length) {
    waiting.shift()!()
    await settle()
  }
  await Promise.all([first, second])
  assert.deepEqual(calls, ['server/app.ts', 'server/app.ts', 'b.ts', 'c.ts'], 'the first run made no call after the second began')
  assert.equal(byTag(root, 'article').length, 3)
  assert.equal(byTag(root, 'table').length, 3, 'only the current run drew the diffs')
})

test('a click on a row moves the one tab stop to it', async () => {
  const t = await open()
  const trs = byClass(t.root, 'line')
  await trs[2].fire('click')
  assert.deepEqual(trs.map((r) => r.getAttribute('tabindex')), ['-1', '-1', '0'])
})

test('an agent comment as Tandem posts it: its text and its suggestion shown exactly, as text, in the teal band', async () => {
  const suggestion = '  const count = await redis.incr(key)\n  if (count === 1) await redis.expire(key, 120)'
  const body = agentBody({ text: 'Set an expiry [now] <b>after</b> the `incr` & keep ~60s.', suggestion }, 'claude')
  const t = await open({
    'pr.get': { pr: pr(), files: [file], complete: true, threads: [{ id: 'a', anchor: anchorAt('new', 15), outdated: false, resolved: false, comments: [comment('1', 'me', body, 'claude')] }], me: 'me', agentsMayApprove: false, moreComments: 0 },
  })
  const band = byClass(t.root, 'agent')[0]
  assert.equal(byClass(band, 'band')[0].textContent, 'Agent · claude2 hours ago')
  const shown = texts(band)
  assert.ok(shown.includes('Set an expiry [now] <b>after</b> the `incr` & keep ~60s.'), shown.join('|'))
  assert.equal(byTag(band, 'pre')[0].textContent, suggestion)
  assert.ok(shown.includes('Suggested change'))
  assert.ok(!shown.some((x) => x.includes('tandem:v1') || x.startsWith('```')))
  assert.deepEqual(unsafe(t.root), [])
})
