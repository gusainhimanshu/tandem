import { afterEach, assert, mockHost, mount, test, type TestPanel, type TreeSnapshot } from 'orca/testing'
import * as panelModule from './panel.tsx'

const TOKEN = 'made-up-token-0123456789'
const repo = { kind: 'github' as const, host: 'github.com', path: 'acme-kitchen/kettle' }
const pr = (number: number, title: string, review?: unknown) => ({ ref: { ...repo, number }, title, updatedAt: 0, ...(review ? { review } : {}) })
const list = { mine: [], waiting: [pr(214, 'Rate-limit public share links')], nextCheckAt: 0 }
// As the real auth.status answers: the three built-in hosts always.
type Source = 'cli' | 'token' | 'none'
const hosts = (github: { source?: Source; login?: string; problem?: string; tokenStored?: boolean } = {}) => ({
  hosts: [
    { host: 'github.com', kind: 'github' as const, source: 'none' as Source, needed: true, tokenStored: github.source === 'token', ...github },
    { host: 'gitlab.com', kind: 'gitlab' as const, source: 'none' as Source, needed: false, tokenStored: false },
    { host: 'bitbucket.org', kind: 'bitbucket' as const, source: 'none' as Source, needed: false, tokenStored: false },
  ],
})
const signedOut = hosts()
const signedIn = hosts({ source: 'cli', login: 'sample-reviewer' })

let panel: TestPanel | undefined
afterEach(() => panel?.unmount())

type Call = { name: string; input?: unknown }
// Each answer is a value, an Error to throw, or a function of the call's number.
function host(answers: Record<string, unknown>, calls: Call[]) {
  const counts: Record<string, number> = {}
  const log = (name: string, answer: unknown) => (input?: unknown) => {
    calls.push({ name, input })
    counts[name] = (counts[name] ?? 0) + 1
    if (answer instanceof Error) throw answer
    return typeof answer === 'function' ? answer(counts[name]) : answer
  }
  const all: Record<string, unknown> = { 'auth.status': signedOut, 'prs.list': list, ...answers }
  return mockHost({ requests: Object.fromEntries(Object.entries(all).map(([k, v]) => [k, log(k, v)])) as never })
}
const sent = (calls: Call[], name: string) => calls.filter((c) => c.name === name).map((c) => c.input)
const later = <T,>(ms: number, value: T) => new Promise<T>((r) => setTimeout(() => r(value), ms))

test('before any answer both parts show a loading placeholder', async () => {
  // The component alone, without setup: nothing is requested, so the first draw stays.
  panel = await mount(panelModule.default)
  assert.deepEqual(panel.summary(), ['Skeleton "Loading pull requests"', 'Skeleton "Loading sign-in state"'])
})

test('the token field is a password input, sent once, then cleared and kept nowhere', async () => {
  const calls: Call[] = []
  panel = await mount(panelModule, { host: host({ 'auth.setToken': { ok: true } }, calls) })
  const field = panel.find({ label: 'Access token' })
  assert.equal((field?.props as { type?: string }).type, 'password')
  await panel.type({ label: 'Access token' }, TOKEN)
  await panel.press({ role: 'button', text: 'Connect' })
  assert.deepEqual(sent(calls, 'auth.setToken'), [{ host: 'github.com', kind: 'github', token: TOKEN }])
  assert.equal(panel.valueOf({ label: 'Access token' }), '')
  const kept = JSON.stringify([panel.persisted, panel.host.data(), panel.tree()])
  assert.ok(!kept.includes(TOKEN), 'the token stays in no panel state, storage or drawn tree')
  assert.deepEqual(panel.refusals, [])
})

test('a refused token is cleared too, and its error never echoes it', async () => {
  const calls: Call[] = []
  panel = await mount(panelModule, { host: host({ 'auth.setToken': new Error(`bad token ${TOKEN}`) }, calls) })
  await panel.type({ label: 'Access token' }, TOKEN, { submit: true })
  assert.equal(panel.valueOf({ label: 'Access token' }), '')
  assert.ok(!JSON.stringify(panel.tree()).includes(TOKEN))
  assert.ok(panel.find({ text: /bad token/ }))
})

test('Bitbucket: after a Connect, taken or refused, no text on screen holds the token, or the account id that looks like one', async () => {
  const ID = '712020:00000000-0000-4000-8000-000000000001'
  const EMAIL = 'a@fixture.test'
  for (const [answer, row] of [[{ ok: true }, 'Signed in with a token'], [new Error(`refused ${TOKEN}`), 'Not signed in. Press to connect.']] as const) {
    const taken = !(answer instanceof Error)
    const bitbucket = { host: 'bitbucket.org', kind: 'bitbucket' as const, needed: true, ...(taken ? { source: 'token' as Source, tokenStored: true, login: ID } : { source: 'none' as Source, tokenStored: false }) }
    const after = { hosts: [...signedOut.hosts.slice(0, 2), bitbucket] }
    const calls: Call[] = []
    panel = await mount(panelModule, { host: host({ 'auth.setToken': answer, 'auth.status': (n: number) => (n === 1 && taken ? signedOut : after) }, calls) })
    await panel.select({ label: 'Host kind' }, 'bitbucket')
    assert.equal((panel.find({ label: 'API token' })?.props as { type?: string }).type, 'password')
    await panel.type({ label: 'Atlassian account email' }, EMAIL)
    await panel.type({ label: 'API token' }, TOKEN)
    await panel.press({ role: 'button', text: 'Connect' })
    await panel.settled()
    assert.deepEqual(sent(calls, 'auth.setToken'), [{ host: 'bitbucket.org', kind: 'bitbucket', token: TOKEN, email: EMAIL }])
    const screen = JSON.stringify([panel.tree(), panel.persisted, panel.host.data()])
    for (const secret of [TOKEN, ID, Buffer.from(`${EMAIL}:${TOKEN}`).toString('base64')]) assert.ok(!screen.includes(secret), secret)
    assert.ok(screen.includes(`"${row}"`), row)
    await panel.unmount()
  }
})

