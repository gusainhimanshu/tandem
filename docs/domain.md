# Tandem: pull request review across hosts

Checked against official docs on 2026-12-14, and live on gitlab.com and bitbucket.org on 15 Dec 2026 (tasks 11 and 12). **[?]** = not confirmed from official docs. Terms: [GLOSSARY.md](../GLOSSARY.md).

API roots: GitHub `api.github.com` (`R` = `/repos/{o}/{r}/pulls/{n}`); GitLab `https://<host>/api/v4` (`M` = `/projects/:id/merge_requests/:iid`); Bitbucket `api.bitbucket.org/2.0` (`B` = `/repositories/{ws}/{repo}/pullrequests/{id}`).

## Terms

| Model | GitHub | GitLab | Bitbucket Cloud |
|---|---|---|---|
| Pull request (number) | pull request (`number`) | merge request (`iid`, not `id`) | pull request (`id`, per repo) |
| Review (batch) | review object with `event` | draft notes published together; no review object | none |
| Approval / unapprove | review `APPROVE` / **no unapprove**: dismiss | approve / unapprove | approve / DELETE approve |
| Request changes | review `REQUEST_CHANGES` | reviewer state `requested_changes` | `request-changes` |
| Thread | review thread | discussion | comment + replies (`parent`) |
| Draft comment | comment in a `PENDING` review | draft note | comment `pending: true` |
| Draft PR | `draft` | `draft` | `draft` |
| Reviewer | requested users and teams; leaves the list after reviewing | stays listed, with a state | `reviewers` / `participants`; stays listed |

## Calls

### Find and read

