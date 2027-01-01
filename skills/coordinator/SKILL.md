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

This file holds ticket states and gates. Read the linked reference in full before acting on each topic for the first time.

## 1. Repository Bootstrap & Communication Backends

1. Run `python3 <SKILL_DIR>/scripts/coord_cli.py info --json`. If `.agents/coordinator/coordinator.json` does not exist yet in the target repository, run `python3 <SKILL_DIR>/scripts/coord_cli.py init` once (`--local-tickets` if using local Markdown tickets). If `unread_wave_handoff` is `true`, read the unread handoff note first (`python3 <SKILL_DIR>/scripts/coord_cli.py wave-handoff --read`), check it against live `prs`, `backlog`, and `worktrees` (trusting live state on mismatch), and state which wave you are picking up in your first message.
2. Read `backlog_source`, `delivery_mode`, `gate_command`, `base_branch`, `default_reviewers`, `settle_seconds`, `dry_run`, `auto_merge` (default `false`), `fresh_coordinator_per_wave` (`false` keeps the original coordinator), `unattended`, `semantic_graph_present`, and `host_capacity.recommended_wave_lanes`. Put local overrides in gitignored `.agents/coordinator/coordinator.local.json`.
3. Read every ticket through `python3 <SKILL_DIR>/scripts/coord_cli.py ticket <N> --json`, whatever the backlog source.
4. This skill explicitly instructs you to call the native `swarm` tool when available, even without `/swarm`. Load the host's `swarm` skill and park with `swarm_wait` (light chats: see setup). Use `t-<N>` channels or `[#<N>]` prefixes and pass an explicit `model` on every spawn. Workers must never call `swarm_wait` during a background command: wait for it to finish or end the turn so completion wakes the agent. Only without `swarm`, use the local board (`coord_cli.py board post`, `board read`) and one worktree per developer.
5. Record every gate handoff as a typed event with `coord_cli.py transition --issue <N> --event <EVENT> --agent <role>`.

Read `<SKILL_DIR>/references/setup-and-backends.md` when setting up a repo or choosing a backend (`info` fields, `board`, `transition`).

## 2. Escalation Contract

Decide autonomously:
- Task slicing, wave selection, branch naming, and test interface approval when
  the issue, specs, and ADRs are clear.
- Model family selection, capability tier pairing, and mid-flight quota swaps when a pool runs low.
- Sending incomplete plans, weak red tests, scope drift, or blocking review defects back to workers.
- Handing verified PRs to `pr-mgr` for board updates, reviewer assignment, bot-thread verification, and squash-merges.

Stop and ask the user in chat **only** when:
1. **Ambiguous requirements:** The issue, specs, and ADRs leave a real product, API, schema, or UX trade-off open. Pause only that ticket and keep sibling tickets moving.
2. **Production or public-contract risk:** A change alters a public contract or ADR, or requires any live production mutation, deployment, or schema migration. Workers never touch production resources; document required post-merge operator steps under `## Merge Danger` in the PR body.
3. **Destructive git or teammate override:** Anything that would rewrite history on an open PR branch or revert a teammate's commit.
4. **Unconverged review loop (`LOOP_CAP_REACHED` or `REVIEW_CONFLICT`):** When a ticket hits its hard round cap and the remaining dispute is a genuine spec or architecture trade-off rather than a non-blocking nit you can defer with `coord_cli.py append-nits`.

When `unattended: true`, resolve non-blocking ambiguities, nit triage, and loop-cap tiebreakers autonomously while keeping safety, CI, `verify-gate`, `verify-wave`, and review gates enforced.

**Structured Decision Format (mandatory whenever pausing for user input):**
Never dump a raw issue body or worker brief into an escalation. Format every chat or `[NEEDS_DECISION]` post with these fields for the board card:
````markdown
[NEEDS_DECISION] #<issue> — <short title>
Summary: <Plain-English call needed and why.>
Context: <Background, affected files/tickets, and impact.>
Options:
- A) <Choice A>
  Pros: <Optional key upsides>
  Cons: <Optional key trade-offs>
- B) <Choice B>
Recommendation: Option <A|B> — <1-2 sentence rationale.>
````

For Yes/No confirmations, use `Question:` + `Confirm: Yes / No`:
````markdown
[NEEDS_DECISION] #<issue> — <short title>
Question: <Yes/No call needed.>
Confirm: Yes / No
Context: <Optional background.>
````

