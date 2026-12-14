// Throwaway spike panel: shows a fake diff so `orca plugin shot` shows how much fits in the sidebar.
import { atom, Badge, Button, CodeView, Heading, plugin, read, Row, set, Stack, Table, Text } from 'orca'

const result = atom<string>('')

const diff = `@@ -12,7 +12,9 @@ export function review(pr: PullRequest) {
-  const files = pr.files
+  const files = pr.files.filter((f) => !f.generated)
+  // skip lockfiles: they drown the summary
+  if (files.length === 0) return emptySummary(pr)
   return summarize(files, { maxBullets: 7 })
 }`

async function probe(name: string): Promise<void> {
  set(result, 'running ' + name)
  const out = await plugin.request(name as never).catch((e: Error & { code?: string }) => ({ error: e.code, message: e.message }))
  set(result, JSON.stringify(out, null, 2))
}

export default function Panel() {
  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>Tandem spike</Heading>
        <Badge tone="accent">PR #1</Badge>
      </Row>
      <Table
        label="Changed files"
        columns={[{ key: 'file', label: 'File' }, { key: 'delta', label: '+/-' }]}
        rows={[{ key: 'a', cells: { file: 'src/review/summarize.ts', delta: '+3 -1' } }, { key: 'b', cells: { file: 'docs/platform.md', delta: '+120' } }]}
      />
      <CodeView code={diff} language="diff" label="src/review/summarize.ts" lineNumbers />
      <Row gap="xs" wrap>
        {['probe.env', 'probe.https', 'probe.cli', 'probe.git', 'probe.secrets', 'probe.agents', 'probe.log'].map((n) => (
          <Button size="xs" variant="outline" onPress={() => probe(n)}>{n.slice(6)}</Button>
        ))}
      </Row>
      <Text muted size="xs">{read(result)}</Text>
    </Stack>
  )
}
