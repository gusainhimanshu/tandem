// Task 4: the sidebar panel, built to Risk first (looks/risk-first/panel.tsx).
// Sign-in per host, the Connect form, the pull request lists with Open review, and the "tools are off" notice.
import {
  Badge, Box, Button, EmptyState, Heading, Input, List, ListItem, RelativeTime, Row, Select, Separator, Skeleton, Stack, Text,
  atom, plugin, read, set, update,
} from 'orca'
import type { PanelContext, PluginRequestOutput } from 'orca'
import type { HostKind, Row as PrRow } from './core/model.ts'

type Hosts = PluginRequestOutput<'auth.status'>['hosts']
type Prs = PluginRequestOutput<'prs.list'>
type Load<T> = { state: 'loading' } | { state: 'error'; message: string } | { state: 'ok'; value: T }

const auth = atom<Load<Hosts>>({ state: 'loading' })
const prs = atom<Load<Prs>>({ state: 'loading' })
const notice = atom('') // a failed Open review or Resume
const form = atom({ kind: 'github' as HostKind, host: 'github.com', email: '', busy: false, error: '' })
// The token lives only here, unkeyed (not persisted, not kept across a reload), and is emptied the moment it is sent.
const token = atom('')

const KIND: Record<HostKind, { label: string; host: string; cli?: string }> = {
  github: { label: 'GitHub', host: 'github.com', cli: 'gh' },
  gitlab: { label: 'GitLab', host: 'gitlab.com', cli: 'glab' },
  bitbucket: { label: 'Bitbucket Cloud', host: 'bitbucket.org' },
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

async function loadAuth() {
  try {
    set(auth, { state: 'ok', value: (await plugin.request('auth.status')).hosts })
  } catch (e) {
    set(auth, { state: 'error', message: message(e) })
  }
}
async function loadPrs() {
  try {
    set(prs, { state: 'ok', value: await plugin.request('prs.list') })
  } catch (e) {
    set(prs, { state: 'error', message: message(e) })
  }
}
function reload() {
  set(auth, { state: 'loading' })
  set(prs, { state: 'loading' })
  return Promise.all([loadAuth(), loadPrs()])
}

export function setup(ctx: PanelContext) {
  set(token, '')
  ctx.subscriptions.push(plugin.on('prs.changed', () => void loadPrs()))
  void reload()
  return () => set(token, '')
}

async function connect() {
  const f = read(form)
  const secret = read(token)
  if (!secret) return update(form, (p) => ({ ...p, error: 'Paste a token first.' }))
  set(token, '') // cleared as it is sent, whatever the answer
  update(form, (p) => ({ ...p, busy: true, error: '' }))
  try {
    let host = f.host.trim().toLowerCase()
    const known = read(auth)
    if (f.kind === 'gitlab' && !(known.state === 'ok' && known.value.some((h) => h.host === host))) {
      host = (await plugin.request('hosts.add', { webUrl: host.includes('://') ? host : `https://${host}` })).host
    }
    await plugin.request('auth.setToken', { host, kind: f.kind, token: secret, ...(f.kind === 'bitbucket' ? { email: f.email.trim() } : {}) })
    update(form, (p) => ({ ...p, busy: false }))
    await reload()
  } catch (e) {
    // A worker message should never hold the token; mask it here too, so a slip cannot reach the screen.
    update(form, (p) => ({ ...p, busy: false, error: message(e).split(secret).join('•••') }))
  }
}

function pickHost(kind: HostKind, host: string) {
  update(form, (p) => ({ ...p, kind, host, error: '' }))
}

async function open(r: PrRow) {
  set(notice, '')
  try {
    await plugin.request('review.open', { ref: r.ref })
  } catch (e) {
    set(notice, `Could not open #${r.ref.number}: ${message(e)}`)
  }
}

async function resume() {
  set(notice, '')
  try {
    await plugin.request('tools.resume')
    update(prs, (p) => (p.state === 'ok' ? { ...p, value: { ...p.value, toolsOff: undefined } } : p))
  } catch (e) {
    set(notice, `Could not resume agent tools: ${message(e)}`)
  }
}

// Not a warning Callout: Orca draws its title in #ca8a04, 2.8:1 on light. Warning-tone Text is 5.0:1 (docs/looks/README.md).
function ToolsOff({ why }: { why: 'port' | 'tripwire' }) {
  return (
    <Box border="warning" radius="md" padding="sm" gap="xs">
      <Text tone="warning" weight="semibold">Agent tools are off</Text>
      {why === 'port' ? (
        <Text>
          Another program holds port 47811, where agents reach Tandem. Do not use agents with Tandem until it is gone. Tandem
          tries again every minute.
        </Text>
      ) : (
        <Stack gap="xs">
          <Text>
            Tandem got a call with no Orca announcement: something other than an agent in an Orca terminal called its tools.
          </Text>
          <Text>Find out what made that call before you resume.</Text>
          <Row gap="sm"><Button size="xs" variant="solid" onPress={resume}>Resume agent tools</Button></Row>
        </Stack>
      )}
    </Box>
  )
}

function Failed({ what, why }: { what: string; why: string }) {
  return (
    <Box border="danger" radius="md" padding="sm" gap="xs">
      <Text weight="semibold">{what}</Text>
      <Text muted>{why}</Text>
      <Row gap="sm"><Button size="xs" variant="outline" icon="refresh" onPress={reload}>Try again</Button></Row>
    </Box>
  )
}

const badge = (r: PrRow) => {
  const v = r.review
  if (!v) return null
  if (v.state === 'done') return v.risks ? <Badge tone="warning">{`${v.risks} risky`}</Badge> : <Badge tone="success">Nothing risky</Badge>
  if (v.state === 'running') return <Badge tone="accent">AI reviewing</Badge>
  if (v.state === 'queued') return <Badge tone="neutral">AI queued</Badge>
  return <Badge tone="danger">AI review failed</Badge>
}

function PrList({ title, rows }: { title: string; rows: PrRow[] }) {
  if (!rows.length) return null
  return (
    <Stack gap="xs">
      <Heading level={2}>{title}</Heading>
      <List label={`${title}. Press one to open its review.`}>
        {rows.map((r) => (
          <ListItem key={`${r.ref.host}/${r.ref.path}#${r.ref.number}`} title={`#${r.ref.number} ${r.title}`} description={r.ref.path} onPress={() => open(r)}>
            <Row gap="sm" align="center" wrap>
              {badge(r)}
              <Text muted size="xs"><RelativeTime at={r.updatedAt} format="short" /></Text>
            </Row>
          </ListItem>
        ))}
      </List>
    </Stack>
  )
}

function Pulls() {
  const p = read(prs)
  if (p.state === 'loading') return <Skeleton lines={4} label="Loading pull requests" />
  if (p.state === 'error') return <Failed what="Could not load pull requests" why={p.message} />
  const { mine, waiting, nextCheckAt } = p.value
  // Risky first, as in the look: the rows a reader must not miss sit on top.
  const risky = (r: PrRow) => (r.review?.state === 'done' ? r.review.risks ?? 0 : -1)
  const sorted = [...waiting].sort((a, b) => risky(b) - risky(a))
  return (
    <Stack gap="md">
      {mine.length + waiting.length === 0 ? (
        <EmptyState icon="branch" title="No pull requests" description="None of your open workspaces has a pull request, and none is waiting for your review." />
      ) : (
        <Stack gap="md">
          <PrList title="Waiting for your review" rows={sorted} />
          <PrList title="Your pull requests" rows={mine} />
        </Stack>
      )}
      <Row justify="between" align="center">
        <Text muted size="xs">Next hourly check <RelativeTime at={nextCheckAt} /></Text>
        <Button size="xs" variant="ghost" icon="refresh" onPress={loadPrs}>Check now</Button>
      </Row>
    </Stack>
  )
}

function ConnectForm() {
  const f = read(form)
  const t = read(token)
  return (
    <Box border radius="md" padding="sm" gap="sm">
      <Heading level={3}>Connect a host</Heading>
      <Text muted size="xs">
        Signing in to gh or glab is enough. Otherwise paste a token: Tandem keeps it encrypted and sends it only to that host.
      </Text>
      <Select
        label="Host kind"
        value={f.kind}
        options={(Object.keys(KIND) as HostKind[]).map((k) => ({ value: k, label: KIND[k].label }))}
        onChange={(v) => pickHost(v as HostKind, KIND[v as HostKind].host)}
      />
      {f.kind === 'gitlab' ? (
        <Input label="GitLab address" value={f.host} placeholder="gitlab.example.com" onChange={(v) => update(form, (p) => ({ ...p, host: v }))} />
      ) : (
        <Text size="xs">{`Host: ${f.host}`}</Text>
      )}
      {f.kind === 'bitbucket' ? (
        <Input label="Atlassian account email" value={f.email} onChange={(v) => update(form, (p) => ({ ...p, email: v }))} />
      ) : null}
      <Input
        label={f.kind === 'bitbucket' ? 'API token' : 'Access token'}
        type="password"
        value={t}
        disabled={f.busy}
        invalid={!!f.error}
        onChange={(v) => set(token, v)}
        onSubmit={() => void connect()}
      />
      {f.error ? <Text tone="danger">{f.error}</Text> : null}
      <Row gap="sm">
        <Button size="sm" variant="solid" disabled={f.busy} onPress={connect}>{f.busy ? 'Connecting…' : 'Connect'}</Button>
      </Row>
    </Box>
  )
}

function Hosts() {
  const a = read(auth)
  if (a.state === 'loading') return <Skeleton lines={2} label="Loading sign-in state" />
  if (a.state === 'error') return <Failed what="Could not read sign-in state" why={a.message} />
  const out = a.value.some((h) => h.source === 'none')
  return (
    <Stack gap="sm">
      <Heading level={2}>Git hosts</Heading>
      {a.value.length ? (
        <List label="Git hosts and how Tandem signs in to each">
          {a.value.map((h) => (
            <ListItem
              key={h.host}
              icon={h.source === 'none' ? 'warning' : 'check'}
              title={h.host}
              description={
                h.source === 'cli' ? `Signed in with ${KIND[h.kind].cli} as ${h.login ?? 'unknown'}`
                : h.source === 'token' ? `Signed in with a token as ${h.login ?? 'unknown'}`
                : 'Not signed in. Press to connect.'
              }
              onPress={h.source === 'none' ? () => pickHost(h.kind, h.host) : undefined}
            >
              {h.problem ? <Text tone="warning" size="xs">{h.problem}</Text> : null}
            </ListItem>
          ))}
        </List>
      ) : (
        <Text muted>No git remotes found in your open workspaces.</Text>
      )}
      {out || !a.value.length ? <ConnectForm /> : null}
    </Stack>
  )
}

export default function Panel() {
  const p = read(prs)
  const a = read(auth)
  const toolsOff = p.state === 'ok' ? p.value.toolsOff : undefined
  const signedOut = a.state === 'ok' && a.value.length > 0 && a.value.every((h) => h.source === 'none')
  const n = read(notice)
  return (
    <Stack gap="md">
      {toolsOff ? <ToolsOff why={toolsOff} /> : null}
      {n ? <Text tone="danger">{n}</Text> : null}
      {signedOut ? <Hosts /> : null}
      <Pulls />
      {signedOut ? null : <Separator />}
      {signedOut ? null : <Hosts />}
    </Stack>
  )
}
