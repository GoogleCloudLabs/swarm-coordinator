# Technical Design Document: Swarm Coordinator

## 1. System Context and Design Principles

Swarm Coordinator (v0.1.0) ships as a self-contained Antigravity plugin (`plugin.json`, `skills/coordinator/`, and `sidecars/board/`). It orchestrates multi-agent software delivery across isolated git worktrees, GitHub pull requests (`github_pr`), or verified local branches (`local_branch`), paired with a live web control plane inside Antigravity.

Four principles guide the design:

1. **Standard-library runtime only:** All 19 CLI subcommands run on the Python 3.10+ standard library. The sidecar backend and browser UI run on Node.js 20+ ESM modules bundled with Antigravity (`sidecar_sdk`), requiring zero `pip install` or `npm install` steps.
2. **Dual-mode runtime and reviewer portability:** On hosts exposing `swarm`, workers run on native swarm boards with pinned model IDs. On hosts where `invoke_subagent` exposes capability tiers (`inherit`, `pro`, `flash`, `flash_lite`), the Coordinator falls back automatically to file-locked JSONL runtime files and spawns cross-vendor reviewers through `coord_cli.py spawn-reviewer` (`agentapi` + Language Server model discovery).
3. **Ground-truth precedence:** Once a pull request exists on GitHub, live pull request metadata outranks stale chat text. Pre-PR gate progression, round counters, and circuit breakers come from schema-validated single-ticket transition records (`transitions.jsonl` and compacted `archive.jsonl`), avoiding cross-ticket regex bleed.
4. **Zero-LLM-token UI telemetry:** The sidecar derives live state from inlined single-page assets, bounded JSONL tails, cached CLI polls, and append-only ledgers so 1–2.5s UI refreshes spend zero model tokens.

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
|  |  - coord_cli.py (19 subcommands: init, info, backlog, ticket, prs, verify-gate, |  |
|  |    worktrees, transition, board, models, register-worker, spawn-reviewer, ...)  |  |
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
| - runtime/{members.json,human_escapes.jsonl}|   +-------------------------------------+
+---------------------------------------------+
```

## 3. Repository Layout, Data Schemas, and Configuration Reference

### 3.1 Plugin Source Layout

| Path | Responsibility |
| :--- | :--- |
| `plugin.json` | Antigravity plugin manifest (`version: "0.1.0"`, Apache-2.0 metadata, logo, and suggested prompts). |
| `skills/coordinator/SKILL.md` | Coordinator playbook covering bootstrap, escalation contract, cross-model quota routing, and Gates 1 through 6. |
| `skills/coordinator/references/role-*.md` | Scoped role playbooks for `dev-<N>`, `test-rev-<N>`, `adv-rev-<N>`, and `pr-mgr`. |
| `skills/coordinator/scripts/coord_cli.py` | Zero-dependency Python 3.10+ CLI implementing 19 repository, backlog, ticket, PR, model-routing, worktree, and state subcommands. |
| `skills/coordinator/scripts/*_workflow.py` | Optional `run_workflow` scripts for Gate 1 Plan-of-3 and UI Prototype-of-3 exploration. |
| `skills/coordinator/templates/` | Starter `coordinator.example.json` and `review-pitfalls.starter.md` used by `coord_cli.py init`. |
| `sidecars/board/sidecar.json` | Sidecar manifest (`v0.1.0`) registering AuxPane (`/`) and Sidebar (`/dashboard`) views with `restart_policy: "always"`. |
| `sidecars/board/main.mjs` | Node.js ESM backend handling HTML asset inlining, swarm/local-board discovery, CLI polling, 3-layer gate inference, `archive.jsonl` ingestion, `LedgerStore`, and operator actions. |
| `sidecars/board/{index.html,styles.css,app.js}` | Dependency-free frontend rendering the compact quota bar, Gate 0 strip, Kanban columns, Peek Drawer, Review Queue, and Scorecard. |
| `sidecars/board/demo_fixtures.mjs` | Deterministic sample pipeline, ledger, and escape fixtures for `?demo=1` Showcase Mode. |
| `docs/architecture.html` | Self-contained offline SVG architecture diagram with inline CSS and interactive filter lenses. |
| `scripts/oss_hygiene.py` | License header, required disclaimer, binary-artifact, and leak verification gate. |

### 3.2 Target Repository and Sidecar State Files

Running `coord_cli.py init` creates `.agents/coordinator/` and writes self-healing `.gitignore` entries (`coordinator.local.json`, `runtime/`, and `nit-backlog.md`; `append-nits` and `set_cross_family` also self-heal existing `.gitignore` files) so local overrides and transient runtime logs never dirty worktrees:

| File Path | Format and Concurrency | Purpose |
| :--- | :--- | :--- |
| `<repo>/.agents/coordinator/coordinator.json` | Committed JSON | Shared repository defaults (`backlog_source`, `delivery_mode`, `base_branch`, `gate_command`, `settle_seconds`, globs, reviewers, bot logins). |
| `<repo>/.agents/coordinator/coordinator.local.json` | Gitignored JSON | Machine-local overrides (`gh_cli`, `settle_seconds: 0`, `dry_run`, `auto_merge`, `cross_family_review`, `default_reviewers`). |
| `<repo>/.agents/coordinator/tickets/*.md` | Committed Markdown | Optional local ticket specs (`# NN: Title`, `**Status:**` or YAML frontmatter `status:`, `**Blocked by:**`, `**Labels:**`). |
| `<repo>/.agents/coordinator/review-pitfalls.md` | Committed Markdown | Global and `[area:<slug>]` review lessons loaded before coding and auditing. |
| `<repo>/.agents/coordinator/nit-backlog.md` | Gitignored Markdown | Local sink for `coord_cli.py append-nits` when no GitHub nit-collector issue is configured. |
| `<repo>/.agents/coordinator/runtime/transitions.jsonl` | `fcntl.flock` JSONL | Active monotonic `seq` log of schema-validated single-ticket gate transitions. |
| `<repo>/.agents/coordinator/runtime/board.jsonl` | `fcntl.flock` JSONL | Active local fallback message board when native `swarm` is not used. |
| `<repo>/.agents/coordinator/runtime/archive.jsonl` | `fcntl.flock` JSONL | Compacted `MERGED` transition and board records aged beyond `merged_retention_hours`, read by the sidecar for `expiredMergedCount`, Gate 0 suppression, and `LedgerStore` backfill. |
| `<repo>/.agents/coordinator/runtime/members.json` | JSON roster | Local worker roster populated by `register-worker` and `spawn-reviewer` so local boards track worker models and conversation IDs. |
| `<repo>/.agents/coordinator/runtime/human_escapes.jsonl` | `fcntl.flock` JSONL | Deduplicated `(repo_slug, pr)` records of post-Gate-4 human review change requests. |
| `<sidecar_data>/ledger.jsonl` | Append-only JSONL | Cross-wave ticket outcome ledger retaining monotonic high-water marks across worker reaping and CLI compaction. |
| `<sidecar_data>/operator-state.json` | Atomic JSON | Persisted UI state (paused tickets, dismissed escalations, promoted pitfall keys). |

### 3.3 Runtime Data Schemas

* **`transitions.jsonl` (one JSON object per line):**
  `{"seq": 12, "ts": "2026-11-09T05:00:00Z", "issue": 28, "pr": 32, "event": "ADV_CHANGES_NEEDED", "head_oid": "a1b2c3d", "agent": "adv-rev-28", "origin": "WEAK_TESTS", "reason": "Missing timeout assertion"}`
* **`board.jsonl` (one JSON object per line):**
  `{"seq": 7, "time": "2026-11-09 05:01:00 UTC", "agent": "pr-mgr", "kind": "post", "channel": "main", "issue": 28, "event": "MERGED", "mentions": ["coordinator"], "text": "[#28] @coordinator MERGED PR #32"}`
* **`archive.jsonl` (one JSON object per line, written by `_compact_expired_runtime_records`):**
  Wraps compacted rows from `transitions.jsonl` or `board.jsonl` once a ticket's latest event is `MERGED` and older than `merged_retention_hours`:
  `{"archive_kind": "transition" | "board", "archived_at": "2026-11-09T06:00:00Z", ...original_record_fields}`
* **`members.json` (local worker roster object):**
  `{"title": "Local Board · owner/repo", "updated_at": "2026-11-09T05:00:00Z", "members": {"adv-rev-28": {"conversation_id": "<uuid>", "role": "adv-rev", "model": "<catalog_id>", "desired_model": "<catalog_id>", "applied_model": "<catalog_id>", "wake_mode": "working", "killed": false, "updated_at": "..."}}}`
* **`human_escapes.jsonl` (one JSON object per line):**
  `{"repo_slug": "owner/repo", "pr": 32, "issue": 28, "head_oid": "a1b2c3d...", "captured_at": "2026-11-09T05:10:00Z", "reviewers": ["alice"], "area": "area:api", "distilled": false, "findings": [{"author": "alice", "source": "review", "path": "src/api.py", "summary": "..."}]}`
* **`ledger.jsonl` (one JSON object per line, keyed in memory by `<repoSlug>#<issue>`):**
  `{"key": "owner/repo#28", "repoSlug": "owner/repo", "issue": 28, "title": "...", "area": "area:api", "gate": 6, "merged": true, "fastTrack": false, "devModel": "...", "devFamily": "Gemini", "advModel": "...", "advFamily": "Claude", "steps": 38, "quota429Count": 0, "workerMaxSteps": {"dev-28": 29, "adv-rev-28": 9}, "workerQuota429": {}, "testRounds": 0, "advRounds": 1, "bounceCycles": 0, "bounceOrigins": [], "humanEscape": false, "gateEnteredAtMs": 1762664400000, "gateDurationsMs": {"1": 120000, "2": 240000}, "signature": "...", "updatedAtMs": 1762665000000}`

### 3.4 Configuration Reference (`coordinator.json` & `coordinator.local.json`)

Both `coord_cli.py` and `sidecars/board/main.mjs` load defaults, overlay `coordinator.json`, and then overlay gitignored `coordinator.local.json` (`bot_logins` is union-merged across all three layers so local overrides add custom bots without dropping standard ones):

| Key | Default | Description |
| :--- | :--- | :--- |
| `gh_cli` | `"gh"` | GitHub CLI binary name or path (also overridable via `COORDINATOR_GH_CLI`). |
| `backlog_source` | `"auto"` | `"github"`, `"local"`, `"command"`, or `"auto"` (`auto` checks `backlog_command` -> `"command"` first, then non-empty `tickets_dir` -> `"local"`, else `"github"`). |
| `tickets_dir` | `".agents/coordinator/tickets"` | Directory of local Markdown tickets (`~` expanded and resolved against repo root; relative and absolute paths supported). |
| `backlog_command` | `null` | Shell/CLI command emitting external tracker tickets as JSON (`[{"number", "title", "state", "url", "labels", "blocked_by"}]`). |
| `delivery_mode` | `"github_pr"` | `"github_pr"` (Draft PR -> Ready PR -> squash-merge) or `"local_branch"` (offline verified `feat/<N>-<slug>` branch merge or hold). |
| `base_branch` | `"main"` | Target integration branch detected during `init`. |
| `gate_command` | auto-detected | Verification command executed by `coord_cli.py verify-gate` inside worktrees. |
| `project_id` | `null` | Optional GitHub Projects V2 node ID (`PVT_...`) for status column sync. |
| `owner_login` | `null` | Maintainer login assigned on Ready PRs; issues assigned elsewhere route to `teammate_lane`. |
| `default_reviewers` | `[]` | Human logins requested at Gate 5. When `[]` and GitHub requires no review approval (`reviewDecision == ""`), settled Gate-4-clean PRs transition straight to `READY_TO_MERGE` (or `READY_FOR_MANUAL_MERGE` when `auto_merge: false`). |
| `teammate_logins` | `[]` | Teammate logins whose assigned issues and PRs are left untouched. |
| `tracker_issue_numbers` | `[]` | Standing epic/meta issue numbers excluded from Kanban ticket inference. |
| `settle_seconds` | `300` | Mandatory post-CI quiet window in seconds before resolving bot threads or merging (`0` disables waiting on repos without async bots). |
| `dry_run` | `false` | Holds PRs before reviewer pings (`DRY_RUN_NO_REVIEWER_PING`) and merges (`DRY_RUN_HOLD`), or holds `local_branch` merges. |
| `auto_merge` | `true` | When `false`, verified settled PRs pause at `READY_FOR_MANUAL_MERGE` instead of running `gh pr merge`. |
| `cross_family_review` | `true` | Enforces opposite-vendor Gate 2 and Gate 4 reviewers when quota >= `min_cross_family_quota_pct`; toggled live via toolbar `Cross-Model: ON / OFF`. |
| `min_cross_family_quota_pct` | `15` | Minimum remaining pool percentage (`0`–`100`) required to dispatch developers onto a vendor pool or enforce cross-family review without fallback. |
| `merged_retention_hours` | `24` | Hours a completed Gate 6 card remains on the active Kanban board before aging off and compacting into `runtime/archive.jsonl` (`<= 0` disables aging). |
| `worktree_root` | `null` | Custom parent directory for created git worktrees (defaults to `<repo>/.coord-worktrees`). |
| `shared_contract_patterns` | lockfiles/schemas | Globs ordered behind leaf PRs during Gate 5 batch drains. |
| `test_file_globs` | `tests/**`, etc. | Globs recognized as test files during `verify-gate` test-deletion checks. |
| `fast_track_globs` | `**/*.md`, `docs/**`, etc. | Documentation/metadata globs eligible for `FAST_TRACK_APPROVED` (skips Gate 2 only). |
| `nit_collector_issues` | `{"default": null}` | Optional area-keyed GitHub issue numbers receiving `append-nits` items. |
| `human_only_labels` / `epic_labels` | `["ready-for-human", ...]` | Labels routing issues out of autonomous dispatch into `human_only` or `epics_and_trackers`. |
| `bot_logins` | `["dependabot[bot]", ...]` | Automated bot accounts union-merged across config layers for bot thread and dependency PR handling. |
| `ignored_check_names` | `[]` | Non-blocking CI status contexts excluded from `prs` check rollups. |

## 4. State Machine, Safety Holds, and Gate Precedence

### 4.1 Ticket Lifecycle Across Gates 0 Through 6

* **Gate 0 (Up Next Queue):** Open tickets classified by `coord_cli.py backlog` into `dispatchable_ready` or `soft_ready`. Built against the full pre-retention ticket set (including `archive.jsonl`) so aged-out merged tickets never re-enter Gate 0 even when external or local ticket sources remain open.
* **Gate 1 (Scope and Plan):** Isolated `dev-<N>` worktree drafting `AC1..ACk` and `ASSIGNED_FILES` prior to `PLAN_APPROVED` or `FAST_TRACK_APPROVED`.
* **Gate 2 (Red Tests and Blind Audit):** `dev-<N>` authors failing behavioral assertions (`RED_TESTS_READY`), audited 1-for-1 by `test-rev-<N>` up to `TESTS_APPROVED` (skipped only under `FAST_TRACK_APPROVED`).
* **Gate 3 (Build and Scope Verification):** `dev-<N>` passes `coord_cli.py verify-gate` and opens a Draft PR (`github_pr`) or commits `feat/<N>-<slug>` (`local_branch`), recording `DRAFT_PR_OPEN`.
* **Gate 4 (Adversarial Review and Bounce Loop):** Independent `adv-rev-<N>` audits code and PR body claims (`ADV_CHANGES_NEEDED` with 5-bucket `ORIGIN:` tag vs `ADV_REVIEW_CLEAN`). Ready PRs bounce back to Gate 4 whenever CI fails, merge conflicts arise, human/bot threads remain unresolved, or a post-Ready fix commit lacks an Adversarial LGTM on `head_oid` (`needs_adv_rereview: true`).
* **Gate 5 (Settle, Holds, Solo Merge, and Fast Drain):** Waits for `ci_settled_5m` (`settle_seconds_remaining == 0`; immediate when `settle_seconds: 0`). Respects `DRY_RUN_NO_REVIEWER_PING`, `DRY_RUN_HOLD`, and `READY_FOR_MANUAL_MERGE`. On solo-maintainer repos (`default_reviewers: []`, zero requested reviewers, `reviewDecision == ""`, `mergeStateStatus` in `{"CLEAN", "HAS_HOOKS"}`, `effective_adv_lgtm == true`, and `ci_settled == true`), transitions directly to `READY_TO_MERGE` since GitHub forbids self-approving own PRs.
* **Gate 6 (Merged, 24h Retention, and Archive):** Prunes merged worktrees, marks local tickets `done`, records metrics in `LedgerStore`, and ages cards older than `merged_retention_hours` (default 24h) off the active board (using explicit `MERGED` timestamps, or falling back to `ghIssue.closedAt` or the latest transition/event timestamp when reached via a closed issue). `coord_cli.py` compacts expired runtime records into `archive.jsonl`.

### 4.2 Schema-Validated Transition Events

`coord_cli.py transition` validates `--event` against 16 constants under an exclusive `fcntl.flock` on `transitions.jsonl`:

| Lifecycle Phase | Allowed `TRANSITION_EVENTS` | Key Payload Fields |
| :--- | :--- | :--- |
| Gate 1 -> Gate 2/3 | `PLAN_APPROVED`, `FAST_TRACK_APPROVED` | `seq`, `ts`, `issue`, `agent` |
| Gate 2 Test Audit | `RED_TESTS_READY`, `TESTS_CHANGES_NEEDED`, `TESTS_APPROVED` | `issue`, `agent`, `reason` |
| Gate 3 -> Gate 4 | `DRAFT_PR_OPEN`, `ADV_CHANGES_NEEDED`, `ADV_REVIEW_CLEAN` | `issue`, `pr`, `head_oid`, `origin` (`SPEC` \| `PLAN` \| `WEAK_TESTS` \| `CODE_BUG` \| `INFRA`) |
| Gate 4 <-> Gate 5 | `TAKEOVER`, `BOUNCE`, `REREVIEW_NEEDED`, `BOUNCE_FIXED` | `issue`, `pr`, `head_oid`, `agent`, `reason` |
| Circuit Breakers & Exit | `LOOP_CAP_REACHED`, `REVIEW_CONFLICT`, `LOOP_RESOLVED`, `MERGED` | `issue`, `pr`, `head_oid`, `agent`, `reason` |

### 4.3 Three-Layer Gate Resolution Precedence

`sidecars/board/main.mjs` resolves ticket state through three strict precedence layers so multi-PR status posts never corrupt sibling tickets:

1. **Layer 1 — GitHub Pull Request Ground Truth:** Polled `coord_cli.py prs --json` output governs open PRs in Gates 4–6 (`is_draft`, `review_decision`, unresolved threads, CI checks, `needs_adv_rereview`, `settle_seconds_remaining`, and `next_action`).
2. **Layer 2 — Typed Transitions (`transitions.jsonl` + `archive.jsonl`):** Drives Gates 1–3, round and bounce counters, circuit-breaker banners (`LOOP_CAP_REACHED` / `REVIEW_CONFLICT`, cleared by `LOOP_RESOLVED`), and `MERGED` transitions newer than `prsUpdatedAt` or after PR closure.
3. **Layer 3 — Clause-Scoped Board Text Fallback:** Legacy prose regexes (`DRAFT_PR_OPEN`, `TAKEOVER PR`, `BOUNCE PR`, `MERGED PR`) run only after `extractScopedTicketText` isolates clauses tagged `[#<issue>]` or naming that ticket's linked PR.

## 5. Portable Coordinator CLI Design

`skills/coordinator/scripts/coord_cli.py` exposes 19 subcommands with `--json` output and portable path overrides (`--repo`, `--repo-dir`, `--config-file`, `COORDINATOR_CONFIG_PATH`, `COORDINATOR_LOCAL_CONFIG_PATH`, `COORDINATOR_PITFALLS_PATH`):

| Subcommand | Core Behavior and Output Contract |
| :--- | :--- |
| `init` / `info` | Scaffolds `coordinator.json`, `review-pitfalls.md`, optional `tickets/`, and self-healing `.gitignore` rules; reports merged config, resolved `backlog_source`, `delivery_mode`, safety flags, and remote URLs. |
| `backlog` / `ticket` | Classifies tickets across `github` (with graceful `board_warning` fallback when `read:project` scope is absent), `local` Markdown files, or `command` JSON CLIs; computes `in_flight_files` from open PRs or git worktrees; `ticket <N> [--set-state open\|in-progress\|done]` reads tickets and updates Markdown `**Status:**` lines or YAML frontmatter `status:` keys. |
| `prs` | Enriches open PRs with CI status, configurable `settle_seconds` countdowns (`0` supported), `dry_run` / `auto_merge` holds, solo-repo `READY_TO_MERGE`, 5-bucket `ORIGIN:` tags, `human_escape` detection, `overlapping_open_prs`, `touches_shared_contract`, `needs_trial_merge_gate`, and `pure_main_merge_since_adv_lgtm`; compacts expired `MERGED` rows into `archive.jsonl`. |
| `models` / `register-worker` / `spawn-reviewer` | Joins Language Server `GetAvailableModels` catalog IDs with `GetCascadeModelConfigData` live quota pools, selects tier-safe cross-family reviewers (respecting `cross_family_review` and `min_cross_family_quota_pct`), records worker metadata in `runtime/members.json`, and launches isolated cross-model reviewer sessions via `agentapi new-conversation --model=<catalog_id>` + `agentapi send-message` wakeups. |
| `verify-gate` | Runs `gate_command` inside a worktree and enforces zero unassigned file drift (ignoring `.agents/coordinator/nit-backlog.md` and `runtime/`), zero `--locked-files` collisions, zero unapproved test deletions, and `fast_track_eligible` computation. |
| `worktrees` | Creates worktrees (`--create <N> <slug>` with `merge.conflictStyle=zdiff3` and `rerere.enabled=true`), classifies `SAFE_TO_REMOVE` / `HOLD_DIRTY` / `HOLD_UNMERGED`, and prunes merged checkouts (`--prune-merged`). |
| `transition` / `board` | Appends `fcntl.flock`-locked entries to `transitions.jsonl` and `board.jsonl` (atomic dual-write via `transition --post` or `board --event`), compacts expired `MERGED` tickets into `archive.jsonl`, and supports incremental `--since` / `--mentions` reads. |
| `record-escape` / `escapes` | Logs deduplicated `(repo_slug, pr)` post-Gate-4 human review escapes into `human_escapes.jsonl`, lists `--undistilled` items, and marks distilled PRs via `--mark-distilled <PR>`. |
| `pitfalls` / `append-nits` | Filters `review-pitfalls.md` by global rules and `[area:<slug>]` tags (offline-safe in `local`/`command` modes), and appends deferred nits to GitHub collector issues or gitignored `nit-backlog.md`. |
| `sync-board` / `set-status` / `resolve-thread` | Syncs optional GitHub Projects V2 status fields and resolves verified automated bot review threads via GraphQL. |

### 5.1 Conflict Prevention and Leaf-First Fast-Drain Merge Logic

When draining approved PRs, `coord_cli.py prs` computes four merge-safety fields per PR:

* **`ci_settled_5m`:** True once all non-ignored CI checks pass and `settle_seconds` (default 300; `0` immediate) have elapsed since the latest check completion.
* **`pure_main_merge_since_adv_lgtm`:** Diffs git trees between the prior Adversarial LGTM commit and `head_oid` after merging `origin/<base_branch>`; zero non-base edits keep `needs_adv_rereview: false` so conflict syncs skip redundant LLM review rounds.
* **`needs_trial_merge_gate`:** False when the PR head already contains `origin/<base_branch>` or touches files disjoint from commits landed since divergence, letting `pr-mgr` skip temporary trial-merge test runs.
* **Leaf-First Batch Order:** `pr-mgr` merges `READY_TO_MERGE` PRs in one sweep: (1) disjoint leaf PRs, (2) `touches_shared_contract` PRs, and (3) `overlapping_open_prs` (smallest diff first), pinned with `--match-head-commit <head_oid>`.

## 6. Model Routing, Cross-Family Spawning, and Pre-Gate Workflows

### 6.1 Catalog Discovery, Cross-Vendor Spawning, and Operator Override

Both `coord_cli.py` and `sidecars/board/main.mjs` query the local Language Server ConnectRPC endpoints (`GetAvailableModels` and `GetCascadeModelConfigData`) to map internal placeholder enums onto real selectable catalog IDs (`claude-*`, `gemini-*`, etc.) and group models dynamically by vendor family and reset timestamp:

* **Capability Tier Floor:** Standard feature slices use `high` / `pro` coding models and high-risk invariants use frontier tiers; `flash-lite` is never used for feature implementation or Gate 4 grading.
* **Cross-Model Reviewer Dispatch (`swarm` + `agentapi`):** When `cross_family_review` is `true` (default) and an opposite vendor family has at least `min_cross_family_quota_pct` (15%) remaining quota, Gate 2 (`test-rev-<N>`) and Gate 4 (`adv-rev-<N>`) route onto that opposite family—either via native `swarm(model=...)` or via `coord_cli.py spawn-reviewer`, which resolves the `agentapi` CLI binary, starts a clean session pinned to `--model=<catalog_id>`, registers the worker in `runtime/members.json`, and sends a completion callback to the Coordinator conversation.
* **15% Reserve & Live Toolbar Override:** Below 15% remaining quota on a family, new `dev-<N>` tasks route elsewhere so the tail stays reserved for reviews; if an opposite pool is exhausted or the operator clicks `Cross-Model: ON / OFF` (`set_cross_family` writing `coordinator.local.json`), `coord_cli.py models` automatically permits same-family frontier review in a fresh zero-history session so deadline work never blocks.

### 6.2 Selective Pre-Gate Best-of-N Workflows

* **`best_of_plan_workflow.py`:** Runs three parallel read-only `model="pro"` planners (`Deep-Module Minimalist`, `Adversarial Security & Race Hardened`, `Zero-Overlap Surgical Slice`), shuffles candidates to eliminate position bias, and runs a blind Judge that grafts missed invariants into one `AC1..ACk` plan.
* **`ui_variants_workflow.py`:** Runs three parallel layout designers followed by one isolated `workspace="branch"` builder mounting `?variant=A|B|C` onto throwaway branch `prototype/<issue>-variants` for 30-second human layout selection prior to TDD.

## 7. Sidecar Telemetry Server and Token-Safe Frontend Architecture

### 7.1 Inlined Webview Delivery and Endpoints (`sidecars/board/main.mjs`)

Antigravity's per-sidecar HTTP gateway authenticates webview traffic using `X-Sidecar-Token` headers or `?token=` query parameters (exempting `/preload.js`). Bare `<link href="/styles.css">` or `<script src="/app.js">` subresource tags inside isolated `vscode-webview://` iframes lack those credentials and fail to load. `buildBoardHtml()` solves this by inlining `styles.css` (`<style>`) and `app.js` (strict IIFE `<script>`) directly into `/` and `/dashboard`, while `apiFetch` in `app.js` routes `/api/*` calls through `window.sidecar.fetch` (falling back to `?token=` when present) and forwards live `workspaceUri` updates from `window.sidecar.onWorkspaceChange` (resolving symlinked roots with `realpathSync`).

| Endpoint | Method | Behavior |
| :--- | :--- | :--- |
| `/api/state` | `GET` | Returns active swarm/local-board metadata (`expiredMergedCount`, `mergedRetentionHours`), repo config (`settleSeconds`, `crossFamilyReview`, `backlogSource`), quota pools, Gate 0 `upNext` queue, visible 6-Gate cards, Gate 5 review queue, daemons, worktrees, and escalations (`?demo=1` returns showcase fixtures). |
| `/api/scorecard` | `GET` | Runs `buildFullState` (ingesting live + `archive.jsonl` tickets into `LedgerStore`) and computes `?window=all` or `?window=last20` KPIs, 5-bucket origins, `devFamily × advFamily` pairing matrices, and `human_escapes.jsonl` items. |
| `/api/action` | `POST` | Executes 23 operator actions (`refresh`, `set_cross_family`, `dismiss_escalation`, `sync_board`, `revive`, `directive`, `nudge_worker`, `pause_ticket`, `resume_ticket`, `rerun_adversarial`, `rereview_all_bounced`, `bounce_to_dev`, `plan_of_3`, `ui_variants`, `break_loop`, `drain_ready_prs`, `swap_model`, `flip_ready`, `promote_pitfall`, `graduate_pitfall`, `distill_escape`, `dispatch_issue`, `dispatch_wave`). |

Bounded polling caches keep background overhead near zero:

* `board.jsonl`, `transitions.jsonl`, `archive.jsonl`, `members.json`, and `human_escapes.jsonl` are cached in memory by `mtimeMs:size`.
* Worker `transcript.jsonl` reads inspect only the trailing 128 KiB (`TRANSCRIPT_TAIL_BYTES = 131072`).
* Subprocess polls (`coord_cli.py prs`, `backlog`, `worktrees`, `info`, `gh issue list --json number,title,state,labels,url,closedAt`, and Language Server RPCs) run asynchronously on 15s–60s TTLs.

### 7.2 High-Water Outcome Ledger (`LedgerStore`) and `archive.jsonl` Ingestion

Before applying `merged_retention_hours` filtering, `buildFullState` merges compacted `archive.jsonl` records with live `transitions.jsonl` and `board.jsonl` entries and snapshots all reconstructed tickets into `<sidecar_data>/ledger.jsonl`. `LedgerStore` preserves monotonic high-water marks on `steps`, `quota429Count`, `testRounds`, `advRounds`, `bounceCycles`, `bounceOrigins`, and model family pairings, ensuring that both `"N aged >24h"` column counts and Scorecard metrics remain complete even if the sidecar starts on a fresh machine after CLI compaction has already emptied `transitions.jsonl`.

### 7.3 Compact Quota Strip, Link Hardening, and Poll-Safe UX (`sidecars/board/app.js`)

* **Compact Collapsible Quota Bar:** Multiple quota reset buckets collapse into a single ~28px vendor-family summary bar (`▾ N pools` expands individual reset cards and daemon pills) so Kanban cards retain vertical screen space in narrow side panes.
* **Auto-Hidden Demo Toggle & Dynamic Settle UI:** The `Demo Mode` button renders on empty/new boards and hides automatically once a live swarm or local board is active. Gate 5 headers and cards compute settle labels dynamically from `repo.settleSeconds` and hide countdown bars when `settle_seconds == 0`.
* **External `safeHref` & Host `file://` Bridge:** All external anchor `href` attributes pass through `safeHref()` (`http://` and `https://` allowlist), while `file://` local Markdown ticket URLs render `<button data-open-file="...">` elements wired to `window.sidecar.openFile` so local specs open cleanly inside the host editor.
* **Poll-Resilient Tooltips:** A single `<body>`-mounted `#floating-tooltip` synced via `syncTooltipAtPointer()` (`document.elementFromPoint`) keeps hover tooltips stable across 1–2.5s DOM refreshes.

## 8. Security, Safety, and Open-Source Hygiene

* **Production & Branch Safety:** Role playbooks, `verify-gate`, and `prs` safety holds (`dry_run`, `auto_merge`) prevent production mutations, history rewrites on PR branches, and high-entropy test secrets. Bot PR self-approval is limited to `bot_logins` touching allowlisted dependency manifests/lockfiles verified in a detached scratch worktree.
* **Subprocess & Webview Hardening:** `coord_cli.py` and `main.mjs` execute `git`, `gh`, `agentapi`, and `python3` with argument arrays (`subprocess.run([...])`, `execFile(...)`) and bounded timeouts rather than interpolated shell strings; `docs/architecture.html` and the inlined board bundle make zero external CDN requests; anchor URLs enforce `safeHref()`.
* **Hygiene Gate (`scripts/oss_hygiene.py`):** Enforced in `.githooks/pre-commit`, `./scripts/check.sh`, and CI to verify unmodified Apache-2.0 `LICENSE`, CLA/disclaimer notices, Google LLC Apache-2.0 headers across source files, zero binary artifacts, and zero leaked internal domains, shortlinks, emails, codenames, or tokens.

## 9. Testing and Verification Architecture

Running `./scripts/check.sh` executes the full offline verification suite in under 15 seconds with zero network access:

1. **Repository Hygiene (`scripts/oss_hygiene.py` + `tests/python/test_oss_hygiene.py`):** Verifies Apache-2.0 headers, root `LICENSE` integrity, and leak/token detection across all tracked and non-ignored files.
2. **Python Static Analysis & Unit Suites (`tests/python/test_coord_cli.py`, `test_workflows.py`):** Runs `ruff format --check` and `ruff check` (when installed) plus 33 `unittest` cases exercising `init`/`info`, `coordinator.local.json` overrides, `github`/`local`/`command` backlog adapters, YAML frontmatter and body `ticket --set-state` updates, `prs` (`settle_seconds: 0`, `dry_run`, `auto_merge`, solo-repo `READY_TO_MERGE`, 5-bucket origins, pure-main merges), `models` and `spawn-reviewer` cross-family selection, `verify-gate` drift/lock/deletion guards, `flock` `transitions.jsonl`/`board.jsonl`, `archive.jsonl` compaction, `record-escape` deduplication, area `pitfalls`, and balanced workflow prompt generation using temporary git repos and stubbed CLI binaries.
3. **Node.js Syntax & Sidecar Suites (`tests/node/board.test.mjs`, `plugin_manifest.test.mjs`):** Runs `node --check` on `main.mjs`, `demo_fixtures.mjs`, and `app.js`, followed by 31 `node:test` cases covering `plugin.json`/`sidecar.json` (`v0.1.0`) and `SKILL.md` manifests, inlined `buildBoardHtml()` bundling, macOS `realpathSync` workspace resolution, `GetAvailableModels` catalog mapping, `set_cross_family` persistence, `summarizeTranscriptSteps` `ERROR_MESSAGE`/503 capacity error surfacing and recovery, 3-layer gate precedence, comma-separated multi-PR `MERGED` lists, compound multi-issue workers/PRs, reopened multi-phase umbrella issues, guarded worktree Gate 2/3 diff progress, external tracker and `file://` ticket URLs (`safeHref`), `settle_seconds: 0` UI/state handling, closed-issue `mergedAtMs` fallbacks, Gate 0 suppression of aged merged tickets, and `archive.jsonl` preservation of `expiredMergedCount` and `LedgerStore` scorecard history.
