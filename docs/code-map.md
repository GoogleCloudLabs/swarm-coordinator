# Code Map

Where things live inside the main source files, coordinator library modules, and board library modules, listed in the order they appear in each file. No line numbers are used so edits nearby do not make this page stale.

## Agent Refactor and Coordinator Skills

The repository includes two skills that work together under `skills/` and `tools/`:

- `skills/coordinator/SKILL.md` — Runs the six-gate development pipeline over an existing backlog of tickets.
- `skills/agent-refactor/SKILL.md` — Guides an agent to scan a repository, review large or busy files, write breakup tickets and line-count baselines, and hand the work to `skills/coordinator/`.
- `tools/agent-refactor/cmd/agent-refactor/main.go` — Entry point for the Go tool that runs `scan`, `plan`, `emit`, and `ratchet-check`. Tests live in `tools/agent-refactor/cmd/agent-refactor/e2e_test.go`.
- `tools/agent-refactor/internal/commands/` — Command handlers in `scan_cmd.go`, `plan_cmd.go`, `emit_cmd.go`, and `ratchet_cmd.go`. Tests live in `tools/agent-refactor/internal/commands/commands_test.go`.
- `tools/agent-refactor/internal/scanner/` — Walks repositories, reads how often files change and how many files import them, and finds test references. Tests live in `tools/agent-refactor/internal/scanner/scanner_test.go` and `tools/agent-refactor/internal/scanner/test_refs_test.go`.
- `tools/agent-refactor/internal/analyzers/` — Reads functions, types, and routes for Go, Python, TypeScript, JavaScript, and Swift. Tests live in the matching analyzer test files in the same folder.
- `tools/agent-refactor/internal/planner/` — Computes readiness scores, ranks files to break up, scales parallel split budgets to file size, and checks the ticket dependency order. Tests live in `tools/agent-refactor/internal/planner/decomposer_test.go`, `tools/agent-refactor/internal/planner/decomposer_vite_test.go`, and `tools/agent-refactor/internal/planner/scorer_test.go`.
- `tools/agent-refactor/internal/emitters/` — Writes Markdown tickets, GitHub issue JSON, line-count baselines, dependency graph scripts, and small-module test helpers. Tests live in `tools/agent-refactor/internal/emitters/emitters_test.go`, `tools/agent-refactor/internal/emitters/graph_emitter_test.go`, and `tools/agent-refactor/internal/emitters/capsule_emitter_test.go`.

## `skills/coordinator/scripts/coord_lib/path_policy.py`

### Sensitive Paths and Fast-Track Glob Policy

Leaf path-pattern matching, effective `sensitive_paths` hard-floor enforcement, fast-track eligibility, and legacy `fast_track_globs` warnings.

- Starts at: `strip_dot_slash`
- Tests: `tests/python/test_verify_gate_and_fast_track.py`, `tests/python/test_coord_cli_split_part2_3.py`, `tests/python/test_coord_cli_split_part4.py`

## `skills/coordinator/scripts/coord_lib/config.py`

### Repository Discovery, Settings, and Project Setup

Finds the Git repository and remote host, reads settings files, and scaffolds `.agents/coordinator/`.

- Starts at: `discover_worktree_root`
- Commands: `init`, `info`
- Tests: `tests/python/test_repo_location.py`, `tests/python/test_coord_cli.py`, `tests/python/test_coord_cli_split_part1.py`

## `skills/coordinator/scripts/coord_lib/backlog.py`

### Backlog and Ticket Adapters

Reads open tickets from GitHub Issues, local Markdown files, or a custom command, and updates ticket state.

- Starts at: `parse_markdown_ticket_file`
- Commands: `backlog`, `ticket`
- Tests: `tests/python/test_ready_labels.py`, `tests/python/test_coord_cli.py`, `tests/python/test_coord_cli_split_part1.py`

### Plan File Locks and Bundles

Matches ticket edit targets against locked or settled files, groups bundle candidates, and checks main-branch history.

- Starts at: `edit_intent_text`
- Tests: `tests/python/test_coord_cli.py`, `tests/python/test_coord_cli_split_part1.py`

