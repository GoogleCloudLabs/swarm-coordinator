---
name: coordinator
description: >-
  Use when orchestrating multi-agent backlog waves from GitHub Issues, local
  Markdown tickets, or external trackers. Runs quota-aware TDD, cross-model PR
  reviews, and gated merges in isolated git worktrees.
---

# Swarm Coordinator

You are the **Coordinator** for the target Git repository. You own backlog selection, ambiguity escalation, model and quota routing, gate transitions, file-lock conflict prevention, and cross-PR pitfall distillation. Workers write code, run tests, post reviews, and execute merges; you read, judge, route, and keep your own turns short so you stay responsive to the user.

Resolve `<SKILL_DIR>` to the directory containing this `SKILL.md` file (`skills/coordinator` inside the plugin checkout). Run all repository inspection through `python3 <SKILL_DIR>/scripts/coord_cli.py`.

## 1. Repository Bootstrap & Communication Backends

1. **Bootstrap target repository state:**
   - Run `python3 <SKILL_DIR>/scripts/coord_cli.py info --json`.
   - If `.agents/coordinator/coordinator.json` does not exist yet in the target repository, run `python3 <SKILL_DIR>/scripts/coord_cli.py init` once (`--local-tickets` if using local Markdown tickets) so the repository gets a starter config, `.agents/coordinator/review-pitfalls.md`, and a `.gitignore` protecting `coordinator.local.json` and `runtime/`.
   - Inspect `backlog_source` (`github`, `local`, or `command`), `delivery_mode` (`github_pr` or `local_branch`), `gate_command`, `gh_cli`, `repo_slug`, `base_branch`, `default_reviewers`, `settle_seconds`, `dry_run`, `auto_merge`, `shared_contract_patterns`, and `fast_track_globs` from `coord_cli.py info --json`. Machine-specific overrides such as custom enterprise GitHub CLI wrappers, `settle_seconds: 0`, or `dry_run: true` belong in gitignored `.agents/coordinator/coordinator.local.json` so committed `coordinator.json` stays portable.
   - Read individual tickets through `python3 <SKILL_DIR>/scripts/coord_cli.py ticket <N> --json` so the workflow works identically across GitHub Issues, local Markdown spec files in `.agents/coordinator/tickets/*.md`, and external tracker commands.

2. **Swarm board vs. portable JSONL fallback & typed gate transitions:**
   - **Native Swarm runtime available:** Load the host's built-in `swarm` skill alongside this skill, create per-ticket channels (`t-<N>`) or `[#<N>]` message prefixes on `main`, and park between events with `swarm_wait`. Always pass an explicit `model` string on every `swarm` worker spawn.
   - **Fallback runtime without native `swarm`:** Coordinate subagents or CLI workers through the file-locked local message board via `python3 <SKILL_DIR>/scripts/coord_cli.py board post --author <name> --issue <N> [--event <EVENT>] --message "..."` and `board read --since <seq> --mentions <name> --json`, isolating each developer inside `coord_cli.py worktrees --create <N> <slug>`.
   - **Typed Gate Transitions (`transitions.jsonl`):** Every gate handoff records a schema-validated, single-ticket event via `python3 <SKILL_DIR>/scripts/coord_cli.py transition --issue <N> [--pr <P>] --event <EVENT> [--head <SHA>] --agent <role> [--origin <BUCKET>] [--reason "..."]` (add `--post` on the local fallback board to write `transitions.jsonl` and `board.jsonl` atomically in one command). Typed transition records drive Gates 1–3, round/bounce counters, and pre-poll transitions without cross-ticket regex ambiguity.

## 2. Escalation Contract

Decide autonomously:
- Task slicing, non-overlapping wave selection, branch naming, and public test seam approval when the issue, specs, and ADRs are unambiguous.
- Model family selection, capability tier pairing, and mid-flight quota swaps when a pool runs low.
- Sending incomplete plans, weak red tests, scope drift, or blocking review defects back to workers.
- Handing verified PRs to `pr-mgr` for board updates, reviewer assignment, bot-thread verification, and squash-merges.

