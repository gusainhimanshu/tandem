// Scenarios for `orca plugin check` and `orca plugin shot --scenario`. Made-up hosts, repositories and people only.
// No loading scenario: check waits for every request to answer, so it never draws one. panel.test.tsx covers it.
import { defineCheck, hostError } from 'orca/testing'
import type { Row } from './core/model.ts'

const T = Date.now() // times read relative to the shot
const repo = { kind: 'github' as const, host: 'github.com', path: 'acme-kitchen/kettle' }
const row = (number: number, title: string, hoursAgo: number, review?: Row['review'], path = repo.path): Row => ({
  ref: { ...repo, path, number },
  title,
  updatedAt: T - hoursAgo * 3_600_000,
  ...(review ? { review } : {}),
})

const waiting = [
  row(207, 'Remove the legacy CSV export', 48, { state: 'failed', why: 'The review agent stopped.' }),
  row(214, 'Rate-limit public share links', 2, { state: 'done', risks: 2 }),
  row(212, 'Fix ingredient scaling for fractions', 3, { state: 'running' }),
  row(31, 'Add Dutch translations', 24, { state: 'queued' }, 'acme-kitchen/kettle-docs'),
  row(209, 'Upgrade the image resizer', 24, { state: 'done', risks: 0 }),
]
const mine = [row(216, 'Show cooking time on recipe cards', 1)]
const list = { mine, waiting, nextCheckAt: T + 3_600_000 }
// The switch, one per repository among the rows (task 7 fills it in the worker).
const repos = [
  { repo, agentsMayApprove: false },
  { repo: { ...repo, path: 'acme-kitchen/kettle-docs' }, agentsMayApprove: true },
]

// As the real auth.status answers (src/hosts/auth.ts): the three built-in hosts always, plus any GitLab host the person added.
type Host = { host: string; kind: 'github' | 'gitlab' | 'bitbucket'; source: 'cli' | 'token' | 'none'; needed: boolean; tokenStored: boolean; login?: string; problem?: string }
const hosts = (github: Partial<Host>, ...more: Host[]) => ({
  hosts: [
    { host: 'github.com', kind: 'github' as const, source: 'none' as const, needed: true, tokenStored: github.source === 'token', ...github },
    { host: 'gitlab.com', kind: 'gitlab' as const, source: 'none' as const, needed: false, tokenStored: false },
    { host: 'bitbucket.org', kind: 'bitbucket' as const, source: 'none' as const, needed: false, tokenStored: false },
    ...more,
  ],
})
const signedIn = hosts({ source: 'cli', login: 'sample-reviewer' })
const none = { mine: [], waiting: [], nextCheckAt: T + 3_600_000 }

export default defineCheck({
  'signed out': {
    requests: {
      'auth.status': hosts({}, { host: 'gitlab.example.com', kind: 'gitlab', source: 'none', needed: true, tokenStored: false }),
      'prs.list': none,
    },
  },
  'signed in with a list': { requests: { 'auth.status': signedIn, 'prs.list': list } },
  'agent approvals switch': { requests: { 'auth.status': signedIn, 'prs.list': { ...list, repos } } },
  'waiting, nothing risky': {
    requests: { 'auth.status': signedIn, 'prs.list': { ...none, waiting: [row(209, 'Upgrade the image resizer', 24, { state: 'done', risks: 0 }), row(221, 'Rename a helper', 5)], repos: [repos[0]] } },
  },
  'empty list': { requests: { 'auth.status': signedIn, 'prs.list': none } },
  error: {
    requests: {
      'auth.status': signedIn,
      'prs.list': () => {
        throw hostError('host_error', 'github.com answered 502 Bad Gateway.')
      },
    },
  },
  'sign-in state error': {
    requests: {
      'auth.status': () => {
        throw hostError('host_error', 'gh auth status did not answer.')
      },
      'prs.list': list,
    },
  },
  'hidden in Orca: one left out, and not known': { requests: { 'auth.status': signedIn, 'prs.list': { ...list, hiddenWaiting: 1, hiddenUnknown: 'git' as const } } },
  'some workspaces not checked': { requests: { 'auth.status': signedIn, 'prs.list': { ...list, unchecked: 41 } } },
  'tools off (port)': { requests: { 'auth.status': signedIn, 'prs.list': { ...list, toolsOff: 'port' as const } } },
  'tools off (tripwire)': { requests: { 'auth.status': signedIn, 'prs.list': { ...list, toolsOff: 'tripwire' as const } } },
  'calls refused by themselves': { requests: { 'auth.status': signedIn, 'prs.list': { ...list, unannounced: { count: 3, lastAt: T } } } },
  // Signed in with a token, so the row has "Forget token".
  'token kept in memory only': {
    requests: {
      'auth.status': hosts({
        source: 'token',
        login: 'sample-reviewer',
        problem: 'Kept in memory only: this computer has no keychain, so Tandem will ask for the token again after Orca restarts.',
      }),
      'prs.list': list,
    },
  },
  'refused token': {
    requests: {
      'auth.status': hosts({ source: 'none', problem: 'github.com refused the sign-in (401): connect again.', tokenStored: true }),
      'prs.list': none,
    },
  },
  'unknown AI state': {
    requests: { 'auth.status': signedIn, 'prs.list': { ...none, waiting: [row(220, 'Tidy the pantry API', 1, { state: 'paused' } as never)] } },
  },
})
