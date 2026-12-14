# What an Orca plugin can do (proven on Orca 1.4.309, Windows 11, 2026-12-14)

Spike plugin: `spike/` (`local.tandem-spike`, trusted-worker). Most probes are worker handlers run with `orca plugin dev request spike <name> --json`, which calls them exactly as a panel's `plugin.request` does; the MCP probes also ran with the plugin **installed** (`orca plugin install spike`, `"isDev": false`).
**(docs)** marks a fact taken from `orca skills get orca-plugin-authoring --full` or `orca skills get orca-cli --reference plugins` and not run. Paths: `<worktree>` is the open repo checkout, `<orca data>` is Orca's user-data folder (`%APPDATA%/orca` here).
Only checked on Windows. `gh` on PATH, secrets and hooks were not checked on macOS or Linux, where Orca started from the Dock or a launcher may not have Homebrew's `gh` or `glab` on PATH.

| # | Claim | Verdict |
|---|---|---|
| 1 | Panels: TSX/HTML, right sidebar, no network | Confirmed (network: docs); also a **main-area tab** via a custom editor |
| 2a | Worker HTTPS | Confirmed |
| 2b | Worker spawns `gh` / `glab` | `gh` confirmed; **glab not installed** here |
| 2c | Worker reads workspace files, runs git | Confirmed |
| 3 | `secrets:own` = OS keyring | **Partly wrong**: an encrypted file; status reports `os-keyring` |
| 4 | `mcpServers` tool for agents, caller known | Works for Claude Code and Codex **only as a worker-hosted HTTP server**; a stdio path cannot be shipped |
| 5 | Detect agent `git push` / `gh pr create` | Confirmed for Claude Code **and Codex** in an Orca terminal; not for chat sessions or pushes outside an agent |
| 6 | Start a review on the default agent, get result | Start + read: confirmed. **No API for the default agent** |
| 7 | Hourly timer; per-repo settings | Timer confirmed for 5 min (not a full hour). **No per-repo setting store** |
| 8 | `orca plugin shot` | Confirmed |
| 9 | Publish by tag + topic | Docs only |

## 1. Panels and views
- Components panel (`ui: "components"`, `.tsx`): Orca's own controls (`Table` with `onRowAction`, `Tree`, `CodeView` with diff highlighting, `Markdown`, `Textarea`, buttons); no DOM, no network **(docs)**. `CodeView` has no line click, but an `ui: "html"` sidebar panel is the same kind of frame as the custom editor below and can handle line clicks **(docs; the click itself was not driven, `shot --act` needs Orca's window hidden)**. The sidebar's real limit is width: the live sidebar shot was `"width": 1008`; `--width 360` gave `"width": 394` and the diff scrolls sideways (`docs/spike-panel-360.png`).
- **Main-area tab:** `contributes.customEditors` (`editor/review.html`, extension `.tandem-review`) drew a full editor tab with a click handler per diff row: `orca plugin shot local.tandem-spike --editor spike/sample.tandem-review` → `"width": 1191, "errors": []` (`docs/spike-editor.png`).
- `editor.open` (`workspace:write`), probe `probe.open`: an absolute path → `invalid_params: "path: path must be relative and inside the workspace"` (tried the OS temp folder, `<orca data>/plugins-data/local.tandem-spike/` and an absolute path inside the worktree); `../outside.tandem-review` → same error; `.tandem/pr-1.tandem-review` → `"opened": true`. So the review file **must live inside the user's worktree**. Then `git status --short` → `?? .tandem/`; after adding `/.tandem/` to `$(git rev-parse --git-common-dir)/info/exclude` (local, shared by all worktrees, never committed) `git status` and `git add -A --dry-run` show nothing.
- Panel/editor ↔ worker: `plugin.request` answered by `orca.panels.handle` (`probe.*` above), worker → panels with `orca.panels.post`. Limits **(docs)**: answers JSON ≤1 MiB, timeout default 30 s, max 120 s; posts ≤256 KiB, 200 per 10 s.

## 2. Worker
- `probe.env` → `{"node":"v24.23.0","cwd":"<Orca install folder>","platform":"win32"}`; installed copy runs from `<orca data>/plugins/local.tandem-spike/<content hash>/` (`current` file names the hash).
- (a) `probe.https` → `{"status":200,"full_name":"gusainhimanshu/tandem","rateRemaining":"59"}`. Panels cannot do this; the worker must.
- (b) `probe.cli` → `gh version 2.101.0`; `gh auth status` exit 0 "Logged in to github.com account gusainhimanshu (keyring)"; `gh api user --jq .login` → `gusainhimanshu`; `glab --version` → `ENOENT`.
- (c) `probe.git` with the path from `workspace.list` (forward slashes, `<worktree>`) → `readdir` lists it, `git log --oneline -3` → `8788f3f docs: decisions log …`.

