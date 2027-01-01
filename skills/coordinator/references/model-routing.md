# Model routing, quota and worker names

Part of the Coordinator skill (`../SKILL.md`). `<SKILL_DIR>` is the folder that holds `SKILL.md`. Read this before you pick a model for a worker or a reviewer, when a quota pool runs low, and before you name a worker.

2. **Dynamic Model Family & Quota Routing (`cross_family_review` ON by default + Operator Override):**
   Inspect live model availability and quota reset windows (`swarm{action: "models", all: true}` or `python3 <SKILL_DIR>/scripts/coord_cli.py models --dev-model <dev_model> --role <test-rev|adv-rev> --json`). Group available models dynamically by **vendor family** and **shared quota pool / reset timestamp** instead of assuming static model names:

   | Role / Ticket Shape | Capability Tier Required | Quota-Constrained / Override Fallback |
   | :--- | :--- | :--- |
   | **Docs / config / nit batch** (1-2 files, low risk) | Mid coding tier (`medium` or fast `high`) | High-capability `flash` tier (never `flash-lite` on code logic) |
   | **Standard vertical feature slice** (3-6 files, API, UI, adapter) | High coding tier (`high` / `pro`) with healthy quota | Alternate family's `high` / `pro` coding tier — **never** downgrade standard feature slices to `flash-lite` |
   | **High-risk invariants** (concurrency, auth, security, schema, data integrity) | Frontier `high` / `max` coding tier | Alternate family's frontier `high` tier |
   | **Test-Expert Reviewer** (`test-rev-<N>`) | Opposite model family from `dev-<N>` (`high` / `pro` tier) when `cross_family_review == true` and quota >= `min_cross_family_quota_pct` (`15%`) | Highest-quota frontier `high` / `pro` pool when operator override (`cross_family_review: false`) or low-quota fallback is active |
   | **Adversarial Reviewer** (`adv-rev-<N>`) | **Tier 1 (multi-vendor host via `swarm` or `coord_cli.py spawn-reviewer`):** Opposite model family from `dev-<N>` at equal or higher capability tier. **Tier 2 (single-vendor host or `cross_family_review: false` override):** Fresh-context `pro` / `inherit` session with strict context isolation | Highest-tier model available (`pro` / `inherit`) in a fresh session — **never** pair `flash` or `flash_lite` against a `pro` or frontier builder |
   | **PR Manager** (`pr-mgr`) & Stall Monitor (`monitor`) | Fast `flash` / operational tier | Standard `pro` operational pool |

   - **Named workstreams for nit and chore lanes:** When a lane has no issue of its own and is only `Part of` a tracker or nit-collector issue, name its workers with one shared slug: `dev-<slug>`, `test-rev-<slug>`, `adv-rev-<slug>` (for example `dev-nit-analyst`). Put the lane title in bold in the developer brief and mention `@dev-<slug>` in gate posts. The board then shows one card for the lane from Gate 1, and links the PR to that card once the lane opens it on its own branch.
   - **15% Cross-Family Reserve & Operator Override (`cross_family_review`):** Cross-family review is **enabled by default** (`"cross_family_review": true`). Never dispatch a new Developer worker onto a model family below `min_cross_family_quota_pct` (`15%` remaining) when `cross_family_review == true`; if an opposite family drops below 15% OR the operator toggles **Cross-Model: OFF** in the board toolbar (`.agents/coordinator/coordinator.local.json`), `coord_cli.py models` automatically allows same-family frontier review so deadline work never stalls.
   - **Native Quota-Bucket Failover (`quota_fallback_models` / `quota_threshold_pct` in `coordinator.local.json`):** Configure optional `"quota_fallback_models": ["claude-sonnet-4", "gemini-2.5-pro", "gpt-4o"]` (model IDs, labels, quota pool names, or vendor families in priority order) and `"quota_threshold_pct": 20` (integer `1..100`; defaults to `min_cross_family_quota_pct` when unset) in `.agents/coordinator/coordinator.local.json`. Run `python3 <SKILL_DIR>/scripts/coord_cli.py models --role <dev|test-rev|adv-rev> --primary-model <model> --json` to detect depleted primary buckets (including shared quota pools) and automatically select the highest-priority healthy fallback bucket without repetitive prompt boilerplate.
   - **Optional 3-Tier Role & Risk Routing (`model_tiers` in `coordinator.json` / `coordinator.local.json`):**
     Configure an optional `"model_tiers"` object with any subset of `"mechanical"`, `"standard"`, and `"frontier"` keys (each accepting a model string or priority list of model IDs, labels, quota pools, or vendor families; omitted keys default to empty lists and preserve existing routing behavior):

     ```json
     {
       "model_tiers": {
         "mechanical": ["gemini-2.5-flash-lite", "gemini-2.5-flash"],
         "standard": ["gemini-2.5-flash", "claude-sonnet-4"],
         "frontier": ["claude-opus-4", "claude-sonnet-4", "gemini-2.5-pro"]
       }
     }
     ```

     Query a role- and risk-aware recommendation with:
     `python3 <SKILL_DIR>/scripts/coord_cli.py models --role <monitor|pr-mgr|test-rev|dev|adv-rev|adv-rerev|adv-rev-wave> [--risk <low|standard|high>] [--dev-model <model>] --json`

     Tier mapping by role and `--risk` (defaults to `standard` when omitted):

     | Role | `--risk low` | `--risk standard` (default) | `--risk high` |
     | :--- | :--- | :--- | :--- |
     | `monitor`, `pr-mgr` | `mechanical` | `mechanical` | `mechanical` |
     | `test-rev` | `standard` | `standard` | `frontier` |
     | `dev` | `standard` | `frontier` | `frontier` |
     | `adv-rev`, `adv-rerev`, `adv-rev-wave` | `frontier` | `frontier` | `frontier` |

     Gate 4 adversarial roles (`adv-rev`, `adv-rerev`, `adv-rev-wave`) always resolve to the `frontier` tier regardless of `--risk` and enforce opposite-family selection against `--dev-model` whenever `cross_family_review` is `true` and a healthy opposite-family frontier model is available.
   - **Selective Pre-Gate Best-of-N (`run_workflow` with `invoke_subagent` fallback):**
     - *Complex architecture, security, or concurrency tickets:* Run `<SKILL_DIR>/scripts/best_of_plan_workflow.py` (`Args={"issue": <N>, "in_flight_files": [...]}`) before spawning `dev-<N>`, or if `run_workflow` is unavailable in the host runtime, dispatch 3 parallel read-only `invoke_subagent` planners (minimal-diff, concurrency/security, and testability lenses) and synthesize `winning_acceptance_criteria` (`AC1..ACk`) plus `final_approved_plan_brief` directly.
     - *Open-ended frontend UX layout tickets:* Run `<SKILL_DIR>/scripts/ui_variants_workflow.py` (`Args={"issue": <N>}`), or if `run_workflow` is unavailable, dispatch an isolated `invoke_subagent` prototype builder to push `?variant=A|B|C` onto throwaway branch `prototype/<N>-variants` (no PR) and let the user pick a layout before TDD.

`joint-rev-w<W>` and `joint-fix-w<W>` are wave roles, not ticket bundles.
Use a numeric suffix for a replacement joint reviewer, such as `joint-rev-w3-2`.
Apply the usual review-tier and quota rules. See the [brief](role-joint-review.md).

**Ticket worker names.** The first number in a ticket worker name is its issue: `dev-129`, `adv-rev-129`. A bundle lists every ticket: `dev-300-301`. For several workers on one issue, add a letter part, never a bare number: `adv-rev-129-a`, `adv-rev-129-r2`. When you use the spawn tool's copy count, end the base name with a letter part, so the made names are `adv-rev-129-x-1` and `adv-rev-129-x-2`. A bare trailing number, as in `adv-rev-129-1`, looks like the bundle name for tickets 129 and 1. The board reads it as a copy number unless ticket 1 is in the pipeline with that worker, but do not rely on that. When you dispatch a bundle, the first line of every brief names all of the bundle's tickets, as `[#300] [#301]`. This holds for each worker on the bundle, reviewers included (`test-rev-300-301`, `adv-rev-300-301`), not only for the developer: until a transition or pull request exists, the brief is the only thing that tells the board the second number is a ticket.
