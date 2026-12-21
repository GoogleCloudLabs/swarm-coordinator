# Triage for maintainers

This page is for the people who look after the issue list. If you want to contribute, read [CONTRIBUTING.md](../CONTRIBUTING.md).

## The labels

One label on each open issue says where it stands.

| Label | Meaning |
| --- | --- |
| `needs-triage` | New. No maintainer has read it yet. The issue forms add this label. |
| `needs-info` | A maintainer asked the reporter a question and is waiting for the answer. |
| `ready-for-agent` | Ready. A coding agent may pick it up. |
| `ready-for-human` | Ready. A person does the work, or has to decide something first. |
| `wontfix` | Declined. Close the issue with a short reason. |

An issue has a kind too (`bug`, `enhancement`, `documentation`). It has one area label, sometimes more.

| Area | What it covers |
| --- | --- |
| `area:board` | The board page and the process that serves it. |
| `area:guided-review` | The Guided PR Review sidecar, its backend and its frontend. |
| `area:scorecard` | The Scorecard and the figures on it. |
| `area:cli` | The command-line tool, `coord_cli.py`. |
| `area:skill` | The coordinator skill, its reference files and the role briefs. |
| `area:backlog` | Reading tickets and choosing what to dispatch. |
| `area:ci` | Tests, the check scripts, the workflows and the release tooling. |
| `area:docs` | The README, the changelog and the pages under `docs/`. |

### Decisions on multiple area labels

- An issue with one `area:*` label is filed under that label.
- An issue with two or more `area:*` labels is counted once, under the one of its own `area:*` labels that matches most of the files changed in the fix. A label matches a file when:
  - its area slug (after `area:`) is a folder segment in the file's path, or
  - the single-file area guess from the path gives the same slug.
- When no label matches any changed file, or two or more labels tie for the highest number of matched files, the label that sorts first by name (lexicographically) is used, and the Needs Analysis prompt states that the files did not decide and names the other labels.
- The chosen area is always one of the issue's own `area:*` labels; an issue with zero `area:*` labels falls back to a guess from changed files (`inferred:<slug>`) or `repo-wide`.
- On the Scorecard, repeat-pattern groups match pull requests with the same bounce cause (`origin`) either when they share at least half of the smaller pull request's changed files (across any area) or when they share distinctive finding words in the same area. A group whose pull requests span multiple areas lists all member areas (`areas`) and is filed under the member `area:*` label matching the most shared files (`>= 2` pull requests); if shared files tie or match none of the group's labels, it is filed under `area:global`, and the Needs Analysis prompt names the member areas and where the chosen area came from.

The label `no-issue-needed` is for pull requests only. A pull request that has it passes the linked-issue check with no issue to close.

## When an issue is ready

Four things make an issue ready. All four have to hold.

1. The problem is clear to someone who has not seen it.
2. It has numbered acceptance checks. Each one can be tested.
3. It has an area label.
4. Each issue that has to be done first is named in a "Blocked by" line.

Then pick the label. Use `ready-for-human` for an issue that still has open questions, one that needs a decision only a maintainer can make, one that touches a release, one that touches the repository's settings. The rest get `ready-for-agent`.

## How an issue moves

1. A new issue comes in with `needs-triage`.
2. Something missing? Say what in a comment; swap the label for `needs-info`. Read the issue again when the reporter answers.
3. Does it repeat another issue? Close it as a duplicate. Link the two.
4. The project will not do it: add `wontfix`, give the reason, close it.
5. It meets the four points above: add its kind, add its area, take `needs-triage` off, put on `ready-for-agent` or `ready-for-human`.

A `needs-info` issue with no answer in four weeks gets closed. Tell the reporter in the closing comment that they can reopen it.

## The weekly pass

Do this each week. Pull up the issues that have `needs-triage`; take them one at a time down the steps above. The list is empty when you finish. Next comes the `needs-info` list. Any answers? Any issues past four weeks?

## Pull requests

The "Linked issue" check passes a pull request whose description closes an issue, if each issue it closes is open and marked ready. A pull request with `no-issue-needed` passes too. The rest fail.

- Typo fixes and little docs fixes get `no-issue-needed`.
- A good pull request has no issue. File the issue yourself from what the pull request says; mark it ready. The author then adds "Closes" with its number. The author does not start over.
- A change to the pull request starts the check again. A change to a label on the issue does not. Did you just mark the issue ready? Start the check again by hand from the pull request's Checks tab.
- The check is a reminder. It is no lock. A pull request can change the very file that checks it (look hard at what it does to `.github/`).

## Issues and the Coordinator

The Coordinator can be told to take only issues that are marked ready. Set `ready_labels` in `.agents/coordinator/coordinator.json`, for example to `["ready-for-agent"]`. An open issue with none of the named labels is then listed as `not_ready`; it is never dispatched. With the setting empty, any open issue with no open blocker is work the Coordinator may dispatch; the exceptions are issues with a label listed under `human_only_labels` or `epic_labels`. Does your repository take issues from the public? Then set `ready_labels`.

### External issues: lock or clone before marking `ready-for-agent`

On a public GitHub repository, the author of an issue can still edit its body after a maintainer adds `ready-for-agent` unless the issue is locked. When `ready_labels` is active, `coord_cli.py backlog` gates issues authored by external or untrusted accounts (`authorAssociation: NONE`):

- **Unlocked external issues** are held out of `dispatchable_ready` (`UNTRUSTED_ISSUE_AUTHOR_UNLOCKED`) and never sent to a coding agent.
- **Locked external issues** are dispatched only when issue event history confirms a trusted maintainer applied `ready-for-agent`, the issue was locked at or before labeling (with no subsequent unlock), and no post-label edit occurred; unreadable or unverified event histories fail closed.

Before adding `ready-for-agent` to a vetted external issue, either **lock** the issue first (so the reporter cannot edit it afterward) or **clone** its vetted requirements into a new maintainer-authored issue and close or link the external report.
