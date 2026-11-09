# Product Requirements Document: Swarm Coordinator

## 1. Overview and Product Vision

Swarm Coordinator is an Apache-licensed Antigravity plugin (v0.1.0) that takes a repository backlog from GitHub Issues, local Markdown spec tickets, or an external tracker CLI to human-ready pull requests or verified local branches using a coordinated group of agents. It pairs a 6-Gate orchestration skill with a dependency-free Python CLI and a live Kanban and continuous-improvement scorecard sidecar.

Teams running parallel coding agents rarely stall on raw code generation; they stall on file collisions, weak self-grading, review loops, and mistimed merges. Swarm Coordinator assigns one Coordinator agent to own wave selection, file-lock isolation, cross-vendor model routing, round circuit breakers, and merge order.

Human maintainers keep full control over product decisions, public contracts, and merge policy. Routine TDD loops, branch syncs, and post-CI checks run unattended while operators supervise from a compact sidecar board.

## 2. Problem Statement

Parallel agents editing one Git repository run into five recurring failure modes:

### 2.1 Concurrent File Collisions

Separate workers pick up related tickets and edit the same source files, lockfiles, or database schemas at the same time. Parallel agent compute turns into merge conflicts and broken sibling branches.

### 2.2 Same-Model Blind Spots

Letting one model family draft the plan, write the tests, write the implementation, and review its own pull request leaves blind spots intact. False verification claims in pull request descriptions also slip past CI when no independent grader checks the diff against the prose.

### 2.3 Endless Review Ping-Pong

Unbounded worker-to-reviewer loops burn model quota on subjective style nits and shifting goalposts. One pass invents new preferences on untouched lines in Round 3, or asks the developer to undo a change requested in Round 1.

### 2.4 Premature and Out-of-Order Merges

Merging a pull request seconds after CI turns green misses asynchronous review bots that post inline comments 1 to 4 minutes later. Merging shared configuration or schema files ahead of disjoint leaf pull requests also dirties sibling branches and triggers avoidable rebuilds.

### 2.5 Evaporating Review Lessons

Human reviewers still catch subtle defects after automated gates pass, yet those lessons usually stay buried inside closed pull request threads. Later waves repeat the same mistake in neighboring modules.

## 3. Target Users and Personas

| Persona | Context and Needs | Primary Touchpoints |
| :--- | :--- | :--- |
| Solo Maintainer or Tech Lead | Owns an active repository (with or without branch-protection review requirements) and wants parallel throughput, cross-model review rigor, and configurable auto-merge or manual-hold behavior. | Kanban Pipeline view, compact quota bar, `Cross-Model: ON / OFF` toggle, solo-repo `READY_TO_MERGE` or `auto_merge: false` hold. |
| Team Engineer on a Shared Repo | Works alongside human teammates or enterprise tooling and needs workers to respect teammate branches, review rules, and gitignored machine-local CLI overrides (`coordinator.local.json`). | Gate 0 Up Next queue, file-lock warnings, Gate 5 Human Review Queue, `dry_run` and `settle_seconds` controls. |
| Spec-First Builder or Evaluator | Runs offline waves from local Markdown tickets in `.agents/coordinator/tickets/*.md` (delivering to `local_branch` or GitHub PRs) or evaluates the UI before configuring a live repository. | `coord_cli.py init --local-tickets`, `file://` ticket links, Showcase Demo Mode (`?demo=1`, hidden once a live board loads). |

## 4. Goals and Non-Goals

### 4.1 Goals

