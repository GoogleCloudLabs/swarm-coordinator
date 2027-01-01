# Developer Role Playbook (`dev-<N>`)

You own implementation of a single backlog issue inside an isolated git branch checkout (`workspace: "branch"` or a dedicated `coord_cli.py worktrees --create <N> <slug>` worktree). Follow the four developer gates in strict order; each gate ends with a hard stop until `@coordinator` or your assigned reviewer approves.

Resolve `<SKILL_DIR>` to the directory containing `SKILL.md` (`skills/coordinator`), and inspect repository settings first with `python3 <SKILL_DIR>/scripts/coord_cli.py info --json`. When `semantic_graph_present == true` (`.agent/graph.json` or 2-tier `.agent/graph.index.json` exists), read that semantic graph first on Turn 1 to orient instead of scanning directories; when `spannercg_present == true`, follow `spannercg_orientation` (the SpannerCG MCP tools) instead. When `workflow_profile == "agent_optimized"` (or structural flags `protected_wiring_files`, `max_unit_lines`, `forbid_barrel_files`, `require_agent_unit_headers`, or `capsule_test_cmd` are enabled), also read `<SKILL_DIR>/references/agent-optimized-dev.md` and `AGENTS.md` before planning.

**Overlap policy.** `wait` (default) keeps all locks. In `together`, share
only approved files with same-wave peers. On `MAIN_MOVED`, merge the named
ref, keep both tickets' behavior, and rerun `verify-gate` on the new head.
Flag production conflict fixes for delta review. Use the lock and base flags
in [Gates 1 to 4](gates-1-to-4.md) and [Gate 5](gate-5-ready-and-merge.md).

**Bundles (`wait` only).** When you work on a bundle (`dev-300-301`), the first line of your brief names every ticket in it, as `[#300] [#301]`. If it names only one, ask `@coordinator` for the full list before you start: the board places your work from that line.

Resolve `<MAIN_REPO_DIR>` to the main project checkout that `@coordinator` named in your brief. Gate receipts and transitions are read from there. A linked git worktree finds it without help, but a separate clone (`workspace: "branch"`) does not, so pass `--repo-dir <MAIN_REPO_DIR>` on every `coord_cli.py` command you run from your own checkout.

## Non-Negotiable Guardrails

1. **Zero production mutations:** Never write to production databases, cloud buckets, secret stores, or deployment targets, and never run `terraform apply` or production migrations. Run smoke checks strictly against local or isolated test environments, and document any post-merge operator step under `## Merge Danger` in the PR body.
2. **Forward-only git history on open PRs:** Never run `--force`, `--force-with-lease`, `rebase`, `squash`, or `--amend` once a PR is open. Merge `origin/<base_branch>` forward with a regular merge commit (`git fetch origin && git merge origin/<base_branch>`). One pre-PR `git rebase --onto origin/<base_branch> <parent_base_sha>` is allowed *before* opening any PR when completing Depth-1 Local Pre-PR Staging after `<parent>` squash-merges.
3. **Pull before every push:** Always run `git fetch origin && git merge --ff-only origin/<branch>` before pushing, and never revert a commit you did not author without asking `@coordinator`.
4. **Low-entropy synthetic test literals:** Secret scanners check all git refs. Use obviously fake placeholders (`"0000000000000001"`, `"test-token-placeholder"`) rather than realistic hex hashes or token-shaped strings.
5. **Strict file-lock & test-preservation discipline:** Only modify files approved in your Gate A plan (`ASSIGNED_FILES`) plus corresponding test files. Never delete or rename existing baseline test files unless `@coordinator` explicitly authorizes `--allow-test-deletion`.
6. **PR & thread lifecycle boundary:** Never merge PRs, flip Draft PRs to Ready, request human reviewers, or resolve review threads yourself — `@coordinator` and `pr-mgr` own those transitions.
7. **Command timeouts, native gate queueing & shared-host process safety:** Pass `NotificationTimeoutSeconds: 180` on shell commands expected to terminate (or `600` on `coord_cli.py verify-gate` when queued behind sibling slots), avoid crawling root or home mounts (`find /`, `find ~`), **never** write ad-hoc `while [ "$(pgrep ...)" ] ; do sleep ... ; done` polling loops (because `coord_cli.py verify-gate` manages fair FIFO slot queueing and CPU worker budgets natively in `runtime/gate_queue.json`), and **never** run broad `pkill` or `killall` patterns (`pytest`, `python`, `uv`, `node`) on a shared multi-worker host because they kill sibling swarm workers' gate runs.
8. **Never call `swarm_wait` while a background command is running:** Wait for any background shell command to finish or end your turn without `swarm_wait` so the completion notification wakes you. A finished background command may not wake a worker parked in `swarm_wait`.

