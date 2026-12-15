# Tandem

An Orca plugin where people and AI agents review pull requests together. See [docs/brief.md](docs/brief.md) for what it does and [docs/architecture.md](docs/architecture.md) for how.

## Try it

Tandem is not released yet. You load it from a copy of this repository as a development plugin. In this first version it reads GitHub pull requests and posts line comments.

1. Install [Orca](https://github.com/stablyai/orca) 1.4.309 or newer, and turn plugins on in Orca's Settings → Plugins.
2. Sign in to GitHub. Either run `gh auth login` in a terminal, or wait and paste a token into Tandem's panel in step 6.
3. Get Tandem: `git clone https://github.com/gusainhimanshu/tandem`. There is nothing to build.
4. Load it: `orca plugin dev load ./tandem`. Orca lists the access Tandem asks for and prints an approval command. Read the list, then run that command if you agree.
5. In Orca, open the repository you want to review as a project, and check out the branch of an open pull request.
6. Open the Tandem panel in the right sidebar. It shows how Tandem signs in to each host, with "Connect" if it needs a token, and the pull request of your open branch.
7. Press the pull request, and its review opens as a tab with the changed files and their diff.
8. Click a line of the diff, or use Tab and the arrow keys to reach it and press Enter. Type your comment and press Comment (or Ctrl+Enter). It is posted to the pull request on GitHub, on that line, under your account.

Tandem writes a small pointer file at `.tandem/` inside the repository to open the tab. It adds `/.tandem/` to the repository's `.git/info/exclude`, so the file never shows in `git status` and is never committed.

To stop: `orca plugin dev unload ./tandem`.

A development copy can be driven from any terminal on the computer through Orca's command line, including an agent's. So try it on a test repository, not one that matters. See "Who is acting" in [docs/architecture.md](docs/architecture.md).

## License

MIT
