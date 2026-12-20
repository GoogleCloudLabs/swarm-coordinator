# Guided PR Review

**Standalone Guided Pull Request Review Web App (Hosted GitHub OAuth + Local Mode) with Interactive "Ask Agent" Q&A.**

Guided PR Review turns large pull requests — both **traditional human PRs** and **agent-optimized wave PRs** — into a calm, 4-step Focus Mode walkthrough with risk tiers, Virtual File grouping, collapsed diff chapters, progress tracking, and a grounded Q&A agent sidebar.

## One Codebase, Two Modes

- **Hosted Mode (Cloud Run + GitHub OAuth):** Reviewers click one link in a GitHub PR (on `github.com` or GitHub Enterprise Server), sign in with GitHub OAuth, and review strictly under their own GitHub repository permissions. Comments, approvals, and change requests write directly back to GitHub as the reviewer.
- **Local Mode (`guided-review serve --repo <path> [--addr :8080]` or `guided-review --repo <path> [--addr :8080]`):** Runs on `localhost` against local Git branches and `.agents/coordinator/runtime/wave_brief.json` for solo developers or offline `local_branch` reviews. When built after `npm run build`, the binary embeds `frontend/dist` so it can be launched from any repository directory.

## Ported Reference Logic

`reference/wave_review_v2/` contains the original Wave Review V2 design doc, Focus Code classifier, reading guide, and UI implementation ported from `swarm-coordinator` so Wave 1 preserves every verified review behavior with zero duplication.

## Development

```bash
./scripts/wave_check.sh
```
