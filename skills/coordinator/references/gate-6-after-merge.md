# Gate 6 in full: after the merge, escapes and the Scorecard

Part of the Coordinator skill (`../SKILL.md`). `<SKILL_DIR>` is the folder that holds `SKILL.md`. Read this when a pull request has merged, when a merge notice carries `HUMAN_ESCAPE_CAPTURED`, and at each wave boundary when you read the Scorecard.

## End-of-wave check in `together`

`wait` (default) and one-ticket waves need no joint check. For a `together`
wave with at least two tickets, use the [joint brief](role-joint-review.md)
after every ticket lands on the review target:

- `local_branch`: the configured local base.
- `github_pr`: the configured base, fetched and synced from `origin`.
- `wave_preview`: the actual local `preview/wave-<W>` tip, **before** opening
  the batch PR. The ordinary preview gate is not a joint review.

Wait for `JOINT_REVIEW_CLEAN` from the named reviewer before recording.
On `JOINT_REVIEW_CHANGES_NEEDED`, route defects to the fix developer, resolve
any blocked checks, and ask the reviewer for one recheck.

Use a clean checkout of the target. For preview, add `--worktree <preview_wt>`
and `--branch preview/wave-<W>`. Record the clean verdict:

```bash
python3 "$SKILL_DIR/scripts/coord_cli.py" verify-wave --wave "$W" \
  --issue 101 --issue 102 --joint-clean "$SHA" --reviewer "joint-rev-w$W" --json
```

`W` is the wave, `SHA` the reviewed target commit, and `101`/`102` the ticket
numbers. Pass every wave ticket with its own `--issue`. Use the reviewer's
actual name, including its numeric suffix if it was replaced. The receipt
requires proof that each ticket landed: its nonempty branch has a passing gate
receipt for that ticket and its head is an ancestor of `SHA`, or its merged PR
reached the configured base. Keep the lane and any
joint-fix branch refs needed for this proof until the clean receipt is recorded.

To check the receipt, repeat without `--joint-clean` or `--reviewer`. For
handoff, pass the same wave and issue flags to `wave-handoff --write`. A regular launch rechecks it. The receipt stays valid if the reviewed commit is an ancestor of
the live target and no later change touches a file changed by the wave.
Otherwise get a fresh review and rewrite any handoff. Mark local tickets done
as they merge. Only the wave waits: do not close it or start the next wave
without a valid receipt. In `wave_preview`, also wait
for the batch PR to merge before closing or handing off the wave.

### Gate 6 — Merged, Worktree Reap & Next Wave Pull
1. When `pr-mgr` posts `MERGED PR #<PR>` (or local branch merge completes), if `backlog_source == "local"` mark the ticket closed via `coord_cli.py ticket <N> --set-state done`, terminate `dev-<N>` and `adv-rev-<N>`, prune merged worktrees (`coord_cli.py worktrees --skip-sizes --prune-merged`, which runs `git worktree remove` and deletes untracked `.gitignore`d files such as `.env` inside merged worktree directories by design), archive `#t-<N>`, and refresh `coord_cli.py backlog`. For a multi-ticket `together` wave, wait
   for the joint receipt before dispatching the next wave. Keep the branch
   refs needed to prove landing as described above.
   - **Wave preview batch merge (`delivery_mode == "wave_preview"`):** One merged batch PR from `preview/wave-<W>` completes every ticket it closes. Record `MERGED` for each one (`coord_cli.py transition --issue <N> --pr <PR> --event MERGED --agent coordinator`), mark local tickets done, and terminate every lane's `dev-<N>` and `adv-rev-<N>` as well as `adv-rev-wave-<W>`. Remove the preview worktree (`git worktree remove <preview_wt>`) when no further checks need it. Delete the remote branch if GitHub did not. Keep the local `preview/wave-<W>` branch for multi-ticket `together` waves until regular `wave-handoff --launch` revalidates the receipt, the original coordinator completes a light handoff, or the wave closes in place. Then delete it. Run `coord_cli.py worktrees --skip-sizes --prune-merged` and remove any lane worktree it leaves behind once you have confirmed that its commits are in the merged batch. `runtime/wave_receipts.jsonl` stays as the record of the wave gate. Start the next wave from the new base.
