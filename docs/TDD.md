# Technical Design: Swarm Coordinator

This page says how Swarm Coordinator is built. For what it is for, read the [product requirements](PRD.md). For how to install it, read the [README](../README.md).

## 1. Overview and design rules

Swarm Coordinator is an experimental plugin for Antigravity, version 0.6.2. It is not an officially supported Google product. The plugin is three things in one folder: a manifest (`plugin.json`), a skill (`skills/coordinator/`) and a board (`sidecars/board/`).

It turns a list of tickets into GitHub pull requests, or into tested Git branches. Each ticket gets several agents of its own, so a wave spends far more tokens than one chat does.

Four rules shaped the design.

**Nothing to install.** The command-line tool uses only what comes with Python 3.10 or newer. The board runs on the Node.js that Antigravity ships, version 20 or newer. There is no `pip install` step. There is no `npm install` step.

**Two kinds of host.** Some hosts have a built-in swarm with a message board and a model for each worker. There the agents talk on that board. Other hosts only offer subagents by tier. There the Coordinator uses message files in the project, with file locks, and starts reviewers from another model family through `coord_cli.py spawn-reviewer`.

**Facts beat chat.** Once a pull request exists, what GitHub says about it counts for more than anything an agent wrote in chat. Steps that come ahead of the pull request are read from a file of checked records, one ticket per record. A status message about one ticket cannot change the state of another.

**The board costs no tokens.** The board builds its page from files on disk and from cached answers of the command-line tool. It refreshes every one to two and a half seconds. No model is called for that.

## 2. The parts

```mermaid
flowchart TB
  subgraph host["Antigravity"]
    direction LR
    board["Board<br/>side pane and sidebar:<br/>pipeline, Up Next,<br/>Scorecard, demo"]
    agents["Agents<br/>Coordinator, developer,<br/>test reviewer, code reviewer,<br/>pull request manager"]
    board -- "your actions" --> agents
  end
  cli["Command-line tool<br/>coord_cli.py and the two planning scripts"]
  subgraph repo["Your repository: .agents/coordinator/"]
    direction LR
    settings["Settings<br/>coordinator.json<br/>coordinator.local.json"]
    work["Tickets and<br/>review lessons"]
    runtime["runtime/<br/>recorded steps, message board,<br/>check queue and receipts,<br/>history and archive"]
  end
  subgraph outside["Outside the plugin"]
    direction LR
    git["Git<br/>a worktree and a branch<br/>for each ticket"]
    github["GitHub<br/>through the gh tool"]
    tracker["Another tracker<br/>through a command<br/>you supply"]
    models["The host<br/>model names, quota,<br/>reviewer sessions"]
  end
  board -- "asks for state" --> cli
  agents -- "run commands" --> cli
  cli -- "reads and writes" --> repo
  cli -- "calls" --> outside
  board -.->|"reads files"| repo
```

Read the picture from the top. The board and the agents run inside Antigravity. Both call the command-line tool. The tool reads and writes files in your repository, under `.agents/coordinator/`; the board reads some of those files directly. The tool also calls Git, GitHub through the `gh` tool, another tracker if you set one up, and the host for model names, quota and reviewer sessions.

## 3. Files, records and settings

### 3.1 Files in the plugin

| Path | Responsibility |
| :--- | :--- |
| `plugin.json` | Antigravity plugin manifest (`version: "0.6.2"`, Apache-2.0 metadata, logo, and suggested prompts). |
| `skills/coordinator/SKILL.md` | Coordinator playbook: setup, the escalation contract, a short form of triage and model routing, all six gates with their entry and exit conditions, and the loop limits. Its body stays under 24,000 bytes, the most some hosts load; `oss_hygiene.py` fails the check when a skill or reference file is over. |
| `skills/coordinator/references/*.md` (not `role-*`) | The long detail for one topic each: setup and backends, backlog and file locks, model routing, Gates 1 to 4, Gate 5, Gate 6, bot pull requests, and review loops. Each is linked from the place in `SKILL.md` where it is needed, with a line saying when to read it. |
| `skills/coordinator/references/role-*.md` | Scoped role playbooks for `dev-<N>`, `test-rev-<N>`, `adv-rev-<N>`, and `pr-mgr`. |
| `skills/coordinator/scripts/coord_cli.py` | Zero-dependency Python 3.10+ entry point for all 34 subcommands: reads the plugin version, builds the argument parser, runs the chosen command, and re-exports the library modules below. |
| `skills/coordinator/scripts/coord_lib/__init__.py` | Tracks loaded `coord_cli.py` copies and routes lookups so monkeypatches on one copy stay isolated from others. |
| `skills/coordinator/scripts/coord_lib/path_policy.py` | Leaf POSIX path matcher, sensitive-path hard floor (`.agents/coordinator/**`, `.githooks/**`), fast-track eligibility, and legacy `fast_track_globs` warning helpers. |
| `skills/coordinator/scripts/coord_lib/config.py` | Discovers the Git repository and remote host, reads settings layers, calls GitHub over `gh`, manages caches and cooldowns, and runs `init` and `info`. |
| `skills/coordinator/scripts/coord_lib/backlog.py` | Reads open tickets from GitHub Issues, local Markdown files, or a custom command, checks plan file locks and main-branch merges, and runs `backlog` and `ticket`. |
| `skills/coordinator/scripts/coord_lib/pr_queries.py` | Fetches open issues and pull requests over GraphQL or REST, deduplicates CI check runs, and reads bot pull request transitions. |
| `skills/coordinator/scripts/coord_lib/verdicts.py` | Parses test and adversarial review comments into structured approval, change-request, or unclear verdicts. |
| `skills/coordinator/scripts/coord_lib/transitions.py` | Validates change-request reasons and review round numbers, appends locked entries to `transitions.jsonl` and `board.jsonl`, and archives old merged records. |
| `skills/coordinator/scripts/coord_lib/telemetry.py` | Appends bounded, non-blocking operational telemetry rows to `runtime/telemetry.jsonl` apart from gate transitions, with deduplication, rotation, best-effort workspace/cleanup/check-run hooks, and the `telemetry` subcommand. |
| `skills/coordinator/scripts/coord_lib/pr_enrichment.py` | Enriches open pull request rows and runs `prs`, `sync-board`, `set-status`, and `append-nits`. |
| `skills/coordinator/scripts/coord_lib/worktrees_gates.py` | Manages Git worktrees, push-receipt hooks and receipts, the local check queue, and runs `worktrees`, `verify-gate`, `check-push-receipt`, and `audit-ci-parity`. |
| `skills/coordinator/scripts/coord_lib/gate_settings.py` | Holds the gate budget and wave setting defaults, checks them, scans branch diffs for wall-clock sleeps added to test files, and decides whether a `verify-gate` run went over its budget. |
| `skills/coordinator/scripts/coord_lib/workflow_profiles.py` | Holds the workflow profile, review surface and structural setting defaults, checks them, writes the `init --profile` preset and starter `AGENTS.md`, and checks branch diffs for protected wiring edits, barrel files, missing `AGENT_UNIT:` headers and over-long files in `verify-gate`. |
| `skills/coordinator/scripts/coord_lib/overlap_policy.py` | Resolves `overlapping_tickets`, including fallback for manual or dry runs, scopes locks to wave peers, and checks base ancestry for `verify-gate` and pull request readiness. |
| `skills/coordinator/scripts/coord_lib/wave_gate.py` | Runs `verify-wave` on the combined code. For multi-ticket `together` waves, records a joint review of the base or preview tip only after proving each ticket landed there. The receipt in `runtime/wave_receipts.jsonl` pins the reviewed commit and remains valid through later disjoint changes. |
| `skills/coordinator/scripts/coord_lib/wave_review_ledger.py` | Appends commit-pinned wave review comments, approvals and fix requests to `runtime/wave_reviews.jsonl` under a file lock, works out each wave's review state (`AWAITING_WAVE_REVIEW`, `FIXES_REQUESTED`, `APPROVED`, `STALE_HEAD`), and forwards deferred nits to `append-nits`. |
| `skills/coordinator/scripts/coord_lib/wave_review.py` | Runs `wave-review`: an offline, deterministic review payload for a wave or pull request branch with strict Focus Code risk tiers, 4-bucket `line_breakdown`, optional `wave_brief.json` loading, `AGENT_UNIT:` headers, ticket lineage, the `AC1..ACk` checklist, `by_risk` / `by_ticket` / `virtual_files` groupings, and context cards. |
| `skills/coordinator/scripts/coord_lib/reviews.py` | Inspects bot pull request diffs and state concerns, runs optional trial checks, and runs `assess-bot-pr` and `resolve-thread`. |
| `skills/coordinator/scripts/coord_lib/ready_watch.py` | Checks whether a draft pull request is ready, promotes it, polls GitHub over REST, and runs `promote-ready`, `watch`, `transition`, and `board`. |
| `skills/coordinator/scripts/coord_lib/reading_guide.py` | Builds human-friendly reviewer reading guides (product-code vs test/docs split, grouped file order, optional `### Review notes` parsing, post-approval diffs, quieter missing-test checks, acceptance-check wording, cleaned prior findings, and past human-review misses) and runs `reading-guide`. |
| `skills/coordinator/scripts/coord_lib/risk_band.py` | Evaluates each pull request's fixed-threshold risk band (`Low`, `Medium`, `High`, or `Unknown`) with plain-English reasons and persists Ready-time records in `runtime/risk_bands.jsonl`. |
| `skills/coordinator/scripts/coord_lib/escapes.py` | Detects, records, reclassifies, and resolves post-review human escapes for `record-escape` and `escapes`. |
| `skills/coordinator/scripts/coord_lib/ci_failures.py` | Captures, classifies, and resolves failing pull request CI checks for `record-ci-failure` and `ci-failures`. |
| `skills/coordinator/scripts/coord_lib/scorecard_ops.py` | Runs `operator-action`, `label-areas`, `scorecard`, `pitfalls`, and `audit-project-data`, and checks scoped-gate blind spots. |
| `skills/coordinator/scripts/coord_lib/models.py` | Reads live model quota pools, selects cross-family reviewers, tracks local workers, and runs `models`, `register-worker`, and `spawn-reviewer`. |
| `skills/coordinator/scripts/*_workflow.py` | Optional `run_workflow` scripts for Gate 1 Plan-of-3 and UI Prototype-of-3 exploration. |
| `skills/coordinator/templates/` | Starter `coordinator.example.json` and `review-pitfalls.starter.md` used by `coord_cli.py init`. |
| `sidecars/board/sidecar.json` | Sidecar manifest (`v0.6.2`) registering AuxPane (`/`) and Sidebar (`/dashboard`) views with `restart_policy: "always"`. |
| `sidecars/board/main.mjs` | Node.js entry point for the board: starts the server or runs the Scorecard, project-data check, and self-test commands, and re-exports the moved board modules for callers and tests. |
| `sidecars/board/lib/runtime.mjs` | Reads the plugin version, checks for on-disk plugin updates, finds runtime folders, and loads or saves operator state and warnings. |
| `sidecars/board/lib/models.mjs` | Groups model names by family, reads five-hour and weekly quota windows, and works out cross-family reserve status. |
| `sidecars/board/lib/discovery.mjs` | Finds Git repositories and remote addresses, reads worker transcripts, and lists and selects live or archived swarms. |
| `sidecars/board/lib/pollers.mjs` | Runs background `coord_cli.py` and quota polls and keeps the GitHub issue and pull request caches on disk. |
| `sidecars/board/lib/gates.mjs` | Works out each ticket's gate, area labels, sub-phases, and bounce state from board messages, recorded events, worktrees, and pull requests. |
| `sidecars/board/lib/up_next.mjs` | Builds the Gate 0 Up Next queue, wave lane limits, and the Gate 5 human review summary. |
| `sidecars/board/lib/risk_band.mjs` | Reads `runtime/risk_bands.jsonl`, resolves each card's latest band and each merged pull request's initial Ready-time band, and computes Scorecard calibration. |
| `sidecars/board/lib/scorecard_metrics.mjs` | Reads recorded transitions, archives, gate receipts, human escapes, and CI failures to compute step times, review counts, token totals, and gate-order checks. |
| `sidecars/board/lib/scorecard_insights.mjs` | Groups repeat-bounce patterns, checks `review-pitfalls.md` against its size limit, and ranks the Scorecard action brief cards. |
| `sidecars/board/lib/scorecard.mjs` | Combines history rows, reviews, escapes, CI failures, and token use into the Scorecard answer. |
| `sidecars/board/lib/gate_durations.mjs` | Builds the Scorecard's gate run-time summary, per-ticket medians and trend from passing `verify-gate` receipts. |
| `sidecars/board/lib/project_audit.mjs` | Runs read-only checks for stray history rows, dismissed banners, and Scorecard marks in a project's saved files. |
| `sidecars/board/lib/project_audit_remove.mjs` | Checks for running boards or live swarms, writes verified backup copies, and removes audited items while leaving kept lines byte-for-byte unchanged. |
| `sidecars/board/lib/workstreams.mjs` | Maps workstream lanes, finds ticket worktrees, parses the gate queue, reads escalation messages, and indexes board messages by ticket. |
| `sidecars/board/lib/ledger.mjs` | Holds `LedgerStore` for `board_ledger.jsonl`, converts older history files, and keeps the highest recorded counts per ticket. |
| `sidecars/board/lib/state.mjs` | Builds and caches the full board snapshot, checks state rules, and starts background scoped-gate checks. |
| `sidecars/board/lib/wave_receipts.mjs` | Reads the latest `verify-wave` receipt for the board state and header pill. |
| `sidecars/board/lib/card_activity.mjs` | Works out each card's activity state (needs you, active, running checks, queued, blocked or parked), its one-line reason and the blocker it waits on, for the card strip, the Peek Drawer and the header filter. |
| `sidecars/board/lib/actions.mjs` | Sends operator button actions and directives to the active swarm or local board and records Scorecard improvement actions. |
| `sidecars/board/lib/settings.mjs` | Reads, validates, and atomically writes `coordinator.json` and `coordinator.local.json` settings for the board Settings panel. |
| `sidecars/board/lib/wave_review.mjs` | Serves `/api/wave-review` from the cached `coord_cli.py wave-review --json` answer plus diffs, fix-only diffs, interdiff, `availableHeads` review targets, and the verification strip, and records comments, approvals and fix requests through the review ledger, refusing them on a view-only board. |
| `sidecars/board/lib/server.mjs` | Serves the board pages and JSON endpoints, puts the stylesheets and page scripts inside the HTML page, and runs the Scorecard and audit commands. |
| `sidecars/board/{index.html,styles.css,wave_review.css}` | Page layout and adaptive theme styles for the six-gate pipeline, Up Next strip, review queue, ticket drawer, cleanup modal, Scorecard, and Wave Review V2 tab. |
| `sidecars/board/ui/helpers.js` | Shared page state, text escaping, link helpers, tooltips, host bridge calls, action requests, and the compact quota and daemon strip. |
| `sidecars/board/ui/header.js` | Swarm selector, update and data-warning banners, project-data cleanup modal, and header rendering. |
| `sidecars/board/ui/pipeline.js` | Gate 0 Up Next strip, Gate 5 review queue, ticket cards, and the six-gate Kanban columns. |
| `sidecars/board/ui/scorecard.js` | Scorecard summary tiles, breakdown tables, bottleneck panels, action brief, and action buttons. |
| `sidecars/board/ui/settings.js` | Settings panel UI for viewing and editing project and machine-local settings in place without losing input focus on poll refreshes. |
| `sidecars/board/ui/drawer.js` | Slide-over ticket inspector drawer and plugin version footer text. |
| `sidecars/board/ui/wave_review.js` | Wave Review V2 tab: Focus Mode sticky bar, smart `Head` dropdown and mode-aware PR preview bar, Executive Wave Brief with 4-bucket `line_breakdown`, 4-step guided walkthrough (`Try the Solution`, `Focus Code` with `Mark Reviewed`, `Virtual File Chapters`, `Tests & Automated Proof`), changes since the last review, inline comments, and the approve, fix and nit actions. |
| `sidecars/board/app.js` | Connects top-bar controls, polls `/api/state` and `/api/scorecard`, runs the one-second stage clocks, and listens for workspace changes. |
| `sidecars/board/demo_fixtures.mjs` | Deterministic sample pipeline, ledger, and escape fixtures for `?demo=1` Showcase Mode. |
| `docs/architecture.html` | Self-contained offline SVG architecture diagram with inline CSS and interactive filter lenses. |
| `scripts/oss_hygiene.py` | License header, required disclaimer, binary-artifact, and leak verification gate. |
| `scripts/build_tarball.py` | Builds `dist/swarm-coordinator-v<version>-<commit>.tar.gz` from one commit and stamps the short commit id into it as `BUILD_COMMIT`, which the version line falls back to outside a git checkout. |

