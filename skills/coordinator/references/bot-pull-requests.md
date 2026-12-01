# Bot-created pull requests: assessment and merge

Part of the Coordinator skill (`../SKILL.md`). `<SKILL_DIR>` is the folder that holds `SKILL.md`. Read this when `coord_cli.py prs` shows an open pull request with `is_bot_pr == true`.

### Autonomous Bot-Created PR Assessment & Merge (`assess-bot-pr`)
When `coord_cli.py prs` surfaces an open bot-authored PR (`is_bot_pr == true`, meaning `author.__typename == "Bot"` / REST `user.type == "Bot"`, allowlisted in `bot_logins`, and same-repository `isCrossRepository == false`), the board displays it as a `🤖 Bot PR` card in Gate 4 while awaiting assessment, in Gate 5 once assessed clean (`BOT_PR_APPROVED` transition matching `head_oid`), and in Gate 6 once merged:
1. **Start Assessment (`BOT_PR_NEEDS_ASSESSMENT` -> `BOT_PR_ASSESSING`):**
   - Record `python3 <SKILL_DIR>/scripts/coord_cli.py transition --issue <PR> --pr <PR> --event BOT_PR_ASSESSING --head <head_oid[:7]> --agent coordinator` so the board shows `🤖 Assessing bot PR` in Gate 4.
   - Run the full analysis and detached trial-merge gate:
     ```bash
     python3 <SKILL_DIR>/scripts/coord_cli.py assess-bot-pr --pr <PR> --run-gate --record --post --json
     ```
     `assess-bot-pr` inspects changed file categories (lockfiles, dependency manifests, CI workflows, executable code including `conftest.py`, `setup.py`, and `setup.cfg`), semver bump levels (`patch`/`minor` vs `major`/`downgrade`/`unpinned`), diff safety (lifecycle install scripts, unpinned git/tarball URLs, workflow permission expansions, secret tokens), merge state, CI checks, and `gate_command` in a disposable detached worktree, then posts `### Bot PR Assessment (<sha[:7]>) — LGTM | CONCERNS` on the PR and records `BOT_PR_APPROVED` or `BOT_PR_CONCERNS`. `--run-gate` automatically skips fork pull requests (`isCrossRepository: true`), unverified authors, and pull requests with any `high`-severity concern before fetching `pull/<N>/head` or invoking `gate_command`, recording `gate_skipped_reason` and returning `CONCERNS`.
2. **Act on the Verdict:**
   - **If concerns are raised (`verdict == "CONCERNS"` / `next_action == "BOT_PR_CONCERNS_NEEDS_OPERATOR"`):** Do **not** approve or merge. Escalate to the operator in chat (and on the board) using the Structured Decision Format (`[NEEDS_DECISION] #<PR> — Bot PR #...`) summarizing the specific concerns so the operator can either click **✓ Approve & Merge** or close the PR.
   - **If clean (`verdict == "LGTM"` / `bot_assessment_status == "approved"`):** The card advances to Gate 5 (`5. Ready & Settle`). Once `ci_settled_5m == true` and `next_action == "BOT_PR_READY_FOR_SELF_APPROVE_AND_MERGE"` (with `dry_run == false` and explicit `auto_merge == true`; by default `auto_merge` is `false`, holding clean bot PRs at `READY_FOR_MANUAL_MERGE` until opted in), either `pr-mgr` or the Coordinator approves (`<gh_cli> pr review <PR> -R <gh_repo_arg> --approve`), squash-merges (`<gh_cli> pr merge <PR> -R <gh_repo_arg> --squash --delete-branch --match-head-commit <head_oid>`), and records `python3 <SKILL_DIR>/scripts/coord_cli.py transition --issue <PR> --pr <PR> --event MERGED --head <head_oid[:7]> --agent pr-mgr`.
