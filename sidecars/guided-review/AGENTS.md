# AGENTS.md — Agent-Optimized Repository Rules (`guided-pr-review`)

This repository uses the **Agent-Optimized** architecture (`workflow_profile: "agent_optimized"`, `delivery_mode: "wave_preview"`).

## Core Invariants

1. **Atomic production files (`<= 150` lines):**
   - Every non-test `.go` file under `cmd/` and `internal/` MUST stay `<= 150` lines.
   - Every non-test `.ts`/`.tsx` file under `frontend/src/` MUST stay `<= 150` lines.
   - `reference/wave_review_v2/` is read-only ported reference material and is excluded from the line cap.
2. **Pure Go 1.23 stdlib backend:** `go.mod` MUST have zero external third-party dependencies.
3. **Auto-discovery registries (no central wiring edits):**
   - Go HTTP routes and providers self-register via `init()` in `internal/registry/registry.go`.
   - Frontend UI panels live in `frontend/src/panels/*.panel.tsx` and are auto-discovered via `import.meta.glob`.
4. **Locked central wiring files:** Do NOT edit `internal/model/review_bundle.go`, `internal/registry/registry.go`, `cmd/guided-review/main.go`, or `frontend/src/App.tsx` unless your ticket explicitly lists them in `ASSIGNED_FILES`.
5. **Security & Permissions (Non-Negotiable):**
   - In Hosted mode, NEVER cache or serve private repository diffs across different authenticated users. Every GitHub API call MUST use the calling user's own OAuth session token.
   - Never log OAuth tokens, cookies, or API keys.
6. **Fast, deterministic tests:** Zero `time.Sleep(` in `*_test.go` and zero `setTimeout` sleeps in `*.test.ts(x)`. Assign multi-line Go composite literals to a local variable before multi-value `return` so `gofmt` matches across Go 1.23–1.27.

## Local Verification Commands

- Scoped Tier 1 gate: `./scripts/check.sh`
- Full wave gate: `./scripts/wave_check.sh`
