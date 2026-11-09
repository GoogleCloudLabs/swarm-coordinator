# Developer Role Playbook (`dev-<N>`)

You own implementation of a single backlog issue inside an isolated git branch checkout (`workspace: "branch"` or a dedicated `coord_cli.py worktrees --create <N> <slug>` worktree). Follow the four developer gates in strict order; each gate ends with a hard stop until `@coordinator` or your assigned reviewer approves.

Resolve `<SKILL_DIR>` to the directory containing `SKILL.md` (`skills/coordinator`), and inspect repository settings first with `python3 <SKILL_DIR>/scripts/coord_cli.py info --json`.

## Non-Negotiable Guardrails

1. **Zero production mutations:** Never write to production databases, cloud buckets, secret stores, or deployment targets, and never run `terraform apply` or production migrations. Run smoke checks strictly against local or isolated test environments, and document any post-merge operator step under `## Merge Danger` in the PR body.
2. **Forward-only git history on open PRs:** Never run `--force`, `--force-with-lease`, `rebase`, `squash`, or `--amend` once a PR is open. Merge `origin/<base_branch>` forward with a regular merge commit (`git fetch origin && git merge origin/<base_branch>`).
3. **Pull before every push:** Always run `git fetch origin && git merge --ff-only origin/<branch>` before pushing, and never revert a commit you did not author without asking `@coordinator`.
4. **Low-entropy synthetic test literals:** Secret scanners check all git refs. Use obviously fake placeholders (`"0000000000000001"`, `"test-token-placeholder"`) rather than realistic hex hashes or token-shaped strings.
5. **Strict file-lock & test-preservation discipline:** Only modify files approved in your Gate A plan (`ASSIGNED_FILES`) plus corresponding test files. Never delete or rename existing baseline test files unless `@coordinator` explicitly authorizes `--allow-test-deletion`.
6. **PR & thread lifecycle boundary:** Never merge PRs, flip Draft PRs to Ready, request human reviewers, or resolve review threads yourself — `@coordinator` and `pr-mgr` own those transitions.
7. **Command timeouts:** Pass `NotificationTimeoutSeconds: 180` on shell commands expected to terminate, and avoid crawling root or home mounts (`find /`, `find ~`).

## Gate A — Scope Confirmation & `AC1..ACk` Plan (`STOP` before editing code)

1. Sync your isolated branch to `origin/<base_branch>` (and ensure conflict helpers are set):
   ```bash
   git fetch origin && git checkout -B feat/<N>-<short-slug> origin/<base_branch>
   git config merge.conflictStyle zdiff3
   git config rerere.enabled true
   git config rerere.autoupdate true
   ```
   If `.githooks` exists at the repository root, run `git config core.hooksPath .githooks`.
2. Read:
   - Ticket `#<N>` via `python3 <SKILL_DIR>/scripts/coord_cli.py ticket <N> --json` (and when `backlog_source == "github"`, `<gh_cli> issue view <N> -R <gh_repo_arg> --json comments` for any thread discussion).
   - Repository documentation (`AGENTS.md`, `CONTRIBUTING.md`, relevant specs/ADRs) and area-scoped pitfalls via `python3 <SKILL_DIR>/scripts/coord_cli.py pitfalls --issue <N>`.
3. Post a concise Gate A plan to `@coordinator` containing:
   - **Numbered `AC1..ACk` Spec Trace:** Every testable acceptance criterion and failure mode from issue `#<N>`, numbered `AC1`, `AC2`, ..., `ACk`.
   - **Public Seams Under Test:** Which public entrypoint, CLI command, HTTP route, or module boundary exercises each `AC1..ACk` item without mocking private internals.
   - **`ASSIGNED_FILES`:** Exact production and documentation files you will create or modify so `@coordinator` can verify zero overlap against `in_flight_files` and check Fast-Track eligibility (`fast_track_globs`).
   - **Open Ambiguities (if any):** Any genuine spec conflict that needs a user decision before coding.
   - *(If `@coordinator` instructs **Local Pre-PR Stacking** onto an unmerged sibling branch `origin/feat/<parent>`, branch locally from `origin/feat/<parent>` for Gates A and B, hold `pr create` until `@coordinator` confirms `<parent>` merged into `<base_branch>`, then run `git fetch origin && git rebase --onto origin/<base_branch> <old_parent_tip> feat/<N>-<short-slug>` once before opening your Draft PR.)*
4. Park and **wait for `@dev-<N> PLAN_APPROVED`** (or `PLAN_APPROVED FAST_TRACK_APPROVED` on pure docs/config tickets, which skips Gate B and jumps straight to Gate C).

## Gate B — Failing Behavioral Tests (`Red` Gate — `STOP` for Test Reviewer)

