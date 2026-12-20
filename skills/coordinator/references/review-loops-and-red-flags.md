# Review loop limits, the loop ruling and red flags

Part of the Coordinator skill (`../SKILL.md`). `<SKILL_DIR>` is the folder that holds `SKILL.md`. Read this when a worker posts `LOOP_CAP_REACHED` or `REVIEW_CONFLICT`, and whenever you are tempted to cut a corner under pressure: the table at the end lists the shortcuts that are forbidden.

Hard caps: **3** Gate-2 test rounds (warn at 2/3, trip at 3/3), **3** Draft Gate-4 rounds, **2** post-Ready bounces. When any worker posts `LOOP_CAP_REACHED` or `REVIEW_CONFLICT`, stop back-and-forth review rounds immediately and inspect the dispute once yourself: defer subjective nits via `coord_cli.py append-nits`, record `coord_cli.py transition --issue <N> [--pr <PR>] --event LOOP_RESOLVED --agent coordinator`, and post the loop ruling comment shown below; issue one binding ruling if two reviewers contradicted each other; or escalate genuine spec trade-offs using the structured four-part brief below.

## Bounded Extension & Immediate Escalation Triggers

Do not page a human on routine two-round convergence when the developer and reviewer agree and are making steady progress:

- **Single bounded auto-extension:** In Gate 2 (after Round 2, warning `2/3`) or Draft Gate 4 (after Round 3), the Coordinator may automatically grant **1 bounded extension pass** without human escalation when all three hold: (1) the blocking item count shrank compared with the prior round, (2) the developer agrees with the reviewer on the remaining fix, and (3) no `SPEC` or `PLAN` dispute exists.
- **Hard ceiling after the extension:** Never allow unbounded loops. After the single bounded extension is used (Round 3 in Gate 2; Round 4 in Draft Gate 4; 2 bounces after Ready), any remaining blocker must escalate to the human.
- **Immediate escalation triggers (skip the extension and escalate at once):**
  - Any `SPEC` or `PLAN` ambiguity or dispute.
  - Any disagreement between developer and reviewer (`REVIEW_CONFLICT`).
  - The same defect repeating across 2 or more rounds without convergence.
  - The bounded extension has been used up or exhausted.

## Structured Escalation Brief (`[NEEDS_DECISION]`)

Whenever posting a `[NEEDS_DECISION]` / `LOOP_CAP_REACHED` escalation for the board or human operator, include these exact sections so `parseEscalationContent` renders context, option trade-offs, and the recommendation cleanly (single-line `- A) ...` options also remain valid):

```markdown
[NEEDS_DECISION] #<issue> — <short title>
Summary: <Plain-English call needed: gate, round count, and whether the agents disagree or are stuck.>
Context: <Brief background, affected files or tickets, and impact.>
Remaining blocker: <ORIGIN> — <1-2 plain sentences on what is still wrong.>
- Round 1 [<ORIGIN>]: <1-line summary of round 1 finding>
- Round 2 [<ORIGIN>]: <1-line summary of progress or repetition>
Options:
- A) <Concrete gate-appropriate choice A>
  Pros: <Optional key upsides>
  Cons: <Optional key trade-offs>
- B) <Concrete gate-appropriate choice B>
  Pros: <Optional key upsides>
  Cons: <Optional key trade-offs>
- C) <Concrete gate-appropriate choice C>
Recommendation: Option <A|B|C> — <1-2 sentence rationale grounded in the actual blocker.>
```

- **Never** recommend advancing or logging an unresolved item as a nit (`"advance as nit"` / `"log as nit and advance"`) when an unresolved `CODE_BUG`, core or security `WEAK_TESTS`, or `SPEC` blocker remains.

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

## Unattended Execution Mode (`unattended: true`)

Set `"unattended": true` in gitignored `.agents/coordinator/coordinator.local.json` to eliminate prompt boilerplate for autonomous swarm runs:

- **Resolved autonomously without pausing for operator input:**
  - Non-blocking requirement or design ambiguities: choose the conservative, backwards-compatible, spec-grounded default and document the choice in the PR description and review notes.
  - Minor nit triage: defer non-blocking polish via `coord_cli.py append-nits` without waiting for confirmation.
  - Loop-cap tiebreakers (`LOOP_CAP_REACHED` / `REVIEW_CONFLICT`): when no unresolved `CODE_BUG`, core/security `WEAK_TESTS`, or contradictory `SPEC` blocker remains, inspect once and issue one binding `LOOP_RESOLVED` ruling (or bounce once with a concrete minimal fix direction).
- **Hard gates that remain strictly enforced (never relaxed by `unattended: true`):**
  - Zero production mutations, deployments, schema migrations, or breaking public-contract changes.
  - Zero history rewrites on open PR branches and zero teammate branch overrides.
  - Full CI checks, `verify-gate`, `verify-wave`, `promote-ready` blockers, `settle_seconds`, independent adversarial review LGTM, untrusted-thread escalation, bot PR `CONCERNS` holds, and `auto_merge: false` (merges stay held for human review unless `auto_merge: true` is explicitly configured).
  - Never advance over an unresolved `CODE_BUG`, core/security `WEAK_TESTS`, or genuine contradictory `SPEC` blocker: pause only that ticket and keep sibling tickets moving.

## Stuck `swarm_wait` After a Background Command

If a worker starts a background shell command and calls `swarm_wait` before posting on the board, a finished background command may not wake that worker. Run a `monitor` worker or a recurring timer to check the board card's stuck-in-`swarm_wait` notice or `read_board` status for any worker parked in `swarm_wait` with an old last post while it still owes a result, and automatically ping `@<worker>` on the board so they wake up and read the command result.
