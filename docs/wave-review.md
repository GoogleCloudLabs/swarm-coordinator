# Workflow Profiles and Wave Review

Swarm Coordinator supports two repository workflow profiles (`traditional` and `agent_optimized`) and an interactive **Wave Review** tab in the board sidecar for reviewing an entire wave of changes at once.

Use `traditional` for existing codebases where work lands as per-ticket GitHub pull requests. Use `agent_optimized` when you want small, self-contained source files enforced by automated checks and combined wave reviews inside the board.

## Traditional vs `agent_optimized` Profiles

Pick a profile when initializing a repository with `coord_cli.py init`:

```bash
# Default traditional profile
python3 skills/coordinator/scripts/coord_cli.py init --repo /path/to/repo

# Agent-optimized profile (also creates a starter AGENTS.md if missing)
python3 skills/coordinator/scripts/coord_cli.py init --profile agent-optimized --repo /path/to/repo
```

If `.agents/coordinator/coordinator.json` already exists, `init --profile` keeps your existing file unless you also pass `--force`.

### What Each Profile Sets

| Setting | `traditional` preset | `agent_optimized` preset |
| :--- | :--- | :--- |
| `workflow_profile` | `"traditional"` | `"agent_optimized"` |
| `delivery_mode` | `"github_pr"` | `"wave_preview"` |
| `review_surface` | `"github"` | `"coordinator_ui"` |
| `gate_budget_seconds` | `null` (no limit) | `60` |
| `gate_budget_mode` | `"warn"` | `"fail"` |
| `max_unit_lines` | `null` (no limit) | `150` |
| `forbid_barrel_files` | `false` | `true` |
| `require_agent_unit_headers` | `false` | `true` |
| `auto_merge` | `false` | `false` |
| `protected_wiring_files` | `[]` | `[]` (populate with your wiring files) |

### Development Rules by Profile

In `traditional` mode, developers follow your repository's existing file layout and `verify-gate` runs your `gate_command`, file-lock checks, and test-deletion checks.

`verify-gate` also supports four structural checks controlled by their own settings in `coordinator.json`, independent of `workflow_profile`. Running `init --profile agent-optimized` turns on the first three checks, creates a starter `AGENTS.md` when none exists, and writes an empty `protected_wiring_files` list ready for your repository's wiring paths:

1. **Line cap per production file (`max_unit_lines`):** Production source files that are added or changed must stay at or under `max_unit_lines` lines (150 in the `agent_optimized` preset; `null` disables the check). When a file goes over the cap, `verify-gate` fails if `gate_budget_mode` is `"fail"`, or prints a warning if it is `"warn"`. Test files, generated files, and non-source files like Markdown or JSON are exempt.
2. **`AGENT_UNIT:` header on line 1 (`require_agent_unit_headers`):** When `true`, every newly added non-empty production source file must start with an `AGENT_UNIT: <one-line summary>` comment on line 1 (or line 2 immediately after a `#!` line).
3. **No barrel re-export files (`forbid_barrel_files`):** When `true`, branches cannot add or rename into `index.ts`, `index.tsx`, or an `__init__.py` that imports symbols or defines `__all__`. Callers import directly from the defining module so parallel lanes do not collide on shared export files.
4. **Protected wiring files (`protected_wiring_files`):** Once you populate `protected_wiring_files` with repo-relative paths or globs (it starts empty `[]`), branches cannot modify matching files unless the ticket is explicitly scoped to central wiring and `verify-gate` is run with `--allow-wiring-edit`.

In addition, the `agent_optimized` playbook ([agent-optimized-dev.md](../skills/coordinator/references/agent-optimized-dev.md)) instructs agents to register new routes, panels, and plugins through auto-discovery directories listed in `AGENTS.md` and to bind interactive UI controls directly to the repository's shared runtime state contract rather than shipping static placeholders.

### Review Views by Profile

You can configure development rules and review surfaces independently. Setting `"review_surface": "coordinator_ui"` with `"delivery_mode": "wave_preview"` enables the Wave Review tab even in a `traditional` repository.

- **`review_surface: "github"`:** Each ticket opens its own pull request (or batch pull request in `wave_preview`), and humans review diffs on GitHub.
- **`review_surface: "coordinator_ui"`:** After `verify-wave` and `adv-rev-wave-<N>` pass on `preview/wave-<N>`, the batch pull request waits at `AWAITING_WAVE_REVIEW` while a human reviews the wave in the board's **Wave Review** tab.
- **Virtual projection:** In the Wave Review tab, `agent_optimized` renders the **Virtual File** mode (grouping unit diffs by directory), while `traditional` renders **Risk Hunks** (splitting large diffs into ranked symbol and hunk sections).