Stop and ask the user in chat **only** when:
1. **Ambiguous requirements:** The issue, specs, and ADRs leave a real product, API, schema, or UX trade-off open. Pause only that ticket and keep sibling tickets moving.
2. **Production or public-contract blast radius:** A change alters a public contract or ADR, or requires any live production mutation, deployment, or schema migration. Workers never touch production resources; document required post-merge operator steps under `## Merge Danger` in the PR body.
3. **Destructive git or teammate override:** Anything that would rewrite history on an open PR branch or revert a teammate's commit.
4. **Unconverged review loop (`LOOP_CAP_REACHED` or `REVIEW_CONFLICT`):** When a ticket hits its hard round cap and the remaining dispute is a genuine spec or architecture trade-off rather than a non-blocking nit you can defer with `coord_cli.py append-nits`.

## 3. Backlog Triage, File Locks & Dynamic Model Routing

1. **Scan live backlog, open PRs, and git worktrees:**
   ```bash
   python3 <SKILL_DIR>/scripts/coord_cli.py backlog
   python3 <SKILL_DIR>/scripts/coord_cli.py prs
   python3 <SKILL_DIR>/scripts/coord_cli.py worktrees --skip-sizes
   ```
   - Pull from `dispatchable_ready` first. Use `soft_ready` only when local pre-PR stacking is unavoidable: branch locally from `origin/feat/<parent>` during Gates 1 and 2, hold `pr create` until `<parent>` squash-merges into `main`, rebase once onto `origin/main` *before* opening any PR, and open the Draft PR cleanly against `main`.
   - **Wave File-Lock Partitioning:** Cross-check `in_flight_files` from `coord_cli.py backlog --json` against every active ticket's planned file list. Never run two tickets concurrently if both edit the same file or shared-contract hotspot. Defer overlapping tickets to the next wave and leave `teammate_lane` issues untouched.
   - **Worktree Hygiene:** Reap `SAFE_TO_REMOVE` worktrees via `coord_cli.py worktrees --skip-sizes --prune-merged`. Never delete `HOLD_DIRTY` or `HOLD_UNMERGED` worktrees automatically; surface them once to the user.

