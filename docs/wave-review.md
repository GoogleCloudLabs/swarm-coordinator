# Workflow Profiles and Wave Review

Swarm Coordinator supports two repository workflow profiles (`traditional` and `agent_optimized`) and pairs a slim **Wave Review** status card in the board sidecar with the standalone **Guided PR Review** web app (`sidecars/guided-review/`) for full-screen Focus Mode diff review and grounded Q&A.

Use `traditional` for existing codebases where work lands as per-ticket GitHub pull requests. Use `agent_optimized` when you want small, self-contained source files enforced by automated checks and combined wave reviews handed off to Guided PR Review.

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
| `max_unit_lines` | `null` (no limit) | `300` |
| `forbid_barrel_files` | `false` | `true` |
| `require_agent_unit_headers` | `false` | `true` |
| `auto_merge` | `false` | `false` |
| `protected_wiring_files` | `[]` | `[]` (populate with your wiring files) |

### Development Rules by Profile

In `traditional` mode, developers follow your repository's existing file layout and `verify-gate` runs your `gate_command`, file-lock checks, and test-deletion checks. Across both profiles, tests for a change go in a new test file named for that change (edit an existing test file only when the change alters what it checks), helper code lives in one existing helper file or uses distinct names so parallel test files do not collide at compile time, a repository's own `AGENTS.md` wins if it says otherwise, and reviewers ask for this without blocking merge. Tests also run side by side, so any test that starts a server binds port `0` instead of picking a free port first and each test uses its own temporary folder and data. Developers also follow default reading rules (search before opening, read only the needed part of long files, open one pattern test file, and stop once ready to edit) unless `AGENTS.md` says otherwise.

`verify-gate` also supports four structural checks controlled by their own settings in `coordinator.json`, independent of `workflow_profile`. Running `init --profile agent-optimized` turns on the first three checks, creates a starter `AGENTS.md` when none exists, and writes an empty `protected_wiring_files` list ready for your repository's wiring paths:

1. **Line cap per production file (`max_unit_lines`):** Production source files that are added or changed must stay at or under `max_unit_lines` lines (`300` in the `agent_optimized` preset; `null` disables the check). When a file goes over the cap, `verify-gate` fails if `gate_budget_mode` is `"fail"`, or prints a warning if it is `"warn"`. Test files, generated files, and non-source files like Markdown or JSON are exempt.
2. **`AGENT_UNIT:` header on line 1 (`require_agent_unit_headers`):** When `true`, every newly added non-empty production source file must start with an `AGENT_UNIT: <one-line summary>` comment on line 1 (or line 2 immediately after a `#!` line).
3. **No barrel re-export files (`forbid_barrel_files`):** When `true`, branches cannot add or rename into `index.ts`, `index.tsx`, or an `__init__.py` that imports symbols or defines `__all__`. Callers import directly from the defining module so parallel lanes do not collide on shared export files.
4. **Protected wiring files (`protected_wiring_files`):** Once you populate `protected_wiring_files` with repo-relative paths or globs (it starts empty `[]`), branches cannot modify matching files unless the ticket is explicitly scoped to central wiring and `verify-gate` is run with `--allow-wiring-edit`.

In addition, the `agent_optimized` playbook ([agent-optimized-dev.md](../skills/coordinator/references/agent-optimized-dev.md)) instructs agents to place new routes, panels, and plugins in self-registering auto-discovery directories listed in `AGENTS.md` and to bind interactive UI controls directly to the repository's shared runtime state contract rather than shipping static placeholders. Co-located `units/` capsules (`spec.md` files and `capsule_test_cmd`) and a `.agent/graph.json` code graph are optional extras rather than the main layout; because a committed generated `.agent/graph.json` conflicts across parallel branches, prefer generating it on demand or regenerating it at merge.

### Review Views by Profile

You can configure development rules and review surfaces independently. Setting `"review_surface": "coordinator_ui"` with `"delivery_mode": "wave_preview"` holds wave batch pull requests at `AWAITING_WAVE_REVIEW` until a human reviews the wave and approves it.

- **`review_surface: "github"`:** Each ticket opens its own pull request (or batch pull request in `wave_preview`), and humans review diffs on GitHub or via the standalone Guided PR Review web app (`guided_review_url`).
- **`review_surface: "coordinator_ui"`:** After `verify-wave` and `adv-rev-wave-<N>` pass on `preview/wave-<N>`, the batch pull request waits at `AWAITING_WAVE_REVIEW`. The board's **Wave Review** tab shows a slim status summary card with an **Open Guided Review** handoff button to launch the full-screen review experience.

## Example `coordinator.json` Configurations

### Traditional Repository with Standalone Guided PR Review

