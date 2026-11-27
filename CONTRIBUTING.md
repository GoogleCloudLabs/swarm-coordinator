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
* Take screenshots and recordings for the docs from the board's demo mode only, so that no real project data gets into an image. Place PNGs (at most 1,000,000 bytes) and GIFs (at most 3,000,000 bytes) directly in `docs/images/`, with no text, comments, or extra metadata blocks (`python3 scripts/oss_hygiene.py`).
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

Questions go to [Discussions](https://github.com/GoogleCloudLabs/swarm-coordinator/discussions), not to issues. Report a security problem as [SECURITY.md](SECURITY.md) says. Everyone who takes part follows the [Code of Conduct](CODE_OF_CONDUCT.md). Maintainers will find the label flow in [docs/triage.md](docs/triage.md). To find where code lives inside the two largest files, start with the [code map](docs/code-map.md).