2. **Dynamic Model Family & Quota Routing (`cross_family_review` ON by default + Operator Override):**
   Inspect live model availability and quota reset windows (`swarm{action: "models", all: true}` or `python3 <SKILL_DIR>/scripts/coord_cli.py models --dev-model <dev_model> --role <test-rev|adv-rev> --json`). Group available models dynamically by **vendor family** and **shared quota pool / reset timestamp** instead of assuming static model names:

   | Role / Ticket Shape | Capability Tier Required | Quota-Constrained / Override Fallback |
   | :--- | :--- | :--- |
   | **Docs / config / nit batch** (1-2 files, low blast radius) | Mid coding tier (`medium` or fast `high`) | High-capability `flash` tier (never `flash-lite` on code logic) |
   | **Standard vertical feature slice** (3-6 files, API, UI, adapter) | High coding tier (`high` / `pro`) with healthy quota | Alternate family's `high` / `pro` coding tier — **never** downgrade standard feature slices to `flash-lite` |
   | **High-risk invariants** (concurrency, auth, security, schema, data integrity) | Frontier `high` / `max` coding tier | Alternate family's frontier `high` tier |
   | **Test-Expert Reviewer** (`test-rev-<N>`) | Opposite model family from `dev-<N>` (`high` / `pro` tier) when `cross_family_review == true` and quota >= `min_cross_family_quota_pct` (`15%`) | Highest-quota frontier `high` / `pro` pool when operator override (`cross_family_review: false`) or low-quota fallback is active |
   | **Adversarial Reviewer** (`adv-rev-<N>`) | **Tier 1 (multi-vendor host via `swarm` or `coord_cli.py spawn-reviewer`):** Opposite model family from `dev-<N>` at equal or higher capability tier. **Tier 2 (single-vendor host or `cross_family_review: false` override):** Fresh-context `pro` / `inherit` session with strict context isolation | Highest-tier model available (`pro` / `inherit`) in a fresh session — **never** pair `flash` or `flash_lite` against a `pro` or frontier builder |
   | **PR Manager** (`pr-mgr`) & Stall Monitor (`monitor`) | Fast `flash` / operational tier | Standard `pro` operational pool |

   - **15% Cross-Family Reserve & Operator Override (`cross_family_review`):** Cross-family review is **enabled by default** (`"cross_family_review": true`). Never dispatch a new Developer worker onto a model family below `min_cross_family_quota_pct` (`15%` remaining) when `cross_family_review == true`; if an opposite family drops below 15% OR the operator toggles **Cross-Model: OFF** in the board toolbar (`.agents/coordinator/coordinator.local.json`), `coord_cli.py models` automatically allows same-family frontier review so deadline work never stalls.
   - **Selective Pre-Gate Best-of-N (`run_workflow` with `invoke_subagent` fallback):**
     - *Complex architecture, security, or concurrency tickets:* Run `<SKILL_DIR>/scripts/best_of_plan_workflow.py` (`Args={"issue": <N>, "in_flight_files": [...]}`) before spawning `dev-<N>`, or if `run_workflow` is unavailable in the host runtime, dispatch 3 parallel read-only `invoke_subagent` planners (minimal-diff, concurrency/security, and testability lenses) and synthesize `winning_acceptance_criteria` (`AC1..ACk`) plus `final_approved_plan_brief` directly.
     - *Open-ended frontend UX layout tickets:* Run `<SKILL_DIR>/scripts/ui_variants_workflow.py` (`Args={"issue": <N>}`), or if `run_workflow` is unavailable, dispatch an isolated `invoke_subagent` prototype builder to push `?variant=A|B|C` onto throwaway branch `prototype/<N>-variants` (no PR) and let the user pick a layout before TDD.

## 4. The Canonical 6-Gate Pipeline

### Gate 1 — Scope, File Locks & `AC1..ACk` Plan (`dev-<N>`)
1. Optionally mark board status (`coord_cli.py set-status <N> "In progress"`).
2. Create an isolated worktree when running locally (`coord_cli.py worktrees --create <N> <slug>`, which enables `merge.conflictStyle=zdiff3` and `rerere.enabled=true`) or spawn `dev-<N>` with `workspace: "branch"`. When using `invoke_subagent` / local board mode instead of `swarm`, record `dev-<N>` via `coord_cli.py register-worker --name dev-<N> --model <dev_model> --role dev --state working` so the board and Scorecard track worker models. Instruct `dev-<N>` to read `<SKILL_DIR>/references/role-developer.md` and load area-scoped pitfalls via `python3 <SKILL_DIR>/scripts/coord_cli.py pitfalls --issue <N>`.
3. **Gate 1 Approval Check:** Before approving `dev-<N>`'s plan, verify:
   - A **numbered `AC1..ACk` acceptance criteria list** traced directly from the issue and specs, with every criterion mapped to a concrete public test seam.
   - Exact `ASSIGNED_FILES` with zero overlap against `in_flight_files` or sibling wave plans.
   - **Fast-Track Lane check:** Grant `@dev-<N> PLAN_APPROVED FAST_TRACK_APPROVED` (and record `coord_cli.py transition --issue <N> --event FAST_TRACK_APPROVED --agent coordinator`) **only** when every planned file matches `fast_track_globs` (pure documentation, markdown, comments, or non-executable metadata). Fast-Track skips **Gate 2 only** — the ticket MUST still pass Gate 3 (`verify-gate` + Draft PR or branch handoff), Gate 4 (Adversarial Review), and Gate 5 (`pr-mgr` settle + merge). For all executable code, schema, build, or test changes, record `coord_cli.py transition --issue <N> --event PLAN_APPROVED --agent coordinator` and reply `@dev-<N> PLAN_APPROVED` so `dev-<N>` proceeds to Gate 2.

