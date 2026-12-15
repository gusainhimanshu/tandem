# Tandem

People and AI agents reviewing pull requests together, on the git host the team already uses.

## Language

**Pull request**:
A proposed set of commits to be merged into a target branch. Covers GitLab's merge request.
_Avoid_: Merge request, MR, PR (in code and model names)

**Host**:
The service holding the pull request: GitHub, GitLab (gitlab.com or self-hosted) or Bitbucket Cloud.
_Avoid_: Provider, forge, remote

**Reviewer**:
A user the pull request asks for a review.
_Avoid_: Assignee, participant

**Verdict**:
A reviewer's stance on a pull request: approved, changes requested, or none.
_Avoid_: Review, vote, status

**Thread**:
A comment anchored to a place in the diff or to the pull request, plus its replies.
_Avoid_: Discussion, conversation

**Draft comment**:
A comment its author has saved but not yet published.
_Avoid_: Pending comment, pending review

**Draft pull request**:
A pull request its author marks as not ready to merge.
_Avoid_: WIP

**Summary comment**:
The single Tandem comment on a pull request that holds the AI summary and is edited in place.
_Avoid_: Review body

**Actor**:
Who wrote a comment or gave a verdict: a person or an agent. Both may use the same host account.
_Avoid_: Author (means the pull request's author), bot

**Head**:
The newest commit of a pull request. Comments, verdicts and review runs are tied to the head they were made against.
_Avoid_: Tip, latest (alone)

**Review run**:
One automatic AI review of one pull request at one head. It produces the summary comment, line comments and a recommendation.
_Avoid_: Scan, job, auto-review (as a noun)

**Recommendation**:
An agent's stated stance on a pull request, written as text. It is not a verdict.
_Avoid_: Agent verdict, vote

**Own pull request**:
A pull request whose author is the account the person is signed in to the host with. Agents working under that account open such pull requests.
_Avoid_: Self-authored PR, my PR

**Merge**:
Putting a pull request's commits into its target branch on the host. In Tandem only a person does it, with the Merge button, and only on their own pull request.
_Avoid_: Land, ship, accept

**Send-back**:
A person's request for changes on their own pull request, posted as their comment and kept for the agent working on that branch to read. It is not a verdict.
_Avoid_: Change request (that is the verdict), feedback, rejection

**Allowance**:
A person's one-off permission for an agent to approve one pull request at its current head.
_Avoid_: Grant, override