## 3. Backlog Triage, File Locks & Dynamic Model Routing

Before every wave (`--repo-dir <path>` selects the target repository, before or after the subcommand):

```bash
python3 <SKILL_DIR>/scripts/coord_cli.py audit-ci-parity
python3 <SKILL_DIR>/scripts/coord_cli.py backlog
python3 <SKILL_DIR>/scripts/coord_cli.py prs
python3 <SKILL_DIR>/scripts/coord_cli.py worktrees --skip-sizes
```

- Fix what `audit-ci-parity` reports (`missing_gaps`, `scoped_gate_blind_spots`) before you dispatch the wave.
- `overlapping_tickets`: `wait` (default) keeps locks, bundles, and depth-1
  staging. `together` uses one developer and branch per ticket, no bundles.
  Pass `--wave-issues` to `backlog --json` to exempt only same-wave peer locks.
  `together` falls back to `wait` with a `config_warnings` entry if
  `auto_merge` is false or `dry_run` is true.
- Honor the host lane limit and 15% quota reserve. Leave `teammate_lane` alone.
- Skip `not_ready` issues, say how many there are, and never add the ready label yourself.
- Reap `SAFE_TO_REMOVE` worktrees with `coord_cli.py worktrees --skip-sizes --prune-merged`. Never delete `HOLD_DIRTY` or `HOLD_UNMERGED` worktrees automatically; surface them once to the user.

Read `<SKILL_DIR>/references/backlog-and-file-locks.md` before planning a wave (CI parity, hooks, wave size, bundles, locks, pre-staging, cleanup).

Model routing (cross-family review is on by default):

- See what is available with `swarm{action: "models", all: true}` or `python3 <SKILL_DIR>/scripts/coord_cli.py models --dev-model <dev_model> --role <test-rev|adv-rev> --json`.
- A standard feature slice needs a `high` / `pro` coding tier, and high-risk work (concurrency, auth, security, schema, data integrity) a frontier tier. Never put `flash-lite` on code logic.
- A reviewer comes from the opposite model family to `dev-<N>`, at an equal or higher tier, when `cross_family_review == true` and that family has at least `min_cross_family_quota_pct` (15%) left. Otherwise use a fresh-context `pro` / `inherit` session. Never pair `flash` or `flash_lite` against a `pro` or frontier builder.
- Never dispatch a new Developer onto a family below 15% remaining quota while cross-family review is on.
- `pr-mgr` and the stall monitor run on a fast operational tier.

Read `<SKILL_DIR>/references/model-routing.md` before picking a model or when a pool runs low (tiers, overrides, named workstreams, Best-of-N).

**Worker names.** Use `dev-129` for ticket 129 and `dev-300-301` for a bundle.
For a bundle, the first line of every brief names all of the bundle's tickets,
as `[#300] [#301]`, reviewers included.
See [model routing](references/model-routing.md) for copy suffixes and wave roles.

## 4. The Canonical 6-Gate Pipeline

Each gate below gives who owns it, when a ticket enters, what must be done, and what must be true before the ticket leaves. The exact commands, briefs and checks are in the reference file named after each group of gates.

### Gate 1 — Scope, File Locks & `AC1..ACk` Plan (`dev-<N>`)
- **Enter:** the ticket is dispatchable under the selected lock policy.
- **Do:** create an isolated worktree (`coord_cli.py worktrees --create <N> <slug>`, which owns branch setup and resumption, merge helpers, and worktree-scoped hooks) or spawn `dev-<N>` with `workspace: "branch"`. Tell it to read `<SKILL_DIR>/references/role-developer.md` and to load pitfalls with `python3 <SKILL_DIR>/scripts/coord_cli.py pitfalls --issue <N>`.
- **Exit:** the plan has a numbered `AC1..ACk` list traced from the issue, each criterion mapped to a public interface to test, and exact `ASSIGNED_FILES` allowed by that policy. When `workflow_profile == "agent_optimized"`, reject plans that edit `protected_wiring_files` unapproved, add barrel files, exceed `max_unit_lines`, or omit live shared runtime state binding. Record `coord_cli.py transition --issue <N> --event PLAN_APPROVED --agent coordinator` and reply `@dev-<N> PLAN_APPROVED`. Grant `FAST_TRACK_APPROVED` only when every planned file matches `fast_track_globs`; it skips Gate 2 only.

