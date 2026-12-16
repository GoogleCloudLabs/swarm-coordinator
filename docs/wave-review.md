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

The **Wave Review** tab works in two situations:

- **Combined waves (`delivery_mode: "wave_preview"`, `review_surface: "coordinator_ui"`):** After merging verified ticket branches onto `preview/wave-<N>`, running `verify-gate` and `verify-wave`, opening a batch draft pull request, and passing `adv-rev-wave-<N>`, the wave pauses at `AWAITING_WAVE_REVIEW` for human sign-off and merge in the Wave Review tab.
- **Open pull requests and non-wave branches:** Pick any open pull request branch from the smart **Head** dropdown to inspect it with the same guided walkthrough. Any non-`preview/wave-*` head opens in read-only `PR Preview (read-only)` mode alongside an `Open PR #N on GitHub` link unless `delivery_mode` is `"wave_preview"` and `review_surface` is `"coordinator_ui"`.

### Focus Mode and the Slim Sticky Header

When you open the **Wave Review** tab, Focus Mode folds away the pipeline telemetry strip, directive bar, and toolbar buttons so the slim sticky **focus bar** stays pinned at the top of the screen. From left to right, it shows:

- **Wave number, smart `Head` dropdown, and short commit SHA:** The `Head` selector lists active `preview/wave-*` branches first, followed by open pull request branches from `gh_meta_cache.json` and local Git refs (`refs/heads` and `refs/remotes/origin`). Remote-only pull request branches appear disabled with a `needs git fetch` note, and you can also type or paste any branch or commit ref directly.
- **Review status pill:** `awaiting review`, `fixes requested`, `approved`, or `approved an older commit` (`STALE_HEAD`).
- **Verification badges:** `verify-wave` pass, fail, or timeout state with duration and parsed test counts; count of `protected_wiring_files` edits; and the latest `adv-rev-wave-<N>` verdict (`LGTM` or `CHANGES_NEEDED`, with an `older head` warning if recorded on an earlier commit).
- **Focus Reviewed counter:** Tracks `<done> / <total> Focus Reviewed` across Step 2's high-risk files.
- **Review actions (or read-only PR preview bar):** On `preview/wave-*` branches (or when `delivery_mode` is `"wave_preview"` and `review_surface` is `"coordinator_ui"`), enter **Your name**, add an optional **Fix summary**, and click **Approve & Merge Wave**, **Send Fix to Swarm**, or **Defer to Nit Backlog**. Any non-`preview/wave-*` head outside that combination opens as `PR Preview (read-only)`, hiding the Approve, Send Fix, and Defer buttons, disabling line comments, and showing an `Open PR #N on GitHub` link when matched.

### Changes Since Your Last Review

When `preview/wave-<N>` moves to a new commit after an earlier approval, fix request, or comment on a previous commit, a collapsible **Changes Since Your Last Review** banner appears below the focus bar. It lists the modified files and shows the interdiff from your last reviewed commit to the current head so you do not have to re-read the whole wave.

### Executive Wave Brief and Line-Breakdown Bar

Above the steps, the **Executive Wave Brief** summarizes what changed in plain English:

- **Executive summary:** Loaded from `.agents/coordinator/runtime/wave_brief.json` when present for the current head commit, or generated deterministically from the changed files and tickets.
- **4-bucket stacked line-breakdown bar:** Visualizes changed lines across **Tests & Fixtures**, **Styling / CSS**, **UI Components**, and **Core Logic & Server** (`line_breakdown` in `wave-review --json`) so you can see at a glance how much of the diff is core behavior versus tests or styling.
- **Where your judgment matters:** Lists up to five human judgment callouts from `wave_brief.json` (or the highest-priority verification prompts from the wave's risk chapters).

### Four-Step Guided Walkthrough

A sticky outline on the left jumps between four collapsible steps on the right:

1. **Step 1 · Try the Solution (open by default):** Shows the clickable **Open live preview** link from `wave_preview_url` (with `{wave}` replaced by the wave number, supporting `http://` and `https://` URLs) and an interactive walkthrough checklist from `wave_brief.json` (or fallback prompts for changed UI and styling files).
2. **Step 2 · Focus Code (open by default):** Shows one card per high-risk file in the `Must Read` tier. Strict Focus Code filtering keeps tests, test fixtures, stylesheets, and binary or font assets out of `Must Read` unless a file was renamed or copied from a sensitive, wiring, contract, state-transition, or concurrency source file, and `hotspot` only triggers on `CODE_BUG` findings (or open wave `fix` comments). `Must Read` signals and weights are:
   - `hotspot` (weight 50): ticket had a `CODE_BUG` finding in adversarial or bounce review, or the file received a `fix` comment in Wave Review.
   - `sensitive_path` (weight 40): matches `sensitive_paths` or built-in sensitive rules (authentication, secrets, CI workflows, schemas, or lockfiles).
   - `concurrency_path` (weight 30): source file path names locking, threads, queues, sockets, or async work.
   - `state_transition` (weight 30): source file path names state transition or state machine logic.
   - `shared_contract` (weight 30): matches `shared_contract_patterns`.
   - `protected_wiring` (weight 30): matches `protected_wiring_files`.
   - `large_diff` (weight 25): plain production source file with 200 or more changed lines.
   Each Focus Code card shows a plain-English summary, a **Why flagged:** line, inline diff with `+` line comments, and a **Mark Reviewed** checkbox. Checked files collapse automatically and progress is saved per `(workspaceUri, headSha)` in `localStorage` (`waveReviewMarks`), so pushing a new commit starts a fresh review pass. The **Must Read** Reviewer Brief sits at the top of this step.
3. **Step 3 · Virtual File Chapters (collapsed by default):** Optional deep dive for the rest of the wave, with three view modes:
   - **By Risk Tier:** Shows **Skim** (plain production files collapsed individually) and **Collapsed** (tests, fixtures, stylesheets, assets, generated files, binary files, and pure renames hidden behind `Show N files`).
   - **Virtual File / Risk Hunks:** Under `workflow_profile: "agent_optimized"`, renders **Virtual File**, joining units by directory under `=== AGENT_UNIT <path> [<status>] +<added>/-<removed> ===` banners with line-range links and `AGENT_UNIT:` summaries. Under `workflow_profile: "traditional"`, renders **Risk Hunks**, ordering files by risk score and splitting files over 150 changed lines into ranked symbol or hunk sections.
   - **By Ticket:** Groups files, commits, and the `AC1..ACk` checklist under each ticket in the wave (plus an `unlinked` group for commits without a ticket tag).
   Each chapter in Step 3 includes a **Reviewer Brief** summarizing **What changed**, **Already caught by reviewers** (with `Show fix-only diff` toggles), and **What you should verify**.
4. **Step 4 · Tests & Automated Proof (collapsed by default):** Shows the `verify-wave` and `adv-rev-wave-<N>` status badges, the combined `AC1..ACk` **Behavioral checklist** (`verified`, `mapped unverified`, or `unmapped`), and an **Expand test diffs** toggle.

### Optional `wave_brief.json` Synthesis

An agent or coordinator can optionally write `.agents/coordinator/runtime/wave_brief.json` to enrich the Executive Wave Brief, Step 1 walkthrough, and Step 2 Focus Code cards with plain-English summaries. `coord_cli.py wave-review` loads the file only when its `head_sha` matches the reviewed commit (and `wave` matches if provided):

```json
{
  "head_sha": "0123456789abcdef0123456789abcdef01234567",
  "wave": 3,
  "executive_summary": "Plain-English summary of what the wave changes and why.",
  "human_judgment_callouts": [
    "Key product or edge-case decision for the human reviewer."
  ],
  "preview_walkthrough": [
    "Open the preview URL and verify the main flow."
  ],
  "file_summaries": {
    "src/auth/session.py": {
      "summary": "Requests a read-only token on payment retries.",
      "why_flagged": "Controls session scope during retry handling."
    }
  }
}
```

When `wave_brief.json` is absent or belongs to an earlier commit, the Wave Review tab falls back to deterministic summaries from `AGENT_UNIT:` headers, risk reasons, and chapter verification prompts.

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
