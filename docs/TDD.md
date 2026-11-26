# Technical Design Document: Swarm Coordinator

## 1. System Context and Design Principles

Swarm Coordinator (v0.5.5) is an experimental, self-contained Antigravity plugin (`plugin.json`, `skills/coordinator/` and `sidecars/board/`). This is not an officially supported Google product. Multi-agent waves spin up separate workers per ticket and spend a lot more tokens and model quota than one chat thread to turn a ticket backlog into GitHub pull requests (`github_pr`) or Git branches (`local_branch`) with a web control plane in Antigravity.

There are 4 design principles that guide the implementation (see below).

### Python and Node Built-Ins Only

All the 29 CLI subcommands use Python 3.10+ stdlib modules.

The sidecar backend and frontend UI execute on Node.js 20+ ESM modules bundled with Antigravity (`sidecar_sdk`), needing no `pip install` or `npm install` commands.

### Dual-Mode Runtime and Reviewer Portability

On hosts with native `swarm`, workers collaborate on swarm boards with pinned model IDs. On hosts where `invoke_subagent` exposes capability tiers (`inherit`, `pro`, `flash`, `flash_lite`), the Coordinator uses file-locked JSONL files and launches cross-vendor graders via `coord_cli.py spawn-reviewer` (`agentapi` + Language Server model discovery).

### Ground-Truth Precedence

After a pull request has been created on GitHub, pull request metadata outranks stale chat prose. Pre-PR gate stages, depth-1 `LOCAL_PRE_PR_READY` staging, round counters as well as circuit breakers come from validated per-ticket JSONL entries (`transitions.jsonl` and compacted `archive.jsonl`) so that status messages from one ticket don't affect another.

### Token-Free UI Telemetry

The sidecar assembles state from inlined assets, bounded JSONL tails, cached CLI polls as well as the board history file.

Rapid 1 to 2.5 second UI refreshes don't spend any model tokens.

## 2. High-Level Architecture

```
+---------------------------------------------------------------------------------------+
|                              Antigravity Host Environment                             |
|                                                                                       |
|  +---------------------------------------+   +-------------------------------------+  |
|  |   Sidecar UI (sidecars/board/)        |   |   Coordinator & Role Agents         |  |
|  |  - AuxPane (/) & Sidebar (/dashboard) |   |  - coordinator (SKILL.md)           |  |
|  |  - Inlined CSS/JS + X-Sidecar-Token   |   |  - dev-<N> (isolated git worktree)  |  |
|  |  - Compact Quota Bar & Cross-Model UI |   |  - test-rev-<N> (cross-family, RO)  |  |
|  |  - Gate 0, 6-Gate Kanban, Scorecard   |   |  - adv-rev-<N> (cross-family, RO)   |  |
|  |  - Demo Fixtures (?demo=1 when empty) |   |  - pr-mgr (settle, holds & drain)   |  |
|  +-------------------+-------------------+   +------------------+------------------+  |
|                      |                                          |                     |
|       SidecarApp.sendMessage /                                  | invokes             |
|       board.jsonl + coordinator.local.json                      |                     |
|                      v                                          v                     |
|  +---------------------------------------------------------------------------------+  |
|  |               Portable CLI & Workflows (skills/coordinator/scripts/)            |  |
|  |  - coord_cli.py (29 subcommands: init, info, backlog, ticket, prs, verify-gate, |  |
|  |    worktrees, check-push-receipt, audit-ci-parity, transition, board, models,   |  |
|  |    register-worker, spawn-reviewer, record-ci-failure, ci-failures, ...)        |  |
|  |  - best_of_plan_workflow.py (Gate 1 read-only 3-lens competition + blind judge) |  |
|  |  - ui_variants_workflow.py (3 layout specs + prototype/<N>-variants branch)     |  |
|  +-------------------+------------------------------------------+------------------+  |
+----------------------|------------------------------------------|---------------------+
                       |                                          |
                       v                                          v
+---------------------------------------------+   +-------------------------------------+
| Target Git Repo (.agents/coordinator/)      |   | External Git, Tracker & Host APIs   |
| - coordinator.json (committed config)       |   | - Isolated git worktrees & branches |
| - coordinator.local.json (gitignored local) |   | - GitHub REST/GraphQL via gh_cli    |
| - tickets/*.md & review-pitfalls.md         |   | - External backlog_command CLIs     |
| - nit-backlog.md (gitignored local nits)    |   | - Language Server model/quota RPCs  |
| - runtime/{transitions,board,archive}.jsonl |   |   & agentapi reviewer sessions      |
| - runtime/{gate_queue.json,gate_receipts,   |   +-------------------------------------+
|   ci_failures,human_escapes}.jsonl          |
+---------------------------------------------+
```

## 3. Repository Layout, Data Schemas, and Configuration Reference

### 3.1 Plugin Source Layout

| Path | Responsibility |
| :--- | :--- |
| `plugin.json` | Antigravity plugin manifest (`version: "0.5.5"`, Apache-2.0 metadata, logo, and suggested prompts). |
| `skills/coordinator/SKILL.md` | Coordinator playbook: setup, the escalation contract, a short form of triage and model routing, all six gates with their entry and exit conditions, and the loop limits. Its body stays under 24,000 bytes, the most some hosts load; `oss_hygiene.py` fails the check when a skill or reference file is over. |
| `skills/coordinator/references/*.md` (not `role-*`) | The long detail for one topic each: setup and backends, backlog and file locks, model routing, Gates 1 to 4, Gate 5, Gate 6, bot pull requests, and review loops. Each is linked from the place in `SKILL.md` where it is needed, with a line saying when to read it. |
| `skills/coordinator/references/role-*.md` | Scoped role playbooks for `dev-<N>`, `test-rev-<N>`, `adv-rev-<N>`, and `pr-mgr`. |
| `skills/coordinator/scripts/coord_cli.py` | Zero-dependency Python 3.10+ CLI implementing 29 repository, backlog, ticket, PR, FIFO gate-queue, model-routing, worktree, and state subcommands. |
| `skills/coordinator/scripts/*_workflow.py` | Optional `run_workflow` scripts for Gate 1 Plan-of-3 and UI Prototype-of-3 exploration. |
| `skills/coordinator/templates/` | Starter `coordinator.example.json` and `review-pitfalls.starter.md` used by `coord_cli.py init`. |
| `sidecars/board/sidecar.json` | Sidecar manifest (`v0.5.5`) registering AuxPane (`/`) and Sidebar (`/dashboard`) views with `restart_policy: "always"`. |
| `sidecars/board/main.mjs` | Node.js ESM backend handling HTML asset inlining, swarm/local-board discovery, CLI polling, 3-layer gate inference, 5-bucket latency attribution, `archive.jsonl` ingestion, `LedgerStore`, and operator actions. |
| `sidecars/board/{index.html,styles.css,app.js}` | Dependency-free frontend rendering the compact quota bar, Gate 0 strip, Kanban columns with live 1s clocks, Peek Drawer waterfall, Review Queue, and Scorecard. |
| `sidecars/board/demo_fixtures.mjs` | Deterministic sample pipeline, ledger, and escape fixtures for `?demo=1` Showcase Mode. |
| `docs/architecture.html` | Self-contained offline SVG architecture diagram with inline CSS and interactive filter lenses. |
| `scripts/oss_hygiene.py` | License header, required disclaimer, binary-artifact, and leak verification gate. |
| `scripts/build_tarball.py` | Builds `dist/swarm-coordinator-v<version>-<commit>.tar.gz` from one commit and stamps the short commit id into it as `BUILD_COMMIT`, which the version line falls back to outside a git checkout. |

