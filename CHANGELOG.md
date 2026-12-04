# Changelog

Newest release first. This file starts at 0.5.5.

## 0.6.2

Board Settings panel, rich escalations with in-panel follow-up, collapsible pull request details, streaming `board.jsonl` support past 8 MiB, and untrusted-issue gating.

### Added

- Board **Settings** panel (`#155`): view and edit `coordinator.json` (project) and `coordinator.local.json` (machine-local) settings directly in the board via `GET`/`POST /api/settings`, with field validation, dirty-draft and focus preservation across live poll refreshes, shared runtime locking, and Demo Mode isolation (`sidecars/board/lib/settings.mjs`, `sidecars/board/ui/settings.js`).
- Rich board escalations (`#154`): structured `[NEEDS_DECISION]` panels show full escalation context, option trade-offs, recommendations, one-click option buttons, and an in-panel follow-up reply box.
- Live repository view on the board when no active swarm is running (`#144`), plus dismissible project-data audit notices and safe local-only cleanup while live swarms are active (`#143`, `#147`).
- Technical report under `docs/technical-report/` (`#148`).

### Changed

- Collapsible `<details>` sections for pull request descriptions, adversarial review comments, and reviewer reading guides to keep top-level summaries scannable (`#153`), with anchored `<summary>` and backticked code-span handling in `coord_lib/verdicts.py` and `coord_lib/reading_guide.py`.
- `scripts/oss_hygiene.py` now allows released public model names (`#148`).

### Fixed

- Stream and incrementally read `board.jsonl` past 8 MiB (`#158`): `parseBoardJsonlFile` in `sidecars/board/lib/discovery.mjs` now reads incrementally from a single open file descriptor bounded by `fstat` size, caches parsed messages by file metadata without holding raw multi-megabyte strings in memory, resets cleanly on truncation or rotation, and avoids `too_large` warnings while keeping `readCached`'s 8 MiB cap intact for other files.
- Untrusted GitHub issue and comment filtering (`#140`, `#141`): `coord_cli.py backlog` and `ticket` filter untrusted issue comments and gate untrusted `ready-for-agent` issues before dispatch.
- Board brief parsing (`#149`, `#151`): non-issue bullet numbers no longer create phantom ticket cards, and brief `Closes #N` clauses are scoped to headers.

### Upgrade notes

- Pull with `git pull --ff-only` in your plugin folder (or unpack the 0.6.2 tarball) and restart the host to load the new Settings panel, rich escalations, and `board.jsonl` streaming reader.
- No changes to `coordinator.json` are required.

### Tests

- Python suite: 970 tests. Node suite: 638 tests in each of three time zones (`UTC`, `America/Los_Angeles`, `Asia/Tokyo`).

## 0.6.1

Hardened default merge safety, reviewer trust checks, local check gates, crash recovery, Git worktree setup and macOS support.

### Added

- Per-ticket token counts in the board detail drawer (`#84`).
- Offline multi-ticket interrupted-wave recovery test suite (`#83`).
- macOS board process working-directory resolution via `lsof` + `safeRealpath`, plus a `verify-macos` job on `macos-latest` in GitHub Actions (`#124`).
- `Reviewer Trust Model` section in `SECURITY.md` documenting trusted author associations, `MEMBER` org scope, branch-protection guidance and untrusted inline review handling (`#136`).

### Changed

- `auto_merge` now defaults to `false` in starter configs, `coord_cli.py init` (including `--force`) and the board sidecar (`#92`).
- Reviewer Reading Guide formatting tightened for human scanning, keeping focus on what to review (`#78`).
- Coordinator docs updated to delegate worktree branch and hook setup to `coord_cli.py` (`#118`), align Gate 2 round limits and worktree cleanup docs across `README.md`, `docs/PRD.md`, `docs/TDD.md` and Gate 6 references (`#107`, `#108`, `#125`), and link `SECURITY.md` from `docs/TDD.md` (`#136`).

### Fixed

- PR author trust, verified bot identity, safe bot gate runs and untrusted inline review thread quarantine under `UNRESOLVED_UNTRUSTED_THREADS_NEEDS_OPERATOR` (`#97`, `#98`, `#99`, `#121`).
- Board Bot PR actions now honor `auto_merge` and `dry_run`, require 40-character hexadecimal SHAs in `resolveBotPrHeadOid` and pin merges with `--match-head-commit` (`#120`, `#136`).
- `coord_cli.py verify-gate` pins diffs and checks to the starting `HEAD`, exits non-zero with `passed: false`, `head_moved: true` and `retry_required: true` (writing no push receipt) if `HEAD` moves while queued or mid-run (`#119`, `#135`), and recomputes automatic pytest workers on nested gate runs (`#89`).
- Fast-track, sensitive-path and rename/copy path policy hardening via `coord_lib/path_policy.py`: fast-track skipping never matches `sensitive_paths`, Git hooks or `.agents/coordinator/**`; leading dots on repo paths are preserved across backlog, risk band and Scorecard (`#117`); renamed and copied files pass both source and destination paths to fast-track, lock, drift, scoped-gate and path-gate checks (`#102`, `#103`, `#122`, `#133`); non-Python leading-indentation edits stay in core review (`#123`).
- Crash-safe state updates across Python and Node: shared `runtime.lock`, atomic file rewrites with parent-directory `fsync`, compaction journals and monotonic event sequence numbers persisted across archival (`#80`, `#90`, `#101`, `#104`).
- Worktree lifecycle safety: `coord_cli.py worktrees --create` preserves existing local branches, resumes remote `origin/<branch>` on clean clones (with `--reset` to start fresh from base), forwards all executable repository Git hooks into managed worktrees and leaves `worktrees` listing read-only; `--prune-merged` uses `git worktree remove` and fails closed on `git status` errors (`#79`, `#81`, `#100`, `#105`, `#134`).
- Board UI and workflow hygiene: archived open Ready pull requests stay visible and stub telemetry is suppressed (`#93`); Loop Circuit Breaker banner, Gate 2 round cap and escalation brief fixed (`#107`, `#108`); `winner_number` bounds validation added in `best_of_plan_workflow.py` (`#113`); unused `require_trusted` argument removed from `summarize_adversarial_reviews` in `verdicts.py` (`#125`).

