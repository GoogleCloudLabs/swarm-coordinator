# Changelog

Newest release first.

For anything older than 0.4.0, look at the git history.

## 0.5.5

Two changes. A project can take only the issues a maintainer has marked ready. The notices on the board are lighter. You can close them now.

### Added

- `ready_labels` is a new setting in `coordinator.json`. It names the labels that make a GitHub issue ready to be dispatched, for example `["ready-for-agent"]`. An open issue with none of them goes to a new group, `not_ready`. It is not dispatched. It is not bundled. It is not listed as blocked either. The label test comes after the epic, human-only, teammate and open pull request groups. Letter case does not matter in a label name. Local ticket files ignore the setting. The command source ignores it too.
- `backlog` lists `not_ready` issues in a group of their own. With it come the count plus one line that says which label makes an issue ready. The board shows that line in the Gate 0 strip (one place, no card for any of these issues). The skill tells the lead agent to skip them, to say how many there are, to never add the label itself.
- A warning for public repositories. Anyone can file an issue there. With `ready_labels` empty, any open issue can be given to an agent. `backlog` asks the code host, one time per run, if the repository is public. If it is, `backlog` prints a one-line warning. No answer in 10 seconds counts as public.
- A close control on each board notice. A closed notice stays closed until the board restarts. Nothing is written to disk for it.

### Changed

- `init` writes `"ready_labels": ["ready-for-agent"]` for a new project. There is one exception. If the code host says the repository is private, the setting stays empty. A project that has its config file is never changed (`--force` rewrites the rest of the file but leaves this setting). Is its setting empty on a public repository? `init` prints the warning, with the line to add.
- With `ready_labels` empty, `backlog` sorts issues as 0.5.4 did. Its output is the same too, apart from the warning.
- A notice is one short line in a neutral box. Counts are behind a toggle you open. File paths are there too. Notices do not go away after ten minutes any more. Data problems are as they were: red, with no close control, dropped after ten minutes if they are not raised again.
- The plain-text Scorecard on the command line prints a notice with its details on the next line.
- The one-time notice about dismissed banners and Scorecard marks left out of older saved state is shown in two cases only. A banner was carried over to the project. Or the project had swarm records from before the old file was last written. A brand-new project does not get it. Paused tickets that were left out are still reported, with their numbers.

### Upgrade notes

- Is your repository public? Add `"ready_labels": ["ready-for-agent"]` to `coordinator.json`. Then put the label on the issues you want worked on. An issue shows as `not_ready` until it has the label.
- While `ready_labels` is empty, each `backlog` run makes one more call to the code host.

### Tests

- Python suite: 636 tests. Node suite: 390 tests in each of three time zones.

## 0.5.4

This release changes a test only. No product code changed: the board, the command-line tool and the skill are the same as in 0.5.3.

### Changed

- The board build time test failed on its first run on a hosted CI machine. It judged growth from timings at 300 to 2,400 messages, where the fixed cost of a build hides the growth. The figure it used is the slope of a straight line through the timings on log scales: 1 when time grows in step with the messages, 2 for a loop inside a loop. Across the machines measured, a healthy build gave a slope of up to 1.08 and a build with a loop inside a loop put in gave as little as 1.05. No limit can tell those apart.
- The main check now counts work and does not time it. Every read of a message field and every pattern run during one build is counted at 300 and at 2,400 messages. The count for each message at the larger size may be at most 1.25 times the count at the smaller one. A healthy build gives 0.99 times; a loop inside a loop over the messages gives 7.86 times. The counts are the same on every machine.
- Timing is kept as a second line, for a loop over data the board has already copied out of the messages, which counting cannot see. It now uses 1,200 to 9,600 messages. There a healthy build gave slopes of 0.66 to 1.09 and the two injected faults 1.47 to 1.88, measured on three machines. The limit is 1.3.
- The timed checks are measured up to three times and fail only when every try is over the limit. Both injected faults failed on every try in every run.
- The build may take at most 1.5 times a fixed scan of the same messages. The limit was 1. This figure differs by machine more than expected: a healthy build gave 0.32 to 0.73.
- The fixed 150 ms limit is still checked on a developer's machine only.

### Tests

- Python suite: 579 tests. Node suite: 376 tests in each of three time zones.

## 0.5.3

The board no longer mixes projects on a machine that has more than one, and its build time test no longer fails by chance on a shared CI machine.

### Fixed

- One board process serves every project on a machine. With no swarm in the open project, the board used to show a live swarm of any other project and save that swarm's tickets into the open project's history. Now a conversation that is the coordinator or a member of a live swarm gets that swarm, also when its own folder is another project or a separate clone. Any other conversation gets only a swarm of its own project. A project with no swarm gets an empty board, and nothing is saved in its folder.
- The board asks the host which project a conversation belongs to: `agentapi get-conversation-metadata <id>`. It reads four fields: the conversation it was started from, the git folder, the workspace folder and the project name. The answer is kept for 60 seconds, and an empty or failed answer for 30. The call has a 2 second limit and never holds up a refresh: at most 2 calls run at a time, and until an answer is in the project counts as unknown. A conversation whose folders are in different projects is unknown as well, whether the page or the host reports them; the first one is not taken. The page now sends every folder it has. A worker with its own clone belongs to its swarm's project when the host's project name matches; when the names differ the project is unknown, and when the host has no name the match with the swarm is enough. Only the small result is kept. The host's answer is never logged or saved.
- The plugin's own folder and the folder the board runs in are never used in place of a project. When the board cannot tell the project it shows an empty state that says so, and reads and writes no project's files. A chat outside any project, and the dashboard opened from the sidebar, show the one live swarm on the machine when there is exactly one, and the list of swarms to pick from otherwise.
- Membership of an ended swarm does not outrank the folder: a conversation that is now in another project gets nothing of the old one. A conversation on the list of an ended swarm and of a live one gets the live one.
- A swarm picked by hand from another project is shown, and reads and writes only its own project. When it ends it stays on the page as an archived swarm. When it is gone the page drops the choice and shows the open project's own board.
- Only a full path in a board message or a transcript names a folder. Text such as `--repo owner/name` or `--repo-dir .` was read against the folder the board runs in, and the board then took that folder for the swarm's project and saved the swarm's history there. The plugin's own folder is never taken as a project because a message or a transcript names it.
- Operator state from before 0.5.0 is no longer copied whole into every project. That old file was one file for every project on the machine, and since 0.5.0 each set-up project with no state file of its own received all of it except the paused tickets: every other project's dismissed banners and Scorecard marks. Now a dismissed banner is carried over only when its key names a swarm of this project or the project's own local board. Scorecard marks are not carried over, because their keys name no project and would mark the same item as done in every project with that area. This happens once for each project and is recorded in `operator_state_carried_over.json` beside the old file, so deleting a project's state file later does not bring old data back. A plain read no longer creates a state file: the file is written when the project has something of its own to save. The board says once, as an info note, how much it left out. While a live swarm named in the old file has no known project yet, the carry-over waits, so a banner of that swarm is not lost. The command-line Scorecard does not do the carry-over; the board does, where a person sees the note. Projects that already received the full copy are not changed by this release: a project that has a state file is recorded as done and its file is left as it is.
- The history store refuses rows of another project, and saved operator state read for one project cannot be saved into another. Both report a data warning. The history store and the runtime folder take a full path only.
- An operator action for a snapshot with no known project is refused, and the page shows the reason. Before, it ran against the plugin's own folder.
- The board no longer creates `.agents/coordinator/` in a project that has not been set up, and a project that is only looked at, with no swarm of its own selected, gets nothing saved in its folder. This holds for the command-line tool the board runs to refresh as well: the board sets `COORD_VIEW_ONLY=1` for such a refresh, and `coord_cli.py` then writes no cache file, makes no runtime folder, records no CI failure, fetches nothing, and installs no push guard in the project's worktrees. A refresh the operator asks for with the Refresh button saves as before in a project that is set up.
- Switching Cross-Model Review is refused in a project that is not set up, and no longer writes a board file into a project that has no swarm. That file made a local board appear there.
- The swarm dropdown no longer picks another project's swarm when the open project has none. Its first entry then reads "No active swarm for this project", and the Revive button is off.
- A test wrote two action records into the main checkout when the suite ran from a linked git worktree. Tests that run an action now name a temporary project.