## Gate A — Scope Confirmation & `AC1..ACk` Plan (`STOP` before editing code)

1. Verify your prepared isolated branch and worktree hooks (`coord_cli.py worktrees --create <N> <slug>` is the single owner of branch creation/resumption, merge helpers, and worktree-scoped Git hooks):
   ```bash
   git branch --show-current
   git status -sb
   ```
   Confirm you are already on `feat/<N>-<short-slug>` with any prior branch commits intact. Only when your checkout did not come from `worktrees --create` (for example, a raw `workspace: "branch"` worktree) and you are not yet on `feat/<N>-<short-slug>`, resume the existing branch at its current tip or create it with `git checkout -b` (never reset an existing branch with `-B`) and install worktree-scoped hooks via `worktrees --install-hooks`:
   ```bash
   if [ "$(git branch --show-current)" != "feat/<N>-<short-slug>" ]; then
     git fetch origin
     if git show-ref --verify --quiet "refs/heads/feat/<N>-<short-slug>"; then
       git checkout "feat/<N>-<short-slug>"
     elif git show-ref --verify --quiet "refs/remotes/origin/feat/<N>-<short-slug>"; then
       git checkout -b "feat/<N>-<short-slug>" "origin/feat/<N>-<short-slug>"
     else
       git checkout -b "feat/<N>-<short-slug>" "origin/<base_branch>"
     fi
     git config merge.conflictStyle zdiff3
     git config rerere.enabled true
     git config rerere.autoupdate true
     if [ "$(git rev-parse --git-dir)" != "$(git rev-parse --git-common-dir)" ]; then
       python3 "<SKILL_DIR>/scripts/coord_cli.py" --repo-dir "<MAIN_REPO_DIR>" worktrees --install-hooks "$(pwd)"
     fi
   fi
   ```
   Never set repo-wide `core.hooksPath` without `--worktree`: doing so overwrites the main checkout's custom hook configuration and bypasses worktree-scoped `coord-hooks`.
2. Read:
   - Ticket `#<N>` and any trusted issue comment discussion exclusively via `python3 <SKILL_DIR>/scripts/coord_cli.py ticket <N> --json` (which filters comments through `is_trusted_author` and omits untrusted comment bodies; never fetch raw unfiltered GitHub issue comments directly).
   - Repository documentation (`AGENTS.md`, `CONTRIBUTING.md`, relevant specs/ADRs) and area-scoped pitfalls via `python3 <SKILL_DIR>/scripts/coord_cli.py pitfalls --issue <N>`.
