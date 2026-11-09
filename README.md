# Swarm Coordinator

Swarm Coordinator is an Antigravity plugin (v0.1.0) for parallel multi-agent coding on a Git repository. You get a 6-gate coordinator skill paired with a token-authenticated live Kanban board and scorecard sidecar, backed by GitHub Issues, local Markdown spec tickets, or an external tracker command.

## What It Does

Parallel coding agents collide fast when multiple workers edit shared files or grade their own pull requests. Swarm Coordinator puts one lead Coordinator agent in charge of taking backlog tickets to human-ready pull requests (`github_pr`) or verified local branches (`local_branch`), with a compact expandable quota strip and live operator controls in the sidecar.

You own architecture calls, public contracts, and merge policy.

Each ticket advances from Gate 1 to Gate 6 in order:

* Gate 1 checks the ticket spec (`coord_cli.py ticket <N>`), numbered acceptance criteria (`AC1..ACk`), file locks, and plan.
* Gate 2 writes failing behavioral tests and audits 1-for-1 acceptance coverage via `test-rev-<issue>`, while pure docs or metadata edits (`fast_track_globs`) skip Gate 2 only.
* Gate 3 implements the change in an isolated git worktree (`dev-<issue>`), runs `verify-gate` to confirm zero unassigned file drift, and opens a Draft pull request (`github_pr`) or commits a verified branch (`local_branch`).
* Gate 4 routes `adv-rev-<issue>` onto an opposite model vendor family via `swarm` or `coord_cli.py spawn-reviewer` (`agentapi` + `coord_cli.py models`) when multi-vendor quota is at least `min_cross_family_quota_pct` (default 15%), with a one-click `Cross-Model: ON / OFF` toolbar override and a fresh-context high-tier subagent fallback.
* Gate 5 flips the pull request Ready, enforces `settle_seconds` (300 seconds by default, `0` when disabled), honors `dry_run` and `auto_merge` holds, supports solo-maintainer repos (`default_reviewers: []`), and drains ready pull requests leaf-first.
* Gate 6 prunes merged worktrees, updates `.agents/coordinator/review-pitfalls.md`, and ages completed cards off active Kanban columns after `merged_retention_hours` (default 24, compacting expired runtime rows into `.agents/coordinator/runtime/archive.jsonl`) while keeping full history in the Scorecard.

## Repository Layout

```
swarm-coordinator/
├── plugin.json                # Antigravity plugin manifest (v0.1.0)
├── assets/logo.svg            # Plugin icon
├── docs/PRD.md                # Product Requirements Document
├── docs/TDD.md                # Technical Design Document & schemas
├── docs/architecture.html     # Offline interactive 6-Gate pipeline diagram
├── scripts/oss_hygiene.py     # License header and leak verification gate
├── scripts/check.sh           # One-command offline test runner
├── sidecars/board/            # Node.js ESM inlined Kanban + Scorecard sidecar
├── skills/coordinator/        # 6-Gate coordinator skill + role briefs + CLI
└── tests/                     # Python + Node.js unit suites
```

## Quickstart and Configuration

Clone this repo into `~/.gemini/config/plugins/swarm-coordinator`, restart Antigravity so it indexes the plugin folder, and enable **Swarm Coordinator** under **Skills & Customizations -> Plugins**. Before starting a wave, you can preview sample pipeline and scorecard data in zero-setup showcase demo mode (`?demo=1`), which hides itself automatically once a live board is active.

Initialize your target repository:

```bash
python3 skills/coordinator/scripts/coord_cli.py init --repo /path/to/your/repo
```

`init` writes `.agents/coordinator/coordinator.json` and `.agents/coordinator/review-pitfalls.md`, and configures `.agents/coordinator/.gitignore` to ignore `coordinator.local.json`, `nit-backlog.md`, and `runtime/`. Put machine-specific overrides in `.agents/coordinator/coordinator.local.json` so committed repository config stays portable:

* **Backlogs & delivery modes:** Pass `--local-tickets` to `init` to work from `.agents/coordinator/tickets/*.md` (updated via `coord_cli.py ticket <N> --set-state open|in-progress|done`), or set `"backlog_source": "command"` with `"backlog_command"` for an external JSON tracker CLI. Set `"delivery_mode": "local_branch"` to verify and land branches locally without opening GitHub pull requests.
* **Merge & settle controls:** By default `"auto_merge": true` and `"default_reviewers": []` allow settled Gate-4-clean pull requests on unprotected solo repositories to merge automatically (since GitHub blocks self-approving your own PR). Set `"default_reviewers": ["teammate"]` to require human review, `"auto_merge": false` to pause at `READY_FOR_MANUAL_MERGE`, `"dry_run": true` to hold before reviewer pings and merges, or `"settle_seconds": 0` on repositories without post-CI bots.
* **Cross-model reviews & board retention:** `"cross_family_review": true` (`"min_cross_family_quota_pct": 15`) pairs Claude and Gemini across build and review gates by default and can be toggled live via `Cross-Model: ON / OFF` in the sidecar toolbar. `"merged_retention_hours": 24` controls when Gate 6 cards age off the active Kanban columns into `runtime/archive.jsonl`.

See [docs/TDD.md](docs/TDD.md) for the full configuration reference and runtime JSONL schemas.

## Local Development

No external packages are needed at runtime. Python 3.10+ and Node.js 20+ (bundled with Antigravity) run the whole plugin out of the box.

Turn on the git pre-commit hook:

```bash
git config core.hooksPath .githooks
```

Run all checks:

```bash
./scripts/check.sh
```

## License and Disclaimers

Licensed under the [Apache 2.0 License](LICENSE).

This is not an officially supported Google product. This project is not eligible for the Google Open Source Software Vulnerability Rewards Program.
