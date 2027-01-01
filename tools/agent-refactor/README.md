# agent-refactor

**Brownfield-to-Agent-Optimized Repository Analyzer, Strangler-Fig Planner, and Backlog Emitter.**

`agent-refactor` is a single-binary Go CLI and Antigravity agent skill plugin that scans any existing Git repository (hosted on `github.com`, `github.example.com`, or local Git remotes), identifies structural bottlenecks that serialize parallel AI coding agents (oversized monoliths, high-churn file-lock hotspots, central wiring files, and coarse test gates), designs a phased strangler-fig migration plan, and emits a ready-to-execute ticket backlog plus line-count ratchet rules for **Swarm Coordinator**.

## Why Go

- **Single static binary:** Runs on macOS, Linux, and any GitHub Actions runner (Python, TypeScript, Go, Swift, Rust, Java repos) with zero `.venv` or runtime version setup.
- **Fast concurrent scanning:** Walks large brownfield repos and mines `git log` churn in milliseconds.
- **Native Go AST + stdlib lexers:** Uses `go/parser` + `go/ast` for Go and lightweight zero-dependency lexers for Python, TypeScript/JavaScript, and Swift.

## Commands

Run via the auto-building launcher shim `scripts/agent-refactor` (which caches `.cache/agent-refactor` and rebuilds automatically when Go sources change):

- `scripts/agent-refactor scan <repo>` — Inspect file sizes, git churn, co-change coupling, import fan-in, and compute a 0–100 Agent-Readiness Score (`--json`, `--commits <N>`). Leaves out generated files (comment markers in the first 50 lines or Git's `linguist-generated` attribute) and reports how many it skipped.
- `scripts/agent-refactor plan <repo>` — Propose a phased strangler-fig decomposition (Phase 0 characterization tests + ratchet, Phase 1 contracts & registries, Phase 2 parallel `<=300L` leaf extractions, Phase 3 monolith slim-down). Leaf ticket counts scale automatically with file size (3 to 12) unless you pass `--max-leaves-per-hotspot <N>`.
- `scripts/agent-refactor emit <repo> --out <dir>` — Generate Swarm Coordinator tickets (`markdown`, `github-json`), `max_unit_lines_ratchet.json` (`ratchet`), `AGENTS.refactor.md` / `coordinator.patch.json`, Turn-1 Semantic Graph (`graph`; pass `--compact` for one-line-per-node JSON), and Co-Located Atomic Capsules (`capsule`).
- `scripts/agent-refactor ratchet-check <repo> --baseline <file>` — Enforce that no existing non-generated file grows past its recorded baseline ceiling while all new production files stay `<=300` lines (`--update` tightens ceilings as files shrink).

## Development

```bash
./scripts/wave_check.sh
```

## License

Licensed under the Apache 2.0 License (`http://www.apache.org/licenses/LICENSE-2.0`).
