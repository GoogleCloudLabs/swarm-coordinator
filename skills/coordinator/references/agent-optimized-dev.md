# Agent-optimized development playbook

Part of the Coordinator skill (`../SKILL.md`). `<SKILL_DIR>` is the folder that holds `SKILL.md`. Read this when `workflow_profile` is `"agent_optimized"` in `coord_cli.py info --json` (or when `max_unit_lines`, `forbid_barrel_files`, `require_agent_unit_headers`, `protected_wiring_files`, `semantic_graph_path`, `capsule_test_cmd`, or `code_graph_backend` are set, or `spannercg_present` is `true`).

## 1. Settings and `AGENTS.md`

Initialize a repository with `python3 <SKILL_DIR>/scripts/coord_cli.py init --profile agent-optimized` to apply the default preset in `.agents/coordinator/coordinator.json`:

- `workflow_profile`: `"agent_optimized"`
- `delivery_mode`: `"wave_preview"`
- `review_surface`: `"coordinator_ui"`
- `gate_budget_seconds`: `60` (`gate_budget_mode`: `"fail"`)
- `max_unit_lines`: `300`
- `forbid_barrel_files`: `true`
- `require_agent_unit_headers`: `true`
- `auto_merge`: `false`
- `protected_wiring_files`: repository-specific list of central wiring files or globs
- `semantic_graph_path` (optional extra, default `".agent/graph.json"`): Turn-1 semantic symbol/contract graph auto-detected by `coord_cli.py info --json`; note that a committed generated graph file conflicts across parallel branches, so prefer generating it on demand or regenerating it at merge
- `semantic_graph_check_cmd` (optional, for example `"python3 scripts/gen_graph.py --check"`): freshness command run by `coord_cli.py verify-wave` so waves never merge with a stale graph
- `capsule_test_cmd` (optional extra, for example `"./scripts/test_capsule.sh <name>"`): fast hermetic test command for Gate B/C red-green iterations when using optional `units/` capsules before running full `verify-gate`
- `code_graph_backend`, `spannercg_repo_id`, `spannercg_affected_tests` (all optional): the Tier 3 SpannerCG code graph described in section 4; off unless detected or configured

`init --profile agent-optimized` also creates a starter `AGENTS.md` when none exists. Keep `AGENTS.md` short and up to date with:
1. **Auto-discovery paths:** source roots, test roots, entry points, code map, `protected_wiring_files`, the local check command, and (when used) optional `units/` capsule directories, `capsule_test_cmd`, or a Turn-1 semantic graph index.
2. **Shared runtime state contract:** every shared state store, file, API endpoint, or event stream in the project, who owns writes to it, and how components read it.

## 2. Atomic unit rules & brownfield facades

`coord_cli.py verify-gate` enforces these rules on every branch diff before tests run:

1. **One responsibility per file (`<= max_unit_lines`):** Keep each production source file focused on a single job and at or under `max_unit_lines` lines (default `300`). Split a unit before it grows past the cap instead of packing multiple handlers, models, or views into one file.
2. **`AGENT_UNIT:` header on line 1:** Every new production source file must begin with an `AGENT_UNIT: <one-line summary>` comment on line 1 (or line 2 immediately after a `#!` line), stating in plain words what the unit owns. Update the header if the unit's responsibility changes.
3. **Central barrel files forbidden; leaf facades allowed:** `forbid_barrel_files` blocks central or repo-wide re-export barrels (`index.ts`, `index.tsx`, root-level `pkg/__init__.py` or `src/pkg/__init__.py`, non-leaf `__init__.py` with child subpackages, cross-package or parent-relative imports, and oversized `> max_unit_lines` facades). Import directly from the defining unit file so dependencies stay clear and parallel lanes avoid collisions. During brownfield decomposition, small (`<= max_unit_lines`, default `<= 300L`) **strangler-fig facades** (thin compatibility modules or a leaf `<dir>/__init__.py` replacing a deleted/moved `<dir>.py` monolith) and **Python leaf subpackage `__init__.py` re-exports** (parent has `__init__.py` or inside `units/`, zero child subpackages, direct local sibling relative imports only) are allowed cleanly.
4. **Zero edits to `protected_wiring_files`:** Never edit files listed in `protected_wiring_files` during normal feature or bugfix work. Only a ticket explicitly scoped to central wiring may modify them, and only with Coordinator approval and `--allow-wiring-edit` on `verify-gate`.

## 3. Optional extra: co-located atomic capsules (`units/`) & `capsule_test_cmd`

Ordinary folders under your normal source and test roots are the main layout. Co-located `units/` capsules and `spec.md` files are an **optional extra** for repositories that want strict locality alongside the `max_unit_lines` cap (default `300`):

