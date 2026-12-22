// Task 4: the sidebar panel, built to the Risk first look (docs/looks/README.md).
// Sign-in per host, the Connect form, the pull request lists with Open review, and the "tools are off" notice.
import {
  Badge, Box, Button, EmptyState, Heading, Input, List, ListItem, RelativeTime, Row, Select, Separator, Skeleton, Stack, Switch, Text,
  atom, plugin, read, set, update,
} from 'orca'
import type { PanelContext, PluginRequestOutput } from 'orca'
import type { HostKind, Repo, Row as PrRow } from './core/model.ts'

type Host = PluginRequestOutput<'auth.status'>['hosts'][number]
type Prs = PluginRequestOutput<'prs.list'>
type Load<T> = { state: 'loading' } | { state: 'error'; message: string } | { state: 'ok'; value: T }

const auth = atom<Load<Host[]>>({ state: 'loading' })
const prs = atom<Load<Prs>>({ state: 'loading' })
const notice = atom('') // a failed Open review, Resume or Forget token
const resuming = atom(false)
const forgetting = atom('') // the host whose "Forget token" waits for a second press
const forgetBusy = atom(false)
const switching = atom('') // the repository whose switch is being changed
const showForm = atom(false) // the Connect form, once some host is signed in
const form = atom({ kind: 'github' as HostKind, host: 'github.com', email: '', busy: false, emailError: '', tokenError: '', error: '' })
// The token lives only here, unkeyed (not persisted, not kept across a reload), with the host it was typed for.
// It is emptied the moment it is sent, and whenever the host kind or host changes.
const token = atom({ value: '', for: '' })

// `needs`: what a token must allow, per host (docs/domain.md, "Auth"). A token that can only read signs in but cannot post.
const KIND: Record<HostKind, { label: string; host: string; cli?: string; needs: string }> = {
  github: { label: 'GitHub', host: 'github.com', cli: 'gh', needs: 'A fine-grained token needs Pull requests read and write, Contents read and write (to merge), Commit statuses read (to show checks) and Issues read; a classic token needs repo.' },
  gitlab: { label: 'GitLab', host: 'gitlab.com', cli: 'glab', needs: 'The token needs the api scope; read_api cannot post.' },
  bitbucket: { label: 'Bitbucket Cloud', host: 'bitbucket.org', needs: 'The API token needs read:pullrequest, write:pullrequest, read:repository and read:user (all :bitbucket).' },
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e))
const signedIn = (h: Host) => h.source !== 'none' && !!h.login // a token the host refused has no login
const target = (f: { kind: HostKind; host: string }) => `${f.kind}:${f.host}`
const urlOf = (text: string) => {
  try {
    return new URL(text.trim().includes('://') ? text.trim() : `https://${text.trim()}`)
  } catch {
    return null
  }
}
const hostOf = (text: string) => urlOf(text)?.host.toLowerCase().replace(/\.(?=:|$)/, '') ?? '' // as the worker names it: no trailing dot
// A host the user added (a GitLab of their own): forgetting its token forgets the host too.
const added = (h: { host: string }) => !Object.values(KIND).some((k) => k.host === h.host)
const canForget = (h: Host) => h.tokenStored || added(h) // every added host can be taken out again

// Only the answer to the latest request counts: an older one that arrives late is dropped.
let authSeq = 0
let prsSeq = 0
// fresh: a person asked (Check now, Try again, Connect), so the worker asks a "not signed in" host again.
async function loadAuth(fresh = false) {
  const n = ++authSeq
  try {
    const hosts = (await plugin.request('auth.status', { fresh })).hosts
    if (n === authSeq) set(auth, { state: 'ok', value: hosts })
  } catch (e) {
    if (n === authSeq) set(auth, { state: 'error', message: message(e) })
  }
}
async function loadPrs() {
  const n = ++prsSeq
  try {
    const value = await plugin.request('prs.list')
    if (n === prsSeq) set(prs, { state: 'ok', value })
  } catch (e) {
    if (n === prsSeq) set(prs, { state: 'error', message: message(e) })
  }
}
function reload(fresh = true) {
  set(auth, { state: 'loading' })
  set(prs, { state: 'loading' })
  return Promise.all([loadAuth(fresh), loadPrs()])
}