## `skills/coordinator/scripts/coord_lib/overlap_policy.py`

### Wave Overlap Policy

Resolves the effective overlap setting, keeps locks outside the named wave, and checks base ancestry for lane gate receipts and pull request readiness.

- Starts at: `resolve_overlapping_tickets`
- Tests: `tests/python/test_overlapping_tickets.py`

## `skills/coordinator/scripts/coord_lib/pr_queries.py`

### GitHub Queries and Check Deduplication

Fetches open issues and pull requests over GraphQL or REST, deduplicates check runs, and reads bot pull request transitions.

- Starts at: `_rest_issue_has_open_blockers`
- Tests: `tests/python/test_check_run_dedup.py`, `tests/python/test_coord_cli.py`, `tests/python/test_coord_cli_split_part2_3.py`

## `skills/coordinator/scripts/coord_lib/verdicts.py`

### Review Verdict Parsing

Parses adversarial and code review comments into structured LGTM, change-request, or unclear verdicts.

- Starts at: `strip_quotes_and_code`
- Tests: `tests/python/test_adversarial_verdict.py`, `tests/python/test_review_shapes.py`, `tests/python/test_coord_cli_split_part2_3.py`

## `skills/coordinator/scripts/coord_lib/transitions.py`

### Transition Reason Validation and Log Appenders

Validates change-request reasons and review round numbers, and appends locked records to `board.jsonl` and `transitions.jsonl`.

- Starts at: `_runtime_dir_path`
- Tests: `tests/python/test_transition_reasons.py`, `tests/python/test_coord_cli_split_part2_3.py`

## `skills/coordinator/scripts/coord_lib/telemetry.py`

### Bounded Non-Blocking Operational Telemetry

Appends compact UTC JSONL records to `runtime/telemetry.jsonl` using bounded non-blocking `fcntl.LOCK_EX | fcntl.LOCK_NB` locking, 2 MiB rotation (up to 3 backups), and atomic deduplication state (`telemetry_state.json`, last 512 keys). Never read by any gate or merge check.

- Starts at: `telemetry_file_path`
- Commands: `telemetry`
- Tests: `tests/python/test_telemetry.py`

## `skills/coordinator/scripts/coord_lib/pr_enrichment.py`

### Pull Request Enrichment, Board Sync, and Nits

Enriches open pull request rows, prints `prs`, syncs Projects V2 statuses, and appends deferred nits.

- Starts at: `_enrich_open_pr_node`
- Commands: `prs`, `sync-board`, `set-status`, `append-nits`
- Tests: `tests/python/test_coord_cli.py`, `tests/python/test_check_run_dedup.py`, `tests/python/test_coord_cli_split_part2_3.py`

## `skills/coordinator/scripts/coord_lib/worktrees_gates.py`

### Worktrees and Local Check Gates

Creates and prunes Git worktrees, installs pre-push guards, runs queued local checks, verifies push receipts, and compares CI workflows.

- Starts at: `_find_live_processes_in_paths`
- Commands: `worktrees`, `verify-gate`, `check-push-receipt`, `audit-ci-parity`
- Tests: `tests/python/test_worktree_prune.py`, `tests/python/test_gate_timeout.py`, `tests/python/test_coord_cli.py`, `tests/python/test_coord_cli_split_part2_3.py`

## `skills/coordinator/scripts/coord_lib/gate_settings.py`

### Gate Speed Budgets and Wave Settings

Holds the `gate_budget_seconds`, `gate_budget_mode` and `wave_gate_command` defaults, checks them for `info`, scans a branch diff for wall-clock sleeps added to test files, and decides whether a `verify-gate` run went over its budget.

- Starts at: `resolve_gate_budget`
- Tests: `tests/python/test_gate_budget_and_sleep.py`, `tests/python/test_verify_wave.py`

## `skills/coordinator/scripts/coord_lib/workflow_profiles.py`

### Workflow Profiles and Structural Gate Checks

