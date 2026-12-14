# Tandem: brief (first version)

**What it is:** an Orca plugin where people and AI agents review pull requests together.
**For:** anyone using Orca, published free as a public plugin (MIT license, repo on gusainhimanshu's GitHub).

## First version includes

1. **PR summary at the top** (at most 7 bullets, easy to skim)
   - what the product is
   - what changed recently
   - what this PR does
   - the risky parts
   - what to check
   - how big the change is

   It is written by AI from the README, the docs, the last ~20 merged PRs and the linked issue. It is also posted on the PR as one comment, updated instead of reposted.
2. **Review screen in Orca:** see the changed files and their diff, leave line comments, and approve or ask for changes.
3. **Agent connection:** AI agents in Orca (Claude Code, Codex and others) can read the PR, comment and recommend through the same actions.
4. **Who left it:** each comment shows whether a person or an agent wrote it.
5. **Approvals:** only people approve, unless the user allows agents to, with a per-repository setting (off by default) or a one-off "let the agent approve this PR" button.
6. **Automatic AI review:**
   - right away when an Orca agent pushes code or opens a PR
   - an hourly check while Orca is open, for PRs opened outside Orca where you're a reviewer
   - on request, with a button or an agent command
   - it runs on your default Orca agent, which you can change in settings
7. **Git hosts:** GitHub, GitLab (including self-hosted) and Bitbucket Cloud. The plugin uses the GitHub or GitLab command-line tools if they're signed in; otherwise it asks once for a token, kept in the computer's secure keychain.
8. **Everything is posted to the git host,** so the review shows where the team already looks.

## Not in the first version

- Self-hosted Bitbucket (Bitbucket Server)
- Use outside Orca (a web app)
- Paid features or hosting