const clearToken = () => set(token, { value: '', for: '' })

export function setup(ctx: PanelContext) {
  clearToken()
  ctx.subscriptions.push(plugin.on('prs.changed', () => void loadPrs()))
  // Opening the panel is a load, not a person asking again. A first list with workspaces not checked in time (a cold
  // start with many workspaces) is asked for once more by itself; the first answer stays on screen meanwhile.
  void reload(false).then(() => {
    const p = read(prs)
    const a = read(auth)
    // Signed in nowhere, every workspace is "not checked": asking again would change nothing.
    if (p.state === 'ok' && p.value.unchecked && a.state === 'ok' && a.value.some(signedIn)) return loadPrs()
  })
  return clearToken
}

async function connect() {
  const f = read(form)
  const t = read(token)
  const secret = t.value.trim() // a pasted token often brings spaces or a newline
  const email = f.email.trim()
  // GitLab may go without a token: adding the address is enough when glab is signed in to it.
  const noToken = !secret && f.kind === 'gitlab'
  const errors = {
    tokenError: noToken ? '' : !secret ? 'Paste a token first.' : t.for !== target(f) ? 'The host changed: paste the token again.' : '',
    emailError: f.kind === 'bitbucket' && !/^[^\s@]+@[^\s@]+$/.test(email) ? 'Enter the email of your Atlassian account.' : '',
    error: f.kind === 'gitlab' && !hostOf(f.host) ? 'Enter the GitLab address, such as gitlab.example.com.' : '',
  }
  if (errors.tokenError || errors.emailError || errors.error) {
    if (errors.tokenError && secret) clearToken()
    return update(form, (p) => ({ ...p, ...errors }))
  }
  clearToken() // cleared as it is sent, whatever the answer
  update(form, (p) => ({ ...p, busy: true, emailError: '', tokenError: '', error: '' }))
  let host = f.kind === 'gitlab' ? hostOf(f.host) : f.host
  let addedNow = false // only a host this press added is taken out again when it fails
  try {
    const known = read(auth)
    if (f.kind === 'gitlab' && !(known.state === 'ok' && known.value.some((h) => h.host === host))) {
      // A GitLab may live under a path (https://code.example.org/gitlab): keep it.
      const path = urlOf(f.host)?.pathname.replace(/\/+$/, '') ?? ''
      const answer = await plugin.request('hosts.add', { webUrl: `https://${host}${path}` })
      host = answer.host
      addedNow = answer.added // false when the worker had it listed already (an out-of-date list here)
    }
    if (noToken) {
      // With no token, glab must be signed in to exactly this host; else nothing is kept and the form says why.
      const row = (await plugin.request('auth.status', { fresh: true })).hosts.find((h) => h.host === host)
      if (row?.source !== 'cli') {
        // A host that did not answer says so; only a real "no" says glab is not signed in.
        throw new Error(row?.problem ?? `glab is not signed in to ${host}. Paste a token for it, or run glab auth login --hostname ${host} and connect again.`)
      }
    } else {
      await plugin.request('auth.setToken', { host, kind: f.kind, token: secret, ...(f.kind === 'bitbucket' ? { email } : {}) })
    }
    update(form, (p) => ({ ...p, busy: false }))
    set(showForm, false)
    await reload()
  } catch (e) {
    if (addedNow) await plugin.request('auth.clearToken', { host }).catch(() => {}) // also forgets the host it added
    // A host this press added is out of the list again, so Check now cannot try it: Connect does.
    const said = addedNow ? message(e).replace('Check now tries again.', 'Press Connect to try again.') : message(e)
    // A worker message should never hold the token; mask it here too, so a slip cannot reach the screen.
    update(form, (p) => ({ ...p, busy: false, error: secret ? said.split(secret).join('•••') : said }))
    await loadAuth(true) // the panel's list is the worker's again, whatever happened
  }
}

