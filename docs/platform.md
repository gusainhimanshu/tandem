# What an Orca plugin can do (proven on Orca 1.4.309, Windows 11, 2026-12-14)

Spike plugin: `spike/` (`local.tandem-spike`, trusted-worker, loaded with `orca plugin dev load spike --approve …`).
Each probe is a worker handler run with `orca plugin dev request spike <name> --json`, which calls it exactly as a panel's `plugin.request` does.
"Docs" means the claim comes from `orca skills get orca-plugin-authoring --full` and was not run.

| # | Claim | Verdict |
|---|---|---|
| 1 | Panels: TSX/HTML, right sidebar, no network | Confirmed; also a **main-area tab** via a custom editor |
| 2a | Worker HTTPS | Confirmed |
| 2b | Worker spawns `gh` / `glab` | `gh` confirmed; **glab not installed** here |
| 2c | Worker reads workspace files, runs git | Confirmed |
| 3 | `secrets:own` = OS keyring | **Partly wrong**: an encrypted file whose key is in the OS keyring |
| 4 | `mcpServers` tool for agents, caller known | Confirmed (Claude Code); caller identified by the server's env |
| 5 | Detect agent `git push` / `gh pr create` | Confirmed for **terminal** Claude Code; **not** for pushes outside a terminal agent |
| 6 | Start a review on the default agent, get result | Start + read: confirmed. **No API for the default agent** |
| 7 | Hourly timer; per-repo settings | Timer confirmed for 5 min (not a full hour). **No per-repo setting store** |
| 8 | `orca plugin shot` | Confirmed |
| 9 | Publish by tag + topic | Confirmed from docs |

## 1. Panels and views
- A components panel (`ui: "components"`, `.tsx`, no build step) draws Orca's own controls: `Table`, `Tree`, `CodeView` (diff highlighting works), `Markdown`, `Tabs`, `Textarea`, buttons. No DOM, no hooks, no network (docs). `CodeView` has **no line click handler**, so line comments need an HTML surface.
- Width: the shot of the live sidebar was **1008 px** wide on this screen (`orca plugin shot … --json` → `"width": 1008`); `--width 360` gives 394 px and the diff scrolls sideways (`docs/spike-panel-360.png`). A compact diff fits; a side-by-side diff does not.
- **Main-area view:** `contributes.customEditors` (`entry: editor/review.html`, extension `.tandem-review`) opened a full editor tab, **1191 px** wide, with clickable diff rows (`orca plugin shot local.tandem-spike --editor spike/sample.tandem-review` → `"width": 1191, "errors": []`, `docs/spike-editor.png`). It only opens a *file*, so the review screen is a file the worker writes and opens with `editor.open` (`workspace:write`). No other placement exists (sidebar cards are reserved, docs).
- Panel/editor ↔ worker: `plugin.request(name, input)` answered by `orca.panels.handle` (JSON ≤1 MiB, default 30 s, max 120 s), worker → panels with `orca.panels.post` (≤256 KiB, 200 per 10 s). Shared `storage`, `settings`, `secrets` with `onDidChange`.

## 2. Worker (Node v24.23.0, cwd = Orca's install folder)
- (a) `probe.https` → `{"status":200,"full_name":"gusainhimanshu/tandem","rateRemaining":"59"}`. Panels cannot do this; the worker must.
- (b) `probe.cli` → `gh version 2.101.0`; `gh auth status` exit 0 "Logged in to github.com account gusainhimanshu (keyring)"; `gh api user --jq .login` → `gusainhimanshu`; `glab --version` → `ENOENT`.
- (c) `probe.git` with the workspace path from `workspace.list` → `readdir` lists the folder, `git log --oneline -3` → `8788f3f docs: decisions log …`. Paths from `workspace.list` use forward slashes (`F:/HImanshu/...`).

## 3. Secrets
`probe.secrets` → `{"protection":{"status":"os-keyring"},"readBack":"not-a-real-token-123","afterDelete":null}`. Docs: secrets live in "the plugin's own encrypted file"; `os-keyring` means its key is protected by the OS key store. On Linux `basic_text` it is `unavailable` and `secrets.set` fails.

## 4. Agent tools (MCP)
`contributes.mcpServers: [{ name: "tandem-spike", command: "node", args: ["<abs path>/mcp/server.mjs"] }]`; `orca mcp list` shows it with `"pluginKey": "local.tandem-spike"`. A Claude Code agent started by the plugin listed `mcp__tandem-spike__tandem_spike_whoami` and called it. Orca starts **one server process per agent session**, and its env names the caller: `ORCA_TERMINAL_HANDLE`, `ORCA_WORKSPACE_ID`, `ORCA_AGENT_PANE`, `AI_AGENT=claude-code_…`; `initialize.clientInfo.name = "claude-code"`; each call carries `_meta["claudecode/toolUseId"]`. So a tool can tell which agent and terminal called it. `args` needs an absolute path (no plugin-root variable is documented). The MCP server is a separate process from the worker: they must talk over a file, a local socket or HTTP (not built).

