# How to Become a Contributor

We take pull requests for Swarm Coordinator.

## Contributor License Agreements

Sign an individual or corporate Contributor License Agreement at https://cla.developers.google.com/ first.

* Individual contributors who own the intellectual property in their work sign the [individual CLA](https://cla.developers.google.com/) (takes about a minute in the browser).
* Contributors submitting work on behalf of an employer sign the [corporate CLA](https://cla.developers.google.com/).

After your signed CLA is on file, maintainers can check and merge your pull requests.

## Submitting a Change

* File an issue first for anything beyond a typo or a small docs fix, and wait for a maintainer to mark it ready. The issue forms ask for what a maintainer needs. See [What "ready" means](#what-ready-means) below.
* Enable the repository pre-commit hook in your local clone:
  ```bash
  git config core.hooksPath .githooks
  ```
* Execute the verification script locally:
  ```bash
  ./scripts/check.sh
  ```
* Make sure new source files include the Apache 2.0 header (`python3 scripts/oss_hygiene.py`).
* Take screenshots for the docs from the board's demo mode only, so that no real project data gets into an image.
* Open a pull request that follows the template: a "Closes #N" line naming the ready issue, what changed, how you tested it, and a line confirming you ran the full check.

## What "ready" means

A maintainer marks an issue ready with the label `ready-for-agent` or `ready-for-human`. An issue is ready when:

1. The problem is clear to someone who has not seen it before.
2. It has numbered acceptance checks, and each one can be tested.
3. It has an area label.
4. Every issue that has to be done first is named in a "Blocked by" line.

A check on each pull request fails when the pull request closes no issue, or closes one that is not marked ready. A typo or a small docs fix needs no issue: a maintainer adds the label `no-issue-needed` and the check passes.

If you open a good pull request with no issue, a maintainer files the issue from it and links the two. You do not have to start over.

Questions go to [Discussions](https://github.com/GoogleCloudLabs/swarm-coordinator/discussions), not to issues. Report a security problem as [SECURITY.md](SECURITY.md) says. Everyone who takes part follows the [Code of Conduct](CODE_OF_CONDUCT.md). Maintainers will find the label flow in [docs/triage.md](docs/triage.md).