| Need | GitHub | GitLab | Bitbucket |
|---|---|---|---|
| Waiting for my review | [`GET /search/issues`](https://docs.github.com/en/rest/search/search#search-issues-and-pull-requests) `q=is:pr is:open review-requested:@me -author:@me archived:false` (includes my teams; [`user-review-requested`](https://docs.github.com/en/search-github/searching-on-github/searching-issues-and-pull-requests) = direct only) | [`GET /merge_requests`](https://docs.gitlab.com/api/merge_requests/#list-merge-requests) `?scope=reviews_for_me&state=opened` | **Per repo**: [`GET …/pullrequests`](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-pullrequests/#api-repositories-workspace-repo-slug-pullrequests-get) `?q=reviewers.uuid="{me}" AND state="OPEN"` ([the docs filter on `reviewers.nickname`](https://developer.atlassian.com/cloud/bitbucket/rest/intro/#filtering), so `reviewers.<field>` is right). A reviewer stays listed after a verdict: drop the ones whose `participants` entry for me has a `state` |
| Me (current user id) | [`GET /user`](https://docs.github.com/en/rest/users/users#get-the-authenticated-user) | [`GET /user`](https://docs.gitlab.com/api/users/#retrieve-the-current-user) | [`GET /user`](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-users/#api-user-get) |
| Open PR for a pushed branch | [`GET …/pulls`](https://docs.github.com/en/rest/pulls/pulls#list-pull-requests) `?head={owner}:{branch}&state=open` | [list MRs](https://docs.gitlab.com/api/merge_requests/#list-project-merge-requests) `?source_branch={branch}&state=opened` | list PRs `?q=source.branch.name="{branch}" AND state="OPEN"` |
| The same for many branches | GraphQL `repository.pullRequests(headRefName:, states: OPEN)`, one alias per branch (50 took 0.9 s through `gh`); the filter is the name alone, so compare `headRepositoryOwner` | GraphQL `project.mergeRequests(sourceBranches: [...], state: opened)` | `?q=state="OPEN" AND source.branch.name IN ("a","b")` |
| README and docs | [`GET …/readme`](https://docs.github.com/en/rest/repos/contents#get-a-repository-readme), [`GET …/contents/{path}`](https://docs.github.com/en/rest/repos/contents#get-repository-content) `?ref=` | [`GET …/repository/tree`](https://docs.gitlab.com/api/repositories/#list-all-repository-trees-in-a-project), [`…/files/:path/raw`](https://docs.gitlab.com/api/repository_files/#retrieve-a-raw-file-from-a-repository) `?ref=` | [`GET …/src/{commit}/{path}`](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-source/#api-repositories-workspace-repo-slug-src-commit-path-get) (file or directory) |
| PR details | [`GET R`](https://docs.github.com/en/rest/pulls/pulls#get-a-pull-request) | [`GET M`](https://docs.gitlab.com/api/merge_requests/#retrieve-a-merge-request); reviewer states: [`GET M/reviewers`](https://docs.gitlab.com/api/merge_requests/#retrieve-merge-request-reviewers) | [`GET B`](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-pullrequests/#api-repositories-workspace-repo-slug-pullrequests-pull-request-id-get) |
| Linked issue | GraphQL [`PullRequest.closingIssuesReferences`](https://docs.github.com/en/graphql/reference/pulls#object-pullrequest) | [`GET M/closes_issues`](https://docs.gitlab.com/api/merge_requests/#list-issues-that-close-on-merge), [`/related_issues`](https://docs.gitlab.com/api/merge_requests/#list-issues-related-to-the-merge-request) | **None.** The issue tracker API was [removed 2026-08-20](https://developer.atlassian.com/cloud/bitbucket/changelog/#CHANGE-3071). At most, show a Jira key found in the title or branch |
| Changed files | [`GET R/files`](https://docs.github.com/en/rest/pulls/pulls#list-pull-requests-files) | [`GET M/diffs`](https://docs.gitlab.com/api/merge_requests/#list-merge-request-diffs) | [`GET B/diffstat`](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-pullrequests/#api-repositories-workspace-repo-slug-pullrequests-pull-request-id-diffstat-get) (redirects) |
| Whole diff | `GET R` with `Accept: application/vnd.github.diff` | [`GET M/raw_diffs`](https://docs.gitlab.com/api/merge_requests/#show-merge-request-raw-diffs) | [`GET B/diff`](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-pullrequests/#api-repositories-workspace-repo-slug-pullrequests-pull-request-id-diff-get) (redirects; [`?path=`](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-commits/#api-repositories-workspace-repo-slug-diff-spec-get) for one file) |
| Existing comments | [`GET R/comments`](https://docs.github.com/en/rest/pulls/comments#list-review-comments-on-a-pull-request), [`GET R/reviews`](https://docs.github.com/en/rest/pulls/reviews#list-reviews-for-a-pull-request) | [`GET M/discussions`](https://docs.gitlab.com/api/discussions/) | [`GET B/comments`](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-pullrequests/#api-repositories-workspace-repo-slug-pullrequests-pull-request-id-comments-get) |
| Last ~20 merged | [`GET …/pulls`](https://docs.github.com/en/rest/pulls/pulls#list-pull-requests) `?state=closed&sort=updated&direction=desc`, keep `merged_at != null` | [list MRs](https://docs.gitlab.com/api/merge_requests/#list-project-merge-requests) `?state=merged&order_by=merged_at&per_page=20` (17.2+) | list PRs `?state=MERGED&sort=-updated_on` |

- **Branch lookup**: zero or several PRs can match. Ask the **target** repo; for a fork that is the parent, with the fork owner in GitHub's `head`. Compare the head SHA with what was pushed.
- **README and docs**: read them from the host API at the **target** branch, so no checkout is needed and a PR cannot rewrite its own context.

**Size and pages**

- GitHub: 30 per page, [max 100](https://docs.github.com/en/rest/using-the-rest-api/using-pagination-in-the-rest-api); follow `Link`. `/files` stops at 3,000 files. Web [diff limits](https://docs.github.com/en/repositories/creating-and-managing-repositories/repository-limits): 20,000 lines or 1 MB total, 20,000 lines or 500 KB per file, 300 files; the `.diff` call can answer 406. **[?]** that the API uses the same numbers, and when `patch` is omitted: treat a missing `patch` as "not shown".
- GitLab: 20 per page, [max 100](https://docs.gitlab.com/api/rest/#pagination). Flags `collapsed` (fetchable) and `too_large` (not) need 18.4+. [gitlab.com](https://docs.gitlab.com/user/gitlab_com/#diff-display-limits): patch 200 KB, 3,000 files, 100,000 lines; [self-managed](https://docs.gitlab.com/administration/diff_limits/) is configurable (default 1,000 files, 50,000 lines). `changes_count` caps at `"1000+"`. Do not use the older `/changes`. REST gives no line counts per file: GraphQL `MergeRequest.diffStats` does (`<web>/api/graphql`, beside `/api/v4`).
- Bitbucket: follow `next`. [Limits](https://support.atlassian.com/bitbucket-cloud/docs/limits-for-viewing-content-and-diffs/): 2,000 lines or 100 KB per file, 8,000 lines and 200 files per diff. The diff is not paginated and [returns **555**](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-commits/#api-repositories-workspace-repo-slug-diff-spec-get) when too large and timed out.
- Bitbucket [names a pull request's commits by 12 characters](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-pullrequests/#api-repositories-workspace-repo-slug-pullrequests-pull-request-id-activity-get). The whole SHA is in [`GET B/commits`](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-pullrequests/#api-repositories-workspace-repo-slug-pullrequests-pull-request-id-commits-get) (a fork's head too) or `GET …/commit/{short}`. It gives no size: add up `diffstat`.

### Line comments

**GitHub**: [`POST R/comments`](https://docs.github.com/en/rest/pulls/comments#create-a-review-comment-for-a-pull-request) `{body, commit_id: head SHA, path, line, side}`. `side` is `RIGHT` (added or context, new-file number) or `LEFT` (deleted, old-file number). Multi-line adds `start_line`, `start_side`; `line` is the last line. `subject_type: "file"` comments on a file. Do not use `position` (closing down). Lines outside the diff hunks get 422 **[?]**: fall back to a file comment or the summary. On a rename, `path` is the new name (`previous_filename` holds the old).

**GitLab**: [`POST M/discussions`](https://docs.gitlab.com/api/discussions/#create-a-new-thread-in-the-merge-request-diff) with `position`:
- `position_type=text`; `base_sha`, `head_sha`, `start_sha` from the first (latest) entry of [`GET M/versions`](https://docs.gitlab.com/api/merge_requests/#retrieve-merge-request-diff-versions).
- Both `old_path` and `new_path`, always.
- Added line: `new_line` only. Deleted: `old_line` only. Unchanged: **both** (they can differ).
- Multi-line: `line_range.start|end` with `line_code` = `<SHA1 of file path>_<old>_<new>` and `type` `new`/`old` (omit if unchanged).

**Bitbucket**: [`POST B/comments`](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-pullrequests/#api-repositories-workspace-repo-slug-pullrequests-pull-request-id-comments-post) `{content:{raw}, inline:{path, to}}`. `to` = new-file line, `from` = old-file line; multi-line adds `start_to`/`start_from`. **No commit SHA**, so you cannot pin a comment to the diff you read: re-check the head commit before posting. An unchanged line takes either side, and reads back on the side it was sent (live, 15 Dec 2026); a renamed file takes its new path, with `from` for an old line. Read back, the head a comment stands on is in `links.code.href` (`…:<head>..<base>`): after a push Bitbucket moves it, and the line number, to the new head, unless the line is gone; then the old head stays. `inline.outdated` was never sent live; it is in [Bitbucket's own example](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-pullrequests/#api-repositories-workspace-repo-slug-pullrequests-pull-request-id-activity-get) but not in its schema. At most 200 comments per pull request (403 after that).

**A comment on the whole pull request** is posted with no head check, on every host: it is about no line and names no commit, so a push cannot put it in the wrong place, and no host takes a commit for it. A line comment and a verdict are refused once the head moved. (Tandem's AI summary is checked all the same, by the review run, before it is posted; it names its head.)

**A lost answer to Bitbucket's approve call** (the connection broke after the call went out) can leave an approval with no comment saying an agent gave it: Tandem cannot tell whether it went through.

The model therefore keeps: head, base and start SHA; old and new path; side; old and new line for both ends.

### Drafts, replies, resolve

| | Draft, then publish | Reply | Resolve |
|---|---|---|---|
| GitHub | [`POST R/reviews`](https://docs.github.com/en/rest/pulls/reviews#create-a-review-for-a-pull-request) without `event`, then [`/reviews/{id}/events`](https://docs.github.com/en/rest/pulls/reviews#submit-a-review-for-a-pull-request) | [`POST R/comments/{top_id}/replies`](https://docs.github.com/en/rest/pulls/comments#create-a-reply-for-a-review-comment) (top-level id only) | **GraphQL only**: [`resolveReviewThread`](https://docs.github.com/en/graphql/reference/pulls#mutation-resolvereviewthread), thread ids from `reviewThreads` |
| GitLab | [`POST M/draft_notes`](https://docs.gitlab.com/api/draft_notes/#create-a-draft-note), then [`/bulk_publish`](https://docs.gitlab.com/api/draft_notes/#publish-all-pending-draft-notes) | [`POST M/discussions/:d/notes`](https://docs.gitlab.com/api/discussions/#add-note-to-a-merge-request-thread) | [`PUT M/discussions/:d?resolved=true`](https://docs.gitlab.com/api/discussions/#resolve-a-merge-request-thread) |
| Bitbucket | `pending: true` on the comment; **[?]** how to publish by API | `parent: {id}` on POST comment | [`POST` / `DELETE B/comments/{c}/resolve`](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-pullrequests/#api-repositories-workspace-repo-slug-pullrequests-pull-request-id-comments-comment-id-resolve-post) |

GitHub and GitLab publish **all** of a user's drafts, including ones the person typed on the website. **[?]** GitHub allows one pending review per user per PR.

### Verdicts

| | Approve | Request changes | Withdraw |
|---|---|---|---|
| GitHub | review `event: APPROVE`, set `commit_id` | `event: REQUEST_CHANGES` (body required) | [dismiss](https://docs.github.com/en/rest/pulls/reviews#dismiss-a-review-for-a-pull-request) (`message` required; protected branches limit who may), or a newer review |
| GitLab | [`POST M/approve`](https://docs.gitlab.com/api/merge_request_approvals/#approve-merge-request) `sha=<head>` (409 if moved) | `bulk_publish` with `reviewer_state=requested_changes` (`note` is the text; `ids: []` publishes no draft, 19.7+). Without permission it silently records `reviewed`: read the state back | [`POST M/unapprove`](https://docs.gitlab.com/api/merge_request_approvals/#unapprove-a-merge-request). Clearing a change request: approve, or without approving `bulk_publish` with `ids: []`, `reviewer_state=reviewed` (GitLab's source; not used by Tandem) |
| Bitbucket | [`POST B/approve`](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-pullrequests/#api-repositories-workspace-repo-slug-pullrequests-pull-request-id-approve-post) (no SHA) | [`POST B/request-changes`](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-pullrequests/#api-repositories-workspace-repo-slug-pullrequests-pull-request-id-request-changes-post) | `DELETE` on the same paths |

### Merging (task 15; from the hosts' documentation and GitHub's published schema, read 15 Dec 2026. GitHub's calls were then made live with `gh` on a private test repository; GitLab's and Bitbucket's were made live through Tandem in task 16, as below)

Seen live on GitHub (15 Dec 2026): 200 `merged: true` for a squash, a merge commit and a rebase; 409 "Head branch was modified. Review and try the merge again." for an old `sha`, also when GitHub's own `GET …/pulls/<n>` still gave that old head just after the push; 405 "Pull Request is still a draft"; 405 "Pull Request has merge conflicts"; a `statusCheckRollup` of null on a commit with no checks.

Seen live on GitLab and Bitbucket (15 Dec 2026, task 16, through Tandem's own `merge.post`): **GitLab** merged a new merge request at the named head (`state: merged`) in 5 s; an old `sha` sent straight to the API got 409 "SHA does not match HEAD of source branch: <head>"; a draft got the bare refusal, and `detailed_merge_status` was `draft_status` (Tandem: "GitLab did not merge it. It is a draft."); before the merge it was `mergeable`, after it `not_open`. A merge request created by `glab` has `force_remove_source_branch: true`, so GitLab deleted its source branch on merge; Tandem sent nothing about it. **Bitbucket** merged pull request 3 with `merge_commit` in 9 s and answered 200 (no 202); the merged pull request named the source commit, which Tandem made whole (40 characters) and found equal to the head named. The API token's four scopes were enough. How long Bitbucket's read of a pull request's head lags behind a push was not measured.

| | Call | The head | The answer |
|---|---|---|---|
| GitHub | [`PUT /repos/{o}/{r}/pulls/{n}/merge`](https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request) with `sha` and `merge_method` (`merge`, `squash`, `rebase`). Fine-grained tokens: **Contents write** | `sha`: must be the head, else 409 | 200 `merged: true`. 405 with a message when it cannot be merged (a required review or check, a draft); 409 for a moved head; 403 for a token that may not; 422. GitHub says the call "does not support … merging with a merge queue" |
| GitLab | [`PUT /projects/:id/merge_requests/:iid/merge`](https://docs.gitlab.com/api/merge_requests/#merge-a-merge-request) with `sha` and nothing else | `sha`: must be the head, else 409 | 200 with `state: merged`. A bare 405 for a draft, a failed or running required pipeline, a missing approval or a needed rebase; 422 for conflicts; 401 when not allowed. The reason is in the merge request's `detailed_merge_status` |
| Bitbucket | [`POST …/pullrequests/{id}/merge`](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-pullrequests/#api-repositories-workspace-repo-slug-pullrequests-pull-request-id-merge-post) with `merge_strategy` | none: it takes no commit | 200 with the merged pull request (its source commit says what was merged, as its first 12 characters: compare it as a prefix of the 40-character head, or make it whole first). **202** when the merge is slow or the branch has a merge queue: only queued, the result is at the task-status address. 409 when a ref moved during the merge. 555 is a timeout, not a refusal. Whether a draft is refused: **[?]** |

**The ways a repository allows.**
- GitHub has no one way per repository. GraphQL `Repository`: `mergeCommitAllowed`, `squashMergeAllowed`, `rebaseMergeAllowed`, and `viewerDefaultMergeMethod` ("the last used merge method by the viewer or the default for the repository"). The target branch's rules: `GET /repos/{o}/{r}/rules/branches/{branch}` (`required_linear_history` rules out a merge commit; the `pull_request` rule's `allowed_merge_methods`). A classic branch protection cannot be read without admin rights; its refusal comes back from the merge call. On a private repository on GitHub Free the rules call answers 403 "Upgrade to GitHub Pro or make this repository public to enable this feature." (task 15, live): Tandem then reads no rules and leaves them to the merge call, as a classic protection.
- GitLab has one per project (`merge_method`: `merge`, `rebase_merge`, `ff`); squashing is the merge request's own setting within the project's `squash_option`, which can override it: `squash_on_merge` says what will really happen, `squash` only what the merge request asked for. With neither sent, a direct merge uses both.
- Bitbucket: the pull request's target branch lists `merge_strategies` and `default_merge_strategy` (`merge_commit`, `squash`, `fast_forward`, `squash_fast_forward`, `rebase_fast_forward`, `rebase_merge`). With none sent Bitbucket uses `merge_commit`, not the branch's default, so Tandem always sends one.

**Conflicts with the target branch** (documentation and schemas read 22 Dec 2026; GitHub seen live, GitLab and Bitbucket not run live). Each host's other reasons to refuse a merge are kept apart from these.

| Host | Read from | Conflict | None | Not worked out yet | Cannot tell |
|---|---|---|---|---|---|
| GitHub | GraphQL [`PullRequest.mergeable`](https://docs.github.com/en/graphql/reference/enums#mergeablestate), which is about conflicts alone | `CONFLICTING` | `MERGEABLE` | `UNKNOWN` ("still being calculated"): worked out when asked for | any other value |
| GitLab | [the merge request](https://docs.gitlab.com/api/merge_requests/#merge-status): `has_conflicts`, `merge_status`, `detailed_merge_status` | `has_conflicts: true`, or `conflict` | `can_be_merged` or `mergeable` | `unchecked`, `checking`, `cannot_be_merged_recheck`, `preparing` | `cannot_be_merged` with no conflict named, or no status |
| Bitbucket | [`GET B/mergeability/checks`](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-pullrequests/), the `git_mergeability_check` alone (scope `read:pullrequest:bitbucket`) | `reason: conflicts` | `reason: clean` | `status: PENDING` | `UNKNOWN` (its time ran out), `merge_impossible`, no such check, or a 500 when the workspace's custom merge checks cannot be read |

GitLab's `has_conflicts` "returns `false` unless `merge_status` is `cannot_be_merged`", so `false` alone never means "no conflict"; and `detailed_merge_status` names one reason only, so a draft can hide a conflict there.

**Can this person write to the repository** (read 22 Dec 2026; GitHub's "yes" seen live, the rest not run live). The host's own answer about the signed-in account; names are never compared.

| Host | Read from | Can write | Cannot | Cannot tell |
|---|---|---|---|---|
| GitHub | GraphQL [`Repository.viewerPermission`](https://docs.github.com/en/graphql/reference/enums#repositorypermission) | `ADMIN`, `MAINTAIN`, `WRITE` | `MODERATE`, `TRIAGE`, `READ` | `null` or any other |
| GitLab | GraphQL [`Project.userPermissions.pushCode`](https://docs.gitlab.com/api/graphql/reference/#projectpermissions). REST's `permissions` has only the project's and the group's access, so a role from a shared group can be missing there | `true` | `false` | no such project, or an error |
| Bitbucket | [`GET /user/workspaces/{workspace}/permissions/repositories`](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-repositories/) `?q=repository.full_name="…"` (scope `read:repository:bitbucket`) | `admin`, `write` | `read`, `none`, or not on the list ("does not return public repositories that the user was not granted any specific permission in") | 403 (not in the workspace, or a token with too few scopes: the two look alike) |

It is the account's right, not the token's: a token with fewer rights than its account can still be refused.

**Queues.** GitHub: `PullRequest.isMergeQueueEnabled`. GitLab: the project's `merge_trains_enabled` (a paid feature); a merge without `auto_merge` goes round the train and cancels the others' train pipelines, or is a 405 where the train is enforced. Bitbucket: not readable before the call; a queued merge answers 202. Tandem does not merge where it sees a queue.

**Checks for a head.** GitHub: the commit's `statusCheckRollup.contexts` with `checkRunCountsByState` and `statusContextCountsByState`. GitLab: the merge request's `head_pipeline.status`, one pipeline. Bitbucket: `GET …/pullrequests/{id}/statuses`. Counted as failed (failure, error, timed out, cancelled, stopped, action required, and GitHub's `STARTUP_FAILURE` and `STALE`), running (pending, queued, in progress, waiting, expected, created, manual) or passed (success, neutral, skipped). A state that is in none of the three lists (GitHub also has `COMPLETED`, which names no result) is counted as failed, never as passed: "all passed" is said only when every check is known to have passed. A host refuses a merge only for the checks a repository requires.

**GitLab's `detailed_merge_status`**, and what Tandem says after a refusal with no text: `draft_status` "It is a draft."; `ci_must_pass` "Its pipeline must pass first."; `ci_still_running` "Its pipeline is still running."; `not_approved` "It needs an approval first."; `requested_changes` "A reviewer asked for changes."; `discussions_not_resolved` "All threads must be resolved first."; `conflict` "It has conflicts with the target branch."; `need_rebase` "The branch must be rebased first."; `merge_request_blocked` "Another merge request blocks it."; `not_open` "It is not open."; `merge_time` "It may not be merged before a set time."; `commits_status` "Its source branch is missing or has no commits."; `checking`, `unchecked`, `preparing`, `approvals_syncing` "GitLab is still working out whether it can merge. Try again shortly."; `mergeable` "GitLab says it can be merged, but refused. Try again."; `jira_association_missing`, `security_policy_violations`, `locked_paths`, `locked_lfs_files`, `title_regex` and any other value: "GitLab will not merge it: <the value>." (the value is letters and underscores only). The list is from GitLab's documentation; task 15 checks it against the version it tests.

Tandem sends nothing about the branch on any host (no `delete_branch`, `should_remove_source_branch` or `close_source_branch`), never `auto_merge` or "merge when the pipeline succeeds", and asks for no administrator's override. GitHub may apply one by itself: [by default branch protection does not hold admins](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches) unless "Do not allow bypassing the above settings" is on; Bitbucket without Premium only warns about its merge checks. Merging your own pull request is allowed on all three unless the repository's rules need someone else's review first; then the host refuses, unless those rules do not hold for you (on GitHub, a repository admin under classic branch protection without "Do not allow bypassing the above settings").

**The oldest GitLab Tandem writes to is 19.3.** Every comment, edit, approval and change request is refused below it, or when `GET /version` cannot be read; reading still works. 19.3 is what `reviewer_state` needs. It may never go below 16.7: up to 16.6 GitLab found quick actions with one regex that knows no code fence longer than three backticks, so agent code that itself holds a fenced block could run `/approve` as the user (security review of task 11).

GitLab: a change request [blocks merge only on Premium/Ultimate](https://docs.gitlab.com/user/project/merge_requests/reviews/#prevent-merge-when-you-request-changes); `reviewer_state` is accepted from a version between 19.1 and 19.3 (GitLab's source: absent in 19.0, there in 19.3); Tandem writes to no GitLab older than 19.3 (above). Before 19.7 `ids` is ignored and every draft is published, so Tandem refuses there when the person has drafts. Asking for changes takes back the person's own approval. A project can require re-authentication to approve: the API then needs `approval_password`, the user's own GitLab password (and always fails under forced SAML). **Tandem must not collect that password**: send the user to the browser. The refusal is a bare 401, the same as for an author or a second approval; `GET M/approvals` tells them apart (`user_has_approved`, `user_can_approve`).

**Self-approval**: GitHub [authors cannot approve their own PR](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/reviewing-changes-in-pull-requests/approving-a-pull-request-with-required-reviews) (status 422, and the same for requesting changes, **[?]**); `COMMENT` works. GitLab [blocks the author by default](https://docs.gitlab.com/user/project/merge_requests/approvals/settings/) (configurable; a Premium/Ultimate page). On gitlab.com Free the author **may** approve their own (live, task 11, also by `/approve` in a comment), but cannot ask for changes: GitLab answers as if it worked and writes "requested changes" in the activity log, while no reviewer state is set and the merge request stays mergeable. **Bitbucket lets an author approve, and ask for changes on, their own pull request** (live, 15 Dec 2026). Agents often open PRs with the user's token, so this is Tandem's normal case: offer "comment", and show the host's refusal as it is.

### Summary comment (post once, then edit)

- GitHub: [`POST …/issues/{n}/comments`](https://docs.github.com/en/rest/issues/comments#create-an-issue-comment), [`PATCH …/issues/comments/{id}`](https://docs.github.com/en/rest/issues/comments#update-an-issue-comment).
- GitLab: [`POST` / `PUT M/notes[/:id]`](https://docs.gitlab.com/api/notes/#merge-requests).
- Bitbucket: `POST B/comments` without `inline`, then [`PUT B/comments/{id}`](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-pullrequests/#api-repositories-workspace-repo-slug-pullrequests-pull-request-id-comments-comment-id-put).

Who edited a comment: GitHub lists the editors. Bitbucket gives only `updated_on`, no editor, so it can show that a comment was **never** edited (`updated_on` within milliseconds of `created_on`; its own example has 16 ms) but not by whom one was. Live (15 Dec 2026): 3 to 17 ms on a new comment, and any edit moves it. A `PUT` on a deleted comment answers 404. A body of 100,000 characters is taken. **[?]** whether anyone but its author can edit a comment there (needs a second account).

Before posting, list **all pages** and look for the marker. Two teammates running Tandem will find each other's summary, and editing another person's comment may be refused (GitLab: [Maintainers and Owners can](https://docs.gitlab.com/user/discussions/#edit-a-comment), others cannot; GitHub and Bitbucket **[?]**): decide who owns it. **Who edited a comment**: GitLab's REST notes do not say; GraphQL `Note.lastEditedBy` (17.5+) names the last editor only; a comment nobody edited has `lastEditedBy` null and `lastEditedAt` equal to `createdAt` (live), until someone reacts to it with an emoji, which moves that time (GitLab's source) and makes the answer unknown. So "never edited" can be shown and "nobody but the author" cannot: a GitLab summary is taken over by another of the user's computers only if it was never edited.

## Auth

| | Token and minimum scope | When the CLI is signed in |
|---|---|---|
| GitHub | [Fine-grained](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens): Pull requests read/write, Contents read/write (write is for merging, from task 15; read was enough before), Issues read, Metadata read; reading a commit's checks: Commit statuses read (GitHub's list of permissions names it for a commit's statuses; check runs read through GraphQL with a fine-grained token **[?]**, not tried: task 15 had only `gh` signed in; without it the bar says the checks could not be read, and nothing else changes), as the README and the panel now say; an org may have to approve it. **[?]** resolving threads may also need Contents write. Classic: [`repo`](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps) (`public_repo` for public only) | [`gh auth login`](https://cli.github.com/manual/gh_auth_login) requires `repo`, `read:org`, `gist`: enough for everything. [`gh api`](https://cli.github.com/manual/gh_api) does REST and GraphQL with it |
| GitLab | [`api`](https://docs.gitlab.com/user/profile/personal_access_tokens/) (`read_api` cannot post). Personal, project or group token | [`glab`](https://docs.gitlab.com/cli/authentication/) asks for `api` + `write_repository` (PAT or OAuth), stored per host. [`glab api`](https://docs.gitlab.com/cli/api/) takes `--hostname`; an env token overrides the stored one |
| Bitbucket | [API token with scopes](https://support.atlassian.com/bitbucket-cloud/docs/api-token-permissions/): `read:` and `write:pullrequest:bitbucket`, `read:repository:bitbucket`, `read:user:bitbucket`; `read:workspace:bitbucket` to list workspaces. Write does not include read | no official CLI used: ask for a token |

Bitbucket [API tokens](https://support.atlassian.com/bitbucket-cloud/docs/using-api-tokens/): Basic auth with the **Atlassian account email** plus token, or Bearer. They [expire after 1 to 365 days](https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/) (default one year). App passwords: no new ones since 2025-09-09; [brownouts 9 June to 27 July 2026, removed 28 July 2026](https://community.atlassian.com/forums/Bitbucket-articles/Deprecation-notice-Bitbucket-Cloud-app-password-brownout/ba-p/3237429). Do not support them.

Cross-workspace Bitbucket APIs were [removed on 14 April 2026](https://community.atlassian.com/forums/Bitbucket-articles/Bitbucket-Cloud-Announcing-End-of-Life-for-Cross-Workspace-APIs/ba-p/3196105). Listing PRs "for me" means: [workspaces](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-workspaces/#api-user-workspaces-get) → [repositories](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-repositories/#api-repositories-workspace-get) → PRs, or only the repos open in Orca (recommended).

**GitLab without `glab`** (it may not be installed) is the same API over HTTPS with the token in `Authorization: Bearer` (never `PRIVATE-TOKEN`, which `fetch` forwards on a redirect): per host, ask for a token with scope `api` and check it with `GET /user`. Nothing above needs the CLI.

**Which host is a remote?** `github.com`, `gitlab.com` and `bitbucket.org` by name; otherwise only a host the user added in Tandem (a host `glab` knows is not found by itself): ask for its web URL (it may differ from the SSH host or carry a path), then confirm it by signing in, with a token checked by [`GET /user`](https://docs.gitlab.com/api/users/#retrieve-the-current-user) or with `glab` signed in to that host. ([`GET <url>/api/v4/version`](https://docs.gitlab.com/api/metadata/) would confirm it too, but needs a token.) Never send a token to a host the user has not confirmed for it.

## Rate limits

| Host | Limit | Client must |
|---|---|---|
| [GitHub](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api) | 5,000/h; [search 30/min](https://docs.github.com/en/rest/search/search#rate-limit); secondary: 100 concurrent, 900 points/min (a write = 5), 80 content posts/min, 500/h | On 403/429 honor `retry-after` or `x-ratelimit-reset`, else wait ≥ 60 s; [write serially, 1 s apart](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api); poll with `ETag` (304 is free) |
| [gitlab.com](https://docs.gitlab.com/user/gitlab_com/rate_limits/) | Free: **100/min, 5,000/h** per user; [note creation 60/min](https://docs.gitlab.com/user/gitlab_com/rate_limits/#current-rate-limits); paid tiers' new limits are planned for January 2027; a [flat 2,000/min API cap](https://docs.gitlab.com/user/gitlab_com/rate_limits/#current-rate-limits) also applies (lower one wins) | On 429 wait `Retry-After`; watch `RateLimit-Remaining` |
| GitLab self-managed | [set by the admin](https://docs.gitlab.com/rate_limits/) | same; assume nothing |
| [Bitbucket](https://support.atlassian.com/bitbucket-cloud/docs/api-request-limits/) | repository APIs **1,000/h**, rolling (more only for some paid access tokens) | count calls; back off on 429 (a burst of comments got one within the hourly limit, and reads worked again about a minute later; retry headers **[?]**); never scan every repo hourly |

## Who wrote it: person or agent

No host records this when an agent uses a person's token. A marker is a convention, not a standard and not proof: anyone can type or delete it.

- Put `[//]: # (tandem:v1 actor=agent name=codex)` on its own line after a blank line: a Markdown link definition, which renders as nothing. HTML comments also hide on GitHub and GitLab but [show as text on Bitbucket](https://github.com/The-PR-Agent/pr-agent/issues/3283) (third-party report **[?]**). The link definition shows nothing on Bitbucket (live, 15 Dec 2026).
- Bitbucket's renderer is not GFM: it does not know `\&`, `\<` and `\~` (the backslash shows), draws `:name:` as an emoji image from Atlassian, and links a commit SHA to the pull request's own repository. A ` ```suggestion ` block has an Apply button, which commits the text **as rendered**: tabs become spaces, blank lines at either end are lost, an empty one commits a blank line, control characters are lost (live, 15 Dec 2026).
- Add a visible line ("Left by codex via Tandem") for people reading on the host.
- No marker means "not known to be an agent", not "a person wrote it".
- GitLab and Bitbucket approvals carry no body. To record that an agent approved, post a companion comment naming the head SHA.
- Verify by reading the body back: [GitLab rewrites bodies](https://docs.gitlab.com/api/notes/#note-body-normalization).

## What the GitLab and Bitbucket adapters settled (tasks 11 and 12)

Most of it is in the sections above, marked "live" or "task 11". The rest:

- **GitLab, which version.** Tandem writes nothing to a GitLab below 19.3 or whose `/version` cannot be read, and a review run is refused there before an agent starts. Before 19.7 asking for changes is refused while the person has draft comments.
- **GitLab, what is kept out.** An internal note shows as "open it on GitLab", and confidential issues are left out of an agent's context: a review's comments can be read by more people.
- **GitLab, text the renderer reads twice.** GitLab looks for `[text](url)` again after the backslashes are gone, and reads front matter (`---`, `+++`, `;;;`), `>>>` quotes, `%`, `!12`, `GL-12`, `:name:`, `x1://` and `::include`. `gitlab.ts` breaks each in agent text and undoes it on reading back (316 bodies through GitLab's own `POST /markdown`, live).
- **GitLab, the waiting list.** A merge request stays in it after the person reviewed it, as on GitLab itself.
- **GitLab, calls.** Each file an agent reads costs three calls; gitlab.com Free allows 100 a minute, so an agent that reads about 30 files in a minute should expect a 429.
- **GitLab, not seen live:** a self-hosted GitLab, a real fork, a waiting list with something in it. A GitLab served under a path works for API calls, but its https remote is read with the path as part of the project.
- **Bitbucket, people.** Shown by `account_id`, the safe identity (nicknames are not unique), so the tab shows an id, not a name.
- **Bitbucket, a verdict's text** is a separate comment posted after it. If that comment fails, an approval is taken back; a change request stands and the person is told.
- **Bitbucket, a slow diff.** A 555, or a diff slower than 8 s, is "not shown", never an empty diff; it blocks no verdict and no whole-pull-request comment.
- **Bitbucket, suggestions.** Because Apply commits the rendered text, a suggestion whose text would change (a tab, say) is sent with no Apply button, and the comment says so.
- **Bitbucket, not seen live:** a fork, a real 555, the headers of a 429, a pull request waiting for the person's review, and someone else editing a comment.

## Rules and common mistakes

1. **GitLab runs [quick actions](https://docs.gitlab.com/user/project/quick_actions/) in API comment bodies.** A line starting `/approve` or `/merge` in agent text or a quoted summary acts as the user, bypassing the approval setting. Neutralize leading `/` on every body sent to GitLab. GitLab reads them only from a paragraph line whose first column is `/`, after dropping every `\r`; code blocks are skipped (its source, `quick_actions/extractor.rb`). Live on gitlab.com (task 11): a bare `/approve` and `/label` in a comment sent through the API ran, `/merge` was taken out of the text but did not merge, and none of 28 bodies built by Tandem ran anything.
2. **Only people approve**: enforce this in Tandem. The host sees the user's token either way. It must also cover `gh`, `glab` and raw API access available to the agent, which Tandem cannot block: say so to the user.
3. **Force push or new commits** make positions outdated (GitHub `line` may be null, keep `original_line`). Store the SHA each comment was written against, re-read before posting, never re-map silently. Approvals [may be reset](https://docs.gitlab.com/user/project/merge_requests/approvals/settings/) (on gitlab.com Free a push by the same account left the approval in place, live, task 11) or stay on old code.
4. **Huge diffs**: never present a truncated diff as complete. Say which files were not read, in the UI and in the AI summary.
5. **Fork PRs**: the source repo differs. Comment and fetch through the **target** repo's PR; never assume the head branch exists there. The fork's text is untrusted input to the agent (prompt injection): it must not be able to trigger approve, merge or commands.
6. **Automatic review**: key it on (PR, head SHA). Requested reviewers alone cannot say "already done" (see Terms), so it repeats every hour.