## Example `coordinator.json` Configurations

### Traditional Repository

```json
{
  "workflow_profile": "traditional",
  "delivery_mode": "github_pr",
  "review_surface": "github",
  "base_branch": "main",
  "gate_command": "./scripts/check.sh",
  "auto_merge": false,
  "ready_labels": ["ready-for-agent"]
}
```

### Agent-Optimized Repository with Wave Review

```json
{
  "workflow_profile": "agent_optimized",
  "delivery_mode": "wave_preview",
  "review_surface": "coordinator_ui",
  "base_branch": "main",
  "gate_command": "npm test",
  "wave_gate_command": "npm run test:e2e",
  "wave_preview_url": "https://preview.example.com/wave-{wave}",
  "gate_budget_seconds": 60,
  "gate_budget_mode": "fail",
  "max_unit_lines": 150,
  "forbid_barrel_files": true,
  "require_agent_unit_headers": true,
  "protected_wiring_files": [
    "src/app/router.ts",
    "src/app/registry.ts"
  ],
  "auto_merge": false,
  "ready_labels": ["ready-for-agent"]
}
```

Machine-local overrides such as `"dry_run": true`, a local `"wave_preview_url"` (such as a localhost server), or custom `max_parallel_gates` belong in `.agents/coordinator/coordinator.local.json`, which Git ignores, while shared team settings stay in `coordinator.json`.

## Using the Wave Review Tab

When a wave runs with `"delivery_mode": "wave_preview"`, `"review_surface": "coordinator_ui"`, and `"auto_merge": false`, the Coordinator merges all verified ticket branches onto `preview/wave-<N>`, runs `verify-gate` and `verify-wave`, opens a batch draft pull request, and runs an adversarial wave review (`adv-rev-wave-<N>`). Once `adv-rev-wave-<N>` passes, the wave pauses at `AWAITING_WAVE_REVIEW` for human review in the board's **Wave Review** tab.

### Pinned Verification Strip

The top strip stays visible while you scroll and shows four wave-level checks for the current `preview/wave-<N>` commit:

- **Live preview:** A clickable `Live preview` link built from `wave_preview_url` (with `{wave}` replaced by the wave number, supporting `http://` and `https://` URLs), or `No live preview configured`.
- **`verify-wave` status:** Pass, fail, or timeout state, run duration, parsed test counts (passed, failed, skipped), and an `older head` warning if the receipt came from an earlier commit.
- **Protected wiring edits:** Count of changed files matching `protected_wiring_files`.
- **`adv-rev-wave-<N>` verdict:** Latest adversarial wave review verdict (`LGTM` or `CHANGES_NEEDED`), plus an `older head` notice if it was recorded on an earlier commit.

### Three Viewer Modes

Switch between three ways of reading the same wave from the top bar:

1. **By Risk Tier:** Groups files into three chapters (`Must Read`, `Skim`, and `Collapsed`) sorted from highest risk score to lowest.
2. **Virtual File / Risk Hunks:**
   - When `workflow_profile` is `"agent_optimized"`, the tab shows **Virtual File**. Files are grouped by directory and joined into a virtual file separated by `=== AGENT_UNIT <path> [<status>] +<added>/-<removed> ===` banners, with a clickable table of boundaries showing line ranges, tier, and each unit's `AGENT_UNIT:` summary.
   - When `workflow_profile` is `"traditional"`, the tab shows **Risk Hunks**. Files are ordered by risk tier and score, and any file with more than 150 changed lines is split into symbol or hunk sections sorted by risk score (giving a 50-point boost to symbols whose names contain security or concurrency terms).
3. **By Ticket:** Groups files, commits, and the `AC1..ACk` acceptance checklist under each ticket in the wave (plus an unlinked group if any file lacks a ticket reference).

### The Attention Funnel (`Must Read` / `Skim` / `Collapsed`)

Every changed file is placed into one of three tiers so you spend time where defects matter most:

- **`Must Read` (expanded by default):** Files carrying one or more high-risk signals:
  - `hotspot` (weight 50): the ticket needed two or more adversarial review rounds, bounced after Ready, or received a `fix` comment in Wave Review.
  - `sensitive_path` (weight 40): matches `sensitive_paths` or built-in sensitive rules (authentication, secrets, CI workflows, schemas, or lockfiles).
  - `concurrency_path` (weight 30): source file path names locking, threads, queues, async work, or concurrency.
  - `shared_contract` (weight 30): matches `shared_contract_patterns`.
  - `protected_wiring` (weight 30): matches `protected_wiring_files`.
  - `large_diff` (weight 25): plain production source file with 200 or more changed lines.
  Renames and copies check both the old and new paths so moving a sensitive or contract file cannot hide it from `Must Read`.
