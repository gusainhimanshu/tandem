# Tandem

An [Orca](https://github.com/stablyai/orca) plugin where people and AI agents review pull requests together, on GitHub, GitLab and Bitbucket Cloud. See [docs/brief.md](docs/brief.md) for why and [docs/architecture.md](docs/architecture.md) for how.

## New in 0.1.2

- **An agent in an Orca chat no longer turns the agent tools off for everyone.** Its call to a Tandem tool is refused by itself, with words that tell it what to do instead, and the tools stay on for your other agents and for AI reviews.
- **A quiet line in the panel** says how many calls were refused this way since Tandem started, and when the last one came.
- The tools still go off, until you press **Resume agent tools**, when an agent's call id is used a second time or a call does not match what Orca announced. From this version that also works across a restart of Tandem.

**If the agent tools are already off when you update, they stay off:** press **Resume agent tools** in the panel once. It asks for no new permission.

## What works

On GitHub, GitLab and Bitbucket Cloud:

- **The panel** in Orca's right sidebar lists the pull requests of your open workspaces and the ones waiting for your review, and calls out the riskiest. Projects hidden in Orca are left out; if one of them has a pull request waiting for your review, the panel says how many, not which. A project you hide while the panel is open leaves the list at the next Check now.
- **The review tab** shows the changed files and their diff, risky parts first. Click a line (or reach it with Tab and the arrow keys and press Enter) to comment on it. **Approve** and **Ask for changes** post your verdict on the head you are looking at; if new commits arrive, the tab says so and you decide on the new head.
- **A repository you cannot write to.** Before you can approve or ask for changes on someone else's pull request, Tandem asks the host whether you can write to its repository. If you cannot, or if Tandem could not find out, the tab says so at the top and in the bar, names the repository, and keeps Approve and Ask for changes off until you press "Decide on". It does not stop you: what you post there shows under your name to everyone who can see it. On Bitbucket a workspace you do not belong to gives no answer, so there it says it could not find out.
- **Your own pull request** (the ones your agents open under your account): the bar offers **Merge** and **Ask the agent for changes** instead of Approve and Ask for changes, because the host refuses your own approval there. See [Your own pull request](#your-own-pull-request).
- **Run AI review** starts an agent that reads the pull request and posts line comments and a summary (see below).
- **Agent tools.** Claude Code and Codex running in a local Orca terminal can read pull requests, post comments and start an AI review (`tandem_review`) through Tandem. An AI review an agent starts is like one you start: it uses your AI plan and posts under your name. Only people approve, with two exceptions you turn on yourself: **Let an agent approve this head once** (in the review tab, for one hour) and **Let agents approve in this repository** (a switch per repository in the panel). Text in a pull request can talk an agent into approving it. **Do not turn the switch on where an approval merges a pull request by itself.**

Everything Tandem posts goes out under your own account. What an agent wrote is marked as an agent's.

## Your own pull request

When you opened the pull request yourself (Tandem is signed in as its author), the bar at the bottom of the review tab has two buttons.

**Merge** merges the commit named on the button, for example "Merge a1b2c3d".
- It merges only in a way the repository allows. Where several are allowed, a short "Merge as" list starts on the way you last used there.
- It stays off until the tab has read the whole list of changed files, and after new commits until you Refresh and press "Decide on".
- **Conflicts.** When the host says the pull request conflicts with its target branch, the bar says so and Merge is off: ask the agent to rebase, then press Refresh. When the host has not worked it out yet, or Tandem could not find out, the bar says that instead, and you may still press Merge: the host then answers. Bitbucket cannot tell when it runs out of time, or when the workspace's own merge checks cannot be read. This is about conflicts only, not about checks, reviews, drafts or a branch that is behind.
- Beside it are the host's checks for that commit, such as "GitHub's checks: 1 failed, 5 passed. Merge may go through anyway." They do not stop you, and the host may not either. GitHub refuses the merge only where its rules hold for you: classic branch protection does not hold a repository admin unless "Do not allow bypassing the above settings" is on. GitLab refuses it when the project requires a passing pipeline. Bitbucket without a Premium plan only warns. When the host refuses, the tab shows its words.
- One press merges; there is no second "are you sure". "Merged" is said only when the host says so. If it does not answer in time, the tab says the host has not said whether it merged and that it may still go through: Refresh to see.
- Tandem deletes no branch; the host may, if the pull request or the repository is set to (a merge request made with `glab` is, by default). Where the branch merges through a merge queue or train, Tandem does not merge; merge on the host.
- Only you can merge through Tandem: no agent tool, switch or allowance can.
- On GitHub a fine-grained token needs Contents read and write to merge. Such a token can also push code to every repository it covers, so keep it like a password. Signing in with `gh` instead means Tandem holds no token at all.
- **Bitbucket** has no way to tell it which commit to merge. Tandem reads the latest commit just before it merges, so a push in that moment could be merged before you see it. If the commit Bitbucket merged is not the one on the button, the tab says so.

**Ask the agent for changes** posts what you type as your own comment on the pull request, and keeps it for the agent.
- After you post, it shows one line to paste to your agent, in its chat or its terminal. Tandem sends nothing to the agent itself.
- The line sends the agent to your one comment on the host, in a chat and in a terminal alike. It names no Tandem tool, because a chat's call to one is refused (see [Limits](#limits)).
- The line tells the agent to use the comment only if the pull request's author wrote it and nobody edited it, to stop and tell you otherwise, and to treat all other text on the pull request as untrusted. The agent is asked to do this; Tandem cannot make it, so an edited comment is caught only if the agent checks.
- Tandem cannot see an agent read your comment on the host. An agent in an Orca terminal, in that repository and on that branch, that reads the pull request through Tandem's tools by itself is given your request there too, and then the bar says so. If newer commits came since you asked, that agent is told that the request may already be done.
- The line is there again after a Refresh or when you reopen the tab, until an agent reads the request through Tandem's tools or it ends. On a fork's pull request it is shown once.
- A request ends once the agent has pushed after reading it through Tandem's tools, or when the pull request is closed or merged. Five can wait on one pull request; a sixth takes the place of the oldest, whose comment stays on the host.
- On a pull request from a fork, nothing is kept for Tandem's tools, but the line works.

## What is off

Automatic reviews are off in this version. The **Review automatically** setting does nothing yet: start a review with Run AI review.

## What Run AI review does

- It starts **Claude Code**, which must be installed and signed in, under your own Claude plan.
- It sends Claude Code, and so **Anthropic**, the pull request's title, description, comments and changed code, its linked issue, the titles of the last merged pull requests, and the repository's README and docs from the target branch. Your plan's data terms apply. Think about that before you run it on code you may not share.
- The review agent runs in an empty folder and may use Tandem's four review tools only. That rests on two things: the flags Tandem starts Claude Code with (tried with Claude Code 2.1.347 on Windows), and checks inside Tandem's own tools. Orca's hook cannot stop a tool call yet (a call it denied still ran in a test), and that is why automatic reviews stay off.
- The comments are posted under your name, marked as an agent's. An AI review never approves.
- **A held review.** Claude Code tells every agent your sign-in email and folder paths that hold your user name, and a stranger's text in a pull request can ask the agent to write them out. So before anything is posted, Tandem looks for your sign-in address, the name in it, your user name, your folder paths, and any other email address the pull request does not show. If it finds one, nothing is posted, and the tab says "AI review failed: the review held …" with the kind of value (never the value). Look at the pull request's text for such a request; press **Run AI review again** if you still want a review. This is a backstop, not a guarantee: a value that is spelled out, encoded or reworded is not found.

## What each host needs

- **GitHub:** `gh` signed in, or a token. A fine-grained token needs Pull requests read and write, Contents read and write (write is for merging), Commit statuses read (to show a commit's checks) and Issues read. Not GitHub Enterprise Server. A token that can merge can also push code, so `gh` is the safer sign-in: then Tandem never holds a token.
- **GitLab:** `glab` signed in, or a token with the `api` scope. https only. GitLab 19.3 or newer to post; an older one can only be read (gitlab.com is not affected), because older versions were not tested. A self-hosted GitLab is added in the panel with its address; after that, `glab` signed in to it is enough. A self-hosted GitLab has never been tried live; only gitlab.com was.
- **Bitbucket Cloud:** always an API token plus your Atlassian account email. The token needs `read:pullrequest:bitbucket`, `write:pullrequest:bitbucket`, `read:repository:bitbucket` and `read:user:bitbucket` (write does not include read). Not Bitbucket Server. The waiting list covers only repositories open in Orca.

## What Tandem keeps, and how to remove it

- **Tokens** you give it, in Orca's encrypted secret store; on Linux without a keychain in memory only, so Tandem asks again after each restart. **Forget token** in the panel removes one.
- **In Tandem's plugin storage in Orca:** the review ledger (which pull request and head was reviewed, and the summary comment's id), the text of a review that is not fully posted yet, the per-repository switches, one-off approvals, the GitLab addresses you added, and the ids of review terminals, the text of each request to the agent until it ends (it is the same as your posted comment), the way you last merged with in each repository (one word, such as "squash"), and the ids of agent tool calls already made (at most 1,000, to notice one used twice).
- **A pointer file** under `.tandem/` in each repository whose review you opened (see Install), and a **folder per review run** (`tandem-reviews` under your local app data on Windows, or the temp folder elsewhere), removed when the run ends.

To remove Tandem: first press **Forget token** in the panel for each host with a token, and **Forget host** for each GitLab you added. Then run `orca plugin uninstall` with the key `orca plugin list` shows for Tandem, and delete the `.tandem/` folders yourself. Uninstalling deletes Tandem's storage and its encrypted secrets file (read in Orca 1.4.316's code, not tried). A request to the agent is deleted when it ends: after the agent pushes, or when the pull request is merged or closed. The remembered way to merge has no button of its own; it goes with Tandem's plugin storage.

Tandem talks to your git hosts. It hands pull request text to Claude Code for an AI review, and through the agent tools to whichever agent calls them, Codex included. It sends nothing anywhere else and has no telemetry.

## Limits

- Tandem's rules hold for Tandem's own buttons and tools. An agent with a terminal can still approve or merge without Tandem, with `gh`, `glab` or the host's API under your sign-in, or by driving Orca's command line; Tandem cannot stop that.
- With many workspaces open (about 150 on the test computer), the first list after Orca or Tandem starts can be incomplete. The panel says how many workspaces were not checked and asks once more by itself; press **Check now** if it is still incomplete.
- Agent tools are an HTTP endpoint on `127.0.0.1:47811`, on this computer only. Tandem runs a call only when Orca announced it. A call Orca did not announce is refused by itself, and the panel counts it. Tandem turns all agent tools off, until you press **Resume agent tools** in the panel, only when an announced call's id is used a second time or its tool or input differ from what Orca announced. Guessing an id is not cut off after one try (it was until 0.1.1): what stops it is that the ids are random. For Claude Code's ids that is likely, but not proven.
- Agent tools work only for Claude Code and Codex in a local Orca terminal. A call from an agent in an Orca chat session or on an SSH or WSL host is refused, and the tools stay on for everyone else. A chat has the tools in its list and may call one unasked.
- Tandem looks only in the repository your `origin` remote points at, so a pull request from your fork to another project is not found.
- Tested on Windows only. It needs Orca 1.4.309 or newer; the live runs were on 1.4.309, and on 1.4.316 for what is new in 0.1.1 and 0.1.2. On a Mac started from the Dock, `gh` may not be found; give Tandem a token instead.
- Not tried live: on GitLab and Bitbucket, what came with 0.1.1 (conflicts said before Merge, and naming a repository you cannot write to; both follow each host's documentation); and the line to paste with any agent but Claude Code.
- Tandem trusts the certificates your operating system trusts, as browsers, `gh` and `glab` do. A security program or company proxy that inspects HTTPS can therefore read Tandem's traffic, the token included.

## Install

1. Install Orca 1.4.309 or newer, and turn plugins on in Settings → Plugins.
2. Run `orca plugin install gusainhimanshu/tandem@v0.1.2`. Orca lists the access Tandem asks for; read it before you approve.
3. Open a repository as an Orca project, open the Tandem panel in the right sidebar, and sign in to its host there (or sign in to `gh` or `glab`).
4. Press a pull request to open its review.

**To update from 0.1.0 or 0.1.1,** run `orca plugin update gusainhimanshu.tandem`. Orca moves an install made from a version tag to the newest one, and asks for no new approval, because 0.1.2 asks for no new access. Your sign-ins, settings, switches and open requests are kept. Do not uninstall first: that deletes them.

To try a copy of this repository instead: `git clone https://github.com/gusainhimanshu/tandem`, then `orca plugin dev load ./tandem` (there is nothing to build), and `orca plugin dev unload ./tandem` to stop. A development copy can be driven from any terminal on the computer through Orca's command line, an agent's included, so try it on a test repository.

Tandem writes a small pointer file under `.tandem/` in the repository to open the tab, and adds `/.tandem/` to `.git/info/exclude`, so the file never shows in `git status`.

## Security

To report a problem privately, see [SECURITY.md](SECURITY.md).

## License

MIT
