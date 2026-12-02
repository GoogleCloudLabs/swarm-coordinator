# Security Policy

To report a security issue, please use https://g.co/vulnz.

We use https://g.co/vulnz for our intake and triage. For valid issues we will do coordination and disclosure here on
GitHub (including using a GitHub Security Advisory when necessary).

The Google Security Team will process your report within a day, and respond within a week (although it will depend on the severity of your report).

## Reviewer Trust Model

Swarm Coordinator uses GitHub repository associations and explicit configuration to decide whose pull request reviews, verdict comments, and inline review threads are trusted when advancing or gating pull requests.

### Who Counts as a Trusted Reviewer

An author is treated as trusted (`is_trusted_author`) when any of the following hold:

- Their GitHub `authorAssociation` is in `TRUSTED_AUTHOR_ASSOCIATIONS`: `OWNER`, `MEMBER`, or `COLLABORATOR`.
- Their GitHub login matches a login configured in `.agents/coordinator/coordinator.json` (or `coordinator.local.json`) under `owner_login`, `teammate_logins`, or `default_reviewers`.
- Their GitHub login matches the authenticated viewer login (resolved from the GitHub API `user` endpoint).

### Organization Scope and Large-Organization Guidance

- **`MEMBER`** applies to any member of the owning GitHub organization, not only members with write access to a specific repository.
- **`COLLABORATOR`** applies to invited repository collaborators.
- Teams operating in large GitHub organizations should pair Swarm Coordinator with GitHub branch protection rules that require explicit `CODEOWNERS` reviews or approvals from users with write access before merge.

### Handling of Untrusted Reviews and Inline Threads

- **Pull request reviews and comments:** Reviews and review-verdict comments from untrusted authors (for example, `NONE`, `FIRST_TIME_CONTRIBUTOR`, `CONTRIBUTOR` outside `MEMBER`/`COLLABORATOR`, or unconfigured logins) are ignored for pull request approvals, `ADV_REVIEW_CLEAN` checks, and automated agent bounces.
- **Inline review threads:** Unresolved inline review threads started by untrusted authors still block merge so potential findings are not silently dropped, and their comment text is never forwarded to worker agents. Instead, the pull request routes to `UNRESOLVED_UNTRUSTED_THREADS_NEEDS_OPERATOR` for human operator triage.
- **GitHub issue comments:** `coord_cli.py ticket <N> --json` filters GitHub issue comments through `is_trusted_author`, returns only trusted comments, omits untrusted comment bodies completely, and reports `untrusted_comments_hidden`. Worker agents must read issue discussion through `coord_cli.py ticket <N> --json` rather than fetching raw unfiltered comments.
- **External issues marked `ready-for-agent`:** When `ready_labels` is active, `coord_cli.py backlog` checks issue authors with `is_trusted_author`. Issues from untrusted external authors (`authorAssociation: NONE`) are excluded from dispatch if unlocked (`UNTRUSTED_ISSUE_AUTHOR_UNLOCKED`). Locked external issues dispatch only when issue event verification confirms a trusted actor applied the ready label, the issue was locked at or before labeling with no subsequent unlock, and no post-label edit occurred (`updatedAt` and event history); otherwise they fail closed into `untrusted_author`. Maintainers should lock vetted external issues before adding `ready-for-agent` or clone them into a maintainer-authored issue.