Holds the `workflow_profile`, `review_surface`, `protected_wiring_files`, `max_unit_lines`, `forbid_barrel_files` and `require_agent_unit_headers` defaults, checks them for `info`, writes the `init --profile` preset and the starter `AGENTS.md`, and checks a branch diff for protected wiring edits, new barrel files, missing `AGENT_UNIT:` headers and files over the line cap for `verify-gate`.

- Starts at: `resolve_workflow_settings`
- Tests: `tests/python/test_workflow_profiles.py`, `tests/node/workflow_profile_settings.test.mjs`

## `skills/coordinator/scripts/coord_lib/wave_gate.py`

### Wave-End Integration Gate

Runs `wave_gate_command` once on a combined wave branch with the gate time limit and appends a commit-pinned receipt to `runtime/wave_receipts.jsonl`.

- Starts at: `_wave_receipts_path`
- Commands: `verify-wave`
- Tests: `tests/python/test_verify_wave.py`

## `skills/coordinator/scripts/coord_lib/wave_handoff.py`

### Wave-Boundary Handoff Notes and Fresh Coordinator Launch

Validates `fresh_coordinator_per_wave`, reports unread handoff status in `info`, evaluates fail-closed hold guards (unanswered owner questions, active merges, unsaved work), writes `< 100`-line runtime handoff notes from recorded state, marks notes read by content hash, and launches the next wave via `agentapi` or falls back in place with one status line.

- Starts at: `resolve_fresh_coordinator_per_wave`
- Commands: `wave-handoff`
- Tests: `tests/python/test_wave_handoff.py`

## `skills/coordinator/scripts/coord_lib/wave_review_ledger.py`

### Human Wave Review Ledger

Appends wave review comments, approvals and fix requests, each pinned to the preview branch commit the reviewer saw, to `runtime/wave_reviews.jsonl` under an exclusive file lock, works out each wave's review state (an approval goes `STALE_HEAD` once the branch moves), and hands deferred nits to the `append-nits` helper.

- Starts at: `wave_reviews_path`
- Tests: `tests/python/test_wave_review_ledger.py`

## `skills/coordinator/scripts/coord_lib/wave_review.py`

### Structured Wave Review Payload

Builds the offline `wave-review --json` payload and portable `review-bundle.json` model for a wave or pull request branch: strict Focus Code risk tiers (`state_transition`, `CODE_BUG` hotspots only, keeping tests, fixtures, stylesheets and assets collapsed), 4-bucket `line_breakdown`, optional `wave_brief.json` loading, `AGENT_UNIT:` headers, ticket-to-commit lineage, the `AC1..ACk` checklist against gate and wave receipts, the `by_risk`, `by_ticket` and `virtual_files` groupings, secret/path sanitization, and a context card per chapter. Routes the ledger flags to `wave_review_ledger.py`.

- Starts at: `build_wave_review_payload`
- Commands: `wave-review`
- Tests: `tests/python/test_wave_review.py`, `tests/python/test_wave_review_ledger.py`, `tests/python/test_guided_review_bundle.py`

## `skills/coordinator/scripts/coord_lib/guided_review_bundle.py`

### Portable Review Bundle & Guided PR Review Handoff

Builds scrubbed portable `review-bundle.json` artifacts for Wave PRs and traditional PRs, writes `.agents/coordinator/runtime/review-bundle.json` atomically, formats size-capped `<!-- guided-pr-review-link -->` comments with embedded single-line `<!-- guided-review-bundle: {...} -->` blocks, and upserts them idempotently on GitHub.

- Starts at: `build_pr_review_bundle`
- Tests: `tests/python/test_guided_review_bundle.py`

## `skills/coordinator/scripts/coord_lib/reviews.py`

### Bot Pull Request Assessment and Thread Resolution

Inspects bot pull request diffs and state concerns, optionally runs a trial gate, and resolves review threads.

- Starts at: `_classify_bot_pr_file`
- Commands: `assess-bot-pr`, `resolve-thread`
- Tests: `tests/python/test_check_run_dedup.py`, `tests/python/test_coord_cli.py`, `tests/python/test_coord_cli_split_part2_3.py`

