# Changelog

Newest release first. This file starts at 0.5.5.

## Unreleased

### Changed

- `human_only_labels` and `epic_labels` now match label names regardless of letter case and ignore leading or trailing spaces, matching `ready_labels`. Issues keep their original label spelling in the output. If your project relied on letter case to tell two labels apart, rename one of those labels or remove it from `human_only_labels` or `epic_labels` in `coordinator.json`.

### Fixed

- The Ready check (`promote-ready`, `transition --event TAKEOVER`, and `board --post --event TAKEOVER`) no longer assumes `base_branch` when a pull request has no base branch on record. It reads the base branch from the code host first, and refuses with `BASE_BRANCH_UNKNOWN` when it still cannot be read.

## 0.5.5

Two changes. A project can take only the issues a maintainer has marked ready. The notices on the board are lighter. You can close them now.

### Added

- `ready_labels` is a new setting in `coordinator.json`. It names the labels that make a GitHub issue ready to be dispatched, for example `["ready-for-agent"]`. An open issue with none of them goes to a new group, `not_ready`. It is not dispatched. It is not bundled. It is not listed as blocked either. The label test comes after the epic, human-only, teammate and open pull request groups. Letter case does not matter in a label name. Local ticket files ignore the setting. The command source ignores it too.
- `backlog` lists `not_ready` issues in a group of their own. With it come the count plus one line that says which label makes an issue ready. The board shows that line in the Gate 0 strip (one place, no card for any of these issues). The skill tells the lead agent to skip them, to say how many there are, to never add the label itself.
- A warning for public repositories. Anyone can file an issue there. With `ready_labels` empty, any open issue can be given to an agent. `backlog` asks the code host, one time per run, if the repository is public. If it is, `backlog` prints a one-line warning. No answer in 10 seconds counts as public.
- A close control on each board notice. A closed notice stays closed until the board restarts. Nothing is written to disk for it.

### Changed

- `init` writes `"ready_labels": ["ready-for-agent"]` for a new project. There is one exception. If the code host says the repository is private, the setting stays empty. A project that has its config file is never changed (`--force` rewrites the rest of the file but leaves this setting). Is its setting empty on a public repository? `init` prints the warning, with the line to add.
- With `ready_labels` empty, `backlog` sorts issues as it did before. Its output is the same too, apart from the warning.
- A notice is one short line in a neutral box. Counts are behind a toggle you open. File paths are there too. Notices do not go away after ten minutes any more. Data problems are as they were: red, with no close control, dropped after ten minutes if they are not raised again.
- The plain-text Scorecard on the command line prints a notice with its details on the next line.
- The one-time notice about dismissed banners and Scorecard marks left out of older saved state is shown in two cases only. A banner was carried over to the project. Or the project had swarm records from before the old file was last written. A brand-new project does not get it. Paused tickets that were left out are still reported, with their numbers.

### Upgrade notes

- Is your repository public? Add `"ready_labels": ["ready-for-agent"]` to `coordinator.json`. Then put the label on the issues you want worked on. An issue shows as `not_ready` until it has the label.
- While `ready_labels` is empty, each `backlog` run makes one more call to the code host.

### Tests

- Python suite: 636 tests. Node suite: 390 tests in each of three time zones.
