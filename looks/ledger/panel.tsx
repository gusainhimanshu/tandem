// Ledger sidebar: Orca's own list. The AI state has its own line; only a risky count takes a colour (Orca's warning text tone).
import { Heading, List, ListItem, Row, Stack, Text, Button } from 'orca'

// Same queue as shared/data.js (a components panel imports only 'orca').
const queue = [
  { number: 214, title: 'Rate-limit public share links', repo: 'kettle', ai: 'done', risks: 2, ago: '2 h' },
  { number: 212, title: 'Fix ingredient scaling for fractions', repo: 'kettle', ai: 'running', ago: '3 h' },
  { number: 209, title: 'Upgrade the image resizer', repo: 'kettle', ai: 'done', risks: 0, ago: '1 d' },
  { number: 31, title: 'Add Dutch translations', repo: 'kettle-docs', ai: 'queued', next: '14:00', ago: '1 d' },
  { number: 207, title: 'Remove the legacy CSV export', repo: 'kettle', ai: 'failed', ago: '2 d' },
]

const state = (q: (typeof queue)[number]) =>
  q.ai === 'done' ? (q.risks ? `AI reviewed · ${q.risks} risky parts` : 'AI reviewed · nothing risky')
  : q.ai === 'running' ? 'AI reviewing now'
  : q.ai === 'queued' ? `AI review at ${q.next}`
  : 'AI review failed'

const icon = (q: (typeof queue)[number]) =>
  q.ai === 'done' ? (q.risks ? 'warning' : 'check') : q.ai === 'running' ? 'activity' : q.ai === 'queued' ? 'calendar' : 'error'

export default function Panel() {
  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading>Waiting for your review</Heading>
        <Text muted>{String(queue.length)}</Text>
      </Row>
      <List label="Pull requests waiting for your review">
        {queue.map((q) => (
          <ListItem
            icon={icon(q)}
            current={q.number === 214}
            title={`#${q.number} ${q.title}`}
            description={`${q.repo} · ${q.ago}`}
          >
            <Text size="sm" muted={!q.risks} tone={q.risks ? 'warning' : undefined} weight={q.risks ? 'medium' : undefined}>{state(q)}</Text>
          </ListItem>
        ))}
      </List>
      <Row justify="between" align="center">
        <Text muted size="xs">Next hourly check 14:00</Text>
        <Button size="xs" variant="ghost" icon="refresh">Check now</Button>
      </Row>
    </Stack>
  )
}