## `skills/coordinator/scripts/coord_lib/ready_watch.py`

### Ready Check and GitHub Watch

Checks whether a draft pull request meets every Ready rule, promotes it to Ready, and polls GitHub over REST.

- Starts at: `promote_ready_blockers`
- Commands: `promote-ready`, `watch`
- Tests: `tests/python/test_ready_check.py`, `tests/python/test_coord_cli.py`, `tests/python/test_coord_cli_split_part2_3.py`

### Local Board and Gate Transitions

Appends validated gate events to `transitions.jsonl` (warning on out-of-order sequences) and posts or reads messages on `board.jsonl`.

- Starts at: `_read_prior_transitions_for_order_check`
- Commands: `transition`, `board`
- Tests: `tests/python/test_transition_reasons.py`, `tests/python/test_gate_order.py`, `tests/python/test_coord_cli.py`, `tests/python/test_coord_cli_split_part2_3.py`

## `skills/coordinator/scripts/coord_lib/reading_guide.py`

### Reviewer Reading Guide

Builds human-friendly reading guides with grouped file ordering, optional `### Review notes` parsing, post-approval diffs, quieter missing-test checks, acceptance-check wording, cleaned prior findings, and past human-review misses, and posts or updates the reading-guide comment.

- Starts at: `resolve_sensitive_paths_config`
- Commands: `reading-guide`
- Tests: `tests/python/test_reading_guide.py`

## `skills/coordinator/scripts/coord_lib/risk_band.py`

### Pull Request Risk Band Evaluation and Persistence

Evaluates fixed-threshold pull request risk bands with plain-English reasons and appends Ready-time snapshots to `risk_bands.jsonl`.

- Starts at: `_risk_bands_file_path`
- Tests: `tests/python/test_risk_band.py`, `tests/python/test_reading_guide.py`

## `skills/coordinator/scripts/coord_lib/escapes.py`

### Human Escapes Tracking

Records, reclassifies, and resolves post-review human escapes.

- Starts at: `cmd_record_escape`
- Commands: `record-escape`, `escapes`
- Tests: `tests/python/test_human_escapes.py`, `tests/python/test_coord_cli.py`, `tests/python/test_coord_cli_split_part4.py`

## `skills/coordinator/scripts/coord_lib/ci_failures.py`

### CI Failure Tracking

Captures, classifies, and resolves failing pull request checks.

- Starts at: `_ci_failures_file_path`
- Commands: `record-ci-failure`, `ci-failures`
- Tests: `tests/python/test_coord_cli.py`, `tests/python/test_check_run_dedup.py`, `tests/python/test_coord_cli_split_part4.py`

## `skills/coordinator/scripts/coord_lib/scorecard_ops.py`

### Scorecard, Area Labels, and Lessons File

Tracks operator actions from the Scorecard, proposes area labels, prints the Scorecard, audits `review-pitfalls.md`, and audits saved project data.

- Starts at: `filter_pitfalls_markdown`
- Commands: `operator-action`, `label-areas`, `scorecard`, `pitfalls`, `audit-project-data`
- Tests: `tests/python/test_operator_actions_and_pitfalls.py`, `tests/python/test_coord_cli.py`, `tests/python/test_audit_project_data.py`, `tests/python/test_audit_project_data_remove.py`, `tests/python/test_scorecard_token_use.py`, `tests/python/test_gate_order.py`, `tests/python/test_coord_cli_split_part4.py`

## `skills/coordinator/scripts/coord_lib/models.py`

### Model Quota Routing and Reviewer Spawning

Reads live model quota pools, picks a reviewer from another model family, tracks workers, and starts reviewer sessions.

- Starts at: `classify_quota_window_kind`
- Commands: `models`, `register-worker`, `spawn-reviewer`
- Tests: `tests/python/test_coord_cli.py`, `tests/python/test_coord_cli_split_part4.py`

## `skills/coordinator/scripts/coord_cli.py`

### Version Info and Argument Parser

Reads the plugin version and commit id, builds the subcommand parser, re-exports moved library symbols, and runs the chosen command.