function pickHost(kind: HostKind, host: string) {
  clearToken()
  set(showForm, true)
  update(form, (p) => ({ ...p, kind, host, emailError: '', tokenError: '', error: '' }))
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
  if (read(resuming)) return
  set(resuming, true)
  set(notice, '')
  try {
    await plugin.request('tools.resume')
    update(prs, (p) => (p.state === 'ok' ? { ...p, value: { ...p.value, toolsOff: undefined } } : p))
  } catch (e) {
    set(notice, `Could not resume agent tools: ${message(e)}`)
  } finally {
    set(resuming, false)
  }
}

async function forget(host: string) {
  if (read(forgetBusy)) return
  set(forgetBusy, true)
  set(notice, '')
  try {
    await plugin.request('auth.clearToken', { host })
    update(auth, (a) =>
      a.state === 'ok'
        ? { ...a, value: a.value.filter((h) => !(h.host === host && added(h))).map((h) => (h.host === host ? { ...h, source: 'none' as const, login: undefined, problem: undefined, tokenStored: false } : h)) }
        : a,
    )
  } catch (e) {
    set(notice, `Could not forget ${added({ host }) ? host : `the token for ${host}`}: ${message(e)}`)
  } finally {
    set(forgetBusy, false)
    set(forgetting, '')
  }
}

// Not a warning Callout: Orca draws its title in #ca8a04, 2.8:1 on light. Warning-tone Text is 5.0:1 (docs/looks/README.md).
function ToolsOff({ why }: { why: 'port' | 'tripwire' }) {
  const busy = read(resuming)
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
            Tandem got a call that used an agent's call id a second time, or that named another tool or input than Orca
            announced, or it could not read its own record of past calls. So it turned its agent tools off. A program on this
            computer that copies an agent's calls causes such a call, and so does a call that is sent twice.
          </Text>
          <Text>
            If the tools went off before you updated to Tandem 0.1.2, an agent in an Orca chat may have been the cause. Such
            a call is now refused by itself.
          </Text>
          <Text>Check what was running at the time before you resume.</Text>
          <Row gap="sm">
            <Button size="xs" variant="solid" disabled={busy} onPress={resume}>{busy ? 'Resuming…' : 'Resume agent tools'}</Button>
          </Row>
        </Stack>
      )}
    </Box>
  )
}