Read `<SKILL_DIR>/references/agent-optimized-dev.md` when `workflow_profile` is `"agent_optimized"` or structural checks are on.

### Gate 2 — Failing Behavioral Tests & `AC1..ACk` Audit (`test-rev-<N>`)
- **Enter:** `PLAN_APPROVED`. Skipped only when `FAST_TRACK_APPROVED` was granted at Gate 1.
- **Do:** `dev-<N>` writes failing behavioral tests at public entrypoints and posts `RED_TESTS_READY` with `WORKSPACE_PATH`, `TEST_FILES`, `TEST_CMD` and the `AC1..ACk` list. Spawn `test-rev-<N>` (`workspace: "inherit"`) with `<SKILL_DIR>/references/role-test-reviewer.md` and those facts, without the author's prose rationale.
- **Exit:** `test-rev-<N>` ran `TEST_CMD` itself, found a 1-for-1 behavioral assertion for every `AC1..ACk` item, and posted `TESTS_APPROVED`. Limit: 3 change rounds (warn at 2/3), then `LOOP_CAP_REACHED`. Terminate `test-rev-<N>` once approved.

### Gate 3 — Green Implementation, `verify-gate` & Draft PR (`dev-<N>`)
- **Enter:** `TESTS_APPROVED`, or `FAST_TRACK_APPROVED`.
- **Do:** `dev-<N>` writes minimal production code, commits onto `feat/<N>-<slug>`, and runs `verify-gate` on that committed `HEAD` before pushing:
  ```bash
  python3 <SKILL_DIR>/scripts/coord_cli.py verify-gate --issue <N> --worktree <WORKSPACE_PATH> --assigned-files <ASSIGNED_FILES> --locked-files <LOCKED_FILES>
  ```
  Use the lock flags in the Gates 1 to 4 reference for `together`.
  Forbid manual `pgrep` / `sleep` wait loops around `verify-gate` or `pytest`:
  the command queues by itself.
- **Exit:** `verify-gate` passed on the head commit (`verified_local_gate_on_head: true` in `coord_cli.py prs`) and `dev-<N>` posted `DRAFT_PR_OPEN #<PR> head=<SHA>` for a Draft PR with zero human reviewers requested, or `DRAFT_PR_OPEN branch=feat/<N>-<slug> head=<SHA> workspace=<WORKSPACE_PATH>` when `delivery_mode == "local_branch"`.

### Gate 4 — Independent Adversarial Review & `ORIGIN:` Tagging (`adv-rev-<N>`)
- **Enter:** on every round, `coord_cli.py prs --json` shows `verified_local_gate_on_head == true` and `failing_checks == []`. Dispatch at once, while remote `pending_checks` are still running. If a remote check later turns red (`DRAFT_FAILING_CI`), halt the review and bounce to `dev-<N>`.
- **Do:** choose the reviewer with `python3 <SKILL_DIR>/scripts/coord_cli.py models --issue <N> --dev-model <dev_model> --role adv-rev --json`. Spawn `adv-rev-<N>` (`workspace: "inherit"`) with `<SKILL_DIR>/references/role-adversarial-reviewer.md`, `coord_cli.py ticket <N> --json`, the PR with its title and description, `head=<SHA>` and `<WORKSPACE_PATH>`. On Round 2+ and after a post-Ready fix, `dev-<N>` tags `@adv-rev-<N> @coordinator` directly once `verify-gate` passes.
- **Rules:** every round that requests changes carries `ORIGIN: SPEC | PLAN | WEAK_TESTS | INFRA | CODE_BUG`, taking the first cause that explains the finding. Non-blocking polish goes to `coord_cli.py append-nits`. Round 2+ reviews look at the delta only. Forbid broad `pkill` / `killall` on shared hosts.
- **Exit:** `adv-rev-<N>` posted `### Adversarial Review — Round <K> (<sha[:7]>) — LGTM` and notified `@coordinator ADV_REVIEW_CLEAN`. Limit: 3 Draft rounds, then `LOOP_CAP_REACHED`. Never flip Ready until remote CI finishes green.

