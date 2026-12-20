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
| Capsule root | <!-- fill in, e.g. units/ (units/<name>/ or units/<domain>/<name>/) --> |
| Test roots | <!-- fill in, e.g. tests/ and co-located tests in units/ --> |
| Semantic graph index | <!-- fill in, e.g. .agent/graph.json (or .agent/graph.index.json + .agent/graphs/<domain>.json for >500 units) --> |
| Entry points | <!-- fill in: main programs, servers, CLIs --> |
| Code map | <!-- fill in, e.g. docs/code-map.md --> |
| Protected wiring files | <!-- fill in: the same paths as protected_wiring_files in .agents/coordinator/coordinator.json --> |
| Capsule test command | <!-- fill in: optional capsule_test_cmd from .agents/coordinator/coordinator.json --> |
| Local check command | <!-- fill in: the gate_command from .agents/coordinator/coordinator.json --> |

## Unit rules

These match the agent-optimized settings in `.agents/coordinator/coordinator.json`, and
`verify-gate` checks them on every branch.

- Every new production source file starts with an `AGENT_UNIT:` header on line 1 (line 2
  after a `#!` line), as a comment that says in one line what the unit owns, for example
  `# AGENT_UNIT: parses widget order files`.
- Keep each production file under `max_unit_lines` lines. Split a file before it grows past
  the cap.
- Do not add central re-export barrel files (`index.ts`, `index.tsx`, or root/non-leaf
  `__init__.py` barrels). Import from the module that defines the name; during brownfield
  decomposition, small `<=150L` strangler-fig facades and Python leaf subpackage `__init__.py`
  direct-sibling re-exports are allowed.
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