// Calls refused by themselves since Tandem started. There is nothing for the person to do, so: muted, and no button.
function Unannounced({ count, lastAt }: { count: number; lastAt: number }) {
  const t = new Date(lastAt)
  const time = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`
  const day = t.toDateString() === new Date().toDateString() ? '' : `on ${t.toDateString().slice(4, 10)} ` // "Dec 21"
  return <Text muted size="xs">{`Refused ${count} ${count === 1 ? 'call' : 'calls'} that Orca did not announce, last ${day}at ${time}. Usually an agent in a chat.`}</Text>
}

function Failed({ what, why }: { what: string; why: string }) {
  return (
    <Box border="danger" radius="md" padding="sm" gap="xs">
      <Text weight="semibold">{what}</Text>
      <Text muted>{why}</Text>
      <Row gap="sm"><Button size="xs" variant="outline" icon="refresh" onPress={() => reload()}>Try again</Button></Row>
    </Box>
  )
}

// How many risks a finished review found: a whole number from 0, or null when the worker gave no such count.
const riskCount = (r: PrRow) => (r.review?.state === 'done' && Number.isSafeInteger(r.review.risks) && r.review.risks! >= 0 ? r.review.risks! : null)
const badge = (r: PrRow) => {
  const v = r.review
  if (!v) return null
  // "Nothing risky" is a claim: only for a count of exactly 0, never for a count that is missing or not a count.
  if (v.state === 'done') {
    const n = riskCount(r)
    return n === 0 ? <Badge tone="success">Nothing risky</Badge> : n === null ? <Badge tone="warning">Risks not counted</Badge> : <Badge tone="warning">{`${n} risky`}</Badge>
  }
  if (v.state === 'running') return <Badge tone="accent">AI reviewing</Badge>
  if (v.state === 'queued') return <Badge tone="neutral">AI queued</Badge>
  if (v.state === 'failed') return <Badge tone="danger">AI review failed</Badge>
  return <Badge tone="neutral">AI state unknown</Badge>
}

const repoKey = (r: Repo) => `${r.kind}:${r.host}/${r.path}`

// The per-repository switch: one call for the repository named beside it, and nothing else.
async function setSwitch(repo: Repo, value: boolean) {
  if (read(switching)) return
  set(switching, repoKey(repo))
  set(notice, '')
  try {
    await plugin.request('repo.setAgentsMayApprove', { repo, value })
    update(prs, (p) =>
      p.state === 'ok' ? { ...p, value: { ...p.value, repos: p.value.repos?.map((e) => (repoKey(e.repo) === repoKey(repo) ? { ...e, agentsMayApprove: value } : e)) } } : p,
    )
  } catch (e) {
    set(notice, `Could not change the switch for ${repo.path}: ${message(e)}`)
  } finally {
    set(switching, '')
  }
}

function Approvals({ repos }: { repos: { repo: Repo; agentsMayApprove: boolean }[] }) {
  const busy = read(switching)
  return (
    <Stack gap="sm">
      <Heading level={2}>Agent approvals</Heading>
      <Text muted size="xs">
        On, it lets any agent in an Orca terminal approve this repository's pull requests through Tandem, including
        automations and agents started by other agents. An AI review Tandem runs never approves. Text in a pull request, its
        comments or its issues can sway an agent. Pull requests from forks are excluded.
      </Text>
      <Text size="xs" weight="semibold">Do not turn this on where an approval merges a pull request by itself.</Text>
      {repos.map((e) => (
        <Stack key={repoKey(e.repo)} gap="xs">
          <Text size="xs" weight="semibold">{`${e.repo.host}/${e.repo.path}`}</Text>
          <Switch
            label={`Let agents approve in this repository (${e.repo.host}/${e.repo.path})`}
            checked={e.agentsMayApprove}
            disabled={!!busy}
            onChange={(v) => void setSwitch(e.repo, v)}
          />
        </Stack>
      ))}
    </Stack>
  )
}

// The riskiest pull request waiting for you, called out above the list. Words carry it, not the border's colour.
function Riskiest({ rows }: { rows: PrRow[] }) {
  const top = rows.find((r) => (riskCount(r) ?? 0) > 0)
  if (!top) return null
  const n = riskCount(top)!
  return (
    <Box border="warning" radius="md" padding="sm" gap="xs">
      <Text tone="warning" weight="semibold">{`#${top.ref.number} has ${n} risky ${n === 1 ? 'part' : 'parts'}`}</Text>
      <Text>{top.title}</Text>
      <Row gap="sm"><Button size="xs" variant="solid" onPress={() => open(top)}>{`Open review of #${top.ref.number}`}</Button></Row>
    </Box>
  )
}