* Deliver predictable multi-agent throughput from backlog ticket to verified pull request (`github_pr`) or local branch (`local_branch`) through a strict 6-Gate pipeline.
* Prevent sibling collisions before code is written using in-flight file locks computed from open pull requests, active git worktrees, and sibling wave plans.
* Catch spec omissions, tautological tests, and inaccurate pull request claims with read-only Test-Expert and cross-family Adversarial reviewers (`swarm` or `coord_cli.py spawn-reviewer`), with a one-click operator override when a model pool runs low under deadline pressure.
* Bound token spend and cycle time via hard round caps, delta-scoped re-reviews, and a 15% cross-family quota reserve.
* Keep the active Kanban board focused via automatic 24-hour Gate 6 card aging (`merged_retention_hours`) and `archive.jsonl` compaction while preserving complete all-time and last-20 metrics in the Scorecard.
* Run out of the box on Python 3.10+ and Node.js 20+ with zero third-party packages across GitHub.com, GitHub Enterprise Server, offline local Markdown tickets, and external JSON tracker CLIs.

### 4.2 Non-Goals

* Unattended production deployments, live database mutations, or cloud infrastructure changes without explicit operator approval.
* Autonomous guesses on ambiguous product requirements, public API changes, or architectural trade-offs.
* Bypassing repository branch protection or overriding human teammate review threads.
* Requiring external SaaS services, external databases, or third-party runtime dependencies.

## 5. User Journeys

### 5.1 One-Command Bootstrap and Machine-Local Overrides

Clone the plugin into Antigravity and run `coord_cli.py init` on a target Git repository (`--local-tickets` if working from local Markdown specs). The CLI detects the remote URL, default branch, and test gate command, writes `.agents/coordinator/coordinator.json` and `.agents/coordinator/review-pitfalls.md`, and gitignores `.agents/coordinator/coordinator.local.json`, `nit-backlog.md`, and `runtime/`.

Environment-specific settings—such as custom GitHub CLI wrappers (`gh_cli`), `settle_seconds: 0` on repositories without post-CI bots, `dry_run: true`, `auto_merge: false`, or empty `default_reviewers`—live in `coordinator.local.json` so committed repository config stays clean.

### 5.2 Multi-Source Wave Triage and Pre-Gate Exploration

At the top of the Pipeline view, the collapsible Gate 0 Up Next strip displays the active backlog adapter (`github`, `local`, or `command`), surfaces any token-scope warnings, and splits open work into disjoint ready tickets versus soft-ready tickets behind open blockers or locked files. Clicking a `#<N>` badge opens external tracker URLs in a browser tab or opens local `file://` Markdown tickets directly in the Antigravity host editor. Operators can dispatch one ticket or launch an entire disjoint wave in one click.

Before coding complex security, concurrency, or layout work, operators can trigger the read-only Plan-of-3 competition or the throwaway UI Prototype-of-3 branch workflow from the CLI or Peek Drawer.

### 5.3 Progression Through the 6-Gate Pipeline

Every dispatched ticket advances through Gates 1 to 6 in order:

1. **Gate 1 (Scope and File Locks):** `dev-<N>` drafts numbered acceptance criteria (`AC1..ACk`) and `ASSIGNED_FILES` with zero overlap against in-flight locks. Pure documentation or metadata edits matching `fast_track_globs` skip Gate 2 only.
2. **Gate 2 (Red Tests and Blind Audit):** `dev-<N>` writes failing behavioral tests at public seams, audited 1-for-1 against `AC1..ACk` by a read-only `test-rev-<N>` reviewer without seeing the author's prose pitch.
3. **Gate 3 (Green Implementation and Scope Check):** `dev-<N>` implements the minimal fix inside an isolated git worktree, passes `coord_cli.py verify-gate` (checking test pass, assigned-file scope, locked-file collisions, and test-deletion guards), and either opens a quiet Draft pull request (`github_pr`) or records a verified branch commit (`local_branch`).
4. **Gate 4 (Independent Adversarial Review):** `adv-rev-<N>` audits both the diff and pull request claims from an opposite model vendor family via `swarm` or `coord_cli.py spawn-reviewer` (`agentapi`) when `cross_family_review` is enabled and quota is at least `min_cross_family_quota_pct` (15%), or from a fresh-context high-tier subagent when single-vendor or overridden. Blocking findings carry a 5-bucket `ORIGIN:` tag; non-blocking polish goes to the nit collector.
5. **Gate 5 (Settle, Safety Holds, and Merge):** In `local_branch` mode, verified branches merge cleanly into `base_branch` (or hold for inspection when `dry_run` is true or `auto_merge` is false). In `github_pr` mode, the Coordinator flips the PR Ready and hands off to `pr-mgr`, which enforces `settle_seconds` (300s default, `0` when disabled), honors `DRY_RUN_NO_REVIEWER_PING`, `DRY_RUN_HOLD`, and `READY_FOR_MANUAL_MERGE`, transitions solo-maintainer repositories (`default_reviewers: []` with no branch-protection review requirement) straight to `READY_TO_MERGE` once Gate 4 and CI settle pass, and batch-drains approved PRs leaf-first.
6. **Gate 6 (Cleanup, Retention Aging, and Next Wave):** Merged worktrees prune automatically, local Markdown tickets flip to `done`, lessons append to `review-pitfalls.md`, and merged cards older than `merged_retention_hours` (default 24h) age off the active Kanban columns (compacting into `runtime/archive.jsonl`) without re-entering Gate 0 or disappearing from the Scorecard.