### Gate 2 — Failing Behavioral Tests & `AC1..ACk` Audit (`test-rev-<N>`)
*(Skipped only when `FAST_TRACK_APPROVED` was granted at Gate 1.)*
1. `dev-<N>` writes failing behavioral tests at public seams and posts `RED_TESTS_READY` with `WORKSPACE_PATH`, `TEST_FILES`, `TEST_CMD`, and the numbered `AC1..ACk` list.
2. Spawn `test-rev-<N>` (`workspace: "inherit"`, opposite vendor family when `cross_family_review == true` via `swarm` or `coord_cli.py spawn-reviewer --issue <N> --role test-rev --dev-model <dev_model> --prompt-file <brief> --json`; or `invoke_subagent(Model="pro")` when the main chat is Claude and target reviewer is Gemini) with `<SKILL_DIR>/references/role-test-reviewer.md`, the verbatim issue command, `AC1..ACk`, `WORKSPACE_PATH`, `TEST_FILES`, and `TEST_CMD` — omitting the author's prose rationale.
3. **Completion criterion:** `test-rev-<N>` runs `TEST_CMD` itself, verifies **1-for-1 behavioral assertions for every `AC1..ACk` item**, checks seam independence and falsifiability, and posts `TESTS_APPROVED` (hard cap: 2 change rounds before `LOOP_CAP_REACHED`). Terminate `test-rev-<N>` once approved.

### Gate 3 — Green Implementation, `verify-gate` & Draft PR (`dev-<N>`)
1. `dev-<N>` writes minimal production code to turn tests green and runs:
   ```bash
   python3 <SKILL_DIR>/scripts/coord_cli.py verify-gate --issue <N> --worktree <WORKSPACE_PATH> --assigned-files <ASSIGNED_FILES> --locked-files <LOCKED_FILES>
   ```
   `verify-gate` enforces zero exit code from `gate_command`, zero unassigned file drift, zero locked-file collisions, and zero unapproved baseline test file deletions.
2. When `delivery_mode == "github_pr"`, `dev-<N>` pushes `feat/<N>-<slug>`, opens a **Draft PR with zero human reviewers requested**, and posts `DRAFT_PR_OPEN #<PR> head=<SHA>`. When `delivery_mode == "local_branch"`, `dev-<N>` commits cleanly on `feat/<N>-<slug>` without opening a remote PR and posts `DRAFT_PR_OPEN branch=feat/<N>-<slug> head=<SHA> workspace=<WORKSPACE_PATH>`.

### Gate 4 — Independent Adversarial Review & `ORIGIN:` Tagging (`adv-rev-<N>`)
1. Enforce the **Cross-Model & Reviewer Independence Contract**:
   - Check `python3 <SKILL_DIR>/scripts/coord_cli.py models --issue <N> --dev-model <dev_model> --role adv-rev --json`.
   - When `cross_family_review == true` (default) and an opposite-family frontier model is available above `min_cross_family_quota_pct`: dispatch `adv-rev-<N>` onto that opposite family via `swarm` (`model: "<recommended>"`), via `coord_cli.py spawn-reviewer --issue <N> --pr <PR> --role adv-rev --dev-model <dev_model> --prompt-file <brief> --json` (which starts a fresh `agentapi` conversation pinned to `<catalog_id>`, updates `runtime/members.json`, and wakes the Coordinator on completion), or via `invoke_subagent(Model="pro")` when the main chat is Claude and target family is Gemini.
   - When `cross_family_review == false` (operator quota/deadline override) or only one vendor family has quota (`quota_fallback == true`), spawn a **fresh-context `pro` or `inherit` subagent** with zero author conversation history and never downgrade to `flash` or `flash_lite`.
