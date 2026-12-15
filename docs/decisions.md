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
- 2026-12-14 Nothing is committed straight to main, docs included, and the Senior Manager (Home chat) merges every pull request.
- 2026-12-14 Docs-only pull requests may merge without checks until CI exists; CI is the first build task, so every code pull request has checks.
- 2026-12-14 Instant review on push or new PR covers Claude Code and Codex in an Orca terminal: the re-probe showed Codex fires the same tool hooks. For other agents Tandem checks when the agent finishes. This replaces the earlier "only for Claude Code" line; brief line 6 updated.
- 2026-12-14 The eight "Differs from the brief" lines in docs/architecture.md are accepted: (1) the hourly check is limited to repositories in Orca (narrowed in review to Bitbucket only); (2) an agent's comment is posted from the person's account and marked by a line in its text; (3) a host may refuse approval of a pull request opened from your own account; (4) "only people approve" covers Tandem's own buttons and tools, not gh, glab or the host API; (5) no token storage on Linux without a keychain; (6) no linked issue on Bitbucket Cloud; (7) a small review file under .tandem/ in the repository folder, hidden from git; (8) no tools or automatic review for agents in chat sessions or on SSH or WSL hosts.
- 2026-12-14 The hourly check starts at most 3 automatic reviews; the rest wait for the next check. Reviews after a push are not limited.
- 2026-12-14 Tandem has one "Automatic review" setting, on by default, that turns automatic reviews off.
- 2026-12-14 The one-off "let the agent approve this PR" lasts until it is used, until the head changes, or 1 hour at most.
- 2026-12-14 A finished review leaves its agent terminal open; Tandem does not ask for the permission to close terminals.
- 2026-12-14 The CEO chose look 2, Risk first (docs/looks/README.md). Every screen is built to it from the start; there is no plain-skeleton stage.
- 2026-12-14 An unattended review run never approves, whatever the per-repository switch says. It recommends, and its summary says so. With the switch on, an agent can approve only through tandem_approve, for the head it names, from an Orca terminal that is not one of Tandem's own review terminals: that is any agent in an Orca terminal, including automations and agents started by other agents. Senior Manager's decision after the security review; listed as "Differs from the brief" 11 (brief line 5).
- 2026-12-14 "Differs from the brief" lines 9, 10 and 11 in docs/architecture.md are accepted by the Senior Manager: (9) the per-repository switch never covers a pull request from a fork; (10) two teammates who both use Tandem on one pull request each get their own AI review and summary comment; (11) an automatic review never approves.
- 2026-12-15 The review tab's policy allows inline styles (`style-src 'self' 'unsafe-inline'`), because Orca's frame rewrites an inline style with the theme's colours on every theme change and under a stricter policy each rewrite is blocked and the page loses Orca's colours (docs/platform.md). Scripts stay `'self'` only, with Trusted Types required and `default-src 'none'`. What it gives up: if markup ever reached the page through a hole, inline CSS in it would apply; the tab writes no markup from host text, and Trusted Types blocks the HTML sinks.