test('GitLab: a token sign-in shows no name: a project token signs in as a bot whose name looks like a token; a glab sign-in is named', async () => {
  const BOT = 'project_4242_bot_0f1e2d3c4b5a69788796a5b4c3d2e1f0'
  const screen = async (source: Source, login: string) => {
    const gitlab = { host: 'gitlab.com', kind: 'gitlab' as const, needed: true, source, tokenStored: source === 'token', login }
    panel = await mount(panelModule, { host: host({ 'auth.status': { hosts: [signedOut.hosts[0]!, gitlab, signedOut.hosts[2]!] } }, []) })
    await panel.settled()
    const shown = JSON.stringify(panel.tree())
    await panel.unmount()
    return shown
  }
  const token = await screen('token', BOT)
  assert.ok(!token.includes(BOT))
  assert.ok(token.includes('"Signed in with a token"'))
  assert.ok((await screen('cli', 'alice-fixture')).includes('Signed in with glab as alice-fixture'))
})

test('a token typed for one host is cleared when the host kind or host changes, and never sent elsewhere', async () => {
  const calls: Call[] = []
  panel = await mount(panelModule, { host: host({ 'auth.setToken': { ok: true }, 'hosts.add': { host: 'gitlab.example.com', added: true } }, calls) })
  await panel.type({ label: 'Access token' }, TOKEN)
  await panel.select({ label: 'Host kind' }, 'gitlab')
  assert.equal(panel.valueOf({ label: 'Access token' }), '')
  await panel.press({ role: 'button', text: 'Connect' }) // GitLab with no token: glab may sign in; nothing typed is sent
  assert.deepEqual(sent(calls, 'auth.setToken'), [])
  await panel.type({ label: 'Access token' }, TOKEN)
  await panel.type({ label: 'GitLab address' }, 'gitlab.example.com', { replace: true })
  assert.equal(panel.valueOf({ label: 'Access token' }), '')
  assert.deepEqual(sent(calls, 'auth.setToken'), [])
})

test('a GitLab address typed as a URL matches a known host and is not added again', async () => {
  const calls: Call[] = []
  panel = await mount(panelModule, { host: host({ 'auth.setToken': { ok: true } }, calls) })
  await panel.select({ label: 'Host kind' }, 'gitlab')
  await panel.type({ label: 'GitLab address' }, 'https://GitLab.com/', { replace: true })
  await panel.type({ label: 'Access token' }, TOKEN, { submit: true })
  assert.deepEqual(sent(calls, 'hosts.add'), [])
  assert.deepEqual(sent(calls, 'auth.setToken'), [{ host: 'gitlab.com', kind: 'gitlab', token: TOKEN }])
})

test('a blank token and a missing Bitbucket email are refused beside their fields; a padded token is trimmed', async () => {
  const calls: Call[] = []
  panel = await mount(panelModule, { host: host({ 'auth.setToken': { ok: true } }, calls) })
  await panel.type({ label: 'Access token' }, '  \n\t ', { submit: true })
  assert.ok(panel.find({ text: 'Paste a token first.' }))
  await panel.select({ label: 'Host kind' }, 'bitbucket')
  await panel.type({ label: 'API token' }, TOKEN, { submit: true })
  assert.ok(panel.find({ text: 'Enter the email of your Atlassian account.' }))
  assert.deepEqual(sent(calls, 'auth.setToken'), [])
  await panel.select({ label: 'Host kind' }, 'github')
  await panel.type({ label: 'Access token' }, `  ${TOKEN} \n\t `, { submit: true })
  assert.deepEqual(sent(calls, 'auth.setToken'), [{ host: 'github.com', kind: 'github', token: TOKEN }])
})

test('only the answer to the latest prs.list request is shown', async () => {
  const calls: Call[] = []
  const answers = [list, { ...list, waiting: [pr(11, 'STALE')] }, { ...list, waiting: [pr(12, 'NEWER')] }]
  panel = await mount(panelModule, {
    host: host({ 'prs.list': (n: number) => (n === 2 ? later(50, answers[1]) : answers[Math.min(n, 3) - 1]) }, calls),
  })
  await Promise.all([panel.press({ role: 'button', text: 'Check now' }), panel.press({ role: 'button', text: 'Check now' })])
  await later(80, null)
  await panel.settled()
  assert.ok(panel.find({ testId: 'github.com/acme-kitchen/kettle#12' }))
  assert.equal(panel.find({ testId: 'github.com/acme-kitchen/kettle#11' }), null)
})

test('an unknown AI state is shown as unknown, not as failed', async () => {
  panel = await mount(panelModule, { host: host({ 'prs.list': { ...list, waiting: [pr(5, 'Odd', { state: 'paused' })] } }, []) })
  assert.ok(panel.find({ text: 'AI state unknown' }))
  assert.equal(panel.find({ text: 'AI review failed' }), null)
})

test('risky first, then not yet known, then "Nothing risky" last', async () => {
  const waiting = [
    pr(209, 'safe', { state: 'done', risks: 0 }),
    pr(212, 'running', { state: 'running' }),
    pr(214, 'risky', { state: 'done', risks: 2 }),
    pr(207, 'failed', { state: 'failed' }),
  ]
  panel = await mount(panelModule, { host: host({ 'auth.status': signedIn, 'prs.list': { ...list, waiting } }, []) })
  const order = panel.findAll({ type: 'ListItem' }).map((n) => n.key).filter((k) => k?.startsWith('github.com/'))
  assert.deepEqual(order, ['#214', '#212', '#207', '#209'].map((n) => `github.com/acme-kitchen/kettle${n}`))
})

