# Repository Review Pitfalls

Record concise, generalizable lessons caught during Gate 2 test audits, Gate 4 adversarial pull request reviews, and Gate 5 human reviews so future workers avoid repeating them.

Keep each bullet grounded in an area prefix (`[area:<name>]`) and state what to check or do instead.

## Architecture and Contracts
- `[area:contracts]` When adding configuration keys or schema fields, update starter templates and contract tests in the same commit rather than leaving defaults implicit.

## Testing and Falsifiability
- `[area:tests]` Assert observable outputs at public entrypoints rather than mocking internal helper methods or recomputing the implementation formula inside the test.
- `[area:tests]` Use synthetic low-entropy test credentials (`0000000000000001` or `test-token-placeholder`) so secret scanners never trip on test fixtures.

## Concurrency and State
- `[area:git]` Once a pull request is open, advance the branch with forward commits or `git merge origin/main` rather than rebasing or force-pushing.
