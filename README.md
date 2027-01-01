# Swarm Coordinator

Swarm Coordinator is an experimental Antigravity plugin that runs software development like a small factory. At its core is a skill that turns your main chat into the Coordinator. The Coordinator uses Antigravity's swarm feature to pull tickets from a backlog and run each one through a series of automated gates, ending in a pull request ready for a person to review. A Kanban board lets you watch and manage the work as it moves through the factory, and a Scorecard helps you turn what you learn into changes that improve it. This is not an officially supported Google product.

Tickets come in from GitHub Issues, Markdown files kept in your repo or an external tracker. Each one passes through six gates: a plan with locked files, failing tests first, the build, an independent review, the merge, then cleanup. If you do not use pull requests, the result is a tested branch instead.

![One ticket moving through the six gate columns on the demo board](docs/images/board.gif)

## What It Does

Writing code is not the hard part. Any agent tool does that now. The hard part is running several agents at once, and Swarm Coordinator takes that on, like a small software factory. It keeps agents out of each other's files, stops an agent from grading its own work, caps review loops and merges changes in a safe order. Without it you do all of that by hand, and you become the bottleneck.

The plugin also includes an improvement loop. Swarm Coordinator records where each defect started: the spec, the plan, weak tests, the setup or the code. It also records which bugs a person caught after an agent reviewer approved. It then recommends specific fixes, and it prefers a check a script can run over a written lesson. [Getting Better Over Time](#getting-better-over-time) has the details.

You own the requirements, the architecture, the public contracts and the merge policy. You hand the coding and the reviewing to agents. The Coordinator picks a model for each job by how hard and how risky the job is, and it has a model from another family review the result when you have quota on more than one. When a ticket leaves a real product or design question open, the Coordinator stops that ticket and asks you. The other tickets keep moving.

Each ticket goes through six gates in order:

1. **Scope and plan.** A developer agent reads the ticket from your backlog, for example a GitHub issue. It writes the acceptance criteria as a numbered list and names the files it will change. The plan is approved only when no other ticket in progress touches those files. That is how collisions are kept out.
2. **Tests first.** This is test-driven development (TDD), done red then green. The developer first writes tests that fail (red), with a test for every acceptance criterion. A separate reviewer agent runs them and checks that no criterion was skipped. The code that turns them green comes at the next gate. Changes that touch only docs and similar non-code files skip this gate.
3. **Build.** The developer writes the code that makes the tests pass (green). It works in its own Git worktree, a separate checkout of the same repo, so it cannot disturb other workers, and it runs your project's checks there. When they pass on the committed code, it opens a draft pull request, or commits to a branch if you do not use pull requests.
4. **Independent review.** A reviewer agent checks the change against the ticket. When another model family is available and has quota left, the reviewer comes from that family. When a change is sent back, the reviewer records where the problem started: the spec, the plan, weak tests, the setup or the code. Small polish items are logged for later and do not block the ticket.
5. **Ready and merge.** Once the review is clean and your checks pass, the pull request is marked ready. The pull request manager, one agent that looks after all open pull requests, waits a few minutes for review bots to comment. If you named human reviewers, it asks them and waits for their approval. By default, clean pull requests then wait for you to merge them; set `"auto_merge": true` when you want them merged automatically.
6. **After the merge.** The worktree of the merged ticket is cleaned up and the next tickets start. A worktree with unmerged or uncommitted work is left alone. Lessons from review go into a file that later workers read, and the results feed the Scorecard.

Agents are not left to loop and burn tokens. Review rounds are limited: three rounds on the tests (warning at round 2, with round 3 as one bounded extension when converging), three on the draft (plus one bounded extension pass to round 4 when converging), and two after a pull request is marked ready. When a limit is reached the back-and-forth stops and the Coordinator looks at the dispute itself. It sets small points aside for later, makes the call when two reviewers disagree, or brings a real design question to you.

The [design document](docs/TDD.md) has the commands, settings and file names behind each gate.

### Reading a Ticket on the Board

Every ticket is a card in the column for its gate. The card below is from the demo. It is a ticket in review at Gate 4.

<img src="docs/images/card.png" alt="One ticket card from the demo board, in the Gate 4 column" width="290">

From top to bottom, the card shows:

* **Ticket number.** A link that opens the ticket in your tracker, for example the issue in GitHub.
* **Area label and acceptance criteria.** The part of the code the ticket belongs to, and the range of numbered criteria it has to meet.
* **Stage clock.** How long the ticket has been at this gate.
* **Pull request number.** A link that opens the pull request.
* **Checks.** How many checks on the pull request have passed.
* **Title** of the ticket.
* **Worker, model and steps.** Which agent holds the ticket now, the model it runs on, and how many steps it has taken.
* **Status.** What the ticket is waiting for. Here a fix was pushed and the reviewer has to look again.
* **Idle handoff.** How long the ticket has waited for the next worker to pick it up.
* **Bounce and round counts.** How many times the ticket has been sent back, against the limit, and which review round it is in.
* **Origin.** Where the problem that sent it back started. Here it was weak tests.
* **Human Escape.** This ticket had one: a person asked for changes after the agent reviewer had approved.
* **Activity strip.** One plain line under the title telling you what the card is doing right now and why (`Needs you`, `Active`, `Running checks`, `Queued`, `Blocked`, or `Parked`), paired with the header filter bar (`All`, `Active`, `Waiting`, `Needs You`) so you can focus on tickets that need your input.
* **Buttons.** Send the fix to review again, open the worker's recent activity and controls, jump to the worker's chat, or pause the ticket.

## Getting Better Over Time

A factory that only fixes each defect as it shows up keeps making the same defect. The idea borrowed from lean manufacturing is to find the stage where the defect got in, put a check at that stage, and then measure if the check helped. Swarm Coordinator is built to do this for your project.

It starts with keeping records. As tickets move through the gates, the plugin writes down:

* **Every change that review sent back,** with where the problem started: the spec, the plan, weak tests, the setup or the code.
* **Every failed check on a pull request,** with the kind of failure and how often it has come back.
* **Every human escape.** That is a change the agent reviewer approved and a person then asked to have fixed. These matter most, because they show what the agents miss.
* **Where the working time went** on each ticket: writing code, running local checks, review, and waiting on checks. Time when a session was paused and time spent waiting for a person are counted apart.
* **Which model family wrote the code and which one reviewed it.**

The Scorecard turns those records into numbers you can watch: how many tickets pass review the first time, how often a person finds something the agents missed, and how long the work takes. You can look at all tickets or at the last 20.

![The Scorecard in demo mode, with the Operator Action Brief and the headline numbers](docs/images/scorecard.png)

At the top of the Scorecard is the Operator Action Brief. It lists up to five things to do next, most useful first. Each card says what was seen, what to do about it, what effect to expect, and why the other choice is worse. The cards come in four kinds:

* **Turn a repeated finding into a fast check.** When the same mistake shows up in two or more pull requests and a script can catch it, the advice is to write that script and run it before review.
* **Change a setting.** For example, give one folder a shorter set of checks when the full set is slow and those files do not need it.
* **Keep or add a short written lesson.** Some mistakes cannot be checked by a script. Those go into a lessons file that every worker reads before it starts.
* **Do not act.** The brief also says what to leave alone, such as adding a slow test suite to the checks that run on every commit.

A scripted check is preferred over a written lesson, because a script catches the mistake every time and a lesson only helps if the agent reads and follows it. The lessons file has a size limit for the same reason. When it grows past the limit, the advice is to move what a script can check into scripts and delete what is no longer needed.

The other lists on the Scorecard, for slow stages, failed checks, human escapes and repeated mistakes, give each item its own verdict: do it, look into it first, watch it, or leave it. A button on the item sends the request to the Coordinator, which makes the change and reports back. Once a fix is marked done, the Scorecard keeps the number from that moment and shows if it moved on later pull requests in the same area. That is how you find out if the fix worked.

`coord_cli.py scorecard` prints a summary of the same Scorecard from the command line. Add `--json --full` to get every item.

## Token Usage and Operator Responsibility

Swarm Coordinator uses many more tokens than one chat thread. Each ticket gets its own developer, test reviewer and code reviewer, and some tickets go round more than once. One more agent, the pull request manager, looks after all open pull requests.

That extra spend buys independent review and less work for you, and it can be worth it for a better result. Whether it is worth it on your project depends on your code, your checks and your quota. Only you can judge that.

The plugin tries not to waste tokens:

* Review rounds are limited.
* From the second round on, the reviewer reads only what changed.
* Changes that touch only docs skip the test gate.
* Waiting on GitHub uses no model tokens.

If you install Swarm Coordinator, you are responsible for watching your own token use, quota, spend and the changes made to your repo. Start small. Automatic merging is off by default (`"auto_merge": false`), and you can also set `"dry_run": true` while you run two tickets and see what happens.

## Backlogs, Git, and Known Limits

Swarm Coordinator builds on two things most teams already have: a backlog of tickets and a Git repository. The backlog tells the agents what to build. Git keeps their work apart and lets every change be checked.

### Work Starts From a Backlog

A ticket gives each agent a clear job: what to build and how to tell when it is
done. The Coordinator reads the tickets to see which ones touch the same files.

Set `overlapping_tickets` in `.agents/coordinator/coordinator.json`:

- `"wait"` (default) runs tickets with separate file lists in parallel. It can
  bundle two or three small related tickets into one pull request.
- `"together"` runs ready tickets in the same wave in parallel even when their
  files overlap. Each gets its own developer and branch, within the same lane
  and quota limits. Dependencies, other locks, and merge controls still apply.
  A joint review checks how the tickets work together after they land. It is
  only needed for waves with more than one ticket. In `wave_preview`, the
  review runs on the combined preview tip before the batch PR opens.

`"together"` requires `"auto_merge": true` and `"dry_run": false`. Otherwise
it falls back to `"wait"` and reports a `config_warnings` entry. Required
human approvals still apply.

Use `"together"` to finish sooner when file locks slow a wave. It costs more in
model usage, conflict resolution, and repeat checks.

Swarm Coordinator starts once you have a backlog. It does not write the tickets for you. One way to build a backlog, and not the only one, is [Matt Pocock's agent skills](https://github.com/mattpocock/skills). They question your design, write a spec and split it into GitHub issues that Swarm Coordinator can pick up. Any other way of writing clear tickets works as well.

The backlog does not have to be in GitHub Issues. It can live in one of three places, chosen with the `backlog_source` setting:

| Backlog Adapter | Config | Read / Write Support | Best Fit |
| :--- | :--- | :--- | :--- |
| GitHub Issues | `"backlog_source": "github"` | Reads tickets and writes status back. Updates issue state, syncs optional GitHub project columns and adds small polish notes to a collector issue. | Repos on GitHub.com or GitHub Enterprise Server using Issues (Projects V2 is optional). |
| Local Markdown Specs | `"backlog_source": "local"` | Reads and edits Markdown ticket files in your repo when status changes between open, in progress and done. | Offline or spec-first work, air-gapped repos or teams checking task specs into Git. |
| External Tracker CLI | `"backlog_source": "command"` + `"backlog_command"` | Read-only. Runs your script and reads a JSON list of tickets. | Teams tracking tickets in Jira, Linear, GitLab Issues, Shortcut or a custom script. |

### Built for Git

Swarm Coordinator is made for projects that live in a Git repository. Each developer agent works in its own Git worktree. The checks, the reviews and the cleanup all read Git branches and commits.

GitHub pull requests are optional. The `delivery_mode` setting picks how finished work lands:

| Delivery Mode | What Happens on Disk (Gates 1-4) | How Work Lands (Gates 5-6) |
| :--- | :--- | :--- |
| `"github_pr"` (default) | Separate worktrees, failing tests before the fix, queued local checks, review by another model family when available, and waiting on a local branch when building on an unmerged pull request. | Opens a draft pull request, marks it ready once checks and review threads are clear, records failed checks, waits for review bots and squash-merges verified changes. |
| `"local_branch"` | Separate worktrees, failing tests before the fix, queued local checks and review on a ticket branch. | Makes no GitHub calls. Leaves tested ticket branches ready to inspect by default (`auto_merge: false`) or when `dry_run: true`, and merges them into `base_branch` on disk when `"auto_merge": true`. |
| `"wave_preview"` | The same as `"local_branch"`: tested ticket branches on disk, with no pull request for each ticket. | Merges the wave's tested branches onto `preview/wave-<N>`, runs `verify-wave` (your `wave_gate_command`, such as an end-to-end test or a production build) once on the combined code, then opens one batch pull request that closes every ticket in the wave. |

### Good to Know Before You Start

**Tickets need a number.** Branches and workers are named after the ticket number, so every ticket needs a whole number. A key such as `PROJ-142` becomes ticket 142, and the full key is kept with it. If your tracker has no numbers, or two of your projects use the same numbers, have your tracker command give each ticket its own number.

**External trackers are read-only.** Swarm Coordinator can read tickets from Jira, Linear or another tracker through a command you supply. It does not change them. Closing a ticket after the merge is left to your own tools.

**Linking pull requests to external tickets.** Put the ticket number, written like `#142`, in the branch name or the pull request description. That is how a pull request is matched to its ticket.

**Other Git hosts.** The pull request features use the GitHub command-line tool, so they work with GitHub and GitHub Enterprise. On GitLab, Bitbucket, Gitea or Gerrit, set `"delivery_mode": "local_branch"` (automatic merging is already `false` by default). The agents then build, test and review on your disk, and you push the branch and open the merge request yourself.

**Several projects on one machine.** One board serves every project on the machine. A chat sees the swarm it belongs to, or else only a swarm of its own project. A project with no swarm shows an empty board, and nothing is saved in its folder. You can still pick another project's swarm from the list. It then reads and writes only its own project's files.

**Disk space and dependencies.** Each developer agent gets its own worktree, so a few agents mean a few checkouts on disk. A new worktree does not copy untracked folders such as `node_modules` or `.venv`. Point your check command at an environment that already exists, or have it install what it needs.

## Repository Layout

```
swarm-coordinator/
├── plugin.json                # Antigravity plugin manifest (v0.6.2)
├── CHANGELOG.md               # What changed in each release
├── .github/                   # Issue forms, pull request template and workflows
├── agents/                    # Optional light coordinator agent
├── assets/logo.svg            # Plugin icon
├── docs/PRD.md                # Product Requirements Document
├── docs/TDD.md                # Technical Design Document & schemas
├── docs/code-map.md           # Where each area starts in the CLI and board
├── docs/architecture.html     # Offline interactive 6-Gate pipeline diagram
├── docs/triage.md             # How maintainers label and sort issues
├── docs/wave-review.md        # Workflow profiles and Wave Review guide
├── docs/technical-report/     # Technical report on pipeline behavior and outcomes
├── docs/images/               # Screenshots and demo GIF of the board in demo mode
├── scripts/oss_hygiene.py     # License header and leak verification gate
├── scripts/check.sh           # One-command offline test runner
├── scripts/checkout_guard.py  # Fails the run when a test writes into the checkout
├── scripts/build_tarball.py   # Builds the release tarball and stamps its commit id
├── scripts/pr_issue_check.py  # Fails a pull request that links no ready issue
├── sidecars/board/            # Node.js ESM inlined Kanban + Scorecard + Wave status sidecar
├── sidecars/guided-review/    # Standalone Guided PR Review web app (Hosted OAuth + Local Mode)
├── skills/agent-refactor/     # Skill for scanning repos and planning file breakups
├── skills/coordinator/        # 6-Gate coordinator skill + role briefs + CLI
├── tests/                     # Python + Node.js unit suites
└── tools/agent-refactor/      # Go CLI for scanning repos, planning breakups, and checking line caps
```

Contributors can start with the [code map](docs/code-map.md) to find where each area lives.

## Preparing Existing Repositories With Agent Refactor

Swarm Coordinator works best when each ticket touches a small file that belongs to one area. On an existing repository with large files or shared wiring files, agents running side by side can block each other on the same files. `tools/agent-refactor/` and [skills/agent-refactor/SKILL.md](skills/agent-refactor/SKILL.md) work alongside [skills/coordinator/SKILL.md](skills/coordinator/SKILL.md) to break those files into smaller pieces first.

Run the tool through `tools/agent-refactor/scripts/agent-refactor`. Go is only needed when you use this tool, and the script builds and caches the program automatically on the first run:

* `scan <repo>` measures file sizes, recent commit history, and imports to give the repository an Agent-Readiness Score and list the top files to break up.
* `plan <repo>` groups functions and routes into a four-phase breakup plan: tests that lock current behavior first, shared interfaces and a registry second, parallel split tickets third, and a thin wrapper file last. By default, the number of parallel split tickets scales with each file's size, from three up to twelve. Pass `--max-leaves-per-hotspot` to pick a fixed cap instead.
* `emit <repo> --out .agents/refactor-plan` writes the tickets, a line-count baseline file, starter rules, and an optional code graph (`--formats graph --compact` for one-line-per-node JSON) that `skills/coordinator/` can pick up and run.
* `ratchet-check <repo> --baseline <file>` checks locally and in CI that large existing files do not grow and new production files stay short.

See [tools/agent-refactor/README.md](tools/agent-refactor/README.md) and [skills/agent-refactor/SKILL.md](skills/agent-refactor/SKILL.md) for all options and output files.

## Reviewing Pull Requests With Guided PR Review

`sidecars/guided-review/` is a standalone web app for reviewing both traditional pull requests and combined wave pull requests. It groups changes into a 4-step walkthrough with a one-sentence Executive Brief, side-by-side and unified diff views, a Colorblind mode toggle, inline comments, and an optional grounded **Ask Agent** Q&A drawer (supporting both Vertex AI and Gemini API keys, or turned off completely with `ASK_AGENT_ENABLED=false`).

* **Local Mode:** Run `guided-review serve --repo /path/to/repo` to review local branches and `preview/wave-*` bundles on `localhost` without GitHub credentials.
* **Hosted Mode:** Deploy to Cloud Run with per-user GitHub OAuth (`github.com` or GitHub Enterprise Server), optional user/org/repo allowlists, and per-user rate limits.

See [sidecars/guided-review/README.md](sidecars/guided-review/README.md), [Deploying Guided PR Review on Cloud Run](sidecars/guided-review/docs/deploy-cloud-run.md), and the [GitHub Action Setup Guide](sidecars/guided-review/docs/github-action.md) for setup and all configuration options.

## What You Need

* **Antigravity,** the host this plugin runs in.
* **Git.** Version 2.38 or newer is best. With an older Git, a pull request that took in the base branch after its review needs to be reviewed again.
* **Python 3.10 or newer.**
* **Node.js 20 or newer,** on your path as `node`. The board runs on it, and so does the `scorecard` command.
* **The GitHub command-line tool, `gh`, signed in.** It is needed when your tickets are GitHub issues or your work lands as GitHub pull requests. With local tickets and local branches you can do without it.
* **Linux or macOS.** Windows is not supported, because the command-line tool relies on file locks that Windows does not have.

## Quickstart

### The Easy Way: Let Your Agent Do It

**1. Ask your Antigravity agent to fetch the plugin.**

```
Clone https://github.com/GoogleCloudLabs/swarm-coordinator into ~/.gemini/config/plugins/swarm-coordinator and tell me when it is done.
```

**2. Restart Antigravity and turn the plugin on.** It is under **Skills & Customizations -> Plugins**. This is the one part you do by hand.

**3. Open your project and ask the agent to set it up.**

```
Set up Swarm Coordinator for this repo. Set "dry_run": true in coordinator.local.json for now. Then show me which tickets are ready to start.
```

**4. Start the work when you are ready.**

```
Coordinate the next unblocked wave of issues through the 6-Gate pipeline.
```

With dry run on, nothing is merged and no reviewers are asked. Take it off once you like what you see.

To look around before any of this, open the Swarm Coordinator board and press the Demo Mode button in the toolbar. It shows a sample project.

### By Hand

Clone this repo into the plugins folder, restart Antigravity, and turn on **Swarm Coordinator** under **Skills & Customizations -> Plugins**:

```bash
git clone https://github.com/GoogleCloudLabs/swarm-coordinator ~/.gemini/config/plugins/swarm-coordinator
```

Then set up your project:

```bash
python3 skills/coordinator/scripts/coord_cli.py init --repo /path/to/your/repo
```

Swarm Coordinator supports two repository workflows configured by `workflow_profile`:

* **`traditional` (default):** Fits existing repositories, keeps your current file layout, and lands each ticket as a GitHub pull request (`"delivery_mode": "github_pr"`).
* **`agent_optimized`:** Enforces small, single-purpose source files (`max_unit_lines: 300`, `forbid_barrel_files: true`, `require_agent_unit_headers: true`), a 60-second check budget (`gate_budget_seconds: 60`, `gate_budget_mode: "fail"`), wave preview delivery (`"delivery_mode": "wave_preview"`), review inside the board UI (`"review_surface": "coordinator_ui"`), and a starter `AGENTS.md`:

In both profiles, tests for a change go in a new test file named for that change (edit an existing test file only when the change alters what it checks), helper code lives in one existing helper file or uses distinct names so parallel test files do not collide, a repo's `AGENTS.md` wins if it says otherwise, and reviewers ask for this without blocking merge. Tests also run side by side, so any test that starts a server binds port `0` instead of picking a free port first and each test uses its own temporary folder and data. Developers also follow default reading rules (search before opening, read only the needed part of long files, open one pattern test file, and stop once ready to edit) unless `AGENTS.md` says otherwise.

```bash
python3 skills/coordinator/scripts/coord_cli.py init --profile agent-optimized --repo /path/to/your/repo
```

See [Workflow Profiles and Wave Review](docs/wave-review.md) to compare both presets and configure `protected_wiring_files`.

This adds a folder named `.agents/coordinator/` to your repo. It holds a settings file, `coordinator.json`, and a lessons file, `review-pitfalls.md`. Both are meant to be committed. Settings that belong to one machine go in `coordinator.local.json` in the same folder, which Git ignores.

**Public repositories.** Anyone can file an issue on a public repository, and an open issue can be given to a coding agent. To take only issues that a maintainer has marked, name the label in `coordinator.json`:

```json
"ready_labels": ["ready-for-agent"]
```

An open issue without that label is listed as `not_ready` and is never dispatched. `init` writes this line for a new project, unless the code host says the repository is private. A project that was set up earlier is left as it is. While its setting is empty and the repository is public, `init` and `backlog` print a warning.

The footer of the board shows which version is running, for example `Swarm Coordinator 0.6.2 (abc1234)`. `python3 skills/coordinator/scripts/coord_cli.py --version` prints the same line.

With the default settings, `"auto_merge"` is `false`, so a clean pull request waits for you to merge it even on a repo that requires no reviews. Set `"dry_run": true` in `coordinator.local.json` to also hold reviewer requests while you try things out. Once you trust your checks, set `"auto_merge": true` in `coordinator.json` (for the project) or `coordinator.local.json` (for your machine) to let clean pull requests merge on their own.

### Using It

You run Swarm Coordinator by talking to your Antigravity agent. Open a chat in your project and say what you want in your own words. The agent reads the skill and acts as the Coordinator. The prompts below are examples, not fixed commands.

**Optional: start with Swarm Coordinator Light.** In a new chat, pick **Swarm Coordinator Light** (`swarm-coordinator-light`) from the agent menu before asking for a wave. The conversation and its workers do not load personal rules, saved notes, other skills or plugins, or connected tools. Repository skills and rule files are left out too. The agent reads the root `AGENTS.md` directly, so put rules the team must follow there. The light chat stays open between waves. With `fresh_coordinator_per_wave` on, a new worker leads each later wave. Leave the usual agent selected to keep the normal workflow.

**See what could be worked on.**

```
Review the backlog and suggest a set of tickets to work on. Do not start anything yet.
```

The Coordinator reads the open tickets and comes back with a short list. It says which tickets are ready, which small ones could share one worker, and which have to wait and why.

**Show the board.** The board does not open on its own. Open the side panel, choose **Plugins**, then choose **Swarm Coordinator**. The board shows each ticket, the gate it is in and how long it has been there. Keep it open while the work runs.

**Start a wave.**

```
Start those tickets.
```

You can also name them: "Take issues 12, 15 and 18 through the gates." Each ticket gets its own developer and reviewers and moves through the six gates. Two tickets make a good first wave.

**Answer when you are asked.** The Coordinator pauses a ticket and asks you in the chat when a spec is unclear, when the work would touch production, or when a review does not settle. A panel on the board shows the full context, option trade-offs, and recommendation, with one-click option buttons and an in-panel follow-up box.

**Steer the work.** Say what you want changed. Some examples:

* "Where does each ticket stand?"
* "Pause ticket 15."
* "Hold the next wave until pull request 57 is merged."
* "Ask for a new review of pull request 57."

The board has buttons for the common ones.

**Review what comes out.** Finished work arrives as pull requests marked ready. They are listed in the human review queue on the board. Review them on GitHub or open them in the standalone **Guided PR Review** web app (`sidecars/guided-review/`). When `"guided_review_url"` is set in `.agents/coordinator/coordinator.json` (or `.agents/coordinator/coordinator.local.json`), `coord_cli.py reading-guide --post` and `promote-ready` emit a scrubbed portable `review-bundle.json` and post an idempotent **Open Guided Review** link on both Wave PRs and traditional PRs. By default (`"auto_merge": false`), a clean pull request waits for you to merge it. In the board's **Wave Review** tab, a slim status summary card shows Wave status, `verify-wave` receipts, Focus Code file counts, and an **Open Guided Review** button linking to `guided_review_url` or local `guided-review serve --repo .`, alongside wave-level approve/fix actions for `preview/wave-*` branches; see [Workflow Profiles and Wave Review](docs/wave-review.md).

**Keep going.** A merge can free tickets that were waiting on it. Ask again:

```
What is ready next?
```

**Learn from it.** After a few tickets, ask:

```
Show me the Scorecard and tell me what to fix first.
```

### Updating

If you installed by cloning, pull the new version into the plugin folder:

```bash
git -C ~/.gemini/config/plugins/swarm-coordinator pull
```

What happens next depends on what changed. When the plugin's manifest files changed, the board restarts on its own. Otherwise the board shows a notice at the top of the page within about a minute: "The plugin was updated on disk. Restart the board." Restart it then.

If you replace the folder by hand instead, use the full release folder, including `agents/`, and fully restart Antigravity afterwards. Keep any backup of the old folder outside the plugins directory. A renamed copy left inside the plugins directory was loaded in place of the new one.

The [changelog](CHANGELOG.md) has the upgrade notes for each release.

### Settings You Are Most Likely to Change

You can view and edit these settings in the board's **Settings** tab (saving to `coordinator.json` for the project or `coordinator.local.json` for one machine only), or edit the JSON files directly.

| Setting | What it does |
| :--- | :--- |
| `"backlog_source"` | Where tickets come from. Run `init` with `--local-tickets` to keep them as Markdown files in your repo. Set it to `"command"` and fill in `"backlog_command"` to read from Jira, Linear or another tracker. |
| `"ready_labels"` | The labels that make a GitHub issue ready to be dispatched, for example `["ready-for-agent"]`. Empty means every open issue may be dispatched. Set it on a public repository. |
| `"human_review_labels"` | Labels (default `["needs-human-review"]`, matched ignoring case) that hold a pull request or wave batch PR for human review even when `"auto_merge": true`. Add on the ticket or PR anytime prior to merge; clears when removed or approved at the head commit. |
| `"delivery_mode"` | Set to `"local_branch"` to land work as tested branches on disk, with no GitHub pull requests, or `"wave_preview"` to merge each wave onto one preview branch and land it as a single batch pull request. |
| `"workflow_profile"` | `"traditional"` (default) or `"agent_optimized"`. Picks the Wave Review projection (`Risk Hunks` vs `Virtual File`). `coord_cli.py init --profile agent-optimized` sets `"agent_optimized"` alongside `max_unit_lines`, `forbid_barrel_files`, `require_agent_unit_headers`, and an empty `protected_wiring_files` list to populate. |
| `"review_surface"` | `"github"` (default) for GitHub pull request reviews, or `"coordinator_ui"` to review combined waves in the board's **Wave Review** tab. |
| `"gate_budget_seconds"` | A time budget in seconds for one local check run. Empty (`null`) by default. A slower run is flagged as `budget_exceeded`, and with `"gate_budget_mode": "fail"` it fails the check. The Scorecard shows how long check runs take, ticket by ticket. |
| `"wave_gate_command"` | A command `verify-wave` runs once on the combined wave branch, such as an end-to-end smoke test. Empty (`null`) by default, which skips it. |
| `"wave_preview_url"` | Optional `http://` or `https://` URL template (using `{wave}`) shown as a Live preview link in the board's **Wave Review** tab. |
| `"guided_review_url"` | Optional `http://` or `https://` base URL of the standalone Guided PR Review web app (e.g. `https://review.example.com` or `http://localhost:8080`). Emits portable `review-bundle.json` with an **Open Guided Review** PR comment and links the sidecar's **Wave Review** tab (falls back locally to `guided-review serve`). |
| `"guided_review_enabled"` | `true` by default. Set to `false` to stop publishing the **Open Guided Review** PR comment and `review-bundle.json` without removing `guided_review_url`. Nothing is published when `guided_review_url` is unset either. |
| `"ci"` | Set to `"none"` if your repo has no CI. The local check result then stands in for it. |
| `"default_reviewers"` | People to ask for review before a merge, for example `["teammate"]`. Empty by default. |
| `"auto_merge"` | `false` by default, so clean pull requests wait for you to merge them. Set to `true` to merge clean, settled pull requests automatically. |
| `"dry_run"` | Set to `true` to hold reviewer requests and merges while you try things out. |
| `"settle_seconds"` | How long to wait for review bots after checks finish. The default is 300. Set it to `0` if you have no review bots. |
| `"scoped_gates"` | A shorter set of checks, used in place of the full set when a change touches only the folders you name. |
| `"path_gates"` | Extra checks that run only when a change touches the files you name. |
| `"max_parallel_gates"` | How many local check runs may go at once. By default it is sized to your machine. |
| `"cross_family_review"` | Review by a different model family. On by default. The Cross-Model button in the board toolbar switches it too. |
| `"model_tiers"` | Optional 3-tier role and risk routing map (`"mechanical"`, `"standard"`, and `"frontier"` model lists) queried by `coord_cli.py models --role <role> --risk <low\|standard\|high>`. Omitted keys preserve default routing. |
| `"quota_fallback_models"` | Optional priority list of fallback model IDs, labels, quota pools, or vendor families used with `"quota_threshold_pct"` in `coordinator.local.json` when a primary quota bucket runs low. |
| `"semantic_graph_path"` | Optional path to a Turn-1 code graph file (defaults to `.agent/graph.json`, or `.agent/graph.index.json` when sharded), paired with optional `"semantic_graph_check_cmd"` for freshness checks in `verify-wave`. A committed generated graph file conflicts across parallel branches; generate it on demand or regenerate it at merge. |
| `"capsule_test_cmd"` | Optional fast per-capsule test command used during red-green iterations before running the full `verify-gate` check. |
| `"code_graph_backend"` | Optional code graph backend (`"auto"`, `"static"`, or `"spannercg"`), paired with optional `"spannercg_repo_id"` and `"spannercg_affected_tests"` when using SpannerCG. |
| `"merged_retention_hours"` | How long a merged ticket stays on the board. The default is 24. |

With the default settings (`"auto_merge": false`), clean pull requests wait for you to merge them, even on a repo that requires no reviews. Set `"auto_merge": true` in `coordinator.json` or `coordinator.local.json` when you want clean, settled pull requests to merge automatically (and name `"default_reviewers"` if you want a person to approve them first, or apply a `"human_review_labels"` label such as `needs-human-review` on any ticket or pull request to hold it for human review).

The [workflow profiles and Wave Review guide](docs/wave-review.md) covers `protected_wiring_files`, `max_unit_lines`, `forbid_barrel_files`, `require_agent_unit_headers`, and the board review flow. The [design document](docs/TDD.md) lists every setting and file.

## Local Development

The plugin uses no packages beyond Python and Node.js themselves, so there is nothing more to install before you run the checks. [What You Need](#what-you-need) lists the versions.

Turn on the Git hooks:

```bash
git config core.hooksPath .githooks
```

The pre-commit hook runs the hygiene check before each commit. The pre-push hook runs it again before each push and refuses the push when it fails. [CONTRIBUTING.md](CONTRIBUTING.md) describes how a change gets from a branch to `main`.

Run every check with one command. It runs the hygiene check, the linter if `ruff` is installed, the Python tests, and the Node tests in each of three time zones. Everything runs offline. At the end it confirms that no test wrote into the checkout.

```bash
./scripts/check.sh
```

Build a release tarball of the current commit:

```bash
python3 scripts/build_tarball.py
```

It writes `dist/swarm-coordinator-v<version>-<commit>.tar.gz`. The tarball includes `agents/`. A copy unpacked from the tarball shows the same version line as the checkout it was built from.

## License and Disclaimers

Licensed under the [Apache 2.0 License](LICENSE).

Swarm Coordinator is experimental software. This is not an officially supported Google product. This project is not eligible for the Google Open Source Software Vulnerability Rewards Program.