### 3.2 Files in your project

`coord_cli.py init` creates `.agents/coordinator/` in your repository. It also writes ignore rules for the files that belong to one machine: `coordinator.local.json`, `runtime/` and `nit-backlog.md`. A few other commands repair those rules if they go missing.

| File Path | Format and Concurrency | Purpose |
| :--- | :--- | :--- |
| `<repo>/.agents/coordinator/coordinator.json` | Committed JSON | Shared repository defaults (`backlog_source`, `delivery_mode`, `base_branch`, `gate_command`, `scoped_gates`, `path_gates`, `max_parallel_gates`, `max_wave_lanes`, `gate_timeout_seconds`, `settle_seconds`, globs, reviewers, bot logins). Loaded from the main checkout (`settings_files`), whereas `gate_command` executes inside the worktree. |
| `<repo>/.agents/coordinator/coordinator.local.json` | Gitignored JSON | Machine-local overrides (`gh_cli`, `max_parallel_gates`, `settle_seconds: 0`, `dry_run`, `auto_merge`, `cross_family_review`, `default_reviewers`). |
| `<repo>/.agents/coordinator/tickets/*.md` | Committed Markdown | Optional local ticket specs (`# NN: Title`, `**Status:**` or YAML frontmatter `status:`, `**Blocked by:**`, `**Labels:**`). |
| `<repo>/AGENTS.md` | Committed Markdown | Created by `init --profile agent-optimized` when missing (from `templates/AGENTS.starter.md`); lists auto-discovery paths, unit rules, and the shared runtime state contract. |
| `<repo>/.agents/coordinator/review-pitfalls.md` | Committed Markdown | Global and `[area:<slug>]` review lessons loaded prior to coding and auditing. |
| `<repo>/.agents/coordinator/nit-backlog.md` | Gitignored Markdown | Local sink for `coord_cli.py append-nits` when no GitHub nit-collector issue is configured. |
| `<repo>/.agents/coordinator/runtime/transitions.jsonl` | `fcntl.flock` JSONL | Active monotonic `seq` log of 21 schema-validated single-ticket gate transition types. |
| `<repo>/.agents/coordinator/runtime/board.jsonl` | `fcntl.flock` JSONL | Active local fallback message board when native `swarm` is not used. |
| `<repo>/.agents/coordinator/runtime/gate_queue.json` | `fcntl.flock` JSON | Crash-safe FIFO slot queue (`queued` / `running`) bounding concurrent `verify-gate` runs with dead-PID pruning. |
| `<repo>/.agents/coordinator/runtime/gate_receipts.jsonl` | `fcntl.flock` JSONL | SHA-pinned `verify-gate` timing and pass/fail receipts checked by worktree `.installed_v2` `pre-push` hooks. |
| `<repo>/.agents/coordinator/runtime/wave_receipts.jsonl` | `fcntl.flock` JSONL | SHA-pinned `verify-wave` pass/fail receipts for combined wave branches (`preview/wave-<N>`); the board header shows the latest row. |
| `<repo>/.agents/coordinator/runtime/wave_reviews.jsonl` | `fcntl.flock` JSONL | Human wave review ledger written by `wave-review --comment`, `--approve` and `--request-fixes` (`seq`, `ts`, `wave`, `action`, `head_ref`, `head_sha`, plus the comment, reviewer or summary fields). `--status` replays it; an approval whose `head_sha` no longer matches `preview/wave-<N>` reads as `STALE_HEAD`. Where `fcntl` is missing, `msvcrt.locking` and a process lock are used instead. |
| `<repo>/.agents/coordinator/runtime/wave_brief.json` | Optional JSON | Agent-written wave summary (`head_sha`, `wave`, `executive_summary`, `human_judgment_callouts`, `preview_walkthrough`, `file_summaries`) loaded by `wave-review` only when `head_sha` matches the reviewed commit. |
| `<repo>/.agents/coordinator/runtime/ci_failures.jsonl` | `fcntl.flock` JSONL | Auto-ingested Draft and Ready CI check failures classified by root-cause kind and repeat count. |
| `<repo>/.agents/coordinator/runtime/archive.jsonl` | `fcntl.flock` JSONL | Compacted `MERGED` transition and board records aged past `merged_retention_hours`, read by the sidecar for `expiredMergedCount`, Gate 0 suppression, and `LedgerStore` backfill. |
| `<repo>/.agents/coordinator/runtime/members.json` | JSON roster | Local worker roster populated by `register-worker` and `spawn-reviewer` so local boards track worker models and conversation IDs. |
| `<repo>/.agents/coordinator/runtime/human_escapes.jsonl` | `fcntl.flock` JSONL | Deduplicated `(repo_slug, pr)` records of post-Gate-4 human review change requests. An escape or follow-up record names the commit that decided it (`fix_commit`, `fix_commit_at`, `fix_commit_checked`) and the adversarial approval on record before the review (`agent_approval`), so it can be checked without the code host. |
| `<repo>/.agents/coordinator/runtime/escape_sweep.json` | Atomic JSON | Written by a finished `escapes --reclassify --all-merged`, also when it adds nothing, and by `init` for a project with no merged pull requests on record. The file from `init` counts only while no merge on record is older than it. Until it exists, the Scorecard shows no escape rate for a project with merged pull requests. |
| `<repo>/.agents/coordinator/runtime/watch_state.json` | Atomic JSON | Per-PR REST fingerprints persisted across `coord_cli.py watch` restarts so offline changes are reported. |
| `<repo>/.agents/coordinator/runtime/board_ledger.jsonl` | Atomic JSONL, one row per ticket | Board history: the ticket outcome rows behind the Scorecard, with monotonic high-water marks and active vs human-wait durations. A first line names the format. Every save writes a temporary file and renames it. Read by the board and by `coord_cli.py scorecard`. |
| `<repo>/.agents/coordinator/runtime/operator_state.json` | Atomic JSON | Persisted UI state (paused tickets, dismissed escalations, and `scorecardActions` records with their state and baseline measure), per project. Read by the board and by `coord_cli.py scorecard`. `coord_cli.py operator-action` updates action records under a lock file; the board reads the file again before each save and keeps the newer record of each action. |
| `<repo>/.agents/coordinator/runtime/risk_bands.jsonl` | `fcntl.flock` JSONL | Ready-time pull request risk band evaluations (`pr`, `issue`, `repo_slug`, `head_oid`, `band`, `reasons`, `missing_inputs`, `ts`, `is_initial_ready`). First Ready evaluation sets `is_initial_ready: true` for Scorecard calibration; later commit updates append `is_initial_ready: false` for the board card. |
| `<repo>/.agents/coordinator/runtime/telemetry.jsonl` | Non-blocking `fcntl.flock` JSONL | Bounded operational telemetry log (2 MiB active file, up to 3 rotated backups) paired with `telemetry_state.json` (last 512 `idempotency_key` values). Never read by any gate or merge check. |

### 3.3 What the records look like

Every file under `runtime/` is one of two kinds. Either it holds one JSON record per line, or it is a single JSON object that is replaced whole on each save.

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

