# AGENTS.md

Guide for coding agents working in this repository. Fill in every slot marked
`<!-- fill in -->`, and keep this file short: agents read it on every task.

## Project overview

<!-- fill in: one paragraph on what this project does and who uses it. -->

## Auto-discovery paths

Where an agent should look first, so it does not have to crawl the whole tree.

| Slot | Path(s) |
| --- | --- |
| Source roots | <!-- fill in, e.g. src/ --> |
| Test roots | <!-- fill in, e.g. tests/ --> |
| Entry points | <!-- fill in: main programs, servers, CLIs --> |
| Code map | <!-- fill in, e.g. docs/code-map.md --> |
| Protected wiring files | <!-- fill in: the same paths as protected_wiring_files in .agents/coordinator/coordinator.json --> |
| Local check command | <!-- fill in: the gate_command from .agents/coordinator/coordinator.json --> |
| Capsule root (optional) | <!-- optional extra, e.g. units/ (units/<name>/ or units/<domain>/<name>/ with spec.md) --> |
| Capsule test command (optional) | <!-- optional extra: capsule_test_cmd from .agents/coordinator/coordinator.json --> |
| Semantic graph index (optional) | <!-- optional extra, e.g. .agent/graph.json (or .agent/graph.index.json + .agent/graphs/<domain>.json); a committed generated graph conflicts across parallel branches, so generate on demand or regenerate at merge --> |

## Reading

- Find before you open. Search for the names in the ticket, then read the parts you'll change and what calls them.
- In a file over about 200 lines, read the part you need, not the whole file.
- Open one existing test file as a pattern for yours. Read others only if your change breaks them.
- Stop reading when you know what to edit. Don't survey the repository.

## Unit rules

These match the agent-optimized settings in `.agents/coordinator/coordinator.json`, and
`verify-gate` checks them on every branch.

- Every new production source file starts with an `AGENT_UNIT:` header on line 1 (line 2
  after a `#!` line), as a comment that says in one line what the unit owns, for example
  `# AGENT_UNIT: parses widget order files`.
- Keep each production file under `max_unit_lines` lines (default `300`). Split a file before
  it grows past the cap.
- Put tests for a change in a new test file named for that change (edit an existing test file
  only when the change alters what it checks). Keep shared helper code in one existing helper
  file or use distinct names so parallel test files do not collide at compile time. Project
  rules in `AGENTS.md` override this default when set.
- Tests run at the same time as each other. A test that starts a server asks the system for a port (port `0`) and reads back the one it got. Never pick a free port first and use it later. Give each test its own temporary folder and data.
- Do not add central re-export barrel files (`index.ts`, `index.tsx`, or root/non-leaf
  `__init__.py` barrels). Import from the module that defines the name; during brownfield
  decomposition, small `<= max_unit_lines` (default `300L`) strangler-fig facades and Python
  leaf subpackage `__init__.py` direct-sibling re-exports are allowed.
- Do not edit protected wiring files unless the ticket is about that wiring.

## Shared runtime state contract

Coordinator state lives under `.agents/coordinator/runtime/`, which is gitignored. Agents
read it through `coord_cli.py` commands and never edit these files by hand.

| File | Owner | Purpose |
| --- | --- | --- |
| `board.jsonl` | coordinator | Message board history |
| `transitions.jsonl` | `coord_cli.py transition` | Gate events per ticket |
| `gate_receipts.jsonl` | `coord_cli.py verify-gate` | Local check results pinned to a commit |
| `gate_queue.json` | `coord_cli.py verify-gate` | Queue of local check runs across worktrees |
| `wave_receipts.jsonl` | `coord_cli.py verify-wave` | Wave integration check results |

<!-- fill in: any project-specific runtime state (caches, fixtures, local services) and who owns it. -->

## Conventions

<!-- fill in: language versions, formatting and lint commands, commit message style. -->
