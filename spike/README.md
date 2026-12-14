# Tandem platform spike (throwaway)

Proves the facts in `../docs/platform.md`. Not product code.

- `src/worker.ts`: one `probe.*` handler per claim; logs events and hooks to storage key `log`.
- `src/panel.tsx`: sidebar panel with a fake diff, to see what fits.
- `editor/review.html`: custom editor for `.tandem-review` files (main-area view).
- `mcp/server.mjs`: stdio MCP server with one tool that echoes what it knows about its caller.

Run: `orca plugin dev load spike` (approve), then `orca plugin dev request spike probe.https --json`.
The MCP server path in `orca-plugin.json` is absolute to the author's machine.