### Upgrade notes

- Pull with `git pull --ff-only` in your plugin folder (or unpack the 0.6.1 tarball) and restart the host.
- Because `auto_merge` now defaults to `false`, add `"auto_merge": true` to `coordinator.json` (project) or `coordinator.local.json` (machine) if you still want green pull requests to merge automatically. Large GitHub organizations should review `Reviewer Trust Model` in `SECURITY.md` before enabling `auto_merge`.

### Tests

- Python suite: 953 tests. Node suite: 597 tests in each of three time zones (`UTC`, `America/Los_Angeles`, `Asia/Tokyo`).

## 0.6.0

Reading guides, risk bands with Scorecard calibration and scoped board indexing.

### Added

- Reviewer reading guide (#1): `coord_cli.py reading-guide --pr <PR> [--post] [--json]` builds a deterministic guide from recorded facts and updates one comment in place using `<!-- swarm-coordinator:reading-guide -->` (anchored to comments authored by the current login). `promote-ready` runs it on Ready promotion (skipping GitHub writes under `dry_run`), and `role-pr-manager.md` documents refreshing it when `head_oid` changes. The guide lists a four-bucket size breakdown (source, tests, lockfiles and generated files), a reading order putting sensitive paths first and lockfiles or generated files last as safe to skip, changes since the last adversarial approval, a filename-based hint for source files with no matching test change, mapped acceptance checks (falling back to the linked ticket's numbered checks plus changed test files), prior blocking adversarial findings and matching past escapes from `human_escapes.jsonl`. It closes with a non-binding note asking for inline comments where possible.
- `sensitive_paths` and `generated_file_globs` settings in `coordinator.json` (#1): `sensitive_paths` defaults to six categories (sign-in and permissions, secrets and credentials, database schema and migrations, CI workflows, dependency lockfiles and infrastructure config), overrides the default when set to a non-empty list and turns off the sensitive-path group when set to `[]`.
- Risk band with plain-English reasons (#2): `coord_lib/risk_band.py` evaluates each Ready pull request as `Low`, `Medium`, `High` or `Unknown` using fixed thresholds (never configurable in `coordinator.json`) and renders the band and reasons at the top of the reading guide comment. Ready-time evaluations are stored in `.agents/coordinator/runtime/risk_bands.jsonl` across both normal `promote-ready` and forced `TAKEOVER` paths. The first Ready record keeps `is_initial_ready: true` while later updates on new commits append `is_initial_ready: false`.
- Board card pills and Scorecard risk-band calibration (#2): `sidecars/board/lib/risk_band.mjs` attaches each ticket's latest risk band to the board card (compact pill, hover tooltip and full reasons in the detail drawer, plus Demo Mode fixtures). The Scorecard and `coord_cli.py scorecard` report escape rates per band (`Low`, `Medium`, `High`, `Unknown` and `"no record"`) based on each pull request's initial Ready-time band, flagging when `High` pull requests do not escape more often than `Low` pull requests.

### Changed

- `coord_cli.py` now has 31 subcommands (`reading-guide` added). `role-developer.md`, `role-pr-manager.md`, `docs/PRD.md`, `docs/TDD.md` and `docs/code-map.md` document the reading guide, risk-band rules and `risk_bands.jsonl`.
- `AGENT_COMMENT_MARKER_RE` in `coord_lib/escapes.py` recognizes `<!-- swarm-coordinator:reading-guide -->` so reading-guide comments are never counted as human review feedback.

### Fixed

- Ticket-scoped board indexing (#73): `indexTicketBoardMessages` in `sidecars/board/lib/workstreams.mjs` and the standalone guard in `sidecars/board/lib/gates.mjs` now scope worker posts (`dev-<N>`, `test-rev-<N>`, `adv-rev-<N>`, compound bundles and copy-numbered handles) and explicitly tagged posts (`msg.issue` or message-start `[#N]` tags) to their owned ticket numbers. Body text mentioning another ticket (such as `"Issue #1"` or `"Blocked by Issue #1"`) no longer moves that ticket's gate, stage clock, `subPhaseMs` or review round count, while explicit `Closes #N` clauses and untagged announcements keep working.

### Upgrade notes

- Pull with `git pull --ff-only` in your plugin folder (or unpack the 0.6.0 tarball) and restart the host to load the new reading-guide, risk-band and board modules.
- No changes to `coordinator.json` are required. Optional `sensitive_paths` and `generated_file_globs` overrides use built-in defaults when omitted.

### Tests

- Python suite: 805 tests. Node suite: 556 tests in each of three time zones (`UTC`, `America/Los_Angeles`, `Asia/Tokyo`).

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
