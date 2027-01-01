# Product Requirements: Swarm Coordinator

## 1. What it is

Swarm Coordinator is a plugin for Antigravity. It is experimental, it is open source (Apache 2.0), it is not an officially supported Google product.

You bring a list of tickets. The plugin puts several coding agents to work on your Git repository at one time. Out come pull requests for a person to review. If you do not use GitHub, out come tested branches on disk.

Three parts make it up:

- A skill. One lead agent, called the Coordinator, reads it to learn how to take work through six gates.
- A command-line tool, `coord_cli.py`. Python is all it needs.
- A board. Each ticket is on it, with where it stands. A Scorecard beside it tells you how past tickets went.

Why a plugin for this? Writing code is not the slow part for a team of agents. The slow parts are these: agents editing the same files; agents grading their own work; review loops with no end; too many test runs on one machine; merges at the wrong moment.

Those are the Coordinator's job. It picks the next tickets. It groups small ones that belong together. It holds agents off each other's files, sends each review to a different model family, stops loops, sets the merge order.

People still decide three things: what the product does, what its public interfaces are, when to merge. The daily round of tests, code, checks, review goes on by itself. You watch the board.

## 2. The problems it solves

Put several agents on one repository; five things go wrong.

**Agents collide on files.** Two workers take related tickets. Both edit the same source file, the same lock file, the same database schema. You get merge conflicts. You get broken branches.

**One model has blind spots.** Say one model family writes the plan, then the tests, then the code. Then it grades its own pull request. It misses the same things each time. A wrong claim in the pull request text gets past CI too, if no second reader holds the text against the change.

**Review loops do not end.** With no limit, author and reviewer burn model quota on points of style. By pass three the reviewer wants new things on lines that were never touched. Or it wants an edit from pass one undone.

**Merges come too early, or in the wrong order.** Some review bots post their comments one to four minutes after CI is done. Merge seconds after CI goes green; you miss them. Order matters as well. Merge a shared file (a manifest, a schema) ahead of the small unrelated pull requests; the other branches get conflicts.

**Lessons get lost.** A person finds a subtle bug after the automated checks have passed. The finding stays in a closed pull request thread. A later wave makes the same bug in another place.

## 3. Who it is for

| Who | Their situation | What they use most |
| :--- | :--- | :--- |
| A solo maintainer or tech lead | Owns an active Git repository, with or without required reviews. Wants more work done in parallel, review by a second model family, and a choice between automatic merges and holding each one. | The pipeline view, the quota bar, the Cross-Model switch, and the settings that hold or allow merges. |
| An engineer on a shared repository | Works beside teammates, or with a tracker such as Jira or Linear. Needs the agents to leave teammates' branches alone and follow the review rules. Needs settings that apply to one machine only. | The Up Next queue, the file locks, the human review queue, and the dry-run and wait settings. |
| Someone who writes specs first, or is trying it out | Runs work from Markdown tickets kept in the repository, with no GitHub at all, or looks at the board before setting up a real project. | `coord_cli.py init --local-tickets`, ticket links that open in the editor, and demo mode. |

## 4. Goals and limits

### 4.1 Goals

- Take tickets all the way to pull requests or to tested branches, through Gates 1 to 6, using either the `traditional` per-ticket pull request workflow or the `agent_optimized` workflow (`delivery_mode: "wave_preview"` and `review_surface: "coordinator_ui"`).
- Stop file collisions by default. Lock files in open pull requests, allow
  small ticket bundles, and allow work to build on a pull request waiting for
  review. Let owners opt in to building overlapping tickets separately.
- Keep the machine usable and checks fast. Local check runs wait in a queue, each run gets a share of the CPUs, a change to a few folders can run a shorter set of checks, Tier 1 gate speed budgets flag or fail slow local runs, and `verify-wave` runs slower integration suites once on the combined wave branch.
- Catch what the author missed. A read-only test reviewer checks the tests. A reviewer from a different model family checks the code and the claims in the pull request. A switch on the board turns the second family off when its quota is low.
- Give human reviewers a focused surface. The board's **Wave Review** tab presents a 4-step guided walkthrough for combined `preview/wave-*` branches and open pull request branches, separating high-risk production files from tests, fixtures, and styling.
- Show what every card is doing at a glance. Every ticket card displays an explicit activity state (`needs_you`, `active`, `running_checks`, `queued`, `blocked`, or `parked`) and reason, with a header filter bar to isolate active work, waiting tickets, or items needing your decision.
- Limit cost and waiting. Review rounds are capped. Later rounds look only at what changed. The board shows how long each step took. At least 15% of the other family's quota is kept back for reviews.
- Move merged tickets off the board after 24 hours and keep their history in the Scorecard, for all time and for the last 20 tickets.
- Work with nothing to install beyond Python 3.10 and Node.js 20. Work with GitHub.com, GitHub Enterprise Server, Markdown tickets in the repository, and trackers that can print their tickets as JSON.

