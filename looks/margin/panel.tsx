// Margin sidebar: the sidebar cannot draw a margin or a highlighter, so it keeps the briefing's voice:
// each PR shows its one risky sentence in Orca's warning tone, and who has spoken on it.
import { Button, Heading, List, ListItem, Row, Stack, Text } from 'orca'

// Same queue as shared/data.js (a components panel imports only 'orca'), with a one-line briefing each.
const queue = [
  { number: 214, title: 'Rate-limit public share links', repo: 'kettle', ai: 'Reviewed by Claude Code · 1 person commented', risky: 'Risky: owners are counted as anonymous; a Redis key never expires.', ago: '2 h' },
  { number: 212, title: 'Fix ingredient scaling for fractions', repo: 'kettle', ai: 'Claude Code is reviewing now', ago: '3 h' },
  { number: 209, title: 'Upgrade the image resizer', repo: 'kettle', ai: 'Reviewed by Claude Code · nothing risky', ago: '1 d' },
  { number: 31, title: 'Add Dutch translations', repo: 'kettle-docs', ai: 'AI review at the 14:00 check', ago: '1 d' },
  { number: 207, title: 'Remove the legacy CSV export', repo: 'kettle', ai: 'AI review failed: the agent stopped', ago: '2 d' },
]

export default function Panel() {
  return (
    <Stack gap="md">
      <Heading>Waiting for your review</Heading>
      <List label="Pull requests waiting for your review">
        {queue.map((q) => (
          <ListItem current={q.number === 214} title={`#${q.number} ${q.title}`} description={`${q.repo} · ${q.ago}`}>
            <Text muted size="sm">{q.ai}</Text>
            {q.risky ? <Text tone="warning" size="sm" weight="medium">{q.risky}</Text> : null}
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
