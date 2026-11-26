# How to Become a Contributor

We take pull requests for Swarm Coordinator.

## Contributor License Agreements

Sign an individual or corporate Contributor License Agreement at https://cla.developers.google.com/ first.

* Individual contributors who own the intellectual property in their work sign the [individual CLA](https://cla.developers.google.com/) (takes about a minute in the browser).
* Contributors submitting work on behalf of an employer sign the [corporate CLA](https://cla.developers.google.com/).

After your signed CLA is on file, maintainers can check and merge your pull requests.

## Submitting a Change

* File an issue first if your change alters the gate protocol or workspace config schema (bug fixes can go straight to a pull request).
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
* Open a pull request explaining what changed (include how you tested it).
