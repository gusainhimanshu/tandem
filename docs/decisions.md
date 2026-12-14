# Decisions

One dated line per decision, newest last.

- 2026-12-14 CEO approved the first-version brief (docs/brief.md). Repo is public, MIT, topic orca-plugin.
- 2026-12-14 CI runs on GitHub-hosted runners (free for a public repo).
- 2026-12-14 Every pull request, docs-only ones included, gets a fresh reviewer before merge (handbook section 4). This replaces an earlier line that let the manager merge docs pull requests alone.
- 2026-12-14 Before the architecture, a platform spike confirms what an Orca plugin can do (docs/platform.md); nothing is built on an unconfirmed fact.
- 2026-12-14 Review agent: a plugin cannot read Orca's default agent, so automatic review runs on a "Review agent" setting in Tandem, default Claude Code. Accepted by the Senior Manager; brief line 6 updated.
- 2026-12-14 Instant review on push or new PR works only for Claude Code in an Orca terminal (tool hooks). For other Orca agents Tandem checks for a PR when the agent finishes. Accepted by the Senior Manager; brief line 6 updated.
- 2026-12-14 The per-repository "agents may approve" switch lives in Tandem's own panel and storage, because Orca Settings has no per-repository scope. Accepted by the Senior Manager; brief line 5 updated.
- 2026-12-14 The review screen is a full main-area tab (custom editor), because sidebar components have no line click; the sidebar lists the PRs. Accepted by the Senior Manager; brief line 2 updated.
- 2026-12-14 Tokens are kept in the plugin's encrypted secrets file, whose key is in the OS keychain. Where glab is not installed, GitLab uses the token path. Accepted by the Senior Manager; brief line 7 updated.
- 2026-12-14 Nothing is committed straight to main, docs included: every change goes through a pull request with a fresh reviewer, and the Senior Manager (Home chat) merges it.
- 2026-12-14 Docs-only pull requests may merge without checks until CI exists; CI is the first build task, so every code pull request has checks.