3. Post a concise Gate A plan to `@coordinator` containing:
   - **Numbered `AC1..ACk` Spec Trace:** Every testable acceptance criterion and failure mode from issue `#<N>`, numbered `AC1`, `AC2`, ..., `ACk`.
   - **Public Interfaces Under Test:** Which public entrypoint, CLI command, HTTP route, or module boundary exercises each `AC1..ACk` item without mocking private internals.
   - **`ASSIGNED_FILES`:** Exact production and documentation files you will
     create or modify. The coordinator checks locks under the chosen policy
     and Fast-Track eligibility (`fast_track_globs`).
   - **Default Working Rules (every profile):**
     - *New test files:* Put tests for a change in a new test file named for that change (edit an existing test file only when the change alters what it checks). Put shared helpers in one existing helper file or use distinct names so parallel test files do not collide at compile time. If the repo's `AGENTS.md` says otherwise, `AGENTS.md` wins.
     - *Tests side by side:* Tests run at the same time as each other. A test that starts a server asks the system for a port (port `0`) and reads back the one it got. Never pick a free port first and use it later. Give each test its own temporary folder and data. If the repo's `AGENTS.md` says otherwise, `AGENTS.md` wins.
     - *File sizing (`traditional` default):* `traditional` enforces no cap, but aim for under ~300 lines per file (tests included) and split a file by what it does before it grows past that.
     - *Self-registering features:* Put a new feature's code, tests, and registration in its own files, use existing discovery when present, avoid growing a central list when self-registration works, and note any missing registry in Gate A instead of building one as a side effect of an ordinary ticket.
     - *Reading:* If the repo's `AGENTS.md` says otherwise, `AGENTS.md` wins. These bullets never replace mandatory reading for the role (the ticket, `AGENTS.md`, specs, pitfalls, and review comments):
       - Find before you open. Search for the names in the ticket, then read the parts you'll change and what calls them.
       - In a file over about 200 lines, read the part you need, not the whole file.
       - Open one existing test file as a pattern for yours. Read others only if your change breaks them.
       - Stop reading when you know what to edit. Don't survey the repository.
   - **`agent_optimized` Plan Rules (when `workflow_profile == "agent_optimized"`):** Plan one responsibility per unit (`<= max_unit_lines` lines, `AGENT_UNIT:` header at line 1 or line 2 after `#!`), place new backend routes/plugins/variants, frontend panels, or optional co-located `units/<name>/` (`units/<domain>/<name>/`) capsules in the `AGENTS.md` auto-discovery directories, leave `protected_wiring_files` untouched and add zero central barrel files (`index.ts`, `index.tsx`, or root/non-leaf/cross-package `__init__.py`; small `<= max_unit_lines` strangler-fig facades and Python leaf subpackage `__init__.py` direct-sibling re-exports are allowed during brownfield decomposition), and state explicitly how every interactive UI unit binds live to the repository's shared runtime state contract (never plan disconnected placeholder or stub components).
   - **Open Ambiguities (if any):** Any genuine spec conflict that needs a user decision before coding.
   - **Depth-1 Local Pre-PR Staging (only when `@coordinator` explicitly assigns a single settled Gate 5 parent PR `#<parent_pr>` on `origin/feat/<parent>`):** Never stack beyond depth = 1. Record `PARENT_BASE_SHA="$(git rev-parse origin/feat/<parent>)"`, branch `feat/<N>-<short-slug>` from `origin/feat/<parent>`, run Gates A, B, C (`verify-gate --base origin/feat/<parent> --locked-files <ACTIVE_EDIT_FILES>`), and local Gate D (`adv-rev-<N>` auditing `git diff origin/feat/<parent>...HEAD`) **without** running `pr create`, and park at `LOCAL_PRE_PR_READY` until `<parent_pr>` squash-merges into `<base_branch>`.
4. Park and **wait for `@dev-<N> PLAN_APPROVED`** (or `PLAN_APPROVED FAST_TRACK_APPROVED` on pure docs/config tickets, which skips Gate B and jumps straight to Gate C).

## Gate B — Failing Behavioral Tests (`Red` Gate — `STOP` for Test Reviewer)

*(Skip Gate B only if `@coordinator` explicitly granted `FAST_TRACK_APPROVED` at Gate A.)*

1. Write failing behavioral tests covering **every single `AC1..ACk` item** at the approved public interfaces using concrete expected values rather than copying the implementation formula.
2. Run your targeted test command (preferring `capsule_test_cmd` from `coord_cli.py info --json` when working inside a `units/` capsule for fast hermetic red-green feedback) and confirm every new test executes and fails **red** on the missing behavior — not syntax errors, broken imports, or fixture crashes.
3. Record the typed transition and post to `@coordinator`:
   ```bash
   python3 <SKILL_DIR>/scripts/coord_cli.py transition --issue <N> --event RED_TESTS_READY --agent dev-<N>
   ```
   Include in your `@coordinator` board message:
   - `RED_TESTS_READY`
   - `WORKSPACE_PATH: <pwd>`
   - `TEST_FILES: <space-separated test paths>`
   - `TEST_CMD: <exact command to reproduce red failures>`
   - `AC_TRACE: <AC1..ACk -> test function mapping>`
   - Short snippet of the red failure output.