Read `<SKILL_DIR>/references/gates-1-to-4.md` when a ticket enters Gates 1 to 4 (approval checks, briefs, reviewer spawning, `verify-gate`, `ORIGIN:`).

### Gate 5 — Ready PR Settle, Human Review & Fast-Drain Merge (`pr-mgr`)
- **Enter:** `ADV_REVIEW_CLEAN` on the head commit.
- **Do:**
  1. If Gate 4 caught a repeatable trap that is not yet in `.agents/coordinator/review-pitfalls.md`, add one lesson with `coord_cli.py pitfalls --area <slug> --origin <BUCKET> --add "<rule>"`. Keep the file within budget: at most 35 bullets and 12 KiB (`coord_cli.py pitfalls --audit --json`). When `status` is `bloated`, compact the file before adding.
  2. With `delivery_mode == "local_branch"`: hold when `dry_run == true` or `auto_merge == false`; merge into `<base_branch>` when `auto_merge == true`. With `delivery_mode == "wave_preview"` and `review_surface == "coordinator_ui"`, hold at `AWAITING_WAVE_REVIEW` whenever `auto_merge == false` or a `human_review_labels` label matches.
  3. With `delivery_mode == "github_pr"`: run `coord_cli.py promote-ready --pr <PR> --issue <N> --json` and, once `promoted: true`, post `@pr-mgr TAKEOVER PR #<PR> (closes #<N>, head <FINAL_SHA>)`. Never run `<gh_cli> pr ready` or `transition --event TAKEOVER` by hand. Fix every blocker and re-run. With `dry_run == true`, keep Draft and report readiness.
  4. Wait for GitHub with `python3 <SKILL_DIR>/scripts/coord_cli.py watch --json` in the background and end your turn.
  5. After each `watch` wake-up or timeout, check `coord_cli.py prs --json` for stalled PRs and wake or dispatch the right worker.
  6. `pr-mgr` (`<SKILL_DIR>/references/role-pr-manager.md`) assigns reviewers, waits for `ci_settled_5m: true`, and merges. Never merge while `next_action` is `DRY_RUN_HOLD`, `READY_FOR_MANUAL_MERGE`, `WAITING_HUMAN_REVIEW`, `AWAITING_WAVE_REVIEW`, or `WAITING_COMPLETE_DATA`.
  7. A code or test fix on a Ready PR needs a delta `adv-rev-<N>` LGTM on the new SHA before `pr-mgr` takes it back; a pure `git merge origin/main` (`pure_main_merge_since_adv_lgtm == true`) does not. Limit: 2 post-Ready bounces. Every non-transient CI failure must leave a durable fix behind (`coord_cli.py ci-failures --undistilled --json`). Keep `dev-<N>` parked until the merge.
- **Together:** integrate one at a time in gate-pass order. Require live
  target ancestry and an exact-head gate receipt at merge time. Send
  `MAIN_MOVED` after each merge. Keep all merge holds.
- **Exit:** `pr-mgr` posted `MERGED PR #<PR>`, or the local branch was merged
  or handed to the user. A branch left for inspection is not a merge.

Read `<SKILL_DIR>/references/gate-5-ready-and-merge.md` when a ticket has a clean review, while waiting on GitHub, or on Ready bounce (`promote-ready`, `watch`, settle, merge order, CI failures).