### Changed

- `scripts/checkout_guard.py` also watches `.agents/coordinator/` of the main checkout when the check runs from a linked git worktree, and each Node test file fails when that folder changed while it ran. Two Node test files did not load the isolation module and read the real home folder; they load it now, and a test checks that every file does.
- The pattern that tests whether a signal word opens a board message is built once for each signal word, not on every call. A 60-ticket, 1,200-message board build takes about a third less time. The board's output is the same, byte for byte.
- The board build time test no longer uses a fixed limit on CI. It repeats the build until the time stops improving, then checks that time grows no faster than the number of messages over four sizes, with a fresh message list for every timed build so that indexing is timed too, and that a build takes no longer than a fixed piece of plain work timed in the same run. The fixed 150 ms limit is checked by `./scripts/check.sh` on a developer's machine only, and the test prints one line when it is not checked.
- The README is rewritten in plainer words and has three screenshots of the board in demo mode. To allow them, `scripts/oss_hygiene.py` accepts PNG files placed directly inside `docs/images/`, each no larger than 1,000,000 bytes and holding picture data only. A PNG with text, camera data, a chunk of an unknown kind or anything after the end of the image is refused. Every other binary file is refused as before.

### Tests

- Python suite: 579 tests. Node suite: 375 tests in each of three time zones.

## 0.5.2

A patch for what a strict plugin validator reported on a second host.

### Fixed

- The Coordinator skill file was too long for hosts that load only the first 24,000 bytes of a skill's body. Its body was 43,778 bytes, and the cut fell inside Gate 4: the rest of Gate 4, Gates 5 and 6, the bot pull request section and the review loop limits were not loaded on such a host. The body is now under 19,000 bytes. It keeps setup, the escalation contract, a short form of triage and model routing, all six gates with their entry and exit conditions, and the loop limits.
- The long detail moved, word for word, into eight files under `skills/coordinator/references/`, one per topic. Each is linked from the place in the skill file where it is needed, with a line that says when to read it. No instruction was removed.
- Gate 5 steps are numbered 1 to 7. Two steps had the number 4 and two the number 5.
- The budget rule for the lessons file now stands next to the instruction to add a lesson, in Gate 5 step 1. It was under Gate 6.

### Changed

- `plugin.json` no longer has `schemaVersion` and `title`. No host and nothing in this repository reads them, and a strict validator warns about unknown fields. `displayName` holds the name shown to people.
- `scripts/oss_hygiene.py`, and so `scripts/check.sh` and CI, fail when the body of a skill file or of one of its reference files is over 24,000 bytes.

### Tests

- Python suite: 557 tests. Node suite: 328 tests in each of three time zones.

## 0.5.1

A patch for faults found by testing 0.5.0 on a second machine and on a single-owner project.

### Upgrade note

Run `coord_cli.py escapes --reclassify --all-merged` once after upgrading a project that has merged pull requests from before 0.5.0. Add `--dry-run` first to see what it would add. Until the sweep has finished once, the Scorecard shows a dash where the escape rate would be. A project that 0.5.0 already swept and that got at least one record from that sweep keeps its rate. A new project needs no sweep: `coord_cli.py init` notes one for a project with no merged pull requests on record.

### Fixed