- **Flat capsule layout (`units/<name>/`):** Keep each feature self-contained in `units/<name>/` with:
  - `spec.md`: concise behavioral contract, inputs/outputs, invariants, and acceptance criteria.
  - Production source file(s), each `<= max_unit_lines` (default `300L`) with an `AGENT_UNIT:` line-1 header (plus an optional `<= max_unit_lines` leaf `__init__.py` re-exporting direct local siblings).
  - Co-located hermetic tests (for example `test_<name>.py`, `<name>.test.ts`, or `<name>_test.go`, matching `test_file_globs`).
- **2-level sharded capsule layout (`units/<domain>/<name>/`):** For large repositories with many capsules, shard by domain under `units/<domain>/<name>/` so directories stay scannable and merge conflicts stay isolated.
- **Fast red-green capsule loop (`capsule_test_cmd`):** When `capsule_test_cmd` is configured (for example `"./scripts/test_capsule.sh <name>"` or `"pytest units/{capsule}"`), `coord_cli.py info --json` surfaces it and `verify-gate --json` reports `touched_capsules`. Run the hermetic capsule command during Gate B and Gate C red-green iterations for sub-second feedback, then run the full `coord_cli.py verify-gate` on committed `HEAD` before opening or updating the PR.

## 4. Optional extra: Turn-1 code graph in three tiers (`.agent/graph.json` to SpannerCG)

Code graphs are **optional extras**, not required for the main layout. Repositories may opt into a code graph so agents orient in one read instead of crawling directories. A committed generated `.agent/graph.json` conflicts across parallel branches; prefer generating it on demand or regenerating it at merge instead of committing per-branch edits:

- **Tier 1, single-file graph (<= 500 units, optional):** Store the graph at `semantic_graph_path` (default `.agent/graph.json`). When present and valid JSON, `coord_cli.py info --json` reports `semantic_graph_present: true` and `semantic_graph_orientation`, and `coord_cli.py spawn-reviewer` automatically injects the Turn-1 orientation instruction into `test-rev-*` and `adv-rev-*` briefs. Include the same Turn-1 instruction in `dev-*` briefs so every worker reads `.agent/graph.json` first on Turn 1.
  - **Compact 1-line-per-node format (`--compact`):** Both `agent-refactor emit <repo> --out <dir> --formats graph --compact` and `python3 scripts/gen_graph.py --compact` write `.agent/graph.json` as valid JSON with one minified node object per line (`{"schema_version":1,"nodes":[`, one node per line, `]}`). Use `python3 scripts/gen_graph.py --compact --check` as `semantic_graph_check_cmd` when compact mode is enabled. Default emission without `--compact` keeps the pretty-printed `.agent/graph.json` format unchanged.
- **Tier 2, sharded graph (> 500 units):** When a repository grows past 500 units, split the graph into two levels:
  - `.agent/graph.index.json`: lightweight top-level domain index listing domains, shard paths, unit counts, and cross-domain contracts (auto-detected when default `.agent/graph.json` is absent, or explicitly configured via `semantic_graph_path`).
  - `.agent/graphs/<domain>.json`: per-domain unit, symbol, and contract shards loaded on demand so Turn-1 context stays compact.
