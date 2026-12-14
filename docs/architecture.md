# Tandem: architecture (first version)

Built on [brief.md](brief.md) (as changed on 14 Dec 2026), [platform.md](platform.md) (pull request 1, still in review) and [domain.md](domain.md). Terms: [GLOSSARY.md](../GLOSSARY.md).

Facts are used in three grades. **Confirmed**: run in the spike. **Docs**: stated by `orca skills get orca-plugin-authoring --full` but not run. **Unsettled**: questioned in the review of pull request 1 and being re-probed. Every docs or unsettled fact this design leans on is in [Unproven facts](#unproven-facts-and-their-fallbacks) with the task that proves it and a named fallback.

## Stack

- One Orca plugin at the **repository root** (`orca-plugin.json`), `execution: "trusted-worker"`, `engines.orca: ">=1.4.276"` (the release that reads `mcpServers`).
- TypeScript, loaded by Orca as written: **no build step, no bundler, no runtime dependency**. Dev dependencies: `typescript` and `@types/node` only. `fetch`, `node:net`, `node:child_process` and `node:test` cover the rest; the MCP protocol is a few JSON-RPC messages written by hand, as the spike did.
- Relative imports carry the `.ts` extension, so one file loads in Orca, in `node --test` (Node 24 strips types) and in `tsc`.

## Parts and how they talk

```mermaid
flowchart LR
  P[Sidebar panel<br/>src/panel.tsx] -- plugin.request --> W
  E[Review tab<br/>custom editor<br/>editor/review.html] -- plugin.request --> W
  W -- panels.post --> P
  W -- panels.post --> E
  A[Agent in an Orca terminal] -- stdio MCP --> B[Bridge<br/>node -e, 5 lines]
  B -- named pipe / Unix socket --> W[Worker<br/>src/worker.ts]
  O[Orca] -- hooks, events --> W
  W -- agent.launch, editor.open --> O
  W -- gh api / glab api / HTTPS --> H[(GitHub, GitLab, Bitbucket)]
```

| Part | What it is | What it does |
|---|---|---|
| **Worker** | `src/worker.ts`, one Node process, kept running by a status bar item | Everything that matters: host calls, credentials, the approval rule, review runs, timers. The only part that talks to a host or posts anything. |
| **Sidebar panel** | `src/panel.tsx`, components panel (Orca's own controls) | Lists pull requests, shows each host's sign-in state, takes a token, holds the per-repository switch. |
| **Review tab** | `editor/review.html` + `review.ts` + `review.css`, a custom editor for `*.tandem-review` | Summary at the top, changed files, diff, line comments, approve / ask for changes, the one-off button. |
| **Agent tools** | MCP tools served by the worker; a tiny stdio bridge connects each agent to it | Lets agents read the pull request, comment, recommend, submit a review and (when allowed) approve. |

**Panel and tab to worker**: `plugin.request(name, input)` answered by `orca.panels.handle` (confirmed for both). Worker to screens: `orca.panels.post`. Answers are at most 1 MiB, so a diff is fetched one file at a time.

**The review tab is a file.** A custom editor opens only files, so the worker writes a pointer file `<workspace>/.tandem/<host>-<repo>-<number>.tandem-review` holding `{"v":1,"host":…,"repo":…,"number":…}` and nothing else, then calls `editor.open`. The tab reads the pointer and asks the worker for the data; it never edits the file. The worker adds `.tandem/` once to the repository's local `info/exclude` (found with `git rev-parse --git-path info/exclude`), so the file does not show in `git status` or get swept up by an agent's `git add -A`, and nothing is committed.

**How the MCP server process reaches the worker.** Orca starts one stdio MCP process per agent session, separate from the worker (confirmed). An installed plugin cannot name an absolute script path in its manifest (unsettled, review ask 2), so there is no script:

- The worker listens on a local endpoint that only this user can reach: `\\.\pipe\tandem-<user>` on Windows, `~/.tandem/agent.sock` (folder mode 0700) elsewhere.
- The manifest's MCP entry is `command: "node"`, `args: ["-e", "<bridge>"]`. The bridge is about five lines: connect to that endpoint, send one hello line with the caller's Orca environment (`AI_AGENT`, `ORCA_WORKSPACE_ID`, `ORCA_TERMINAL_HANDLE`), then pipe stdin to the socket and the socket to stdout.
- The worker speaks MCP itself (newline-delimited JSON-RPC is the same framing on stdio and on the socket). All tool logic lives in the worker, in `src/mcp/server.ts`, as one pure function `handle(message, caller)`.
- **Fallback if the bridge fails its check:** the same `handle` behind `http://127.0.0.1:<fixed port>/mcp`, declared with `mcpServers.url`. It must then refuse any request that has an `Origin` header or a `Host` other than `127.0.0.1:<port>` (so a web page cannot call it), and the caller is named by `initialize.clientInfo` instead of the environment. A relative script path is the third option, only if a probe shows the MCP process starts in the plugin folder.

**Who is acting is decided by the door, never by the message.** A request that arrives over the agent endpoint is an agent's. A request that arrives over `plugin.request` is a person's. No field in any request says "I am a person", and no agent tool can change a setting or an allowance. This is what makes the approval rule hold (below).

Workspaces on SSH or WSL hosts are skipped everywhere: the bridge there cannot reach a worker on this computer, and Orca reports no hooks for them.

## One model, three hosts

`src/core/model.ts`, host-neutral, in the glossary's words:

```ts
type HostKind = 'github' | 'gitlab' | 'bitbucket'
type Repo = { kind: HostKind; host: string; path: string }   // 'owner/repo', 'group/sub/project', 'workspace/repo'
type PullRequestRef = Repo & { number: number }               // GitLab iid, Bitbucket id
type PullRequest = {
  ref: PullRequestRef; url: string; title: string; body: string; author: string
  state: 'open' | 'merged' | 'closed'; draft: boolean; fromFork: boolean
  head: { sha: string; branch: string }; base: { sha: string; branch: string }; startSha?: string
  reviewers: { login: string; verdict: Verdict }[]
  size: { files: number; additions: number; deletions: number }
}
type Verdict = 'approved' | 'changes_requested' | 'none'
type ChangedFile = { path: string; oldPath?: string; status: 'added' | 'modified' | 'deleted' | 'renamed'
  additions: number; deletions: number; patch?: string }      // no patch = not shown, never "empty"
type Anchor = { path: string; oldPath?: string; side: 'new' | 'old'; newLine?: number; oldLine?: number
  headSha: string; baseSha: string; startSha?: string }
type Actor = { kind: 'person'; login: string } | { kind: 'agent'; name: string; login: string }
type Comment = { id: string; actor: Actor; body: string; createdAt: string; url: string }
type Thread = { id: string; anchor?: Anchor; outdated: boolean; resolved: boolean; comments: Comment[] }
```

`src/hosts/adapter.ts`: one interface, three adapters (`github.ts`, `gitlab.ts`, `bitbucket.ts`). Every call is the one named for that host in domain.md.

```ts
interface HostAdapter {
  me(): Promise<string>
  pullRequestForBranch(repo: Repo, branch: string, headSha: string): Promise<PullRequestRef | null>
  awaitingMyReview(repos: Repo[]): Promise<PullRequestRef[]>
  pullRequest(ref: PullRequestRef): Promise<PullRequest>
  files(ref: PullRequestRef): Promise<{ files: ChangedFile[]; complete: boolean }>
  threads(ref: PullRequestRef): Promise<Thread[]>              // line threads and pull-request-level comments, all pages
  comment(ref: PullRequestRef, anchor: Anchor | null, body: string): Promise<Comment>
  editComment(ref: PullRequestRef, id: string, body: string): Promise<void>
  approve(ref: PullRequestRef, headSha: string, note?: string): Promise<void>
  requestChanges(ref: PullRequestRef, headSha: string, body: string): Promise<void>
  context(ref: PullRequestRef): Promise<{ readme: string; docs: { path: string; text: string }[]
    merged: { number: number; title: string }[]; issues: { title: string; body: string; url: string }[] }>
}
```

Host quirks stay inside the adapter that has them: GitLab's `position` object and its quick-action lines (a leading `/` is neutralised on **every** body sent to GitLab), GitHub's GraphQL call for linked issues, Bitbucket's missing commit SHA on comments (re-read the head just before posting). `context` reads README and docs from the host at the **target** branch, as domain.md says, and caps what it returns (README 8 KB, five docs files, 16 KB in all).

Under the adapters sits one small seam, `Transport = (request) => Promise<{ status, headers, body }>`, with two real implementations in `src/hosts/transport.ts`:

- **CLI**: `gh api` / `glab api --hostname <host>` with `--include`, the body on stdin. Tandem never sees the CLI's token. Arguments are only paths built from checked ids; text from a pull request is never an argument.
- **HTTPS**: `fetch` with the stored token (`Authorization: Bearer` for GitHub, `PRIVATE-TOKEN` for GitLab, Basic email + token for Bitbucket). Redirects are followed only to the same host.

**Auth order per host** (`src/hosts/auth.ts`), checked when first needed and again after a 401 or a new token:

1. GitHub: `gh auth status --hostname github.com` succeeds → CLI transport. GitLab: `glab auth status --hostname <host>` succeeds → CLI transport. Bitbucket has no CLI step.
2. Else a token in the plugin's secrets under `token:<host>` → HTTPS transport.
3. Else the panel shows a "Connect" form for that host. The token goes panel → worker (`auth.setToken`), is checked with `me()`, then stored with `secrets.set`. It is never written to storage, logs, panel events or tool results, and no request returns it.

A CLI that is missing or not on `PATH` (glab here; gh on a Mac started from the Dock, unchecked) simply fails step 1 and falls to step 2.

**Which host is a remote** (`src/core/repos.ts`, from `git remote get-url origin` in each local Orca workspace): `github.com`, `gitlab.com` and `bitbucket.org` by name. Any other host is GitLab only after the user adds it in the panel with its web URL, or `glab` is signed in to it; the worker confirms with `GET <url>/api/v4/version`. A token is sent only to the host it was saved for, over https.

## How each brief line is met

| # | Brief | How |
|---|---|---|
| 1 | Summary, at most 7 bullets, also one comment on the PR | The review agent returns bullets as data; the worker renders them and creates or edits the one summary comment (see [AI review](#the-ai-summary-and-automatic-review)). The tab shows that comment's bullets at the top. |
| 2 | Review screen as a full tab; sidebar lists PRs | Sidebar panel lists; "Open" writes the pointer file and opens the custom editor. Diff rows are clickable; a click opens a comment box; Approve and Ask for changes post the verdict at the head commit shown. |
| 3 | Agents read, comment and recommend through the same actions | `src/core/actions.ts` is the one set of actions. Screens call them as a person, agent tools call them as an agent. Tools: `tandem_get_pull_request`, `tandem_get_diff`, `tandem_get_context`, `tandem_comment` (with an optional recommendation), `tandem_review`, `tandem_submit_review`, `tandem_approve`. |
| 4 | Who left it | Every body posted through an agent tool gets the marker `[//]: # (tandem:v1 actor=agent name=<agent>)` and a visible last line "Left by <agent> via Tandem". On read, a marker means agent; none means person. |
| 5 | Only people approve unless allowed | One `approve` action in the worker, one policy function, see [The approval rule](#the-approval-rule). The switch is in the panel, stored per repository. |
| 6 | Automatic review | Three triggers into one `requestReview(pr, why)`: tool hook and agent-finished event; a timer; the button and the `tandem_review` tool. It runs on the `reviewAgent` setting (default `claude`). |
| 7 | Three hosts, CLI first, else token | Adapters and auth order above. |
| 8 | Everything is posted to the host | The host is the only store of comments, verdicts and the summary. Tandem keeps no copy; its own storage holds only settings and the review ledger. |

## The AI summary and automatic review

**Which agent.** `settings.reviewAgent`, an enum in Orca's Settings, default `claude`. An agent id is offered only after it has been shown to receive Tandem's tools (Claude Code is confirmed; Codex is checked in task 11).

**One review run** (`src/core/review.ts`), for one pull request at one head commit:

1. Read the pull request. Stop if it is closed; an automatic trigger also stops on a draft.
2. **Never twice.** The key is (pull request, head SHA). Stop if the ledger entry `run:<host>/<repo>#<n>` has this head and is `running` or `done`. Else read the summary comment: if its marker names this head, someone's Tandem already reviewed it; record `done` and stop. Starts are also serialised in memory per pull request, so two triggers in the same second make one run. A `failed` head is retried only on request, never automatically.
3. Write the ledger entry (`running`, a random run id, the head SHA) **before** launching.
4. `agent.launch({ workspaceId, agent, prompt })` in a local workspace of that repository (the one on the PR's branch if there is one). The prompt is a fixed template holding only the pull request URL and the run id. No text from the pull request is in it.
5. The agent reads through the tools and calls **`tandem_submit_review`** once. That call is how the result comes back as data:
   ```ts
   { run: string
     bullets: { topic: 'product' | 'recent' | 'change' | 'risk' | 'check' | 'size'; text: string }[]  // all six topics, at most 7
     comments: { path: string; side: 'new' | 'old'; line: number; body: string }[]                    // at most 20
     recommendation: 'approve' | 'request_changes' | 'comment'
     notRead: string[] }                                                                              // files it did not read
   ```
   The worker checks the run id, the shape and the limits, and that every comment sits on a line of the diff at the run's head. A bad submit is refused with the reason, so the agent can fix and resend. If the head moved while the agent worked, the result is dropped and a new run is asked for.
6. The worker posts the line comments (each with the agent marker), then the summary, then marks the run `done`. It records each comment as posted, so a retry after a failure does not post it again. Writes go one at a time per host and honour `retry-after`.
7. A run that is still `running` after 20 minutes, or whose agent reports `done` without a submit, becomes `failed`; the tab says so and offers the button.

One run at a time; waiting runs queue in the order on request, push, hourly.

**The summary comment.** The worker writes the body itself from the bullets: a heading, the bullets with their topic labels, the recommendation as words ("Agent recommends: approve"), the files not read, a visible "Written by <agent> via Tandem at <short sha>", and the marker `[//]: # (tandem:v1 summary head=<sha> actor=agent name=<agent>)`. To find it, list all pages of pull-request-level comments and take the oldest whose body has the `tandem:v1 summary` marker. If there is one, edit it; if not, create it. A second one is never created. If the host refuses the edit (it is a teammate's comment), the summary is shown in Orca only, with a note naming whose comment is on the host. A recommendation is text in this comment: it is never a verdict on the host.

**Triggers** (`src/core/triggers.ts`), all ending in `requestReview`:

- `agent.tool.after` for **any** agent, when the tool is a shell command matching `git push`, `gh pr create` or `glab mr create`: look up the pull request for that workspace's branch and pushed head. Not filtered by agent name, so if Codex turns out to fire the hook (unsettled, review ask 1) it gets instant review with no change.
- `agent.status.changed` with state `done`: the same lookup, but only when that workspace's pushed head differs from the last one checked (one local `git` call, no host call otherwise).
- A timer that wakes every 5 minutes and runs the hourly check when `hourly.lastAt` in storage is an hour old (so a restarted worker catches up): `awaitingMyReview` over the repositories of local Orca projects.
- `review.run` from the tab's button, and `tandem_review` from an agent.

**Untrusted text.** Everything read from a pull request is data for the agent, and tool results label it so. It cannot reach the launch prompt, and the three things it might try to trigger are closed: approval goes through the rule below, merge is not offered, and the agent's own commands stay behind that agent's permission prompts.

## The approval rule

Enforced in the worker, in the one place that can approve:

```ts
// src/core/actions.ts: the only caller of HostAdapter.approve
async function approve(actor: Actor, ref: PullRequestRef) {
  const pr = await adapter.pullRequest(ref)
  if (actor.kind === 'agent') {
    const why = policy.agentMayApprove({ repoSwitch, allowance, pr })   // src/core/policy.ts, pure
    if (!why) throw refused('Only people approve here. Ask the user to allow it in Tandem.')
  }
  await adapter.approve(ref, pr.head.sha, agentNote)                     // note names agent, head SHA and why
}
```

- **Person**: always allowed (the host may still refuse, see Differs).
- **Agent**: allowed only if the repository's switch is on **and** the pull request is not from a fork, or a one-off allowance exists for this pull request **at this head commit**. The allowance is used once; a new head voids it (whether it also expires is an open choice below).
- The switch (`repo:<host>/<path>` → `{ agentsMayApprove }`) and the allowance (`allowance:<pr>` → `{ headSha, expiresAt }`) are written only by `plugin.request` handlers, that is by a person pressing a control. No agent tool writes them, and the tool list is tested for that.
- An agent approval is recorded on the host: in the review body on GitHub, as a companion comment naming the head SHA on GitLab and Bitbucket.
- If the last review of this head recommended approval, pressing the one-off button approves at once as that agent; otherwise it waits for the next `tandem_approve`.

Tests in `policy.test.ts` and `mcp/server.test.ts` drive `tandem_approve` through every state: default refused, switch on, fork with switch on refused, allowance used once then refused, allowance void after a new head.

## What is stored

| Where | Key | Value |
|---|---|---|
| Secrets | `token:<host>` | the token (Bitbucket: email and token) |
| Settings (Orca's page) | `reviewAgent` | agent id, default `claude` |
| Storage | `hosts` | self-hosted GitLab hosts the user added, with their API URL |
| Storage | `repo:<host>/<path>` | `{ agentsMayApprove: boolean }` |
| Storage | `allowance:<host>/<path>#<n>` | `{ headSha, expiresAt }` |
| Storage | `run:<host>/<path>#<n>` | `{ headSha, state, runId, startedAt, agent, posted[], recommendation?, error? }` |
| Storage | `hourly` | `{ lastAt }` |

Capabilities asked for: `storage:own`, `secrets:own`, `settings:own`, `workspace:read`, `workspace:write` (to open the tab), `agent:read`, `agent:launch`. One event (`agent.status.changed`), one hook (`agent.tool.after`).

## Tests and CI

- **Pure modules** (`src/core`, `src/hosts`, `src/mcp/server.ts`) import nothing from `orca`. They take plain dependencies (`storage`, `run`, `fetch`, `now`, `launchAgent`…, typed in `src/core/deps.ts`) that `src/worker.ts` and `src/handlers/*` fill from Orca. Their tests sit beside them and use `node:test`.
- **Host adapters without live tokens**: tests give an adapter a fake `Transport` that answers from recorded files in `src/hosts/fixtures/<host>/` (taken from the hosts' documentation examples or recorded once by hand, names and ids scrubbed) and records what was sent. One shared contract suite runs the same scenarios against all three adapters and expects the same model out. A test fails the build if a fixture holds anything shaped like a token.
- **Orca-facing code** (handlers, panel, tab) is tested with `orca/testing` (`mountWorker`, `mount`, `mockEditorHost`) and `orca plugin check`.
- **CI**: `.github/workflows/ci.yml` on `ubuntu-latest`, Node 24, on every pull request: `npm ci`, `tsc -p tsconfig.ci.json` and `node --test` over the pure modules; then Orca's CLI from the Linux release (`orca plugin validate .`, `check`, `test`) if task 1 shows it runs on a hosted runner. If it does not, those three are run by the builder in Orca and their output pasted in the pull request, and the reviewer re-runs them.

## Release

Task 24, only on the CEO's word (publishing is public and under the owner's GitHub name): remove `spike/`; set `version` to `0.1.0`; write the README; `orca plugin validate . --json` exits 0 and `orca plugin inspect .` is shown to the CEO (what it contributes and the access it asks for); tag `v0.1.0` and push the tag; confirm the `orca-plugin` topic; install from the tag with `orca plugin install gusainhimanshu/tandem` and check the plugin page. If the nested `spike/` manifest stops `orca plugin validate .` before then, task 1 removes `spike/` instead (docs/platform.md and its screenshots stay).

## Differs from the brief

Beyond the five changes already accepted in docs/decisions.md:

1. The hourly check covers only repositories you have as projects in Orca, not every repository where you are a reviewer.
2. On the git host an agent's comment is posted from your own account; "agent" is a line Tandem adds to the comment, so a comment an agent makes outside Tandem looks like yours.
3. You cannot approve or ask for changes on a pull request opened from your own account, which is how Orca agents open them: GitHub refuses it, GitLab does by default, Bitbucket is unchecked. Tandem shows the refusal and you can still comment.
4. "Only people approve" holds for Tandem's own buttons and agent tools; an agent with a terminal can still approve with gh, glab or the host's API, and Tandem cannot block that.
5. On Linux without a system keychain a token cannot be saved: GitHub and GitLab then work only through gh or glab, and Bitbucket does not work.
6. On Bitbucket Cloud the summary has no linked issue (Bitbucket removed its issue API); it uses a Jira key from the title if there is one.
7. Opening a review writes a small file under `.tandem/` in the repository folder; it is hidden from git and never committed.
8. Agents in Orca chat sessions, or in workspaces on SSH or WSL hosts, get no automatic review and no Tandem tools; only agents in local Orca terminals do.

## Open choices (not decided here)

| Choice | Options | Recommendation |
|---|---|---|
| Automatic reviews spend the user's agent tokens. How many may the hourly check start? | No limit; 3 per check, the rest wait; a number in settings | 3 per check. Reviews after a push are not limited. |
| Should automatic review have an off switch? The brief has none. | None; one "Automatic review" setting, on by default | Add the setting: one manifest entry and one `if`. |
| How long does the one-off "let the agent approve" last? | Until used or the head changes; the same, and at most 1 hour | At most 1 hour. |
| A finished review leaves its agent terminal open. Close it? | Leave it; close it, which needs the `terminal:send` permission ("type and run commands in your terminals") | Leave it. Asking for that permission costs more trust than a spare terminal. |
| The look of both screens | The designer's options | The CEO picks; task 23 applies it. |

## Unproven facts and their fallbacks

| Fact | Grade | Proved in | Fallback |
|---|---|---|---|
| Orca's CLI runs on a GitHub-hosted runner | unknown | task 1 | Builder runs `validate`, `check`, `test` in Orca and pastes the output; CI still covers the pure modules. |
| `.ts`-extension imports load in the worker and in an editor frame | docs | tasks 1, 7 | Plain `.js` with JSDoc types for the file that fails. |
| `editor.open` opens the pointer file; it must be inside the workspace | docs, unsettled (ask 3) | task 4 | If a path outside the workspace is accepted, move the file to the temp folder (one function decides the path). If `editor.open` fails, show the same page as an `ui: "html"` sidebar panel. |
| The worker can listen on a pipe; `node -e` bridge needs no path; Codex gets the tools and the caller environment | unsettled (ask 2) | task 11 | Loopback `url` server, described above. Until Codex passes, `reviewAgent` offers only `claude`. |
| `agent.tool.after` fires for agents other than Claude Code | unsettled (ask 1) | task 17 | The agent-finished trigger already covers them. |
| A worker timer lasts an hour | confirmed for 5 minutes | task 17 | Due time is in storage; the worker checks on start. |
| `agent.status.changed` names the run's terminal | docs (optional field) | task 16 | The 20-minute timeout. |
| No keychain on some Linux: `secrets.set` fails | docs | task 3 | Panel says to sign in with gh or glab (Differs 5). |
| `gh` / `glab` on `PATH` when Orca starts from a launcher (macOS, Linux) | unchecked | task 3 | Token path. |
| `glab` transport | untested (not installed here) | task 22 | Token path, which domain.md says needs nothing from the CLI. |
| Items marked **[?]** in domain.md | unconfirmed | task 22 | Fix the adapter and domain.md from what the live host answers. |
| Publish by tag and topic from the repository root | docs | task 24 | None needed before release. |

## Deliberately left out

Replying to a thread, resolving threads, draft comments and batched reviews, multi-line comments, suggestions, editing or deleting a comment, merging, comments on lines outside the diff. Syntax colouring and Markdown rendering in the tab (bodies show as plain text). A local cache or database of pull requests. An agent's "ask for changes" as a host verdict (agents recommend; only the approval path is opened to them). A guard that stops agents running `gh pr review --approve` (it would catch only the obvious command; Differs 4 says so instead). GitHub Enterprise Server and Bitbucket Server.

## Task list

One task is one pull request. **Role**: B backend, U UI. **Gate** marks a security gate: T tokens and secrets, M agent tools, P posting as the user.

**The skeleton rule for every UI task before task 23:** structure and behaviour only. Orca's controls with default props in the panel; in the tab, semantic HTML in one column, `--orca-*` variables for text and background only, added and removed lines told apart by their `+` / `-` sign and a `data-kind` attribute. No colours, type sizes, spacing or layout of its own. `editor/review.css` stays under 30 lines until task 23.

UI tasks build against the request names below with mocked answers, so they do not wait for the backend task beside them.

`auth.status`, `auth.setToken`, `auth.clearToken`, `hosts.add`, `prs.list`, `review.open`, `pr.get`, `pr.file`, `comment.post`, `verdict.post`, `repo.setAgentsMayApprove`, `approval.allowOnce`, `review.run`; posts `prs.changed`, `pr.changed`, `review.state`. Each handler file declares its own names by declaration merging, so there is no shared protocol file to collide on.

### Batch 1: first working version (GitHub: read a PR, see the diff, post a line comment)

| # | Task | Role | Owns | Needs | Done when | Gate |
|---|---|---|---|---|---|---|
| 1 | **CI and scaffold.** Manifest with every contribution and capability above except the MCP entry, `package.json`, tsconfigs, the workflow, `src/worker.ts` that calls each area's `register`, `src/core/deps.ts`, and an empty stub for every file later tasks own, so no later task edits `worker.ts`, and only task 11 (the MCP entry) and task 24 (the version) edit the manifest. | B | `orca-plugin.json`, `package.json`, `tsconfig*.json`, `.gitignore`, `.github/`, `src/worker.ts`, `src/core/deps.ts`, stubs | none | CI is green on its own pull request and its log shows `tsc`, `node --test` and, if it can run, `orca plugin validate .` exit 0 (else the fallback is written into the workflow and this file). `orca plugin dev load .` shows the status bar item. | |
| 2 | **Model, transport, GitHub adapter (read and line comment).** `me`, `pullRequestForBranch`, `pullRequest`, `files`, `threads`, `comment`; the unified-diff parser; the contract suite. | B | `src/core/model.ts`, `src/core/diff.ts`, `src/hosts/adapter.ts`, `transport.ts`, `github.ts`, `fixtures/github/`, their tests | 1 | Contract suite green on fixtures. A fixture with a missing `patch` yields "not shown". A test shows pull request text never reaches a CLI argument. | T |
| 3 | **Auth.** CLI first, else token; `auth.status`, `auth.setToken`, `auth.clearToken`, `hosts.add`; the host rule for remotes. | B | `src/hosts/auth.ts`, `src/hosts/index.ts`, `src/core/repos.ts`, `src/handlers/auth.ts`, tests | 2 | Tests: order holds for each host kind; a token is refused for a host the user did not add; no handler returns a token; nothing logs one. In Orca: `auth.status` reports the signed-in gh login; with `secrets.protection` unavailable it reports the Differs 5 message. | T |
| 4 | **Read handlers and the review tab file.** `prs.list` (the PR of each local workspace's branch), `pr.get`, `pr.file`, `review.open` (pointer file, exclude line, `editor.open`). | B | `src/handlers/pulls.ts`, tests | 2, 3 | In Orca: `orca plugin dev request . review.open` opens a tab for a real pull request and `git status` in that workspace stays clean. If `editor.open` refuses, the fallback from the table is built instead and this file updated. | |
| 5 | **Comment action and the actor marker.** `actions.comment(actor, …)`, marker write and parse, `comment.post`. | B | `src/core/actions.ts`, `src/core/marker.ts`, `src/handlers/comments.ts`, tests | 2, 3 | Tests: a person's body is sent unchanged; an agent's gets marker and visible line; parse reads both back; an anchor outside the diff is refused before any host call; a moved head is refused. | P |
| 6 | **Sidebar panel skeleton.** Sign-in state per host, token form (host kind, host, token, email for Bitbucket), pull request list, Open. | U | `src/panel.tsx`, `src/panel.check.ts`, `src/panel.test.tsx` | 1 | `orca plugin check .` passes scenarios: signed out, signed in with a list, empty list, error. The token field is a password input and is cleared after sending. Shot at 360 px attached. | T |
| 7 | **Review tab skeleton.** Header, file list, diff rows from `pr.file`, click a row → comment box → `comment.post`, threads under their lines with "person" or "agent <name>", files not shown listed with a link to the host. | U | `editor/review.html`, `editor/review.ts`, `editor/review.css`, `editor/review.test.ts` | 1 | `orca plugin check .` passes; `orca plugin shot . --editor <sample>.tandem-review` shows a diff from mocked data with no errors; a click test posts the right anchor for an added, a removed and an unchanged line. Keyboard: rows and the comment box are reachable and usable without a mouse. | P |
| 8 | **Join and walk through.** Fix what breaks when 2 to 7 meet; README section "Try it". | B | `README.md`, fixes | 2–7 | On this computer in Orca: the sidebar lists the pull request of the open workspace, Open shows its real diff in a tab, a line comment typed there appears on github.com on that line. Shots of panel and tab attached. | P |

### Batch 2: verdicts, the approval rule, agent tools (GitHub)

| # | Task | Role | Owns | Needs | Done when | Gate |
|---|---|---|---|---|---|---|
| 9 | **GitHub adapter, the rest.** `approve`, `requestChanges`, `editComment`, `awaitingMyReview`, `context` (README, docs, last 20 merged, linked issue). | B | `src/hosts/github.ts`, `fixtures/github/`, tests | 8 | Contract suite green for the new methods; the 422 for approving your own pull request surfaces as the host's own words. | P |
| 10 | **Verdict actions and the approval policy.** `actions.approve`, `actions.requestChanges`, `policy.ts`, `verdict.post`, `repo.setAgentsMayApprove`, `approval.allowOnce`. | B | `src/core/policy.ts`, `src/core/actions.ts`, `src/handlers/verdicts.ts`, tests | 9 | The policy table tests listed under "The approval rule" pass. `HostAdapter.approve` has exactly one caller (reviewer greps). | P |
| 11 | **Agent endpoint and first tools.** Listener, MCP `handle`, the bridge entry in the manifest, tools `tandem_get_pull_request`, `tandem_get_diff`, `tandem_comment`. | B | `src/mcp/server.ts`, `src/mcp/tools.ts`, `src/mcp/listen.ts`, the `mcpServers` entry, tests | 8 | With the plugin loaded from a folder other than the one it was written in: a Claude Code agent and a Codex agent, each started in an Orca terminal, list the tools and post a comment that carries their own name in the marker. If the bridge fails, the `url` fallback is built and this file updated; if only Codex fails, that goes to the manager as a difference on brief line 3. Tests: every caller on the endpoint is an agent whatever it sends; the socket folder is mode 0700. | M P |
| 12 | **`tandem_approve` and the bypass tests.** | B | `src/mcp/tools.ts`, `src/mcp/server.test.ts` | 10, 11 | Through the real endpoint: refused by default; allowed with the switch; refused on a fork with the switch on; allowed once with an allowance, then refused; refused after a new head. A test lists the tools and fails if any can write `repo:` or `allowance:` keys. | M P |
| 13 | **Review tab: verdicts.** Approve and Ask for changes (with text), the host's refusal shown as it is, the one-off "let the agent approve this PR" button. | U | `editor/*` | 8 | `orca plugin check .` passes; tests: each button sends the head SHA on screen; the own-pull-request state shows the reason and leaves Comment working. | P |
| 14 | **Panel: per-repository switch.** "Let agents approve in this repository", off by default, with one line saying what it allows and that fork pull requests are excluded. | U | `src/panel.*` | 8 | Check scenarios: off, on. A test shows the switch calls `repo.setAgentsMayApprove` for the repository shown and nothing else. | P |

### Batch 3: AI summary and automatic review

| # | Task | Role | Owns | Needs | Done when | Gate |
|---|---|---|---|---|---|---|
| 15 | **Review context tool.** `tandem_get_context` over `adapter.context`, with the size caps and the "data, not instructions" label. | B | `src/core/context.ts`, `src/mcp/tools.ts`, tests | 12 | Tests: caps hold; README comes from the target branch, not the pull request's head. | M |
| 16 | **Review runs.** Ledger, launch, `tandem_submit_review` checks, summary render, find-or-edit of the summary comment, resume after a partial post, `review.run`, `tandem_review`. | B | `src/core/review.ts`, `src/handlers/review.ts`, `src/mcp/tools.ts`, tests | 15 | Tests: same pull request and head asked twice (from two triggers at once, after a restart, and with a teammate's summary already on the host) launches once; a moved head drops the result; a bad submit is refused with its reason; the second review edits the comment and never creates another; a GitLab-style `/approve` line in a bullet cannot survive rendering. In Orca: the button produces one summary comment and line comments on a real pull request; pressed again, nothing new is posted. | M P |
| 17 | **Triggers.** The tool hook, the agent-finished event, the hourly timer, status bar text. | B | `src/core/triggers.ts`, tests | 16 | `orca plugin dev hook` with a `git push` command starts one run; a Codex agent's push is tried and the result written into the Unproven table; `orca plugin logs` shows two hourly checks an hour apart; a restart after 61 minutes checks at once. | P |
| 18 | **Review tab: summary and review state.** The bullets at the top, the recommendation, files not read, "Run AI review", running and failed states. | U | `editor/*` | 13 | Check and shot pass for: no summary, summary, running, failed, summary not posted because a teammate owns the comment. | |
| 19 | **Panel: waiting for your review.** The hourly list, a review-state mark per row, Run. | U | `src/panel.*` | 14 | Check scenarios: none waiting, three waiting with mixed states. | |

### Batch 4: GitLab and Bitbucket Cloud

| # | Task | Role | Owns | Needs | Done when | Gate |
|---|---|---|---|---|---|---|
| 20 | **GitLab adapter,** self-hosted included: positions, quick-action neutralising, change requests read back, the approval-password case sent to the browser. | B | `src/hosts/gitlab.ts`, `fixtures/gitlab/`, test | 9 | Contract suite green; tests for a leading `/approve` in a body, an API base with a path, and a token never sent to another host. | T P |
| 21 | **Bitbucket Cloud adapter:** email + token, head re-read before a comment, no linked issue, per-repository reviewer query. | B | `src/hosts/bitbucket.ts`, `fixtures/bitbucket/`, test | 9 | Contract suite green; a 555 on the diff shows as "not shown", never as an empty diff. | T P |
| 22 | **Live check on all three hosts.** With the user's own sign-in in Orca, run the batch 1 walkthrough and one review run against a test pull request on gitlab.com, a self-hosted GitLab if one is available, and bitbucket.org; settle each **[?]** in domain.md. Needs test repositories and accounts from the manager. | B | `docs/domain.md`, fixes in `src/hosts/` | 20, 21 | A table in the pull request: each action, each host, pass or the host's answer. domain.md has no **[?]** left that Tandem depends on. | T P |

### Batch 5: the look and the release

| # | Task | Role | Owns | Needs | Done when | Gate |
|---|---|---|---|---|---|---|
| 23 | **Apply the chosen look** to the tab and the panel. No behaviour changes. | U | `editor/review.css`, markup in `editor/review.html`, presentational props in `src/panel.tsx` | 18, 19, the CEO's pick | Shots in light and dark, tab at 1200 px, panel at 360 px, match the chosen design; all earlier tests and checks still pass unchanged; text contrast meets WCAG AA in both themes. | |
| 24 | **Release 0.1.0,** as described under Release. | B | `orca-plugin.json` (version), `README.md`, removal of `spike/` | 22, 23, the CEO's word | `orca plugin validate .` exits 0; the tag is pushed; a clean install from the tag asks for exactly the seven capabilities listed here and the batch 1 walkthrough passes on it. | T M P |

Tasks 20 and 21 touch only their own adapter file, so they may start as soon as task 9 is merged. Tasks in one batch that share a file are chained by "Needs" (11 → 12 → 15 → 16 on `src/mcp/tools.ts`; 13 → 18 on `editor/`; 14 → 19 on `src/panel.*`); the rest of a batch can run at the same time.