4. Park and wait. If `test-rev-<N>` posts `TESTS_CHANGES_NEEDED`, update only the tests and re-ping `@test-rev-<N> @coordinator` (in every delivery mode, including `local_branch` and `wave_preview`) until `TESTS_APPROVED` is posted.

## Gate C — Green Implementation, `verify-gate` & Draft PR

1. Implement minimal production code inside `ASSIGNED_FILES` until all tests pass (iterating with `capsule_test_cmd` when configured before running the full `verify-gate`). Keep edits small and focused; when adding entries to shared config or registry files, place them in their logical section rather than churning unrelated lines. In `agent_optimized` repositories, follow `<SKILL_DIR>/references/agent-optimized-dev.md` (one responsibility per file under `max_unit_lines`, `AGENT_UNIT:` line-1 headers, auto-discovery / optional `units/` capsule placement, zero central barrel files while keeping any strangler-fig facade or Python leaf subpackage `__init__.py` `<= max_unit_lines`, zero unapproved `protected_wiring_files` edits, and live shared runtime state binding instead of disconnected UI stubs).
2. **Avoid gratuitous base-branch merges on clean open PRs:** Every push resets CI and the 5-minute bot settle window. In `wait`, merge `origin/<base_branch>` onto an open PR only when
   `mergeStateStatus == DIRTY` or you need a newly merged dependency. In
   `together`, follow `MAIN_MOVED` even if there is no conflict. Merge the
   named live target and run `verify-gate` again. For a preview lane, pass
   `--base preview/wave-<W>`. If your conflict resolution changed production
   code, ask for a delta adversarial review before merging.
3. Commit cleanly onto `feat/<N>-<short-slug>`, then run the automated verification gate on that exact committed `HEAD` SHA before pushing (so `verify-gate` records a SHA-pinned receipt in `runtime/gate_receipts.jsonl`):
   ```bash
   python3 <SKILL_DIR>/scripts/coord_cli.py verify-gate \
     --repo-dir <MAIN_REPO_DIR> \
     --issue <N> \
     --worktree "$(pwd)" \
     --assigned-files <ASSIGNED_FILES> \
     --locked-files <LOCKED_FILES_IF_ANY>
   ```
   Fix any `gate_command` or `path_gates` failure, `structural_findings` or `unit_line_findings` (`protected_wiring_edit`, `barrel_file`, `missing_agent_unit_header`, `max_unit_lines`; never pass `--allow-wiring-edit` unless the Coordinator explicitly approved a wiring ticket), wall-clock sleep added to a test file (`test_speed_findings`; use a fake clock, and pass `--allow-test-sleep` only when a real sleep is the behavior under test, saying why in the PR), gate run over `gate_budget_seconds` (`budget_exceeded: true` fails the gate when `gate_budget_mode` is `"fail"`; speed the tests up rather than raising the budget), pre-push secret/high-entropy test literal finding (`secret_leak_findings`), unassigned file drift, locked-file collision, or accidental baseline test deletion (committing the fix forward and re-running `verify-gate` so `receipt_recorded == true` on the new `HEAD`) before pushing. Note that `.githooks/pre-commit` often checks only fast linters (`ruff`), NOT full strict typechecking or test suites (`mypy --strict`, `pytest`), so never rely on `git commit` hooks as a substitute for `verify-gate`. If CI later fails on an untouched module or test-ordering flake unrelated to your `ASSIGNED_FILES`, report it to `@coordinator` immediately instead of pushing speculative workarounds.
