# AGENTS.md — Agent-Optimized Repository Rules (`agent-refactor`)

This repository is built using the **Agent-Optimized** architecture (`workflow_profile: "agent_optimized"`, `delivery_mode: "wave_preview"`).

## Core Invariants

1. **Atomic production files (`<= 150` lines):** Every non-test `.go` file under `cmd/` and `internal/` MUST stay at or under `150` lines (enforced by `./scripts/check.sh`). Split responsibilities into focused helper files rather than growing existing files.
2. **Pure Go 1.23 standard library:** `go.mod` MUST have zero external third-party dependencies.
3. **Auto-discovery registries via `init()` (no central wiring edits):**
   - Language analyzers live in `internal/analyzers/<lang>_analyzer.go` and self-register in `init()` via `registry.RegisterAnalyzer(...)`.
   - Emitters live in `internal/emitters/<kind>_emitter.go` and self-register in `init()` via `registry.RegisterEmitter(...)`.
   - CLI subcommands live in `internal/commands/<cmd>_cmd.go` and self-register in `init()` via `registry.RegisterCommand(...)`.
4. **Locked central wiring files:** Do NOT edit `internal/model/model.go`, `internal/registry/registry.go`, or `cmd/agent-refactor/main.go` unless your ticket explicitly lists them in `ASSIGNED_FILES`.
5. **Fast, deterministic, race-free tests:** Never use `time.Sleep(` in `*_test.go`. All tests run under `go test -race -count=1`.
6. **Clean formatting across Go versions:** Keep `gofmt` clean and avoid ambiguous multi-line composite literals inside multi-value `return` statements (format them with a named local variable instead).

## Local Verification Commands

- Scoped Tier 1 gate (during development): `./scripts/check.sh` (or `./scripts/check.sh ./internal/analyzers/...`)
- Full wave gate (before batch PR): `./scripts/wave_check.sh`