// Risky first, then the ones whose risk is not known yet, then "Nothing risky" last, as in the look.
const rank = (r: PrRow) => {
  const n = riskCount(r)
  return n === 0 ? -1 : (n ?? 0)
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

function Pulls({ anySignedIn }: { anySignedIn: boolean }) {
  const p = read(prs)
  if (p.state === 'loading') return <Skeleton lines={4} label="Loading pull requests" />
  if (p.state === 'error') return <Failed what="Could not load pull requests" why={p.message} />
  const { mine, waiting, nextCheckAt, unchecked, waitingIncomplete, hiddenWaiting, hiddenUnknown, repos } = p.value
  const sorted = [...waiting].sort((a, b) => rank(b) - rank(a))
  // Signed in nowhere, every workspace counts as not checked: then the sign-in text is what is true, not "not checked".
  const partial = !!unchecked && anySignedIn
  return (
    <Stack gap="md">
      {mine.length + waiting.length === 0 ? (
        waitingIncomplete || partial || hiddenWaiting ? null : anySignedIn ? ( // "none" is not known while some were not checked
          <EmptyState icon="branch" title="No pull requests" description="None of your open workspaces has a pull request, and none is waiting for your review. Tandem looks only in the repository your origin remote points at, so a pull request from your fork to another project is not found." />
        ) : (
          <EmptyState icon="branch" title="Sign in to see pull requests" description="Connect a git host above, or sign in to gh or glab." />
        )
      ) : (
        <Stack gap="md">
          <Riskiest rows={sorted} />
          <PrList title="Waiting for your review" rows={sorted} />
          <PrList title="Your pull requests" rows={mine} />
        </Stack>
      )}
      {waitingIncomplete ? <Text size="xs">Could not read all the pull requests waiting for your review. Check now tries again.</Text> : null}
      {hiddenWaiting ? (
        <Text size="xs">{`${hiddenWaiting} more ${hiddenWaiting === 1 ? 'waits' : 'wait'} for your review in a project hidden in Orca. Show the project in Orca to list ${hiddenWaiting === 1 ? 'it' : 'them'}.`}</Text>
      ) : null}
      {hiddenUnknown && anySignedIn ? (
        <Text size="xs">{`${hiddenUnknown === 'orca' ? 'Orca did not say which projects are hidden' : 'Git did not answer in time for a project hidden in Orca'}, so pull requests of hidden projects may be listed. Check now tries again.`}</Text>
      ) : null}
      {partial ? (
        <Text size="xs">{`${unchecked} ${unchecked === 1 ? 'workspace was' : 'workspaces were'} not checked in time, so the list may be incomplete. Check now tries again.`}</Text>
      ) : null}
      <Row justify="between" align="center">
        <Text muted size="xs">Next hourly check <RelativeTime at={nextCheckAt} /></Text>
        <Button size="xs" variant="ghost" icon="refresh" onPress={() => reload()}>Check now</Button>
      </Row>
      {repos?.length ? <Approvals repos={repos} /> : null}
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
        Signing in to gh or glab is enough; for a GitLab of your own that glab is signed in to, enter its address and leave
        the token empty. Otherwise paste a token. Tandem sends it only to that host and keeps it in Orca's encrypted
        secrets, or only until Orca restarts on a computer with no keychain.
      </Text>
      <Select
        label="Host kind"
        value={f.kind}
        options={(Object.keys(KIND) as HostKind[]).map((k) => ({ value: k, label: KIND[k].label }))}
        onChange={(v) => pickHost(v as HostKind, KIND[v as HostKind].host)}
      />
      {f.kind === 'gitlab' ? (
        <Input
          label="GitLab address"
          value={f.host}
          placeholder="gitlab.example.com"
          invalid={!!f.error && !hostOf(f.host)}
          onChange={(v) => {
            clearToken()
            update(form, (p) => ({ ...p, host: v }))
          }}
        />
      ) : (
        <Text size="xs">{`Host: ${f.host}`}</Text>
      )}
      {f.kind === 'bitbucket' ? (
        <Stack gap="xs">
          <Input label="Atlassian account email" value={f.email} invalid={!!f.emailError} onChange={(v) => update(form, (p) => ({ ...p, email: v, emailError: '' }))} />
          {f.emailError ? <Text tone="danger" size="xs">{f.emailError}</Text> : null}
        </Stack>
      ) : null}
      <Stack gap="xs">
        <Input
          label={f.kind === 'bitbucket' ? 'API token' : 'Access token'}
          type="password"
          value={t.value}
          disabled={f.busy}
          invalid={!!f.tokenError}
          onChange={(v) => {
            set(token, { value: v, for: target(read(form)) })
            update(form, (p) => ({ ...p, tokenError: '' }))
          }}
          onSubmit={() => void connect()}
        />
        <Text muted size="xs">{KIND[f.kind].needs}</Text>
        {f.tokenError ? <Text tone="danger" size="xs">{f.tokenError}</Text> : null}
      </Stack>
      {f.error ? <Text tone="danger">{f.error}</Text> : null}
      <Row gap="sm">
        <Button size="sm" variant="solid" disabled={f.busy} onPress={connect}>{f.busy ? 'Connecting…' : 'Connect'}</Button>
      </Row>
    </Box>
  )
}

function ForgetToken({ host }: { host: string }) {
  if (read(forgetting) !== host) {
    return <Button size="xs" variant="ghost" onPress={() => set(forgetting, host)}>{added({ host }) ? 'Forget host' : 'Forget token'}</Button>
  }
  const busy = read(forgetBusy)
  return (
    <Stack gap="xs">
      <Text size="xs">{added({ host }) ? `Forget ${host}, and its token if one is kept? Add it again to use it.` : `Forget the token for ${host}? Tandem will ask for one again.`}</Text>
      <Row gap="sm">
        <Button size="xs" variant="solid" tone="danger" disabled={busy} onPress={() => forget(host)}>{busy ? 'Forgetting…' : 'Forget'}</Button>
        <Button size="xs" variant="ghost" disabled={busy} onPress={() => set(forgetting, '')}>Keep it</Button>
      </Row>
    </Stack>
  )
}

function Hosts() {
  const a = read(auth)
  if (a.state === 'loading') return <Skeleton lines={2} label="Loading sign-in state" />
  if (a.state === 'error') return <Failed what="Could not read sign-in state" why={a.message} />
  const anySignedIn = a.value.some(signedIn)
  const rows = a.value.filter((h) => signedIn(h) || h.needed || h.tokenStored)
  return (
    <Stack gap="sm">
      <Heading level={2}>Git hosts</Heading>
      {rows.length ? (
        <List label="Git hosts and how Tandem signs in to each">
          {rows.map((h) => (
            <ListItem
              key={h.host}
              icon={signedIn(h) ? 'check' : 'warning'}
              title={h.host}
              description={
                !signedIn(h) ? (canForget(h) ? 'Not signed in.' : 'Not signed in. Press to connect.')
                : h.source === 'cli' ? `Signed in with ${KIND[h.kind].cli} as ${h.login}`
                : h.kind !== 'github' ? 'Signed in with a token' // Bitbucket's login is an account id, a GitLab project token's a bot name: both read like the token itself
                : `Signed in with a token as ${h.login}`
              }
              onPress={signedIn(h) || canForget(h) ? undefined : () => pickHost(h.kind, h.host)} // a pressable row cannot hold the Forget button
            >
              {h.problem ? <Text tone="warning" size="xs">{h.problem}</Text> : null}
              {!signedIn(h) && canForget(h) ? <Button size="xs" variant="outline" onPress={() => pickHost(h.kind, h.host)}>{`Connect ${h.host}`}</Button> : null}
              {canForget(h) ? <ForgetToken host={h.host} /> : null}
            </ListItem>
          ))}
        </List>
      ) : null}
      {anySignedIn && !read(showForm) ? (
        <Row gap="sm"><Button size="xs" variant="outline" icon="add" onPress={() => set(showForm, true)}>Connect another host</Button></Row>
      ) : (
        <ConnectForm />
      )}
    </Stack>
  )
}

export default function Panel() {
  const p = read(prs)
  const a = read(auth)
  const toolsOff = p.state === 'ok' ? p.value.toolsOff : undefined
  const anySignedIn = a.state === 'ok' && a.value.some(signedIn)
  const signedOut = a.state === 'ok' && !anySignedIn
  const n = read(notice)
  return (
    <Stack gap="md">
      {toolsOff ? <ToolsOff why={toolsOff} /> : null}
      {n ? <Text tone="danger">{n}</Text> : null}
      {signedOut ? <Hosts /> : null}
      <Pulls anySignedIn={anySignedIn || a.state !== 'ok'} />
      {signedOut ? null : <Separator />}
      {signedOut ? null : <Hosts />}
      {p.state === 'ok' && p.value.unannounced ? <Unannounced {...p.value.unannounced} /> : null}
    </Stack>
  )
}