- The escape rate is no longer shown as 0% on a project that was never swept. A project with merged pull requests and no escape records has no records because nobody looked. The Scorecard, the board and `coord_cli.py scorecard` now show no rate and name the sweep command. A finished sweep writes `escape_sweep.json` in the runtime folder, also when it finds nothing; a dry run, a run without `--all-merged` and a run that could not read every pull request do not. While the rate is not known, the effect check of a fix shows no escape rate for an area either. A project with no merged pull requests is as before, and `init` writes `escape_sweep.json` for it, so a project the tool watched from its first merge never shows the dash. `init` writes no such file for a project that already has merged pull requests in its transition records or board history, or whose records cannot be read, and never replaces one that is there. The file `init` writes stands only for merges that come after it: if a merge on record is older than the file, as with history from before 0.5.0 that the board carries over later, the Scorecard still asks for the sweep.
- A history row that only a worker's copy number made is now dropped when old history is carried over, on every save of the history file, and when the board shows an archived swarm. Before, it was dropped only while a swarm was live. A row is kept when its ticket has a transition record, a pull request, a merge or a card on the board. Every row the board saves for a ticket it shows now carries a mark, `seenOnBoard`, and a marked row is never dropped, so the second ticket of a bundle is safe across restarts. On a save, nothing is dropped when the project has no transition record at all or when a transition file is there but could not be read.
- A dry-run sweep says what would be added and how many stored records would change. Before, it said records were added and then that nothing was saved.
- A review by the pull request's own author, when that author is the project owner, whose first line says "ready to merge" and that asks for nothing, is an approval. On a single-owner project the code host stores every review by the pull request's author as a plain comment review, so such a review followed by any commit was counted as an escape. A commit after it is now a follow-up. "Ready to merge, one small correction" followed by a fix is still an escape, and so is a clean title over text that asks for work, such as "Please add a test" or "Fix the typo first". A question or a complaint in the title, such as "Ready to merge?", is not an approval. Nor is a review with a question in its text. A question mark inside inline code, inside a web address or at the start of a bare query string such as `?source=` is not a question. Words in the title count wherever they stand, also inside inline code. A defect stated under a clean title with no word that asks for work is read as part of the approval; `approval_basis` on the record shows which approvals were read from a title.
- A commit that came in by a merge is not a following commit. Merges of the base branch were already left out; now the commits that reached the pull request by merging the branch it was stacked on are left out too. The pull request's own line is its head commit and the chain of first parents behind it. When the code host's answer has no parent ids, the head commit is not in the list, or the head does not lead back to a commit through the commits listed, the origin of a commit cannot be told: the commit then counts, as it did in 0.5.0, and the record says it was not checked. A branch that was rebased onto another, or fast-forwarded to it, has no merge commit, so its commits read as its own.

### Changed

- A record keeps the id and time of the commit that made it an escape or a follow-up (`fix_commit`, `fix_commit_at`) and whether that commit was checked to be on the pull request's own line (`fix_commit_checked`). Any record with a human review keeps the adversarial approval on record before that review (`agent_approval`: the last `ADV_REVIEW_CLEAN` transition for the pull request at or before the review, with its time, commit and agent). A record the sweep adds says which classifier version swept it (`sweep_classifier`). Each evidence entry says how an approval was recognised (`approval_basis`). Stored records gain these when `escapes --reclassify` reads their pull requests again.
- The classifier version on a record is now 3.

### Tests

- Python suite: 545 tests. Node suite: 328 tests in each of three time zones.

## 0.5.0

This release makes the Scorecard numbers true. It ships in four parts. The first part is the data the board and the CLI read. The second is human escapes and time figures. The third is why work was sent back, and the patterns and rates built from that. The fourth is Scorecard actions, the lessons file and the board fixes.

### What you may notice

- The board history has a new home and a new shape. It is now `.agents/coordinator/runtime/board_ledger.jsonl` inside each project, with one row per ticket. The old file sat in the host data folder, held every project together and grew by a line for every small change.
- Nothing is lost on upgrade. The first time 0.5.0 opens a project, it reads that project's rows from the places older versions used, keeps the newest row for each ticket and saves them in the project. The old files are left as they are and are not read again. With a very large old file this first read takes a few seconds.
- Operator state (paused tickets, dismissed banners, Scorecard items already acted on) moved the same way, to `operator_state.json` in the project's runtime folder. The old state was one file for all projects. Dismissed banners and Scorecard items are carried over. Paused tickets are not: the old file names them by number alone, and a pause copied into the wrong project would hold its work. The board lists the numbers it left behind so you can pause them again.
- A project is a folder that `coord_cli.py init` has set up, with a `.agents/coordinator` folder. In any other folder the board and the CLI write nothing, keep history and operator state in memory only, and say so in a warning. What is held in memory is saved as soon as the project is set up.
- `coord_cli.py scorecard --json` gives a shorter answer by default. Every number, every table and the action brief are whole, and so is every item whose verdict asks for action. The rest of the long lists is cut down and `omitted` says by how much. Pass `--full` for every item.
- The board shows a banner when a runtime file cannot be read, is over its read limit or cannot be saved. `coord_cli.py scorecard` prints the same as `Warning:` lines, and lists them under `dataWarnings` with `--json`.
- `coord_cli.py transition` is stricter. An event that sends work back (`TESTS_CHANGES_NEEDED`, `ADV_CHANGES_NEEDED`, `BOUNCE`) is refused, and nothing is recorded, unless it gives a cause with `--origin` and names the finding in a sentence with `--reason`. The two review events also need `--round`. A worker briefed from an older role file will see the refusal until it reads the role file again, so tell the workers of a wave that is under way.
- `escapes --reclassify` exits with code 3 when a real run could not read every pull request. What it could classify is saved. Run it again to finish.

### Human escapes