2. When `pr-mgr` includes `HUMAN_ESCAPE_CAPTURED PR #<PR>` on a merge notice, inspect `python3 <SKILL_DIR>/scripts/coord_cli.py escapes --undistilled --json` (each record carries a `classification`: act on `escape` records; `follow_up` and `not_escape` records are kept for audit only). When workers post under the owner's login, a plain comment from that login is never read as human feedback: tell the owner that feedback counts when it is sent with "Review changes" or as an inline comment, and use `record-escape --pr <PR>` to add an escape by hand, automate a deterministic check (`verify-gate` / repo hygiene test) when feasible or add a concise rule with `coord_cli.py pitfalls --area <slug> --add "<rule>"`, and run `python3 <SKILL_DIR>/scripts/coord_cli.py escapes --mark-distilled <PR> --cause code` (or `--cause process` when the escape was about the process and not the code: a wrong base branch, a stacked pull request, a merge conflict). The cause is optional and `escapes --set-cause <PR> --cause code|process` sets or changes it later; the Scorecard shows the split next to the escape rate. On a solo-owner repo, where worker PRs are opened under the owner's own login and GitHub does not allow a `CHANGES_REQUESTED` review, `coord_cli.py prs` records the escape on its own: a comment from a person after the PR went Ready, followed by a new fix commit (or wording such as "changes requested" or "before merge"), is written to `human_escapes.jsonl` once per PR. Set `owner_login` in `coordinator.json` so this works. The Scorecard shows no escape rate for a project with merged pull requests until they have been swept once: run `python3 <SKILL_DIR>/scripts/coord_cli.py escapes --reclassify --all-merged` once after upgrading such a project, or after running `init` on a project that already had merged pull requests (a project with none needs no sweep: `init` notes that itself) (try `--dry-run` first; exit code 3 means run it again).
3. **Read the Scorecard at each wave boundary:** run `python3 <SKILL_DIR>/scripts/coord_cli.py scorecard --window last20 --json` (the same numbers as the board's Scorecard tab, read from the same files in the project's runtime folder) and act on `operatorBrief`, top card first. The default answer keeps every item that asks for action and cuts the rest of the long lists down; add `--full` for every item. If the answer has `dataWarnings`, tell the operator before acting on its numbers. Each card says what was seen, what to do, the expected effect, and why the alternative is worse. Every item in `latencyBottlenecks`, `ciFailures`, `humanEscapes`, and `pitfallCandidates` also carries its own `rec` with a `verdict` (`do`, `blocked`, `analyze`, `watch`, `dont`, `done`) and a one-sentence `why`; act on `do` items, leave `watch` and `dont` items alone, and for `analyze` items read the listed PRs and report a check, one rule, or no common cause before changing anything.
   - When the operator sends `[Operator UI · Scorecard · Needs Analysis]`, reply with exactly one of those three answers and do not edit files until the operator picks. When the operator sends `[Operator UI · Scorecard Action]`, carry out the stated action and report what changed.
   - **Reporting Scorecard action outcomes (`coord_cli.py operator-action`):** Clicking a Scorecard button records `requested` in `operator_state.json`, never `done`. Acknowledge a dispatched Scorecard action with `coord_cli.py operator-action --id "<action::key>" --state acknowledged`, mark it finished only after the change lands with `--state done --link "<file-or-PR-link>"`, or decline it with `--state declined --reason "<why>"`. Marking a fix `done` stores its measure at that moment, so the Scorecard can check whether the measure moved across later merged pull requests in that area. A finished action is kept: a later click on the same item is refused.
   - Prefer a fast script or lint check over a prose rule whenever the finding can be checked by a script.
   - A repeat means two or more separate PRs. One compound PR that closes several tickets and bounced once is one event; do not promote it.
   - **Adding lessons:** the budget rule for `review-pitfalls.md` and the `pitfalls --add` command are in `gate-5-ready-and-merge.md`, step 1, next to the instruction to add a lesson.
   - When `areaLabelCoverage.needsLabels` is true, run `coord_cli.py label-areas --json` to see proposed `area:*` labels and `--apply` to add them.
   - Do not add suites that take over 60 seconds to the default `gate_command`; run them through `path_gates` or once before the PR is marked ready.