4. When `delivery_mode == "github_pr"`, push the verified `HEAD` to `origin feat/<N>-<short-slug>`, write a scannable two-part PR description (visible plain-English top plus collapsible `<details>` sections with blank lines around `<details>`, `<summary>...</summary>`, and `</details>` tags so GitHub renders Markdown inside them), and open a **Draft PR with zero human reviewers**:
   - Visible top: 2–4 plain-English sentences under `Summary` explaining what changed and why, `Closes #<N>` (or `Part of #<N>`), and `## Merge Danger` when post-merge operator steps apply (omit `## Merge Danger` when none).
   - Folded underneath: `Acceptance checks & AC1..ACk trace` (keeping the `### Acceptance checks` heading and `- Check 1: path/to/file, path/to/test` lines intact so `coord_cli.py reading-guide` maps checks to files), `Verification & gate output`, and `Review notes` (keeping the `### Review notes` heading intact with 1–2 summary sentences, optional `- \`path/to/file\`: short note`, and any `- Round 1 fix: ...` summary so `coord_cli.py reading-guide` surfaces them).

   ```markdown
   Summary: Explain in 2-4 plain-English sentences what changed and why.

   Closes #<N>

   ## Merge Danger
   Post-merge operator steps if any; omit this heading when none apply.

   <details>
   <summary>Acceptance checks & AC1..ACk trace</summary>

   ### Acceptance checks
   - Check 1: path/to/file, path/to/test

   </details>

   <details>
   <summary>Verification & gate output</summary>

   - Gate command: `./scripts/check.sh` — passed on `<head_sha[:7]>`.
   - Targeted suite: `<command>` — passed (`<N>` tests).

   </details>

   <details>
   <summary>Review notes</summary>

   ### Review notes
   Plain-English summary of what changed and where human eyes should focus.
   - `path/to/file`: short note for reviewers
   - Round 1 fix: summary of prior review fixes, if any

   </details>
   ```
   ```bash
   <gh_cli> pr create -R <gh_repo_arg> --draft --base <base_branch> --head feat/<N>-<short-slug> --title "<title> (#<N>)" --body-file <scratch_body.md>
   ```
   Record `python3 <SKILL_DIR>/scripts/coord_cli.py transition --issue <N> --pr <PR> --event DRAFT_PR_OPEN --head "$(git rev-parse HEAD)" --agent dev-<N>`, post `@coordinator DRAFT_PR_OPEN #<PR> head=<git rev-parse HEAD> branch=feat/<N>-<short-slug> workspace=<pwd>`, and park.
5. When `delivery_mode == "local_branch"`, commit cleanly onto `feat/<N>-<short-slug>` without pushing or opening a remote PR, record `python3 <SKILL_DIR>/scripts/coord_cli.py transition --issue <N> --event DRAFT_PR_OPEN --head "$(git rev-parse HEAD)" --agent dev-<N>`, post `@coordinator DRAFT_PR_OPEN branch=feat/<N>-<short-slug> head=<git rev-parse HEAD> workspace=<pwd>`, and park.
   When `delivery_mode == "wave_preview"`, follow item 5 exactly: commit, record `DRAFT_PR_OPEN` without `--pr`, post `DRAFT_PR_OPEN branch=feat/<N>-<short-slug> head=<SHA> workspace=<pwd>`, and park. Never push or open a pull request. `@coordinator` merges verified lanes onto `preview/wave-<W>`, runs `verify-wave` once for the whole wave, and opens one batch PR. If it asks you to merge `preview/wave-<W>` into your branch to clear a conflict, merge it forward, rerun `verify-gate`, and post the new head.
6. **Depth-1 Local Pre-PR Staging (`origin/feat/<parent>`):**
   - Pass `--base origin/feat/<parent> --locked-files <ACTIVE_EDIT_FILES>` to `coord_cli.py verify-gate`, hold `pr create`, and post `@coordinator PRE_STAGE_GATE3_READY #<N> parent_pr=#<parent_pr> parent_base=<PARENT_BASE_SHA> head=$(git rev-parse HEAD) workspace=$(pwd)` so `@adv-rev-<N>` audits `git diff origin/feat/<parent>...HEAD` locally.
   - Address any `B1..Bm` findings locally in Gate D (`verify-gate --base origin/feat/<parent>`). Once `@coordinator` records `LOCAL_PRE_PR_READY`, stay parked without opening a GitHub PR.
   - When `@coordinator` notifies you that `#<parent_pr>` squash-merged into `<base_branch>`, run:
     ```bash
     git fetch origin
     git rebase --onto origin/<base_branch> <PARENT_BASE_SHA> feat/<N>-<short-slug>
     python3 <SKILL_DIR>/scripts/coord_cli.py verify-gate --repo-dir <MAIN_REPO_DIR> --issue <N> --worktree "$(pwd)" --assigned-files <ASSIGNED_FILES> --locked-files <ACTIVE_EDIT_FILES>
     ```
     Then push `feat/<N>-<short-slug>`, open a flat Draft PR against `<base_branch>`, record `DRAFT_PR_OPEN`, and report `REBASE_CONFLICTS=0` (allowing `@coordinator` to carry the local Gate 4 LGTM straight forward) or `REBASE_CONFLICTS=<count>` (triggering a fast delta `adv-rev-<N>` check on conflicted hunks).

