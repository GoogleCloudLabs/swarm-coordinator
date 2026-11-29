# How to Become a Contributor

We take pull requests for Swarm Coordinator.

## Contributor License Agreements

Sign an individual or corporate Contributor License Agreement at https://cla.developers.google.com/ first.

* Individual contributors who own the intellectual property in their work sign the [individual CLA](https://cla.developers.google.com/) (takes about a minute in the browser).
* Contributors submitting work on behalf of an employer sign the [corporate CLA](https://cla.developers.google.com/).

After your signed CLA is on file, maintainers can check and merge your pull requests.

## Submitting a Change

* File an issue first for anything beyond a typo or a small docs fix, and wait for a maintainer to mark it ready. The issue forms ask for what a maintainer needs. See [What "ready" means](#what-ready-means) below.
* Turn on the Git hooks in your clone:
  ```bash
  git config core.hooksPath .githooks
  ```
  There are two hooks, and both run the hygiene check (`scripts/oss_hygiene.py`) on the files in your checkout. The pre-commit hook runs it before each commit. The pre-push hook runs it again before each push and refuses the push when it fails. The check looks for missing license headers, missing required files, and names or addresses that must not be published. Fix what it lists, commit, and push again.
* Execute the verification script locally:
  ```bash
  ./scripts/check.sh
  ```
* Make sure new source files include the Apache 2.0 header (`python3 scripts/oss_hygiene.py`).
* Take screenshots and recordings for the docs from the board's demo mode only, so that no real project data gets into an image. Place PNGs (at most 1,000,000 bytes) and GIFs (at most 3,000,000 bytes) as regular files (not symlinks) directly in `docs/images/`, with no text, comments, or extra metadata blocks (`python3 scripts/oss_hygiene.py`). To record the board GIF (`docs/images/board.gif`) again:
  1. Copy `plugin.json` and `sidecars/board/` to a temporary folder outside the repository so no live workspace or project data can be read.
  2. Serve `buildBoardHtml()` at `/`, `buildFullState({ demo: true, demoStep: parseDemoStep(q.demoStep, { allowString: true }) })` at `/api/state`, and `{"ok": true}` at `POST /api/notice/close` from that copy over `127.0.0.1`, then open `http://127.0.0.1:<port>/?demo=1&walk=1` in a browser (for example `google-chrome --headless=new --window-size=1840,1104`).
  3. Dismiss the demo notice banner (click `.data-notice-close`), wait for ticket `#418` to enter Gate 1, and capture 12 frames (two per gate across Gates 1 to 6, ~800 ms apart, ~9.6 seconds total).
  4. Encode the frames with `ffmpeg` using `palettegen`/`paletteuse` (`-framerate 1.25 -vf "scale=1400:-1:flags=lanczos,split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=3" -loop 0`) and strip any comment or extra application block if your encoder writes one.
  5. Inspect the frames to confirm only demo names appear, then copy the GIF to `docs/images/board.gif` and check it with `python3 scripts/oss_hygiene.py`.
* Open a pull request that follows the template: a "Closes #N" line naming the ready issue, what changed, how you tested it, and a line confirming you ran the full check.

## How a Change Reaches `main`

Every change goes through a pull request. This holds for maintainers too.

1. **Work on a branch.** Use a fork if you do not have write access. Nobody pushes straight to `main`: the repository refuses it.
2. **Sign your commits.** GitHub's guide to [signing commits](https://docs.github.com/en/authentication/managing-commit-signature-verification/signing-commits) shows how to set this up.
3. **Open a pull request.** Its description has a "Closes #N" line that names a ready issue. For a typo or a small docs fix, leave the line out and ask a maintainer for the label `no-issue-needed`. Only a maintainer adds that label.
4. **Wait for two checks.** `verify` runs the hygiene check, the Python tests, and the Node tests in each of three time zones. `linked-issue` confirms that the pull request closes a ready issue or carries `no-issue-needed`. Both have to pass.
5. **Get one approval** from a maintainer.
6. **A maintainer merges it** as a squash merge. Your commits become one commit on `main`, and the branch is deleted.

Maintainers make releases from `main`: a signed tag, release notes, and a tarball built from the tagged commit.

## What "ready" means

A maintainer marks an issue ready with the label `ready-for-agent` or `ready-for-human`. An issue is ready when:

1. The problem is clear to someone who has not seen it before.
2. It has numbered acceptance checks, and each one can be tested.
3. It has an area label.
4. Every issue that has to be done first is named in a "Blocked by" line.

A check on each pull request fails when the pull request closes no issue, or closes one that is not marked ready. A typo or a small docs fix needs no issue: a maintainer adds the label `no-issue-needed` and the check passes.

If you open a good pull request with no issue, a maintainer files the issue from it and links the two. You do not have to start over.

Questions go to [Discussions](https://github.com/GoogleCloudLabs/swarm-coordinator/discussions), not to issues. Report a security problem as [SECURITY.md](SECURITY.md) says. Everyone who takes part follows the [Code of Conduct](CODE_OF_CONDUCT.md). Maintainers will find the label flow in [docs/triage.md](docs/triage.md). To find where each area lives across the CLI and board modules, start with the [code map](docs/code-map.md).