### 5.4 Live Supervision in Compact Sidecar Views

The sidecar renders inside both the right-hand AuxPane (`/`) and full Sidebar (`/dashboard`) using a single-file inlined HTML bundle authenticated with Antigravity's `X-Sidecar-Token` gateway. A compact single-line vendor quota strip summarizes pool headroom and expands on click to show individual reset windows and standing daemons (`pr-mgr`, `monitor`). Operators can toggle `Cross-Model: ON / OFF` live from the toolbar, inspect transcripts and acceptance criteria in the Peek Drawer, or clear circuit-breaker escalations in one click. Showcase Demo Mode (`?demo=1`) is available on empty setups and hides automatically once a live swarm or local board is present.

### 5.5 Continuous Improvement and Human Escape Flywheel

The Scorecard view tracks performance across `All Time` and `Last 20 Tickets`, combining live snapshots and compacted `archive.jsonl` history in `LedgerStore`. It surfaces Gate 4 first-pass clean rates, 5-bucket bounce origins, the `devFamily × advFamily` pairing matrix, and deduplicated post-Gate-4 human review escapes (`human_escapes.jsonl`), letting operators graduate recurring catches into deterministic `verify-gate` checks or area-tagged pitfalls.

## 6. Functional Requirements

| ID | Area | Requirement | Priority |
| :--- | :--- | :--- | :--- |
| FR-01 | Bootstrap & Local Overrides | Initialize `coordinator.json`, `review-pitfalls.md`, and self-healing `.gitignore` entries covering `coordinator.local.json`, `nit-backlog.md`, and `runtime/`, union-merging `bot_logins` across config layers. | P0 |
| FR-02 | Pluggable Backlogs | Support `github`, `local` Markdown (`.agents/coordinator/tickets/*.md` with body or YAML frontmatter status), and external JSON `command` adapters (`auto` checks `backlog_command` before `tickets_dir`), plus unified `coord_cli.py ticket <N> [--set-state ...]`. | P0 |
| FR-03 | Delivery Modes & Worktrees | Support both `github_pr` and offline `local_branch` delivery inside isolated per-ticket git worktrees configured with `zdiff3` and `rerere`, pruning merged checkouts safely. | P0 |
| FR-04 | Dual Board Runtime | Coordinate over native Antigravity `swarm` boards when present and fall back automatically to file-locked `.agents/coordinator/runtime/board.jsonl` and `members.json`. | P0 |
| FR-05 | Typed Gate Transitions | Persist schema-validated gate events in `runtime/transitions.jsonl` so multi-PR status summaries never bleed state across sibling tickets. | P0 |
| FR-06 | Cross-Model Routing & Override | Discover real catalog model IDs and live quota pools (`coord_cli.py models`), spawn cross-vendor reviewers via `swarm` or `coord_cli.py spawn-reviewer` (`agentapi`) with a 15% reserve floor, and expose a live `Cross-Model: ON / OFF` toolbar override in `coordinator.local.json`. | P0 |
| FR-07 | Gate 2 Blind Test Audit | Require failing behavioral tests mapped 1-for-1 to `AC1..ACk` and approved by an independent read-only Test-Expert Reviewer before implementation, except on `fast_track_globs`. | P0 |
| FR-08 | Scope & Drift Verification | Enforce `verify-gate` checks before PR or branch handoff to block unassigned file edits, locked-file overlaps, failing `gate_command` runs, and unapproved test deletions. | P0 |
| FR-09 | Adversarial Review & Origins | Audit every Draft PR or local branch diff (plus PR body claims) with an independent Adversarial Reviewer, tagging change requests with `SPEC`, `PLAN`, `WEAK_TESTS`, `CODE_BUG`, or `INFRA`. | P0 |
| FR-10 | Loop Circuit Breakers | Enforce delta-only Round 2+ re-reviews and hard caps of 2 Gate 2 rounds, 3 Draft Gate 4 rounds, and 2 post-Ready bounces (`LOOP_CAP_REACHED`, `REVIEW_CONFLICT`). | P0 |
| FR-11 | Settle, Holds & Solo Merge | Support configurable `settle_seconds` (including `0`), `dry_run` (`DRY_RUN_NO_REVIEWER_PING`, `DRY_RUN_HOLD`) and `auto_merge: false` (`READY_FOR_MANUAL_MERGE`) holds, solo-repo `READY_TO_MERGE` when `default_reviewers` is `[]` and no branch-protection review is required, and leaf-first batch squash-merges. | P0 |
| FR-12 | Pre-Gate Best-of-3 | Provide optional read-only Plan-of-3 and throwaway-branch UI Prototype-of-3 (`?variant=A\|B\|C`) workflows with `invoke_subagent` fallbacks. | P1 |
| FR-13 | Token-Safe Inlined Sidecar | Inline CSS and JS into `buildBoardHtml()` so `X-Sidecar-Token` webviews render without unauthenticated subresource fetches, featuring a compact collapsible quota bar, `safeHref` external links, and host `openFile` handling for `file://` tickets. | P0 |
| FR-14 | Live Operator Controls | Expose 23 UI actions including directives, `set_cross_family`, ticket pause/resume, model swaps, circuit-breaker overrides, re-reviews, Gate 0 wave dispatch, and fast-drain merges. | P1 |
| FR-15 | 24h Gate 6 Aging & Archive | Age merged cards (including closed-issue fallbacks) off active Kanban columns after `merged_retention_hours` (default 24h), compact expired records into `runtime/archive.jsonl`, keep aged tickets out of Gate 0 Up Next, and preserve `"N aged >24h"` counts and Scorecard history. | P0 |
| FR-16 | Scorecard & Escape Flywheel | Capture post-Gate-4 human review escapes in `human_escapes.jsonl`, compute `All Time` and `Last 20 Tickets` KPIs and vendor pairing matrices, and graduate repeat defects into checks or pitfalls. | P1 |
| FR-17 | Showcase Demo Mode | Serve deterministic sample pipeline and scorecard state via `?demo=1` for new setups while hiding the Demo Mode toggle whenever a live board is active. | P1 |

