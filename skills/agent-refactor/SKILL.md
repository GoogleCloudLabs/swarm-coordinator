---
name: agent-refactor
description: Scan a brownfield Git repository, review its Agent-Readiness Score and hotspots, emit a phased strangler-fig refactoring plan with Swarm Coordinator tickets, and enforce line-count ratchet ceilings.
---

# Agent Refactor

Use `agent-refactor` to turn a large, tightly coupled repository into small, independent production files (`<= 300` lines) that multiple coding agents can edit in parallel without file-lock collisions.

Resolve `<PLUGIN_DIR>` to the directory containing this plugin's `plugin.json`. Run all commands through `<PLUGIN_DIR>/tools/agent-refactor/scripts/agent-refactor` (referred to below as `scripts/agent-refactor`). The launcher builds and caches `.cache/agent-refactor` automatically when Go sources change.

## Workflow

### Step 1: Scan the repository

Run the scanner on the target repository to measure file sizes, Git commit churn, import fan-in, and language structure across Go, Python, TypeScript/JavaScript, and Swift. Generated files (marked in the first 50 lines or by Git `linguist-generated`) are left out of `scan`, `plan`, `emit`, and `ratchet-check`:

```sh
scripts/agent-refactor scan <repo>
```

Pass `--json` if you need structured output or `--commits <N>` to adjust the Git history window (default `500`).

### Step 2: Review the Agent-Readiness Score and hotspots with the developer

Before emitting files or changing code, walk the developer through the scan output:

- Report the **Agent-Readiness Score** (`0–100`), total production files, median and maximum file sizes, counts of files over `300` and `500` lines, and generated files left out.
- Review the top ranked hotspots (line count, recent commits, import fan-in, ROI score, and plain-English reasons).
- Confirm which hotspots to include in the migration wave (and whether to adjust `--max-hotspots`, default `5`). You can preview the phased wave breakdown without writing files using `scripts/agent-refactor plan <repo>`.

### Step 3: Emit the refactoring plan and backlog

Generate the Swarm Coordinator backlog, line-count ratchet baseline, and starter configuration files:

```sh
scripts/agent-refactor emit <repo> --out .agents/refactor-plan
```

To also emit the **Level-2 (`H + F`)** artifacts — **Co-Located Atomic Capsules (`H`)** and the **Turn-1 Semantic Graph (`F`)** — include `graph,capsule` in `--formats` (or emit `graph,capsule` directly into `--out <repo>` so the generated scripts run in place):

```sh
scripts/agent-refactor emit <repo> --out .agents/refactor-plan --formats markdown,github-json,ratchet,graph,capsule
```

This writes:

- `.agents/refactor-plan/PLAN.md` — summary of readiness metrics, hotspots, locked wiring files, and the phased wave table.
- `.agents/refactor-plan/tickets/*.md` — local Markdown tickets ordered across four strangler-fig phases:
  - **Phase 0 (`characterization`):** Lock existing behavior with characterization tests and record baseline line ceilings.
  - **Phase 1 (`contracts-and-registry`):** Extract shared interfaces/types and add an auto-discovery registry so new modules register without editing central wiring files.
  - **Phase 2 (`parallel-leaf-extraction`):** Extract independent `<= 300`-line leaf modules in parallel with disjoint `assigned_files`.
  - **Phase 3 (`slim-facade-and-lock`):** Reduce the original monolith to a thin `<= 300`-line facade and lock it as a wiring file.
- `.agents/refactor-plan/github-issues.json` — ready-to-import GitHub issue payloads.
- `.agents/refactor-plan/max_unit_lines_ratchet.json` — baseline line ceilings for grandfathered files plus the `300`-line cap for all new production files.
- `.agents/refactor-plan/AGENTS.refactor.md` and `.agents/refactor-plan/coordinator.patch.json` — starter agent rules and `agent_optimized` Swarm Coordinator settings.
- **Optional extra — Turn-1 Semantic Graph (`graph` format):** `scripts/gen_graph.py`, `.agent/graph.json`, and a **Turn-1 Semantic Graph** section in `AGENTS.refactor.md`. Because a committed generated `.agent/graph.json` conflicts across parallel branches, prefer generating it on demand or regenerating it at merge (or enforce freshness in CI via `python3 scripts/gen_graph.py --check` if committed).
- **Optional extra — Co-Located Atomic Capsules (`capsule` format):** `.agents/refactor/CAPSULES.md` (optional per-language `units/` capsule layout and `spec.md` rules), `scripts/test_capsule.sh` (hermetic single-capsule test runner), and `scripts/gen_capsule_imports.sh` (Go blank-import generator writing `units/capsules_gen.go`).

#### Python Brownfield Defaults

When scanning Python repositories, `plan` and `emit` automatically apply these safeguards:

- **Subpackage decomposition:** Any Python Phase 2 leaf estimated over `300` lines is emitted as a disjoint Python `subpackage` (`<stem>_<slug>/` + `__init__.py`) so every `.py` helper stays `<= 300` lines.
- **Dedicated `tests/unit/` placement:** Repositories with a `tests/unit/` directory or `testpaths = ["tests"]` in `pyproject.toml` place generated Phase 0 and Phase 2 tests in `tests/unit/` instead of under `src/`.
- **Coverage safety:** When `pyproject.toml` measures `src/` coverage without omitting test files, Phase 0 tickets add `omit = ["*/test_*.py", "*_test.py"]` under `[tool.coverage.run]`.
- **Strict `pkgutil.iter_modules` discovery:** Phase 1 and Phase 3 tickets filter `pkgutil.iter_modules` strictly to non-test `<stem>_*` leaf modules/subpackages (excluding `test_*`, `<stem>_contracts`, and `<stem>_registry`).
- **Patch-target tracking:** Existing tests that patch monolith attributes via `monkeypatch.setattr` (or `mock.patch`) are listed automatically in the Phase 3 slim-facade ticket so they are updated when the facade shrinks.

### Step 4: Install `ratchet-check` and hand off to Swarm Coordinator

1. **Verify and install the ratchet gate:** Run the check against the target repository right away to confirm the baseline passes:

   ```sh
   scripts/agent-refactor ratchet-check <repo> --baseline .agents/refactor-plan/max_unit_lines_ratchet.json
   ```

   Wire this command into the repository's local verification script and CI workflow so grandfathered monoliths cannot grow by even one line and every new production file stays at or under `300` lines. As files shrink during migration, run `ratchet-check` with `--update` to tighten ceilings and graduate files under `300` lines. When opting into the optional `graph` or `capsule` formats, also wire `python3 scripts/gen_graph.py --check` into CI (or regenerate `.agent/graph.json` at merge) and run `./scripts/test_capsule.sh <capsule>` during capsule development.

2. **Hand off to Swarm Coordinator:** Merge the settings from `.agents/refactor-plan/coordinator.patch.json` into `.agents/coordinator/coordinator.json`, copy `.agents/refactor-plan/AGENTS.refactor.md` rules into `AGENTS.md`, and load the Phase 0–3 tickets (from `tickets/*.md` or `github-issues.json`) into Swarm Coordinator so agents execute Phase 0 and Phase 1 first, then fan out across the disjoint Phase 2 extraction lanes before completing Phase 3.
