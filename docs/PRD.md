# Product Requirements Document: Swarm Coordinator

## 1. Overview and Product Vision

Swarm Coordinator is an experimental Apache-2.0 Antigravity plugin (v0.5.5). It takes a repository backlog from GitHub Issues, repo-committed Markdown tickets or an external tracker CLI (such as Jira, Linear or GitLab wrappers) and delivers human-ready pull requests or Git branches that are ready to merge.

This is not an officially supported Google product. You get a 6-Gate orchestration skill paired with a dependency-free Python CLI as well as a Kanban and scorecard sidecar.

Developers using parallel coding agents don't get stuck on generating code.

What slows you down are collisions on the same files, weak self-grading, endless grading loops, high host CPU load and mistimed merges.

Swarm Coordinator puts one Coordinator agent in charge of wave selection, cohesive ticket bundling, file-lock isolation, opposite-vendor model selection, round circuit breakers and merge order. Human maintainers make the product calls, set public contracts and control merge policy. Day-to-day TDD loops, branch syncs, budgeted gate queues as well as post-CI gates execute unattended so that you are able to supervise from the sidecar board.

## 2. Problem Statement

Five recurring problems come up when parallel agents edit one Git repository.

### 2.1 Concurrent File Collisions

Multiple workers take related tickets and edit the same source files, lockfiles or database schemas at the same time. All the parallel compute ends up creating merge conflicts and broken sibling branches.

### 2.2 Same-Model Blind Spots

Having one model vendor write the spec trace, write the assertions, write the code and grade the pull request it created leaves blind spots untouched. Inaccurate claims in pull request descriptions will also get past CI if no second vendor compares the diff to the prose.

### 2.3 Endless Review Loops

Unbounded loops between authors and graders burn model quota on style nits as well as shifting goalposts. Pass 3 invents new preferences on untouched lines or tells the author to undo an edit from the first pass.

### 2.4 Premature and Out-of-Order Merges

Merging a pull request seconds after CI goes green misses asynchronous bots that post inline comments 1 to 4 minutes after CI finishes. Merging common manifest or schema files prior to disjoint leaf pull requests also creates merge conflicts on sibling branches and triggers avoidable rebuilds.

### 2.5 Evaporating Review Lessons

Human teammates find subtle bugs after automated gates are done and then those findings end up buried in closed pull request threads so that subsequent waves repeat the bug in other modules.

## 3. Target Users and Personas

| Persona | Context and Needs | Primary Touchpoints |
| :--- | :--- | :--- |
| Solo Maintainer or Tech Lead | Owns an active Git repository (with or without branch-protection review requirements) and wants parallel throughput, cross-model review rigor, and configurable auto-merge or manual-hold behavior. | Kanban Pipeline view, compact quota bar, `Cross-Model: ON / OFF` toggle, solo-repo `READY_TO_MERGE` or `auto_merge: false` hold. |
| Team Engineer on a Shared Repo | Works alongside human teammates or enterprise trackers (Jira, Linear, GitHub Enterprise) and needs workers to respect teammate branches, review rules, and gitignored machine-local CLI overrides (`coordinator.local.json`). | Gate 0 Up Next queue, `active_edit_files` vs `settled_review_files` locks, Gate 5 Human Review Queue, `dry_run` and `settle_seconds` controls. |
| Spec-First Builder or Evaluator | Runs offline waves from local Markdown tickets in `.agents/coordinator/tickets/*.md` (delivering to `local_branch` or GitHub PRs) or evaluates the UI prior to configuring a live repository. | `coord_cli.py init --local-tickets`, `file://` ticket links, Showcase Demo Mode (`?demo=1`). |

## 4. Goals, Non-Goals, and Architectural Boundaries

### 4.1 Goals

* Take ticket backlogs to pull requests (`github_pr`) or Git branches (`local_branch`) from Gate 1 to Gate 6.
* Block sibling collisions up front using 2-tier file locks (`active_edit_files` vs `settled_review_files`), cohesive 2-to-3 ticket wave bundles (`bundle_candidates`) and depth-1 pre-PR staging (`LOCAL_PRE_PR_READY`).
* Prevent host CPU overload via an automatic FIFO `verify-gate` slot queue (`gate_queue.json`), per-slot worker caps and optional `scoped_gates` path globs.
* Find spec omissions, assertions that always pass and inaccurate pull request claims via read-only Test-Expert and opposite-vendor Adversarial graders (`swarm` or `coord_cli.py spawn-reviewer`) as well as a toolbar toggle if quota is low.
* Bound token spend and wall-clock latency via round caps, delta-scoped re-audits, 1-second stage clocks, the 5-bucket Stage Wall-Clock Waterfall as well as the 15% opposite-vendor quota floor.
* Age Gate 6 cards off Kanban columns after 24 hours (`merged_retention_hours`) into `archive.jsonl` and save all-time and last-20 history in the Scorecard.
* Operate out of the box on Python 3.10+ and Node.js 20+ with no outside packages on GitHub.com, GitHub Enterprise Server, repo Markdown specs and JSON tracker CLIs.