- An escape is human review feedback, left after the pull request was marked ready, that led to more work. Two things make one: a review that asks for changes, or a comment or review that is not an approval and is followed by a new commit before the merge. A merge of the base branch is not such a commit.
- An approval is not an escape. A commit after an approval is a follow-up. Follow-ups are recorded and shown, and kept out of the escape rate.
- Wording alone no longer makes an escape. The old phrase match read `blocking` inside `non-blocking` and took approvals for requests. On one project 33 of 45 records were plain approvals. A request with no commit after it now shows as a pending request on the open pull request and becomes an escape when the fix lands. Negated phrases such as `non-blocking`, `not blocking`, `no changes needed` and `Blocking: none` are not even a pending request.
- An approval written as a comment counts as an approval, which a single-owner project needs because the owner cannot approve their own pull request. It must open with an approval word and ask for nothing: `LGTM once the check is added` and `Looks good, just fix the null check` are feedback.
- Workers and the owner often share one login. When a pull request was opened under the owner's login, a plain comment from that login is never read as human feedback, because it may be a worker's. The owner's feedback then counts only as a review with text or as the comment that opens an inline thread. On a single-owner project, use "Review changes" or an inline comment for feedback to count; `record-escape` is the manual way to add one. `workers_post_as_owner` in `coordinator.json` overrides the automatic rule: `true` applies it to every pull request, `false` never.
- Ready means the pipeline's first hand-over (the first `TAKEOVER` on record) when there is one, else the code host's own Ready time. Feedback before the first hand-over is not an escape.
- Comments written by workers are skipped: review verdicts, read with the review verdict parser, fix-round and test-review notes under any heading level, and status notes that open with one of the plugin's event words. In an inline thread only the opening comment counts, so a reply under the owner's login to a review bot's finding is not human feedback.
- `coord_cli.py escapes --reclassify` re-checks every stored record against these rules and prints what changed. It reads each pull request again from the code host, and falls back to the stored record with `--offline` or when the pull request cannot be read. `--dry-run` saves nothing. No line of the file is ever removed: a record that is not an escape stays, classified as such. Before a save the file is copied to `human_escapes.jsonl.before-reclassify.bak`.
- `escapes --reclassify --all-merged` also reads every merged pull request on record and adds a record for each escape or follow-up that has none. Added records are marked `found_by: sweep` and as already handled, so old pull requests are not handed out for distilling; `--leave-unhandled` does the opposite. `--dry-run` works here too.
- While any record is unclassified there is no rate: the board shows a dash with the reason and the count, and the CLI prints `no rate yet`.
- The rate is shown with its sample, for example `Human escapes: 21 of 139 merged PRs (15%)`. Only escapes on merged pull requests count; the rest are listed apart. The board and the CLI count merged pull requests the same way, from the merge events in the transition records. Merged tickets with no merge event on record are left out of the rate, and the board says how many there are. Records from an older version are left out of the rate until they are re-checked, and the Scorecard says how many there are.
- `record-escape` no longer makes a record from an inline note that came with an approval, or when no commit followed the adversarial approval.
- A record's classification only rises. A pull request recorded as an escape stays one when a later look, after the approval, would call the newest commit a follow-up.
- An escape record can carry a cause: `code`, or `process` for a wrong base branch, a stacked pull request or a merge conflict. The coordinator sets it when it handles the record, with `escapes --mark-distilled <PR> --cause code|process`, and `escapes --set-cause <PR> --cause ...` sets or changes it later. The cause is optional. A formal change request after Ready is an escape whatever its cause.
- The sweep tries a failed read three times. On the real project one to three of about 185 reads failed in two runs out of three, and the same pull requests read fine a minute later.
- A pull request that no longer exists on the code host is an answer, not a failed read. It is listed under `missing_prs` and does not fail the run.
- When three pull requests in a row cannot be read, the code host is taken to be down. Reading stops there and the report says so. Before, a run against a code host that was down asked for every pull request three times.
- Setting a cause, marking a record as handled and recording an escape again rewrite only the record they change. Every other line is written back as it was, and a line that cannot be read is kept. Before, those commands dropped such a line. `record-escape` keeps the cause when it records the same pull request again.

### Why work was sent back

- A change request is only useful later when it says why. `transition` and `board --event` now refuse `TESTS_CHANGES_NEEDED`, `ADV_CHANGES_NEEDED` and `BOUNCE` without a cause and the finding in a sentence. On one project 191 of 318 such records had no finding: the reason was `Round 1`, `Round 1/2` or `BOT_BLOCKER`.
- The round number has its own field, `round`, set with `--round`. It is accepted on the four review events only and must be between 1 and 99.
- The causes have an order of preference: `SPEC`, `PLAN`, `WEAK_TESTS`, `INFRA`, `CODE_BUG`. Take the first one that explains the finding. `CODE_BUG` is last, for when no earlier cause explains it. Every role file gives the order with examples.
- A test review can say the kind of test gap with `--test-category`: `MOCK_DRIFT`, `MISSING_AC`, `WEAK_ASSERTION`, `ASYMMETRY` or `RACE_CLOCK`. A kind given the old way, as `--origin`, is stored as the category with the cause `WEAK_TESTS`. Two different kinds on one command are refused.
- A bounce can say what set it off with `--trigger`, for example `FAILING_CI` or `BOT_BLOCKER`. That used to be written as the reason.
- The check on the reason looks at the shape of the text, not at its wording. A finding has at least four different words, or three when one of them names a file, a number or an identifier. The tool's own labels and a leading round label do not count as words. Text in any script and any case counts. The check cannot tell a vague sentence from a concrete one: `The tests need changes.` passes.
- Records written before this release load and count as they are.

### Patterns, clean rates and model families

- Repeat-pattern cards now group pull requests only when they share changed files or share distinctive words in what was found, never by area and cause alone. Each card lists every pull request's own finding, and its count is the number of distinct pull requests it lists. When the findings differ across those pull requests, the card says "Needs analysis" and offers no rule. A rule is offered only when every pull request on the card has a finding and the findings agree; a label such as `Round 1` or `BOT_BLOCKER` is never offered as a rule. On a long-lived tracker issue that spans several pull requests, each finding stays with the pull request that recorded it rather than moving to whichever pull request merged last.
- The check for whether a script can catch a finding now matches named kinds of finding rather than everyday words such as `config`, `format` or `import`.
- Epic labels and numbers are kept apart from area labels and are never stored as the area. When a ticket carries no `area:*` label, the card infers an area from its changed paths and marks it as inferred.
- Gate clean rates count only tickets that reached and left the gate, and leave out fast-tracked tickets. When the Gate 2 test-review clean rate is under 60 percent across four or more tickets, the action brief adds a Gate 2 pattern card built from the recorded findings and test-gap categories (`test_category`, falling back to `origin` on older rows).
- Review-round figures (`testRounds`, `advRounds`) are now computed from the transition records and shown as median, 90th percentile and sample size (`n`), replacing the old averages. The old board counted status posts and comment echoes on the message board and kept the highest count ever seen on each row, which pushed the displayed averages to 4.1 and 5.8 on a project whose transition records have a median of 2 rounds.
- Model names are placed in a family by vendor word before any tier word, so a name that holds both a vendor and `pro` or `flash` stays with its vendor. The family is stored on the history row when first known, and inherited or automatic settings (`inherit`, `auto`, `default`) are shown as `Unknown`.
- The Scorecard splits human escapes by cause (`code`, `process`, `unset`) next to the escape rate, and computes the per-family and per-pairing escape counts and rates from the classified escape records rather than from the old boolean flag on history rows.

### Time figures