## 7. Safety Guardrails and Human Escalation Contract

Workers execute bounded coding, review, and verification tasks; human operators own product, security, and release boundaries.

### 7.1 Mandatory Escalation Triggers

The Coordinator pauses only the affected ticket and asks the user in chat when any of these four conditions arise:

1. **Ambiguous requirements:** Issue text, specs, or ADRs leave a product, API, schema, or UX choice unresolved.
2. **Production or contract blast radius:** Any change requiring live database edits, cloud resource mutations, secret changes, or post-merge operator steps (which must be documented under `## Merge Danger` in the PR body and never run by workers).
3. **Destructive git or teammate impact:** Any action that would force-push an open PR branch or overwrite a human teammate's commits.
4. **Unconverged review dispute:** A ticket hits `LOOP_CAP_REACHED` or `REVIEW_CONFLICT` over a real design trade-off rather than a deferrable nit.

### 7.2 Non-Negotiable Operational Invariants

* Workers never mutate production databases, cloud environments, or release tags.
* Open pull request branches use forward commits and `origin/<base_branch>` merges only—never `--force`, `--amend`, or interactive rebases.
* Test fixtures use low-entropy placeholder strings so repository secret scanners pass across full git history.
* Human review threads are never auto-resolved without a verified fix and Coordinator authorization; automated bot PR self-approval is restricted to allowlisted lockfile and dependency-manifest updates verified in a detached worktree.