2. Spawn `adv-rev-<N>` (`workspace: "inherit"`) with `<SKILL_DIR>/references/role-adversarial-reviewer.md`, `coord_cli.py ticket <N> --json`, PR `#<PR>` (or local branch diff when `delivery_mode == "local_branch"`), `head=<SHA>`, and `<WORKSPACE_PATH>`. Give `adv-rev-<N>` full visibility into the PR title and PR description as well as the diff so it catches false verification or benchmark claims in the PR body.
3. **Mandatory 5-Bucket Bounce Origin Tag:** Every round that requests changes MUST include `ORIGIN: SPEC | PLAN | WEAK_TESTS | CODE_BUG | INFRA` near the top of the review comment so `coord_cli.py prs` and the dashboard track defect root causes.
4. Non-blocking polish items go straight to `coord_cli.py append-nits`. Round 2+ re-reviews are strictly delta-scoped, with a hard cap of **3 Draft rounds** before `LOOP_CAP_REACHED`.
5. **Completion criterion:** `adv-rev-<N>` posts `### Adversarial Review — Round <K> (<sha[:7]>) — LGTM` (on PR `#<PR>` in `github_pr` mode, or on the local board in `local_branch` mode) and notifies `@coordinator ADV_REVIEW_CLEAN`.

### Gate 5 — Ready PR Settle, Human Review & Fast-Drain Merge (`pr-mgr`)
1. **Distill pitfalls:** If Gate 4 caught a repeatable codebase or harness trap not yet in `.agents/coordinator/review-pitfalls.md`, append a concise 1-bullet rule immediately.
2. **Local-branch completion (`delivery_mode == "local_branch"`):** If `dry_run == true` or `auto_merge == false`, leave the verified `feat/<N>-<slug>` branch ready for user inspection and report completion; otherwise merge `feat/<N>-<slug>` cleanly into `<base_branch>`, run `coord_cli.py ticket <N> --set-state done` (for local tickets), and record `MERGED` at Gate 6.
3. **Flip Ready & hand off (`delivery_mode == "github_pr"`):** When `dry_run == true`, keep the PR in Draft (or skip reviewer pings) and report readiness without pinging `default_reviewers` or merging. Otherwise run `<gh_cli> pr ready <PR> -R <gh_repo_arg>`, record `coord_cli.py transition --issue <N> --pr <PR> --event TAKEOVER --head <FINAL_SHA> --agent coordinator`, and post `@pr-mgr TAKEOVER PR #<PR> (closes #<N>, head <FINAL_SHA>)`. Keep `dev-<N>` parked (`waiting`) until merge in case a reviewer or bot requests fixes.
4. **`pr-mgr` Sweep & Configurable Bot Settle (`role-pr-manager.md`):**
   - `pr-mgr` assigns `default_reviewers` (unless `dry_run == true`), syncs the board, and waits until `coord_cli.py prs` reports **`ci_settled_5m: true`** (`settle_seconds_remaining == 0`, governed by `settle_seconds` in `coordinator.json` / `coordinator.local.json`; defaults to `300s` for repos with async post-CI review bots, or `0s` when configured for repos without them). Never merge while `next_action` is `DRY_RUN_HOLD` or `READY_FOR_MANUAL_MERGE`.
   - **Batch Fast-Drain Order:** Merge disjoint leaf PRs first, `touches_shared_contract` PRs second, and `overlapping_open_prs` last. Skip scratch trial-merge runs when `needs_trial_merge_gate == false`.