- Time figures are now built from the timestamps in the transition records and gate receipts, not from the time the board happened to be polling. Each stretch between two events of a ticket is one step, named by the event it starts from: writing tests, test verdict, test fix, build, first adversarial verdict, review fix, re-review, clean to Ready, bounce fix, human review.
- Working time counts only while there are signs of activity. Inside a step, the signs are its two ends, each gate run of the ticket and each board message about it. A gap between two signs up to the activity window is working time. A longer gap is counted whole as paused or offline, a separate figure. No minute is counted twice. Set the window with `activity_window_minutes` in `coordinator.json`; the default is 60.
- Every time figure is a median with its 90th percentile and sample size. Bare averages are gone from the board, the state answer, operator messages and the CLI. `kpis.avgCycleMinutes`, `kpis.avgHumanWaitMinutes` and `kpis.avgWorkerSteps` are replaced by `workingMinutes`, `pausedOrOfflineMinutes`, `humanWaitMinutes` and `workerSteps`, each with `median`, `p90` and `n`. `stepTimes` lists every step.
- Waiting for a person to review or merge is its own figure and never counts as working time. A stretch from the adversarial approval straight to the merge, with no takeover between, is such a wait.
- A fast-tracked ticket's build time is counted from its fast-track approval. A gate run counts as a sign of activity only up to `gate_timeout_seconds`. Transition rows with no usable time are counted and reported as a data warning.
- The working-time split (`dev`, `verify_gate`, `reviewer`, `ci_settle`) is built from the same steps and gate receipts, so a ticket's parts add up to its working time. The idle handoff bucket, its finding and its operator action are gone: handoff waits cannot be measured from the records. The live idle marker on a ticket card is unchanged.
- The time the board accrued on history rows while polling is no longer read by any time figure.

### Board history

- One row per ticket. A save writes the whole file to a temporary file and renames it, so the file cannot grow with the number of changes and a reader never sees half a write. On one large project the old file had reached about 590 MB and 330,000 lines for a few hundred tickets. Node could not load a file that size, the error was swallowed, and the board began with an empty history at every restart. The same history now takes less than 1 MB.
- The file is read line by line, so its size no longer matters.
- A history file in the old shape is converted on first use: the newest row per ticket is kept, the file is rewritten in the new shape and the old file stays beside it as `<name>.old-shape.bak`. Lines that cannot be read are counted and reported.
- A row is saved at once when a ticket changes in a lasting way: its gate, review rounds, bounce causes, pull request number, changed files or title. Step counts and timers move on every poll. They are kept current in memory and saved at most once a minute, so they never cause a write on their own.
- The pull request number and the changed files are saved on the row as soon as they are known. Before, they stayed in memory until some other field changed.
- Two boards open on one project share the file: each reads what the other saved before it saves, and the newer row for a ticket wins. A board that finds an older row in the file than it holds writes its own back at the next save.
- A history file that cannot be read is never written over, and is used again without a restart once it can be read. A file written by a newer version of the plugin is read and not saved.
- A row that cannot be read is skipped and reported, and the file as it was is kept once as `<name>.damaged.<id>.bak` before the next save leaves that row out.
- A save that stops part way, on a full disk for one, never replaces the good file. A history file that is a link stays a link.
- Old history that could not be read at the first start is tried again at the next one.
- The 8 MiB limit on the cached reader of runtime files used to skip a larger file without a word. It now raises a warning that names the file, its size and the limit.

### One data location

- The board used the host data folder. The CLI, started without the host, fell back to a folder under the home folder. The two held different history and different operator state. Both now read the project's runtime folder and nothing else.
- Operator state is kept per project. A ticket paused in one project no longer pauses the ticket with the same number in another.
- Showcase Mode keeps its clicks in memory, apart from any project's saved state.
- Operator state that cannot be read is reported for as long as it is broken, and the broken file is kept as `operator_state.json.unreadable.bak` when a save replaces it.

### CLI Scorecard

- The board process now waits until its whole answer has been written before it exits. It used to exit straight after the write, which cut any answer longer than 64 KiB short, and `coord_cli.py scorecard` then failed with "did not return JSON" on any project of real size.
- `--ledger-file` reads the named file and never changes it.
- A reader that closes the pipe early, such as `| head`, no longer gets an error trace.

### Known limits of the review verdict parser

The parser is as it was in 0.4.0. These comment shapes are known and left as they are:

- An empty `Blocking` section above a `Non-blocking` section rejects.
- `No blockers.` under a `Blockers` heading rejects. Write `None.` or `Blocking Issues: none`.
- A verdict under the reviewer's own `Final assessment` or `Delta review` heading is not read as the adversarial approval.
- A Verdict line that names only a range of commits, with no single commit, does not approve.
- `## Spec review — Round 2` is not taken for another review's heading, because of the words after `review`, so a verdict under it is still read as part of the adversarial review. The verdict posting command planned for a later release closes this.

### Board

- A copy number in a worker name is no longer read as a ticket. The spawn tool makes names such as `adv-rev-129-1` when a worker is added with a copy count, and the board took the `1` for a second ticket: it made a card for issue 1 in Gate 4 with no pull request, and when issue 1 was an open epic the card never left. Now the first number in a worker name is its issue, and a later number counts as an issue only when something else shows that issue in the pipeline with that worker. A worker name alone never makes a card for an epic, tracker or spec. A history row that exists only because of this is removed by the board and left out of the Scorecard counts and the time figures. A row is only ever treated this way when the ticket is not merged, has no pull request, no transition and no other record of its own, and every worker on it is named for another issue first.
- A real bundle name such as `dev-300-301` still shows every ticket from the moment it is dispatched, as long as the worker's brief names the tickets. The same rule is used where the board reads issue numbers from branch and worktree names.
- Every brief to a bundle worker names all of the bundle's tickets on its first line, as `[#300] [#301]`. This holds for reviewers too. The coordinator guide and each role file say so. Briefs for bundle reviewers often left the tickets out, and until a transition or pull request exists the brief is the only place the board can learn them from.
- The board checks the commit on disk once a minute against the commit it started with. When they differ, it shows a plain notice at the top of the page: "The plugin was updated on disk. Restart the board."
- Every piece of text from a ticket, pull request or message board post is escaped before it is placed into HTML, single quotes included.
- Every action button is disabled while its request is in flight so a second click cannot fire before the first settles.
- An escalation banner and any reply typed into it stay on screen until the request succeeds, instead of hiding before the sidecar answers. The banner is marked dismissed only after the reply has been delivered.
- The page is not redrawn while an action is in flight, and the same action cannot be sent twice from a redrawn button.
- A failed refresh of pull requests, issues or merged pull requests no longer advances the last-synced timestamp.
- A bracketed number in a pull request title no longer marks another ticket as merged. A merged pull request closes the tickets its closing words name (`Closes #10, #24`) and the tickets its branch name leads with.

### Operator actions and the lessons file

