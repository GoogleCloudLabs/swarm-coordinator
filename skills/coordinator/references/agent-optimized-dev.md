# Agent-optimized development playbook

Part of the Coordinator skill (`../SKILL.md`). `<SKILL_DIR>` is the folder that holds `SKILL.md`. Read this when `workflow_profile` is `"agent_optimized"` in `coord_cli.py info --json` (or when `max_unit_lines`, `forbid_barrel_files`, `require_agent_unit_headers`, or `protected_wiring_files` are set).

## 1. Settings and `AGENTS.md`

Initialize a repository with `python3 <SKILL_DIR>/scripts/coord_cli.py init --profile agent-optimized` to apply the default preset in `.agents/coordinator/coordinator.json`:

- `workflow_profile`: `"agent_optimized"`
- `delivery_mode`: `"wave_preview"`
- `review_surface`: `"coordinator_ui"`
- `gate_budget_seconds`: `60` (`gate_budget_mode`: `"fail"`)
- `max_unit_lines`: `150`
- `forbid_barrel_files`: `true`
- `require_agent_unit_headers`: `true`
- `auto_merge`: `false`
- `protected_wiring_files`: repository-specific list of central wiring files or globs

`init --profile agent-optimized` also creates a starter `AGENTS.md` when none exists. Keep `AGENTS.md` short and up to date with:
1. **Auto-discovery paths:** source roots, test roots, entry points, code map, `protected_wiring_files`, and the local check command.
2. **Shared runtime state contract:** every shared state store, file, API endpoint, or event stream in the project, who owns writes to it, and how components read it.

## 2. Atomic unit rules

`coord_cli.py verify-gate` enforces these rules on every branch diff before tests run:

1. **One responsibility per file (`<= max_unit_lines`):** Keep each production source file focused on a single job and at or under `max_unit_lines` lines (default `150`). Split a unit before it grows past the cap instead of packing multiple handlers, models, or views into one file.
2. **`AGENT_UNIT:` header on line 1:** Every new production source file must begin with an `AGENT_UNIT: <one-line summary>` comment on line 1 (or line 2 immediately after a `#!` line), stating in plain words what the unit owns. Update the header if the unit's responsibility changes.
3. **Zero barrel files:** Never create re-export barrel files (`index.ts`, `index.tsx`, or an `__init__.py` that imports symbols or defines `__all__`). Import directly from the defining unit file so dependencies stay clear and parallel lanes avoid collisions.
4. **Zero edits to `protected_wiring_files`:** Never edit files listed in `protected_wiring_files` during normal feature or bugfix work. Only a ticket explicitly scoped to central wiring may modify them, and only with Coordinator approval and `--allow-wiring-edit` on `verify-gate`.

## 3. Auto-discovery registration

Do not add imports or registration lists to central router, plugin registry, or app shell files. Register new capabilities through the auto-discovery directories listed in `AGENTS.md`:

- **Backend routes, plugins, and variants:** Add a self-contained unit file in the repository's backend auto-discovery directory (for example, `routes/`, `plugins/`, or `variants/`) following its export convention so the loader discovers it automatically.
- **Frontend panels and views:** Add a self-contained unit file in the repository's frontend auto-discovery directory (for example, `panels/` or `views/`) so the UI shell mounts it without central wiring edits.

## 4. Live binding to the shared runtime state contract

Every interactive UI unit (button, form, filter, toggle, panel, or status display) must bind live to the repository's shared runtime state contract documented in `AGENTS.md`:

- Read current state from the contract's live endpoint, store, or CLI-backed state source, and send user actions through the contract's real mutation handler.
- **Never ship disconnected placeholder components:** Do not merge static UI mocks, hardcoded fake arrays, no-op click handlers, or local-only dummy state in place of real shared runtime state.
- If the required backend state or endpoint does not exist yet, build or require it first in the wave rather than landing an unbacked UI stub.

## 5. Role checklist across Gates 1 to 4

- **Coordinator (Gate 1):** Check `coord_cli.py info --json` and `AGENTS.md`. Reject any plan that modifies `protected_wiring_files` without an explicit wiring ticket, proposes a new barrel file, mixes unrelated responsibilities or ignores auto-discovery directories, or omits live shared runtime state binding for interactive UI units.
- **Developer (Gates A and C):** Read `AGENTS.md` and this playbook at Gate A. Declare unit boundaries (`<= max_unit_lines`, `AGENT_UNIT:` header), auto-discovery paths, and exact live state-contract bindings in your Gate A plan. Confirm `verify-gate` passes with zero `structural_findings` or `unit_line_findings`.
- **Adversarial Reviewer (Gate 4):** Inspect the diff against `AGENTS.md` and these rules. Flag disconnected UI stubs or placeholders, unapproved `protected_wiring_files` edits, new barrel files, oversized units (`> max_unit_lines`), and missing `AGENT_UNIT:` headers as **blocking defects** (`ORIGIN: PLAN` for Gate 1 scope mistakes, `ORIGIN: CODE_BUG` for Gate 3 implementation defects).
