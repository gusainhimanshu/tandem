import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panelModule from './panel.tsx'

const TOKEN = 'made-up-token-0123456789'
const repo = { kind: 'github' as const, host: 'github.com', path: 'acme-kitchen/kettle' }
const list = { mine: [], waiting: [{ ref: { ...repo, number: 214 }, title: 'Rate-limit public share links', updatedAt: 0 }], nextCheckAt: 0 }
const signedOut = { hosts: [{ host: 'github.com', kind: 'github' as const, source: 'none' as const }] }

let panel: TestPanel | undefined
afterEach(() => panel?.unmount())

function host(extra: Record<string, unknown>, calls: { name: string; input?: unknown }[]) {
  const log = (name: string, answer: unknown) => (input?: unknown) => {
    calls.push({ name, input })
    if (answer instanceof Error) throw answer
    return answer
  }
  return mockHost({
    requests: {
      'auth.status': log('auth.status', signedOut) as never,
      'prs.list': log('prs.list', list) as never,
      ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [k, log(k, v)])),
    },
  })
}

test('before any answer both parts show a loading placeholder', async () => {
  // The component alone, without setup: nothing is requested, so the first draw stays.
  panel = await mount(panelModule.default)
  assert.deepEqual(panel.summary(), ['Skeleton "Loading pull requests"', 'Skeleton "Loading sign-in state"'])
})

test('the token field is a password input, sent once, then cleared and kept nowhere', async () => {
  const calls: { name: string; input?: unknown }[] = []
  panel = await mount(panelModule, { host: host({ 'auth.setToken': { ok: true } }, calls) })
  const field = panel.find({ label: 'Access token' })
  assert.equal((field?.props as { type?: string }).type, 'password')
  await panel.type({ label: 'Access token' }, TOKEN)
  await panel.press({ role: 'button', text: 'Connect' })
  const sent = calls.filter((c) => c.name === 'auth.setToken')
  assert.deepEqual(sent.map((c) => c.input), [{ host: 'github.com', kind: 'github', token: TOKEN }])
  assert.equal(panel.valueOf({ label: 'Access token' }), '')
  const kept = JSON.stringify([panel.persisted, panel.host.data(), panel.tree()])
  assert.ok(!kept.includes(TOKEN), 'the token stays in no panel state, storage or drawn tree')
  assert.deepEqual(panel.refusals, [])
})

test('a refused token is cleared too, and its error never echoes it', async () => {
  const calls: { name: string; input?: unknown }[] = []
  panel = await mount(panelModule, { host: host({ 'auth.setToken': new Error(`bad token ${TOKEN}`) }, calls) })
  await panel.type({ label: 'Access token' }, TOKEN, { submit: true })
  assert.equal(panel.valueOf({ label: 'Access token' }), '')
  assert.ok(!JSON.stringify(panel.tree()).includes(TOKEN))
  assert.ok(panel.find({ text: /bad token/ }))
})

test('Resume calls tools.resume and nothing else', async () => {
  const calls: { name: string; input?: unknown }[] = []
  panel = await mount(panelModule, {
    host: mockHost({
      requests: {
        'auth.status': { hosts: [] },
        'prs.list': { ...list, toolsOff: 'tripwire' },
        'tools.resume': () => (calls.push({ name: 'tools.resume' }), { ok: true as const }),
      },
    }),
  })
  assert.ok(panel.find({ text: /a call with no Orca announcement/ }), 'the tripwire notice names its cause')
  const before = panel.host.calls.length
  await panel.press({ role: 'button', text: 'Resume agent tools' })
  assert.deepEqual(calls, [{ name: 'tools.resume' }])
  assert.deepEqual(panel.host.calls.slice(before).map((c) => c.method), ['plugin.request'])
  assert.equal(panel.find({ text: 'Agent tools are off' }), null)
})

test('the port notice has no Resume button', async () => {
  panel = await mount(panelModule, {
    host: mockHost({ requests: { 'auth.status': { hosts: [] }, 'prs.list': { ...list, toolsOff: 'port' } } }),
  })
  assert.ok(panel.find({ text: /port 47811/ }))
  assert.equal(panel.find({ role: 'button', text: 'Resume agent tools' }), null)
})

test('pressing a pull request opens its review', async () => {
  const calls: { name: string; input?: unknown }[] = []
  panel = await mount(panelModule, { host: host({ 'review.open': { opened: true } }, calls) })
  await panel.press({ testId: 'github.com/acme-kitchen/kettle#214' })
  assert.deepEqual(calls.filter((c) => c.name === 'review.open').map((c) => c.input), [{ ref: { ...repo, number: 214 } }])
})