### 3.2 Target Repository and Sidecar State Files

Calling `coord_cli.py init` creates `.agents/coordinator/` and writes self-healing `.gitignore` entries (`coordinator.local.json`, `runtime/` and `nit-backlog.md`). Commands such as `append-nits` and `set_cross_family` also repair `.gitignore` if needed so per-machine overrides and logs stay out of git status:

| File Path | Format and Concurrency | Purpose |
| :--- | :--- | :--- |
| `<repo>/.agents/coordinator/coordinator.json` | Committed JSON | Shared repository defaults (`backlog_source`, `delivery_mode`, `base_branch`, `gate_command`, `scoped_gates`, `path_gates`, `max_parallel_gates`, `max_wave_lanes`, `gate_timeout_seconds`, `settle_seconds`, globs, reviewers, bot logins). Loaded from the main checkout (`settings_files`), whereas `gate_command` executes inside the worktree. |
| `<repo>/.agents/coordinator/coordinator.local.json` | Gitignored JSON | Machine-local overrides (`gh_cli`, `max_parallel_gates`, `settle_seconds: 0`, `dry_run`, `auto_merge`, `cross_family_review`, `default_reviewers`). |
| `<repo>/.agents/coordinator/tickets/*.md` | Committed Markdown | Optional local ticket specs (`# NN: Title`, `**Status:**` or YAML frontmatter `status:`, `**Blocked by:**`, `**Labels:**`). |
| `<repo>/.agents/coordinator/review-pitfalls.md` | Committed Markdown | Global and `[area:<slug>]` review lessons loaded prior to coding and auditing. |
| `<repo>/.agents/coordinator/nit-backlog.md` | Gitignored Markdown | Local sink for `coord_cli.py append-nits` when no GitHub nit-collector issue is configured. |
| `<repo>/.agents/coordinator/runtime/transitions.jsonl` | `fcntl.flock` JSONL | Active monotonic `seq` log of 21 schema-validated single-ticket gate transition types. |
| `<repo>/.agents/coordinator/runtime/board.jsonl` | `fcntl.flock` JSONL | Active local fallback message board when native `swarm` is not used. |
| `<repo>/.agents/coordinator/runtime/gate_queue.json` | `fcntl.flock` JSON | Crash-safe FIFO slot queue (`queued` / `running`) bounding concurrent `verify-gate` runs with dead-PID pruning. |
| `<repo>/.agents/coordinator/runtime/gate_receipts.jsonl` | `fcntl.flock` JSONL | SHA-pinned `verify-gate` timing and pass/fail receipts checked by worktree `.installed_v2` `pre-push` hooks. |
| `<repo>/.agents/coordinator/runtime/ci_failures.jsonl` | `fcntl.flock` JSONL | Auto-ingested Draft and Ready CI check failures classified by root-cause kind and repeat count. |
| `<repo>/.agents/coordinator/runtime/archive.jsonl` | `fcntl.flock` JSONL | Compacted `MERGED` transition and board records aged past `merged_retention_hours`, read by the sidecar for `expiredMergedCount`, Gate 0 suppression, and `LedgerStore` backfill. |
| `<repo>/.agents/coordinator/runtime/members.json` | JSON roster | Local worker roster populated by `register-worker` and `spawn-reviewer` so local boards track worker models and conversation IDs. |
| `<repo>/.agents/coordinator/runtime/human_escapes.jsonl` | `fcntl.flock` JSONL | Deduplicated `(repo_slug, pr)` records of post-Gate-4 human review change requests. An escape or follow-up record names the commit that decided it (`fix_commit`, `fix_commit_at`, `fix_commit_checked`) and the adversarial approval on record before the review (`agent_approval`), so it can be checked without the code host. |
| `<repo>/.agents/coordinator/runtime/escape_sweep.json` | Atomic JSON | Written by a finished `escapes --reclassify --all-merged`, also when it adds nothing, and by `init` for a project with no merged pull requests on record. The file from `init` counts only while no merge on record is older than it. Until it exists, or a record that the 0.5.0 sweep added does, the Scorecard shows no escape rate for a project with merged pull requests. |
| `<repo>/.agents/coordinator/runtime/watch_state.json` | Atomic JSON | Per-PR REST fingerprints persisted across `coord_cli.py watch` restarts so offline changes are reported. |
| `<repo>/.agents/coordinator/runtime/board_ledger.jsonl` | Atomic JSONL, one row per ticket | Board history: the ticket outcome rows behind the Scorecard, with monotonic high-water marks and active vs human-wait durations. A first line names the format. Every save writes a temporary file and renames it. Read by the board and by `coord_cli.py scorecard`. |
| `<repo>/.agents/coordinator/runtime/operator_state.json` | Atomic JSON | Persisted UI state (paused tickets, dismissed escalations, and `scorecardActions` records with their state and baseline measure), per project. Read by the board and by `coord_cli.py scorecard`. `coord_cli.py operator-action` updates action records under a lock file; the board reads the file again before each save and keeps the newer record of each action. |

### 3.3 Runtime Data Schemas

All the runtime files under `.agents/coordinator/runtime/` use newline-delimited JSONL rows or atomic JSON objects. Versions before 0.5.0 kept the board history and the operator state in the host data folder (`<sidecar_data>/ledger.jsonl`, `<sidecar_data>/operator_state.json`) and added a history line for every change. The first time 0.5.0 opens a project it reads that project's rows from the old files line by line, keeps the newest row per ticket and saves them in the project; the old files are left as they are and are not read again. Old operator state was one file for every project, so only what can be tied to a project is carried over into it: a dismissed banner whose key names a swarm of that project or its own local board. Paused tickets, which the old file names by number alone, and Scorecard marks, whose keys name no project, are left out. An info note lists the paused tickets by number. A second note, about banners and marks, is given only where a banner was carried over or the project had swarm records from before the old file was last written. A note is one short line, with its counts and the old file's path under a details toggle; it stays until it is closed on the board or the board restarts, and a close is kept in memory only. The carry-over is done once for each project and recorded in `operator_state_carried_over.json` beside the old file; a project that already has a state file is recorded as done and left as it is. It waits while a live swarm named in the old file has no known project, and the command-line Scorecard leaves it to the board. A read never creates `operator_state.json`; it is written when the project has something of its own to save. Both files are written only in a set-up project, a folder with `.agents/coordinator`; anywhere else they stay in memory and a warning says so. A history file in the old shape at the new path is converted the same way and the old file is kept beside it as `<name>.old-shape.bak`.

The following snippet shows the format of all the files:

```json
// transitions.jsonl
{"seq": 12, "ts": "2026-11-09T05:00:00Z", "issue": 28, "pr": 32, "event": "ADV_CHANGES_NEEDED", "head_oid": "a1b2c3d", "agent": "adv-rev-28", "origin": "WEAK_TESTS", "round": 1, "reason": "No test covers the request timeout in fetch_orders."}

// board.jsonl
{"seq": 7, "time": "2026-11-09 05:01:00 UTC", "agent": "pr-mgr", "kind": "post", "channel": "main", "issue": 28, "event": "MERGED", "mentions": ["coordinator"], "text": "[#28] @coordinator MERGED PR #32"}

// gate_queue.json
{"next_seq": 4, "entries": [{"seq": 3, "issue": 28, "pid": 48210, "worktree": "/path/wt", "state": "running", "slot": 0, "max_parallel_gates": 4, "active_running_gates": 1, "workers_allocated": 28, "enqueued_at": "...", "started_at": "..."}]}

// gate_receipts.jsonl
{"ts": "2026-11-09T04:58:00Z", "issue": 28, "head_oid": "a1b2c3d...", "passed": true, "duration_seconds": 18.4, "gate_cmd_seconds": 18.4, "path_gates_seconds": 0.0, "scoped_gate_pattern": "docs/**", "changed_files": ["docs/TDD.md"]}

// archive.jsonl (written by _compact_expired_runtime_records from transitions.jsonl or board.jsonl past merged_retention_hours)
{"archive_kind": "transition", "archived_at": "2026-11-09T06:00:00Z", "seq": 12, "issue": 28, "event": "MERGED"}

// members.json
{"title": "Local Board · owner/repo", "updated_at": "2026-11-09T05:00:00Z", "members": {"adv-rev-28": {"conversation_id": "<uuid>", "role": "adv-rev", "model": "<catalog_id>", "desired_model": "<catalog_id>", "applied_model": "<catalog_id>", "wake_mode": "working", "killed": false}}}

// human_escapes.jsonl
{"repo_slug": "owner/repo", "pr": 32, "issue": 28, "head_oid": "a1b2c3d...", "captured_at": "2026-11-09T05:10:00Z", "reviewers": ["alice"], "area": "area:api", "distilled": false, "findings": [{"author": "alice", "source": "review", "path": "src/api.py", "summary": "..."}]}

// board_ledger.jsonl (first line {"ledgerFormat": 2, ...}; then one row per ticket, keyed <repoSlug>#<issue>)
{"key": "owner/repo#28", "repoSlug": "owner/repo", "issue": 28, "gate": 6, "merged": true, "devFamily": "Gemini", "advFamily": "Claude", "steps": 38, "quota429Count": 0, "workerMaxSteps": {"dev-28": 29, "adv-rev-28": 9}, "workerQuota429": {}, "testRounds": 0, "advRounds": 1, "bounceCycles": 0, "bounceOrigins": [], "humanEscape": false, "humanWait": false, "batonBucket": "merged", "gateEnteredAtMs": 1762664400000, "gateDurationsMs": {"1": 120000, "3": 240000}, "activeGateDurationsMs": {"1": 120000, "3": 240000}, "humanWaitMs": 600000, "subPhaseMs": {"devMs": 180000, "verifyGateMs": 60000, "reviewerMs": 90000, "ciSettleMs": 30000, "idleHandoffMs": 10000}, "updatedAtMs": 1762665000000}
```

### 3.4 Configuration Reference (`coordinator.json` & `coordinator.local.json`)

`coord_cli.py` and `sidecars/board/main.mjs` load defaults, merge `coordinator.json` on top and then apply gitignored `coordinator.local.json` (`bot_logins` union-merges over all layers so per-machine config is able to add custom bot logins cleanly):

| Key | Default | Description |
| :--- | :--- | :--- |
| `gh_cli` | `"gh"` | GitHub CLI binary name or path (also overridable via `COORDINATOR_GH_CLI`). |
| `backlog_source` | `"auto"` | `"github"`, `"local"`, `"command"`, or `"auto"` (`auto` checks `backlog_command` -> `"command"` first, then non-empty `tickets_dir` -> `"local"`, else `"github"`). |
| `tickets_dir` | `".agents/coordinator/tickets"` | Directory of local Markdown tickets (`~` expanded and resolved against repo root; relative and absolute paths supported). |
| `backlog_command` | `null` | Shell/CLI command emitting external tracker tickets as JSON (`[{"number", "title", "state", "url", "labels", "blocked_by"}]`). |
| `delivery_mode` | `"github_pr"` | `"github_pr"` (Draft PR -> Ready PR -> squash-merge) or `"local_branch"` (offline verified `feat/<N>-<slug>` branch merge or hold). |
| `base_branch` | `"main"` | Target integration branch detected during `init`. |
| `gate_command` | auto-detected | Verification command executed by `coord_cli.py verify-gate` inside worktrees. |
| `gate_timeout_seconds` | `900` | Seconds one gate command may run. At the limit `verify-gate` stops the command and every process it started, fails, and writes a failed receipt marked `timed_out`. `--timeout-seconds` overrides it. |
| `scoped_gates` | `{}` | Optional `{"<comma-globs>": "<fast-cmd>"}` map run in place of `gate_command` when all changed files match one rule. |
| `path_gates` | `{}` | Optional `{"<comma-globs>": "<extra-cmd>"}` checks appended when any changed file matches. |
| `max_parallel_gates` | `"auto"` (`1..8`, CPU + RAM bounded) | Maximum concurrent `verify-gate` slots across worktrees (`null`, `""`, or `"auto"` sizes from host CPUs and RAM; explicit positive integers override via config, `--max-parallel-gates`, or `COORD_MAX_PARALLEL_GATES`). |
| `max_wave_lanes` | `"auto"` (`2..12`, RAM bounded) | Concurrent worker lanes per wave, reported as `host_capacity.recommended_wave_lanes`. Sized separately from gate slots because workers mostly wait on remote model calls and CI. Override with an integer here or with `COORD_MAX_WAVE_LANES`. |
| `enforce_push_receipts` | `true` | Blocks `git push` from linked worker worktrees when `HEAD` lacks a `gate_receipts.jsonl` pass entry. |
| `project_id` | `null` | Optional GitHub Projects V2 node ID (`PVT_...`) for status column sync. |
| `owner_login` | `null` | Maintainer login assigned on Ready PRs; issues assigned elsewhere route to `teammate_lane`. |
| `default_reviewers` | `[]` | Human logins requested at Gate 5. When `[]` and GitHub requires no review approval (`reviewDecision == ""`), settled Gate-4-clean PRs transition straight to `READY_TO_MERGE` (or `READY_FOR_MANUAL_MERGE` when `auto_merge: false`). |
| `teammate_logins` | `[]` | Teammate logins whose assigned issues and PRs are left untouched. |
| `tracker_issue_numbers` | `[]` | Standing epic/meta issue numbers excluded from Kanban ticket inference. |
| `settle_seconds` | `300` | Mandatory post-CI quiet window in seconds prior to resolving bot threads or merging (`0` disables waiting on repos lacking async bots). |
| `dry_run` | `false` | Holds PRs prior to reviewer pings (`DRY_RUN_NO_REVIEWER_PING`) and merges (`DRY_RUN_HOLD`), or holds `local_branch` merges. |
| `auto_merge` | `true` | When `false`, verified settled PRs pause at `READY_FOR_MANUAL_MERGE` instead of running `gh pr merge`. |
| `cross_family_review` | `true` | Enforces opposite-vendor Gate 2 and Gate 4 reviewers when quota >= `min_cross_family_quota_pct`; toggled live via toolbar `Cross-Model: ON / OFF`. |
| `min_cross_family_quota_pct` | `15` | Minimum remaining pool percentage (`0`–`100`) needed to dispatch developers onto a vendor pool or enforce cross-family review without fallback. |
| `merged_retention_hours` | `24` | Hours a completed Gate 6 card stays on the active Kanban board prior to aging off and compacting into `runtime/archive.jsonl` (`<= 0` disables aging). |
| `worktree_root` | `null` | Custom parent directory for created git worktrees (defaults to `<repo>/.coord-worktrees`). |
| `worktree_prune_min_age_minutes` | `30` | `worktrees --prune-merged` never removes a worktree younger than this. `--min-age-minutes` overrides it. |
| `shared_contract_patterns` | lockfiles/schemas | Globs ordered behind leaf PRs during Gate 5 batch drains. |
| `test_file_globs` | `tests/**`, etc. | Globs recognized as test files during `verify-gate` test-deletion checks. |
| `fast_track_globs` | `**/*.md`, `docs/**`, etc. | Documentation/metadata globs eligible for `FAST_TRACK_APPROVED` (skips Gate 2 only). |
| `nit_collector_issues` | `{"default": null}` | Optional area-keyed GitHub issue numbers receiving `append-nits` items. |
| `ready_labels` | `[]` | Labels an issue from the code host must carry to be dispatched, matched in any letter case. An open issue with none of them goes to `not_ready`; the test runs after the epic, human-only, teammate and open pull request tests and ahead of `blocked`. Empty turns the test off, and local and command backlogs ignore it. `init` writes `["ready-for-agent"]` for a new project unless the code host reports the repository as private, and never changes a project that already has its config file. With the setting empty on a repository that is public, or whose code host gives no answer within 10 seconds, `backlog` and `init` print a warning. |
| `human_only_labels` / `epic_labels` | `["ready-for-human", ...]` | Labels routing issues out of autonomous dispatch into `human_only` or `epics_and_trackers`. |
| `bot_logins` | `["dependabot[bot]", ...]` | Automated bot accounts union-merged across config layers for bot thread and dependency PR handling. |
| `ignored_check_names` | `[]` | Non-blocking CI status contexts excluded from `prs` check rollups. |
| `ci` | `"auto"` | Set to `"none"` (or `ci_required: false`) for a repo with no status checks. PRs with no checks then skip `WAITING_CI` and the settle window, `promote-ready` relies on the `verify-gate` receipt for the head commit, and a Ready head with no receipt shows `WAITING_LOCAL_GATE`. |
| `protected_resources_note` | `"Never mutate production..."` | Guardrail reminder injected into worker briefs forbidding production database, cloud state, or release-tag mutations without explicit operator approval in chat. |