- Starts at: `plugin_version_info`
- Tests: `tests/python/test_plugin_version.py`, `tests/python/test_code_map.py`, `tests/python/test_coord_cli_split_part4.py`

## `sidecars/board/lib/runtime.mjs`

### Plugin Version and Update Check

Reads the plugin version from `plugin.json` and detects when plugin files change on disk.

- Starts at: `readPluginVersion`
- Tests: `tests/node/plugin_version.test.mjs`, `tests/node/board_module_split.test.mjs`

### Runtime Paths, Data Warnings, and Operator State

Finds runtime files, reads JSON lines safely, surfaces file warnings, and loads or saves operator actions.

- Starts at: `findAppDataDirs`
- Tests: `tests/node/data_notices.test.mjs`, `tests/node/old_state_import.test.mjs`, `tests/node/not_set_up_and_paths.test.mjs`, `tests/node/board_module_split.test.mjs`

## `sidecars/board/lib/models.mjs`

### Model Families and Quota Pools

Maps model names to families, groups five-hour and weekly quota windows, and computes cross-family reserve headroom.

- Starts at: `classifyModelFamily`
- Tests: `tests/node/model_families.test.mjs`, `tests/node/board_module_split.test.mjs`

## `sidecars/board/lib/discovery.mjs`

### Git Repository Discovery and Cached Transcript Readers

Discovers the Git repository and config, parses remote URLs, and summarizes worker transcript steps.

- Starts at: `parseGitRemoteUrl`
- Tests: `tests/node/remote_url.test.mjs`, `tests/node/board.test.mjs`, `tests/node/token_use.test.mjs`, `tests/node/swarm_wait_deadlock.test.mjs`, `tests/node/board_module_split.test.mjs`

### Swarm Discovery and Active Selection

Lists active and archived swarms, drops shadowed local boards, and selects the swarm for the active project.

- Starts at: `classifySwarmLiveness`
- Tests: `tests/node/project_isolation.test.mjs`, `tests/node/board_module_split.test.mjs`

## `sidecars/board/lib/pollers.mjs`

### Background Pollers and GitHub REST Cache

Caches GitHub issues and merged pull requests on disk and builds REST requests for background polling.

- Starts at: `classifyGithubSyncMode`
- Tests: `tests/node/board.test.mjs`, `tests/node/ready_labels.test.mjs`, `tests/node/operator_commands.test.mjs`, `tests/test_board_sidecar.mjs`, `tests/node/board_module_split_part2.test.mjs`

## `sidecars/board/lib/gates.mjs`

### Ticket Gate Inference, Sub-Phases, and Bounce State

Infers each ticket's gate, area labels, sub-phases, bounce state, and signal tokens from board posts, transitions, worktrees, and pull requests.

- Starts at: `isRealTicketTitle`
- Tests: `tests/node/board.test.mjs`, `tests/node/pattern_cards.test.mjs`, `tests/test_board_sidecar.mjs`, `tests/node/swarm_wait_deadlock.test.mjs`, `tests/node/board_module_split_part2.test.mjs`

## `sidecars/board/lib/up_next.mjs`

### Up Next Queue and Human Review Digest

Builds the Gate 0 Up Next queue, host lane caps, and Gate 5 human review digest.

- Starts at: `sortHumanReviewQueue`
- Tests: `tests/node/ready_labels.test.mjs`, `tests/test_board_sidecar.mjs`, `tests/node/board_module_split_part2.test.mjs`

## `sidecars/board/lib/risk_band.mjs`

### Risk Band Log Reader and Scorecard Calibration

Reads `risk_bands.jsonl`, resolves latest card and initial Ready-time bands, and computes per-band escape rates and calibration flags.

- Starts at: `normalizeRiskBandName`
- Tests: `tests/node/risk_band.test.mjs`

## `sidecars/board/lib/scorecard_metrics.mjs`

### Runtime Log Parsers, Step Times, Review Facts, and Gate Order

Parses transition, archive, gate receipt, human escape, and CI failure logs, and computes step times, review facts, token summaries, and gate-order checks.