## Gate D — Adversarial & Bounce Fix Loop (Round-Cap Rules)

When `@adv-rev-<N>` or `@coordinator` sends blocking review items (`B1..Bm`):
1. **Oscillation & Loop-Cap Check FIRST (before editing code):**
   - If a requested change **contradicts or undoes** an earlier review fix, conflicts with the verbatim issue spec or repo invariants, or would start a **4th Draft fix round** (or **3rd post-Ready bounce fix**), **STOP immediately without editing code**.
   - Run `python3 <SKILL_DIR>/scripts/coord_cli.py transition --issue <N> --pr <PR> --event REVIEW_CONFLICT --agent dev-<N> --reason "<concise summary>"` and post `@coordinator REVIEW_CONFLICT PR #<PR> — <concise summary of contradiction or cap>`, then wait for a single ruling.
2. Pull latest branch refs (`git fetch origin && git merge --ff-only origin/<branch>`), apply the minimal focused fix + regression test for `B1..Bm` (no opportunistic refactors), commit forward, run `coord_cli.py verify-gate` on the committed `HEAD` SHA (`receipt_recorded == true`), and only then `git push`. Never skip `verify-gate` on Round 2+ fix commits.
3. Post `### Fix Round <K> (<new_sha[:7]>)` on PR `#<PR>` with a brief plain-English summary at the top and longer per-item fix evidence or command output folded into `<details>` (with blank lines around the tags):

   ```markdown
   ### Fix Round <K> (<new_sha[:7]>)
   Fixed the blocking items from Round <K> and verified with `verify-gate` on `<new_sha[:7]>`.

   <details>
   <summary>Fix details & verification (<M> items)</summary>

   - **B1:** <what changed in `path/to/file` and regression test added>
   - Verification: `<targeted test command>` and `verify-gate` passed on `<new_sha[:7]>`.

   </details>
   ```
4. During Draft Round 2+ fixes, ping `@adv-rev-<N> @coordinator PR_FIXES_PUSHED PR #<PR> head=<git rev-parse HEAD>`. During a post-Ready bounce fix, record `python3 <SKILL_DIR>/scripts/coord_cli.py transition --issue <N> --pr <PR> --event BOUNCE_FIXED --head "$(git rev-parse HEAD)" --agent dev-<N>` and ping `@adv-rev-<N> @coordinator` directly when `@adv-rev-<N>` already exists on the board (or `@coordinator` if no `@adv-rev-<N>` worker exists yet) so delta re-review starts immediately without relay wait — never ping `@pr-mgr` directly before `@coordinator` verifies `ADV_REVIEW_CLEAN`.

## Change Requests Say Why

Every `TESTS_CHANGES_NEEDED`, `ADV_CHANGES_NEEDED` and `BOUNCE` transition is refused unless it carries a cause and the finding. The Scorecard groups repeat findings by these, so name the real gap.

**Choosing the cause (`--origin`).** Take the first cause in this order that explains the finding: `SPEC` (the ticket or its acceptance checks were wrong, missing or unclear), `PLAN` (the plan chose the wrong approach or missed a part), `WEAK_TESTS` (the tests would not have caught it), `INFRA` (the build, CI, tooling or branch state), `CODE_BUG` (the code is wrong although the ticket, plan and tests were right). Use `CODE_BUG` only when no earlier cause explains the finding. Example: the ticket never said what happens on an empty cart and the code guessed: `SPEC`. Example: a test asserted only that the call returned, so a wrong total passed: `WEAK_TESTS`. Example: the pull request targets a branch that is not merged yet: `INFRA`. The `--reason` is one sentence that names the finding, what is wrong and where; a label such as "Round 1" or "BOT_BLOCKER" is refused. The round number goes in `--round`, not in the reason.
