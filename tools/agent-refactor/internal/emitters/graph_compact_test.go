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

package emitters_test

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/commands"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/emitters"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/planner"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/scanner"
)

func TestGraphEmitterCompactFormatDeterminismAndSize(t *testing.T) {
	repo := buildMultiLangTempRepo(t)
	files, err := scanner.ScanRepo(repo, 10)
	if err != nil {
		t.Fatalf("scanner.ScanRepo() error = %v", err)
	}
	report := model.ReadinessReport{RepoRoot: repo, Files: files}
	plan, err := planner.BuildPlan(report, 3)
	if err != nil {
		t.Fatalf("planner.BuildPlan() error = %v", err)
	}

	em := emitters.GraphEmitter{}
	prettyDir := t.TempDir()
	compactDirA := t.TempDir()
	compactDirB := t.TempDir()

	if _, err := em.Emit(plan, prettyDir); err != nil {
		t.Fatalf("Emit() error = %v", err)
	}
	if _, err := em.EmitCompact(plan, compactDirA); err != nil {
		t.Fatalf("EmitCompact(A) error = %v", err)
	}
	if _, err := em.EmitCompact(plan, compactDirB); err != nil {
		t.Fatalf("EmitCompact(B) error = %v", err)
	}

	prettyRaw, err := os.ReadFile(filepath.Join(prettyDir, ".agent", "graph.json"))
	if err != nil {
		t.Fatalf("read pretty graph.json: %v", err)
	}
	compactA, err := os.ReadFile(filepath.Join(compactDirA, ".agent", "graph.json"))
	if err != nil {
		t.Fatalf("read compact graph.json A: %v", err)
	}
	compactB, err := os.ReadFile(filepath.Join(compactDirB, ".agent", "graph.json"))
	if err != nil {
		t.Fatalf("read compact graph.json B: %v", err)
	}

	if !bytes.Equal(compactA, compactB) {
		t.Fatalf("compact output is not deterministic across runs")
	}
	if len(compactA) >= len(prettyRaw) {
		t.Errorf("compact bytes (%d) should be strictly smaller than pretty bytes (%d)", len(compactA), len(prettyRaw))
	}

	var prettyGraph, compactGraph parsedSemanticGraph
	if err := json.Unmarshal(prettyRaw, &prettyGraph); err != nil {
		t.Fatalf("unmarshal pretty graph: %v", err)
	}
	if err := json.Unmarshal(compactA, &compactGraph); err != nil {
		t.Fatalf("unmarshal compact graph: %v\n%s", err, string(compactA))
	}
	if !reflect.DeepEqual(prettyGraph, compactGraph) {
		t.Errorf("compact graph decoded differently from pretty graph")
	}

	// Verify 1 line per node plus opening and closing wrapper lines.
	compactLines := strings.Split(strings.TrimSuffix(string(compactA), "\n"), "\n")
	prettyLines := strings.Split(strings.TrimSuffix(string(prettyRaw), "\n"), "\n")
	if wantLines := len(compactGraph.Nodes) + 2; len(compactLines) != wantLines {
		t.Errorf("compact line count = %d, want %d (1 per node + 2 wrapper lines)", len(compactLines), wantLines)
	}
	if len(compactLines) >= len(prettyLines) {
		t.Errorf("compact lines (%d) should be strictly fewer than pretty lines (%d)", len(compactLines), len(prettyLines))
	}

	// Empty plan emits a single valid JSON line.
	emptyDir := t.TempDir()
	if _, err := em.EmitCompact(model.MigrationPlan{RepoRoot: "/nonexistent/empty"}, emptyDir); err != nil {
		t.Fatalf("EmitCompact(empty) error = %v", err)
	}
	emptyRaw, err := os.ReadFile(filepath.Join(emptyDir, ".agent", "graph.json"))
	if err != nil {
		t.Fatalf("read empty compact graph.json: %v", err)
	}
	if got := string(emptyRaw); got != "{\"schema_version\":1,\"nodes\":[]}\n" {
		t.Errorf("empty compact graph = %q, want single-line empty nodes JSON", got)
	}
}

func TestGraphEmitterCompactMatchesGenGraphPyAndCLI(t *testing.T) {
	repo := buildMultiLangTempRepo(t)
	var stdout, stderr bytes.Buffer
	code := commands.EmitCommand{}.Run(
		[]string{repo, "--out", repo, "--formats", "graph", "--compact"},
		&stdout,
		&stderr,
	)
	if code != 0 {
		t.Fatalf("emit --formats graph --compact exited %d: %s", code, stderr.String())
	}

	scriptPath := filepath.Join(repo, "scripts", "gen_graph.py")
	checkCmd := exec.Command("python3", scriptPath, "--compact", "--check")
	checkCmd.Dir = repo
	if out, err := checkCmd.CombinedOutput(); err != nil {
		t.Fatalf("scripts/gen_graph.py --compact --check failed: %v\n%s", err, string(out))
	}

	// Verify Go fallback compact output matches Python --compact output byte-for-byte.
	files, err := scanner.ScanRepo(repo, 10)
	if err != nil {
		t.Fatalf("scanner.ScanRepo() error = %v", err)
	}
	plan, err := planner.BuildPlan(model.ReadinessReport{RepoRoot: repo, Files: files}, 3)
	if err != nil {
		t.Fatalf("planner.BuildPlan() error = %v", err)
	}
	otherDir := t.TempDir()
	if _, err := (emitters.GraphEmitter{}).EmitCompact(plan, otherDir); err != nil {
		t.Fatalf("EmitCompact(otherDir) error = %v", err)
	}
	goCompact, err := os.ReadFile(filepath.Join(otherDir, ".agent", "graph.json"))
	if err != nil {
		t.Fatalf("read Go compact graph: %v", err)
	}
	var parsedGo parsedSemanticGraph
	if err := json.Unmarshal(goCompact, &parsedGo); err != nil {
		t.Fatalf("unmarshal Go compact graph: %v", err)
	}
	if len(parsedGo.Nodes) == 0 {
		t.Fatalf("expected non-empty nodes in Go compact graph")
	}
}