### Gate 6 — Merged, Worktree Reap & Next Wave Pull
- **Enter:** `pr-mgr` posted `MERGED PR #<PR>`, or the local branch merge completed.
- **Do:** when `backlog_source == "local"`, close the ticket with `coord_cli.py ticket <N> --set-state done`. Terminate `dev-<N>` and `adv-rev-<N>`, prune merged worktrees (`coord_cli.py worktrees --skip-sizes --prune-merged`), and archive `#t-<N>`. Run `coord_cli.py backlog` before the next dispatch.
- **Human escapes:** when the merge notice carries `HUMAN_ESCAPE_CAPTURED PR #<PR>`, read `python3 <SKILL_DIR>/scripts/coord_cli.py escapes --undistilled --json`, act on the `escape` records with a check or a lesson, and then run `coord_cli.py escapes --mark-distilled <PR> --cause code` (or `--cause process`).
- **Scorecard:** at each wave boundary run `python3 <SKILL_DIR>/scripts/coord_cli.py scorecard --window last20 --json` and act on `operatorBrief`, top card first. If the answer has `dataWarnings`, tell the operator before acting on its numbers. Report the outcome of a Scorecard action with `coord_cli.py operator-action`.
- **Together wave:** for two or more tickets, require a clean joint receipt before closure, handoff, or next dispatch. In `wave_preview`, review the preview tip before opening the batch PR, then wait for it to merge. Read `<SKILL_DIR>/references/role-joint-review.md` first.
- **Handoff guards:** Hand off only when no worker is mid-task and there is no unanswered owner question, active merge, or unsaved work. Clear other holds if you can; after the wave checks pass, carry on in this conversation if held.
- **Light wave handoff:** If `fresh_coordinator_per_wave` is `true`, only the original coordinator runs `wave-handoff --write`. On success, end the wave's workers and add `lead-w<N>` on the same model with the note. The lead starts a `monitor`. Never call `wave-handoff --launch`.
- **Regular wave handoff:** If `fresh_coordinator_per_wave` is `true`, write the note, end workers, and run `wave-handoff --launch --model <model>` with your model. Omit `--model` if unknown and say so. End with one line naming the new conversation. If unsupported, continue in place.
- **Exit:** Close the ticket, end its workers, and prune its worktree. Start the next wave only after its boundary checks.

Read `<SKILL_DIR>/references/gate-6-after-merge.md` after a merge, on `HUMAN_ESCAPE_CAPTURED`, at wave handoff, or before Scorecard actions.

### Autonomous Bot-Created PR Assessment & Merge (`assess-bot-pr`)
When `coord_cli.py prs` shows an open PR with `is_bot_pr == true`, record `BOT_PR_ASSESSING` and run `python3 <SKILL_DIR>/scripts/coord_cli.py assess-bot-pr --pr <PR> --run-gate --record --post --json`. On `CONCERNS`, do not approve or merge: escalate with the Structured Decision Format. On `LGTM`, approve and squash-merge only once `ci_settled_5m == true` and `next_action == "BOT_PR_READY_FOR_SELF_APPROVE_AND_MERGE"`, with `dry_run == false` and explicit `auto_merge == true` (default `false` holds clean bot PRs at `READY_FOR_MANUAL_MERGE`).

Read `<SKILL_DIR>/references/bot-pull-requests.md` when a bot PR appears (exact assessment, approve, and merge commands).

## 5. Review Loop Circuit Breakers & Red Flags

Hard caps: **3** Gate-2 test rounds, **3** Draft Gate-4 rounds, **2** post-Ready bounces (1 converging auto-extension; see reference). On `LOOP_CAP_REACHED` or `REVIEW_CONFLICT`, stop review rounds and inspect once: defer nits via `coord_cli.py append-nits`, record `coord_cli.py transition --issue <N> [--pr <PR>] --event LOOP_RESOLVED --agent coordinator`, and post the ruling below; resolve contradictory reviewer asks in one ruling; or escalate spec trade-offs with `Summary:`, `Remaining blocker:`, `Options:`, `Recommendation:`.

Post the loop ruling on PR `#<PR>` (or the local board in `local_branch` mode) naming the inspected commit:

```markdown
### Adversarial Review — LOOP_RESOLVED (`<head_sha[:7]>`) — LGTM

Coordinator ruling: <why no blocking defect remains>. Deferred to the nit backlog: <items, or none>.
```

`LOOP_RESOLVED` approves that commit only when followed by `LGTM`; if a blocker remains, bounce or escalate instead.

Shortcuts that are forbidden under pressure: a weak (`flash-lite`) model on a feature or on a review; one more developer on a family below 15% quota; skipping anything but Gate 2 for a docs fix; merging before `ci_settled_5m: true`; a fourth adversarial round for polish.

**Stuck `swarm_wait` & bounce recovery.** Always spawn a fast `monitor` worker at wave start (`swarm_monitor`) and set a short `schedule` safety timer (`TimerCondition: "any"`) on Gate 2/4 bounces; watch for stuck-in-`swarm_wait` notices or `read_board` showing an idle worker after a background command and ping `@<worker>` automatically.

Read `<SKILL_DIR>/references/review-loops-and-red-flags.md` when `LOOP_CAP_REACHED` or `REVIEW_CONFLICT` fires, or before any forbidden shortcut.
