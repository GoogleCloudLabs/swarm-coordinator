# Joint review role brief

For `together` waves with at least two tickets. `W` is the wave number. The
coordinator supplies all wave tickets and the exact target commit containing
all their changes. Review `preview/wave-<W>` in `wave_preview`, before the
batch PR opens. In other modes, review the configured base.

## Reviewer (`joint-rev-w<W>`)

Start fresh. Read the acceptance criteria and try the points where changes
meet in a safe running app or test environment. Check shared inputs, state,
permissions, and errors where relevant. Stay read-only on repository branches.
Post `JOINT_REVIEW_CLEAN` if the interaction checks pass. Post
`JOINT_REVIEW_CHANGES_NEEDED` if a defect remains or a check is blocked.
Use the same verdicts after the fix recheck. Report the commit, tickets, steps,
and expected and actual results. Cite the ticket requirement each defect breaks.
If the reviewer dies, start a fresh reviewer with a numeric suffix, for
example `joint-rev-w3-2`, and record the name that actually did the review.

## Fix developer (`joint-fix-w<W>`)

Let `N` be the lowest ticket number in the wave. Create `feat/<N>-joint-fix`
with `coord_cli.py worktrees --create <N> joint-fix --base <target-ref>`, where
`<target-ref>` names the live review target. Fix all findings with regression
tests on that branch. Use `verify-gate --issue <N>` with the approved fix files and the usual checks;
for `wave_preview` pass `--base preview/wave-<W>`. Gate and merge the branch
like ticket `N`: merge into the local base in `local_branch`, use the normal PR
path in `github_pr` (link it with `Part of #<N>`), and merge into the preview
before the batch in `wave_preview`. Keep every merge hold. Give the new target
tip and the test steps to the same reviewer for one recheck. Escalate any remaining blocker.
The coordinator records a clean verdict only after the fix has landed on the
review target and the reviewer has verified the result.