```json
{
  "workflow_profile": "traditional",
  "delivery_mode": "github_pr",
  "review_surface": "github",
  "base_branch": "main",
  "gate_command": "./scripts/check.sh",
  "guided_review_url": "https://review.example.com",
  "auto_merge": false,
  "ready_labels": ["ready-for-agent"]
}
```

### Agent-Optimized Repository with Wave Review and Guided PR Review Handoff

```json
{
  "workflow_profile": "agent_optimized",
  "delivery_mode": "wave_preview",
  "review_surface": "coordinator_ui",
  "base_branch": "main",
  "gate_command": "npm test",
  "wave_gate_command": "npm run test:e2e",
  "wave_preview_url": "https://preview.example.com/wave-{wave}",
  "guided_review_url": "https://review.example.com",
  "gate_budget_seconds": 60,
  "gate_budget_mode": "fail",
  "max_unit_lines": 300,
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

Machine-local overrides such as `"dry_run": true`, a local `"guided_review_url": "http://localhost:8080"`, a local `"wave_preview_url"`, or custom `max_parallel_gates` belong in `.agents/coordinator/coordinator.local.json`, which Git ignores, while shared team settings stay in `coordinator.json`.

## Portable `review-bundle.json` and PR Handoff

When `guided_review_url` is configured in `.agents/coordinator/coordinator.json` (or `.agents/coordinator/coordinator.local.json`), publishing a pull request handoff (`coord_cli.py reading-guide --pr <PR> --post` or `coord_cli.py promote-ready --pr <PR> --issue <N>`) works identically for both **Wave PRs (`delivery_mode: "wave_preview"`)** and **traditional PRs (`delivery_mode: "github_pr"`)**:

1. **Compact portable `review-bundle.json`:** Emits `.agents/coordinator/runtime/review-bundle.json` conforming to the standalone Guided PR Review schema (`schema_version: "1.0"`, `source`, `repo`, `pr_number`, `base_ref`, `head_ref`, `title`, `summary`, `focus_guide`, `line_breakdown`, compact `files` without raw diff patches, `CODE_BUG`-only `hotspots`, and deduplicated Gate 2/4 `findings`). Strict Focus Code rules keep tests, fixtures, stylesheets, assets, and generated/lockfiles out of `must_read` and `hotspots`.
   - **Reviewer focus & 2-file floor:** When the newest adversarial review for the head commit (or, if none exists on head, the newest adversarial review for a prior commit of the same change, noting that commit SHA) names 1 to 3 production focus places (`--focus "path:line: what to check"` on `transition` or `- \`path/to/file:line\`: <sentence>` under `### Review notes`), matching plain production files in the diff get `must_read` with signal `reviewer_focus` and lead ahead of all other `must_read` files in the reviewer's order with the cleaned reviewer sentence as the first reason. Diff size (`large_diff`) continues promoting large files to `must_read`. Whenever fewer than 2 changed production source files are `must_read` (with or without a review), the largest remaining changed production source files are promoted until 2 are `must_read` (or no more remain), with signal `largest_change` and reason `Largest production change in this review.` (excluding tests, styles/assets, generated files, pure renames, and docs).
