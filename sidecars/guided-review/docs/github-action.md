# GitHub Action Setup Guide (`guided-pr-review`)

Post an idempotent **Open Guided Review** link, a quick diff breakdown (Production / Tests / Styles / Other), and an optional compact `wave_brief.json` metadata block on every pull request — for both **traditional PRs** and **agent-optimized wave PRs**.

## How It Works

1. The composite action (`action.yml`) invokes `scripts/post_pr_link.sh` using `${{ github.api_url }}` (automatically matching both `github.com` and GitHub Enterprise Server hosts).
2. It searches existing PR comments for the `<!-- guided-pr-review-link -->` marker and updates that single comment in place instead of posting duplicates on every push.
3. If `wave_brief_path` exists, it embeds a compact `<!-- guided-review-bundle: {...} -->` comment block. On traditional PRs where `wave_brief.json` is absent, the action safely omits the block and still posts the review link and diff summary.

## Setup for `github.com` Repositories

Add `.github/workflows/guided-review.yml`:

```yaml
name: Guided PR Review Link

on:
  pull_request:
    types: [opened, synchronize, reopened]

permissions:
  contents: read
  pull-requests: write

jobs:
  post-review-link:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout repository
        uses: actions/checkout@v4

      - name: Post Guided PR Review link
        uses: <org>/guided-pr-review@v1
        with:
          review_app_url: https://guided-review.example.com
          wave_brief_path: .agents/coordinator/runtime/wave_brief.json
          github_token: ${{ secrets.GITHUB_TOKEN }}
```

## Setup for GitHub Enterprise Server (GHES) Repositories

GHES automatically sets `github.api_url` to `https://github.example.com/api/v3`. Point `uses:` at your internal repository mirror and set `review_app_url` to your hosted Guided PR Review URL:

```yaml
name: Guided PR Review Link

on:
  pull_request:
    types: [opened, synchronize, reopened]

permissions:
  contents: read
  pull-requests: write

jobs:
  post-review-link:
    runs-on: self-hosted
    steps:
      - name: Checkout repository
        uses: actions/checkout@v4

      - name: Post Guided PR Review link
        uses: <org>/guided-pr-review@main
        with:
          review_app_url: https://guided-review.example.com
          wave_brief_path: .agents/coordinator/runtime/wave_brief.json
          github_token: ${{ secrets.GITHUB_TOKEN }}
```

## Inputs Reference

| Input | Required | Default | Description |
| --- | :---: | --- | --- |
| `review_app_url` | Yes | — | Base URL of the hosted Guided PR Review web app (`<url>/review/<owner>/<repo>/pull/<pr>`). |
| `wave_brief_path` | No | `.agents/coordinator/runtime/wave_brief.json` | Path to Swarm Coordinator's `wave_brief.json`; omitted safely if absent. |
| `github_token` | No | `${{ github.token }}` | Token with `pull-requests: write` permission used to read PR files and create/update the comment. |

## Local Preview (`--format-only`)

Test comment rendering locally without calling the GitHub API:

```bash
REVIEW_APP_URL="https://guided-review.example.com" \
GITHUB_REPOSITORY="acme/my-repo" \
PR_NUMBER="42" \
./scripts/post_pr_link.sh --format-only
```
