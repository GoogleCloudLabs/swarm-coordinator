// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

// AGENT_UNIT: Deterministic .agents/refactor/CAPSULES.md renderer for co-located atomic capsules.
package emitters

import (
	"fmt"
	"slices"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
)

func renderCapsulesMarkdown(plan model.MigrationPlan, langs []string) string {
	active := effectiveCapsuleLanguages(langs)
	locked := sortedUniqueStrings(plan.LockedWiringFiles)

	var b strings.Builder
	b.WriteString("# CAPSULES.md — Co-Located Atomic Capsules (Arm H / Arm I)\n\n")
	b.WriteString("New features and extracted domains land as self-contained atomic capsules so parallel agents work without central-wiring merge conflicts.\n\n")

	if plan.RepoRoot != "" {
		fmt.Fprintf(&b, "- **Repository:** `%s`\n", plan.RepoRoot)
	}
	if len(langs) > 0 {
		fmt.Fprintf(&b, "- **Detected Primary Language(s):** %s\n", strings.Join(langs, ", "))
	} else {
		b.WriteString("- **Detected Primary Language(s):** multi-language (default conventions)\n")
	}
	fmt.Fprintf(&b, "- **Atomic Unit Size Cap:** `<= %d` lines per production file.\n", DefaultMaxUnitLines)
	b.WriteString("- **Hermetic Capsule Runner:** `./scripts/test_capsule.sh <capsule-name>`\n")
	if slices.Contains(langs, "go") {
		b.WriteString("- **Go Auto-Import Generator:** `./scripts/gen_capsule_imports.sh` -> `units/capsules_gen.go`\n")
	}

	b.WriteString("\n## Co-Located Capsule Directory Conventions\n\n")
	for _, lang := range active {
		writeCapsuleConvention(&b, lang)
	}

	b.WriteString("\n## Atomic Capsule Rules\n\n")
	fmt.Fprintf(&b, "1. **One feature, one capsule directory:** Co-locate `spec.md`, production source files (`<= %d` lines each), and co-located tests inside a single capsule folder.\n", DefaultMaxUnitLines)
	b.WriteString("2. **Zero edits to central wiring files:** Register new capsules via auto-discovery (Go `init()` + `scripts/gen_capsule_imports.sh`, Python/TS unit discovery, or Swift target registration) instead of editing locked central routers or registries.\n")
	b.WriteString("3. **Hermetic verification first:** Run `./scripts/test_capsule.sh <capsule-name>` to execute only the capsule's co-located tests before running the repository-wide suite.\n")
	if slices.Contains(langs, "go") {
		b.WriteString("4. **Regenerate Go blank imports:** After adding or removing a Go capsule under `units/<name>/`, run `./scripts/gen_capsule_imports.sh` to update `units/capsules_gen.go`.\n")
	}

	b.WriteString("\n## Minimal `spec.md` Template\n\n")
	b.WriteString("```markdown\n")
	b.WriteString("# Capsule: <name>\n\n")
	b.WriteString("## Goal\n")
	b.WriteString("One-sentence summary of the behavior owned by this capsule.\n\n")
	b.WriteString("## Public Interface\n")
	b.WriteString("- Exported contract / registered handler / component entry point.\n\n")
	b.WriteString("## Invariants\n")
	fmt.Fprintf(&b, "- Every production source file stays <= %d lines.\n", DefaultMaxUnitLines)
	b.WriteString("- Zero edits to locked central wiring files.\n\n")
	b.WriteString("## Verification\n")
	b.WriteString("- `./scripts/test_capsule.sh <name>`\n")
	b.WriteString("```\n")

	b.WriteString("\n## Locked Wiring Files (Do Not Edit)\n\n")
	if len(locked) == 0 {
		b.WriteString("- None recorded\n")
	} else {
		for _, f := range locked {
			fmt.Fprintf(&b, "- `%s`\n", f)
		}
	}

	return b.String()
}

func effectiveCapsuleLanguages(langs []string) []string {
	if len(langs) > 0 {
		return langs
	}
	return []string{"go", "python", "typescript", "swift"}
}

func writeCapsuleConvention(b *strings.Builder, lang string) {
	switch lang {
	case "go":
		fmt.Fprintf(b, "- **Go:** `units/<name>/` — contains `spec.md`, `<name>.go` (`<= %dL`, self-registered via `init()`), and co-located `<name>_test.go`. Regenerate `units/capsules_gen.go` with `./scripts/gen_capsule_imports.sh`.\n", DefaultMaxUnitLines)
	case "python":
		fmt.Fprintf(b, "- **Python:** `backend/<pkg>/units/<name>/` — contains `spec.md`, `<name>.py` (`<= %dL`), and co-located `test_<name>.py` discovered without editing central routers.\n", DefaultMaxUnitLines)
	case "typescript":
		fmt.Fprintf(b, "- **TypeScript / JavaScript:** `frontend/src/units/<name>/` — contains `spec.md`, `<name>.ts`/`.tsx` (`<= %dL`), and co-located `<name>.test.ts`/`.tsx`.\n", DefaultMaxUnitLines)
	case "swift":
		fmt.Fprintf(b, "- **Swift:** `Sources/<Target>/Units/<Name>/` — contains `spec.md`, `<Name>.swift` (`<= %dL`), and co-located / target-scoped unit tests run via `swift test --filter <Name>`.\n", DefaultMaxUnitLines)
	}
}

func formatCapsuleDirHints(langs []string) string {
	hintByLang := map[string]string{
		"go":         "units/<name>/",
		"python":     "backend/<pkg>/units/<name>/",
		"typescript": "frontend/src/units/<name>/",
		"swift":      "Sources/<Target>/Units/<Name>/",
	}
	hints := make([]string, 0, len(langs))
	for _, lang := range langs {
		if h, ok := hintByLang[lang]; ok {
			hints = append(hints, h)
		}
	}
	return strings.Join(hints, ", ")
}