- Starts at: `isCopyNumberOnlyRow`
- Tests: `tests/node/step_times.test.mjs`, `tests/node/review_facts.test.mjs`, `tests/node/escape_rate.test.mjs`, `tests/node/token_use.test.mjs`, `tests/node/gate_order_and_pairing.test.mjs`, `tests/node/board_module_split_part3_4.test.mjs`

## `sidecars/board/lib/scorecard_insights.mjs`

### Scorecard Insights and Pitfalls Budget

Classifies script-checkable findings, groups repeat-bounce patterns, checks `review-pitfalls.md` against its size budget, and builds the ranked operator brief.

- Starts at: `scriptCheckableKind`
- Tests: `tests/node/pattern_cards.test.mjs`, `tests/node/board_history.test.mjs`, `tests/node/board_module_split_part3_4.test.mjs`

## `sidecars/board/lib/scorecard.mjs`

### Scorecard Aggregation

Combines recorded history, reviews, escapes, CI failures, latency bottlenecks, and token usage into the Scorecard summary.

- Starts at: `computeScorecard`
- Tests: `tests/node/step_times.test.mjs`, `tests/node/review_facts.test.mjs`, `tests/node/escape_rate.test.mjs`, `tests/node/pattern_cards.test.mjs`, `tests/node/token_use.test.mjs`, `tests/node/gate_order_and_pairing.test.mjs`, `tests/node/board_module_split_part3_4.test.mjs`

## `sidecars/board/lib/gate_durations.mjs`

### Gate Run-Time Figures

Builds the Scorecard's gate run-time summary, per-ticket medians and early-versus-recent trend from passing `verify-gate` receipts.

- Starts at: `budgetOrNull`
- Tests: `tests/node/gate_durations_and_wave.test.mjs`

## `sidecars/board/lib/project_audit.mjs`

### Project Data Audit and Read Caches

Runs read-only audits of saved ledger rows, dismissed banners, and Scorecard marks using stamp-keyed file caches.

- Starts at: `parseWorkerNameWorkstream`
- Tests: `tests/node/audit_project_data.test.mjs`, `tests/node/board_module_split_part3_4.test.mjs`

## `sidecars/board/lib/project_audit_remove.mjs`

### Audited Project Data Removal

Checks running board processes and live swarms, creates verified backup copies, and removes audited items while preserving file bytes.

- Starts at: `isProcessAlive`
- Tests: `tests/node/audit_project_data_remove.test.mjs`, `tests/node/board_audit_remove.test.mjs`, `tests/node/board_module_split_part3_4.test.mjs`

## `sidecars/board/lib/workstreams.mjs`

### Workstreams, Gate Queues, Escalations, and Board Indexing

Maps workstream lanes, finds worktrees, parses gate queues, extracts structured operator escalations and follow-ups (`parseEscalationContent`, `buildLoopCapEscalation`, `restorePendingPlannerEscalation`, `attachEscalationFollowups`), and indexes board messages by ticket.

- Starts at: `escapeHtmlText`
- Tests: `tests/node/board.test.mjs`, `tests/node/board_message_bleed.test.mjs`, `tests/node/rich_board_escalations.test.mjs`, `tests/test_board_sidecar.mjs`, `tests/node/board_module_split_part5.test.mjs`

## `sidecars/board/lib/ledger.mjs`

### Outcome Ledger Store

Maintains one persisted history row per ticket in `board_ledger.jsonl`, converts legacy history files, and registers the store lookup hook for the Scorecard.

- Starts at: `getLedgerStore`
- Tests: `tests/node/data_notices.test.mjs`, `tests/test_board_sidecar.mjs`, `tests/node/board_module_split_part5.test.mjs`

## `sidecars/board/lib/state.mjs`

### Board State Assembly and Validation

Builds and caches the full board snapshot, validates state invariants, and refreshes scoped-gate audit findings.

- Starts at: `invalidateStateSnapshotCache`
- Tests: `tests/node/board.test.mjs`, `tests/node/board_message_bleed.test.mjs`, `tests/test_board_sidecar.mjs`, `tests/node/board_module_split_part5.test.mjs`

