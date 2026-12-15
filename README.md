# Tandem

An [Orca](https://github.com/stablyai/orca) plugin where people and AI agents review pull requests together, on GitHub, GitLab and Bitbucket Cloud. See [docs/brief.md](docs/brief.md) for why and [docs/architecture.md](docs/architecture.md) for how.

## What works

On GitHub, GitLab and Bitbucket Cloud:

- **The panel** in Orca's right sidebar lists the pull requests of your open workspaces and the ones waiting for your review, and calls out the riskiest.
- **The review tab** shows the changed files and their diff, risky parts first. Click a line (or reach it with Tab and the arrow keys and press Enter) to comment on it. **Approve** and **Ask for changes** post your verdict on the head you are looking at; if new commits arrive, the tab says so and you decide on the new head.
- **Run AI review** starts an agent that reads the pull request and posts line comments and a summary (see below).
- **Agent tools.** Claude Code and Codex running in a local Orca terminal can read pull requests and post comments through Tandem. Only people approve, with two exceptions you turn on yourself: **Let an agent approve this head once** (in the review tab, for one hour) and **Let agents approve in this repository** (a switch per repository in the panel). Text in a pull request can talk an agent into approving it. **Do not turn the switch on where an approval merges a pull request by itself.**

Everything Tandem posts goes out under your own account. What an agent wrote is marked as an agent's.

## What is off

Automatic reviews are off in this version. The **Review automatically** setting does nothing yet: start a review with Run AI review.

## What Run AI review does

- It starts **Claude Code**, which must be installed and signed in. It runs in an empty folder, with Tandem's review tools only.
- It sends Claude Code the pull request's text: its description, diff and comments, its linked issue, and the repository's README and docs from the target branch.
- It uses your own AI plan.
- The comments are posted under your name, marked as an agent's. An AI review never approves.
- A review is held, and nothing is posted, if it would contain an email address or your user name: text in a pull request may try to make an agent leak them.

## What each host needs

- **GitHub:** `gh` signed in, or a token. A fine-grained token needs Pull requests read and write, Contents read and Issues read. Not GitHub Enterprise Server.
- **GitLab:** `glab` signed in, or a token with the `api` scope. https only. GitLab 19.3 or newer to post; an older one can only be read (gitlab.com is not affected). Older versions run quick actions from text Tandem could not test against, so the floor stays until they are tested live. A self-hosted GitLab is added in the panel with its address; after that, `glab` signed in to it is enough.
- **Bitbucket Cloud:** always an API token plus your Atlassian account email. Not Bitbucket Server. The waiting list covers only repositories open in Orca.

A token you give Tandem is kept in Orca's secret store. On Linux without a keychain it is kept in memory only, and Tandem asks for it again after each restart.

## Limits

- Agent tools work only for Claude Code and Codex in a local Orca terminal. A call from an agent in an Orca chat session or on an SSH or WSL host turns all agent tools off until you press **Resume agent tools** in the panel.
- Tandem looks only in the repository your `origin` remote points at, so a pull request from your fork to another project is not found.
- Tested on Windows only, with Orca 1.4.309 or newer. On a Mac started from the Dock, `gh` may not be found; give Tandem a token instead.
- Tandem trusts the certificates your operating system trusts, as browsers, `gh` and `glab` do. A security program or company proxy that inspects HTTPS can therefore read Tandem's traffic, the token included.

## Install

1. Install Orca 1.4.309 or newer, and turn plugins on in Settings → Plugins.
2. Run `orca plugin install gusainhimanshu/tandem`. Orca lists the access Tandem asks for; read it before you approve.
3. Open a repository as an Orca project, open the Tandem panel in the right sidebar, and sign in to its host there (or sign in to `gh` or `glab`).
4. Press a pull request to open its review.

To try a copy of this repository instead: `git clone https://github.com/gusainhimanshu/tandem`, then `orca plugin dev load ./tandem` (there is nothing to build), and `orca plugin dev unload ./tandem` to stop. A development copy can be driven from any terminal on the computer through Orca's command line, an agent's included, so try it on a test repository.

Tandem writes a small pointer file under `.tandem/` in the repository to open the tab, and adds `/.tandem/` to `.git/info/exclude`, so the file never shows in `git status`.

## Security

To report a problem privately, see [SECURITY.md](SECURITY.md).

## License

MIT
