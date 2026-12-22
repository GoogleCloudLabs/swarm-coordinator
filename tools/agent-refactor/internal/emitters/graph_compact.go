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

// AGENT_UNIT: Compact 1-line-per-node JSON formatter and EmitCompact entry point for GraphEmitter.
package emitters

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
)

// EmitCompact writes scripts/gen_graph.py, a compact 1-line-per-node .agent/graph.json,
// and ensures AGENTS.refactor.md includes Turn-1 guidance.
func (g GraphEmitter) EmitCompact(plan model.MigrationPlan, outDir string) ([]string, error) {
	return g.emitGraph(plan, outDir, true)
}

func formatCompactGraphJSON(g SemanticGraph) ([]byte, error) {
	if len(g.Nodes) == 0 {
		return []byte(fmt.Sprintf("{\"schema_version\":%d,\"nodes\":[]}\n", g.SchemaVersion)), nil
	}
	var buf bytes.Buffer
	fmt.Fprintf(&buf, "{\"schema_version\":%d,\"nodes\":[\n", g.SchemaVersion)
	for i, node := range g.Nodes {
		var line bytes.Buffer
		enc := json.NewEncoder(&line)
		enc.SetEscapeHTML(false)
		if err := enc.Encode(node); err != nil {
			return nil, fmt.Errorf("marshal graph node %s: %w", node.File, err)
		}
		buf.Write(bytes.TrimSuffix(line.Bytes(), []byte("\n")))
		if i+1 < len(g.Nodes) {
			buf.WriteByte(',')
		}
		buf.WriteByte('\n')
	}
	buf.WriteString("]}\n")
	return buf.Bytes(), nil
}

func writeCompactGraphJSON(path string, g SemanticGraph) error {
	raw, err := formatCompactGraphJSON(g)
	if err != nil {
		return fmt.Errorf("marshal %s: %w", filepath.Base(path), err)
	}
	if err := os.WriteFile(path, raw, 0o644); err != nil {
		return fmt.Errorf("write %s: %w", path, err)
	}
	return nil
}