## 8. Success Metrics

The Continuous-Improvement Scorecard computes pipeline health metrics directly from `LedgerStore`, `archive.jsonl`, and `human_escapes.jsonl`:

| Metric | Definition | Target Direction |
| :--- | :--- | :--- |
| Gate 4 First-Pass Rate | Share of Draft PRs or local branches earning independent Adversarial LGTM on Round 1 with zero bounce origins. | Upward across waves as pitfalls graduate into deterministic checks. |
| Human Review Escape Rate | Share of Gate-4-approved PRs where a human reviewer subsequently requests changes. | Downward toward zero on repeat defect classes. |
| Bounce Origin Concentration | Distribution of Gate 4 and Gate 5 findings across `SPEC`, `PLAN`, `WEAK_TESTS`, `CODE_BUG`, and `INFRA`. | Away from repeatable `WEAK_TESTS` and `CODE_BUG` defects. |
| Loop Cap Escalation Rate | Share of tickets hitting `LOOP_CAP_REACHED` or `REVIEW_CONFLICT` instead of converging within round caps. | Below 5% of dispatched tickets. |
| Post-Approval Drain Latency | Elapsed time from human approval (or solo-repo readiness) and configured `settle_seconds` completion to base-branch merge. | Single-sweep leaf-first batch drain without redundant trial merges. |
| Time to First Coordinated Wave | Setup time from cloning the plugin to initializing a repository and viewing live sidecar state. | Under 5 minutes with zero third-party package installs. |

## 9. Release Scope and Future Roadmap

### 9.1 Current Release Scope (v0.1.0)

* Zero-dependency `coord_cli.py` (19 subcommands) supporting `init`, `info`, `coordinator.local.json` overrides, `github` / `local` / `command` backlogs, `ticket` lookup and state updates (body and YAML frontmatter), `prs` (`settle_seconds: 0`, `dry_run` / `auto_merge` holds, solo-repo `READY_TO_MERGE`), `models` and `spawn-reviewer` (`agentapi` cross-model spawning), `register-worker`, `verify-gate`, `worktrees`, `transition`, `board`, `record-escape` / `escapes`, `pitfalls`, `append-nits`, `sync-board`, `set-status`, `resolve-thread`, and `archive.jsonl` compaction.
* Six-gate `SKILL.md` with four role playbooks (`dev`, `test-rev`, `adv-rev`, `pr-mgr`), `github_pr` and `local_branch` delivery modes, cross-vendor Gate 2 / Gate 4 review routing with operator override, and Plan-of-3 / UI Prototype-of-3 workflows.
* Dependency-free Node.js ESM sidecar serving an `X-Sidecar-Token`-safe inlined UI in AuxPane and Sidebar views with a compact collapsible quota bar, `Cross-Model: ON / OFF` toggle, Gate 0 Up Next strip, Gate 5 Human Review Queue, 24-hour Gate 6 aging backed by `archive.jsonl`, Continuous-Improvement Scorecard (`All Time` and `Last 20 Tickets`), and auto-hiding Showcase Demo Mode.
* Apache-2.0 hygiene verification (`scripts/oss_hygiene.py`) and offline Python + Node.js test suites (`scripts/check.sh`).

### 9.2 Future Considerations

* Bidirectional status write-backs for external tracker CLIs (`backlog_source: "command"`).
* Standalone HTML scorecard export snapshots for release retrospectives.
* Automated lint rule or `verify-gate` check scaffolding when graduating recurring pitfalls from the Scorecard.