## 3. Secrets
`probe.secrets` → `{"protection":{"status":"os-keyring"},"readBack":"not-a-real-token-123","afterDelete":null}`. That `os-keyring` means "the plugin's own encrypted file" with its key in the OS key store, and that Linux `basic_text` gives `unavailable` where `secrets.set` fails, is **(docs)**.

## 4. Agent tools (MCP)
- **stdio cannot be shipped.** Orca passes `command`/`args` to the agent unchanged (Codex's command line: `codex -c 'mcp_servers.tandem-spike.command=''node''' -c 'mcp_servers.tandem-spike.args=[''mcp/server.mjs'']' …`). A relative `args` path ran against the agent's cwd (`<worktree>`): Codex listed no tandem tool. An absolute path to the installed copy failed for Claude Code (`tandem-spike (CONNECTION_CLOSED)`) because the copy sits under a `<content hash>` folder that changes with every version. A `node -e` loader that reads `<orca data>/plugins/<key>/current` worked for Claude Code but Orca did not pass it to Codex at all (its `-c` line had only `tandem-http`); it also relies on Orca's private folder layout.
- **Worker-hosted HTTP works for both.** `mcpServers: [{ name: "tandem-http", url: "http://127.0.0.1:47811/mcp" }]` with a ~20-line JSON-RPC server in the worker (kept alive by a status bar item, §7): Codex → `mcp__tandem_http__tandem_http_whoami` returned `{"servedBy":"worker pid 684","headers":{"user-agent":"codex-mcp-client/0.177.4",…}}`; Claude Code → same with `"user-agent":"claude-code/2.1.346 (cli)"`. The tool runs inside the worker, so no extra IPC. Risks: a fixed port can collide; agents fail to connect while the worker is down (the spike's first try crashed the worker and both agents got `ECONNREFUSED`).
- **Caller:** HTTP headers give only the agent kind. The terminal comes from the hook: `agent.tool.before` with `"agent":"codex","terminalId":"term_2857…","tool":"mcp__tandem_http__tandem_http_whoami","input":{"note":"hello"}` arrived 29 ms before the HTTP `tools/call` (Claude Code: 24 ms). Matching by tool name + input is a heuristic for parallel calls. A stdio server sees the caller in its env (`ORCA_TERMINAL_HANDLE`, `ORCA_WORKSPACE_ID`, `AI_AGENT=claude-code_…`), seen with Claude Code only; two Claude sessions started two processes (`pid` 63000 and 6104), each with its own terminal handle.
- **Who else can call it.** Binding to 127.0.0.1 keeps out other machines, nothing more. Unguarded, the spike answered any local POST: `curl -X POST http://127.0.0.1:47811/mcp -H 'Origin: https://example.com' -H 'Content-Type: text/plain' -d '{…"method":"tools/call","params":{"name":"tandem_http_whoami",…}}'` → `HTTP 200` with the tool's result. That is what a web page in the user's browser can send (`fetch(…, {mode:"no-cors"})` with a text/plain body needs no CORS preflight; it cannot read the answer but the tool runs), or a DNS-rebinding page with a hostile `Host`; also any other local program or OS user; and a program that takes port 47811 before Orca gets every agent call, PR content included. Tandem's tools will comment and approve with the person's credentials, so this must be closed.
- **Guards, now in the spike** (`spike/src/worker.ts`), each probed with `curl -X POST http://127.0.0.1:47811/mcp` and a `tools/call` body:
  - with `Origin: https://example.com` → `{"error":"origin header present"} HTTP 403`
  - with `Host: evil.example:47811` → `{"error":"bad host"} HTTP 403` (only `127.0.0.1:47811` and `localhost:47811` pass)
  - with `Content-Type: text/plain` → `{"error":"content-type must be application/json"} HTTP 415`
  - correct headers, but no agent announced the call → `{"result":{"isError":true,"content":[{"text":"refused: no matching agent.tool.before from an Orca terminal agent"}]}}`. A `tools/call` runs only if an `agent.tool.before` for a tool ending `__<name>` with the same input arrived earlier and is still open: until its matching `agent.tool.after` (same `callId`) or 10 minutes; each announcement allows one call.
  - why not 2 s: `agent.tool.before` fires **before** the person's permission prompt. Claude Code in manual mode, approved by hand after ~12 s, with the first 2 s window: `before` 15:36:00.969, HTTP call 15:36:17.712 (16.7 s) → `refused: no matching agent.tool.before`. With the new rule, approved after ~13 s: `before` 15:36:42.324, call 15:36:55.094 → passed with `"agent":"claude","callId":"toolu_014f…"`. After the change, a direct `curl` with correct headers is still refused, and Codex (launched by Orca with `--dangerously-bypass-approvals-and-sandbox`, so it never prompts) still passes: `"agent":"codex","callId":"exec-8aee…"`. 10 minutes covers a person who looks away from the prompt; beyond it the agent can simply retry.
  - real agents pass and are identified: Codex → `"caller":{"tool":"mcp__tandem_http__tandem_http_whoami","agent":"codex","terminalId":"term_0324…"}`; Claude Code → `"caller":{"tool":"mcp__tandem-http__tandem_http_whoami","agent":"claude","terminalId":"term_2313…"}`.
  - squatting: with another program already on 47811, the worker logged `mcp http listen failed: EADDRINUSE` and turned its status bar item red, and `curl` reached the squatter (`squatter`). Detected, not prevented.
- **Still not stopped:** (a) a program that owns the port before the worker starts (agents talk to it; Tandem can only warn); (b) a local program that learns an announced call (tool + input) and sends it first while the announcement is open: up to 10 minutes, the whole time a permission prompt waits (it wins that one call, even one the person then refuses; the agent's call is then refused). It must guess the input, which it cannot read from the hook, but Tandem's inputs (PR number, short notes) are guessable; (c) an Orca terminal agent itself, e.g. one steered by a prompt injection in PR text, calls Tandem tools legitimately; (d) calls without a hook (chat sessions, SSH/WSL agents) are refused, so they cannot use Tandem tools at all. A same-user program could use `gh` directly anyway, so (b) matters mainly for another OS user, who can still race a call the same way (not probed).
- **No secret or per-install value can reach the agent through the manifest.** Adding `"headers": {"Authorization": "Bearer x"}` → `orca plugin validate`: `contributes.mcpServers[1]: unknown key "headers"`; a url with `${TANDEM_PORT}` → `url: Use an HTTP or HTTPS URL without embedded credentials`. The url is fixed text in the manifest (part of its content hash), passed verbatim to the agent (§4 Codex command line), and public once published; so no token, run-time path or run-time port.

## 5. Events and hooks (logged by the spike worker)
- `workspace.changed`: once on subscribe, then on focus/terminal changes: `{context:{workspaceId,branch,displayName,terminals[]}}`.
- `agent.status.changed`: very chatty (33 in ~1 min) for every workspace: `{workspaceId,workspaceListId,paneKey,state,mainAgent,sessionId}`; no tool detail.
- `agent.prompt.before`: the full prompt Orca submits (`inputKind:"launch"`).
- `agent.tool.before/after`, **Claude Code**: `{"agent":"claude","terminalId":"term_23ef…","tool":"Bash","input":{"command":"git status --short"},"callId":"toolu_01LA…"}`, `after` adds `"output":{"stdout":"?? spike/",…}`. **Codex** (`agent:"codex"`, terminal): `{"agent":"codex","tool":"Bash","input":{"command":"git status --short"},"callId":"exec-124a…"}`, `after` adds `"output":" M spike/mcp/server.mjs\n…"`. So `git push` / `gh pr create` is detectable for both from `input.command`, the PR URL in `after.output`. Codex asked "Hooks need review" for a user hook at start; Orca's own hook was already trusted, and skipping (Esc) kept it working.
- Not hooked: Orca **chat (structured) agent sessions** (this spike's own Bash calls, made from one, fired nothing); SSH/WSL agents **(docs)**; agents other than Claude Code and Codex: not tested. **Nothing fires for a push outside an agent** (this branch's `git push` logged no event); the worker would have to watch `.git` or poll the host.

## 6. Running AI
`agent.launch({workspaceId, agent:"claude", prompt})` → `{"terminalId":"term_23ef…"}`; `terminal.read` returned the agent's screen (TUI text, wrapped). A structured result needs the agent to call a Tandem MCP tool (§4); `agent.status.changed` → `done` says it finished. **No plugin API for the default agent**: Orca keeps it as `"defaultTuiAgent":"claude"` in its private `<orca data>/profiles/local-default/orca-data.json`. Codex launched with the user's configured model failed: `The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account`; it ran with `--model gpt-5.6-terra`. `terminal.close` refused the plugin's agent terminal after a plugin reload ("closes only terminals of the focused workspace or ones this plugin opened").

## 7. Timers and settings
- Timer: `setInterval(60 s)` in the worker, kept alive by a `statusBarItems` entry: `orca plugin logs local.tandem-spike` → `15:05:42 tick 1 pid=55956` … `15:09:42 tick 5 pid=55956`, nothing else calling it. A full hour was not run. `automation.create` (cron agent runs even when the plugin is not running) is **(docs)**.
- Settings: `contributes.settings` is one flat list per plugin (`probe.agents` → `"settings":{"allowAgentApprove":false}`); no per-repository scope (manifest has no such field, **docs**).

## 8. Screenshots
`orca plugin shot local.tandem-spike --panel tandem-spike --out docs/spike-panel.png --json` → `"settled": true, "errors": []`.

## 9. Publishing (docs only, nothing published)
Validate, push, set `version`, tag `v<version>` and push it, `gh repo edit gusainhimanshu/tandem --add-topic orca-plugin`, check `https://www.onorca.dev/plugins/gusainhimanshu/tandem`. Publisher = repo owner.

## 10. Other limits
Seen: approval is asked again when contributions or capabilities change (each install/reload above printed a new `ap1-…` fingerprint); a file written inside a dev plugin folder restarts its worker (logs: a new `activate … pid=` after each write). **(docs)**: at most 5 events, 8 hooks, 16 MCP servers; hooks get 2 s; ids starting `orca-` are reserved.

## Blocks the brief (against docs/brief.md as changed on 14 Dec)
- **3 "agents … through the same actions"** (new): a stdio MCP server cannot be shipped (§4). Closest: the worker serves MCP over HTTP on a fixed localhost port (works for Claude Code and Codex); caller terminal by matching `agent.tool.before`; other agents untested. The server must refuse `Origin`, foreign `Host` and non-JSON requests and run only calls announced by `agent.tool.before` (all proven in §4); a port squatter and a racing local program are still not stopped, and the manifest cannot carry a secret.
- **6 "right away when Claude Code … pushes; for other agents, when the agent finishes"** (changed, reopen the decision): Codex in an Orca terminal fires the same hooks with the command and output, so instant review covers Claude Code **and Codex**. Still not covered: chat sessions, SSH/WSL agents, pushes outside an agent; for those, the "when it finishes" check stays.
- **2 "review opens as a full tab"** (reason corrected, decision stands): the sidebar's limit is width, not clicks (HTML panels and `Table.onRowAction` handle clicks). The price: the review file must be written inside the user's worktree (`editor.open` refuses anything else); Tandem must add it to `.git/info/exclude` so it stays out of `git status` and an agent's `git add -A`.
- **4 "who left it"** (new, host-side): posts use the person's `gh`/`glab`/token, so on the git host an agent's comment is the person's. Closest: a visible marker in the comment body (e.g. "🤖 Codex via Tandem").
- **5 "only people approve"** (new, host-side): a PR an Orca agent opens with the person's credentials is authored by the person, and GitHub (and Bitbucket) do not let authors approve their own PR; GitLab depends on its "prevent approval by author" setting. Closest: Tandem records the person's approval in its own comment and asks another reviewer; or the agent pushes with a separate bot account (out of scope for v1).
- **7 "token kept in … secure keychain"** (new): on Linux without a keyring `secrets.set` fails **(docs)**. Closest: read the token from an environment variable (`GITLAB_TOKEN`, `BITBUCKET_TOKEN`) or keep it in memory for the session and ask again after a restart.
- Accepted and already in the brief: review agent setting (6), per-repo switch in Tandem's panel (5), glab fallback to token (7).

## Open questions
1. Do agents other than Claude Code and Codex get `url` MCP servers and fire tool hooks?
2. Which fixed port? When it is taken Tandem can only warn (§4). Does Claude Code expand environment variables in a plugin's `url` (validate refuses `${…}`, so likely no)?
3. Is a plugin in a repo subfolder (not the root) listed on onorca.dev? Docs describe `source.path` only for catalogs.
4. Host limits (author self-approval, bot accounts) were not probed; they need a check against each host's docs before the architecture.
5. Unproven: does Codex fire `agent.tool.before` before its own approval prompt, and does `agent.tool.after` fire when the person refuses (Claude Code or Codex), so the announcement closes? Probe: launch Codex in an Orca terminal with an approval policy that asks (not bypass), call `tandem_http_whoami`, wait 10 s, then approve once and refuse once, and read the spike's `agent.tool.*` and `mcp.http.*` log lines.
