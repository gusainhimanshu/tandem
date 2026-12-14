// Risk first sidebar: the PR with risky parts is called out on top; each row carries a toned badge.
// A warning-bordered Box and Badge tones are as close as the sidebar gets to the review tab's colour field.
import { Badge, Box, Button, Heading, List, ListItem, Row, Stack, Text } from 'orca'

// Same queue as shared/data.js (a components panel imports only 'orca'), sorted risky first.
const queue = [
  { number: 214, title: 'Rate-limit public share links', repo: 'kettle', ai: 'done', risks: 2, ago: '2 h' },
  { number: 207, title: 'Remove the legacy CSV export', repo: 'kettle', ai: 'failed', ago: '2 d' },
  { number: 212, title: 'Fix ingredient scaling for fractions', repo: 'kettle', ai: 'running', ago: '3 h' },
  { number: 31, title: 'Add Dutch translations', repo: 'kettle-docs', ai: 'queued', next: '14:00', ago: '1 d' },
  { number: 209, title: 'Upgrade the image resizer', repo: 'kettle', ai: 'done', risks: 0, ago: '1 d' },
]
type Q = (typeof queue)[number]

const badge = (q: Q) =>
  q.ai === 'done' ? (q.risks ? <Badge tone="warning">{`${q.risks} risky`}</Badge> : <Badge tone="success">Nothing risky</Badge>)
  : q.ai === 'running' ? <Badge tone="accent">AI reviewing</Badge>
  : q.ai === 'queued' ? <Badge tone="neutral">{`AI at ${q.next}`}</Badge>
  : <Badge tone="danger">Failed</Badge>

export default function Panel() {
  return (
    <Stack gap="md">
      <Heading>Waiting for your review</Heading>
      {/* Not a warning Callout: Orca draws its title (and a default "Warning" one) in #ca8a04, 2.8:1 on light. Warning-tone Text is 5.0:1. */}
      <Box border="warning" radius="md" padding="sm" gap="xs">
        <Text tone="warning" weight="semibold">#214 has 2 risky parts</Text>
        <Text>Logged-in owners are counted as anonymous, and a Redis key never expires.</Text>
        <Row gap="sm"><Button size="xs" variant="solid">Open review</Button></Row>
      </Box>
      <List label="Pull requests waiting for your review">
        {queue.map((q) => (
          <ListItem current={q.number === 214} title={`#${q.number} ${q.title}`} description={`${q.repo} · ${q.ago}`}>
            {badge(q)}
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