- Clicking a Scorecard action records `requested` in `operator_state.json` instead of marking the item done on click. Duplicate clicks for the same action and item within two minutes are refused. An item whose action is requested, acknowledged or done shows its state and no button, and a finished action is never written over by a later click.
- When the message to the coordinator cannot be delivered, the click fails with the reason and nothing is recorded, so it can be sent again at once.
- The coordinator reports outcomes through `coord_cli.py operator-action` (`acknowledged`, `done` with `--link`, or `declined` with `--reason`). Demo mode keeps its action state in memory and never touches `operator_state.json`.
- Marking a fix `done` stores its measure and the list of merged pull requests at that moment. After five later pull requests merge in the same area, the Scorecard reports whether the measure moved and lists fixes that did not move it. A scoped-gate fix counts only later pull requests under its path. A measure that was already zero is reported as held at zero, and a fix with no measure on record says so. Requests for analysis and for compacting the lessons file are not fixes and are not checked.
- The board never edits `review-pitfalls.md` directly. It asks the coordinator, which writes bullets through `coord_cli.py pitfalls --add`. The CLI enforces a single line, refuses raw copies of review notes and whole-area catch-alls, and checks the bullet and byte budgets after insertion. The area must be a plain slug; `inferred:<slug>` is filed under `<slug>` and `repo-wide` under `global`.

### Tests

- Python suite: 515 tests. Node suite: 309 tests in each of three time zones.

## 0.4.0

Ten fixes. Each one is a place where the tool could approve, promote or delete something it should not have touched. Some commands are stricter because of this. Check the next section first when upgrading a project that is mid-wave.

The release target for reading review comments: no false approvals, no missed rejections, and no unread approvals among the shapes the reviewer role file allows. Older shapes from before that template are not a target.

### What you may notice

- `worktrees --prune-merged` leaves more worktrees on disk. Any worktree with no commits past its base is left untouched (`KEEP_NO_COMMITS`), as is one under 30 minutes old (`KEEP_TOO_NEW`). Set the age with `worktree_prune_min_age_minutes` in `coordinator.json` or pass `--min-age-minutes` to override that value.
- If listing pull requests fails, `worktrees --prune-merged` deletes nothing (exit code 2). Pass `--offline` to prune from git state on disk only.
- `promote-ready` will refuse some pull requests it used to accept. New blocker names are in the Ready check table below.
- `transition --event TAKEOVER` as well as `board --post --event TAKEOVER` need `--pr` now. They check Ready on live data even if the pull request was absent from a previous `prs` snapshot. Passing `--force` skips the check for recovery. Forced entries need `--reason` and get `"forced": true` so that no check reads them as passing proof. Under `local_branch` mode a takeover needs `--head` with a passing gate receipt on that commit.
- A review comment with the review heading but no explicit verdict used to count as approval. It does not any more.
- Commands invoked from a linked git worktree use the main checkout's runtime files for reads as well as writes. Settings come from the main checkout too. The gate command still executes in the worktree, meaning any gate script stored in the repository comes from the branch under evaluation. `verify-gate` prints which settings files it used.
- `verify-gate` kills a gate that goes past `gate_timeout_seconds`. Default: 900 seconds (unchanged from the old CLI option).

### Review verdicts