## 4. State Machine, Safety Holds, and Gate Precedence

### 4.1 Ticket Lifecycle Across Gates 0 Through 6

* Gate 0 (Up Next Queue) classifies tickets via `coord_cli.py backlog` into `dispatchable_ready`, `soft_ready` as well as `bundle_candidates`, holds issues with no `ready_labels` label in `not_ready` and splits PR file locks into `active_edit_files` vs `settled_review_files`. Created from the pre-retention ticket set (including `archive.jsonl`) so that aged merged tickets don't show up again in Gate 0.
* Gate 1 (Scope) operates in an isolated `dev-<N>` worktree to list `AC1..ACk` and `ASSIGNED_FILES` prior to `PLAN_APPROVED` or `FAST_TRACK_APPROVED`.
* Gate 2 (Red Tests and Blind Audit) writes red behavioral assertions (`RED_TESTS_READY`) audited 1-for-1 by `test-rev-<N>` up to `TESTS_APPROVED` (skipped only under `FAST_TRACK_APPROVED`).
* Gate 3 (Implementation and FIFO Gate Queue) calls `coord_cli.py verify-gate` in a budgeted FIFO slot (`gate_queue.json`) and writes a SHA-pinned receipt (`gate_receipts.jsonl`), followed by `DRAFT_PR_OPEN` (`github_pr` or `local_branch`) or Gate 4 pre-staging on `origin/feat/<parent>`.
* Gate 4 (Adversarial Audit, Depth-1 Pre-Staging and Bounce Loop) dispatches `adv-rev-<N>` audits (`ADV_CHANGES_NEEDED` with 5-bucket `ORIGIN:` tags vs `ADV_REVIEW_CLEAN`). Depth-1 pre-staged branches park in Gate 4 under `LOCAL_PRE_PR_READY` (`batonBucket: "human_wait"`) until their parent Gate 5 PR merges. Ready PRs bounce back to Gate 4 if CI is red, merge conflicts arise, threads are unresolved or any post-Ready patch lacks an Adversarial LGTM on `head_oid`.
* Gate 5 (Settle, Safety Pauses, Solo Merge and Fast Drain) waits out `ci_settled_5m` (`settle_seconds_remaining == 0`), honors `dry_run` as well as `auto_merge: false` flags, advances solo repos (`default_reviewers: []` with no GitHub approval setting) to `READY_TO_MERGE` after CI settles and drains approved PRs.
* Gate 6 (Merged, 24h Retention and Archive) prunes merged worktrees and stale branches, sets Markdown tickets to `done`, writes outcomes to `LedgerStore` and compacts expired rows into `archive.jsonl`.

### 4.2 Schema-Validated Transition Events

`coord_cli.py transition` validates `--event` against 21 constants with an exclusive `fcntl.flock` on `transitions.jsonl`:

| Lifecycle Phase | Allowed `TRANSITION_EVENTS` | Key Payload Fields |
| :--- | :--- | :--- |
| Gate 1 -> Gate 2/3 | `PLAN_APPROVED`, `FAST_TRACK_APPROVED` | `seq`, `ts`, `issue`, `agent` |
| Gate 2 Test Audit | `RED_TESTS_READY`, `TESTS_CHANGES_NEEDED`, `TESTS_APPROVED` | `issue`, `agent`, `reason`; on `TESTS_CHANGES_NEEDED` also `round`, `origin` and the optional `test_category` (`MOCK_DRIFT` \| `MISSING_AC` \| `WEAK_ASSERTION` \| `ASYMMETRY` \| `RACE_CLOCK`) |
| Gate 3 -> Gate 4 | `DRAFT_PR_OPEN`, `LOCAL_PRE_PR_READY`, `ADV_CHANGES_NEEDED`, `ADV_REVIEW_CLEAN` | `issue`, `pr` (parent PR for `LOCAL_PRE_PR_READY`), `head_oid`, `round`, `origin` (`SPEC` \| `PLAN` \| `WEAK_TESTS` \| `INFRA` \| `CODE_BUG`, the first that explains the finding), `reason` |
| Bot PR Assessment | `BOT_PR_ASSESSING`, `BOT_PR_APPROVED`, `BOT_PR_CONCERNS` | `issue`, `pr`, `head_oid`, `agent`, `reason` |
| Gate 4 <-> Gate 5 | `TAKEOVER`, `BOUNCE`, `REREVIEW_NEEDED`, `BOUNCE_FIXED` | `issue`, `pr`, `head_oid`, `agent`, `reason`; on `BOUNCE` also `origin` and the optional `trigger` |
| Circuit Breakers & Exit | `LOOP_CAP_REACHED`, `REVIEW_CONFLICT`, `LOOP_RESOLVED`, `MERGED`, `REOPENED` | `issue`, `pr`, `head_oid`, `agent`, `reason` |

### 4.3 Three-Layer Gate Resolution Precedence