Two rules hold for the board's own two files, the board history and the operator state:

- Reading never creates `operator_state.json`. The file is written when the project has something of its own to save.
- Both files are written only in a project that has been set up, meaning a folder with `.agents/coordinator`. Anywhere else they stay in memory, and a warning says so.

The board can also show a notice, for example when it has converted a file. A notice is one short line, with anything longer under a details toggle. It stays until you close it or the board restarts. A close is kept in memory only.

### 3.4 Settings

Settings are read in three layers. The built-in defaults come first. `coordinator.json`, which you commit, goes on top. `coordinator.local.json`, which Git ignores, goes on top of that. One setting, `bot_logins`, is added up across the layers and not replaced.

Tickets and delivery:

| Setting | Default | What it does |
| :--- | :--- | :--- |
| `backlog_source` | `"auto"` | Where tickets come from: `"github"`, `"local"`, `"command"` or `"auto"`. With `"auto"`, a `backlog_command` wins; otherwise a ticket folder with files in it wins; otherwise GitHub. |
| `tickets_dir` | `".agents/coordinator/tickets"` | The folder of Markdown tickets. A path from the repository root, a full path, or one that starts with `~`. |
| `backlog_command` | `null` | A command that prints tickets from another tracker as JSON. Each ticket has `number`, `title`, `state`, `url`, `labels` and `blocked_by`. |
| `delivery_mode` | `"github_pr"` | `"github_pr"` makes a draft pull request, marks it ready and squash-merges it. `"local_branch"` builds a tested branch named `feat/<N>-<slug>` on disk and merges or holds it. `"wave_preview"` builds tested branches the same way, merges a wave of them onto `preview/wave-<N>`, runs `verify-wave` once, and lands the wave as one batch pull request. |
| `workflow_profile` | `"traditional"` | `"traditional"` or `"agent_optimized"`. Selects **Risk Hunks** vs **Virtual File** in Wave Review. `init --profile agent-optimized` writes `"agent_optimized"`, `"delivery_mode": "wave_preview"`, `"review_surface": "coordinator_ui"`, `"gate_budget_seconds": 60`, `"gate_budget_mode": "fail"`, `"max_unit_lines": 300`, `"forbid_barrel_files": true`, `"require_agent_unit_headers": true`, and `"auto_merge": false` while leaving `protected_wiring_files` at its default `[]` until populated. |
| `review_surface` | `"github"` | `"github"` for pull request reviews on GitHub, or `"coordinator_ui"` to pause combined waves at `AWAITING_WAVE_REVIEW` for review in the board's **Wave Review** tab. |
| `wave_preview_url` | `null` | Optional `http://` or `https://` URL template (replacing `{wave}` with the wave number) rendered as the **Open live preview** link in Step 1 of Wave Review. |
| `guided_review_url` | `null` | Optional `http://` or `https://` base URL of the standalone Guided PR Review web app (`<url>/review/<owner>/<repo>/pull/<pr>`). Used by `reading-guide --post`, `promote-ready`, and the board's **Wave Review** tab. |
| `guided_review_enabled` | `true` | Set to `false` to disable publishing the **Open Guided Review** PR comment and portable `review-bundle.json` without removing `guided_review_url`. |
| `base_branch` | `"main"` | The branch work is merged into. `init` finds it. When unset or empty, `"main"` is used. |
| `ready_labels` | `[]` | Labels a GitHub issue must carry to be dispatched. Letter case does not matter. An open issue with none of them is listed as `not_ready`. This test comes after the epic, human-only, teammate and open pull request tests, and ahead of the blocked test. Empty turns it off. Local and command sources ignore it. `init` writes `["ready-for-agent"]` for a new project unless the code host says the repository is private. It never changes a project that already has a settings file. If the setting is empty and the repository is public, or the code host gives no answer in 10 seconds, `backlog` and `init` print a warning. |
| `human_only_labels` | `["ready-for-human", "human-only"]` | An issue with one of these labels is held for a person. |
| `human_review_labels` | `["needs-human-review"]` | Labels (matched ignoring case) on a PR or any closing issue that hold merging for human review even when `auto_merge` is `true` (`WAITING_HUMAN_REVIEW` on GitHub PRs, or `AWAITING_WAVE_REVIEW` on `wave_preview` + `coordinator_ui` batch PRs). Clears when the label is removed from the PR and all closing issues, when a trusted non-author human approves the head commit on GitHub, or when Wave Review marks the head commit `APPROVED`. Unreadable labels fail closed as `WAITING_COMPLETE_DATA (labels)` (`LABELS_UNKNOWN` in `promote-ready`), and a trusted reviewer's latest `CHANGES_REQUESTED` review always blocks `READY_TO_MERGE`. |
| `epic_labels` | `["epic", "nit-collector"]` | An issue with one of these labels is a tracker, not work to dispatch. |
| `tracker_issue_numbers` | `[]` | Issue numbers that are standing trackers. They never become cards. |
| `nit_collector_issues` | `{"default": null}` | GitHub issue numbers, by area, that receive the small points set aside by `append-nits`. |

Local checks:

| Setting | Default | What it does |
| :--- | :--- | :--- |
| `gate_command` | found by `init` | The command `verify-gate` runs inside a worktree. |
| `gate_timeout_seconds` | `900` | How long one check command may run. At the limit `verify-gate` stops the command and everything it started, fails, and writes a failed receipt marked `timed_out`. `--timeout-seconds` overrides it. |
| `gate_budget_seconds` | `null` | A wall-clock budget for one `verify-gate` run (a number of at least 1). A longer run reports `budget_exceeded: true`. Any other value makes `verify-gate` refuse before it runs. |
| `gate_budget_mode` | `"warn"` | `"warn"` only reports an over-budget run; `"fail"` also fails the gate and writes a failed receipt marked `failure: "over budget"`. Blank means `"warn"`. |
| `wave_gate_command` | `null` | The command `verify-wave` runs on a combined wave branch. `null` makes `verify-wave` a no-op that answers `{"skipped": true}`; a blank or non-string value is refused. |
| `protected_wiring_files` | `[]` | Repo-relative paths or globs that `verify-gate` protects from normal feature edits unless `--allow-wiring-edit` is passed. Starts as `[]` even after `init --profile agent-optimized` until you add your wiring files. |
| `max_unit_lines` | `null` | Positive integer line cap per changed or added production source file (`300` in the `agent_optimized` preset; `null` disables it). Warns or fails `verify-gate` according to `gate_budget_mode`. |
| `forbid_barrel_files` | `false` | When `true`, `verify-gate` refuses new or renamed `index.ts` or `index.tsx` files regardless of their contents, and refuses `__init__.py` files that import symbols or define `__all__`. |
| `require_agent_unit_headers` | `false` | When `true`, `verify-gate` requires every new non-empty production source file to start with `AGENT_UNIT:` on line 1 (or line 2 after `#!`). |
| `semantic_graph_path` | `".agent/graph.json"` | Optional path to a Turn-1 code graph file (auto-falls back to `.agent/graph.index.json` when sharded). Supports both pretty-printed and `--compact` one-line-per-node JSON. A committed generated graph file conflicts across parallel branches; generate it on demand or regenerate it at merge. |
| `semantic_graph_check_cmd` | `null` | Optional command run by `verify-wave` before `wave_gate_command` to confirm the checked-in code graph is up to date. |
| `capsule_test_cmd` | `null` | Optional fast per-capsule test command surfaced by `info --json` for Gate B/C red-green iterations before full `verify-gate`. |
| `code_graph_backend` | `"auto"` | Code graph backend selector: `"auto"` (activates SpannerCG when `spannercg.json` or `spannercg_repo_id` is present), `"static"` (static graph only), or `"spannercg"`. |
| `spannercg_repo_id` | `null` | Optional SpannerCG repository ID overriding the value in `spannercg.json`. |
| `spannercg_affected_tests` | `false` | When `true` and `spannercg` is on `PATH`, `verify-gate` runs `spannercg affected` (10s limit) and passes repo-relative test paths via `COORD_AFFECTED_TESTS`. |
| `scoped_gates` | `{}` | A map from file patterns to a shorter command. The shorter command runs in place of `gate_command` when every changed file matches one entry. |
| `path_gates` | `{}` | A map from file patterns to an extra command. The extra command also runs when any changed file matches. |
| `max_parallel_gates` | `"auto"` | How many `verify-gate` runs may go at once. `"auto"` picks 1 to 8 from the machine's CPUs and memory. A number here, `--max-parallel-gates` or `COORD_MAX_PARALLEL_GATES` overrides it. |
| `max_wave_lanes` | `"auto"` | How many workers a wave should have. `"auto"` picks 2 to 12 from the machine's memory. It is sized apart from the check runs, because workers mostly wait on model calls and CI. A number here or `COORD_MAX_WAVE_LANES` overrides it. `info` reports the result as `host_capacity.recommended_wave_lanes`. |
| `enforce_push_receipts` | `true` | Blocks `git push` from a worker's worktree when the commit has no passing receipt. |
| `test_file_globs` | `tests/**` and others | Which files count as tests when `verify-gate` checks that no test was deleted, and in `reading-guide` bucket counts. |
| `sensitive_paths` | `null` (built-in 7-category defaults) | Glob patterns prioritized first in `reading-guide` (auth/permissions, secrets, migrations, CI workflows, lockfiles, infra config, plus `.agents/coordinator/**`, `.githooks/**`, `scripts/check.sh`, and any repo-relative script path from `gate_command`). `null` or omitted uses the built-in defaults; a non-empty list overrides them; `[]` omits the sensitive-paths section. |
| `generated_file_globs` | `null` (built-in defaults) | Glob patterns for generated files (`**/*.min.js`, `**/*_pb2.py`, and others) grouped in the safe-to-skip bucket of `reading-guide`. |
| `fast_track_globs` | `[!.]*.md`, `docs/**`, `LICENSE`, `.gitignore` | Docs and metadata files. A change to these alone skips Gate 2, and only Gate 2. Coordinator files (`.agents/coordinator/**`) are excluded, and `[!.]*.md` intentionally excludes Markdown under top-level dot-directories (`.agents/`, `.githooks/`, `.github/`). |
| `ci` | `"auto"` | Set to `"none"` for a repository with no CI checks. `"ci_required": false` does the same. A pull request with no checks then skips the wait for CI and the settle wait. The receipt from `verify-gate` stands in for CI, and a ready pull request with no receipt shows `WAITING_LOCAL_GATE`. |
| `ignored_check_names` | `[]` | CI checks that do not block. `prs` leaves them out of the result. |

Review and merge:

| Setting | Default | What it does |
| :--- | :--- | :--- |
| `cross_family_review` | `true` | Sends the Gate 2 and Gate 4 reviews to a different model family, when that family has enough quota. The Cross-Model switch on the board changes it. |
| `min_cross_family_quota_pct` | `15` | The share of quota, from 0 to 100, a family must have left. Below it, no new developer starts on that family, and reviews fall back to the same family. |
| `quota_fallback_models` | `[]` | Optional priority list of fallback model IDs, labels, quota pools, or vendor families in `coordinator.local.json` used when a primary quota bucket drops below `quota_threshold_pct`. |
| `quota_threshold_pct` | `null` | Optional integer `1..100` threshold for `quota_fallback_models` (defaults to `min_cross_family_quota_pct` when unset). |
| `model_tiers` | `{}` | Optional 3-tier routing map with `"mechanical"`, `"standard"`, and `"frontier"` priority lists queried by `coord_cli.py models --role <role> --risk <low\|standard\|high>`. Omitted keys preserve default routing. |
| `settle_seconds` | `300` | How long to wait after CI finishes, so that review bots can post. `0` means no wait. |
| `default_reviewers` | `[]` | People to ask for review at Gate 5. If the list is empty and GitHub asks for no approval, a clean, settled pull request waits at `READY_FOR_MANUAL_MERGE` by default, or moves to `READY_TO_MERGE` when `auto_merge` is `true`. |
| `auto_merge` | `false` | Default `false`: a pull request that is ready waits at `READY_FOR_MANUAL_MERGE` for you to merge it. Set to `true` in `coordinator.json` or `coordinator.local.json` to merge clean, settled pull requests automatically. |
| `dry_run` | `false` | Holds a pull request ahead of the request to reviewers (`DRY_RUN_NO_REVIEWER_PING`) and ahead of the merge (`DRY_RUN_HOLD`). Holds merges of local branches too. |
| `shared_contract_patterns` | lock files and schemas | Files many tickets share. Pull requests that touch them merge after the unrelated ones. |
| `merged_retention_hours` | `24` | How long a merged card stays on the board. After that it moves to `runtime/archive.jsonl`. Zero or less turns this off. |