- There is one parser for review verdict comments now. The open pull request list uses it. `record-escape` uses it. Bot pull request assessments use it.
- The newest verdict comment for the head commit decides. Approval followed by a change request on the same commit means not approved.
- Approval needs an explicit line: `LGTM` on the review heading, `Verdict: LGTM` and `LGTM` on a line by itself.
- `ADV_REVIEW_CLEAN`, the plugin's own event word, counts as `LGTM` in those three places, but only in the review that opens the comment: the review title must be the comment's first line, the marker line aside. On a line below the title it also needs a title that holds nothing beyond the name, round and commit. Anywhere else it agrees with an approval and makes none. Status notes are written in this word, so a line such as "Adversarial review passed Round 2 (`ADV_REVIEW_CLEAN` by `adv-rev-12`)" or `**Adversarial Review:** ADV_REVIEW_CLEAN (abc1234)` in a status list approves nothing.
- `LOOP_RESOLVED` may stand in the title or beside the approval word: `LGTM / LOOP_RESOLVED`, `LOOP_RESOLVED — LGTM (abc1234)`, `LGTM (LOOP_RESOLVED)`. Alone it approves nothing. The coordinator's loop ruling has one comment format, given in `SKILL.md`. The two board messages that ask for a ruling quote it.
- One rule sets what may follow the approval word in all three forms. Only commit ids, round numbers (`round 2`, `round 2/3`, `round 2 of 3`) or nit counts may go in brackets. Writing `on <commit id>`, `at <commit id>` or `@ <commit id>` is fine too. `LGTM (2 nits logged)` is approval. `LGTM (once the null check is added)` is not.
- Quoted lines are ignored. So are code blocks. Quoting a review does not make a comment a review. Nor does mentioning one in a sentence.
- A comment is a review in these cases only. It has a Markdown heading that holds `Adversarial Review`, with any words in front of the name and up to three words inside it, as in `Adversarial Security Review` or `Adversarial Re-Review`. Or a bold line starts with `Adversarial Review`. Or its first line starts with `Adversarial Review` with no markup, which can reject but not approve. Or it holds the reviewer's marker line `<!-- adv-rev head:<commit id> -->`. The comment's first line also counts, but only when it rejects, when it holds the name with words inside it or, in bold, with words before it, as in `**Cross-Family Adversarial Review — CHANGES NEEDED**`. So does a heading that says `Not an Adversarial Review`. A rejection under any other heading is not read as a review.
- A comment that is not a review can still reject, and only reject. Two shapes count, in the author's own text. One is a `Verdict` line, bold or plain, that holds a rejection word, as in `**Verdict: CHANGES NEEDED**`. Up to two words may come first, as in `Final Verdict:`, and the rejection may stand on the next line when the Verdict line holds only the label. `Verdict: NOT ADV_REVIEW_CLEAN` counts here too. The other is the event word `ADV_CHANGES_NEEDED` or `ADV_REVIEW_CHANGES_NEEDED` anywhere in a line. Posted after an approval, either one clears it. Neither counts as a review round.
- A comment with no review heading and no marker approves in one shape only. Its first line is a `Verdict` line that holds `ADV_REVIEW_CLEAN`, alone or beside `LGTM`, followed only by what may follow the approval word anywhere else, and names the commit on that same line: `**Verdict: LGTM (ADV_REVIEW_CLEAN)** at abc1234`, `Verdict: ADV_REVIEW_CLEAN @ abc1234`.
- A `Verdict` line with no heading counts only with `ADV_REVIEW_CLEAN` on it. `Verdict: LGTM @ abc1234` and `Verdict: LGTM (abc1234)` are not reviews there. Without the event word the line does not say whose verdict it is: a spec review, a security review, a pre-merge note, a developer's self-check, a person or a code-review bot may open a comment the same way, and none of them may override an adversarial rejection.
- Words may follow the commit on that line when they say nothing more, in a bracket or after a dash or a comma: `**Verdict: LGTM (ADV_REVIEW_CLEAN)** at abc1234 (Round 2, delta def5678..abc1234)`, `... at abc1234 — Round 2, head abc1234`. The tail is split at commas, dashes and brackets, and each part must name a round, a delta, a commit, a pull request or a gate and end in its number, commit id or range of commit ids: `Round 2`, `delta def5678..abc1234`, `head abc1234`, `PR #12`. A few parts need no number, such as `final`. A list of plain words alone would not do: `re-run the gate first` is made of words a review title may hold. `... at abc1234 once CI passes`, `... at abc1234 (Round 2, B1 still open)` and `... at abc1234 — not final` approve nothing. The approved commit is always the first one on the line. Another id there, such as the start of a range, is never approved. When no `at`, `@` or `on` comes before a commit, the tail may name it with `head <id>` or `commit <id>`: `**Verdict: LGTM (ADV_REVIEW_CLEAN)** — Round 2, head abc1234`. `... — Round 2, head abc1234 pending` approves nothing, and nor does a line with no commit at all. This tail is allowed only on a Verdict line with no heading.
- With no commit on that line it approves nothing. Lower down in the comment it approves nothing. A condition after the word, as in `once CI passes`, approves nothing. A rejection anywhere in that comment comes first: blocking issues, a rejecting Verdict line, the `ADV_CHANGES_NEEDED` event word or a line that names the review and rejects make it a rejection. As a second check, a comment that carries the event word and still names another kind of review, as in `TESTS_APPROVED` or `Test Review`, is not read as an adversarial approval.
- `REJECTED`, `NOT APPROVED`, `NEEDS CHANGES` and `BLOCKED` are rejection words now, next to `CHANGES NEEDED`, `CHANGES REQUESTED` and `REQUEST CHANGES`. The new ones count only where a verdict goes: after the review's name on a comment's first review title, and on a `Verdict:` line. Under an approving title, a line such as "Changes requested in round 1 are all fixed" or a `**Changes Requested**` label is still prose.
- The marker line names the reviewed commit. An approval that names no commit takes the marker's. The verdict is unclear when the approval line or the title names commits and the marker's is not among them, or when any line of the comment states another commit, as in `Commit: def5678`. A range on the title that includes the marker's commit is fine. A marker does not turn a reply heading into a review. The reviewer role file describes the marker.
- Words inside the review's name are held to the same short list as the title words below, for any approval in that review. `Adversarial Security Review — LGTM` approves. `Adversarial cannot pass review — LGTM` does not, and nothing under `Adversarial Self-Review` approves.
- Verdicts are not filtered by who posted them. With one login, all workers post under the same name.
- The approval word has to be the verdict. `Verdict: LGTM when CI is green` is not approval. Any "Blocking Issues" section also overrides an approving title.
- A review that is not an approval always counts against the head commit, whatever commit ids, run numbers or ticket numbers it mentions. Posted after an approval, it clears that approval. An approval that names no commit is never counted.
- A review is read to its end, up to the next review title or the end of the comment. It used to be read for its first eight lines only. A rejection anywhere in it wins: a `Verdict` line with a rejection word, or a `Blocking Issues` section that does not say there are none. An approving `Verdict` line anywhere in it approves. A bare `LGTM` on a line of its own counts in the first eight lines and as the last line of the review, and nowhere else. Below the first eight lines, a `Verdict` line that neither approves nor rejects is ignored. Prose in the first eight lines that asks for changes still decides when every approval stands below them.
- A blocker section rejects under its other names too. A Markdown heading, or a bold label at the start of a line, whose words are `Blocking`, `Blocker` or `Blockers`, alone or followed by `issues`, `findings` or `items`, is read like `Blocking Issues`: `### Blockers`, `### Blocking findings`, `**Blocking:** the token is logged`. These used to approve above a closing `Verdict: LGTM`. `### Non-blocking`, a sentence such as `Blocking 1 is fixed.` and an item label such as `B1 (blocking): ...` are not such labels.
- For approvals, a review ends at a Markdown heading that names another kind of review: its text ends in `review`, `audit` or `assessment`, and a bracket or a number may follow, as in `## Spec review` or `## Standards review (round 2)`. A `Verdict: LGTM` under it is that review's and is not the adversarial approval. Rejections are still read to the end. A bare `LGTM` just above such a heading is not the last line of the review and does not count. The review's own sub-headings, such as `### Verified` or `## Notes`, are not such headings, and nor is one that mentions a review only inside a bracket.
- A `Blocking Issues` section says there are none when `none`, `nil`, `n/a` or `0` follows the heading, on the same line or the next, or when it says `no blocking issues`: `Blocking Issues: none`, `**Blocking Issues**` over `None.`. Emphasis marks around the word do not matter. Other wordings are not taken for it and reject, because a line that only opens that way may go on to list an issue: `No issues found.`, `No blockers.`, `No tests cover the retry path.`. `none of the items were fixed`, `none fixed` and `none were fixed` used to read as none and now reject. A heading that starts with `Blocking Issues` rejects even in an approving review, so a recap of an earlier round belongs under another heading, such as `Round 1 issues, all fixed`.
- Long comments stay quick to read: runs of white space inside a line are collapsed, and a review title longer than 400 characters never approves.
- An approval applies to the commit named on its own line or else on the title. Of several approving lines the first decides. When neither it nor the title names a commit, a later approving line that names one is used. Below the title only a line stating the commit counts, like `Commit: abc1234` or `Head SHA: abc1234`. Commit ids in ordinary sentences are not approved.
- A comment holding multiple review titles is read as multiple reviews in the order written. Any later title with no round number, commit id or verdict acts as a sub-heading. A heading with words inside the name is a full review only as the comment's first line and only when those words are plain ones. Otherwise it is a sub-heading. A sub-heading is a review of its own only when it rejects. Otherwise its lines belong to the review above it, so an approving sub-heading under a rejecting title approves nothing.
- Struck-out approval words, unticked boxes, crosses or question marks are not approvals. Ticks beside the word are fine.
- In a review title, only a short list of plain words may stand between the review's name and the verdict, next to round numbers, commit ids as well as names with a digit. Any other word there stops the title from approving, as in `cannot give — LGTM` or `awaiting fixes — LGTM`. Put other names in brackets or in front of the review's name.
- A heading opening with answer phrases like "Response to" or "Addressed" is not a review unless it rejects.
- All comments are read, all reviews too. The rich query still asks for the newest 25 comments plus the newest 20 reviews. If there are more, the rest come over REST. Review threads past the first 30 are paged in. Checks past the first 50 come over REST.