## `sidecars/board/lib/wave_receipts.mjs`

### Latest Wave Integration Receipt

Reads the last readable row of `runtime/wave_receipts.jsonl` for the board state and header pill.

- Starts at: `waveReceiptsPath`
- Tests: `tests/node/gate_durations_and_wave.test.mjs`

## `sidecars/board/lib/card_activity.mjs`

### Card Activity States and Waiting Reasons

Gives each board card and blocked Up Next row an `activity` object (needs you, active, running checks, queued, blocked or parked) with a one-line reason, a since time and the blocker it waits on, from the gate queue, the cached pull request, backlog dependencies, file locks, ready labels and the current escalation.

- Starts at: `buildActivityIndex`
- Tests: `tests/node/board_card_activity.test.mjs`

## `sidecars/board/lib/actions.mjs`

### Operator Actions and Scorecard Action Tracking

Delivers operator directives and button actions to the active swarm or local board, and records Scorecard improvement actions with deduplication.

- Starts at: `appendLocalBoardDirective`
- Tests: `tests/node/operator_commands.test.mjs`, `tests/node/board_project_and_actions.test.mjs`, `tests/node/rich_board_escalations.test.mjs`, `tests/node/board_module_split_part5.test.mjs`

## `sidecars/board/lib/settings.mjs`

### Project Settings Inspection, Validation, and Atomic Persistence

Merges defaults, `coordinator.json`, and `coordinator.local.json` with source attribution, validates typed updates, writes atomically under project lock, refreshes repo metadata, notifies the Coordinator on policy changes, and supports Demo Mode.

- Starts at: `resolveConfigLayerPaths`
- Tests: `tests/node/board_settings.test.mjs`, `tests/node/board_module_split_part5.test.mjs`

## `sidecars/board/lib/server.mjs`

### Scorecard Command Output and HTTP Sidecar Server

Runs the `scorecard` and `audit-project-data` command-line outputs, inlines `styles.css`, `wave_review.css`, and page scripts via `buildBoardHtml`, serves the board HTTP and API routes (including `/api/settings` and `/api/wave-review*`), and binds project scope.

- Starts at: `summarizeScorecard`
- Tests: `tests/node/audit_project_data.test.mjs`, `tests/node/audit_project_data_remove.test.mjs`, `tests/node/board_audit_remove.test.mjs`, `tests/node/board_settings.test.mjs`, `tests/test_board_sidecar.mjs`, `tests/python/test_not_set_up_notice.py`, `tests/node/board_module_split_part5.test.mjs`

## `sidecars/board/lib/wave_review.mjs`

### Wave Review Routes

Answers `GET /api/wave-review` from `coord_cli.py wave-review --json`, cached until the head commit, `wave_brief.json`, `transitions.jsonl`, `wave_reviews.jsonl`, `wave_receipts.jsonl`, or config changes, and adds `guidedReview` links (`guided_review_url` or local `guided-review serve`), `focusCounts`, verification strip, `sinceLastReview`, `availableHeads` targets, and Demo Mode data. Handles `POST /api/wave-review/comment`, `/approve` and `/request-fixes`, refusing them on a view-only board, and tells the Coordinator about approvals and fix requests.

- Starts at: `waveReviewGet`
- Tests: `tests/node/wave_review_ui.test.mjs`, `tests/node/wave_review_actions.test.mjs`, `tests/node/guided_review_handoff.test.mjs`

## `sidecars/board/ui/helpers.js`

### Board UI Helpers, Tooltips, and Telemetry Strip

Holds shared page state, HTML escaping, link formatting, tooltips, host bridge calls, action requests, and the compact quota and daemon strip.

- Starts at: `esc`
- Tests: `tests/node/board.test.mjs`, `tests/node/board_states.test.mjs`, `tests/node/stage_d_actions_and_fixes.test.mjs`, `tests/node/board_module_split_part5.test.mjs`

## `sidecars/board/ui/header.js`

### Board Header, Swarm Selector, Notices, and Cleanup Modal