People, tools and worktrees:

| Setting | Default | What it does |
| :--- | :--- | :--- |
| `gh_cli` | `"gh"` | The name or path of the GitHub command-line tool. `COORDINATOR_GH_CLI` overrides it. |
| `project_id` | `null` | The id of a GitHub project board (it starts with `PVT_`), if you want its status column kept in step. |
| `owner_login` | `null` | The maintainer's login. Ready pull requests are assigned to it. An issue assigned to a teammate and not to the owner is left to that teammate. |
| `teammate_logins` | `[]` | Teammates. Their issues and pull requests are left alone. |
| `bot_logins` | `["dependabot[bot]", ...]` | Bot accounts. Used to handle bot threads and dependency pull requests. |
| `worktree_root` | `null` | The folder that holds worktrees. The default is `<repo>/.coord-worktrees`. |
| `worktree_prune_min_age_minutes` | `30` | `worktrees --prune-merged` never removes a worktree younger than this. `--min-age-minutes` overrides it. |
| `protected_resources_note` | a sentence | A reminder put into every worker's brief: do not change production databases, cloud state or release tags unless the operator has agreed in chat. |

## 4. How a ticket moves

### 4.1 The gates

**Gate 0, Up Next.** `coord_cli.py backlog` sorts open tickets into groups:

| Group in the answer | Meaning |
| :--- | :--- |
| `dispatchable_ready` | Ready to dispatch now. |
| `soft_ready` | Waiting only on a ticket whose pull request is open. |
| `bundle_candidates` | Two or three ready tickets that touch the same files and could share one worker. |
| `not_ready` | Open issues with no ready label, when `ready_labels` is set. |
| `blocked` | Waiting on another ticket. |
| `in_flight_pr` | Already has an open pull request. |
| `human_only`, `teammate_lane`, `epics_and_trackers` | Held for a person, left to a teammate, or a tracker issue. |

The command also lists the files that open pull requests have locked, in two lists: files being edited now (`active_edit_files`), and files in a pull request that is only waiting for review (`settled_review_files`). Tickets that were merged and archived are left out, so they do not show up again.

**Gate 1, Scope.** The developer agent works in its own worktree. It lists the acceptance criteria and the files it will change. The gate ends with `PLAN_APPROVED`, or with `FAST_TRACK_APPROVED` for a docs-only change.

**Gate 2, Failing tests.** The developer writes tests that fail and posts `RED_TESTS_READY`. The test reviewer checks them one by one against the acceptance criteria, then posts `TESTS_APPROVED`. A fast-tracked ticket skips this gate.

**Gate 3, Code and local checks.** The developer writes the code and runs `coord_cli.py verify-gate`. The run waits its turn in a queue (`gate_queue.json`). A pass writes a receipt for that commit (`gate_receipts.jsonl`). Then comes `DRAFT_PR_OPEN`. A ticket that builds on a pull request still in review posts `LOCAL_PRE_PR_READY` and waits in Gate 4.

**Gate 4, Independent review.** The code reviewer posts `ADV_CHANGES_NEEDED`, with a cause, or `ADV_REVIEW_CLEAN`. A staged ticket stays here, counted as waiting for a person, until the pull request under it is merged. A ready pull request comes back to this gate if CI fails, a conflict appears, a thread is open, or a commit made after ready has no review.

**Gate 5, Wait and merge.** The pull request manager waits out the settle time, obeys the dry-run and manual-merge settings, and merges what is approved when `auto_merge` is `true` (holding at `READY_FOR_MANUAL_MERGE` by default when `auto_merge` is `false`). On a repository with no required reviewers, a clean, settled pull request moves to `READY_FOR_MANUAL_MERGE` by default, or `READY_TO_MERGE` when `auto_merge` is `true`.

**Gate 6, Merged.** Merged worktrees and old branches are removed. Markdown tickets are set to done. The result is written to the board history. After the retention time the records are moved to `archive.jsonl`.

Review loop caps limit Gate 2 to 3 test-review rounds (warning at round 2, with round 3 as a bounded extension when converging), Draft Gate 4 to 3 adversarial-review rounds (plus 1 bounded extension pass to round 4 when converging), and Ready pull requests to 2 post-Ready bounces.

### 4.2 Recorded events

`coord_cli.py transition` writes each step to `transitions.jsonl` under a file lock. It accepts 21 event names and refuses any other.

| Lifecycle Phase | Allowed `TRANSITION_EVENTS` | Key Payload Fields |
| :--- | :--- | :--- |
| Gate 1 -> Gate 2/3 | `PLAN_APPROVED`, `FAST_TRACK_APPROVED` | `seq`, `ts`, `issue`, `agent` |
| Gate 2 Test Audit | `RED_TESTS_READY`, `TESTS_CHANGES_NEEDED`, `TESTS_APPROVED` | `issue`, `agent`, `reason`; on `TESTS_CHANGES_NEEDED` also `round`, `origin` and the optional `test_category` (`MOCK_DRIFT` \| `MISSING_AC` \| `WEAK_ASSERTION` \| `ASYMMETRY` \| `RACE_CLOCK`) |
| Gate 3 -> Gate 4 | `DRAFT_PR_OPEN`, `LOCAL_PRE_PR_READY`, `ADV_CHANGES_NEEDED`, `ADV_REVIEW_CLEAN` | `issue`, `pr` (parent PR for `LOCAL_PRE_PR_READY`), `head_oid`, `round`, `origin` (`SPEC` \| `PLAN` \| `WEAK_TESTS` \| `INFRA` \| `CODE_BUG`, the first that explains the finding), `reason`, and optional `focus` (up to 3 ranked `{path, line, note}` places on `ADV_REVIEW_CLEAN` / `ADV_CHANGES_NEEDED` via repeatable `--focus`) |
| Bot PR Assessment | `BOT_PR_ASSESSING`, `BOT_PR_APPROVED`, `BOT_PR_CONCERNS` | `issue`, `pr`, `head_oid`, `agent`, `reason` |
| Gate 4 <-> Gate 5 | `TAKEOVER`, `BOUNCE`, `REREVIEW_NEEDED`, `BOUNCE_FIXED` | `issue`, `pr`, `head_oid`, `agent`, `reason`; on `BOUNCE` also `origin` and the optional `trigger` |
| Circuit Breakers & Exit | `LOOP_CAP_REACHED`, `REVIEW_CONFLICT`, `LOOP_RESOLVED`, `MERGED`, `REOPENED` | `issue`, `pr`, `head_oid`, `agent`, `reason` |

### 4.3 How the board decides which gate a card is in

The board looks in three places, in this order. The order is what stops one ticket's messages from moving another ticket's card.

1. **GitHub.** For a ticket with a pull request, the answer of `coord_cli.py prs --json` decides Gates 4 to 6: draft or ready, the review decision, open threads, CI, whether a new review is needed, the settle time left.
2. **Recorded events.** `transitions.jsonl` and `archive.jsonl` decide Gates 1 to 3, staging in Gate 4, the round and bounce counts, loop-limit banners and merges.
3. **Message text.** Older free-text status words are read last, and only in a part of a message that is tagged with the ticket's number or names its pull request.

## 5. The command-line tool

`skills/coordinator/scripts/coord_cli.py` has 33 commands. Every command can print JSON with `--json`. `--version` prints the same version line as the board's footer.

To point a command at a project, use `--repo` or `--repo-dir`. To point it at other settings files, use `--config-file`, or the variables `COORDINATOR_CONFIG_PATH`, `COORDINATOR_LOCAL_CONFIG_PATH` and `COORDINATOR_PITFALLS_PATH`.

| Command | What it does |
| :--- | :--- |
| `init` | Sets up a project: the settings file, the lessons file, the ignore rules and, if asked, a ticket folder. It refuses when `--repo` and `--repo-dir` name different folders. |
| `info` | Prints the settings in force, where tickets come from, the delivery mode, the safety switches and the remote address. |
| `backlog` | Sorts open tickets into groups and lists locked files and bundle candidates. Works for all three ticket sources. |
| `ticket` | Reads one ticket. With `--set-state open`, `in-progress` or `done` it updates a Markdown ticket or a GitHub issue. |
| `prs` | Lists open pull requests with everything Gate 5 needs: CI, the receipt for the head commit, the settle time left, holds, causes of findings, human escapes and file overlaps. It also records CI checks that failed. |
| `promote-ready` | Marks a draft pull request ready, after a full check, and updates its reading-guide comment. See 5.1. |
| `reading-guide` | Builds and optionally posts or updates (`--post`) the deterministic reviewer reading-guide comment on a pull request. |
| `watch` | Waits for a change on GitHub without spending model tokens. See 5.2. |
| `assess-bot-pr` | Checks a pull request from a bot in a separate checkout and records the result. It exits with code 3 and records nothing when the pull request data is incomplete. |
| `models` | Lists real model names with the quota each has left, and picks a reviewer from a different family. |
| `register-worker` | Adds a worker to the local roster, `runtime/members.json`. |
| `spawn-reviewer` | Starts a reviewer in its own session through the host's `agentapi` tool. |
| `verify-gate` | Runs the project's checks for one worktree, including structural rules, test-sleep scanning, and Tier 1 speed budgets. See 5.3. |
| `verify-wave` | Runs `wave_gate_command` once on a combined wave branch (`preview/wave-<N>`) and appends a commit-pinned receipt to `runtime/wave_receipts.jsonl`. See 5.12. |
| `wave-review` | Builds the offline Wave Review V2 JSON payload or records commit-pinned comments, approvals, and fix requests in `runtime/wave_reviews.jsonl`. See 5.12. |
| `check-push-receipt` | Used by the push hook: is there a passing receipt for this commit? |
| `audit-ci-parity` | Compares the local checks with the CI workflow files and reports what CI runs that the local checks do not. |
| `worktrees` | Creates and removes worktrees. See 5.4. |
| `transition` | Records a gate event. See 5.5. |
| `board` | Posts to and reads from the local message board. Can record an event in the same step. Reads can be limited to messages after a point, or to messages that mention a name. |
| `record-escape`, `escapes` | Record and re-check the changes a human sent back after Gate 4. See 5.6. |
| `record-ci-failure`, `ci-failures` | Record CI failures by kind, and track how each was dealt with: a new check, a lesson or an issue. |
| `scorecard` | Prints the Scorecard. See 5.7. |
| `audit-project-data` | Read-only audit of saved project history, dismissed banners, and Scorecard marks with no evidence in the project (`0` clean, `1` items listed, `2` could not read). With `--remove --report-fingerprint <sha256>` (plus optional `--remove-mark` / `--remove-lane`), removes listed items after copying and hash-checking each modified file (`0` done, `2` refused). |
| `label-areas` | Proposes `area:` labels for tickets that have none, from their file paths and titles. `--apply` adds them. |
| `pitfalls` | Reads the lessons file, for all areas or one. `--audit` reports its size against the budget of 35 bullets and 12 KiB. |
| `append-nits` | Adds small points to the collector issue on GitHub, or to `nit-backlog.md` when there is none. |
| `operator-action` | Updates the record of an action taken from the Scorecard. |
| `sync-board`, `set-status` | Keep a GitHub project board's status column in step. |
| `resolve-thread` | Resolves a review thread from a bot once the fix is confirmed. |