There are 3 ordered layers in `sidecars/board/main.mjs` that compute ticket state so multi-PR status posts don't corrupt sibling tickets:

* Layer 1 (GitHub Pull Request Ground Truth) uses polled `coord_cli.py prs --json` data to drive PRs in Gates 4 to 6 (`is_draft`, `review_decision`, unresolved threads, CI rollup, `needs_adv_rereview`, `settle_seconds_remaining` and `next_action`).
* Layer 2 (Typed Transitions in `transitions.jsonl` + `archive.jsonl`) drives Gates 1 to 3, `LOCAL_PRE_PR_READY` Gate 4 parking (separating `preStageParentPr` from child `linkedPrNum`), round and bounce counters, circuit-breaker banners (`LOOP_CAP_REACHED` and `REVIEW_CONFLICT`) and `MERGED` events.
* Layer 3 (Clause-Scoped Board Text Fallback) evaluates legacy prose tokens (`DRAFT_PR_OPEN`, `TAKEOVER PR`, `BOUNCE PR`, `MERGED PR`) only in clauses tagged `[#<issue>]` or naming that ticket's linked PR.

## 5. Portable Coordinator CLI Design

`skills/coordinator/scripts/coord_cli.py` exposes 28 subcommands with `--json` output and path flags (`--repo`, `--repo-dir`, `--config-file`, `COORDINATOR_CONFIG_PATH`, `COORDINATOR_LOCAL_CONFIG_PATH`, `COORDINATOR_PITFALLS_PATH`). `--version` prints the plugin version line shown in the board footer:

| Subcommand | Core Behavior and Output Contract |
| :--- | :--- |
| `init` / `info` | `init` sets up the folder named by `--repo` or `--repo-dir` (the current folder with neither, and it refuses when the two differ). Scaffolds `coordinator.json`, `review-pitfalls.md`, optional `tickets/`, and self-healing `.gitignore` rules; reports merged config, resolved `backlog_source`, `delivery_mode`, safety flags, and remote URLs. |
| `backlog` / `ticket` | Classifies tickets across `github`, `local` Markdown files, or `command` JSON CLIs; splits file locks into `active_edit_files` vs `settled_review_files` and emits `bundle_candidates`; `ticket <N> [--set-state open\|in-progress\|done]` reads tickets and updates Markdown or GitHub state. |
| `prs` | Enriches open PRs with CI status, `head_gate_receipt`, configurable `settle_seconds` countdowns, `dry_run` / `auto_merge` holds, solo-repo `READY_TO_MERGE`, 5-bucket `ORIGIN:` tags, `human_escape` detection, and overlap metadata; auto-ingests failing CI checks. |
| `assess-bot-pr` | Inspects automated bot or dependency pull requests in a detached worktree and records `BOT_PR_ASSESSING`, `BOT_PR_APPROVED`, or `BOT_PR_CONCERNS`; exits `3` (`ASSESS_AGAIN_LATER`) without recording or posting when `data_gaps` shows incomplete PR data. |
| `models` / `register-worker` / `spawn-reviewer` | Joins Language Server `GetAvailableModels` catalog IDs with `GetCascadeModelConfigData` live quota pools, selects cross-family reviewers, records local workers in `runtime/members.json`, and launches isolated reviewer sessions via `agentapi`. |
| `verify-gate` / `check-push-receipt` / `audit-ci-parity` | Serializes gate runs via FIFO `gate_queue.json` with CPU worker caps (`PYTEST_XDIST_AUTO_NUM_WORKERS`, `VITEST_MAX_THREADS`), evaluates `scoped_gates` and `path_gates`, scans for test secrets and workflow hazards, writes SHA-pinned `gate_receipts.jsonl`, stops a gate and its child processes at `gate_timeout_seconds`, reports the settings files it used (`settings_files`), and audits `.github/workflows/*.yml` parity. |
| `worktrees` | Creates worktrees (`--create <N> <slug>` with `zdiff3`, `rerere`, and `.installed_v2` `pre-push` receipt hooks skipping redundant `.githooks/pre-push` re-runs), classifies `SAFE_TO_REMOVE` / `HOLD_DIRTY` / `HOLD_UNMERGED` / `KEEP_NO_COMMITS` / `KEEP_TOO_NEW` / `HOLD_PR_LIST_UNKNOWN`, and prunes merged checkouts and safe local branches. A worktree with no commits past its base, with uncommitted files, or younger than `worktree_prune_min_age_minutes` is never removed, and nothing is removed when open pull requests cannot be listed. |
| `transition` / `board` | Appends `fcntl.flock`-locked entries to `transitions.jsonl` and `board.jsonl` (atomic dual-write via `transition --post` or `board --event`), compacts expired `MERGED` tickets into `archive.jsonl`, and supports incremental `--since` / `--mentions` reads. The three events that send work back (`TESTS_CHANGES_NEEDED`, `ADV_CHANGES_NEEDED`, `BOUNCE`) are refused without `--origin` and a `--reason` that names the finding; the two review events also need `--round`. The reason check looks at the shape of the text: at least four different words, or three when one names a file, a number or an identifier; the tool's own labels and a leading round label do not count. Records written before 0.5.0 load and count as they are. |
| `promote-ready` | Flips a Draft PR to Ready and records `TAKEOVER` only when the head commit has a passing gate receipt, an adversarial LGTM with no re-review pending, fully green CI, and no unresolved review threads. It also refuses on bot findings left in a review summary, a merge conflict, a human change request with no later commit or reply, a base branch other than `base_branch`, the fix-round limit, mergeability the code host has not worked out yet, and pull request data that could not be read in full. Otherwise exits non-zero with a list of named `blockers` and changes nothing. `transition --event TAKEOVER` and `board --post --event TAKEOVER` run the same live check, whether or not the PR was in an earlier snapshot. `--force` skips it, needs `--reason`, and marks the record `"forced": true`. When mergeability is not known yet, these commands read the PR again for about 10 seconds; `prs` never waits. |
| `watch` | Waits for GitHub changes over REST with conditional requests (no GraphQL while idle). Exits with `{reason, changes, actionable_prs, prs}` when an open PR changes or a settle window ends, with `no_open_prs`, or with `timeout` after `--max-wait`. Keeps per-PR fingerprints in `runtime/watch_state.json` so a restart reports anything it missed. |
| `record-escape` / `escapes` / `record-ci-failure` / `ci-failures` | `escapes --reclassify [--dry-run] [--offline] [--all-merged [--leave-unhandled]]` re-checks every stored escape record, and with `--all-merged` adds records for merged pull requests that have none. On a project where workers post under the owner's login (automatic when the pull request was opened under it; `workers_post_as_owner` overrides), the owner's feedback counts only as a review with text or an inline thread opener. The command re-checks every stored escape record (a review that asks for changes, or feedback followed by a new commit, is an escape; an approval is not; a commit after an approval is a follow-up) and prints the rate with its sample. Logs deduplicated post-Gate-4 human review escapes (`human_escapes.jsonl`) and classified CI failures (`ci_failures.jsonl`) with resolution tracking (`gate_check`, `pitfall`, `issue`). `escapes --mark-distilled <PR> --cause code\|process` and `escapes --set-cause <PR> --cause ...` store an optional `cause` on the record. The sweep tries a failed read three times. It tells a pull request that no longer exists (`missing_prs`) from one that could not be read (`unreadable_prs`), stops asking after three unread pull requests in a row (`gave_up`), and a real run that leaves any unread saves the rest and exits with code 3 so that a second run finishes the job. A sweep that read every merged pull request writes `escape_sweep.json`; a dry run says what would be added and saves nothing. A following commit is a commit on the pull request's own first-parent line that is not a merge: commits a merge brought in are left out when the answer holds the parent ids, and count as before when it does not. A review by the pull request's own author, who is the project owner, whose first line says "ready to merge" and that asks for no work is an approval. |
| `scorecard` / `label-areas` | `scorecard [--window all\|last20] [--json] [--full]` prints the board Scorecard (run through the sidecar's own code, so it needs `node` and the full plugin checkout; it reads the same `board_ledger.jsonl` and `operator_state.json` as the board). The default answer cuts the long lists down and keeps every item that asks for action; `--full` gives every item; `dataWarnings` names runtime files that could not be read, were over their read limit or could not be saved. The answer is led by `operatorBrief`: up to 5 ranked cards with evidence, action, impact, and why not the alternative. Each listed item also has a `rec` (`verdict`, `why`, `actionKey`), and `recommendationSummary` counts verdicts per panel. `label-areas [--apply] [--json]` proposes `area:*` labels for unlabeled tickets from their file paths and titles. |
| `pitfalls` / `append-nits` | Filters `review-pitfalls.md` by global rules and `[area:<slug>]` tags, reports its size budget with `--audit` (35 bullets, 12 KiB, untagged bullets), and appends deferred nits to GitHub collector issues or gitignored `nit-backlog.md`. |
| `sync-board` / `set-status` / `resolve-thread` | Syncs optional GitHub Projects V2 status fields and resolves verified automated bot review threads via GraphQL. |

### 5.1 Conflict Prevention and Leaf-First Fast-Drain Merge Logic

On Gate 5 drains, `coord_cli.py prs` computes 4 merge-safety fields per PR:

* `ci_settled_5m` is true after all the non-ignored CI contexts pass and `settle_seconds` (default 300, `0` if turned off) have elapsed since the last CI check completed.
* `pure_main_merge_since_adv_lgtm` compares git trees between the last Adversarial LGTM commit and `head_oid` after merging `origin/<base_branch>` (`git merge-tree --write-tree` on `git 2.38+`, whereas older Git prints a warning and needs a delta re-review). An automatic merge with no conflict and no manual edits sets `needs_adv_rereview: false` so it avoids triggering another LLM audit round. Merge commits with manual conflict edits or hand edits still need a delta re-audit.
* `needs_trial_merge_gate` is false if the PR head contains `origin/<base_branch>` or edits files disjoint from commits landed since divergence, skipping scratch trial merges.
* Leaf-first drain order merges `READY_TO_MERGE` PRs in one sweep: disjoint leaf PRs go 1st, `touches_shared_contract` PRs go 2nd and `overlapping_open_prs` go last, pinned via `--match-head-commit <head_oid>`.

### 5.2 Backlog Adapter and Git Hosting Matrix (Capabilities and Limits)

Swarm Coordinator decouples ticket ingestion (`backlog_source`) from branch delivery (`delivery_mode`) and uses Git worktrees and commit graphs on disk.

The following matrix shows what is supported in each pairing as well as the caveats:

| Dimension | `github` + `github_pr` | `local` Markdown + `local_branch` (or `github_pr`) | `command` (Jira / Linear / GitLab CLI) + `github_pr` or `local_branch` |
| :--- | :--- | :--- | :--- |
| Ticket Ingestion | GraphQL Issues + optional Projects V2 (`board_warning` fallback if `read:project` missing). | Offline `.agents/coordinator/tickets/*.md` (`# NN: Title`, YAML or `**Status:**`). | Runs `backlog_command` (30s timeout) expecting JSON list or `{"tickets": [...]}`. |
| Ticket ID Contract | Native GitHub Issue integer `#<N>`. | Integer prefix in `# NN:` heading, `id:` frontmatter, or `NN-slug.md` filename. | `_coerce_ticket_int` extracts trailing digits (`PROJ-142` -> `142`, saving `external_id: "PROJ-142"`). UUID-only trackers must emit an integer `number` field; multi-project setups must avoid colliding numeric suffixes. |
| Status Write-Back | Full (`gh issue close/reopen` + Projects V2 `cmd_set_status`). | Full atomic file update (`set_local_ticket_state` rewrites `**Status:**` or frontmatter `status:`). | **Read-only.** `ticket --set-state` exits non-zero; external ticket closure requires webhooks or external CLI hooks. |
| File-Lock Source | Open GitHub PR diffs split into `active_edit_files` vs `settled_review_files`. | Active local `git worktree` diffs (`collect_local_worktree_locks`) in `local_branch` mode, or open GitHub PRs in `github_pr` mode. | Open GitHub PRs in `github_pr` mode (branches/PRs must include `#<N>`), or local `git worktree` diffs in `local_branch` mode. |
| Remote PR & CI Polling | Full (`coord_cli.py prs`, `ci_failures.jsonl`, bot settle, `human_escapes.jsonl`, `gh pr merge`). | Local-only in `local_branch` mode (no remote CI/MR API); full in `github_pr` mode. | Full when paired with GitHub (`github_pr`); local Gates 1-4 only (`local_branch`) when paired with GitLab, Bitbucket, Gitea, or Gerrit. |
| VCS Requirement | Standard Git repository with `git worktree` support (non-Git VCS is unsupported). | Standard Git repository with `git worktree` support. | Standard Git repository with `git worktree` support. |

## 6. Model Routing, Cross-Family Spawning, and Pre-Gate Workflows

### 6.1 Catalog Discovery, Cross-Vendor Spawning, and Operator Override

`coord_cli.py` and `sidecars/board/main.mjs` query the Language Server ConnectRPC endpoints (`GetAvailableModels` and `GetCascadeModelConfigData`) to group opaque catalog slugs under vendor names (`Claude`, `Gemini`, `GPT`) and bucket sub-pools by reset time.

Feature slices use `high` or `pro` coding models and critical invariants use frontier tiers (`flash-lite` won't be picked on feature code or Gate 4 audits).

With `cross_family_review` set to `true` and an opposite vendor having at least `min_cross_family_quota_pct` (15%) quota left, Gate 2 (`test-rev-<N>`) and Gate 4 (`adv-rev-<N>`) go to that opposite vendor via `swarm(model=...)` or `coord_cli.py spawn-reviewer` (`agentapi` `--model=<catalog_id>` + `runtime/members.json` registration). Below 15% remaining quota on a vendor, new `dev-<N>` tasks go elsewhere so that tail quota is available for audits and toggling `Cross-Model: ON / OFF` or exhausting an opposite pool allows `coord_cli.py models` to use an isolated same-vendor frontier thread.

### 6.2 Selective Pre-Gate Best-of-N Workflows

`best_of_plan_workflow.py` launches 3 read-only `model="pro"` planners (`Minimalist`, `Adversarial Security & Race Hardened`, `Focused Slice`), shuffles candidates to strip position bias and calls a blind Judge to create one `AC1..ACk` list. `ui_variants_workflow.py` launches 3 UI designers followed by an isolated `workspace="branch"` builder mounting `?variant=A|B|C` on throwaway branch `prototype/<issue>-variants` so that you are able to try out a design prior to TDD.

## 7. Sidecar Telemetry Server and Token-Safe Frontend Architecture

### 7.1 Inlined Webview Delivery and Endpoints (`sidecars/board/main.mjs`)

There is a sidecar HTTP gateway in Antigravity that checks `X-Sidecar-Token` headers or `?token=` query parameters on webview requests (exempting `/preload.js`). Bare `<link href="/styles.css">` or `<script src="/app.js">` tags in isolated `vscode-webview://` iframes don't have those credentials and will not load.

To avoid subresource fetches, `buildBoardHtml()` inlines `styles.css` (`<style>`) as well as `app.js` (IIFE `<script>`) into `/` and `/dashboard`.

Client `/api/*` calls use `window.sidecar.fetch` (with `?token=` fallback) and pass `workspaceUri` edits from `window.sidecar.onWorkspaceChange` that are resolved via `realpathSync`.

| Endpoint | Method | Behavior |
| :--- | :--- | :--- |
| `/api/state` | `GET` | Returns the plugin version (`plugin.version`, `plugin.commit`, `plugin.modified`, `plugin.label`), active swarm/local-board metadata (`expiredMergedCount`, `mergedRetentionHours`), repo config (`settleSeconds`, `crossFamilyReview`, `backlogSource`), quota pools, Gate 0 `upNext` queue & `bundleCandidates`, visible 6-Gate cards with live stage clocks & `gate_queue.json` status, Gate 5 review queue, daemons, worktrees, and escalations (`?demo=1` returns showcase fixtures). |
| `/api/scorecard` | `GET` | Runs `buildFullState` (ingesting live + `archive.jsonl` tickets into `LedgerStore`) and computes `?window=all` or `?window=last20` active working-time KPIs, 5-bucket origins, `devFamily × advFamily` pairing matrices, stage-latency recommendations, `ci_failures.jsonl`, and `human_escapes.jsonl`. |
| `/api/action` | `POST` | Executes 33 operator actions (`refresh`, `set_cross_family`, `dismiss_escalation`, `sync_board`, `revive`, `directive`, `nudge_worker`, `pause_ticket`, `resume_ticket`, `rerun_adversarial`, `rereview_all_bounced`, `bounce_to_dev`, `plan_of_3`, `ui_variants`, `break_loop`, `drain_ready_prs`, `swap_model`, `flip_ready`, `promote_pitfall`, `graduate_pitfall`, `distill_escape`, `distill_ci_failure`, `file_ci_issue`, `propose_scoped_gate`, `distill_latency_churn`, `dispatch_issue`, `dispatch_wave`, `dispatch_bundle`, `assess_bot_pr`, `approve_merge_bot_pr`, `apply_brief_card`, `analyze_item`, `compact_pitfalls`). |

File polls on `board.jsonl`, `transitions.jsonl`, `archive.jsonl`, `gate_queue.json`, `gate_receipts.jsonl`, `ci_failures.jsonl`, `members.json` as well as `human_escapes.jsonl` are cached in memory by `mtimeMs:size`. Worker `transcript.jsonl` tails read only the last 128 KiB (`TRANSCRIPT_TAIL_BYTES = 131072`) and CLI polls execute asynchronously on 15s to 60s TTLs.

### 7.2 High-Water Outcome Ledger (`LedgerStore`) and `archive.jsonl` Ingestion

Prior to `merged_retention_hours` filtering, `buildFullState` merges compacted `archive.jsonl` rows with live `transitions.jsonl` and `board.jsonl` entries and writes snapshots to `<repo>/.agents/coordinator/runtime/board_ledger.jsonl`. A row is saved at once when the ticket changes in a lasting way (gate, rounds, bounce causes, pull request number, changed files, title); step counts and timers that move on every poll are saved at most once a minute. `LedgerStore` retains monotonic high-water marks on `steps`, `quota429Count`, `testRounds`, `advRounds`, `bounceCycles`, `bounceOrigins`, 5-bucket `subPhaseMs`, `activeGateDurationsMs` as well as `humanWaitMs` (for Gate 5 approval time and Gate 4 `LOCAL_PRE_PR_READY` parent time).

### 7.3 Compact Quota Strip, Link Hardening, and Poll-Safe UX (`sidecars/board/app.js`)

Multiple quota reset buckets fold down to the ~28px vendor summary bar (`▾ N pools` expands reset cards as well as daemon pills) so that you have more vertical height in narrow side panes. Clicking `🎭 Demo Mode` switches between live boards and showcase fixtures (`?demo=1`) with no repo edits.

Gate 5 as well as the 4 Scorecard panels stay collapsed by default until you expand them.

Outbound `href` links are validated by `safeHref()` (`http://` and `https://` allowlist) whereas `file://` Markdown ticket links call `window.sidecar.openFile`, paired with the `<body>`-mounted `#floating-tooltip` (`syncTooltipAtPointer`) so that hover hints don't flicker on 1 to 2.5 second DOM refreshes.


### 7.4 Which Project a Board Request Belongs To

One board process serves every project on the machine, so each request is tied to one project before any file is read or written.

1. A swarm asked for by id is shown, and its own project is used.
2. Otherwise, a conversation that is the coordinator or a member of a live swarm gets that swarm. Membership comes from the swarm's member list first. The host's "started from" id counts second, and only when it names a known swarm.
3. Otherwise, the conversation's project decides: the folder the page sends, or the folder the host reports. Only a swarm of that project is selected.
4. A conversation with no project, and the sidebar dashboard, get the one live swarm on the machine when there is exactly one.
5. In every other case there is no swarm. With a known project the board is empty; with none it shows the unknown-project state and touches no project's files.

The host is asked with `agentapi get-conversation-metadata <id>` under a 2 second limit, at most 2 calls at a time. A good answer is kept for 60 seconds, an empty or failed one for 30. A refresh never waits for the call.

Folders in more than one project, reported by the page or by the host, give no project. A conversation that a swarm started, that is not on its member list and whose own folder carries another project's name, has no project either.

A project with no swarm selected, or one that is not set up, is view-only: the board saves nothing in its folder and runs `coord_cli.py` with `COORD_VIEW_ONLY=1`, under which the tool writes no cache file, makes no runtime folder, records no CI failure, fetches nothing and installs no push guard in a worktree. Whether a refresh is view-only is decided when it starts.

Text from outside becomes a folder path in these places only, each with its own check:

| Source | Check |
| --- | --- |
| Work folder, `--repo` or `--repo-dir` text and other paths in a board message | Full path only; must lie in a git checkout; never the plugin's own folder |
| `Path`, `AbsolutePath` or `Cwd` of a tool call in a transcript | Must start with `/`; must lie in a git checkout; never the plugin's own folder |
| `workspaceUri` of a page request | `file://` address or full path; must exist; must be a git checkout or a folder that `init` set up |
| Folder fields of the host's answer | `file://` address or full path; a folder that no longer exists gives no project |
| Origin address in the git config of a worker's clone | Full path that exists |
| `gitdir:` line of a linked worktree | Read against the folder that holds the `.git` file |
| `tickets_dir` in a project's own config | Read against that project's folder |
| `COORDINATOR_TARGET_REPO` and `--repo-dir` on the board's own command line | The operator's own input; read against the folder the command runs in |

Nothing that comes from a message, a transcript, a ticket or a request is read against the folder the board runs in. The history store and the runtime folder accept a full path only, the history store refuses rows of another project, and operator state read for one project is not saved into another.

## 8. Security, Safety, and Open-Source Hygiene

Playbooks, `verify-gate` as well as `prs` flags (`dry_run`, `auto_merge`) block production writes, history rewrites on PR branches as well as high-entropy test fixtures. Bot PR self-approval is restricted to `bot_logins` touching allowlisted manifests or lockfiles that are verified in a detached worktree.

`coord_cli.py` as well as `main.mjs` call `git`, `gh`, `agentapi` and `python3` using argument arrays (`subprocess.run([...])`, `execFile(...)`) and bounded timeouts free of shell string interpolation (`shell=False`).

Neither `docs/architecture.html` nor the inlined board bundle sends outbound CDN requests.

`scripts/oss_hygiene.py` executes in `.githooks/pre-commit`, `./scripts/check.sh` as well as CI so that all the commits are checked for unmodified Apache-2.0 `LICENSE` text, CLA and disclaimer notices, Google LLC Apache-2.0 headers, no binary files other than doc screenshots and no leaked private domains, shortlinks, emails, codenames or tokens. A doc screenshot is a PNG file placed directly inside `docs/images/`, no larger than 1,000,000 bytes, that holds picture data only: a PNG with text, camera data, a chunk of an unknown kind or anything after the end of the image is refused.

## 9. Testing and Verification Architecture

The 3 verification stages in `./scripts/check.sh` set `PYTHONDONTWRITEBYTECODE=1`. `scripts/checkout_guard.py` lists every file in the checkout before the suites and again after, files that git ignores included, and fails the run in `./scripts/check.sh` and in CI when a test added, changed or removed one.

When the check runs from a linked git worktree, the guard also lists `.agents/coordinator/` of the main checkout, and `tests/node/_isolate.mjs` does the same for each Node test file. The board answers "which project is this folder" for a linked worktree with the main checkout, so a stray write lands there and not in the folder the check runs in.

The board build time test in `tests/node/board.test.mjs` guards one thing: a board build must cost work in step with the number of messages. It has four checks.

1. Counted work, the main check. The test counts every read of a message field and every pattern run during one build, at 300 and at 2,400 messages. The count for each message may be at most 1.25 times larger at the larger size, and a count below 0.75 times fails as well, because then the larger build did not do its work. Counting does not depend on the machine.
2. Timed growth. The build is timed at 1,200, 2,400, 4,800 and 9,600 messages, best of 3 rounds each, with a fresh copy of the message list for every build so that indexing is timed. A straight line is fitted through the four points on log scales, and its slope may be at most 1.3. This catches a loop inside a loop over data that the board has copied out of the messages, which the count cannot see.
3. Plain work. The 1,200-message build may take at most 1.5 times a fixed scan of the same messages timed in the same rounds.
4. A fixed 150 ms limit, checked only when `COORD_LOCAL_TIMING=1`, which `./scripts/check.sh` sets outside CI.

Before anything is timed, a 1,200-message build is repeated until 6 builds in a row fail to beat the best time by more than 5%; the test fails if that has not happened after 60 builds. Checks 2 and 3 are measured up to 3 times and fail only when every try is over the limit: a real fault is over every time, and noise on a shared machine is not. `COORD_TIMING_PRINT=1` prints the measured numbers.

The limits come from measurements on 25 November 2026, on healthy code and on the same code with one of two faults put in: a loop inside a loop over the messages, and one over text copied out of the messages.

| Measured | Healthy | Loop over the messages | Loop over copied text |
| --- | --- | --- | --- |
| Counted reads for each message, growth from 300 to 2,400 messages | 0.99 on every machine | 7.86 on every machine | 0.99 on every machine |
| Slope, hosted CI machine | 0.66 to 1.09 | 1.74 to 1.87 | 1.55 to 1.75 |
| Slope, self-hosted CI machine | 0.96 to 0.99 | 1.85 to 1.88 | 1.81 to 1.82 |
| Slope, developer machine | 0.83 to 1.03 | 1.64 to 1.74 | 1.47 to 1.63 |
| Build time against plain work | 0.32 to 0.73 | not used to tell them apart | not used to tell them apart |

The slope limit of 1.3 is 0.21 above the highest healthy slope and 0.17 below the lowest slope with a fault. The count limit of 1.25 is 0.26 above a healthy build and far below a fault. With sizes of 300 to 2,400 messages, which the test used in 0.5.3, the healthy and faulty slopes overlapped, because the fixed cost of a build hides the growth at small sizes.

None of them need network access:

* Repository hygiene (`scripts/oss_hygiene.py` + `tests/python/test_oss_hygiene.py`) validates Apache-2.0 headers, root `LICENSE` integrity as well as leak checks over all the tracked and non-ignored files.
* Python lint and unit suites (`tests/python/test_*.py`) execute `ruff format --check` and `ruff check` followed by the `unittest` cases isolated with `GIT_ALLOW_PROTOCOL=file` for `init` and `info`, `coordinator.local.json` overrides, `github` / `local` / `command` backlog adapters (`active_edit_files` vs `settled_review_files` lock splitting and `bundle_candidates` grouping), YAML and body `ticket --set-state` edits, `prs` enrichment, opposite-vendor `models` and `spawn-reviewer`, `verify-gate` FIFO `gate_queue.json` scheduling, CPU worker caps, `scoped_gates`, `.installed_v2` `pre-push` hooks, `audit-ci-parity`, `ci-failures`, `flock` `transitions.jsonl` and `board.jsonl` (`LOCAL_PRE_PR_READY`), `archive.jsonl` compaction, `record-escape`, `pitfalls` (`--audit` and `--add`), `operator-action`, `best_of_plan_workflow.py`, `ui_variants_workflow.py` as well as approval safety safeguards: verdict parsing, Ready blockers, worktree prune guards, incomplete pull request data, pure merges of the main branch, repository root resolution, gate timeouts, review comment shapes (`tests/fixtures/review_comment_shapes.json`) and the `--version` line.
* Node.js syntax and sidecar suites (`tests/node/*.test.mjs`, `tests/test_board_sidecar.mjs`) execute `node --check` on `main.mjs`, `demo_fixtures.mjs` and `app.js` followed by the `node:test` cases repeated for `TZ=UTC`, `TZ=America/Los_Angeles` and `TZ=Asia/Tokyo` for manifests (`v0.5.5`), inlined `buildBoardHtml()` bundling, `linkifyRepoRefs`, light/dark `--tone-*` contrast tokens, `realpathSync` workspace resolution, catalog quota mapping, `ERROR_MESSAGE`/503 surfacing, `parseEscalationContent`, 3-layer gate precedence, `LOCAL_PRE_PR_READY` Gate 4 `human_wait` staging, merged sub-PR ground truth, collapsible Gate 5 and Scorecard panels, working-time KPIs, stage clocks, `gate_queue.json` slot status, 5-bucket waterfalls, automatic API retries shown as working within 180 seconds as well as the Scorecard Operator Action Brief (per-PR repeat counting, inferred areas, Gate 2 churn, pitfalls budget, action states, post-fix effect checks and scoped-gate checks). The Node suite confirms CLI parity for board actions as well as matching git remote parsing (`tests/fixtures/remote_urls.json`) and the version footer. Test files load `tests/node/_isolate.mjs` at startup so that all test modules get a scratch home folder and stand-in CLI binary.
