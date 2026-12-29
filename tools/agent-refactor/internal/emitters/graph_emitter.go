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

// AGENT_UNIT: Turn-1 Semantic Graph emitter plugin (init auto-registered as "graph").
package emitters

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/registry"
)

const (
	graphAgentsHeading = "## Turn-1 Semantic Graph"
	graphAgentsBody    = "## Turn-1 Semantic Graph\n\n" +
		"- Read .agent/graph.json first on Turn 1; run python3 scripts/gen_graph.py before committing.\n" +
		"- Verify graph freshness in CI with `python3 scripts/gen_graph.py --check`.\n" +
		"- Note: a committed generated `.agent/graph.json` conflicts across parallel branches; prefer generating it on demand or regenerating it at merge.\n"
)

var _ model.Emitter = GraphEmitter{}

func init() { registry.RegisterEmitter(GraphEmitter{}) }

// GraphNode represents one source file entry in .agent/graph.json.
type GraphNode struct {
	File            string   `json:"file"`
	AgentUnit       string   `json:"agent_unit"`
	Role            string   `json:"role"`
	Lines           int      `json:"lines"`
	Exports         []string `json:"exports"`
	InternalImports []string `json:"internal_imports"`
	Registrations   []string `json:"registrations"`
	TestFile        string   `json:"test_file"`
}

// SemanticGraph is the schema written to .agent/graph.json.
type SemanticGraph struct {
	SchemaVersion int         `json:"schema_version"`
	Nodes         []GraphNode `json:"nodes"`
}

// GraphEmitter scaffolds scripts/gen_graph.py, initial .agent/graph.json, and AGENTS.refactor.md guidance.
type GraphEmitter struct{}

// Name returns the canonical format name for the Turn-1 Semantic Graph emitter.
func (GraphEmitter) Name() string { return "graph" }

// Emit writes scripts/gen_graph.py, .agent/graph.json, and ensures AGENTS.refactor.md includes Turn-1 guidance.
func (g GraphEmitter) Emit(plan model.MigrationPlan, outDir string) ([]string, error) {
	return g.emitGraph(plan, outDir, false)
}

func (GraphEmitter) emitGraph(plan model.MigrationPlan, outDir string, compact bool) ([]string, error) {
	root, err := ensureOutDir(outDir)
	if err != nil {
		return nil, err
	}
	scriptsDir := filepath.Join(root, "scripts")
	if err := os.MkdirAll(scriptsDir, 0o755); err != nil {
		return nil, fmt.Errorf("create scripts dir: %w", err)
	}
	scriptPath := filepath.Join(scriptsDir, "gen_graph.py")
	if err := os.WriteFile(scriptPath, []byte(renderGraphScript()), 0o755); err != nil {
		return nil, fmt.Errorf("write scripts/gen_graph.py: %w", err)
	}
	if err := os.Chmod(scriptPath, 0o755); err != nil {
		return nil, fmt.Errorf("chmod scripts/gen_graph.py: %w", err)
	}
	if err := os.MkdirAll(filepath.Join(root, ".agent"), 0o755); err != nil {
		return nil, fmt.Errorf("create .agent dir: %w", err)
	}
	graphPath := filepath.Join(root, ".agent", "graph.json")
	pyArgs := []string{scriptPath, "--root", root, "--out", graphPath}
	if compact {
		pyArgs = append(pyArgs, "--compact")
	}
	if !sameDir(root, resolveGraphRepoRoot(plan)) || exec.Command("python3", pyArgs...).Run() != nil {
		graph := buildInitialGraph(plan)
		if compact {
			if err := writeCompactGraphJSON(graphPath, graph); err != nil {
				return nil, err
			}
		} else if err := writeGraphJSON(graphPath, graph); err != nil {
			return nil, err
		}
	}
	agentsPath := filepath.Join(root, "AGENTS.refactor.md")
	if err := upsertGraphAgentsSection(agentsPath); err != nil {
		return nil, err
	}
	written := []string{scriptPath, graphPath, agentsPath}
	return written, nil
}

func writeGraphJSON(path string, v any) error {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(v); err != nil {
		return fmt.Errorf("marshal %s: %w", filepath.Base(path), err)
	}
	if err := os.WriteFile(path, buf.Bytes(), 0o644); err != nil {
		return fmt.Errorf("write %s: %w", path, err)
	}
	return nil
}

func sameDir(a, b string) bool {
	if strings.TrimSpace(a) == "" || strings.TrimSpace(b) == "" {
		return false
	}
	absA, errA := filepath.Abs(a)
	absB, errB := filepath.Abs(b)
	if errA != nil || errB != nil {
		return false
	}
	if ev, err := filepath.EvalSymlinks(absA); err == nil {
		absA = ev
	}
	if ev, err := filepath.EvalSymlinks(absB); err == nil {
		absB = ev
	}
	return filepath.Clean(absA) == filepath.Clean(absB)
}

func upsertGraphAgentsSection(agentsPath string) error {
	existing, err := os.ReadFile(agentsPath)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("read AGENTS.refactor.md: %w", err)
		}
		return os.WriteFile(agentsPath, []byte("# AGENTS.refactor.md — Turn-1 Semantic Graph\n\n"+graphAgentsBody), 0o644)
	}
	if strings.Contains(string(existing), graphAgentsHeading) {
		return nil
	}
	trimmed := strings.TrimRight(string(existing), "\n")
	updated := graphAgentsBody
	if trimmed != "" {
		updated = trimmed + "\n\n" + graphAgentsBody
	}
	return os.WriteFile(agentsPath, []byte(updated), 0o644)
}

func readGoModulePath(repoRoot string) string {
	raw, err := os.ReadFile(filepath.Join(strings.TrimSpace(repoRoot), "go.mod"))
	if strings.TrimSpace(repoRoot) == "" || err != nil {
		return ""
	}
	for _, line := range strings.Split(string(raw), "\n") {
		if f := strings.Fields(line); len(f) >= 2 && f[0] == "module" {
			return strings.Trim(f[1], "\"")
		}
	}
	return ""
}
