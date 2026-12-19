# PRD: Guided PR Review

## Problem

Large pull requests — especially multi-ticket agent-optimized wave PRs (50–120+ atomic files) or complex human refactors — overwhelm reviewers in GitHub's flat alphabetical *Files Changed* view. Meanwhile, an IDE-embedded review pane only works on the author's local machine and excludes teammates who review in a browser.

## Solution

Build a single standalone web application (`guided-review`) that works for **both traditional GitHub PRs and agent-optimized wave PRs**, running from one codebase in either **Hosted GitHub OAuth mode** or **Local Git mode**:

1. **Portable `review-bundle.json` Contract:** Consumes Swarm Coordinator's `wave_brief.json` / review bundle when present (carrying Gate 2/4 history and virtual-file metadata), or synthesizes the exact same Focus Mode guided bundle on the fly for any traditional GitHub PR.
2. **Strict GitHub Permission Enforcement:** In Hosted mode, reviewers authenticate via GitHub OAuth (supporting both `github.com` and GitHub Enterprise Server). Every diff read, file fetch, inline comment, and approval executes using the reviewer's own OAuth token — never a shared privileged service token.
3. **Focus Mode 4-Step Guided UI (ported from Wave Review V2):**
   - Slim executive summary header + visual production/test/config line breakdown bar.
   - Strict Focus Code filter (never promoting CSS, test files, or `WEAK_TESTS` into Must Read).
   - Three view modes: **By Risk Tier** (default), **Virtual File** (re-assembling atomic `<=150L` units into logical modules), and **By Ticket**.
   - Collapsed-by-default diff cards with per-file **Mark Reviewed** progress tracking.
4. **Grounded "Ask Agent" Q&A Drawer:** Reviewers highlight any hunk or chapter and ask questions. A grounded Q&A backend (Gemini API / pluggable provider) reads only the PR diff and reviewer-authorized repo context, answers with clickable `file:line` citations, and offers one-click drafting of an inline GitHub review comment.
5. **Native GitHub Review Actions + GitHub Action:** Submit inline comments, Approve, or Request Changes straight to GitHub; ship a reusable `action.yml` that posts an **"Open Guided Review"** link on any PR.
