# Guided PR Review

**Standalone Guided Pull Request Review Web App (Hosted GitHub OAuth + Local Mode) with Interactive "Ask Agent" Q&A.**

Guided PR Review turns pull requests — both **traditional human PRs** and **agent-optimized wave PRs** — into a 4-step Focus Mode walkthrough with a one-sentence Executive Brief, risk tiers, Virtual File grouping, collapsed diff chapters, progress tracking, and an optional grounded Q&A sidebar.

## One Codebase, Two Modes

- **Hosted Mode (`GUIDED_REVIEW_MODE=hosted`, Cloud Run + GitHub OAuth):** Reviewers click one link in a GitHub PR (on `github.com` or GitHub Enterprise Server), sign in with GitHub OAuth, and review strictly under their own GitHub repository permissions. Comments, approvals, and change requests write directly back to GitHub as the reviewer. Access can be restricted with `ALLOWED_GITHUB_USERS`, `ALLOWED_GITHUB_ORGS`, `ALLOWED_REPOS`, and `QA_RATE_LIMIT_PER_MIN`.
- **Local Mode (`guided-review serve --repo <path> [--addr :8080]` or `guided-review --repo <path> [--addr :8080]`):** Runs on `localhost` against local Git branches and `.agents/coordinator/runtime/wave_brief.json` for solo developers or offline `local_branch` reviews. When built after `npm run build`, the binary embeds `frontend/dist` so it can be launched from any repository directory.

## Key Features & Controls

- **One-Sentence Executive Brief & Diff-Scoped Findings:** Summarizes the pull request in one sentence and scopes local findings to changed files and lines.
- **Side-by-Side and Unified Diff Views:** Toggle between split and unified diffs, collapse reviewed files, and switch on **Colorblind mode** for high-contrast blue/orange additions and deletions.
- **Inline Comments & Ask Agent:** Hover any diff line to open a 2-tab inline composer (**Comment** or **Ask Agent**) or open the slide-over **Ask Agent** drawer for PR-wide questions.
- **Flexible Model Auth or Off Switch:** Configure **Ask Agent** with Vertex AI (`GOOGLE_GENAI_USE_VERTEXAI=true` + `GOOGLE_CLOUD_PROJECT`, no static key needed on Cloud Run) or a Gemini API key (`GEMINI_API_KEY`), or disable all model calls with `ASK_AGENT_ENABLED=false`.

## Setup Guides

- [Deploying Guided PR Review on Cloud Run (and Local Mode)](docs/deploy-cloud-run.md) — OAuth app registration (`github.com` and GHES), Secret Manager, Vertex AI vs. Gemini API key setup, allowlists, rate limiting, `ASK_AGENT_ENABLED`, and full environment variable reference.
- [GitHub Action Setup Guide](docs/github-action.md) — Post an idempotent **Open Guided Review** link and diff summary on pull requests, with an `enabled` toggle for forks and repos without a hosted app.

## Ported Reference Logic

`reference/wave_review_v2/` contains the original Wave Review V2 design doc, Focus Code classifier, reading guide, and UI implementation ported from `swarm-coordinator` so Wave 1 preserves every verified review behavior with zero duplication.

## Development

```bash
./scripts/wave_check.sh
```
