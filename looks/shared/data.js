// Sample data shared by every look direction. Made up: no real people, products or repos.

export const pr = {
  number: 214,
  title: 'Rate-limit public share links',
  repo: 'kettle-app/kettle',
  branch: 'share-rate-limit',
  base: 'main',
  author: { name: 'Noor', kind: 'person' },
  openedAgo: '2 h ago',
  reviewMinutes: 10,
}

// At most 7 bullets. kind: context | change | risk | check | size
export const summary = [
  { kind: 'context', label: 'Product', text: 'Kettle is a recipe-sharing web app; people share recipes by public link.' },
  { kind: 'context', label: 'Lately', text: 'Sessions moved to cookies (#198) and public share links shipped (#205).' },
  { kind: 'change', label: 'This PR', text: 'Limits each share link to 60 views a minute and shows a "slow down" page after that.' },
  { kind: 'risk', label: 'Risky', text: 'Share routes now run before the session, so logged-in owners are counted as anonymous.', where: 'server/app.ts:17' },
  { kind: 'risk', label: 'Risky', text: 'The counter key in Redis never expires, so memory grows with every link and minute.', where: 'server/middleware/rateLimit.ts:9' },
  { kind: 'check', label: 'Check', text: 'Middleware order in app.ts, and a TTL on the counter key.' },
  { kind: 'size', label: 'Size', text: '6 files, +142 −18, about 10 minutes.' },
]

export const files = [
  { path: 'server/middleware/rateLimit.ts', add: 68, del: 0, status: 'new', risk: true },
  { path: 'server/app.ts', add: 6, del: 4, risk: true },
  { path: 'server/routes/share.ts', add: 12, del: 3 },
  { path: 'server/redis.ts', add: 9, del: 1 },
  { path: 'web/pages/429.tsx', add: 31, del: 0, status: 'new' },
  { path: 'tests/rateLimit.test.ts', add: 16, del: 10 },
]

export const totals = files.reduce((t, f) => ({ add: t.add + f.add, del: t.del + f.del }), { add: 0, del: 0 })
console.assert(totals.add === 142 && totals.del === 18, 'totals must match the Size bullet')
console.assert(summary.length <= 7, 'at most 7 bullets')

// Two hunks shown in the diff. Each line: [type, oldNo, newNo, text]; type ' ' | '+' | '-'
export const hunks = [
  {
    file: 'server/app.ts',
    header: '@@ -14,8 +14,10 @@ const app = express()',
    lines: [
      [' ', 14, 14, 'app.use(helmet())'],
      [' ', 15, 15, 'app.use(express.json())'],
      ['-', 16, null, 'app.use(session(sessionOptions))'],
      ['-', 17, null, "app.use('/s', shareRouter)"],
      ['+', null, 16, '// limit share links before anything else touches the request'],
      ['+', null, 17, "app.use('/s', rateLimitShare, shareRouter)"],
      ['+', null, 18, 'app.use(session(sessionOptions))'],
      [' ', 18, 19, "app.use('/api', requireUser, apiRouter)"],
    ],
    risk: [17],
  },
  {
    file: 'server/middleware/rateLimit.ts',
    header: '@@ -0,0 +1,68 @@',
    lines: [
      ['+', null, 5, 'const LIMIT = 60 // views a minute, per link'],
      ['+', null, 6, ''],
      ['+', null, 7, 'export async function rateLimitShare(req: Request, res: Response, next: NextFunction) {'],
      ['+', null, 8, '  const key = `share:${req.params.slug}:${currentMinute()}`'],
      ['+', null, 9, '  const count = await redis.incr(key)'],
      ['+', null, 10, '  if (count > LIMIT) {'],
      ['+', null, 11, "    return res.status(429).render('429', { retryIn: 60 - new Date().getSeconds() })"],
      ['+', null, 12, '  }'],
      ['+', null, 13, '  next()'],
      ['+', null, 14, '}'],
    ],
    risk: [9],
  },
]

// Line comments, anchored to a file and a new-side line number.
export const comments = [
  {
    file: 'server/app.ts', line: 17, kind: 'person', author: 'Ines', initials: 'IN', ago: '40 min ago',
    text: 'Was moving the session below the share routes on purpose? Owners previewing their own link will now hit the limit like strangers.',
  },
  {
    file: 'server/middleware/rateLimit.ts', line: 9, kind: 'agent', author: 'Claude Code', ago: '1 h ago',
    text: 'This key never expires: one key per link per minute stays in Redis for good. Set an expiry right after the increment.',
    suggestion: '  const count = await redis.incr(key)\n  if (count === 1) await redis.expire(key, 120)',
  },
]

export const agentVerdict = { agent: 'Claude Code', recommends: 'changes', reason: '1 blocking issue: the counter key never expires.' }
export const approvals = { people: 0, needed: 1, agentMayApprove: false }

// The sidebar: PRs waiting for my review, with their AI review state.
export const queue = [
  { number: 214, title: 'Rate-limit public share links', repo: 'kettle', ai: 'done', risks: 2, ago: '2 h' },
  { number: 212, title: 'Fix ingredient scaling for fractions', repo: 'kettle', ai: 'running', ago: '3 h' },
  { number: 209, title: 'Upgrade the image resizer', repo: 'kettle', ai: 'done', risks: 0, ago: '1 d' },
  { number: 31, title: 'Add Dutch translations', repo: 'kettle-docs', ai: 'queued', next: '14:00', ago: '1 d' },
  { number: 207, title: 'Remove the legacy CSV export', repo: 'kettle', ai: 'failed', ago: '2 d' },
]
