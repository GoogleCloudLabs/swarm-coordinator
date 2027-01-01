# Joint review role brief

For `together` only. `W` is the wave number. The coordinator supplies all
wave tickets and the exact merged `base_branch` commit, not a preview tip.

## Reviewer (`joint-rev-w<W>`)

Start fresh. Read the acceptance criteria and try the points where changes
meet in a safe running app or test environment. Check shared inputs, state,
permissions, and errors where relevant. Stay read-only on repository branches.
Report the commit, tickets, steps, and expected and actual results. Cite the
ticket requirement each defect breaks. Report blocked checks as blockers.

## Fix developer (`joint-fix-w<W>`)

Fix all findings on one branch from the live base, with regression tests.
Use the normal checks and merge controls. Give the merged fix and steps to
the same reviewer for one recheck. Escalate any remaining blocker. The
coordinator records a clean verdict only for the merged base reviewed.