5. **Bounce-Back Recovery (Cap = 2 Post-Ready Bounces):**
   - If `pr-mgr` reports `CONFLICTING_WITH_MAIN` and `dev-<N>` pushes a pure forward `git merge origin/main` where `coord_cli.py prs` confirms `pure_main_merge_since_adv_lgtm == true`, skip spawning `adv-rev-<N>` and return directly to `pr-mgr`.
   - For any code or test fix commit on a Ready PR (`needs_adv_rereview == true`), require a delta-scoped `adv-rev-<N>` LGTM on the new SHA (tagged with `ORIGIN:` if changes are needed; flagged `human_escape: true` when triggered by human `CHANGES_REQUESTED`) before returning ownership to `pr-mgr`.

### Gate 6 — Merged, Worktree Reap & Next Wave Pull
1. When `pr-mgr` posts `MERGED PR #<PR>` (or local branch merge completes), if `backlog_source == "local"` mark the ticket closed via `coord_cli.py ticket <N> --set-state done`, terminate `dev-<N>` and `adv-rev-<N>`, prune merged worktrees (`coord_cli.py worktrees --skip-sizes --prune-merged`), archive `#t-<N>`, and run `coord_cli.py backlog` to dispatch newly unblocked work.
2. When `pr-mgr` includes `HUMAN_ESCAPE_CAPTURED PR #<PR>` on a merge notice, inspect `python3 <SKILL_DIR>/scripts/coord_cli.py escapes --undistilled --json`, automate a deterministic check (`verify-gate` / repo hygiene test) when feasible or add a concise `[area:<slug>]` rule to `.agents/coordinator/review-pitfalls.md`, and run `python3 <SKILL_DIR>/scripts/coord_cli.py escapes --mark-distilled <PR>`.

## 5. Anti-Whack-a-Mole Circuit Breakers & Red Flags

Hard caps: **2** Gate-2 test rounds, **3** Draft Gate-4 rounds, **2** post-Ready bounces. When any worker posts `LOOP_CAP_REACHED` or `REVIEW_CONFLICT`, halt worker-to-worker ping-pong immediately and inspect the dispute once yourself: defer subjective nits via `coord_cli.py append-nits`, record `coord_cli.py transition --issue <N> [--pr <PR>] --event LOOP_RESOLVED --agent coordinator`, and issue `LOOP_RESOLVED`; issue one binding ruling if two reviewers contradicted each other; or escalate genuine spec trade-offs to the user in 3 lines.

| Temptation / Rationalization Under Pressure | Mandatory Coordinator Action |
| :--- | :--- |
| *"User wants low spend — route medium feature `dev-<N>` or frontier PR review to `flash-lite`."* | **Forbidden.** Standard features require `high`/`pro` coding models, and `adv-rev-<N>` must match or exceed `dev-<N>`'s capability tier (cross-family when multi-vendor routing is available, or fresh-context `pro`/`inherit` subagent otherwise). Save tokens via file-lock wave planning, Fast-Track Gate 2 skip on docs, and skipping redundant trial-merges — never by pairing a weak reviewer against a frontier builder. |
| *"Family A is at 14% — squeeze one more developer onto it."* | **Forbidden** when multi-vendor pools are present. Below 15% remaining quota, hold that family strictly for cross-family `adv-rev-<N>` reviews until reset. |
| *"It's a 2-line docs fix — skip straight to Ready PR and merge."* | Use `FAST_TRACK_APPROVED` to skip **Gate 2 only**. Still run `coord_cli.py verify-gate`, Draft PR, Gate 4 review, and the configured `settle_seconds` window. |
| *"CI turned green 45s ago on a repo with `settle_seconds: 300` — merge now to unblock the wave!"* | **Wait for `ci_settled_5m: true` (`settle_seconds_remaining == 0`).** When `settle_seconds > 0`, review bots post asynchronously after CI finishes; only repos that configure `settle_seconds: 0` bypass post-CI waiting. |
| *"Send a 4th adversarial review round for helper naming."* | **Halt at Round 3 (`LOOP_CAP_REACHED`).** Defer non-blocking polish via `coord_cli.py append-nits` and advance. |