### 5.1 Marking a pull request ready

`promote-ready` marks a draft ready and records `TAKEOVER`. It does so only when all of this holds for the head commit:

- it has a passing receipt from `verify-gate`;
- it has an approval from the code reviewer, with no new review pending;
- CI is fully green;
- no review thread is open.

It also refuses when:

- a bot left findings in a review summary;
- there is a merge conflict;
- a person asked for changes and there is no later commit or reply;
- the base branch is not the project's `base_branch` (`BASE_NOT_MAIN`), or could not be read (`BASE_BRANCH_UNKNOWN`);
- the limit on fix rounds is reached;
- the code host has not yet worked out whether the pull request can be merged;
- the pull request data could not be read in full.

When it refuses, it exits with an error, names each blocker, and changes nothing. `transition --event TAKEOVER` and `board --post --event TAKEOVER` run the same check. `--force` skips the check; it needs `--reason`, and the record is marked as forced. When the code host has not worked out mergeability yet, these commands ask again for about 10 seconds. `prs` never waits.

### 5.2 Waiting for GitHub

`watch` asks GitHub over its REST interface, with requests that cost nothing when nothing changed. It returns in one of four cases: an open pull request changed, a settle wait ended, there are no open pull requests, or the time given with `--max-wait` ran out. It keeps what it last saw in `runtime/watch_state.json`, so after a restart it reports what it missed.

### 5.3 Running the local checks

`verify-gate` does these things:

- It takes a place in the queue, `gate_queue.json`, and waits for a free slot.
- It gives the run a share of the CPUs by setting the worker counts for common test runners (`PYTEST_XDIST_AUTO_NUM_WORKERS`, `VITEST_MAX_THREADS`).
- It picks the command: a `scoped_gates` entry if every changed file matches one, otherwise `gate_command`. It adds any `path_gates` commands that apply.
- It checks structural rules (`coord_lib/workflow_profiles.py`, `check_structure`) before the command runs: `protected_wiring_files` edits fail unless `--allow-wiring-edit` is passed; new or renamed `index.ts` or `index.tsx` files (regardless of contents) and `__init__.py` files importing symbols or defining `__all__` fail when `forbid_barrel_files` is `true`; new non-empty production source files fail when `require_agent_unit_headers` is `true` and lack `AGENT_UNIT:` on line 1 (or line 2 after `#!`); and production source files exceeding `max_unit_lines` fail when `gate_budget_mode` is `"fail"` (or warn when `"warn"`). Test files, `generated_file_globs`, coordinator paths, and non-source files are exempt from unit line and header checks. Invalid structural settings refuse the gate with `invalid_setting`.
- It scans the change for secrets in tests, risky workflow edits, and wall-clock sleep calls (`time.sleep`, `asyncio.sleep`, `Thread.sleep` other than `sleep(0)`) added to test files unless `--allow-test-sleep` is passed (`coord_lib/gate_settings.py`).
- It stops the command, and everything the command started, at `gate_timeout_seconds`, and checks elapsed duration against `gate_budget_seconds` (`budget_exceeded: true` warns by default, or fails the gate when `gate_budget_mode` is `"fail"`).
- It writes a receipt for the commit to `gate_receipts.jsonl`, pass or fail.
- It reports which settings files it used. Settings are read from the main checkout. The check command runs in the worktree.

### 5.4 Worktrees

`worktrees --create <N> <slug>` makes a worktree for a ticket. It turns on two Git options that make conflicts easier to resolve (`zdiff3` conflict markers and `rerere`), and installs a push hook that asks for a passing receipt.

Listed, each worktree gets one of six labels: `SAFE_TO_REMOVE`, `HOLD_DIRTY`, `HOLD_UNMERGED`, `KEEP_NO_COMMITS`, `KEEP_TOO_NEW` or `HOLD_PR_LIST_UNKNOWN`.

`--prune-merged` runs `git worktree remove` to delete merged worktrees and their local branches, which also deletes untracked `.gitignore`d files (such as `.env`) inside merged worktree directories by design. It never removes a worktree that has no commits past its base, has uncommitted files, or is younger than `worktree_prune_min_age_minutes`. It removes nothing at all when the open pull requests cannot be listed.

### 5.5 Recording events

`transition` adds a line to `transitions.jsonl` under a file lock. With `--post` it writes the board message in the same step. It also moves merged tickets that are past the retention time into `archive.jsonl`.

Three events send work back: `TESTS_CHANGES_NEEDED`, `ADV_CHANGES_NEEDED` and `BOUNCE`. Each is refused without `--origin` and a `--reason` that names the finding. The two review events also need `--round`.