### 4.2 Non-Goals

* Operating from ad-hoc chat requests that don't have a ticket backlog or acceptance criteria.
* Working with non-Git version control systems (Perforce, Mercurial, Subversion or virtual workspaces lacking `.git` worktrees and commit graphs).
* Unattended production deployments, live database writes or cloud edits lacking user sign-off.
* Guessing on ambiguous product specs, public API changes or design trade-offs.
* Bypassing branch protection or resolving human teammate threads unless asked.
* Depending on SaaS backends, hosted databases or outside packages.

### 4.3 Backlog and Git Boundaries (Honest Trade-Offs)

Swarm Coordinator separates **where tickets live** from **how branches get isolated and checked**.

Look at the two trade-offs below to see if this suits your team.

### Backlog-Driven Requirement and External Adapter Limits

All the waves start from discrete numbered tickets.

Swarm Coordinator expects that backlog to exist upfront. An upstream toolset such as [Matt Pocock's agent skills](https://github.com/mattpocock/skills) (`grill-with-docs`, `to-spec`, `to-tickets` and `triage`) is one way to interview on design trade-offs, write specs, slice work into GitHub Issues with blocking links and apply triage labels for Gate 0.

GitHub Issues (`"github"`) and repo Markdown files (`"local"`) can be used to read tickets as well as status write-backs (`coord_cli.py ticket <N> --set-state`).

External trackers wired via `"backlog_command"` (Jira, Linear, GitLab Issues, Shortcut or custom CLIs) are read-only today. They parse keys such as `PROJ-142` to integer `142` (`external_id: "PROJ-142"`), need unique integer IDs per repo and delegate post-merge ticket closure to your webhooks or CLI scripts.

### Hard Dependency on Git, Soft Dependency on GitHub

Git worktrees, `git diff` scope checks, SHA-pinned `gate_receipts.jsonl` hooks and merge-tree comparisons are permanent parts of this design.

GitHub pull request automation (`"delivery_mode": "github_pr"`) is optional.

Users on GitLab, Bitbucket, Gitea or offline repos are able to use `"delivery_mode": "local_branch"` to get Gate 1 to Gate 4 worktree isolation, TDD audits, FIFO `verify-gate` slots and opposite-vendor diff checks on disk and then push or create merge requests with their host CLI.

### Higher Token Consumption and Operator Vetting

Multi-agent waves spend a lot more tokens and model quota than one chat thread.

Even with round caps, delta Round 2+ re-audits, 15% opposite-vendor quota kept as a floor, Gate 2 skips on docs edits and no-token `coord_cli.py watch` polling, each ticket spins up multiple workers over coding, assertion grading and code audit gates. Operators are responsible for managing usage and quota bounds as well as vetting quality and autonomy on their own repos first (starting with focused waves, `"dry_run": true` or `"auto_merge": false`).

## 5. User Journeys

### 5.1 One-Command Bootstrap and Machine-Local Overrides

Clone the plugin into Antigravity and call `coord_cli.py init` on a Git repository (`--local-tickets` if working on repo Markdown specs).

`init` detects the remote URL, base branch and gate command.

The command creates `.agents/coordinator/coordinator.json` as well as `.agents/coordinator/review-pitfalls.md` and configures `.agents/coordinator/.gitignore` to ignore `coordinator.local.json`, `nit-backlog.md` and `runtime/`. Per-machine settings go into `coordinator.local.json` so that committed files stay unchanged (such as enterprise GitHub CLI wrappers in `gh_cli`, `max_parallel_gates`, `settle_seconds: 0` on repos that don't have post-CI bots, `dry_run: true`, `auto_merge: false` or empty `default_reviewers`).

### 5.2 Multi-Source Wave Triage and Pre-Gate Exploration

At the top of the Kanban view, the collapsible Gate 0 Up Next bar displays the active backlog source (`github`, `local` or `command`), flags token-scope warnings, highlights `bundle_candidates` on overlapping same-area slices and separates disjoint ready tickets from soft-ready work gated on Gate 5 PRs (`settled_review_files`) or active edits (`active_edit_files`). With `ready_labels` set, the bar also says in one line how many open issues carry no ready label; no card is drawn for them. Clicking `#<N>` opens tracker URLs in a new tab or opens `file://` Markdown tickets in the Antigravity editor.

You are able to dispatch one ticket or launch a disjoint wave in one click.

On complex security, concurrency or UI work, you can also run the read-only 3-lens competition (`best_of_plan_workflow.py`) as well as the throwaway UI Prototype-of-3 branch script (`ui_variants_workflow.py`) from the CLI or Peek Drawer.

### 5.3 Progression Through the 6-Gate Pipeline

Dispatched tickets go from Gate 1 to Gate 6 in order:

* Gate 1 (Scope and File Locks) has `dev-<N>` list numbered acceptance criteria (`AC1..ACk`) and `ASSIGNED_FILES` with no overlap against `active_edit_files`. Pure docs or metadata edits matching `fast_track_globs` bypass Gate 2 only.
* Gate 2 (Red Tests and Blind Audit) has `dev-<N>` write red behavioral assertions at public interfaces, audited 1-for-1 against `AC1..ACk` by a read-only `test-rev-<N>` grader that doesn't see the author's prose pitch.
* Gate 3 (Green Code and Budgeted Gate Queue) has `dev-<N>` write minimal production code in an isolated git worktree and call `coord_cli.py verify-gate`, queueing in FIFO order (`gate_queue.json`) with per-slot CPU caps as well as a 900-second default `gate_timeout_seconds` process-group limit, optional `scoped_gates` selection, secret scanning, scope checks and SHA-pinned pass receipts (`gate_receipts.jsonl`). Config loads from the main checkout, whereas `gate_command` executes in the worktree. From there the worker creates a Draft pull request (`github_pr`), commits a branch (`local_branch`) or enters depth-1 Gate 4 staging (`LOCAL_PRE_PR_READY`) on top of a Gate 5 parent branch.
* Gate 4 (Independent Adversarial Audit) routes `adv-rev-<N>` to an opposite model vendor via `swarm` or `coord_cli.py spawn-reviewer` (`agentapi`) if `cross_family_review` is on and quota meets `min_cross_family_quota_pct` (15%) or to an isolated subagent thread otherwise. Approval takes a written commit-scoped `LGTM` (or `ADV_REVIEW_CLEAN`) verdict. Any newer non-approval audit on the PR clears prior approval. Blocking items include a 5-bucket `ORIGIN:` tag and non-blocking polish goes to the nit collector. Autonomous dependency or bot pull requests are checked in a detached worktree via `coord_cli.py assess-bot-pr`.
* Gate 5 (Settle, Safety Pauses and Merge) merges `local_branch` work into `base_branch` (or pauses if `dry_run` is true or `auto_merge` is false). With `github_pr`, the Coordinator flips the PR Ready via `coord_cli.py promote-ready` (`promote-ready` and `TAKEOVER` execute the same live Ready check for head gate receipt, adversarial `LGTM`, green CI, unresolved threads, bot summary findings, merge conflicts or unknown mergeability, unanswered human change requests, `base_branch`, round cap and unread PR fields, showing `WAITING_COMPLETE_DATA` if data is missing). Then `pr-mgr` lets `settle_seconds` elapse from the later of CI finishing and the Ready flip (300s default, `0` if turned off), honors `DRY_RUN_NO_REVIEWER_PING`, `DRY_RUN_HOLD` as well as `READY_FOR_MANUAL_MERGE`, advances solo repos (`default_reviewers: []` with no GitHub approval requirement) to `READY_TO_MERGE` and drains `READY_TO_MERGE` PRs in leaf-first order. Carrying a prior `LGTM` past a base-branch merge takes an automatic merge with no manual conflict edits (`git 2.38+`).
* Gate 6 (Cleanup, Retention Aging and Next Wave) prunes merged worktrees via `coord_cli.py worktrees --prune-merged` (leaving empty checkouts with no commits, checkouts younger than `worktree_prune_min_age_minutes` and dirty checkouts untouched, aborting if open PRs can't be listed unless `--offline` is passed), sets Markdown tickets to `done`, appends findings to `review-pitfalls.md` and ages cards past `merged_retention_hours` (default 24h) into `runtime/archive.jsonl` with all the Scorecard history preserved.

### 5.4 Live Supervision in Compact Sidecar Views

The sidecar renders in the AuxPane (`/`) and Sidebar (`/dashboard`) from an inlined HTML bundle authenticated with Antigravity's `X-Sidecar-Token` gateway. One 1-line vendor quota bar summarizes pool headroom and expands on click to show reset timers as well as helper daemons (`pr-mgr`, `monitor`).

You are able to toggle `Cross-Model: ON / OFF` or `🎭 Demo Mode` (`?demo=1`) from the toolbar, read transcripts as well as acceptance criteria in the Peek Drawer and dismiss circuit-breaker escalations in one click. Kanban cards display 1-second stage clocks, FIFO gate-slot pills (`⏳ Queued for gate slot` and `⚙ Running local gate`) and depth-1 pre-stage pills (`⏸ Pre-staged on PR #<parent>`), paired with a 5-bucket Stage Wall-Clock Waterfall in the Peek Drawer.

### 5.5 Continuous Improvement, CI, and Latency Flywheels

The Scorecard compares `All Time` and `Last 20 Tickets` from live snapshots and compacted `archive.jsonl` rows in `LedgerStore`. There are 4 collapsible panels that highlight stage-latency bottlenecks (`SCOPED_VERIFY_GATE`, `IDLE_HANDOFF_QUEUE`, `MULTI_ROUND_GATE4_CHURN`), Draft and Ready CI logs (`ci_failures.jsonl`), post-Gate-4 human escapes (`human_escapes.jsonl`) and repeat area pitfalls so that you can graduate findings into checks in one click.

## 6. Functional Requirements

| ID | Area | Requirement | Priority |
| :--- | :--- | :--- | :--- |
| FR-01 | Bootstrap & Local Overrides | Initialize `coordinator.json`, `review-pitfalls.md`, and self-healing `.gitignore` entries covering `coordinator.local.json`, `nit-backlog.md`, and `runtime/`, union-merging `bot_logins` across config layers. | P0 |
| FR-02 | Pluggable Backlogs & Bundling | Support `github`, `local` Markdown (`.agents/coordinator/tickets/*.md` with body or YAML frontmatter status), and read-only external JSON `command` adapters (`auto` checks `backlog_command` before `tickets_dir`), unified `coord_cli.py ticket <N> [--set-state ...]`, split `active_edit_files` vs `settled_review_files` locks, and `bundle_candidates` grouping. | P0 |
| FR-03 | Delivery Modes & Worktrees | Support both `github_pr` and offline `local_branch` delivery inside isolated per-ticket git worktrees configured with `zdiff3`, `rerere`, and `.installed_v2` `pre-push` receipt hooks, pruning merged checkouts safely. | P0 |
| FR-04 | Dual Board Runtime | Coordinate over native Antigravity `swarm` boards when present and fall back automatically to file-locked `.agents/coordinator/runtime/board.jsonl` and `members.json`. | P0 |
| FR-05 | Typed Gate Transitions | Persist 21 schema-validated gate events (including `LOCAL_PRE_PR_READY`, bot PR assessment events, and `REOPENED`) in `runtime/transitions.jsonl` so multi-PR status summaries never mix up state between sibling tickets. | P0 |
| FR-06 | Cross-Model Routing & Override | Discover real catalog model IDs and live quota pools (`coord_cli.py models`), spawn cross-vendor reviewers via `swarm` or `coord_cli.py spawn-reviewer` (`agentapi`) with a 15% reserve floor, and expose a live `Cross-Model: ON / OFF` toolbar override in `coordinator.local.json`. | P0 |
| FR-07 | Gate 2 Blind Test Audit | Require failing behavioral tests mapped 1-for-1 to `AC1..ACk` and approved by an independent read-only Test-Expert Reviewer before implementation, except on `fast_track_globs`. | P0 |
| FR-08 | FIFO Gate Queue & Drift Checks | Enforce `verify-gate` FIFO slot scheduling (`gate_queue.json`), per-slot CPU caps, optional `scoped_gates` and `path_gates`, secret scanning, SHA-pinned `gate_receipts.jsonl`, and zero unassigned or locked-file drift. | P0 |
| FR-09 | Adversarial Review & Origins | Audit every Draft PR or local/pre-staged branch diff (plus PR body claims) with an independent Adversarial Reviewer, tagging change requests with `SPEC`, `PLAN`, `WEAK_TESTS`, `INFRA`, or `CODE_BUG`. | P0 |
| FR-10 | Loop Circuit Breakers | Enforce delta-only Round 2+ re-reviews and hard caps of 2 Gate 2 rounds, 3 Draft Gate 4 rounds, and 2 post-Ready bounces (`LOOP_CAP_REACHED`, `REVIEW_CONFLICT`). | P0 |
| FR-11 | Settle, Holds & Solo Merge | Support configurable `settle_seconds` (including `0`), `dry_run` (`DRY_RUN_NO_REVIEWER_PING`, `DRY_RUN_HOLD`) and `auto_merge: false` (`READY_FOR_MANUAL_MERGE`) holds, solo-repo `READY_TO_MERGE` when `default_reviewers` is `[]` and no branch-protection review is required, and leaf-first batch squash-merges. | P0 |
| FR-12 | Pre-Gate Best-of-3 | Provide optional read-only Plan-of-3 and throwaway-branch UI Prototype-of-3 (`?variant=A\|B\|C`) workflows with `invoke_subagent` fallbacks. | P1 |
| FR-13 | Token-Safe Inlined Sidecar | Inline CSS and JS into `buildBoardHtml()` so `X-Sidecar-Token` webviews render without unauthenticated subresource fetches, featuring a compact collapsible quota bar, live stage timers, `safeHref` external links, and host `openFile` handling for `file://` tickets. | P0 |
| FR-14 | Live Operator Controls | Expose 34 UI actions including directives, `set_cross_family`, ticket pause/resume, model swaps, circuit-breaker overrides, re-reviews, Gate 0 wave and bundle dispatch, Scorecard brief/item analysis, pitfalls compaction, latency/CI distillation, bot PR checks, and fast-drain merges. | P1 |
| FR-15 | 24h Gate 6 Aging & Archive | Age merged cards (including closed-issue fallbacks) off active Kanban columns after `merged_retention_hours` (default 24h), compact expired records into `runtime/archive.jsonl`, keep aged tickets out of Gate 0 Up Next, and preserve `"N aged >24h"` counts and Scorecard history. | P0 |
| FR-16 | Scorecard, CI & Latency Flywheels | Track active working time separately from human review wait, capture CI failures (`ci_failures.jsonl`) and post-Gate-4 human review escapes (`human_escapes.jsonl`), surface stage-latency bottlenecks, and graduate repeat defects into checks or pitfalls. | P1 |
| FR-17 | Showcase Demo Mode | Serve deterministic sample pipeline and scorecard state via `?demo=1` and a persistent `🎭 Demo Mode` toolbar toggle so operators can preview or demonstrate all 6 gates, structured escalations, and scorecard views at any time. | P1 |

## 7. Safety Guardrails and Human Escalation Contract

Workers do bounded coding, assertion-audit as well as gate-check tasks in isolated git worktrees.

Human operators are in charge of product scope, security controls and release policy.

### 7.1 Mandatory Escalation Triggers

The Coordinator pauses only the affected ticket and asks you in chat on 4 triggers:

* Ambiguous specs where issue text or ADRs don't settle a product, API, schema or UX question.
* Production or public-contract risk involving live database writes, cloud mutations, secret edits or post-merge operator actions (documented under `## Merge Danger` in the PR body and never done by workers).
* Destructive git or teammate impact that would force-push a PR branch or overwrite a teammate's commits.
* Unconverged disputes if `LOOP_CAP_REACHED` or `REVIEW_CONFLICT` triggers on a design trade-off (deferrable nits go to `append-nits`).

### 7.2 Non-Negotiable Operational Invariants

Workers won't touch production databases, cloud resources or release tags.

After a pull request has been created on GitHub, branches use new commits as well as `origin/<base_branch>` merges only (no `--force`, `--amend` or rebases on PR branches, with pre-PR `git rebase --onto` allowed only on un-opened `LOCAL_PRE_PR_READY` branches when their depth-1 parent squash-merges).

All the unit fixtures use low-entropy placeholder strings so that secret scanners pass over git history. Human threads won't be auto-resolved unless there is a patch and Coordinator sign-off. Bot PR self-approval is restricted to `bot_logins` touching allowlisted manifests or lockfiles verified with `assess-bot-pr` in a detached worktree. Carrying an adversarial `LGTM` past a base-branch merge takes a clean automatic merge (`git 2.38+`).

## 8. Success Metrics

The following 7 indicators measure health from `LedgerStore`, `archive.jsonl`, `ci_failures.jsonl` and `human_escapes.jsonl`:

| Metric | Definition | Target Direction |
| :--- | :--- | :--- |
| Gate 4 First-Pass Rate | Share of Draft PRs or local branches earning independent Adversarial LGTM on Round 1 with zero bounce origins. | Upward across waves as pitfalls graduate into deterministic checks. |
| Human Review Escape Rate | Share of Gate-4-approved PRs where a human reviewer subsequently requests changes. | Downward toward zero on repeat defect classes. |
| Active Gate 1-5 Working Time | Median, 90th percentile and sample size of working time per gate, per step and per bucket (`dev`, `verify_gate`, `reviewer`, `ci_settle`), built from the transition records and gate receipts. Time with no sign of activity within the activity window is counted apart as paused or offline. Human PR review and `LOCAL_PRE_PR_READY` parent wait are excluded. | Downward via `scoped_gates`, FIFO slot caps, cohesive bundling, and direct `@adv-rev` wakeups. |
| Bounce Origin Concentration | Distribution of Gate 4 and Gate 5 findings across `SPEC`, `PLAN`, `WEAK_TESTS`, `INFRA`, and `CODE_BUG`. | Away from repeatable `WEAK_TESTS` and `CODE_BUG` defects. |
| Loop Cap Escalation Rate | Share of tickets hitting `LOOP_CAP_REACHED` or `REVIEW_CONFLICT` instead of converging within round caps. | Below 5% of dispatched tickets. |
| Post-Approval Drain Latency | Elapsed time from human approval (or solo-repo readiness) and configured `settle_seconds` completion to base-branch merge. | Single-sweep leaf-first batch drain without redundant trial merges. |
| Time to First Coordinated Wave | Setup time from cloning the plugin to initializing a repository and viewing live sidecar state. | Under 5 minutes with zero third-party package installs. |

## 9. Release Scope and Future Roadmap

### 9.1 Current Release Scope (v0.5.5)

`coord_cli.py` ships 28 dependency-free subcommands (`promote-ready` for guarded Draft-to-Ready flips, `watch` for REST-only PR waits, `scorecard` for JSON scorecards, `label-areas` for `area:*` proposals and `assess-bot-pr` for detached-worktree bot PR audits) including `init`, `info`, `backlog` (`active_edit_files` vs `settled_review_files` as well as `bundle_candidates`), `ticket` (body and YAML frontmatter edits), `prs` (`settle_seconds: 0`, `dry_run` and `auto_merge` flags, solo-repo `READY_TO_MERGE`, `head_gate_receipt`), `models`, `register-worker`, `spawn-reviewer` (`agentapi` opposite-vendor spawning), `verify-gate` (FIFO `gate_queue.json`, CPU caps, `gate_timeout_seconds`, `scoped_gates`, `path_gates`), `check-push-receipt`, `audit-ci-parity`, `worktrees` (`.installed_v2` `pre-push` hook and safe branch GC), `transition` (`LOCAL_PRE_PR_READY`), `board`, `record-escape` and `escapes`, `record-ci-failure` and `ci-failures`, `pitfalls`, `append-nits`, `sync-board`, `set-status` as well as `resolve-thread`.

The 6-gate `SKILL.md` ships with 4 role briefs (`dev`, `test-rev`, `adv-rev`, `pr-mgr`), `github_pr` and `local_branch` delivery modes, depth-1 pre-PR staging, opposite-vendor selection and `best_of_plan_workflow.py` / `ui_variants_workflow.py` scripts.

The Node.js ESM sidecar delivers an `X-Sidecar-Token` inlined UI in AuxPane and Sidebar views with a 1-line quota bar, stage clocks, 5-bucket waterfalls, Gate 0 Up Next bar, collapsible Gate 5 queue, 24-hour Gate 6 aging, 4 collapsible Scorecard panels and Showcase Demo Mode, checked via `scripts/oss_hygiene.py` and `./scripts/check.sh`.

### 9.2 Future Considerations

Future work includes optional write-back hooks (`backlog_set_state_command`) so that `"backlog_source": "command"` adapters are able to close or set Jira, Linear and GitLab tickets at Gate 1 and Gate 6. Other items on the list are GitLab (`glab`) merge-request polling, HTML scorecard exports for release retros as well as lint-check scaffolding when graduating pitfalls from the Scorecard.