2. **Idempotent PR comment (`<!-- guided-pr-review-link -->`):** Creates or updates a single PR comment containing the **Open Guided Review** link (`<guided_review_url>/review/<owner>/<repo>/pull/<pr_number>`), a 4-category Additions/Deletions summary table (`Production`, `Tests`, `Styles`, `Other`), and a single-line `<!-- guided-review-bundle: {...} -->` payload (escaping `-->` as `--\u003e` and capped safely under GitHub's comment size limit). Only anchored comments authored by the active GitHub user, a trusted maintainer, or `github-actions[bot]` are updated in place.
3. **Zero local secrets or local paths:** Every published bundle and embedded comment is recursively scrubbed so local filesystem paths (`repo_root`, home directories, `file://` URIs, `/tmp/...`), URL credentials, tokens/keys, and active sensitive environment variables never leave the machine.

When `guided_review_url` is unset or invalid (non-`http://`/`https://` or containing embedded credentials), or when `"guided_review_enabled": false` is set in `coordinator.json` / `coordinator.local.json`, Swarm Coordinator skips posting the Guided PR Review comment and `review-bundle.json` cleanly with zero extra GitHub API calls. Setting `"guided_review_enabled": false` lets you turn off PR review links without removing `guided_review_url`.

## Using the Slim Wave Review Sidecar Tab

Rather than duplicating a diff viewer inside the IDE sidecar, the board's **Wave Review** tab renders a slim status summary card and hands full-screen diff inspection, Virtual File reading, inline commenting, and grounded "Ask Agent" Q&A off to the standalone Guided PR Review web app (`sidecars/guided-review/`). Pipeline, Scorecard, and Settings tabs remain unchanged.

The slim status card shows:

- **Smart `Head` selector:** Lists active `preview/wave-*` branches first, followed by open pull request branches from `gh_meta_cache.json` (disabling remote-only branches with a `needs git fetch` note), plus a custom branch input.
- **Wave status and executive summary:** Displays the wave number (or `PR Preview (read-only)` badge on non-wave PR branches), branch ref and short commit SHA, ledger status pill (`awaiting review`, `approved`, `fixes requested`, or `approved an older commit`), and the plain-English summary from `.agents/coordinator/runtime/wave_brief.json` (or deterministic fallback).
- **Verification receipts:** Shows the `verify-wave` receipt badge (pass, fail, timeout, duration, parsed test counts), latest `adv-rev-wave-<N>` verdict (`LGTM` or `CHANGES_NEEDED`), protected wiring edit count, and optional `wave_preview_url` live preview link.
- **Focus Code file counts:** Highlights exact **Must Read (Focus Code)**, **Skim**, and **Collapsed** counts, total changed files and lines, linked ticket chips, and the list of Must Read paths without rendering embedded diff hunks.
- **Open Guided Review button:**
  - When `guided_review_url` is configured and the target matches an open PR (including a `preview/wave-*` batch PR), links directly to `<guided_review_url>/review/<owner>/<repo>/pull/<pr_number>`.
  - When `guided_review_url` is configured without a matching PR, links to `<guided_review_url>/local/<head_ref>`.
  - When `guided_review_url` is not configured, links to local `guided-review serve` (`http://localhost:8080/local/<head_ref>`) and displays the local start command (`guided-review serve --repo .`).
  - Also shows an **Open PR #N on GitHub** link whenever a matching open PR is known.

### Optional `wave_brief.json` Synthesis

An agent or coordinator can optionally write `.agents/coordinator/runtime/wave_brief.json` to enrich both the sidecar status card and the published `review-bundle.json` with plain-English summaries. `coord_cli.py wave-review` and `coord_cli.py reading-guide` load the file only when its `head_sha` matches the reviewed commit (and `wave` matches if provided):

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

When `wave_brief.json` is absent or belongs to an earlier commit, both `wave-review` and `review-bundle.json` fall back cleanly to deterministic summaries from `AGENT_UNIT:` headers, risk reasons, and changed files.

## Wave Decisions and `STALE_HEAD` Protection

All wave-level decisions and ledger comments are stored as commit-pinned rows in `.agents/coordinator/runtime/wave_reviews.jsonl`. After reviewing the diff in the standalone Guided PR Review app (or locally via `guided-review serve --repo .`), you can submit your decision in Guided PR Review or from the sidecar status card:

- **Approve & Merge Wave:** Enter your name in **Your name** and click **Approve & Merge Wave**. Records `APPROVED` pinned to the exact commit SHA and notifies `@coordinator` and `@pr-mgr` with `[WAVE_APPROVED]`. If a new commit lands on `preview/wave-<N>` afterward, status automatically flips to `STALE_HEAD` until re-approved.
- **Send Fix to Swarm:** Enter a summary in **Fix summary (optional)** and click **Send Fix to Swarm**. Records `FIXES_REQUESTED` and notifies `@coordinator` with `[WAVE_FIXES_REQUESTED]` and any open `fix` comments recorded on the wave.
- **Defer to Nit Backlog:** Records a non-blocking `nit` and forwards it through `coord_cli.py append-nits` without holding the wave.

### CLI and View-Only Behavior

You can inspect status, build the portable `review_bundle`, or record ledger rows from the command line:

```bash
# Inspect wave review payload (includes portable review_bundle) or check approval status
python3 skills/coordinator/scripts/coord_cli.py wave-review --wave 1 --json
python3 skills/coordinator/scripts/coord_cli.py wave-review --status --wave 1 --json

# Publish reading guide + portable review-bundle.json + Open Guided Review PR comment
python3 skills/coordinator/scripts/coord_cli.py reading-guide --pr 42 --post --json

# Start the standalone Guided PR Review app locally for offline/local-branch review
guided-review serve --repo .

# Record a comment, fix request, or approval against the current head
python3 skills/coordinator/scripts/coord_cli.py wave-review --comment --wave 1 --kind fix --file src/app.py --line 12 --body "Check empty input"
python3 skills/coordinator/scripts/coord_cli.py wave-review --request-fixes --wave 1 --reviewer "alice" --summary "Handle empty input"
python3 skills/coordinator/scripts/coord_cli.py wave-review --approve --wave 1 --reviewer "alice"
```

When Demo Mode is active, the Wave Review tab shows a sample status card and simulates actions without modifying any repository files. When no active swarm for the project is selected, the repository has not been initialized, or `COORD_VIEW_ONLY=1` is set, the tab opens in view-only mode and disables write actions.
