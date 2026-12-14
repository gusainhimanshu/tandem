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

const signedIn = { hosts: [{ host: 'github.com', kind: 'github' as const, source: 'cli' as const, login: 'sample-reviewer' }] }
const signedOut = {
  hosts: [
    { host: 'github.com', kind: 'github' as const, source: 'none' as const },
    { host: 'gitlab.example.com', kind: 'gitlab' as const, source: 'none' as const },
  ],
}

export default defineCheck({
  'signed out': { requests: { 'auth.status': signedOut, 'prs.list': { mine: [], waiting: [], nextCheckAt: T + 3_600_000 } } },
  'signed in with a list': { requests: { 'auth.status': signedIn, 'prs.list': list } },
  'empty list': { requests: { 'auth.status': signedIn, 'prs.list': { mine: [], waiting: [], nextCheckAt: T + 3_600_000 } } },
  error: {
    requests: {
      'auth.status': signedIn,
      'prs.list': () => {
        throw hostError('host_error', 'github.com answered 502 Bad Gateway.')
      },
    },
  },
  'tools off (port)': { requests: { 'auth.status': signedIn, 'prs.list': { ...list, toolsOff: 'port' as const } } },
  'tools off (tripwire)': { requests: { 'auth.status': signedIn, 'prs.list': { ...list, toolsOff: 'tripwire' as const } } },
  'token kept in memory only': {
    requests: {
      'auth.status': {
        hosts: [
          {
            host: 'github.com',
            kind: 'github' as const,
            source: 'token' as const,
            login: 'sample-reviewer',
            problem: 'This computer has no keychain, so the token is kept in memory only. Tandem asks for it again after Orca restarts.',
          },
        ],
      },
      'prs.list': list,
    },
  },
})
