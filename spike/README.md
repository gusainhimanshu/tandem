# Tandem platform spike (throwaway)

Proves the facts in `../docs/platform.md`. Not product code.

- `src/worker.ts`: one `probe.*` handler per claim; logs events and hooks to storage key `log`.
- `src/panel.tsx`: sidebar panel with a fake diff, to see what fits.
- `editor/review.html`: custom editor for `.tandem-review` files (main-area view).
- `mcp/server.mjs`: stdio MCP server with one tool that echoes what it knows about its caller.

Run: `orca plugin dev load spike` (approve), then `orca plugin dev request spike probe.https --json`.
`mcpServers`: `tandem-http` is served by the worker on 127.0.0.1:47811 (works for Claude Code and Codex); `tandem-spike` uses a `node -e` loader that reads Orca's private `plugins/<key>/current` file (Claude Code only, Windows `APPDATA` only).