4. **Wave-boundary handoff:**
   - `fresh_coordinator_per_wave` defaults to `true`. If set to `false` in `coordinator.json` or `coordinator.local.json`, the original coordinator runs every wave itself, including in light conversations. It still starts a monitor at each wave start. Invalid non-boolean values fail closed to `true` with a `config_warnings` entry.
   - **Startup read and live-state precedence:** When `coord_cli.py info --json` reports `unread_wave_handoff == true`, read the unread handoff note first via `python3 <SKILL_DIR>/scripts/coord_cli.py wave-handoff --read` (which marks it read so later `info --json` calls stop reporting it as unread). Immediately check every item against live `coord_cli.py prs`, `coord_cli.py backlog`, and `coord_cli.py worktrees --skip-sizes`, and always trust live state on any mismatch. In the first message from the new conversation or light lead, state which wave it is picking up.
   - **Wave-boundary handoff sequence:** Proceed only when the wave checks above pass, no worker is mid-task, and all hold guards below pass. Use this sequence only when `fresh_coordinator_per_wave` is `true`.
     1. Write the `< 100`-line runtime handoff note from recorded state (merged work, open PRs and what each waits on, in-flight tickets with their gate, file locks, kept worktrees, next ready tickets, and coordinator notes for decisions, open items, and owner requests outside tickets):
        `python3 <SKILL_DIR>/scripts/coord_cli.py wave-handoff --write --wave <W> --decision "<decision>" --open-item "<item>" --owner-request "<request>" --json`
        In `together`, also pass one `--issue` for each wave ticket, including a one-ticket wave.
        (omit optional note flags when none apply, or edit `.agents/coordinator/runtime/wave_handoff.md` before handing off if adding longer coordinator notes while keeping the file under 100 lines).
     2. After the write succeeds, end the wave's workers (`dev-*`, `adv-rev-*`, `test-rev-*`, `pr-mgr`, and `monitor`), plus any `joint-rev-w<W>` and `joint-fix-w<W>`. In a light conversation, end the finished lead as well.
     3. Follow the branch below for the current conversation.
   - **Light wave handoff:** Keep the original light conversation open. Run `wave-handoff --write` and confirm it succeeded before you end the wave's workers. Add `lead-w<N>` as a worker on the same model with the handoff note, where `<N>` is the next wave number. That lead starts a `monitor` and runs the next wave with its own workers. Never call `wave-handoff --launch` in a light conversation.
     - Before writing or ending workers, check the live swarm board and roster for pending owner questions, active merges, or workers still mid-task. The CLI cannot always see the native board. Use `--owner-question-pending` or `--merge-in-progress` if asking the CLI to report those holds. Do not hand off on a hold.
     - Pass your model ID and use the same project workspace. Give the lead the paths to the installed Coordinator and host monitor skills, which might not be in its skill list. Tell it to load the Coordinator skill, read the unread note with `wave-handoff --read`, check live state, and run only wave `<N>`, without `wave-handoff --launch`. Leave the note unread for the lead. If native swarm is unavailable, report that and continue in place.
     - The lead starts a monitor and includes the host's `swarm_monitor` skill path in its brief. Use a new name such as `monitor-2` or `pr-mgr-2` if the prior name was killed. In every worker brief, tell workers to replace `@coordinator` and `@pr-mgr` in the runbooks with the actual wave lead and PR manager names. The lead sends owner questions and the final wave status to the original `@coordinator`, then parks. The original coordinator relays owner replies to the lead and alone starts another lead. The Gate 5 card does not show suffixed PR managers in the PR manager slot.
     - If a lead dies mid-wave, the original coordinator adds a replacement such as `lead-w<N>-2` with the skill and handoff note paths. Tell it to read the note even if it was marked read, trust live state, and resume the same wave.
   - **Regular wave handoff:** Start the next wave in a new conversation on the **same model** via `python3 <SKILL_DIR>/scripts/coord_cli.py wave-handoff --launch --model <model> --json`, passing your own model ID. If you cannot tell which model you are running on, run `python3 <SKILL_DIR>/scripts/coord_cli.py wave-handoff --launch --json` without `--model` and say so in the status line (the CLI's `status_line` also notes when `--model` was omitted). When launch succeeds, the CLI records the launched conversation ID so a duplicate `--launch` on the same note is refused until a new `--write` runs, and the new conversation opens with the resume prompt (`You are the Coordinator for this repo...`, reading `SKILL.md`, then the unread handoff note, then live state) while leaving the handoff note unread for it; end the old conversation with one line naming the new conversation (ID or link, plus whether `--model` was omitted) so the owner knows where the work moved. If launch times out, the CLI reports that the new conversation `may have started, check before continuing` instead of continuing in place. When the host cannot open a new conversation (`fallback == "continue_in_place"`), print the one-line status message and continue the next wave in the same conversation so nothing stalls.
   - **Mandatory hold guards (never hand off when any applies):** `wave-handoff --write` and `--launch` refuse and name whichever blocking condition holds the handoff if any of the following is present:
     - `unanswered_owner_question`: an unanswered owner question (`[NEEDS_DECISION]` / `NEEDS_USER` on the board, unresolved `LOOP_CAP_REACHED` / `REVIEW_CONFLICT`, untrusted PR threads awaiting operator triage, or `--owner-question-pending`).
     - `merge_in_progress`: an active merge (`MERGE_HEAD` / rebase / cherry-pick in the main checkout or any linked worktree, an active working `pr-mgr`, or `--merge-in-progress`).
     - `unsaved_work`: unsaved work (uncommitted or untracked non-runtime changes in the main checkout or any linked worktree).
     In both chat modes, stay in a multi-ticket `together` wave while its joint receipt is held.
     In a regular chat, once the wave checks pass: A hold must never stall the work: clear any hold you can, and if you cannot clear it yourself (such as the owner's own uncommitted files or a question only they can answer), carry on with the next wave in this conversation and name the hold in one line.
     In a light chat, once the wave checks pass, name the hold in one line and give the same lead a new brief for the next wave. If the original coordinator led the wave, it keeps leading.