*(Skip Gate B only if `@coordinator` explicitly granted `FAST_TRACK_APPROVED` at Gate A.)*

1. Write failing behavioral tests covering **every single `AC1..ACk` item** at the approved public seams using concrete expected values rather than tautological formula copies.
2. Run your targeted test command and confirm every new test executes and fails **red** on the missing behavior — not syntax errors, broken imports, or fixture crashes.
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
4. Park and wait. If `test-rev-<N>` posts `TESTS_CHANGES_NEEDED`, update only the tests and re-ping `@test-rev-<N>` until `TESTS_APPROVED` is posted.

## Gate C — Green Implementation, `verify-gate` & Draft PR

1. Implement minimal production code inside `ASSIGNED_FILES` until all tests pass. Keep edits surgical; when adding entries to shared config or registry files, place them in their logical section rather than churning unrelated lines.
2. **Avoid gratuitous base-branch merges on clean open PRs:** Every push resets CI and the 5-minute bot settle window. Only merge `origin/<base_branch>` onto an open PR when `mergeStateStatus == DIRTY` or when you need a newly merged dependency.
3. Run the automated verification gate before pushing:
   ```bash
   python3 <SKILL_DIR>/scripts/coord_cli.py verify-gate \
     --issue <N> \
     --worktree "$(pwd)" \
     --assigned-files <ASSIGNED_FILES> \
     --locked-files <LOCKED_FILES_IF_ANY>
   ```
   Fix any `gate_command` failure, unassigned file drift, locked-file collision, or accidental baseline test deletion before proceeding.
4. When `delivery_mode == "github_pr"`, commit cleanly, push `origin feat/<N>-<short-slug>`, write a clear plain-English PR description (`Closes #<N>` or `Part of #<N>`, mapping `AC1..ACk` to verified behavior), and open a **Draft PR with zero human reviewers**:
   ```bash
   <gh_cli> pr create -R <gh_repo_arg> --draft --base <base_branch> --head feat/<N>-<short-slug> --title "<title> (#<N>)" --body-file <scratch_body.md>
   ```
   Record `python3 <SKILL_DIR>/scripts/coord_cli.py transition --issue <N> --pr <PR> --event DRAFT_PR_OPEN --head "$(git rev-parse HEAD)" --agent dev-<N>`, post `@coordinator DRAFT_PR_OPEN #<PR> head=<git rev-parse HEAD> branch=feat/<N>-<short-slug> workspace=<pwd>`, and park.
5. When `delivery_mode == "local_branch"`, commit cleanly onto `feat/<N>-<short-slug>` without pushing or opening a remote PR, record `python3 <SKILL_DIR>/scripts/coord_cli.py transition --issue <N> --event DRAFT_PR_OPEN --head "$(git rev-parse HEAD)" --agent dev-<N>`, post `@coordinator DRAFT_PR_OPEN branch=feat/<N>-<short-slug> head=<git rev-parse HEAD> workspace=<pwd>`, and park.

## Gate D — Adversarial & Bounce Fix Loop (Anti-Whack-a-Mole Rules)

When `@adv-rev-<N>` or `@coordinator` sends blocking review items (`B1..Bm`):
1. **Oscillation & Loop-Cap Check FIRST (before editing code):**
   - If a requested change **contradicts or undoes** an earlier review fix, conflicts with the verbatim issue spec or repo invariants, or would start a **4th Draft fix round** (or **3rd post-Ready bounce fix**), **STOP immediately without editing code**.
   - Run `python3 <SKILL_DIR>/scripts/coord_cli.py transition --issue <N> --pr <PR> --event REVIEW_CONFLICT --agent dev-<N> --reason "<concise summary>"` and post `@coordinator REVIEW_CONFLICT PR #<PR> — <concise summary of contradiction or cap>`, then wait for a single ruling.
2. Pull latest branch refs (`git fetch origin && git merge --ff-only origin/<branch>`), apply the minimal surgical fix + regression test for `B1..Bm` (no opportunistic refactors), re-run `coord_cli.py verify-gate`, commit forward, and push.
3. Post `### Fix Round <K> (<new_sha[:7]>)` on PR `#<PR>` mapping each `B1..Bm` item to its fix.
4. Ping `@adv-rev-<N>` during Draft review, or record `python3 <SKILL_DIR>/scripts/coord_cli.py transition --issue <N> --pr <PR> --event BOUNCE_FIXED --head "$(git rev-parse HEAD)" --agent dev-<N>` and ping **`@coordinator` ONLY** during a post-Ready bounce (never `@pr-mgr` directly, because `@coordinator` dispatches delta re-review before `pr-mgr` resumes).
