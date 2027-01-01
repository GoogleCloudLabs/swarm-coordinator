# PRD: agent-refactor

## Problem

Existing (brownfield) repositories are organized for human browsing: large multi-responsibility files (`1,000`–`3,000+` lines), central router/wiring files touched by every feature, and coarse single-command test suites. When multiple AI coding agents work on these repositories in parallel, they collide on file locks, serialize onto 1–2 lanes, re-read huge files on every edit, and spend rising uncached tokens per ticket.

## Solution

Build a standalone, pure-Go CLI and Antigravity plugin (`agent-refactor`) that converts brownfield repositories into an agent-optimized layout incrementally via a safe strangler-fig plan executed by Swarm Coordinator:

1. **Diagnose (`scan`):** Measure file-size distribution, git churn, co-change coupling, import fan-in, and symbol clusters across Go, Python, TypeScript/JavaScript, and Swift. Leave out generated files (first-50-line markers or Git `linguist-generated`) and report how many were skipped. Produce a 0–100 Agent-Readiness Score and ranked refactoring hotspots.
2. **Plan (`plan`):** Generate a phased, dependency-ordered strangler-fig migration graph:
   - **Phase 0 (Safety Net):** Characterization tests for target hotspots + `max_unit_lines_ratchet.json` baseline.
   - **Phase 1 (Contracts & Seams):** Extract shared types/contracts and introduce an auto-discovery registry so new leaves never edit central wiring files.
   - **Phase 2 (Parallel Leaf Extraction):** Disjoint `<=300`-line extraction tickets with explicit `ASSIGNED_FILES` so Swarm Coordinator can run 4–8 lanes in parallel.
   - **Phase 3 (Slim-Down & Lock):** Reduce the original monolith to a thin locked facade and update `AGENTS.md` + `coordinator.json`.
3. **Emit (`emit`):** Output Swarm Coordinator-ready Markdown tickets, GitHub Issue JSON payloads, ratchet baselines, and starter `AGENTS.refactor.md` / `coordinator.patch.json` files.
4. **Enforce (`ratchet-check`):** Provide a sub-second single-binary CLI gate for CI and `verify-gate` that ignores generated files, blocks growth of grandfathered monoliths, and caps all new production files at `<=300` lines.
5. **Agent Skill & Plugin (`plugin.json` + `skills/agent-refactor/SKILL.md`):** Package the interactive workflow skill and plugin manifest so Antigravity can install and run it directly.

## Non-Goals (Wave 1)

- Automatic in-place AST rewriting of target repos without tests or coordinator review (all code changes flow through Swarm Coordinator's 6-gate pipeline).
- External third-party Go modules (Wave 1 uses Go 1.23 standard library only).
