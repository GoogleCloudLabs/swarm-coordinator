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

// AGENT_UNIT: Ratchet baseline, AGENTS.refactor.md, and coordinator.patch.json emitter plugin ("ratchet").
package emitters

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/registry"
)

// DefaultMaxUnitLines is the default maximum line count for new production files.
const DefaultMaxUnitLines = 300

var _ model.Emitter = RatchetEmitter{}

func init() {
	registry.RegisterEmitter(RatchetEmitter{})
}

// RatchetConfig defines the max_unit_lines_ratchet.json contract consumed by ratchet-check.
type RatchetConfig struct {
	DefaultMaxLines       int            `json:"default_max_lines"`
	GrandfatheredCeilings map[string]int `json:"grandfathered_ceilings"`
}

// CoordinatorPatch holds agent_optimized Swarm Coordinator configuration overrides.
type CoordinatorPatch struct {
	WorkflowProfile      string   `json:"workflow_profile"`
	DeliveryMode         string   `json:"delivery_mode"`
	MaxUnitLines         int      `json:"max_unit_lines"`
	LockedWiringFiles    []string `json:"locked_wiring_files"`
	ProtectedWiringFiles []string `json:"protected_wiring_files"`
}

// RatchetEmitter writes max_unit_lines_ratchet.json, AGENTS.refactor.md, and coordinator.patch.json.
type RatchetEmitter struct{}

// Name returns the canonical format name for the ratchet emitter.
func (RatchetEmitter) Name() string {
	return "ratchet"
}

// Emit materializes the ratchet baseline, AGENTS.refactor.md, and coordinator.patch.json.
func (RatchetEmitter) Emit(plan model.MigrationPlan, outDir string) ([]string, error) {
	root, err := ensureOutDir(outDir)
	if err != nil {
		return nil, err
	}

	ceilings := make(map[string]int, len(plan.RatchetCeilings))
	for k, v := range plan.RatchetCeilings {
		if key := strings.TrimSpace(k); key != "" && v > 0 {
			ceilings[key] = v
		}
	}
	ratchetCfg := RatchetConfig{
		DefaultMaxLines:       DefaultMaxUnitLines,
		GrandfatheredCeilings: ceilings,
	}
	ratchetPath := filepath.Join(root, "max_unit_lines_ratchet.json")
	if err := writeJSONFile(ratchetPath, ratchetCfg); err != nil {
		return nil, err
	}

	locked := sortedUniqueStrings(plan.LockedWiringFiles)
	agentsPath := filepath.Join(root, "AGENTS.refactor.md")
	agentsContent := renderAgentsRefactorMarkdown(plan, ceilings, locked)
	if prev, readErr := os.ReadFile(agentsPath); readErr == nil && strings.Contains(string(prev), graphAgentsHeading) {
		agentsContent = strings.TrimRight(agentsContent, "\n") + "\n\n" + graphAgentsBody
	}
	if err := os.WriteFile(agentsPath, []byte(agentsContent), 0o644); err != nil {
		return nil, fmt.Errorf("write AGENTS.refactor.md: %w", err)
	}

	patch := CoordinatorPatch{
		WorkflowProfile:      "agent_optimized",
		DeliveryMode:         "wave_preview",
		MaxUnitLines:         DefaultMaxUnitLines,
		LockedWiringFiles:    locked,
		ProtectedWiringFiles: slices.Clone(locked),
	}
	patchPath := filepath.Join(root, "coordinator.patch.json")
	if err := writeJSONFile(patchPath, patch); err != nil {
		return nil, err
	}

	written := []string{ratchetPath, agentsPath, patchPath}
	return written, nil
}

func renderAgentsRefactorMarkdown(plan model.MigrationPlan, ceilings map[string]int, locked []string) string {
	var b strings.Builder
	b.WriteString("# AGENTS.refactor.md — Strangler-Fig Refactoring Rules\n\n")
	b.WriteString("This repository is migrating to an **Agent-Optimized** architecture ")
	b.WriteString("(`workflow_profile: \"agent_optimized\"`, `delivery_mode: \"wave_preview\"`).\n\n")
	if plan.RepoRoot != "" {
		fmt.Fprintf(&b, "- **Repository:** `%s`\n", plan.RepoRoot)
	}
	fmt.Fprintf(&b, "- **Default Atomic Unit Cap:** `<= %d` lines for every new production file.\n", DefaultMaxUnitLines)
	fmt.Fprintf(&b, "- **Ratchet Baseline:** `max_unit_lines_ratchet.json` (%d grandfathered files).\n\n", len(ceilings))

	b.WriteString("## Non-Negotiable Ratchet Rules\n\n")
	fmt.Fprintf(&b, "1. Every new production file MUST stay at or under `%d` lines.\n", DefaultMaxUnitLines)
	b.WriteString("2. Grandfathered legacy files listed in `max_unit_lines_ratchet.json` MUST NOT grow past their recorded ceiling.\n")
	b.WriteString("3. Run `agent-refactor ratchet-check <repo> --baseline max_unit_lines_ratchet.json` on every PR and pass `--update` as files shrink.\n\n")

	b.WriteString("## Phased Strangler-Fig Workflow\n\n")
	b.WriteString("- **Phase 0 (`characterization`):** Lock legacy behavior with characterization tests and record ratchet ceilings.\n")
	b.WriteString("- **Phase 1 (`contracts-and-registry`):** Introduce shared contracts and auto-discovery registration seams.\n")
	fmt.Fprintf(&b, "- **Phase 2 (`parallel-leaf-extraction`):** Extract independent `<= %d`-line leaf modules in parallel with disjoint `assigned_files`.\n", DefaultMaxUnitLines)
	fmt.Fprintf(&b, "- **Phase 3 (`slim-facade-and-lock`):** Delegate the monolith through the registry (`<= %d` lines) and lock it as a wiring facade.\n\n", DefaultMaxUnitLines)

	b.WriteString("## Locked Wiring Files\n\n")
	if len(locked) == 0 {
		b.WriteString("- None\n")
	} else {
		for _, f := range locked {
			fmt.Fprintf(&b, "- `%s`\n", f)
		}
	}

	if len(ceilings) > 0 {
		keys := make([]string, 0, len(ceilings))
		for k := range ceilings {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		b.WriteString("\n## Grandfathered Ceilings\n\n")
		for _, k := range keys {
			fmt.Fprintf(&b, "- `%s`: %d lines\n", k, ceilings[k])
		}
	}
	return b.String()
}
