# Changelog

Newest release first. This file starts at 0.5.5.

## 0.5.6

Modularized the board and CLI under 2,500 lines, added Scorecard token and gate-order metrics, added board project-data cleanup and guarded stuck waits.

### Added

- Token use on the Scorecard (#18): reads worker logs incrementally from the last saved byte offset, showing median and p90 uncached tokens plus cached reads per merged ticket (bundles are not double-counted). Role totals have their own rows, Coordinator and pull-request-manager totals stay separate and Median Tokens sits beside Human Escape.
- Gate-order checks (#19): `coord_cli.py transition` saves skipped or out-of-order events while printing warnings to stderr and JSON (`order_warnings`). The Scorecard Gate Order panel lists missing or misordered events per merged unit.
- Project-data audit and board cleanup (#8, #9, #41): `coord_cli.py audit-project-data` reports stray history rows, dismissed banners and Scorecard marks with a SHA-256 report hash. For projects with stray entries, the board shows a closable notice with a `"Review & clean up…"` button that writes hash-checked `.bak` copies beside changed files and reloads in-memory caches.
- Forced Ready checks (#4): pull requests moved to Ready with `--force` are tracked separately from normal checks on the Scorecard.
- Cross-area bounce grouping (#40): repeat bounces on the same files group even from different areas. If those files bounce again, the brief asks for a script check first.
- Stuck `swarm_wait` guard and recovery (#70): worker role files and `SKILL.md` tell workers not to call `swarm_wait` while a background command is active. Coordinator docs explain how a monitor or timer wakes a stuck worker. The board reads `transcript.jsonl`, flags workers parked in `swarm_wait` after a live background command and adds a one-click nudge button on the card.
- Contributor code map (#17): `docs/code-map.md` maps where each area lives in `coord_cli.py`, `coord_lib/` and `sidecars/board/`, checked by `tests/python/test_code_map.py`.
- Pre-push hook and pull-request issue check (#20): `.githooks/pre-push` calls `scripts/oss_hygiene.py` ahead of a push. `scripts/pr_issue_check.py` checks that pull requests link an open ready issue (or have the `no-issue-needed` label).
- Demo board GIF in `README.md` (#14), with GIF size and format checks in `scripts/oss_hygiene.py`.

### Changed

- Split `sidecars/board/main.mjs`, `sidecars/board/app.js` and `skills/coordinator/scripts/coord_cli.py` into modules under `sidecars/board/lib/`, `sidecars/board/ui/` and `skills/coordinator/scripts/coord_lib/` (#16, #50 to #58). Zero behavior changes, no added packages and no build step. All `.py` files under `skills/coordinator/scripts/` and all `.mjs` or `.js` files under `sidecars/board/` sit at or under 2,500 lines, enforced by unit tests. `main.mjs` and `coord_cli.py` re-export moved symbols for compatibility.
- `human_only_labels` and `epic_labels` now ignore letter case plus leading or trailing spaces, matching `ready_labels` (#12). Output preserves the original label spelling.
- Multi-area label selection picks the ticket area from changed files and falls back to alphabetical order if files do not narrow it down. Needs Analysis prompts include area provenance for bounce candidates (#39, #42).
- Unreviewed pull requests (such as hand-written changes with no Gate 4 check) are left out of the Cross-Family Pairing Matrix on the Scorecard (#61).
- Folders with no `.agents/coordinator/` directory show a closable info notice and not a red data-problem box, with stricter per-project path checks (#38).
- GitHub Actions workflows pin actions by commit SHA, run on `ubuntu-latest` only and leave checkout credentials unpersisted (#22).
- Plain-language rewrites of `docs/PRD.md`, `docs/TDD.md`, `README.md` and `sidecars/board/sidecar.json` (#13, #15, #29, #32, #34).

### Fixed

- Check-run deduplication (#45). `prs`, `promote-ready`, `watch`, `assess-bot-pr` and CI failure recording now judge only the newest check per suite and job name and ignore older cancelled attempts.
- The Ready check (`promote-ready`, `transition --event TAKEOVER` and `board --post --event TAKEOVER`) no longer assumes `base_branch` on a pull request with no recorded base branch (#3). It asks the code host first and refuses with `BASE_BRANCH_UNKNOWN` if none comes back.
- `scripts/oss_hygiene.py` reads tracked paths with `git ls-files -z`, marks unreadable or missing tracked files and refuses broken, external or non-regular symlinks (#44).
- Board project resolution stays in memory, leaves disk state untouched and guards no-swarm actions (#5, #6).
- Dropped stored idle hand-off time from ticket card splits and the inspector drawer (#7).

### Upgrade notes

- If your project relied on letter case to tell two labels apart in `human_only_labels` or `epic_labels`, rename one label or adjust `coordinator.json`.
- Project-data removal now happens in the board's `"Review & clean up…"` modal. `coord_cli.py audit-project-data --remove` refuses while a board process is up and points to that modal.
- Pull with `git pull --ff-only` in your plugin folder (or unpack the 0.5.6 tarball) and restart the host to load the new board and CLI modules.

### Tests

- Python suite: 778 tests. Node suite: 545 tests in each of three time zones (`UTC`, `America/Los_Angeles`, `Asia/Tokyo`).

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
