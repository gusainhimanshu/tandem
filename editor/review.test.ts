// The review tab against mocked worker answers, on a small fake DOM: it has no HTML parser at all,
// so any attempt to write markup (innerHTML and friends) throws, and every node the tab makes is visible.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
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
  set innerHTML(_: string) {
    throw new Error('innerHTML used')
  }
  set outerHTML(_: string) {
    throw new Error('outerHTML used')
  }
  insertAdjacentHTML() {
    throw new Error('insertAdjacentHTML used')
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
  return { doc, root, calls, opened }
}

const HOSTILE = '<img src=x onerror="globalThis.pwned=1"><svg onload="globalThis.pwned=2"></svg><script>globalThis.pwned=3</script>[click](javascript:globalThis.pwned=4)'

test('host text in title, body, path, diff line, logins and comments stays text: nothing runs, no markup, no links', async () => {
  const path = `src/${HOSTILE}.ts`
  const t = await open({
    'pr.get': {
      pr: pr({ title: HOSTILE, body: HOSTILE, author: HOSTILE, url: 'javascript:globalThis.pwned=5', head: { sha: 'h'.repeat(40), branch: HOSTILE } }),
      files: [{ ...file, path }],
      complete: false,
      threads: [
        { id: 't1', anchor: anchorAt('new', 15, path), outdated: false, resolved: false, comments: [comment('1', HOSTILE, HOSTILE, HOSTILE)] },
        { id: 't2', outdated: false, resolved: false, comments: [comment('2', HOSTILE, HOSTILE)] },
      ],
      me: 'sample-reviewer',
      agentsMayApprove: false,
      moreComments: 2,
    },
    'pr.file': { rows: rows.map((r) => ({ ...r, text: HOSTILE })) },
  })
  assert.equal((globalThis as { pwned?: unknown }).pwned, undefined)
  const all = els(t.root)
  const allowed = new Set(['div', 'section', 'header', 'h1', 'h2', 'h3', 'p', 'span', 'b', 'button', 'details', 'summary', 'nav', 'ul', 'li', 'article', 'table', 'tbody', 'tr', 'td', 'svg', 'path'])
  assert.deepEqual([...new Set(all.map((e) => e.tagName))].filter((tag) => !allowed.has(tag)), [])
  for (const svg of byTag(t.root, 'svg')) assert.equal(svg.getAttribute('class'), 'ico', 'every svg is one of our icons')
  for (const e of all) for (const k of e.attrs.keys()) assert.ok(!/^on|^href$|^src$|^style$/i.test(k), `no ${k} attribute`)
  // The hostile text is shown, as text, in each place.
  const shown = texts(t.root)
  assert.ok(shown.includes(HOSTILE), 'title, diff line and bodies')
  assert.ok(shown.some((s) => s.includes(`#214`)))
  assert.ok(shown.includes(path), 'the path')
  assert.ok(shown.includes(`Agent · ${HOSTILE}`), 'the agent name')
  // A javascript: pull request URL is never offered as a link.
  assert.equal(byClass(t.root, 'link').length, 0)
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
  assert.deepEqual(kinds, ['line', 'line del', 'cm', 'line add', 'cm'])
  assert.deepEqual(byClass(body[2], 'who').map((w) => w.textContent), ['sample-revieweryou · 2 hours ago', 'another-personunknown · 2 hours ago'])
  assert.equal(byClass(body[4], 'band')[0].textContent, 'Agent · Claude Code2 hours ago')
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
