# Tandem: brief (first version)

**What it is:** an Orca plugin where people and AI agents review pull requests together.
**For:** anyone using Orca, published free as a public plugin (MIT license, repo on gusainhimanshu's GitHub).

## First version includes

On GitLab it posts only to version 19.3 or newer; an older GitLab is read-only (gitlab.com is not affected). See the decision of 15 Dec 2026 in [decisions.md](decisions.md).

1. **PR summary at the top** (at most 7 bullets, easy to skim)
   - what the product is
   - what changed recently
   - what this PR does
   - the risky parts
   - what to check
   - how big the change is

   It is written by AI from the README, the docs, the last ~20 merged PRs and the linked issue. It is also posted on the PR as one comment, updated instead of reposted.
2. **Review screen in Orca:** see the changed files and their diff, leave line comments, and approve or ask for changes. The review opens as a full tab; the sidebar lists the PRs.

   _Note, 15 Dec 2026: on a pull request you opened yourself, which is how your agents open them, the host refuses your approval or change request. There the screen offers **Merge** and **Ask the agent for changes** instead: your text is posted as your comment and kept for the agent on that branch, which gets it through Tandem's tools the next time it reads the pull request, so it can fix and push. You tell the agent to read it; Tandem gives you one line to paste. See the decision of that date in docs/decisions.md._

   _Note, 22 Dec 2026: from 0.1.1 the line also works pasted into an agent that runs as a chat. Such an agent cannot use Tandem's tools; the line sends it to your one comment on the host. Tandem itself sends nothing to an agent._
3. **Agent connection:** AI agents in Orca (Claude Code, Codex and others) can read the PR, comment and recommend through the same actions.
4. **Who left it:** each comment shows whether a person or an agent wrote it.
5. **Approvals:** only people approve, unless the user allows agents to, with a per-repository switch in Tandem's own panel (off by default) or a one-off "let the agent approve this PR" button.

   _Note, 15 Dec 2026: merging is never open to agents. Only a person merges, with Tandem's own button; the switch and the one-off button are for approvals only._
6. **Automatic AI review:**
   - right away when an agent in an Orca terminal (Claude Code or Codex, tested) pushes code or opens a PR; for other agents, when the agent finishes
   - an hourly check while Orca is open, for PRs opened outside Orca where you're a reviewer
   - on request, with a button or an agent command
   - it runs on the review agent chosen in Tandem's settings (Claude Code by default)

   _Note, 15 Dec 2026: automatic reviews (the first two points) are switched off in the first version; reviews run on request only. See the decision of that date on automatic reviews in docs/decisions.md._
7. **Git hosts:** GitHub, GitLab (including self-hosted) and Bitbucket Cloud. The plugin uses the GitHub or GitLab command-line tools if they're signed in; otherwise it asks once for a token, kept in an encrypted file whose key is in the computer's secure keychain.
8. **Everything is posted to the git host,** so the review shows where the team already looks.

## Not in the first version

- Self-hosted Bitbucket (Bitbucket Server)
- Use outside Orca (a web app)
- Paid features or hosting

_Changed 14 Dec 2026 to match what an Orca plugin can do (lines 2, 5, 6 and 7); see docs/decisions.md and docs/platform.md. Line 6 changed again the same day: the re-probe showed instant review also covers Codex._