Draws the repository header, swarm picker, archived-swarm banner, data warnings and closable notices, and the project data cleanup modal.

- Starts at: `formatSwarmOptionLabel`
- Tests: `tests/node/data_notices.test.mjs`, `tests/node/board_audit_remove.test.mjs`, `tests/node/project_isolation.test.mjs`, `tests/node/rich_board_escalations.test.mjs`, `tests/node/board_module_split_part5.test.mjs`

## `sidecars/board/ui/pipeline.js`

### Pipeline Kanban, Up Next, and Review Queue

Draws the Gate 0 Up Next strip, Gate 5 Human Review Queue, ticket cards with their activity strip, and the six-gate Kanban columns filtered by the header card filter.

- Starts at: `isLockedWarning`
- Tests: `tests/node/ready_labels.test.mjs`, `tests/node/card_time_split.test.mjs`, `tests/node/board_project_and_actions.test.mjs`, `tests/node/swarm_wait_deadlock.test.mjs`, `tests/node/board_module_split_part5.test.mjs`, `tests/node/board_card_activity.test.mjs`

## `sidecars/board/ui/scorecard.js`

### Scorecard View Rendering

Draws the Scorecard overview tiles, breakdown tables, bottleneck panels, action brief, and improvement action buttons.

- Starts at: `renderScorecard`
- Tests: `tests/node/pattern_cards.test.mjs`, `tests/node/review_facts.test.mjs`, `tests/node/step_times.test.mjs`, `tests/node/board_module_split_part5.test.mjs`

## `sidecars/board/ui/settings.js`

### Project Settings View Rendering

Draws the grouped Settings panel with source badges, Local vs Repo save target controls, per-field overrides and resets, inline validation errors, read-only uninitialized notices, and Cross-Model toggle sync.

- Starts at: `renderSettings`
- Tests: `tests/node/board_settings.test.mjs`, `tests/node/board_module_split_part5.test.mjs`

## `sidecars/board/ui/drawer.js`

### Ticket Inspector Drawer and Version Footer

Opens, closes, and updates the slide-over ticket inspector drawer, including the card activity provenance, and writes the plugin version label in the footer.

- Starts at: `openDrawer`
- Tests: `tests/node/plugin_version.test.mjs`, `tests/test_board_sidecar.mjs`, `tests/node/board_module_split_part5.test.mjs`, `tests/node/board_card_activity.test.mjs`

## `sidecars/board/ui/wave_review.js`

### Wave Review Status Card Tab

Renders the slim Wave Review status summary card (smart `Head` selector, wave/PR status, `verify-wave` and `adv-rev-wave` receipts, Focus Code file counts, primary **Open Guided Review** handoff link to `guided_review_url` or local `guided-review serve`, and wave-level decision buttons styled by `sidecars/board/wave_review.css`) with every server string escaped and every URL validated.

- Starts at: `buildWaveReviewHtml`
- Tests: `tests/node/wave_review_ui.test.mjs`, `tests/node/wave_review_actions.test.mjs`, `tests/node/guided_review_handoff.test.mjs`

## `sidecars/board/app.js`

### Board UI Wiring and Live Polling

Wires top-bar controls, polls `/api/state`, `/api/scorecard`, and `/api/settings`, runs the local one-second stage timers, and handles workspace change events.

- Starts at: `pollState`
- Tests: `tests/node/demo_walk.test.mjs`, `tests/node/plugin_version.test.mjs`, `tests/node/board_settings.test.mjs`, `tests/node/board_module_split_part5.test.mjs`

## `sidecars/board/main.mjs`

### Board Entry Point and Self-Test

Re-exports moved board modules for callers and tests, runs the `--selftest` check, and dispatches `--scorecard`, `--audit-project-data`, or the HTTP sidecar server.

- Starts at: `argValue`
- Tests: `tests/node/board_module_split.test.mjs`, `tests/node/board_module_split_part2.test.mjs`, `tests/node/board_module_split_part3_4.test.mjs`, `tests/node/board_module_split_part5.test.mjs`, `tests/test_board_sidecar.mjs`