- **`Skim` (chapter expanded, files collapsed individually):** Plain production source files with no high-risk signal. Each file stays folded under its summary line until you click to inspect it.
- **`Collapsed` (hidden behind `Show N files`):** Non-source files, tests, generated files (`generated_file_globs`), binary files, and pure renames (`generated`, `binary`, `pure_rename`, `test_file`, `non_source`). The `AC1..ACk` acceptance checklist stays visible above the toggle so you can verify test coverage without reading every test line.

### Reviewer Brief

Above each chapter in **By Risk Tier** and **By Ticket**, a three-column **Reviewer Brief** summarizes:

- **What changed:** File counts, line additions and deletions, touched directories, and up to five `AGENT_UNIT:` summaries.
- **Already caught by reviewers:** Findings from adversarial reviews or bounces (`ADV_CHANGES_NEEDED` and `BOUNCE`), with their origin tag, reason, and expandable `Show fix-only diff` toggles.
- **What you should verify:** Targeted check prompts generated from the risk signals in that chapter, any unmapped acceptance criteria, and any missing `verify-wave` receipt.

## Interactive Fix and Approve Loop

All Wave Review comments and decisions are written as commit-pinned rows in `.agents/coordinator/runtime/wave_reviews.jsonl`.

### 1. Comment While Reading

Click `+` on any diff line, **Comment** on a virtual unit, or **Comment on this chapter** inside a Reviewer Brief. Choose a comment kind:

- **`fix`:** A blocking issue that must change before merge.
- **`nit`:** A minor polish item.
- **`question`:** A question for the wave without marking a blocking defect.

### 2. Defer Non-Blocking Nits

Click **Defer as nit** inside a comment composer (or **Defer to Nit Backlog** in the top bar) to record a `nit` and forward it through `coord_cli.py append-nits` to your repository's nit collector issue or `.agents/coordinator/nit-backlog.md`. Deferred nits never hold the wave.

### 3. Send Fixes Back to the Swarm

When changes are needed, enter an optional summary in **Fix summary (optional)** and click **Send Fix to Swarm**. This records `FIXES_REQUESTED` in the review ledger and sends `[WAVE_FIXES_REQUESTED]` with all open `fix` comments to `@coordinator`.

The Coordinator dispatches targeted fixes onto the owning ticket branches, merges them back onto `preview/wave-<N>`, reruns `verify-gate`, `verify-wave`, and `adv-rev-wave-<N>`, and pauses again at `AWAITING_WAVE_REVIEW`.

### 4. Inspect `Changes Since Your Last Review`

When `preview/wave-<N>` moves to a new commit after a previous decision (`approve` or `request_fixes`, or a comment on an earlier commit if you have not decided yet), a **Changes Since Your Last Review** banner appears above the chapters. It lists the changed files and displays the interdiff from the commit you last reviewed to the current head so you do not have to re-read the entire wave.

### 5. Approve and Merge, and `STALE_HEAD` Protection

Enter your name in **Your name** and click **Approve & Merge Wave**. This records `APPROVED` pinned to the exact commit SHA you reviewed and sends `[WAVE_APPROVED]` to `@coordinator` and `@pr-mgr` so they promote the batch pull request to Ready and merge it.

If any new commit lands on `preview/wave-<N>` after an approval, the ledger status automatically changes from `APPROVED` to `STALE_HEAD`. The Coordinator and `pr-mgr` will not merge a `STALE_HEAD` wave until you review the new commit and approve again.

### CLI and View-Only Behavior

You can inspect status or record ledger rows directly in `.agents/coordinator/runtime/wave_reviews.jsonl` from the command line. Unlike the Wave Review tab buttons, the CLI only updates the review ledger and does not post messages to the swarm board, and `--request-fixes` requires `--summary`:

```bash
# Inspect wave review payload or check approval status
python3 skills/coordinator/scripts/coord_cli.py wave-review --wave 1 --json
python3 skills/coordinator/scripts/coord_cli.py wave-review --status --wave 1 --json

# Record a comment, fix request, or approval against the current head
python3 skills/coordinator/scripts/coord_cli.py wave-review --comment --wave 1 --kind fix --file src/app.py --line 12 --body "Check empty input"
python3 skills/coordinator/scripts/coord_cli.py wave-review --request-fixes --wave 1 --reviewer "alice" --summary "Handle empty input"
python3 skills/coordinator/scripts/coord_cli.py wave-review --approve --wave 1 --reviewer "alice"
```

When Demo Mode is active, the Wave Review tab shows a sample wave and simulates actions without modifying any repository files. When no active swarm for the project is selected, the repository has not been initialized, or `COORD_VIEW_ONLY=1` is set, the tab opens in view-only mode and disables write actions.