test('"Nothing risky" only for a count of exactly 0: a finished review with no count, or one that is not a count, says so and is not sorted last', async () => {
  const bad = [null, '0', '', -1, 0.5, 1e308, [], {}, false] // an answer is JSON, so no NaN and no undefined: a missing count is the first row
  const waiting = [pr(299, 'no count', { state: 'done' }), pr(300, 'safe', { state: 'done', risks: 0 }), ...bad.map((risks, i) => pr(301 + i, `odd ${i}`, { state: 'done', risks }))]
  panel = await mount(panelModule, { host: host({ 'auth.status': signedIn, 'prs.list': { ...list, waiting } }, []) })
  assert.equal(panel.findAll({ text: 'Nothing risky' }).length, 1)
  assert.equal(panel.findAll({ text: 'Risks not counted' }).length, bad.length + 1)
  const order = panel.findAll({ type: 'ListItem' }).map((n) => n.key).filter((k) => k?.startsWith('github.com/'))
  assert.equal(order.at(-1), 'github.com/acme-kitchen/kettle#300', 'only the real zero is sorted last')
})

test('Resume calls tools.resume and nothing else, once even on a double press', async () => {
  const calls: Call[] = []
  panel = await mount(panelModule, {
    host: host({ 'auth.status': signedIn, 'prs.list': { ...list, toolsOff: 'tripwire' }, 'tools.resume': () => later(30, { ok: true }) }, calls),
  })
  assert.ok(panel.find({ text: /used an agent's call id a second time, or that named another tool or input than Orca\s+announced/ }), 'the tripwire notice names its cause')
  assert.ok(panel.find({ text: /or it could not read its own\s+record of past calls/ }), 'nor names a call when there may have been none')
  assert.ok(panel.find({ text: /and so does a call that is sent twice/ }), 'it does not blame an intruder for every trip')
  const before = calls.length
  const press = () => panel!.press({ role: 'button', text: /Resume agent tools|Resuming/ })
  await Promise.all([press(), press()])
  await later(50, null)
  await panel.settled()
  assert.deepEqual(calls.slice(before).map((c) => c.name), ['tools.resume'])
  assert.equal(panel.find({ text: 'Agent tools are off' }), null)
})

test('the tripwire notice says what else may have been the cause before 0.1.2, and what to check', async () => {
  panel = await mount(panelModule, { host: host({ 'auth.status': signedIn, 'prs.list': { ...list, toolsOff: 'tripwire' } }, []) })
  assert.ok(panel.find({ text: /before you updated to Tandem 0\.1\.2, an agent in an Orca chat may have been the cause\. Such\s+a call is now refused by itself/ }))
  assert.ok(panel.find({ text: /Check what was running at the time before you resume/ }))
  assert.equal(panel.find({ text: /Most often/ }), null) // no frequency nobody measured
})

test('calls refused by themselves: one muted line with a count and a time, no button, nothing at zero', async () => {
  const at = new Date()
  at.setHours(16, 10, 0, 0)
  const lines = async (unannounced?: { count: number; lastAt: number }) => {
    panel = await mount(panelModule, { host: host({ 'auth.status': signedIn, 'prs.list': { ...list, ...(unannounced ? { unannounced } : {}) } }, []) })
    return { found: panel.findAll({ text: /Orca did not announce/ }), focus: focusables(panel.tree()) }
  }
  const zero = await lines()
  assert.equal(zero.found.length, 0)
  panel!.unmount()
  const three = await lines({ count: 3, lastAt: at.getTime() })
  assert.deepEqual(three.found.map((n) => n.text), ['Refused 3 calls that Orca did not announce, last at 16:10. Usually an agent in a chat.'])
  const props = three.found[0]!.props as { muted?: boolean; tone?: string }
  assert.deepEqual([props.muted, props.tone], [true, undefined])
  assert.deepEqual(three.focus, zero.focus, 'no button')
  assert.equal(panel!.find({ text: 'Agent tools are off' }), null)
  panel!.unmount()
  const one = await lines({ count: 1, lastAt: new Date(2026, 0, 5, 9, 5).getTime() })
  assert.deepEqual(one.found.map((n) => n.text), ['Refused 1 call that Orca did not announce, last on Jan 05 at 09:05. Usually an agent in a chat.'])
})

test('the port notice has no Resume button', async () => {
  panel = await mount(panelModule, { host: host({ 'prs.list': { ...list, toolsOff: 'port' } }, []) })
  assert.ok(panel.find({ text: /port 47811/ }))
  assert.equal(panel.find({ role: 'button', text: 'Resume agent tools' }), null)
})

test('pressing a pull request opens its review', async () => {
  const calls: Call[] = []
  panel = await mount(panelModule, { host: host({ 'review.open': { opened: true } }, calls) })
  await panel.press({ testId: 'github.com/acme-kitchen/kettle#214' })
  assert.deepEqual(sent(calls, 'review.open'), [{ ref: { ...repo, number: 214 } }])
})

test('signed in: only signed-in or needed hosts are listed, and the form waits behind "Connect another host"', async () => {
  panel = await mount(panelModule, { host: host({ 'auth.status': signedIn }, []) })
  assert.deepEqual(panel.findAll({ type: 'ListItem' }).map((n) => n.key).filter((k) => !k?.includes('#')), ['github.com'])
  assert.equal(panel.find({ label: 'Host kind' }), null)
  await panel.press({ role: 'button', text: 'Connect another host' })
  assert.ok(panel.find({ label: 'Host kind' }))
})

test('a refused token reads as not signed in, with the reason on its row', async () => {
  panel = await mount(panelModule, { host: host({ 'auth.status': hosts({ source: 'token', problem: 'github.com refused the sign-in (401): connect again.' }) }, []) })
  assert.ok(panel.find({ text: /refused the sign-in/ }))
  assert.ok(!JSON.stringify(panel.tree()).includes('Signed in'))
  assert.ok(panel.find({ label: 'Host kind' }), 'with nobody signed in, the form is open')
})

test('the form does not promise encryption where there is no keychain', async () => {
  panel = await mount(panelModule, { host: host({}, []) })
  assert.ok(panel.find({ text: /or only until Orca restarts on a computer with no keychain/ }))
})

test('Forget pressed twice while its call runs sends auth.clearToken once', async () => {
  const calls: Call[] = []
  panel = await mount(panelModule, {
    host: host({ 'auth.status': hosts({ source: 'token', login: 'sample-reviewer' }), 'auth.clearToken': () => later(30, { ok: true }) }, calls),
  })
  await panel.press({ role: 'button', text: 'Forget token' })
  const press = () => panel!.press({ role: 'button', text: /^(Forget|Forgetting…)$/ })
  await Promise.all([press(), press()])
  await later(50, null)
  await panel.settled()
  assert.deepEqual(sent(calls, 'auth.clearToken'), [{ host: 'github.com' }])
})

test('a GitLab address with a path keeps the path when it is added', async () => {
  const calls: Call[] = []
  panel = await mount(panelModule, { host: host({ 'hosts.add': { host: 'code.example.org', added: true }, 'auth.setToken': { ok: true } }, calls) })
  await panel.select({ label: 'Host kind' }, 'gitlab')
  await panel.type({ label: 'GitLab address' }, 'https://code.example.org/gitlab/', { replace: true })
  await panel.type({ label: 'Access token' }, TOKEN, { submit: true })
  assert.deepEqual(sent(calls, 'hosts.add'), [{ webUrl: 'https://code.example.org/gitlab' }])
  assert.deepEqual(sent(calls, 'auth.setToken'), [{ host: 'code.example.org', kind: 'gitlab', token: TOKEN }])
})

test('Forget token asks first, then calls auth.clearToken for that host and nothing else', async () => {
  const calls: Call[] = []
  panel = await mount(panelModule, {
    host: host({ 'auth.status': hosts({ source: 'token', login: 'sample-reviewer' }), 'auth.clearToken': { ok: true } }, calls),
  })
  const before = calls.length
  await panel.press({ role: 'button', text: 'Forget token' })
  await panel.press({ role: 'button', text: 'Keep it' })
  assert.deepEqual(calls.slice(before), [])
  await panel.press({ role: 'button', text: 'Forget token' })
  assert.ok(panel.find({ text: /Forget the token for github.com\?/ }))
  await panel.press({ role: 'button', text: 'Forget' })
  assert.deepEqual(calls.slice(before), [{ name: 'auth.clearToken', input: { host: 'github.com' } }])
  const tree = JSON.stringify(panel.tree())
  assert.ok(tree.includes('Not signed in. Press to connect.') && !tree.includes('Signed in with a token'))
})

// Tab follows the drawn order of focusable controls: Orca's components set no tabindex of their own.
const focusables = (n: TreeSnapshot | string | null, out: string[] = []): string[] => {
  if (!n || typeof n === 'string') return out
  const p = (n.props ?? {}) as Record<string, unknown>
  const name = (p.label ?? p.title ?? n.children?.find((c) => typeof c === 'string')) as string | undefined
  if (['Button', 'IconButton', 'Input', 'Select', 'Switch'].includes(n.type) || (n.type === 'ListItem' && p.onPress)) out.push(`${n.type} ${name}`)
  for (const c of n.children ?? []) focusables(c, out)
  return out
}

test('keyboard order, signed in with tools off by the tripwire', async () => {
  panel = await mount(panelModule, {
    host: host({ 'auth.status': hosts({ source: 'token', login: 'sample-reviewer' }), 'prs.list': { ...list, toolsOff: 'tripwire' } }, []),
  })
  assert.deepEqual(focusables(panel.tree()), [
    'Button Resume agent tools',
    'ListItem #214 Rate-limit public share links',
    'Button Check now',
    'Button Forget token',
    'Button Connect another host',
  ])
})

test('keyboard order, signed out', async () => {
  panel = await mount(panelModule, { host: host({ 'prs.list': { ...list, waiting: [] } }, []) })
  assert.deepEqual(focusables(panel.tree()), [
    'ListItem github.com',
    'Select Host kind',
    'Input Access token',
    'Button Connect',
    'Button Check now',
  ])
})

test('Forget token shows whenever a token is stored: also when gh is the source, and when the host refused it (401)', async () => {
  panel = await mount(panelModule, { host: host({ 'auth.status': hosts({ source: 'cli', login: 'sample-reviewer', tokenStored: true }) }, []) })
  assert.ok(panel.find({ role: 'button', text: 'Forget token' }), 'signed in with gh, a token kept too')
  panel.unmount()
  const refused = hosts({ source: 'none', problem: 'github.com refused the sign-in (401): connect again.', tokenStored: true })
  refused.hosts[0] = { ...refused.hosts[0], needed: false } // listed for its token alone
  const calls: Call[] = []
  panel = await mount(panelModule, { host: host({ 'auth.status': refused, 'auth.clearToken': { ok: true } }, calls) })
  await panel.press({ role: 'button', text: 'Forget token' })
  await panel.press({ role: 'button', text: 'Forget' })
  assert.deepEqual(sent(calls, 'auth.clearToken'), [{ host: 'github.com' }])
})

test('no Forget token when none is stored, even signed in with a token source', async () => {
  panel = await mount(panelModule, { host: host({ 'auth.status': hosts({ source: 'cli', login: 'sample-reviewer' }) }, []) })
  assert.equal(panel.find({ role: 'button', text: 'Forget token' }), null)
})

test('when prs.list could not check every workspace, one line under the list says how many, and Check now asks again', async () => {
  const calls: Call[] = []
  panel = await mount(panelModule, { host: host({ 'auth.status': signedIn, 'prs.list': (n: number) => (n <= 2 ? { ...list, unchecked: 41 } : list) }, calls) })
  await panel.settled()
  assert.ok(panel.find({ text: '41 workspaces were not checked in time, so the list may be incomplete. Check now tries again.' }))
  assert.equal(sent(calls, 'prs.list').length, 2, 'the opening list was asked for once more by itself, and only once')
  await panel.press({ role: 'button', text: 'Check now' })
  assert.equal(sent(calls, 'prs.list').length, 3)
  assert.equal(panel.find({ text: /not checked in time/ }), null)
})

test('an opening list with workspaces not checked is asked for once more by itself, and the second answer is shown', async () => {
  const calls: Call[] = []
  const first = { mine: [], waiting: [], nextCheckAt: 0, unchecked: 113 }
  panel = await mount(panelModule, { host: host({ 'auth.status': signedIn, 'prs.list': (n: number) => (n === 1 ? first : list) }, calls) })
  await panel.settled()
  assert.equal(sent(calls, 'prs.list').length, 2)
  assert.ok(panel.find({ text: /#214 Rate-limit public share links/ }))
  assert.equal(panel.find({ text: /not checked in time/ }), null)
})

test('signed in nowhere, on first open: the sign-in text, not "not checked", and the list is not asked for again', async () => {
  const calls: Call[] = []
  const none = { mine: [], waiting: [], nextCheckAt: 0, unchecked: 5 } // with no sign-in every workspace counts as not checked
  panel = await mount(panelModule, { host: host({ 'auth.status': signedOut, 'prs.list': none }, calls) })
  await panel.settled()
  assert.ok(panel.summary().some((l) => l.includes('Sign in to see pull requests')), JSON.stringify(panel.summary()))
  assert.equal(panel.find({ text: /not checked in time/ }), null)
  assert.equal(sent(calls, 'prs.list').length, 1, 'asking again would change nothing')
})

test('"No pull requests" is not said while some workspaces were not checked', async () => {
  const partial = { mine: [], waiting: [], nextCheckAt: 0, unchecked: 113 }
  panel = await mount(panelModule, { host: host({ 'auth.status': signedIn, 'prs.list': partial }, []) })
  await panel.settled()
  assert.equal(panel.find({ type: 'EmptyState' }), null, JSON.stringify(panel.summary()))
  assert.ok(panel.find({ text: /113 workspaces were not checked in time/ }))
})

test('Check now asks the sign-in again too, so a gh sign-in made after the panel opened shows', async () => {
  const calls: Call[] = []
  panel = await mount(panelModule, { host: host({ 'auth.status': (n: number) => (n === 1 ? hosts({ source: 'token', login: 'sample-reviewer' }) : signedIn) }, calls) })
  await panel.press({ role: 'button', text: 'Check now' })
  assert.equal(sent(calls, 'auth.status').length, 2)
  assert.ok(panel.find({ text: /Signed in with gh as sample-reviewer/ }))
})

// ---- Task 8: the per-repository switch and the riskiest pull request waiting. ----
const docs = { ...repo, path: 'acme-kitchen/kettle-docs' }
const repos = [{ repo, agentsMayApprove: false }, { repo: docs, agentsMayApprove: true }]
const SWITCH = (path: string) => `Let agents approve in this repository (github.com/${path})`

test('each switch calls repo.setAgentsMayApprove for the repository named beside it and nothing else', async () => {
  const calls: Call[] = []
  panel = await mount(panelModule, { host: host({ 'auth.status': signedIn, 'prs.list': { ...list, repos }, 'repo.setAgentsMayApprove': { ok: true } }, calls) })
  assert.equal(panel.valueOf({ label: SWITCH('acme-kitchen/kettle') }), false)
  assert.equal(panel.valueOf({ label: SWITCH('acme-kitchen/kettle-docs') }), true)
  assert.ok(panel.find({ text: 'github.com/acme-kitchen/kettle-docs' }), 'the repository is named beside its switch')
  const before = calls.length
  await panel.toggle({ label: SWITCH('acme-kitchen/kettle-docs') })
  assert.deepEqual(calls.slice(before), [{ name: 'repo.setAgentsMayApprove', input: { repo: docs, value: false } }])
  assert.equal(panel.valueOf({ label: SWITCH('acme-kitchen/kettle-docs') }), false)
  assert.equal(panel.valueOf({ label: SWITCH('acme-kitchen/kettle') }), false, 'the other repository is untouched')
  assert.deepEqual(panel.refusals, [])
})

test('the switch says what it lets agents do', async () => {
  panel = await mount(panelModule, { host: host({ 'auth.status': signedIn, 'prs.list': { ...list, repos } }, []) })
  const text = JSON.stringify(panel.tree())
  for (const part of [
    'any agent in an Orca terminal',
    'including\\s+automations and agents started by other agents',
    'An AI review Tandem runs never approves.',
    'Text in a pull request, its\\s+comments or its issues can sway an agent.',
    'Pull requests from forks are excluded.',
  ])
    assert.match(text, new RegExp(part.replace(/[.()]/g, '\\$&')), part)
})

test('the switch warns: not where an approval merges by itself', async () => {
  panel = await mount(panelModule, { host: host({ 'auth.status': signedIn, 'prs.list': { ...list, repos } }, []) })
  assert.ok(panel.find({ text: 'Do not turn this on where an approval merges a pull request by itself.' }))
})

test('a refused switch keeps its value and says why; no repos, no switch', async () => {
  panel = await mount(panelModule, { host: host({ 'auth.status': signedIn, 'prs.list': { ...list, repos }, 'repo.setAgentsMayApprove': new Error('storage is full') }, []) })
  await panel.toggle({ label: SWITCH('acme-kitchen/kettle') })
  assert.equal(panel.valueOf({ label: SWITCH('acme-kitchen/kettle') }), false)
  assert.ok(panel.find({ text: 'Could not change the switch for acme-kitchen/kettle: storage is full' }))
  panel.unmount()
  panel = await mount(panelModule, { host: host({ 'auth.status': signedIn }, []) })
  assert.equal(panel.find({ type: 'Switch' }), null)
})

test('the riskiest pull request waiting is called out in words, and its button opens it', async () => {
  const calls: Call[] = []
  const waiting = [pr(209, 'safe', { state: 'done', risks: 0 }), pr(214, 'Rate-limit public share links', { state: 'done', risks: 2 }), pr(215, 'one', { state: 'done', risks: 1 })]
  panel = await mount(panelModule, { host: host({ 'auth.status': signedIn, 'prs.list': { ...list, waiting }, 'review.open': { opened: true } }, calls) })
  assert.ok(panel.summary().includes('Text warning "#214 has 2 risky parts"'), JSON.stringify(panel.summary()))
  await panel.press({ role: 'button', text: 'Open review of #214' })
  assert.deepEqual(sent(calls, 'review.open'), [{ ref: { ...repo, number: 214 } }])
  panel.unmount()
  panel = await mount(panelModule, { host: host({ 'auth.status': signedIn, 'prs.list': { ...list, waiting: [waiting[0]!] } }, []) })
  assert.equal(panel.find({ text: /risky parts?$/ }), null, 'nothing risky, no box')
})

test('keyboard order with the riskiest box and the switches', async () => {
  const waiting = [pr(214, 'Rate-limit public share links', { state: 'done', risks: 2 })]
  panel = await mount(panelModule, { host: host({ 'auth.status': signedIn, 'prs.list': { ...list, waiting, repos } }, []) })
  assert.deepEqual(focusables(panel.tree()), [
    'Button Open review of #214',
    'ListItem #214 Rate-limit public share links',
    'Button Check now',
    `Switch ${SWITCH('acme-kitchen/kettle')}`,
    `Switch ${SWITCH('acme-kitchen/kettle-docs')}`,
    'Button Connect another host',
  ])
})

test('a waiting list that was not read whole says so, and never "none is waiting"', async () => {
  const line = 'Could not read all the pull requests waiting for your review. Check now tries again.'
  const partial = { ...list, waitingIncomplete: true }
  panel = await mount(panelModule, { host: host({ 'auth.status': signedIn, 'prs.list': (n: number) => (n === 1 ? { ...partial, waiting: [] } : n === 2 ? partial : list) }, []) })
  assert.ok(panel.find({ text: line }))
  assert.equal(panel.find({ text: /none is waiting/ }), null)
  await panel.press({ role: 'button', text: 'Check now' })
  assert.ok(panel.find({ text: line }), 'also beside the rows that were read')
  assert.ok(panel.find({ text: /Rate-limit public share links/ }))
  await panel.press({ role: 'button', text: 'Check now' })
  assert.equal(panel.find({ text: line }), null)
})

test('the Connect form says per host what the token must allow', async () => {
  panel = await mount(panelModule, { host: host({}, []) })
  assert.ok(panel.find({ text: /Pull requests read and write, Contents read and write \(to merge\), Commit statuses read \(to show checks\) and Issues read/ }))
  await panel.select({ label: 'Host kind' }, 'gitlab')
  assert.ok(panel.find({ text: /needs the api scope; read_api cannot post/ }))
  await panel.select({ label: 'Host kind' }, 'bitbucket')
  assert.ok(panel.find({ text: /read:pullrequest, write:pullrequest, read:repository and read:user/ }))
})

const own = (o: Partial<{ source: Source; tokenStored: boolean; login: string }> = {}) => ({ host: 'git.fixture.test', kind: 'gitlab' as const, source: 'none' as Source, needed: true, tokenStored: false, ...o })
const withOwn = (o?: Partial<{ source: Source; tokenStored: boolean; login: string }>) => ({ hosts: [...signedOut.hosts, own(o)] })

test('a GitLab of your own with no token: kept only when glab is signed in to exactly that host', async () => {
  const calls: Call[] = []
  // glab signed in to it: added, then the panel checks again and closes the form. No token is sent.
  panel = await mount(panelModule, { host: host({ 'hosts.add': { host: 'git.fixture.test', added: true }, 'auth.status': (n: number) => (n === 1 ? signedOut : withOwn({ source: 'cli', login: 'sample-reviewer' })) }, calls) })
  await panel.select({ label: 'Host kind' }, 'gitlab')
  await panel.type({ label: 'GitLab address' }, 'git.fixture.test', { replace: true })
  await panel.press({ role: 'button', text: 'Connect' })
  assert.deepEqual(sent(calls, 'hosts.add'), [{ webUrl: 'https://git.fixture.test' }])
  assert.deepEqual([sent(calls, 'auth.setToken'), sent(calls, 'auth.clearToken')], [[], []])
  assert.equal(panel.find({ text: /glab is not signed in/ }), null)
  assert.equal(panel.find({ label: 'GitLab address' }), null, 'the form closed')
})

test('no token and glab not signed in to it: the host just added is taken out, the form stays open and says why', async () => {
  const calls: Call[] = []
  panel = await mount(panelModule, { host: host({ 'hosts.add': { host: 'gitlab.exmaple.test', added: true }, 'auth.clearToken': { ok: true }, 'auth.status': (n: number) => (n === 2 ? { hosts: [...signedOut.hosts, { ...own(), host: 'gitlab.exmaple.test' }] } : signedOut) }, calls) })
  await panel.select({ label: 'Host kind' }, 'gitlab')
  await panel.type({ label: 'GitLab address' }, 'gitlab.exmaple.test', { replace: true })
  await panel.press({ role: 'button', text: 'Connect' })
  assert.deepEqual(sent(calls, 'auth.clearToken'), [{ host: 'gitlab.exmaple.test' }])
  assert.ok(panel.find({ text: /glab is not signed in to gitlab\.exmaple\.test\. Paste a token for it/ }))
  assert.ok(panel.find({ label: 'GitLab address' }), 'the form stays open')
  assert.equal(sent(calls, 'auth.status').length, 3, 'the list is read again, so panel and worker agree')
  assert.equal(panel.find({ text: 'gitlab.exmaple.test' }), null, 'no row for the host taken out')
  // gitlab.com, the form's default, signed out: says why too, and a built-in host is never "forgotten".
  calls.length = 0
  await panel.type({ label: 'GitLab address' }, 'gitlab.com', { replace: true })
  await panel.press({ role: 'button', text: 'Connect' })
  assert.ok(panel.find({ text: /glab is not signed in to gitlab\.com/ }))
  assert.deepEqual([sent(calls, 'hosts.add'), sent(calls, 'auth.clearToken')], [[], []])
})

test('an error with no token typed is shown as it is: nothing is masked with an empty secret', async () => {
  panel = await mount(panelModule, { host: host({ 'hosts.add': new Error('refused: give the GitLab by its DNS name') }, []) })
  await panel.select({ label: 'Host kind' }, 'gitlab')
  await panel.type({ label: 'GitLab address' }, 'localhost', { replace: true })
  await panel.press({ role: 'button', text: 'Connect' })
  assert.ok(panel.find({ text: 'refused: give the GitLab by its DNS name' }))
  assert.ok(!JSON.stringify(panel.tree()).includes('•••'))
})

test('a wrong token on a GitLab already listed keeps the host, so the right token after it is taken', async () => {
  const calls: Call[] = []
  panel = await mount(panelModule, {
    host: host({ 'auth.status': withOwn(), 'auth.setToken': (n: number) => (n === 1 ? Promise.reject(new Error('git.fixture.test answered 401')) : { ok: true }) }, calls),
  })
  await panel.press({ role: 'button', text: 'Connect git.fixture.test' })
  await panel.type({ label: 'Access token' }, `${TOKEN}-wrong`, { submit: true })
  assert.ok(panel.find({ text: /answered 401/ }))
  await panel.type({ label: 'Access token' }, TOKEN, { submit: true })
  assert.deepEqual(sent(calls, 'auth.setToken').map((i: any) => i.host), ['git.fixture.test', 'git.fixture.test'])
  assert.deepEqual([sent(calls, 'hosts.add'), sent(calls, 'auth.clearToken')], [[], []], 'a host listed before is neither added again nor taken out')
})

test('a wrong token on a GitLab this press added takes that host out again, and the list is read again', async () => {
  const calls: Call[] = []
  panel = await mount(panelModule, { host: host({ 'hosts.add': { host: 'gitlab.exmaple.test', added: true }, 'auth.setToken': new Error('answered 401'), 'auth.clearToken': { ok: true } }, calls) })
  await panel.select({ label: 'Host kind' }, 'gitlab')
  await panel.type({ label: 'GitLab address' }, 'gitlab.exmaple.test', { replace: true })
  await panel.type({ label: 'Access token' }, TOKEN, { submit: true })
  assert.deepEqual(sent(calls, 'auth.clearToken'), [{ host: 'gitlab.exmaple.test' }])
  assert.equal(sent(calls, 'auth.status').length, 2)
  assert.ok(panel.find({ text: /answered 401/ }))
})

test('every GitLab you added can be forgotten, with or without a token, and its row goes', async () => {
  for (const tokenStored of [false, true]) {
    const calls: Call[] = []
    panel = await mount(panelModule, { host: host({ 'auth.status': { hosts: [...signedIn.hosts, own({ tokenStored })] }, 'auth.clearToken': { ok: true } }, calls) })
    await panel.press({ role: 'button', text: 'Forget host' })
    assert.ok(panel.find({ text: 'Forget git.fixture.test, and its token if one is kept? Add it again to use it.' }))
    await panel.press({ role: 'button', text: 'Forget' })
    assert.deepEqual(sent(calls, 'auth.clearToken'), [{ host: 'git.fixture.test' }])
    assert.equal(panel.find({ text: 'git.fixture.test' }), null)
    panel.unmount()
  }
})

test('Check now and Try again ask the worker afresh; opening the panel does not', async () => {
  const calls: Call[] = []
  panel = await mount(panelModule, { host: host({ 'auth.status': signedIn }, calls) })
  assert.deepEqual(sent(calls, 'auth.status'), [{ fresh: false }])
  await panel.press({ role: 'button', text: 'Check now' })
  assert.deepEqual(sent(calls, 'auth.status'), [{ fresh: false }, { fresh: true }])
  panel.unmount()
  const calls2: Call[] = []
  panel = await mount(panelModule, { host: host({ 'auth.status': (n: number) => (n === 1 ? new Error('busy') : signedIn) }, calls2) })
  await panel.press({ role: 'button', text: 'Try again' })
  assert.deepEqual(sent(calls2, 'auth.status')[1], { fresh: true })
})

test('a listed host typed with a trailing dot, or one the worker had listed already, is never taken out after a wrong token', async () => {
  const listed = { hosts: [...signedIn.hosts, own({ source: 'token', tokenStored: true, login: 'sample-reviewer' })] }
  for (const [status, addAnswer] of [[listed, { host: 'git.fixture.test', added: false }], [signedIn, { host: 'git.fixture.test', added: false }]] as const) {
    const calls: Call[] = []
    panel = await mount(panelModule, { host: host({ 'auth.status': status, 'hosts.add': addAnswer, 'auth.setToken': new Error('answered 401'), 'auth.clearToken': { ok: true } }, calls) })
    await panel.press({ role: 'button', text: 'Connect another host' })
    await panel.select({ label: 'Host kind' }, 'gitlab')
    await panel.type({ label: 'GitLab address' }, 'git.fixture.test.', { replace: true })
    await panel.type({ label: 'Access token' }, TOKEN, { submit: true })
    assert.ok(panel.find({ text: /answered 401/ }))
    assert.deepEqual(sent(calls, 'auth.clearToken'), [], 'the host and its good token stay')
    if (status === listed) assert.deepEqual(sent(calls, 'hosts.add'), [], 'the trailing dot names the listed host')
    panel.unmount()
  }
})

test('no token and a host that did not answer: the form says it did not answer, not that glab is signed out', async () => {
  const slow = { ...own(), problem: 'git.fixture.test did not answer within 5 seconds. Check now tries again.' }
  panel = await mount(panelModule, { host: host({ 'hosts.add': { host: 'git.fixture.test', added: true }, 'auth.clearToken': { ok: true }, 'auth.status': (n: number) => (n === 2 ? { hosts: [...signedOut.hosts, slow] } : signedOut) }, []) })
  await panel.select({ label: 'Host kind' }, 'gitlab')
  await panel.type({ label: 'GitLab address' }, 'git.fixture.test', { replace: true })
  await panel.press({ role: 'button', text: 'Connect' })
  // This press added the host and takes it out again, so Check now cannot try it: the form says what can.
  assert.ok(panel.find({ text: 'git.fixture.test did not answer within 5 seconds. Press Connect to try again.' }))
  assert.equal(panel.find({ text: /Check now tries again/ }), null)
  assert.equal(panel.find({ text: /glab is not signed in/ }), null)
})

test('no token, a host that did not answer, and the host was listed already: it stays, and Check now is still the way', async () => {
  const slow = { ...own(), problem: 'git.fixture.test did not answer within 5 seconds. Check now tries again.' }
  const calls: Call[] = []
  panel = await mount(panelModule, { host: host({ 'hosts.add': { host: 'git.fixture.test', added: false }, 'auth.clearToken': { ok: true }, 'auth.status': (n: number) => (n === 2 ? { hosts: [...signedOut.hosts, slow] } : signedOut) }, calls) })
  await panel.select({ label: 'Host kind' }, 'gitlab')
  await panel.type({ label: 'GitLab address' }, 'git.fixture.test', { replace: true })
  await panel.press({ role: 'button', text: 'Connect' })
  assert.ok(panel.find({ text: 'git.fixture.test did not answer within 5 seconds. Check now tries again.' }))
  assert.deepEqual(sent(calls, 'auth.clearToken'), [], 'the host stays')
})

test('"No pull requests" says that a pull request from a fork to another project is not found', async () => {
  panel = await mount(panelModule, { host: host({ 'auth.status': signedIn, 'prs.list': { mine: [], waiting: [], nextCheckAt: 0 } }, []) })
  assert.ok(panel.find({ text: /a pull request from your fork to another project is not found/ }))
})

test('projects hidden in Orca: a waiting pull request left out is counted, and "No pull requests" is not said', async () => {
  const some = { mine: [], waiting: [], nextCheckAt: 0, hiddenWaiting: 1 }
  panel = await mount(panelModule, { host: host({ 'auth.status': signedIn, 'prs.list': some }, []) })
  await panel.settled()
  assert.ok(panel.find({ text: '1 more waits for your review in a project hidden in Orca. Show the project in Orca to list it.' }), JSON.stringify(panel.summary()))
  assert.equal(panel.find({ type: 'EmptyState' }), null)
})

test('hidden projects may be listed: the panel says who did not answer, Orca or git; with an answer it says nothing', async () => {
  for (const [hiddenUnknown, why] of [['orca', 'Orca did not say which projects are hidden'], ['git', 'Git did not answer in time for a project hidden in Orca']]) {
    panel = await mount(panelModule, { host: host({ 'auth.status': signedIn, 'prs.list': { ...list, hiddenUnknown } }, []) })
    await panel.settled()
    assert.ok(panel.find({ text: `${why}, so pull requests of hidden projects may be listed. Check now tries again.` }), JSON.stringify(panel.summary()))
    panel.unmount()
  }
  panel = await mount(panelModule, { host: host({ 'auth.status': signedIn }, []) })
  await panel.settled()
  assert.equal(panel.find({ text: /hidden/ }), null)
})