`ADV_REVIEW_CLEAN` and `ADV_CHANGES_NEEDED` also accept an optional repeatable `--focus "path:line: what to check"` flag (up to 3 items, also supported on `board --post --event`) stored as `focus` on the row. Paths must be repo-relative (rejecting leading `/`, `\`, `~`, drive letters, URI schemes, control characters, and `..` traversal while preserving leading-dot repo paths such as `.github/...`), line numbers must be positive integers, and note text is cleaned and length-capped.

The reason is checked by its shape. It needs at least four different words, or three when one of them names a file, a number or an identifier. The tool's own labels do not count, and neither does a round label at the start.

When a new event breaks one of the four gate-order rules against prior events on record for the ticket or its bundled pull request (excluding `BOT_PR_*` pull requests), `transition` prints a warning to `stderr` and includes `order_warnings` in `--json` output while still recording the event and exiting `0`.

### 5.6 Human escapes

A human escape is a change that a person sent back after the agents had approved it. The records are in `human_escapes.jsonl`, one for each pull request.

What counts:

- A review that asks for changes is an escape.
- Feedback followed by a new commit is an escape.
- An approval is not. A commit after an approval is a follow-up.
- A following commit is one on the pull request's own line of history that is not a merge. Commits that a merge brought in are left out when the answer from the code host gives the parent ids, and counted when it does not.
- A review by the pull request's own author, who is the project owner, whose first line says "ready to merge" and that asks for no work, is an approval.
- On a project where workers post under the owner's login, the owner's feedback counts only when it is a review with text or the first comment of an inline thread. This is detected when the pull request was opened under that login; `workers_post_as_owner` overrides it.

`escapes --reclassify` re-checks every stored record and prints the rate with its sample size. Options: `--dry-run`, `--offline`, `--all-merged` and `--leave-unhandled`. With `--all-merged` it also adds records for merged pull requests that have none.

How the sweep copes with errors:

- It tries a failed read three times.
- It tells a pull request that no longer exists (`missing_prs`) from one it could not read (`unreadable_prs`).
- It stops asking after three unread pull requests in a row (`gave_up`).
- A real run that leaves any unread saves the rest and exits with code 3. A second run finishes the job.
- A sweep that read every merged pull request writes `escape_sweep.json`. A dry run says what it would add and saves nothing.

`escapes --mark-distilled <PR> --cause code|process` and `escapes --set-cause <PR> --cause ...` store a cause on a record.

### 5.7 The Scorecard on the command line

`scorecard [--window all|last20] [--json] [--full]` prints the same Scorecard the board shows. It runs the board's own code, so it needs `node` and the whole plugin folder. It reads the same two files as the board: `board_ledger.jsonl` and `operator_state.json`.

- By default long lists are cut down, and every item that asks for action is kept. `--full` gives every item.
- `dataWarnings` names files that could not be read, were over their read limit, or could not be saved.
- The answer starts with `operatorBrief`: up to five ranked cards. Each has the evidence, the action, the expected effect, and why not the alternative.
- Every listed item has a recommendation (`rec`) with a verdict, a reason and an action key. `recommendationSummary` counts the verdicts for each panel.
- Repeat-pattern groups (`pitfallCandidates`) join pull requests that share the same bounce cause (`origin`) either by changed files (`>= 50%` of the smaller pull request's changed files, regardless of area) or by distinctive finding words (`>= 2` words and `>= 1/3` of the shorter finding) within the same area. Groups spanning multiple areas record all member areas (`areas`), pick the member `area:*` label matching most shared files or fall back to `area:global` when shared files do not decide, and include `areaSource` and `areaProvenance`. When a group is formed by shared files, its Needs Analysis prompt lists the shared files and asks for a fast script or lint check first (noting that a check needs no area tag) before a written `[area:<slug>]` rule.
- Forced Ready checks (`TAKEOVER` records with `forced: true`, vs checked records without it) are counted per pull request and listed with pull request, time and reason; human escape rates for forced and checked pull requests are shown apart once each group reaches 5 merged pull requests, alongside merged pull requests with no Ready record so the counts add up to the window totals.
- Gate event order (`kpis.gateOrder` and `gateOrderViolations`) checks each non-bot merged unit (single ticket or bundled pull request, counted once) in the chosen window against the four gate-order rules: `PLAN_APPROVED` or `FAST_TRACK_APPROVED` first; `TESTS_APPROVED` ahead of `DRAFT_PR_OPEN` and `LOCAL_PRE_PR_READY` unless fast-tracked; `ADV_REVIEW_CLEAN` ahead of `TAKEOVER` unless forced; and `MERGED` last unless `REOPENED` follows it. Merged units with zero transition events are counted apart as `noRecordUnits` (`"no record"`).
- The Cross-Family Pairing Matrix (`byModelPairing`) includes only tickets that went through Gate 4 adversarial review (by recorded `ADV_*` / `REREVIEW_NEEDED` transitions or Gate 4 review sample with a known reviewer on the transition-records path, or non-fast-tracked rows with a known reviewer or `advRounds > 0` on the no-transitions fallback path), keeping unmapped reviewed pairs such as `Gemini → Unknown` visible while leaving unreviewed hand-written and fast-tracked pull requests out.

### 5.8 Merge order and avoiding conflicts

For each pull request at Gate 5, `prs` works out four things.

**Has CI settled?** `ci_settled_5m` is true when every check that counts has passed and `settle_seconds` have gone by since the last one finished.

**Is the approval still good after a merge from the main branch?** `pure_main_merge_since_adv_lgtm` compares the approved commit with the head commit after the main branch is merged in. If that merge was automatic, with no conflict and no hand edits, no new review is needed. A merge with hand edits needs a review of the difference. The comparison needs Git 2.38 or newer. Older Git prints a warning, and a review of the difference is needed.

**Is a trial merge needed?** `needs_trial_merge_gate` is false when the head already contains the main branch, or when the pull request touches no file changed on the main branch since it split off.

**In what order?** Ready pull requests are merged in one pass using leaf-first `gh pr merge --squash`. Unrelated ones go first. Ones that touch shared files go second. Ones that overlap another open pull request go last. Each merge is pinned to the head commit that was checked. Depth-1 stacked branches stage at `LOCAL_PRE_PR_READY` until the parent pull request merges.

### 5.9 Ticket sources and Git hosts

Where tickets come from (`backlog_source`) and how work is delivered (`delivery_mode`) are set apart. Git worktrees are used in every case. This table says what works in each pairing.

| Dimension | `github` + `github_pr` | `local` Markdown + `local_branch` (or `github_pr`) | `command` (Jira / Linear / GitLab CLI) + `github_pr` or `local_branch` |
| :--- | :--- | :--- | :--- |
| Ticket Ingestion | GraphQL Issues + optional Projects V2 (`board_warning` fallback if `read:project` missing). | Offline `.agents/coordinator/tickets/*.md` created with `init --local-tickets` (`# NN: Title`, YAML or `**Status:**`). | Runs `backlog_command` (30s timeout) expecting JSON list `[{"number", "title", "body", "state", "labels", "blocked_by", "url"}]` or `{"tickets": [...]}`. |
| Ticket ID Contract | Native GitHub Issue integer `#<N>`. | Integer prefix in `# NN:` heading, `id:` frontmatter, or `NN-slug.md` filename. | `_coerce_ticket_int` extracts trailing digits (`PROJ-142` -> `142`, saving `external_id: "PROJ-142"`). UUID-only trackers must emit an integer `number` field; multi-project setups must avoid colliding numeric suffixes. |
| Status Write-Back | Full (`ticket --set-state`, `gh issue close/reopen`, Projects V2 `sync-board` / `cmd_set_status`, and `append-nits` to collector issues). | Full atomic file update (`ticket <N> --set-state open\|in-progress\|done` via `set_local_ticket_state` rewrites `**Status:**` or frontmatter `status:`). | **Read-only.** `ticket --set-state` exits non-zero; external ticket closure requires webhooks or external CLI hooks. |
| File-Lock Source | Open GitHub PR diffs split into `active_edit_files` vs `settled_review_files`. | Active local `git worktree` diffs (`collect_local_worktree_locks`) in `local_branch` mode, or open GitHub PRs in `github_pr` mode. | Open GitHub PRs in `github_pr` mode (branches/PRs must include `#<N>`), or local `git worktree` diffs in `local_branch` mode. |
| Remote PR & CI Polling | Full (`coord_cli.py prs`, `ci_failures.jsonl`, bot settle, `human_escapes.jsonl`, `gh pr merge`). | Local-only in `local_branch` mode (no remote CI/MR API); full in `github_pr` mode. | Full when paired with GitHub (`github_pr`); local Gates 1-4 only (`local_branch`) when paired with GitLab, Bitbucket, Gitea, or Gerrit. |
| VCS Requirement | Standard Git repository with `git worktree` support (non-Git VCS is unsupported). | Standard Git repository with `git worktree` support. | Standard Git repository with `git worktree` support. |

### 5.10 Auditing and cleaning saved project data

`audit-project-data [--repo-dir <dir>] [--json]` runs the board's read-only audit (`auditProjectData`) against one project (such as `acme-org/billing-web`) without creating folders, converting files, or calling the network. It names the evidence sources it read and those absent on disk, skips and counts any malformed line in a line-per-record file, prints a `Report fingerprint` SHA-256 (`reportFingerprint` in JSON), and reports:

- **History rows with no evidence** (`historyRows`): rows in `runtime/board_ledger.jsonl` carrying another project's `repoSlug` (such as `acme-org/orders-api`) whose number has no evidence here, numbered rows lacking all four kinds of project evidence on file (transitions, pull requests, tickets, merges; `seenOnBoard` alone does not count), and named work lanes absent from the project's own swarm records.
- **Rows whose project name differs with evidence here** (`nameDiffersWithEvidence`): rows whose `repoSlug` differs from the project's name while that ticket number or work lane has evidence on file here (for instance after a repository rename, or a collision with another project's ticket number). They are listed apart for a person to check by hand; the removal step never touches them.
- **Dismissed banners** (`dismissedBanners`): keys in `runtime/operator_state.json` under `dismissedEscalations` naming another project's swarm or local board, or a swarm the machine no longer knows.
- **Scorecard marks** (`scorecardMarks`): keys in `promotedPitfalls` and `scorecardActions` that also sit in the old shared `operator_state.json`.

Read-only exit codes: `0` when nothing is listed, `1` when at least one item is listed in any group, and `2` when an existing project file, settings file, `.git/config`, evidence file, or existing old shared file cannot be read or parsed as a whole. When a clean board refresh finds items for the open project, `/api/state` reports `projectDataAudit` and the board shows one quiet notice naming `coord_cli.py audit-project-data` with an inline `"Review & clean up…"` button that opens a modal for reviewing the grouped findings and confirming removal in one click (requiring no typing step, with optional checkboxes for Scorecard marks and named work lanes, and a read-only `"check by hand"` section).

Passing `--remove --report-fingerprint <sha256>` (implemented in `removeProjectData`) runs the six-step removal flow:

1. Check that no board sidecar process, active local board, active `verify-gate` run, or live swarm is up on the project (refusing whenever that cannot be told for sure). When a board sidecar is running, the refusal names `"Review & clean up…"` on the board notice; the board runs the same six-step flow through its own synchronized store (`boardRemoveProjectData`), flushing pending in-memory `LedgerStore` writes first, verifying no live swarm is active, and reloading `LedgerStore` and `operator_state.json` caches immediately after replacement so removed rows never return and recent saves are never lost.
2. Re-run the audit and refuse if any file is unreadable or if the `reportFingerprint` differs from the report the person saw.
3. Copy each file about to change beside the original as `<file>.<UTC-timestamp>.bak` (never overwriting an existing copy).
4. Verify each copy by SHA-256 hash against the original.
5. Re-verify originals and inputs, then write temp files, flush, verify size and hash, and atomically rename into place, preserving kept rows, malformed lines, unknown fields, formatting, and trailing newline state byte-for-byte.
6. Print each removed item with its reason and the path of every copy kept (`0` on success or no-op, `2` on refusal).

The removal step removes `another_project` and `no_evidence` history rows plus listed `dismissedBanners`. It never removes `nameDiffersWithEvidence`, evidenced rows, or own banners; `scorecardMarks` and `unknown_work_lane` rows are removed only when named one by one with `--remove-mark` or `--remove-lane`. Copies stay beside the originals until deleted by hand.

Run `--remove` with the host app closed, or with the plugin turned off if the host restarts the board sidecar automatically. Because the process check reads the current user's process table on this host, it cannot see a board running under another OS user, inside a container, or in a separate PID namespace.

While `--remove` runs, `coord_cli.py` holds two non-blocking locks: a mutex file (`swarm-coord-audit-remove-<hash>.lock`) in the system temporary directory that is removed on exit, and `runtime/operator_state.json.lock` when that file already exists (it never creates `operator_state.json.lock`). Originals are checked by hash immediately before each `rename`, leaving only the short gap between that check and `rename` where another writer could save without appearing in the new file or its copy.

### 5.11 Pull request risk band

`coord_lib/risk_band.py` (`evaluate_risk_band`, `record_risk_band`) computes each pull request's informational risk band (`Low`, `Medium`, `High`, or `Unknown`) alongside `reading-guide` and `promote-ready`, rendering the band and plain-English reasons at the top of the reading-guide comment. Thresholds are fixed across all projects (no `coordinator.json` setting changes them), and the band never blocks `promote-ready`, skips a gate, or alters reviewer assignment.

- **Unknown:** Core PR diff stats or adversarial approval status cannot be read (named in `missing_inputs` and `reasons`).
- **High (any one direct trigger, or 2 or more Medium triggers):** Changed source lines (excluding tests, lockfiles, and generated files) `> 500`; non-merge commits after the last adversarial approval or no adversarial approval on record (forced Ready); post-Ready bounces `>= 1` or at least 3 rounds of adversarial review; or touches a `sensitive_paths` file together with another `Medium` trigger.
- **Medium (any one trigger; 2 or more promote to High):** Touches a `sensitive_paths` file (guarantees a sensitive-path pull request is never `Low`); 200 to 500 changed source lines inclusive; developer and adversarial reviewer from the same coarse model family (`Claude`, `Gemini`, `OpenAI`); 2 rounds of adversarial review; touches an area whose historical escape rate is `>= 15%` across at least 10 merged pull requests; touches a file on an active repeat-finding card on the Scorecard; or ran a scoped local gate (`scoped_gate_pattern` non-empty in `gate_receipts.jsonl`). Missing non-core verification inputs (model-family pairing or a passing local gate receipt on `head_oid`) floor `Low` at `Medium` and name the missing input without escalating `Medium` to `High`.
- **Low:** No High or Medium triggers fire, core inputs and verification inputs are present, and areas with fewer than 10 merged pull requests add an informational note without penalty.
- **Persistence and Scorecard calibration:** Ready-time evaluations append to `runtime/risk_bands.jsonl` under `fcntl.flock` (skipped in view-only mode, `dry_run`, and Draft previews unless `--record` is passed). The first Ready record for a pull request sets `is_initial_ready: true` and is never overwritten; later updates on a new `head_oid` append `is_initial_ready: false`, updating the board card pill and detail drawer (`sidecars/board/lib/risk_band.mjs`). The Scorecard (`kpis.riskBands` in `computeScorecard`, `coord_cli.py scorecard`, and `ui/scorecard.js`) groups merged pull requests strictly by their `is_initial_ready: true` band (`Low`, `Medium`, `High`, `Unknown`, plus `"no record"` for earlier pull requests) and flags when `High` pull requests do not escape more often than `Low` pull requests once both bands have at least 1 merged pull request.

### 5.12 Workflow profiles, `verify-wave`, and `wave-review`

**Workflow profile presets (`coord_lib/workflow_profiles.py`):**

- `WORKFLOW_PROFILE_DEFAULTS` sets `workflow_profile: "traditional"`, `review_surface: "github"`, `protected_wiring_files: []`, `max_unit_lines: null`, `forbid_barrel_files: false`, and `require_agent_unit_headers: false`.
- `coord_cli.py init --profile agent-optimized` writes `PROFILE_PRESETS["agent_optimized"]` into a new `coordinator.json` (`workflow_profile: "agent_optimized"`, `delivery_mode: "wave_preview"`, `review_surface: "coordinator_ui"`, `gate_budget_seconds: 60`, `gate_budget_mode: "fail"`, `max_unit_lines: 300`, `forbid_barrel_files: true`, `require_agent_unit_headers: true`, `auto_merge: false`) and creates a starter `AGENTS.md` if missing. `protected_wiring_files` is not in the preset and stays `[]` until the repository owner populates it.

**Wave integration gate (`coord_cli.py verify-wave`, `coord_lib/wave_gate.py`):**

- When `wave_gate_command` is `null`, `verify-wave` returns `{"ok": true, "skipped": true, "receipt_recorded": false}` and exits `0`. Blank or non-string `wave_gate_command` values are refused (exit `2`).
- Otherwise it requires a clean worktree with a committed `HEAD` (matching `--branch` if passed), runs `wave_gate_command` under `gate_timeout_seconds` (or `--timeout-seconds`), verifies `HEAD` did not move during execution, and appends `{ts, branch, head_oid, passed, exit_code, duration_seconds, timed_out}` under `fcntl.flock` to `.agents/coordinator/runtime/wave_receipts.jsonl`. Exit code is `0` on pass, `1` on fail/timeout, `2` on refusal.

**Guided Wave Review payload and ledger (`coord_lib/wave_review.py`, `coord_lib/wave_review_ledger.py`):**

- **Strict Focus Code filtering, reviewer focus, and 2-file floor:** `_classify` places changed files into `must_read`, `skim`, or `collapsed` using `MUST_READ_WEIGHTS`: `reviewer_focus` (`100`), `hotspot` (`50`), `sensitive_path` (`40`), `concurrency_path` (`30`), `state_transition` (`30`), `shared_contract` (`30`), `protected_wiring` (`30`), `large_diff` (`25` at `>= 200` changed lines), and `largest_change` (`10`). Test files (`test_file_globs` plus `TEST_HELPER_GLOBS`), pure stylesheet/asset files (`.css`, `.scss`, `.sass`, `.less`, `.styl`, images, fonts), and `generated_file_globs` stay `collapsed` and are never promoted by `reviewer_focus`, `hotspot`, `large_diff`, or `largest_change` (only a rename/copy from a plain production sensitive, wiring, contract, state-transition, or concurrency file carries those signals over). `_ticket_history` sets `hotspot` only when an `ADV_CHANGES_NEEDED` or `BOUNCE` transition has `origin == "CODE_BUG"`, or when `wave_reviews.jsonl` has an open `fix` comment naming that file.
- **Reviewer focus precedence (`wave-review` and `reading-guide`):** Both projections (`wave-review` payload and portable `review_bundle`) plus `reading-guide` take focus places from the newest adversarial review (`ADV_REVIEW_CLEAN` or `ADV_CHANGES_NEEDED`) matching the current head commit (never falling back past a newer head review with zero focus items). If none exists for the head commit, they use the newest adversarial review for a prior commit of the same change (respecting `REOPENED` and ignoring ancestors of `merge_base`), noting that commit SHA in the first reason; named files absent from the diff are skipped. `reading-guide` reads `path:line` bullets under `### Review notes` from trusted adversarial review comments (keeping legacy no-line bullets as plain `file_notes` and `pr_body` notes non-promoting) with local `transitions.jsonl` fallback, placing matched files first under `### Reviewer focus (read first)`. Diff size (`large_diff`) continues promoting large files even when focus places are named, and whenever fewer than 2 changed production source files are `must_read`, the 2-file `largest_change` floor promotes the largest remaining changed production source files (`Largest production change in this review.`), excluding tests, styles/assets, generated files, pure renames, and docs.
- **`line_breakdown`:** `_build_line_breakdown` partitions all changed lines across four buckets (`core_logic`, `ui_components`, `styling_assets`, `tests_fixtures`) with largest-remainder percentages (`_allocate_percentages`) summing to `100.0`.
- **Optional `wave_brief.json`:** `_load_wave_brief` reads `.agents/coordinator/runtime/wave_brief.json` when present and matching `head_sha` (and `wave` if set), supplying `executive_summary`, `human_judgment_callouts`, `preview_walkthrough`, and per-file `file_summaries` (`summary`, `why_flagged`).
- **SHA-bound ledger (`wave_reviews.jsonl`):** `wave-review` supports `--comment` (`--kind fix|nit|question`, `--body`, optional `--file`, `--line`, `--ticket`, `--defer-nit` for `nit` only), `--approve --reviewer <name>`, `--request-fixes --summary <text>`, and `--status`, each pinned to `head_sha`. `compute_wave_review_status` returns `AWAITING_WAVE_REVIEW`, `FIXES_REQUESTED`, `APPROVED`, or `STALE_HEAD` (automatically invalidating an approval as soon as the branch moves past `head_sha`). `COORD_VIEW_ONLY=1` blocks writes.

## 6. Models and reviewers

### 6.1 Choosing models

The tool and the board ask the host two questions: which models are there, and how much quota is left. Model names are grouped by family (Claude, Gemini, GPT) and quota by the time it resets.

- Feature work goes to a strong coding model. Work on critical rules goes to the strongest tier. The lightest tier is never used for feature code or for a Gate 4 review.
- With `cross_family_review` on, and at least 15% of quota left in another family, the Gate 2 and Gate 4 reviews go to that family. On a host with a built-in swarm the reviewer is started with that model. Elsewhere `coord_cli.py spawn-reviewer` starts it and adds it to `runtime/members.json`.
- When a family falls below 15%, new developers start on another family. What is left is kept for reviews.
- When the Cross-Model switch is off, or the other family has run out, the review goes to a separate thread on the strongest model of the same family.

### 6.2 Optional steps ahead of the gates

`best_of_plan_workflow.py` starts three read-only planners with different leanings: the smallest change, the most guarded against attack and timing faults, and the most narrowly cut. Their plans are shuffled so that order cannot sway the judge. A judge that does not know who wrote what makes one list of acceptance criteria.

`ui_variants_workflow.py` starts three designers and then one builder. The builder puts the three versions on a throwaway branch named `prototype/<issue>-variants`. You switch between them with `?variant=A`, `B` or `C` in the address.

## 7. The board

### 7.1 How the page is served

Antigravity puts a check in front of every sidecar page. A request needs a token, in the `X-Sidecar-Token` header or in the address. Inside the host's web view, a plain link to a style sheet or a script carries no token and does not load.

So the board sends one page with everything in it. `buildBoardHtml()` puts `styles.css`, `wave_review.css`, `ui/*.js`, and `app.js` inside the page for both views, `/` and `/dashboard`. Calls from the page to `/api/` go through the host's own fetch function, which adds the token. The page also tells the board which folder is open, and the board resolves that to a real path.

| Endpoint | Method | Behavior |
| :--- | :--- | :--- |
| `/api/state` | `GET` | Returns the plugin version (`plugin.version`, `plugin.commit`, `plugin.modified`, `plugin.label`), active swarm/local-board metadata (`expiredMergedCount`, `mergedRetentionHours`), repo config (`settleSeconds`, `crossFamilyReview`, `backlogSource`), quota pools, Gate 0 `upNext` queue & `bundleCandidates`, visible 6-Gate cards with live stage clocks & `gate_queue.json` status, Gate 5 review queue, daemons, worktrees, and escalations (`?demo=1` returns showcase fixtures). |
| `/api/scorecard` | `GET` | Runs `buildFullState` (ingesting live + `archive.jsonl` tickets into `LedgerStore`) and computes `?window=all` or `?window=last20` active working-time KPIs, 5-bucket origins, `devFamily × advFamily` pairing matrices, stage-latency recommendations, `ci_failures.jsonl`, and `human_escapes.jsonl`. |
| `/api/action` | `POST` | Executes 33 operator actions (`refresh`, `set_cross_family`, `dismiss_escalation`, `sync_board`, `revive`, `directive`, `nudge_worker`, `pause_ticket`, `resume_ticket`, `rerun_adversarial`, `rereview_all_bounced`, `bounce_to_dev`, `plan_of_3`, `ui_variants`, `break_loop`, `drain_ready_prs`, `swap_model`, `flip_ready`, `promote_pitfall`, `graduate_pitfall`, `distill_escape`, `distill_ci_failure`, `file_ci_issue`, `propose_scoped_gate`, `distill_latency_churn`, `dispatch_issue`, `dispatch_wave`, `dispatch_bundle`, `assess_bot_pr`, `approve_merge_bot_pr`, `apply_brief_card`, `analyze_item`, `compact_pitfalls`). |
| `/api/audit-project-data` | `GET` | Runs the read-only audit strictly scoped to the board page's open project (`workspaceUri` / conversation project) and reports grouped findings, `reportFingerprint`, and live-swarm status. |
| `/api/audit-project-data/remove` | `POST` | Synchronized single-writer removal strictly scoped to the board page's open project: flushes pending store state, verifies `reportFingerprint` and no live swarm, writes hash-checked `.bak` copies, atomically updates files keeping kept records byte-for-byte identical, and reloads `LedgerStore` and operator-state caches. |
| `/api/settings` | `GET` / `POST` | Reads effective, project (`coordinator.json`), and local (`coordinator.local.json`) settings for the open project, and validates and saves updates under the shared runtime lock (returning deterministic demo fixtures with zero disk reads or writes in `?demo=1` mode). |
| `/api/wave-review` | `GET` | Runs cached `coord_cli.py wave-review --json` (invalidated on `headSha`, `transitions.jsonl`, `wave_reviews.jsonl`, `wave_receipts.jsonl`, or config changes) and adds per-file diffs, `fixDiffs`, `sinceLastReview` interdiff, the verification `strip`, and `availableHeads` targets (`?demo=1` returns showcase fixtures). |
| `/api/wave-review/comment` | `POST` | Records a line, file, chapter, or wave-level `fix` / `nit` / `question` comment via `wave-review --comment` (with optional `deferNit`). Refused with `403` in view-only mode. |
| `/api/wave-review/approve` | `POST` | Records a commit-pinned wave approval via `wave-review --approve` and posts `[WAVE_APPROVED]` to `@coordinator @pr-mgr` when `APPROVED` on the live head. Refused with `403` in view-only mode. |
| `/api/wave-review/request-fixes` | `POST` | Records a fix request via `wave-review --request-fixes` and posts `[WAVE_FIXES_REQUESTED]` with all open `fix` comments to `@coordinator`. Refused with `403` in view-only mode. |

Another route, `POST /api/notice/close`, closes one notice. It is remembered in memory only.

To stay cheap, the board reads a file again only when its size or its time of change is different. For a worker's live activity and tail it reads only the last 128 KiB of its transcript (also flagging when a worker called `swarm_wait` while a background command was still active so the ticket card shows a one-click nudge button); for token counts (`input_tokens`, `output_tokens`, `cache_read_tokens`), it reads incrementally from byte 0 cached by byte offset (handling partial trailing lines and resetting on truncation or file replacement). Calls to the command-line tool run in the background, and each answer is kept for 15 to 60 seconds.

### 7.2 The board history

`buildFullState` joins the archived records with the live ones, then saves a row for each ticket to `runtime/board_ledger.jsonl`. This happens ahead of the step that hides old merged cards, so their history is saved first.

- A row is saved at once when a ticket changes in a way that lasts: its gate, its rounds, the causes of a bounce, its pull request number, its files, its title.
- Step counts, timers, and per-worker token counts (`workerTokenUsage`) move on every refresh. Those are saved at most once a minute.
- Counts never go down. The history store keeps the highest value it has seen for steps, quota errors, test rounds, review rounds, bounces, time in each step, working time in each gate, time spent waiting for a person, and token counts per worker conversation. Standing daemon tokens (`coordinator` and `prMgr`) are persisted separately in `daemonTokensBySlug` on the header line and are never spread over ticket rows. Missing token fields stay absent ("no record") and are never counted as zero or estimated from step counts.

### 7.3 Details of the page

- The quota line is about 28 pixels high, to leave room in a narrow pane. A click opens the reset times and the helper agents.
- The Demo Mode switch changes between the live board and the sample data. It changes nothing in any repository.
- The human review queue and the four Scorecard panels start closed.
- Links are checked. Only `http://` and `https://` addresses are opened as links. A link to a Markdown ticket file is opened by the host's editor.
- Hover hints are drawn in one place attached to the page body. A refresh every second or two would otherwise make them flicker.

### 7.4 Which project a board request belongs to

One board process serves every project on the machine, so each request is tied to one project before any file is read or written.

1. A swarm asked for by id is shown, and its own project is used.
2. Otherwise, a conversation that is the coordinator or a member of a live swarm gets that swarm. Membership comes from the swarm's member list first. The host's "started from" id counts second, and only when it names a known swarm. If a swarm's messages, transcripts and host answer name no folder yet, the board learns a single valid project folder in memory when the swarm's own coordinator chat opens it, or when a listed worker opens it in the swarm's project folder and the host confirms the matching project name. That learned folder stays in memory for that one swarm only, is never written to disk, and is overridden if a message or host answer later names another folder.
3. Otherwise, the conversation's project decides: the folder the page sends, or the folder the host reports. Only a swarm of that project is selected.
4. A conversation with no project, and the sidebar dashboard, get the one live swarm on the machine when there is exactly one.
5. In every other case there is no swarm. With a known project the board is empty; with none it shows the unknown-project state and touches no project's files.

The host is asked with `agentapi get-conversation-metadata <id>` under a 2 second limit, at most 2 calls at a time. A good answer is kept for 60 seconds, an empty or failed one for 30. A refresh never waits for the call.

Folders in more than one project, reported by the page or by the host, give no project. A conversation that a swarm started, that is not on its member list and whose own folder carries another project's name, has no project either.

A project with no swarm selected, or one that is not set up, is view-only: the board saves nothing in its folder and runs `coord_cli.py` with `COORD_VIEW_ONLY=1`, under which the tool writes no cache file, makes no runtime folder, records no CI failure, fetches nothing and installs no push guard in a worktree. Whether a refresh is view-only is decided when it starts. When the page's own project has no `.agents/coordinator` folder, the board shows one closable notice (`level: "info"`) naming `coord_cli.py init`; closing it is kept in memory only and comes back after a board restart if the project is still not set up. A page opened in a project that is set up never shows that notice for some other folder, and the red "Data problem" box is reserved for existing files that cannot be read or written.

When a swarm's newest stated work folder (`WORKSPACE_PATH:`, `--repo`/`--repo-dir`, or `.coord-worktrees/<name>`) is later deleted, the board skips non-existent work folders and reads earlier still-existing messages or transcripts; if no existing folder remains in messages or transcripts, it keeps the swarm's last known valid project folder in memory for the life of the board process (never written to disk, and dropped if that project folder is itself deleted). A file path in ordinary message text or in a transcript still resolves to its checkout even when the named file is not on disk, and is never read as a folder under the host app's data folder.

Operator actions follow the same boundary. An action from a project with no swarm never sends a stand-in message to the asking chat or claims it notified the Coordinator: actions that need a Coordinator are refused, while view-safe actions (`refresh`, `dismiss_escalation`, `sync_board`, `set_cross_family`) and clearing a stale paused entry still succeed. Any action naming a ticket requires a card on the board, except dispatching a backlog ticket or clearing an entry already in the project's paused list; paused entries for missing tickets are never dropped by a save and are shown as stale so the operator can clear them.

Text from outside becomes a folder path in these places only, each with its own check:

| Source | Check |
| --- | --- |
| Work folder, `--repo` or `--repo-dir` text and other paths in a board message | Full path only; a stated work folder (`WORKSPACE_PATH:`, `--repo`/`--repo-dir`, `.coord-worktrees/<name>`) must exist (never walks up from a missing path or dangling symlink), while a file path in ordinary text still resolves to an existing git checkout when the file is not on disk; never the plugin's own folder; never a folder under the host app's data folder (or `.gemini` / `.antigravity`) unless `init` set it up (or a worktree/worker clone resolves to a main project outside them); ordinary text also ignores `memory`, `.local/bin`, `.cache`, `node_modules` and `/google/bin/` |
| `Path`, `AbsolutePath` or `Cwd` of a tool call in a transcript | Must start with `/`; must lie in a git checkout (a file path not yet on disk still resolves to an existing checkout); never the plugin's own folder; never a folder under the host app's data folder (or `.gemini` / `.antigravity`) unless `init` set it up (or a worktree/worker clone resolves to a main project outside them) |
| `workspaceUri` of a page request | `file://` address or full path; must exist; must be a git checkout (never under the host app's data folder unless `init` set it up) or a folder that `init` set up |
| Folder fields of the host's answer | `file://` address or full path; a folder that no longer exists gives no project; never a folder under the host app's data folder unless `init` set it up |
| Origin address in the git config of a worker's clone | Full path that exists; a clone under the host app's worktrees folder whose local origin is gone gives no project |
| `gitdir:` line of a linked worktree | Read against the folder that holds the `.git` file; a missing main checkout gives no project |
| `tickets_dir` in a project's own config | Read against that project's folder |
| `COORDINATOR_TARGET_REPO` and `--repo-dir` on the board's own command line | The operator's own input; read against the folder the command runs in; `COORDINATOR_TARGET_REPO` must exist and never an un-set-up folder under the host app's data folder; `--scorecard --repo-dir` walks up as before |

Nothing that comes from a message, a transcript, a ticket or a request is read against the folder the board runs in. The history store and the runtime folder accept a full path only, the history store refuses rows of another project, and operator state read for one project is not saved into another.

### 7.5 Wave Review V2 UI and Card Activity States

**Wave Review V2 (`sidecars/board/lib/wave_review.mjs`, `sidecars/board/ui/wave_review.js`, `sidecars/board/wave_review.css`):**

- **Focus Mode & `availableHeads` selector:** Opening the **Wave Review** tab activates `body.wave-focus-mode` (hiding `#telemetry-strip`, `#global-directive-form`, `#archived-swarm-banner`, `#header-subtitle`, and `.toolbar-actions` so `.wave-focus-bar` stays pinned at the top). The smart `Head` dropdown (`availableHeads`) lists active `preview/wave-*` branches first, followed by open pull request head branches from `gh_meta_cache.json` and local Git refs (`refs/heads` and `refs/remotes/origin`), marking remote-only pull request branches as disabled (`needs git fetch`) and still allowing custom ref entry.
- **Mode-aware read-only PR preview bar:** Any non-`preview/wave-*` head is shown as a read-only `PR Preview (read-only)` (hiding the Approve, Send Fix, and Defer buttons, disabling line comments, and showing an `Open PR #N on GitHub` link when matched) unless `delivery_mode` is `"wave_preview"` and `review_surface` is `"coordinator_ui"`.
- **4-step Guided Walkthrough & `Mark Reviewed` persistence:** Renders the `Changes Since Your Last Review` collapsible interdiff, the Executive Wave Brief + 4-bucket `line_breakdown` stacked bar, and four steps behind a sticky outline: `1 · Try the Solution` (`wave_preview_url` + `preview_walkthrough`), `2 · Focus Code` (one card per `must_read` file with `Mark Reviewed` persisted in `localStorage` under `waveReviewMarks` keyed by `(workspaceUri, headSha)` so new commits reset progress), `3 · Virtual File Chapters` (`By Risk Tier`, `Virtual File` / `Risk Hunks`, `By Ticket`), and `4 · Tests & Automated Proof` (`AC1..ACk` checklist + expandable test diffs).

**Card activity states (`sidecars/board/lib/card_activity.mjs`):**

- `deriveCardActivity` computes an explicit `activity` object (`state`, `label`, `reason`, `detail`, `since`, `elapsedSec`, `blockerRef`, `healthyWait`, `stalled`, `terminal`) from already-loaded board state with zero model calls.
- Six states are evaluated across seven deterministic priority steps:
  1. `needs_you`: active escalation, `pr.nextAction` / `subPhase` in `NEEDS_YOU_ACTIONS` (`READY_FOR_MANUAL_MERGE`, `AWAITING_WAVE_REVIEW`, `WAITING_HUMAN_REVIEW`, `DRY_RUN_HOLD`, `DRY_RUN_NO_REVIEWER_PING`, `BOT_PR_CONCERNS_NEEDS_OPERATOR`), bot PR concerns, or tripped loop cap.
  2. `running_checks` / `queued` (local gate queue): `gate_queue.json` entry `running` (`verify-wave` or `verify-gate slot <k>/<N>`) or `queued` (`Gate FIFO #<pos>`).
  3. `active`: live `dev-*`, `test-rev-*`, `adv-rev-*`, or `adv-rerev-*` worker marked `working`.
  4. `running_checks` (remote CI): non-stub open pull request with pending CI checks.
  5. `queued` (model quota floor): live worker stopped on a `quotaError`.
  6. `blocked`: `localPrePrReady` waiting on parent PR, open issue dependencies (`Waiting on #<N>`), active edit file lock (`File lock: <file> (#<owner>)`), or missing `ready_labels`.
  7. `parked`: paused by operator, bot settle countdown (`healthyWait: true`), stalled/errored worker or `idle_handoff >= 180s` (`label: "Stalled"`, `stalled: true`), `READY_TO_MERGE`, or normal handoff/draining wait (and `label: "Merged"`, `terminal: true` at Gate 6).
- `annotateUpNextActivity` also marks Gate 0 Up Next rows with `blocked` (open blockers or file locks) or `queued` (wave lane cap). The pipeline header filter bar (`All`, `Active` = `active` | `running_checks`, `Waiting` = non-terminal `queued` | `blocked` | `parked`, `Needs You` = `needs_you`) filters Kanban columns live, and the Peek Drawer (`ui/drawer.js`) renders `"Why it's here"` with `blockerRef` links.

## 8. Security and hygiene

- **Guardrails.** The role guides, `verify-gate` and the hold settings of `prs` stop writes to production, rewrites of history on a pull request branch, and test data that looks like a secret.
- **Reviewer trust model.** Pull request reviews, verdict comments, and inline review threads follow the trusted-author rules and untrusted-thread handling documented in the [Reviewer Trust Model](../SECURITY.md#reviewer-trust-model) section of `SECURITY.md`.
- **Bot pull requests.** A pull request is treated as a bot pull request only when the author is a `Bot` account (`author.__typename == "Bot"` or REST `user.type == "Bot"`), the login matches `bot_logins`, and the pull request comes from the same repository (`isCrossRepository == false`). Approval comes only from a matching `BOT_PR_APPROVED` entry in `transitions.jsonl` for `head_oid`, never from comments or reviews. `--run-gate` skips fork pull requests, unverified authors, and pull requests with high-severity static concerns before fetching `pull/<N>/head` or running `gate_command`, and `conftest.py`, `setup.py`, and `setup.cfg` count as executable code.
- **No shell strings.** The tool and the board call `git`, `gh`, `agentapi` and `python3` with a list of arguments and a time limit. No command line is built by joining strings.
- **No outside requests.** Neither the board page nor `docs/architecture.html` loads anything from another site.
- **The hygiene check.** `scripts/oss_hygiene.py` runs in the commit and push hooks, in `./scripts/check.sh` and in CI. It lists tracked and untracked non-ignored paths with `git ls-files -z` (so names with spaces, quotes, backslashes, line breaks, or non-ASCII characters are checked rather than skipped). It checks the license text, the contributor and disclaimer notices, the license header on source files, that no binary file is present other than doc screenshots and GIFs, and that no private address, short link, email, code name or token has leaked. Any tracked path that cannot be read (missing from the working tree, unreadable, a broken symlink, or a non-regular file) is reported as a finding. Symlinks with binary file endings (including under `docs/images/`), symlinks resolving outside the repository, and symlinks to directories or non-regular files are refused; valid symlinks to regular non-binary files inside the repository are checked under all text rules for their path.
- **Screenshots and GIFs.** A doc screenshot is a PNG placed directly in `docs/images/`, at most 1,000,000 bytes, holding picture data only. A doc GIF is placed directly in `docs/images/`, at most 3,000,000 bytes, holding image frames, graphic control blocks and at most one loop-count application block. Any PNG or GIF with text, comments, camera data, disallowed blocks, or anything after the end of the image is refused.

## 9. Tests

`./scripts/check.sh` runs three stages: the hygiene check, the Python tests, and the Node tests. None of them needs the network.

**No test may write into the checkout.** `scripts/checkout_guard.py` lists every file in the checkout ahead of the tests and again after them, ignored files included. If a test added, changed or removed a file, the run fails. This holds in `./scripts/check.sh` and in CI.

When the check runs from a linked Git worktree, the guard also lists `.agents/coordinator/` of the main checkout, and `tests/node/_isolate.mjs` does the same for each Node test file. The reason: for a linked worktree the board answers "which project is this folder" with the main checkout, so a stray write lands there and not in the folder the check runs in.

**The board build time test.**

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
| Slope, a second CI machine | 0.96 to 0.99 | 1.85 to 1.88 | 1.81 to 1.82 |
| Slope, developer machine | 0.83 to 1.03 | 1.64 to 1.74 | 1.47 to 1.63 |
| Build time against plain work | 0.32 to 0.73 | not used to tell them apart | not used to tell them apart |

The slope limit of 1.3 is 0.21 above the highest healthy slope and 0.17 below the lowest slope with a fault. The count limit of 1.25 is 0.26 above a healthy build and far below a fault. Smaller sizes, 300 to 2,400 messages, are not used for timing: there the healthy and faulty slopes overlap, because the fixed cost of a build hides the growth.

**What the three stages cover.**

- Hygiene: license headers, the license file and leaks, over every tracked file and every file Git does not ignore.
- Python: `ruff format --check`, `ruff check`, then the `unittest` cases in `tests/python/`. They cover every command of the tool, and the safety checks around approval and merging in particular. Locally, set `COORD_PYTHON_WORKERS=2 ./scripts/check.sh` to opt in to `scripts/run_python_tests.py`, which splits whole modules across two isolated processes (each with its own temporary directory, capped by `COORD_GATE_MAX_WORKERS` and available CPUs) and reconciles executed test IDs against discovery; leaving `COORD_PYTHON_WORKERS` unset, empty, or `1` runs the default serial `unittest discover` command, and any other value exits with code `2`.
- Node: a syntax check of the board's `.mjs` and `.js` script files, then the `node:test` cases in `tests/node/` and `tests/test_board_sidecar.mjs`. They run three times, with the time zone set to UTC, Los Angeles and Tokyo. They cover the board's state, its page, the Scorecard, and that the board and the tool agree.

Each Node test file loads `tests/node/_isolate.mjs` first. It gives the test a scratch home folder and a stand-in `gh` that always fails, so that no test reads your real data or reaches the network. The Python tests use a stand-in `gh` in the same way.
