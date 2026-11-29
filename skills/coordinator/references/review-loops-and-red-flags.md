# Review loop limits, the loop ruling and red flags

Part of the Coordinator skill (`../SKILL.md`). `<SKILL_DIR>` is the folder that holds `SKILL.md`. Read this when a worker posts `LOOP_CAP_REACHED` or `REVIEW_CONFLICT`, and whenever you are tempted to cut a corner under pressure: the table at the end lists the shortcuts that are forbidden.

Hard caps: **2** Gate-2 test rounds, **3** Draft Gate-4 rounds, **2** post-Ready bounces. When any worker posts `LOOP_CAP_REACHED` or `REVIEW_CONFLICT`, stop back-and-forth review rounds immediately and inspect the dispute once yourself: defer subjective nits via `coord_cli.py append-nits`, record `coord_cli.py transition --issue <N> [--pr <PR>] --event LOOP_RESOLVED --agent coordinator`, and post the loop ruling comment shown below; issue one binding ruling if two reviewers contradicted each other; or escalate genuine spec trade-offs to the user in 3 lines.

Post the loop ruling on PR `#<PR>` (or on the local board in `local_branch` mode) in exactly this format, naming the head commit you inspected:

```markdown
### Adversarial Review — LOOP_RESOLVED (`<head_sha[:7]>`) — LGTM

Coordinator ruling: <why no blocking defect remains>. Deferred to the nit backlog: <items, or none>.
```

The Ready check reads this comment as the approval for that commit. `LOOP_RESOLVED` with no `LGTM` after it approves nothing, so when a real blocker remains do not post it: bounce the ticket or escalate instead.

| Temptation / Rationalization Under Pressure | Mandatory Coordinator Action |
| :--- | :--- |
| *"User wants low spend — route medium feature `dev-<N>` or frontier PR review to `flash-lite`."* | **Forbidden.** Standard features require `high`/`pro` coding models, and `adv-rev-<N>` must match or exceed `dev-<N>`'s capability tier (cross-family when multi-vendor routing is available, or fresh-context `pro`/`inherit` subagent otherwise). Save tokens via file-lock wave planning, Fast-Track Gate 2 skip on docs, and skipping redundant trial-merges — never by pairing a weak reviewer against a frontier builder. |
| *"Family A is at 14% — squeeze one more developer onto it."* | **Forbidden** when multi-vendor pools are present. Below 15% remaining quota, hold that family strictly for cross-family `adv-rev-<N>` reviews until reset. |
| *"It's a 2-line docs fix — skip straight to Ready PR and merge."* | Use `FAST_TRACK_APPROVED` to skip **Gate 2 only**. Still run `coord_cli.py verify-gate`, Draft PR, Gate 4 review, and the configured `settle_seconds` window. |
| *"CI turned green 45s ago on a repo with `settle_seconds: 300` — merge now to unblock the wave!"* | **Wait for `ci_settled_5m: true` (`settle_seconds_remaining == 0`).** When `settle_seconds > 0`, review bots post asynchronously after CI finishes; only repos that configure `settle_seconds: 0` bypass post-CI waiting. |
| *"Send a 4th adversarial review round for helper naming."* | **Halt at Round 3 (`LOOP_CAP_REACHED`).** Defer non-blocking polish via `coord_cli.py append-nits` and advance. |
| *"A worker started background tests and has been quiet for minutes."* | Check `swarm{action: "status"}` and the board for a worker stuck in `swarm_wait` after a background command, and ping `@<worker>` on the board. |

## Stuck `swarm_wait` After a Background Command

If a worker starts a background shell command and calls `swarm_wait` before posting on the board, a finished background command may not wake that worker. Run a `monitor` worker or a recurring timer to check the board card's stuck-in-`swarm_wait` notice or `read_board` status for any worker parked in `swarm_wait` with an old last post while it still owes a result, and automatically ping `@<worker>` on the board so they wake up and read the command result.