### 4.2 What it does not do

- Work from a chat request with no ticket behind it, or a ticket with no acceptance criteria.
- Work with version control other than Git.
- Deploy to production. Write to a live database. Change cloud resources. Not unless you sign off.
- Guess. An unclear spec, a public API that would change, a design choice: each goes to a person.
- Get round branch protection, or resolve a teammate's review thread (it will if asked).
- Depend on a hosted service, a hosted database, outside packages.

### 4.3 Three things to weigh first

Where your tickets live is one choice. How branches get built is another. The design brings three limits with it.

**You need tickets first.** A wave starts from numbered tickets, always. Swarm Coordinator does not write them. How do you get them? One way is a set of skills like [Matt Pocock's agent skills](https://github.com/mattpocock/skills). They interview you on the design, write the spec, cut the work into GitHub issues with blocking links, add triage labels.

GitHub issues can be read; they can be updated. The same goes for Markdown files. A third source is some other tracker, read through a command you supply. That one is read-only today. Its keys are turned into numbers (`PROJ-142` is ticket 142), which means the numbers have to be unique in the repository. Closing such a ticket after the merge is up to your own tooling.

**Git you need. GitHub you can do without.** Three things rest on Git: a separate checkout for each worker, the check on which files changed, the proof that local checks passed on a given commit. Only the pull request automation needs GitHub. Are you on GitLab, Bitbucket, Gitea, or a repository with no remote? Set the delivery mode to `local_branch`. Gates 1 to 4 still run, on disk. Pushing the branch is then yours to do. So is the merge request.

**It uses more tokens.** A wave of agents spends far more tokens (far more model quota, too) than one chat does. For each ticket several workers start: one codes, one reviews tests, one reviews code. Round limits cut the cost. Smaller later rounds cut it. Skipping the test gate for docs changes cuts it. None of them takes it away. Usage is your responsibility; quota is too. My advice is a small first wave (automatic merging starts off by default, and dry run holds reviewer requests too) until you trust what comes out on your own repository.

## 5. How you use it

### 5.1 Set up a project

Open a chat in Antigravity and ask the agent to install the plugin, restart Antigravity to turn it on, then open your Git repository and ask the agent to set up Swarm Coordinator (mentioning if your tickets live in Markdown files). The agent runs `coord_cli.py init` for you, or you can run it yourself from the command line (`--local-tickets` for Markdown tickets).

Two workflow profiles are supported via `workflow_profile`:

- **`traditional` (default):** Keeps your existing file layout, delivers per-ticket GitHub pull requests (`delivery_mode: "github_pr"`), and uses GitHub pull request reviews (`review_surface: "github"`).
- **`agent_optimized` (`init --profile agent-optimized`):** Configures small single-purpose source files (`max_unit_lines: 300`, `forbid_barrel_files: true`, `require_agent_unit_headers: true`), a 60-second Tier 1 local check budget (`gate_budget_seconds: 60`, `gate_budget_mode: "fail"`), wave preview delivery (`delivery_mode: "wave_preview"`), review inside the board UI (`review_surface: "coordinator_ui"`), and a starter `AGENTS.md` when none exists.

In both profiles, tests for a change go in a new test file named for that change (edit an existing test file only when the change alters what it checks), helper code lives in one existing helper file or uses distinct names so parallel test files do not collide, `AGENTS.md` wins if it says otherwise, and reviewers ask for this without blocking merge. Tests also run side by side, so any test that starts a server binds port `0` instead of picking a free port first and each test uses its own temporary folder and data. Developers also follow default reading rules (search before opening, read only the needed part of long files, open one pattern test file, and stop once ready to edit) unless `AGENTS.md` says otherwise.

What does `init` do? It finds the remote address, the main branch, the command that runs your checks. It makes a folder, `.agents/coordinator/`. Two files go in: a settings file, plus a file of review lessons. Commit both.

Some settings belong to one machine. Those go in a second file, `coordinator.local.json`; Git ignores it. The path of the GitHub command-line tool is an example. How many check runs may go at one time is another. Dry run is a third.

### 5.2 Choose the work

Look at the top of the pipeline view. The Up Next bar is there. It tells you:

- where the tickets come from;
- which tickets are ready, with no locked file in their way;
- which ones wait on a pull request still in review;
- which small tickets could share one worker in `wait`;
- how many open issues have no ready label, if the project asks for one (no card is drawn for those).

One click dispatches a ticket or a wave. By default, wave tickets do not share
files. Click a ticket number to open the issue in the browser or the Markdown
ticket in the editor.

Hard work can take two optional steps ahead of the gates. In the first, three planners each write a plan; a judge picks the best parts. In the second, three versions of a screen are built on a throwaway branch for you to try.

### 5.3 The six gates

A dispatched ticket goes through the gates in order.

| Gate | What happens |
| :--- | :--- |
| 1. Scope | The developer agent lists numbered acceptance criteria and the files it will change. None of those files may be locked by another ticket. A change to docs only (`[!.]*.md`, `docs/**`, `LICENSE`, `.gitignore`) may skip Gate 2; `.agents/coordinator/**` and Markdown under top-level dot-directories are excluded so coordinator settings and review lessons never fast-track. |
| 2. Failing tests | The developer writes tests that fail for the right reason. A read-only test reviewer checks them one by one against the acceptance criteria. The reviewer does not see the developer's explanation. |
| 3. Code and local checks | The developer writes the code in its own checkout and runs the project's checks through `verify-gate`. Runs wait in a queue. Tier 1 gate speed budgets (`gate_budget_seconds` and `gate_budget_mode`) warn or fail when a run takes too long or adds wall-clock sleeps to tests, and structural rules (`max_unit_lines`, `forbid_barrel_files`, `require_agent_unit_headers`, `protected_wiring_files`) keep units small and isolated when enabled. A run that passes leaves a receipt for that exact commit. The work then becomes a draft pull request, a local branch, or a branch staged on top of a pull request that is in review. |
| 4. Independent review | A reviewer from a different model family reads the change and the claims made about it. Approval is a written verdict for one commit. A later review that does not approve cancels it. Each blocking finding names its cause. Small points go to a separate list. In `wave_preview` mode, verified ticket branches merge onto `preview/wave-<N>`, run `verify-wave` once, and pass an adversarial wave review (`adv-rev-wave-<N>`). |
| 5. Wait, then merge | When `review_surface` is `"coordinator_ui"` in `wave_preview` mode, the wave pauses at `AWAITING_WAVE_REVIEW` for human sign-off in the board's **Wave Review** tab before promoting and merging the batch pull request. Otherwise, the pull request is marked ready once local checks, review, CI, open threads, and conflicts are clear, then waits for review bots and human reviewers and holds clean pull requests for manual merge by default (or merges in order once `auto_merge` is `true`). |
| 6. Clean up | Merged checkouts are removed, tickets are closed, lessons are written down, and after 24 hours the card moves off the board into the archive. Its history stays in the Scorecard. |

The exact commands, settings and file names behind each gate are in the [design document](TDD.md).

### 5.4 Watch the board

The board opens in a side pane. It opens in the sidebar too. A single line at the top says how much quota each model family has left; click it to see reset times, plus the helper agents. When no swarm is running, the board still shows a live repository view with open pull requests, the Up Next queue, and worktrees.

The toolbar switches between the **Pipeline**, **Scorecard**, **Settings**, and **Wave Review** views, plus Cross-Model review and demo mode. The Settings view reads and saves both `coordinator.json` and `coordinator.local.json` with validation.

Every board card and blocked Up Next row carries an explicit activity state (`needs_you`, `active`, `running_checks`, `queued`, `blocked`, or `parked`) with a one-line reason and elapsed time on the card strip, and full provenance under `"Why it's here"` in the ticket drawer. A header filter bar switches between **All**, **Active** (`active` or `running_checks`), **Waiting** (`queued`, `blocked`, or non-terminal `parked`), and **Needs You** (`needs_you`).

A drawer opens for each ticket. In it: the transcript, the acceptance criteria, where the time went, and the card's current blocker. On each card a clock runs for the current step. Does the Coordinator need a decision from you? An escalation panel shows the full context, option trade-offs, and recommendation, with one-click option buttons and an in-panel follow-up box.

### 5.5 Learn from past tickets

The Scorecard sets all tickets beside the last 20. It has four panels. Where does the time go? Which CI checks fail? Which changes did a human send back after the agents had approved them? Which lessons come up again and again? One click turns a repeated finding into a check, or into a written lesson.

### 5.6 Pull request risk band

Every pull request sent to human review carries an informational risk band (`Low`, `Medium`, `High`, or `Unknown`) with plain-English reasons at the top of its reading-guide comment and on its board card and detail drawer. It never blocks a merge, skips a check, or changes reviewer assignment.

- **Fixed thresholds across all projects (no settings in `coordinator.json`):** `High` fires on more than 500 changed source lines (leaving out tests, lockfiles, and generated files), non-merge commits after the last adversarial approval or no adversarial approval on record, 1 or more post-Ready bounces, 3 rounds or more of adversarial review, a `sensitive_paths` file paired with another `Medium` trigger, or 2 or more `Medium` triggers. `Medium` fires on a `sensitive_paths` file alone (defaults cover auth/permissions, secrets, migrations, CI workflows, lockfiles, infra config, `.agents/coordinator/**`, `.githooks/**`, `scripts/check.sh`, and any repo-relative `gate_command` script), 200 to 500 source lines, same model family between developer and adversarial reviewer, 2 rounds of adversarial review, an area with at least a 15% escape rate across 10 merged pull requests or more, a file on an active repeat-finding card, or a scoped local gate. Missing core diff or approval inputs yield `Unknown`; missing model-family pairing or local gate receipt floors at `Medium`; areas with fewer than 10 merged pull requests add a note without penalizing `Low`.
- **Calibration on the Scorecard:** Merged pull requests are grouped by their first Ready-time band (plus `"no record"` for earlier pull requests) and the Scorecard warns if `High` pull requests do not escape more often than `Low` pull requests.

### 5.7 Guided Wave Review

The **Wave Review** tab provides a 4-step guided review experience for both combined `preview/wave-*` branches and open pull request branches:

- **Focus Mode header and smart `Head` selector:** Folds away pipeline chrome while the tab is open, lists active `preview/wave-*` branches followed by open pull request branches, shows `verify-wave`, protected wiring edit counts, and `adv-rev-wave-<N>` status, and exposes **Approve & Merge Wave**, **Send Fix to Swarm**, and **Defer to Nit Backlog**. Any non-`preview/wave-*` head opens as a read-only `PR Preview (read-only)` (hiding Approve, Send Fix, and Defer buttons, disabling line comments, and showing an `Open PR #N on GitHub` link when matched) unless `delivery_mode` is `"wave_preview"` and `review_surface` is `"coordinator_ui"`.
- **Executive Wave Brief and line-breakdown bar:** Summarizes the wave in plain English (using optional `wave_brief.json` when present for the current commit) alongside a 4-bucket bar (`Tests & Fixtures`, `Styling / CSS`, `UI Components`, `Core Logic & Server`) and human judgment callouts.
- **Four guided steps:**
  1. **Try the Solution:** Live preview link (`wave_preview_url`) and walkthrough checklist.
  2. **Focus Code:** Strict high-risk production code cards (`Must Read` keeps tests, fixtures, stylesheets, and assets out) with `Mark Reviewed` progress tracking saved per project and commit SHA.
  3. **Virtual File Chapters:** Optional deep dive across **By Risk Tier**, **Virtual File** (`agent_optimized`) or **Risk Hunks** (`traditional`), and **By Ticket** with Reviewer Briefs and inline comments.
  4. **Tests & Automated Proof:** `verify-wave` and `adv-rev-wave-<N>` badges, the `AC1..ACk` behavioral checklist, and expandable test diffs.

## 6. Requirements

`overlapping_tickets` in `coordinator.json` defaults to `"wait"`, which keeps
file locks and allows bundles. `"together"` builds ready same-wave tickets
on separate branches, even when they share files. This can finish a wave
sooner but costs more in model usage, conflict resolution, and repeat checks.
`"together"` requires `auto_merge` on and `dry_run` off. Otherwise use `"wait"`
and report a `config_warnings` entry. Merge one ticket at a time in gate-pass
order while keeping the usual approval checks. Require the live target in the
branch and a passing gate on the exact head. Hold stale pull requests both
when marking Ready and when checking readiness to merge.

Waves with more than one ticket need a clean joint review after all tickets
land on the review target. For `wave_preview`, review the combined preview tip
before opening the batch pull request. In other modes, review the base branch.
Do not close or hand off the wave without a valid receipt. The reviewed commit
may trail the target if it is still an ancestor and later changes do not touch
files changed by the wave.

| ID | Area | Requirement | Priority |
| :--- | :--- | :--- | :--- |
| FR-01 | Setup | `init` creates the settings file, the lessons file and the ignore rules. Settings for one machine live in a separate ignored file. | P0 |
| FR-02 | Ticket sources | Read tickets from GitHub issues, from Markdown files in the repository, or from a command that prints JSON. One command reads or updates a ticket whatever the source. Report which files are locked and which tickets could be bundled. | P0 |
| FR-03 | Delivery | Deliver as GitHub pull requests (`github_pr`), local branches (`local_branch`), or combined wave preview branches (`wave_preview`). Each ticket gets its own Git worktree. Merged worktrees are removed safely. | P0 |
| FR-04 | Message board | Use the host's swarm board when there is one. Otherwise use a message file in the project, with file locking. | P0 |
| FR-05 | Recorded steps | Record each gate change as one of 21 checked event types, per ticket, so that a status message about one ticket never changes another. | P0 |
| FR-06 | Model choice | Find the real model names and the quota left. Start reviewers on a different model family, keeping 15% of its quota in reserve. Offer a switch on the board to turn this off. | P0 |
| FR-07 | Test review | Require failing tests, matched one to one with the acceptance criteria and approved by an independent read-only reviewer, before any code. Docs-only changes are exempt. | P0 |
| FR-08 | Local checks | Run local checks through a first-come queue with a CPU share for each run. Support shorter checks for named folders, extra checks for named files, Tier 1 gate speed budgets, test-sleep scanning, and structural rules (`max_unit_lines`, `forbid_barrel_files`, `require_agent_unit_headers`, `protected_wiring_files`). Scan for secrets. Write a receipt for the checked commit. Refuse changes to files outside the plan or under lock. | P0 |
| FR-09 | Code review | Have an independent reviewer read every change and the claims in its description. Each finding names one of five causes: spec, plan, weak tests, infrastructure or code bug. | P0 |
| FR-10 | Loop limits | Later review rounds look only at what changed. Stop after 3 rounds of test review (warning at round 2, with round 3 as a bounded extension when converging), 3 rounds of code review on a draft (plus 1 bounded extension pass to round 4 when converging), and 2 bounces after ready. Then ask a person. | P0 |
| FR-11 | Merge control | Support a wait after CI, including none. Hold clean pull requests for manual merge by default (`auto_merge: false`), with opt-in automatic merging (`auto_merge: true`) and dry run (`dry_run: true`). Merge without a human reviewer on a repository that asks for none when automatic merging is enabled. In `wait`, merge unrelated pull requests first and shared files after. | P0 |
| FR-12 | Optional planning | Offer a three-plan comparison and a three-version screen prototype ahead of the gates. | P1 |
| FR-13 | Board page | Serve the board as one page with its styles and script inside, so that it loads in the host's protected web view. Show a short quota line and live step clocks. Open only safe links. | P0 |
| FR-14 | Board actions | Offer the operator's actions on the board: send an instruction, pause or resume a ticket, change a model, break a loop, ask for a new review, dispatch tickets, act on Scorecard items, and merge what is ready. | P1 |
| FR-15 | Archive | Move a merged card off the board after the set number of hours, 24 by default. Keep it out of the Up Next queue. Keep the count of archived cards and the Scorecard history. | P0 |
| FR-16 | Scorecard | Report working time apart from time spent waiting for a person. Record CI failures and changes a human sent back. Show where time is lost. Turn repeated findings into checks or lessons. | P1 |
| FR-17 | Demo mode | Show a fixed sample of the pipeline and the Scorecard at any time, from the address or from a toolbar switch. | P1 |
| FR-18 | Wave Review & integration gate | Support `traditional` and `agent_optimized` workflow profiles, run `verify-wave` once on combined wave branches with commit-pinned receipts, and offer a 4-step guided **Wave Review** tab in the board for `preview/wave-*` branches (with SHA-pinned approvals and fix requests) and open pull request branches (in read-only preview mode). | P1 |
| FR-19 | Card activity states | Derive explicit card activity states (`needs_you`, `active`, `running_checks`, `queued`, `blocked`, `parked`) with one-line reasons, drawer provenance, and a header filter bar (`All`, `Active`, `Waiting`, `Needs You`). | P1 |

## 7. Safety

Agents get bounded jobs, each in a checkout of its own: write code, review tests, review code, run checks. Product scope is for people. Security is for people. Release policy is too.

### 7.1 When the Coordinator stops and asks

Four cases. In each it pauses the one ticket concerned, then asks you in chat.

- **The spec is unclear.** Neither the issue text nor the design records settle a question (about the product, an API, a schema, the user experience).
- **Production is at risk, or a public contract is.** The work would write to a live database. Or change cloud resources. Or edit secrets. Or need an operator to do something after the merge. Steps like these are written down under a "Merge Danger" heading in the pull request; agents never carry them out.
- **Git history is at risk, or a teammate's work is.** The work would force-push a pull request branch. Or overwrite commits a teammate made.
- **A dispute does not settle.** A loop limit is hit, or two reviews disagree, over a design choice that matters. Small points that can wait go to a list of their own.

### 7.2 Rules with no exceptions

- Agents leave production databases alone. Cloud resources too. Release tags too.
- A pull request is open? Then its branch gets new commits, plus merges from the main branch. That is all: no force-push, no amended commit, no rebase. There is one case where a rebase is fine. A staged branch has no pull request so far; the pull request under it gets merged.
- Test data is made of plain placeholder strings. Secret scanners then pass over the history.
- A person's review thread is never resolved automatically. It takes a fix, plus the Coordinator's sign-off.
- Can a bot's pull request be approved with no person involved? Yes, if three things hold. The bot is on the project's list. The change touches allowed manifest or lock files, nothing else. It was checked in a separate checkout.
- An approval can carry over a merge from the main branch. The merge has to be clean; it has to be automatic. Git 2.38 or newer is needed for that check.

## 8. How success is measured

Seven measures, all taken from the project's own history files.

| Measure | What it is | Which way it should go |
| :--- | :--- | :--- |
| First-pass rate at Gate 4 | Share of changes the independent reviewer approves in round 1 with nothing sent back. | Up, as lessons become checks. |
| Human escape rate | Share of changes approved at Gate 4 that a human reviewer then sends back. | Down, towards zero for faults seen before. |
| Working time in Gates 1 to 5 | Median, 90th percentile and sample size of working time for each gate and step. Time with no activity is counted apart as paused. Waiting for a human review, or for the pull request underneath, is left out. | Down. |
| Causes of bounces | How findings at Gates 4 and 5 divide among the five causes. | Away from weak tests and code bugs, which can be prevented. |
| Loop limit rate | Share of tickets that hit a loop limit or a review conflict. | Below 5% of dispatched tickets. |
| Time from approval to merge | Time from human approval, and the end of the wait after CI, to the merge. | One pass over the ready pull requests, with no repeated trial merges. |
| Time to first wave | Time from cloning the plugin to seeing a live board for a project. | Under 5 minutes, with nothing else to install. |

## 9. What is included and what may come later

### 9.1 What is included

- **The command-line tool,** `coord_cli.py`, split into modular files under `coord_lib/` with 33 commands and no outside packages. They cover setup, workflow profiles, tickets, pull requests, reviewer reading guides with risk bands, local checks, wave integration (`verify-wave`), guided wave review (`wave-review`), worktrees, recorded steps, the message board, models and reviewers, human escapes, CI failures, lessons, project-data audits, the Scorecard, and GitHub project boards. The [design document](TDD.md) lists them.
- **The skill,** with the six gates, four role guides for the developer, the test reviewer, the code reviewer and the pull request manager, the `agent_optimized` development playbook, stuck-wait guards, all three delivery modes, staging on top of an open pull request, review by a different family, and the two optional planning scripts.
- **The board,** split into modular files under `sidecars/board/lib/` and `sidecars/board/ui/`, in the side pane and the sidebar: the quota line, step clocks, explicit card activity strips and header filter bar, `"Why it's here"` drawer provenance, the time breakdown, the Up Next bar, the human review queue, the live repository view, rich escalation panels with option trade-offs and in-panel follow-up, a Settings panel for `coordinator.json` and `coordinator.local.json`, the 4-step guided Wave Review V2 tab, risk-band pills and drawer reasons, the 24-hour archive, project-data cleanup, stuck-wait nudge buttons, the Scorecard panels (including token use, gate-order checks, and risk-band calibration), and demo mode.

One script, `./scripts/check.sh`, runs the hygiene check and every test.

### 9.2 What may come later

- Writing status back to Jira, Linear or GitLab when tickets come from a command.
- Watching GitLab merge requests.
- Exporting the Scorecard as a page for a release review.
- A starting point for a lint check when a lesson is turned into a check.