- **Tier 3, SpannerCG over MCP (optional, for very large or multi-repository codebases):** [SpannerCG](https://github.com/cloudspannerecosystem/spannercg) keeps the code graph in a shared index that agents query through MCP tools. This skill needs nothing installed for it, and a repository that does not use it behaves exactly as before.
  - **Settings:** `code_graph_backend` is `"auto"` (default), `"static"`, or `"spannercg"`. With `"auto"`, SpannerCG is active when `spannercg.json` is at the repository root or `spannercg_repo_id` is set. `"static"` never uses it and `"spannercg"` always does. `spannercg_repo_id` (optional) overrides the id read from `spannercg.json`. A setting that cannot be used, or a `spannercg.json` that cannot be read or links outside the repository, is listed in `config_warnings` and does not turn SpannerCG on.
  - **Orientation & MCP vs. CLI tools:** When active, `coord_cli.py info --json` reports `spannercg_present: true`, `spannercg_repo_id`, and `spannercg_orientation`. The orientation is a compact Turn-1 instruction to use the native MCP tools exposed by your SpannerCG server (`spannercg_explore` and `spannercg_list_repos`, plus `spannercg_impact` and `spannercg_callers` when provided by the server). Keep `spannercg_explore` queries targeted and bounded (typically 1 to 2 calls per task) and read the returned source blocks directly instead of repeating broad exploratory calls. When workers already know a specific symbol or changed file set and need narrow, single-purpose lookups, the `spannercg` CLI also exposes `spannercg node <symbol>` (inspect one node), `spannercg impact <symbol>` (downstream dependents of one symbol), and `spannercg affected <files...>` (test files affected by changed files). `coord_cli.py spawn-reviewer` injects `spannercg_orientation` into `test-rev-*` and `adv-rev-*` briefs in place of the static instruction and names the static graph as the fallback when one exists. Put the same instruction in `dev-*` briefs. When SpannerCG is not active, the Tier 1 or Tier 2 instruction is injected as before.
  - **Affected tests (advisory):** Set `spannercg_affected_tests: true` (default `false`) to have `coord_cli.py verify-gate` run `spannercg affected <changed files>` with a 10-second limit when the `spannercg` program is on PATH. The answer is reported under `spannercg_affected` and handed to the gate command in `COORD_AFFECTED_TESTS`, one test file per line. The configured `gate_command` or `scoped_gates` entry still runs and still decides the gate; a gate script may read the variable to order or narrow its own run. A missing program, an error, a timeout, an empty answer, an answer that is not a list of existing repo-relative test files, or a list too long to pass in one variable leaves the variable unset and the gate unchanged.
- **Freshness verification in `verify-wave`:** Configure `semantic_graph_check_cmd` (for example `"python3 scripts/gen_graph.py --check"`) in `.agents/coordinator/coordinator.json`. `coord_cli.py verify-wave` runs it fail-fast before `wave_gate_command` (or standalone when `wave_gate_command` is unset) so waves never merge with a stale graph.

### Choosing a Code Graph Option

All three tiers are optional and can be enabled independently in `coordinator.json`:

- **No graph:** Leave `semantic_graph_path` absent and `code_graph_backend` at `"auto"` (with no `spannercg.json`); workers use standard search and file reads.
- **Static single-file or compact graph (optional):** Generate `.agent/graph.json` (pretty-printed or `--compact` one-line-per-node JSON) on demand or regenerate it at merge (a committed generated file conflicts across parallel branches); set `semantic_graph_check_cmd` if you keep it checked in and verified in `verify-wave`.
- **Sharded static graph:** Commit `.agent/graph.index.json` plus `.agent/graphs/<domain>.json` shards when a single graph file grows too large to read in one turn.
- **SpannerCG (MCP / CLI):** Add `spannercg.json` (or set `code_graph_backend: "spannercg"` and `spannercg_repo_id`) to query a live code graph via MCP or CLI, and optionally enable `spannercg_affected_tests: true` to pass affected test paths to your gate script.

## 5. Self-registering features & auto-discovery

Put each new feature's code, tests, and registration in its own files. Use existing discovery when present and avoid growing a central list when self-registration works. Do not add imports or registration lists to central router, plugin registry, or app shell files. If the repo has no discovery mechanism for an area, note the missing registry in Gate A rather than building one as a side effect of an ordinary ticket.

- **Backend routes, plugins, and variants:** Add a self-contained unit file in the repository's backend auto-discovery directory (for example, `routes/`, `plugins/`, or `variants/`) following its export convention so the loader discovers it automatically.
- **Frontend panels and views:** Add a self-contained unit file in the repository's frontend auto-discovery directory (for example, `panels/` or `views/`) so the UI shell mounts it without central wiring edits.

## 6. Live binding to the shared runtime state contract

Every interactive UI unit (button, form, filter, toggle, panel, or status display) must bind live to the repository's shared runtime state contract documented in `AGENTS.md`:

- Read current state from the contract's live endpoint, store, or CLI-backed state source, and send user actions through the contract's real mutation handler.
- **Never ship disconnected placeholder components:** Do not merge static UI mocks, hardcoded fake arrays, no-op click handlers, or local-only dummy state in place of real shared runtime state.
- If the required backend state or endpoint does not exist yet, build or require it first in the wave rather than landing an unbacked UI stub.

## 7. Role checklist across Gates 1 to 4

- **Coordinator (Gate 1):** Check `coord_cli.py info --json` and `AGENTS.md`. Include `semantic_graph_orientation` in `dev-*`, `test-rev-*`, and `adv-rev-*` briefs when `semantic_graph_present == true`, or `spannercg_orientation` instead when `spannercg_present == true`. Reject any plan that modifies `protected_wiring_files` without an explicit wiring ticket, proposes a new central barrel file, mixes unrelated responsibilities or ignores auto-discovery / capsule directories, or omits live shared runtime state binding for interactive UI units.
- **Developer (Gates A, B, and C):** Read `.agent/graph.json` (or `.agent/graph.index.json`) first on Turn 1 when present, plus `AGENTS.md` and this playbook at Gate A. Declare unit/capsule boundaries (`<= max_unit_lines`, `AGENT_UNIT:` header), auto-discovery paths, and exact live state-contract bindings in your Gate A plan. Use `capsule_test_cmd` for fast red-green loops before confirming full `verify-gate` passes with zero `structural_findings` or `unit_line_findings`.
- **Adversarial Reviewer (Gate 4):** Read `.agent/graph.json` first on Turn 1 when present, then inspect the diff against `AGENTS.md` and these rules. Flag disconnected UI stubs or placeholders, unapproved `protected_wiring_files` edits, central/non-leaf/oversized barrel files (while allowing `<= max_unit_lines` strangler-fig facades and Python leaf subpackage `__init__.py` re-exports), oversized units (`> max_unit_lines`), and missing `AGENT_UNIT:` headers as **blocking defects** (`ORIGIN: PLAN` for Gate 1 scope mistakes, `ORIGIN: CODE_BUG` for Gate 3 implementation defects).