## 5. Events and hooks (logged by the spike worker)
- `workspace.changed`: once on subscribe, then on focus/terminal changes: `{context:{workspaceId,branch,displayName,terminals[]}}`.
- `agent.status.changed`: very chatty (33 in ~1 min) for every workspace: `{workspaceId,workspaceListId,paneKey,state,mainAgent,sessionId}`; no tool detail.
- `agent.prompt.before`: the full prompt Orca submits (`inputKind:"launch"`).
- `agent.tool.before/after` (terminal agent): `{"agent":"claude","workspaceId":"…::F:/HImanshu/Projects/tandem/fluke","terminalId":"term_23ef…","tool":"Bash","input":{"command":"git status --short"},"callId":"toolu_01LA…"}` and `after` adds `"output":{"stdout":"?? spike/",…}`. So **`git push` / `gh pr create` by a terminal Claude Code agent is detectable** from `tool === "Bash"` + `input.command`, with the output (PR URL) in `after`.
- Gaps: no hook fired for this spike's own Bash calls, which ran in an Orca **chat (structured) agent session**, not a terminal; docs say agents other than Claude Code "only report the call" and SSH/WSL agents are not hooked. **Nothing fires for a push made outside an agent** (the `git push` of this branch logged no event); there is no git or file event, so the worker would have to watch `.git` itself or poll the host.

## 6. Running AI
`agent.launch({workspaceId, agent:"claude", prompt})` → `{"terminalId":"term_23ef…"}`; `terminal.read` returned the agent's screen (TUI text, ≤2000 lines, wrapped). A structured result needs the agent to call a plugin MCP tool (§4). `agent.status.changed` → `done` says when it finished. There is **no plugin API for the user's default agent**: Orca keeps it as `"defaultTuiAgent":"claude"` in its private `profiles/local-default/orca-data.json`. `agents.list` only lists running agents. `terminal.close` refused the agent terminal after a plugin reload ("closes only terminals of the focused workspace or ones this plugin opened").

## 7. Timers and settings
- Timer: a `setInterval(60 s)` in the worker, kept alive by a `statusBarItems` entry (docs: "the worker runs for as long as the plugin is enabled"): **confirmed for 5 minutes**, same process, nothing else calling it (`orca plugin logs local.tandem-spike` → `15:05:42 tick 1 pid=55956` … `15:09:42 tick 5 pid=55956`). A full hour was not run; any edit in the plugin folder restarts the worker and the count. Also docs: `automation.create` runs an agent on a cron schedule even when the plugin is not running.
- Settings: `contributes.settings` is one flat list per plugin (`probe.agents` → `"settings":{"allowAgentApprove":false}`); **no per-repository scope**. Per-repo values must go in `storage:own` keyed by repo, edited in the plugin's own panel (atoms also have `persist: "workspace"`, panel-only).

## 8. Screenshots
`orca plugin shot local.tandem-spike --panel tandem-spike --out docs/spike-panel.png --json` → `"settled": true, "errors": []` (`docs/spike-panel.png`). `--act` and `--theme` need Orca's window hidden, so clicks were not shot.

## 9. Publishing (docs only, nothing published)
`orca plugin validate .` passes, push to `github.com/gusainhimanshu/tandem`, set `version`, tag `v<version>` and push the tag, `gh repo edit gusainhimanshu/tandem --add-topic orca-plugin`, then check `https://www.onorca.dev/plugins/gusainhimanshu/tandem`. The owner becomes the publisher (`gusainhimanshu.<id>`). Users can also `orca plugin install gusainhimanshu/tandem`.

## 10. Other limits the brief touches
Approval: installing asks the user to approve every capability; adding one later asks again. At most 5 events, 8 hooks, 16 MCP servers. Hooks get 2 s. A file written inside a dev plugin folder reloads it and restarts the worker (the spike's first MCP log did this). `ids` starting `orca-` are reserved.

## Blocks the brief
- **6 "runs on your default Orca agent"**: no API reads it. Closest: a Tandem setting "Review agent" (enum of agent ids, default `claude`), passed to `agent.launch`.
- **6 "right away when an Orca agent pushes or opens a PR"**: reliable only for Claude Code in an Orca terminal on this machine. Closest: hook `agent.tool.after` for Claude Code, plus a worker check of the PR list on `agent.status.changed → done` for other agents.
- **5 "per-repository setting"**: not in Orca Settings. Closest: per-repo values in plugin storage, shown in Tandem's panel; global default in Orca Settings.
- **2 "review screen … leave line comments"**: not in the sidebar (no line handlers). Closest: a custom-editor tab on a generated `.tandem-review` file.
- **7 GitLab via `glab`**: not installed here; fall back to the token path (works: HTTPS + secrets).

## Open questions
1. Do Codex and other agents get the plugin's MCP server and the same caller env? (Only Claude Code tested.)
2. Should the MCP server reach the worker over a local HTTP port (`mcpServers.url`, fixed port) or a file? Not tested.
3. Is a plugin in a repo subfolder (not the root) listed on onorca.dev? Docs only describe `source.path` for catalogs.
4. Can the review tab avoid a real file on disk (e.g. under the plugin's storage folder) and still open with `editor.open`?