### Ready check

These are the new `promote-ready` blockers.

| Blocker | Meaning |
| --- | --- |
| `BOT_REVIEW_SUMMARY_FINDINGS` | A bot review on the head commit lists findings in its summary and not in line comments. |
| `MERGE_CONFLICT` | The pull request conflicts with its base branch. This is read from the `mergeable` field, which is the only place a conflict shows on a draft. |
| `ADV_VERDICT_UNCLEAR` | The newest review comment has no clear verdict, or approves without naming a commit. The blocker quotes the line that was read. |
| `MERGEABILITY_UNKNOWN` | The code host has not yet worked out whether the pull request can merge. `promote-ready` and the takeover commands read the pull request again for about 10 seconds before they report this. `prs` never waits. |
| `HUMAN_CHANGES_REQUESTED` | A person asked for changes and there is no later commit or reply. |
| `BASE_NOT_MAIN` | The pull request targets a branch other than the configured `base_branch`. |
| `FIX_ROUND_LIMIT_REACHED` | The review loop has reached its round limit. |
| `REVIEW_THREADS_UNKNOWN` | Review comments exist and their resolved state could not be read. |
| `CHECKS_UNKNOWN` | Check results could not be read in full. |
| `COMMENTS_INCOMPLETE` | Some comments could not be read. |
| `REVIEWS_INCOMPLETE` | Some reviews could not be read. |
| `PR_DETAILS_UNKNOWN` | The pull request's own record could not be read. |

`prs` shows `WAITING_COMPLETE_DATA` for a pull request with unread data. Such a pull request is never offered for merge.

### Board

- Flip Ready button: it now has the coordinator run `promote-ready`. The old message told the coordinator to mark the pull request ready itself, skipping the check.
- Bot pull request buttons (two of them): they named a subcommand that does not exist. Fixed to `transition`.
- `assess-bot-pr` answers "assess again later" with exit code 3 when part of the pull request could not be read. Nothing gets recorded or posted.
- Added a unit check verifying that all commands sent or executed by the board exist as CLI subcommands.
- The page shows the plugin version in a footer line that stays on screen, for example `Swarm Coordinator 0.4.0 (abc1234)`. The number comes from `plugin.json`. The commit id is the short id of the plugin's own checkout. Both are read once when the board starts. `modified` follows the id when the checkout has uncommitted changes. A copy installed from a release tarball is not a git checkout: there the id comes from the `BUILD_COMMIT` stamp that `scripts/build_tarball.py` writes into the tarball, so two builds of one version can be told apart. In a git checkout the stamp is never read. With neither, the number stands alone. The state answer carries the same values under `plugin`. `coord_cli.py --version` prints the same line.

### Data read while the rich query is paused

- A failed call for check results reads as unknown. It used to read as no failures. In a project with no CI it even read as "no checks needed".
- Review threads are not assumed empty now. No review comments means no threads. Any review comment at all marks the pull request incomplete until the rich query answers again. `promote-ready` asks for that one pull request's threads via its own query. It can still execute during a pause unless the budget is used up.
- The newest comments are read. The old code stopped at the oldest 100.

### Merges, paths and history

- A merge of the main branch takes a prior approval along only when git builds the merge commit by itself for its two parents. Manual edits in the merge commit need a new audit, as does any conflict sorted out by a person (even picking one whole side can lose changes from main). Needs git 2.38. On older git, all such merges get another audit with one warning printed.
- For a linked worktree, the repository root is the main checkout. The gate still executes in the worktree where you started the command.
- `worktrees` treats the main checkout as the main one even if `--repo-dir` points at a linked worktree.
- Archived bot pull request state is read back. The reader was looking for a field name the archive writer never set.
- `init` honours `--repo-dir`, before or after the subcommand, the same way as `init --repo`. It used to ignore it and set up the current folder. Given both, it refuses with exit code 2 when they name different folders. It also refuses an empty folder name, which used to mean the current folder, and a file in place of a folder.
- A git remote whose host starts with `www.` is accepted now, dropping that prefix with one notice line printed. The board reads remote addresses the same way the CLI does, user names, tokens, ports included.
- The error for an unsupported remote address no longer prints credentials from that address.

### Gate time limit

- `verify-gate` starts each gate command in a fresh process group. At the time limit it kills the command along with all child processes it started and does the same if `verify-gate` itself exits.
- A timed-out gate fails. It writes a failed receipt with `"failure": "timed out"`. Failed receipts never unlock a push.
- Set the limit with `gate_timeout_seconds` in `coordinator.json`, else with `--timeout-seconds`.

### Tests

- The Node suite executes with a scratch home folder. It also gets a stand-in for the code host's command-line tool. No writes to the home folder, no network.
- In the Python suite, git is limited to local file transport. Test repositories with made-up remote addresses can't get to the network that way.
- `./scripts/check.sh` and CI list every file in the checkout before the suites and again after, files that git ignores included, and fail when a test added, changed or removed one. Caches, git's own folder and the local scratch folder are left out. A test had been writing `.agents/coordinator/` into the plugin folder on every run without showing in `git status`, because that folder is ignored.
- `scripts/build_tarball.py` builds the release tarball of one commit, named after the version and the short commit id, and stamps that id into it. Building one commit twice gives the same file.
- `tests/fixtures/review_comment_shapes.json` lists made-up review comment shapes and how each must be read. A test over it allows no false approval and no missed rejection.
- Python suite: 441 tests. Node suite: 117 tests in each of three time zones.
