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
	"slices"
	"strings"
	"testing"

	_ "github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/analyzers"
	_ "github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/emitters"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/planner"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/registry"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/scanner"
)

type parsedGraphNode struct {
	File            string   `json:"file"`
	AgentUnit       string   `json:"agent_unit"`
	Role            string   `json:"role"`
	Lines           int      `json:"lines"`
	Exports         []string `json:"exports"`
	InternalImports []string `json:"internal_imports"`
	Registrations   []string `json:"registrations"`
	TestFile        string   `json:"test_file"`
}

type parsedSemanticGraph struct {
	SchemaVersion int               `json:"schema_version"`
	Nodes         []parsedGraphNode `json:"nodes"`
}

func writeFixtureFile(t *testing.T, root, rel, content string) {
	t.Helper()
	full := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", rel, err)
	}
	if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
		t.Fatalf("write %s: %v", rel, err)
	}
}

func buildMultiLangTempRepo(t *testing.T) string {
	t.Helper()
	repo := t.TempDir()
	writeFixtureFile(t, repo, "go.mod", "module example.com/demo\n\ngo 1.23\n")
	writeFixtureFile(t, repo, "internal/model/model.go", "// AGENT_UNIT: Shared domain types.\npackage model\n\ntype Item struct{}\n")
	writeFixtureFile(t, repo, "internal/emitters/sample.go", strings.Join([]string{
		"// AGENT_UNIT: Sample Go emitter unit.",
		"package emitters",
		"",
		"import (",
		"\t\"fmt\"",
		"\t\"example.com/demo/internal/model\"",
		")",
		"",
		"func init() { registry.RegisterEmitter(SampleEmitter{}) }",
		"",
		"type SampleEmitter struct{ item model.Item }",
		"",
		"func NewSample() string { return fmt.Sprint(\"ok\") }",
		"",
	}, "\n"))
	writeFixtureFile(t, repo, "internal/emitters/sample_test.go", "package emitters\n\nimport \"testing\"\n\nfunc TestSample(t *testing.T) {}\n")

	writeFixtureFile(t, repo, "pkg/__init__.py", "")
	writeFixtureFile(t, repo, "pkg/utils.py", "# AGENT_UNIT: Shared Python helper.\ndef helper():\n    return 1\n")
	writeFixtureFile(t, repo, "pkg/service.py", strings.Join([]string{
		"# AGENT_UNIT: Sample Python service unit.",
		"import os",
		"from pkg.utils import helper",
		"",
		"@app.get(\"/health\")",
		"def serve_health():",
		"    return os.name, helper()",
		"",
		"class ServiceRunner:",
		"    pass",
		"",
		"def _private_helper():",
		"    return None",
		"",
	}, "\n"))
	writeFixtureFile(t, repo, "tests/test_service.py", "def test_health():\n    assert True\n")

	writeFixtureFile(t, repo, "web/store.ts", "// AGENT_UNIT: Shared TS state store.\nexport const state = { ready: true };\n")
	writeFixtureFile(t, repo, "web/panel.ts", strings.Join([]string{
		"// AGENT_UNIT: Sample TypeScript panel unit.",
		"import React from \"react\";",
		"import { state } from \"./store\";",
		"",
		"export const PANEL_ID = \"status\";",
		"export function StatusPanel() { return [React, state]; }",
		"registerPanel(PANEL_ID, StatusPanel);",
		"",
	}, "\n"))
	writeFixtureFile(t, repo, "web/panel.test.ts", "test('panel', () => {});\n")
	writeFixtureFile(t, repo, "web/legacy.js", strings.Join([]string{
		"// AGENT_UNIT: Legacy JS route unit.",
		"const express = require(\"express\");",
		"const { state } = require(\"./store\");",
		"",
		"export function legacyHandler() { return [express, state]; }",
		"router.get(\"/legacy\", legacyHandler);",
		"",
	}, "\n"))
	writeFixtureFile(t, repo, "web/legacy.test.js", "test('legacy', () => {});\n")

	writeFixtureFile(t, repo, "Sources/Core/Core.swift", "// AGENT_UNIT: Shared Swift core types.\npublic struct CoreValue {}\n")
	writeFixtureFile(t, repo, "Sources/App/Plugin.swift", strings.Join([]string{
		"// AGENT_UNIT: Sample Swift plugin unit.",
		"import Foundation",
		"import Core",
		"",
		"public struct DemoPlugin: Registrable {",
		"    public init() {}",
		"}",
		"",
		"public func bootPlugin() -> CoreValue {",
		"    PluginRegistry.register(DemoPlugin())",
		"    return CoreValue()",
		"}",
		"",
	}, "\n"))
	writeFixtureFile(t, repo, "Tests/AppTests/PluginTests.swift", "import XCTest\nfinal class PluginTests: XCTestCase {}\n")

	return repo
}

func graphNodeByFile(t *testing.T, g parsedSemanticGraph, rel string) parsedGraphNode {
	t.Helper()
	for _, n := range g.Nodes {
		if n.File == rel {
			return n
		}
	}
	t.Fatalf("graph missing node for %q (have %d nodes)", rel, len(g.Nodes))
	return parsedGraphNode{}
}

func TestGraphEmitterAutoRegisters(t *testing.T) {
	got := registry.Emitters()
	if !slices.Contains(got, "graph") {
		t.Fatalf("registry.Emitters() = %v, missing %q", got, "graph")
	}
	e := requireEmitter(t, "graph")
	if e == nil {
		t.Fatal("registry.EmitterByName(\"graph\") returned nil")
	}
}

func TestGraphEmitterGeneratesExecutableScriptAndCheckMode(t *testing.T) {
	e := requireEmitter(t, "graph")
	repo := buildMultiLangTempRepo(t)
	plan := model.MigrationPlan{
		RepoRoot:  repo,
		Readiness: model.ReadinessReport{RepoRoot: repo},
	}

	written, err := e.Emit(plan, repo)
	if err != nil {
		t.Fatalf("graph Emit() error = %v", err)
	}

	scriptPath := filepath.Join(repo, "scripts", "gen_graph.py")
	if !slices.Contains(written, scriptPath) {
		t.Fatalf("written = %v, missing %q", written, scriptPath)
	}
	info, err := os.Stat(scriptPath)
	if err != nil {
		t.Fatalf("stat scripts/gen_graph.py: %v", err)
	}
	if info.Mode()&0o111 == 0 {
		t.Errorf("scripts/gen_graph.py mode = %o, want executable bit set", info.Mode())
	}
	scriptBytes, err := os.ReadFile(scriptPath)
	if err != nil {
		t.Fatalf("read scripts/gen_graph.py: %v", err)
	}
	if !strings.HasPrefix(string(scriptBytes), "#!/usr/bin/env python3\n") {
		t.Errorf("scripts/gen_graph.py missing python3 shebang")
	}

	// Verify valid Python 3 syntax.
	compileCmd := exec.Command("python3", "-m", "py_compile", scriptPath)
	if out, err := compileCmd.CombinedOutput(); err != nil {
		t.Fatalf("python3 -m py_compile failed: %v\n%s", err, string(out))
	}

	// Run generator on the multi-language temp repo.
	genCmd := exec.Command("python3", scriptPath)
	genCmd.Dir = repo
	if out, err := genCmd.CombinedOutput(); err != nil {
		t.Fatalf("python3 scripts/gen_graph.py failed: %v\n%s", err, string(out))
	}

	graphPath := filepath.Join(repo, ".agent", "graph.json")
	rawGraph, err := os.ReadFile(graphPath)
	if err != nil {
		t.Fatalf("read generated .agent/graph.json: %v", err)
	}
	if strings.Contains(string(rawGraph), "null") {
		t.Errorf("generated .agent/graph.json must not contain null:\n%s", string(rawGraph))
	}
	var graph parsedSemanticGraph
	if err := json.Unmarshal(rawGraph, &graph); err != nil {
		t.Fatalf("unmarshal .agent/graph.json: %v\n%s", err, string(rawGraph))
	}
	if graph.SchemaVersion != 1 {
		t.Errorf("schema_version = %d, want 1", graph.SchemaVersion)
	}

	// Verify Go node extraction.
	goNode := graphNodeByFile(t, graph, "internal/emitters/sample.go")
	if goNode.AgentUnit != "Sample Go emitter unit." {
		t.Errorf("go agent_unit = %q, want %q", goNode.AgentUnit, "Sample Go emitter unit.")
	}
	if goNode.Role == "" || goNode.Lines != 13 {
		t.Errorf("go role=%q lines=%d, want non-empty role and lines=13", goNode.Role, goNode.Lines)
	}
	for _, wantExp := range []string{"NewSample", "SampleEmitter"} {
		if !slices.Contains(goNode.Exports, wantExp) {
			t.Errorf("go exports = %v, missing %q", goNode.Exports, wantExp)
		}
	}
	if !slices.Contains(goNode.InternalImports, "example.com/demo/internal/model") {
		t.Errorf("go internal_imports = %v, missing internal/model import", goNode.InternalImports)
	}
	if slices.Contains(goNode.InternalImports, "fmt") {
		t.Errorf("go internal_imports = %v, must exclude stdlib fmt", goNode.InternalImports)
	}
	if len(goNode.Registrations) == 0 {
		t.Errorf("go registrations empty, want registry.RegisterEmitter")
	}
	if goNode.TestFile != "internal/emitters/sample_test.go" {
		t.Errorf("go test_file = %q, want internal/emitters/sample_test.go", goNode.TestFile)
	}

	// Verify Python node extraction.
	pyNode := graphNodeByFile(t, graph, "pkg/service.py")
	if pyNode.AgentUnit != "Sample Python service unit." {
		t.Errorf("py agent_unit = %q, want %q", pyNode.AgentUnit, "Sample Python service unit.")
	}
	if pyNode.Role == "" || pyNode.Lines != 13 {
		t.Errorf("py role=%q lines=%d, want non-empty role and lines=13", pyNode.Role, pyNode.Lines)
	}
	for _, wantExp := range []string{"ServiceRunner", "serve_health"} {
		if !slices.Contains(pyNode.Exports, wantExp) {
			t.Errorf("py exports = %v, missing %q", pyNode.Exports, wantExp)
		}
	}
	if slices.Contains(pyNode.Exports, "_private_helper") {
		t.Errorf("py exports = %v, must exclude _private_helper", pyNode.Exports)
	}
	if !slices.Contains(pyNode.InternalImports, "pkg.utils") {
		t.Errorf("py internal_imports = %v, missing pkg.utils", pyNode.InternalImports)
	}
	if slices.Contains(pyNode.InternalImports, "os") {
		t.Errorf("py internal_imports = %v, must exclude stdlib os", pyNode.InternalImports)
	}
	if len(pyNode.Registrations) == 0 {
		t.Errorf("py registrations empty, want route decorator")
	}
	if pyNode.TestFile != "tests/test_service.py" {
		t.Errorf("py test_file = %q, want tests/test_service.py", pyNode.TestFile)
	}

	// Verify TypeScript node extraction.
	tsNode := graphNodeByFile(t, graph, "web/panel.ts")
	if tsNode.AgentUnit != "Sample TypeScript panel unit." {
		t.Errorf("ts agent_unit = %q, want %q", tsNode.AgentUnit, "Sample TypeScript panel unit.")
	}
	if tsNode.Role == "" || tsNode.Lines != 7 {
		t.Errorf("ts role=%q lines=%d, want non-empty role and lines=7", tsNode.Role, tsNode.Lines)
	}
	for _, wantExp := range []string{"PANEL_ID", "StatusPanel"} {
		if !slices.Contains(tsNode.Exports, wantExp) {
			t.Errorf("ts exports = %v, missing %q", tsNode.Exports, wantExp)
		}
	}
	if !slices.Contains(tsNode.InternalImports, "./store") {
		t.Errorf("ts internal_imports = %v, missing ./store", tsNode.InternalImports)
	}
	if slices.Contains(tsNode.InternalImports, "react") {
		t.Errorf("ts internal_imports = %v, must exclude external react", tsNode.InternalImports)
	}
	if len(tsNode.Registrations) == 0 {
		t.Errorf("ts registrations empty, want registerPanel")
	}
	if tsNode.TestFile != "web/panel.test.ts" {
		t.Errorf("ts test_file = %q, want web/panel.test.ts", tsNode.TestFile)
	}

	// Verify JavaScript node extraction.
	jsNode := graphNodeByFile(t, graph, "web/legacy.js")
	if jsNode.AgentUnit != "Legacy JS route unit." {
		t.Errorf("js agent_unit = %q, want %q", jsNode.AgentUnit, "Legacy JS route unit.")
	}
	if jsNode.Role == "" || jsNode.Lines != 6 {
		t.Errorf("js role=%q lines=%d, want non-empty role and lines=6", jsNode.Role, jsNode.Lines)
	}
	if !slices.Contains(jsNode.Exports, "legacyHandler") {
		t.Errorf("js exports = %v, missing legacyHandler", jsNode.Exports)
	}
	if !slices.Contains(jsNode.InternalImports, "./store") {
		t.Errorf("js internal_imports = %v, missing ./store", jsNode.InternalImports)
	}
	if slices.Contains(jsNode.InternalImports, "express") {
		t.Errorf("js internal_imports = %v, must exclude external express", jsNode.InternalImports)
	}
	if len(jsNode.Registrations) == 0 {
		t.Errorf("js registrations empty, want router.get")
	}
	if jsNode.TestFile != "web/legacy.test.js" {
		t.Errorf("js test_file = %q, want web/legacy.test.js", jsNode.TestFile)
	}

	// Verify Swift node extraction.
	swiftNode := graphNodeByFile(t, graph, "Sources/App/Plugin.swift")
	if swiftNode.AgentUnit != "Sample Swift plugin unit." {
		t.Errorf("swift agent_unit = %q, want %q", swiftNode.AgentUnit, "Sample Swift plugin unit.")
	}
	if swiftNode.Role == "" || swiftNode.Lines != 12 {
		t.Errorf("swift role=%q lines=%d, want non-empty role and lines=12", swiftNode.Role, swiftNode.Lines)
	}
	for _, wantExp := range []string{"DemoPlugin", "bootPlugin"} {
		if !slices.Contains(swiftNode.Exports, wantExp) {
			t.Errorf("swift exports = %v, missing %q", swiftNode.Exports, wantExp)
		}
	}
	if !slices.Contains(swiftNode.InternalImports, "Core") {
		t.Errorf("swift internal_imports = %v, missing Core", swiftNode.InternalImports)
	}
	if slices.Contains(swiftNode.InternalImports, "Foundation") {
		t.Errorf("swift internal_imports = %v, must exclude Foundation", swiftNode.InternalImports)
	}
	if len(swiftNode.Registrations) == 0 {
		t.Errorf("swift registrations empty, want PluginRegistry.register")
	}
	if !strings.EqualFold(swiftNode.TestFile, "Tests/AppTests/PluginTests.swift") {
		t.Errorf("swift test_file = %q, want Tests/AppTests/PluginTests.swift", swiftNode.TestFile)
	}

	// Verify --check passes when graph is fresh.
	checkFresh := exec.Command("python3", scriptPath, "--check")
	checkFresh.Dir = repo
	if out, err := checkFresh.CombinedOutput(); err != nil {
		t.Fatalf("python3 scripts/gen_graph.py --check failed on fresh graph: %v\n%s", err, string(out))
	}

	// Verify --check fails when a source file changes without regenerating.
	samplePath := filepath.Join(repo, "internal", "emitters", "sample.go")
	origSample, err := os.ReadFile(samplePath)
	if err != nil {
		t.Fatalf("read sample.go: %v", err)
	}
	if err := os.WriteFile(samplePath, append(origSample, []byte("\nfunc ExtraExport() {}\n")...), 0o644); err != nil {
		t.Fatalf("edit sample.go: %v", err)
	}
	checkStale := exec.Command("python3", scriptPath, "--check")
	checkStale.Dir = repo
	if out, err := checkStale.CombinedOutput(); err == nil {
		t.Fatalf("python3 scripts/gen_graph.py --check unexpectedly succeeded on stale graph:\n%s", string(out))
	}

	// Verify --check fails when .agent/graph.json is missing.
	if err := os.Remove(graphPath); err != nil {
		t.Fatalf("remove graph.json: %v", err)
	}
	checkMissing := exec.Command("python3", scriptPath, "--check")
	checkMissing.Dir = repo
	if out, err := checkMissing.CombinedOutput(); err == nil {
		t.Fatalf("python3 scripts/gen_graph.py --check unexpectedly succeeded when graph.json missing:\n%s", string(out))
	}

	// Regenerating makes --check pass again.
	regenCmd := exec.Command("python3", scriptPath)
	regenCmd.Dir = repo
	if out, err := regenCmd.CombinedOutput(); err != nil {
		t.Fatalf("regen failed: %v\n%s", err, string(out))
	}
	checkAfterRegen := exec.Command("python3", scriptPath, "--check")
	checkAfterRegen.Dir = repo
	if out, err := checkAfterRegen.CombinedOutput(); err != nil {
		t.Fatalf("--check after regen failed: %v\n%s", err, string(out))
	}
}

func TestGraphEmitterInitialGraphFromPlanAndDeterminism(t *testing.T) {
	e := requireEmitter(t, "graph")
	repo := buildMultiLangTempRepo(t)
	plan := model.MigrationPlan{
		RepoRoot: repo,
		Readiness: model.ReadinessReport{
			RepoRoot: repo,
			Files: []model.FileMetrics{
				{
					RelPath:   "web/panel.ts",
					Language:  "typescript",
					LineCount: 7,
					Analysis: &model.FileAnalysis{
						RelPath:         "web/panel.ts",
						Language:        "typescript",
						LineCount:       7,
						Imports:         []string{"react", "./store"},
						Exports:         []string{"StatusPanel", "PANEL_ID"},
						HasAutoRegister: true,
					},
				},
				{
					RelPath:   "web/panel.test.ts",
					Language:  "typescript",
					LineCount: 1,
					IsTest:    true,
				},
				{
					RelPath:   "internal/emitters/sample.go",
					Language:  "go",
					LineCount: 13,
					Analysis: &model.FileAnalysis{
						RelPath:         "internal/emitters/sample.go",
						Language:        "go",
						LineCount:       13,
						Imports:         []string{"fmt", "example.com/demo/internal/model"},
						Exports:         []string{"SampleEmitter", "NewSample"},
						Routes:          []string{"GET /health"},
						HasAutoRegister: true,
					},
				},
				{
					RelPath:   "internal/emitters/sample_test.go",
					Language:  "go",
					LineCount: 5,
					IsTest:    true,
				},
			},
		},
	}

	outDirA := t.TempDir()
	outDirB := t.TempDir()
	origExports := slices.Clone(plan.Readiness.Files[0].Analysis.Exports)

	writtenA, err := e.Emit(plan, outDirA)
	if err != nil {
		t.Fatalf("Emit(outDirA) error = %v", err)
	}
	writtenB, err := e.Emit(plan, outDirB)
	if err != nil {
		t.Fatalf("Emit(outDirB) error = %v", err)
	}
	if len(writtenA) != len(writtenB) {
		t.Fatalf("written len mismatch: %d vs %d", len(writtenA), len(writtenB))
	}

	graphPathA := filepath.Join(outDirA, ".agent", "graph.json")
	if !slices.Contains(writtenA, graphPathA) {
		t.Fatalf("writtenA = %v, missing %q", writtenA, graphPathA)
	}
	rawA, err := os.ReadFile(graphPathA)
	if err != nil {
		t.Fatalf("read .agent/graph.json: %v", err)
	}
	if strings.Contains(string(rawA), "null") {
		t.Errorf(".agent/graph.json must not contain null values:\n%s", string(rawA))
	}

	var graph parsedSemanticGraph
	if err := json.Unmarshal(rawA, &graph); err != nil {
		t.Fatalf("unmarshal .agent/graph.json: %v", err)
	}
	if graph.SchemaVersion != 1 || len(graph.Nodes) != 4 {
		t.Fatalf("schema_version=%d nodes=%d, want 1 and 4", graph.SchemaVersion, len(graph.Nodes))
	}
	// Nodes must be sorted lexicographically by file path.
	for i := 1; i < len(graph.Nodes); i++ {
		if graph.Nodes[i-1].File > graph.Nodes[i].File {
			t.Errorf("nodes not sorted: %q before %q", graph.Nodes[i-1].File, graph.Nodes[i].File)
		}
	}

	goNode := graphNodeByFile(t, graph, "internal/emitters/sample.go")
	if goNode.AgentUnit != "Sample Go emitter unit." {
		t.Errorf("initial go agent_unit = %q, want %q", goNode.AgentUnit, "Sample Go emitter unit.")
	}
	if goNode.Role == "" || goNode.Lines != 13 {
		t.Errorf("initial go role=%q lines=%d, want non-empty role and lines=13", goNode.Role, goNode.Lines)
	}
	if goNode.TestFile != "internal/emitters/sample_test.go" {
		t.Errorf("initial go test_file = %q, want internal/emitters/sample_test.go", goNode.TestFile)
	}
	if !slices.Contains(goNode.InternalImports, "example.com/demo/internal/model") || slices.Contains(goNode.InternalImports, "fmt") {
		t.Errorf("initial go internal_imports = %v, want internal/model only", goNode.InternalImports)
	}
	if !slices.Equal(goNode.Exports, []string{"NewSample", "SampleEmitter"}) {
		t.Errorf("initial go exports = %v, want [NewSample SampleEmitter]", goNode.Exports)
	}
	if len(goNode.Registrations) == 0 {
		t.Errorf("initial go registrations empty, want auto-register / route signals")
	}

	tsNode := graphNodeByFile(t, graph, "web/panel.ts")
	if tsNode.Role == "" || tsNode.Lines != 7 {
		t.Errorf("initial ts role=%q lines=%d, want non-empty role and lines=7", tsNode.Role, tsNode.Lines)
	}
	if tsNode.TestFile != "web/panel.test.ts" {
		t.Errorf("initial ts test_file = %q, want web/panel.test.ts", tsNode.TestFile)
	}
	if !slices.Equal(tsNode.InternalImports, []string{"./store"}) {
		t.Errorf("initial ts internal_imports = %v, want [./store]", tsNode.InternalImports)
	}

	// Determinism across separate output directories.
	for i := range writtenA {
		bA, err := os.ReadFile(writtenA[i])
		if err != nil {
			t.Fatalf("read %s: %v", writtenA[i], err)
		}
		bB, err := os.ReadFile(writtenB[i])
		if err != nil {
			t.Fatalf("read %s: %v", writtenB[i], err)
		}
		if !bytes.Equal(bA, bB) {
			t.Errorf("non-deterministic output for %s", filepath.Base(writtenA[i]))
		}
	}
	if !slices.Equal(plan.Readiness.Files[0].Analysis.Exports, origExports) {
		t.Errorf("Emit mutated input plan exports: got %v, want %v", plan.Readiness.Files[0].Analysis.Exports, origExports)
	}

	// Empty plan produces valid JSON with empty nodes array and no null.
	emptyOut := t.TempDir()
	emptyPlan := model.MigrationPlan{RepoRoot: "/nonexistent/clean"}
	if _, err := e.Emit(emptyPlan, emptyOut); err != nil {
		t.Fatalf("Emit(emptyPlan) error = %v", err)
	}
	emptyRaw, err := os.ReadFile(filepath.Join(emptyOut, ".agent", "graph.json"))
	if err != nil {
		t.Fatalf("read empty .agent/graph.json: %v", err)
	}
	if strings.Contains(string(emptyRaw), "null") {
		t.Errorf("empty .agent/graph.json contains null:\n%s", string(emptyRaw))
	}
	var emptyGraph parsedSemanticGraph
	if err := json.Unmarshal(emptyRaw, &emptyGraph); err != nil {
		t.Fatalf("unmarshal empty .agent/graph.json: %v", err)
	}
	if emptyGraph.SchemaVersion != 1 || len(emptyGraph.Nodes) != 0 {
		t.Errorf("empty graph schema_version=%d len(nodes)=%d, want 1 and 0", emptyGraph.SchemaVersion, len(emptyGraph.Nodes))
	}
}

func TestGraphEmitterAgentsRefactorSectionIdempotent(t *testing.T) {
	graphEm := requireEmitter(t, "graph")
	ratchetEm := requireEmitter(t, "ratchet")
	plan := sampleMigrationPlan()

	// 1. Standalone run creates AGENTS.refactor.md with Turn-1 Semantic Graph guidance.
	standaloneDir := t.TempDir()
	written, err := graphEm.Emit(plan, standaloneDir)
	if err != nil {
		t.Fatalf("standalone graph Emit() error = %v", err)
	}
	agentsPath := filepath.Join(standaloneDir, "AGENTS.refactor.md")
	if !slices.Contains(written, agentsPath) {
		t.Fatalf("written = %v, missing %q", written, agentsPath)
	}
	raw, err := os.ReadFile(agentsPath)
	if err != nil {
		t.Fatalf("read standalone AGENTS.refactor.md: %v", err)
	}
	text := string(raw)
	for _, want := range []string{
		"## Turn-1 Semantic Graph",
		"Read .agent/graph.json first on Turn 1; run python3 scripts/gen_graph.py before committing",
	} {
		if !strings.Contains(text, want) {
			t.Errorf("standalone AGENTS.refactor.md missing %q:\n%s", want, text)
		}
	}

	// 2. Composed run after ratchet preserves ratchet content and appends Turn-1 section once.
	composedDir := t.TempDir()
	if _, err := ratchetEm.Emit(plan, composedDir); err != nil {
		t.Fatalf("ratchet Emit() error = %v", err)
	}
	if _, err := graphEm.Emit(plan, composedDir); err != nil {
		t.Fatalf("graph Emit() after ratchet error = %v", err)
	}
	composedAgents := filepath.Join(composedDir, "AGENTS.refactor.md")
	firstPass, err := os.ReadFile(composedAgents)
	if err != nil {
		t.Fatalf("read composed AGENTS.refactor.md: %v", err)
	}
	firstText := string(firstPass)
	for _, want := range []string{
		"max_unit_lines_ratchet.json",
		"ratchet-check",
		"## Turn-1 Semantic Graph",
		"Read .agent/graph.json first on Turn 1; run python3 scripts/gen_graph.py before committing",
	} {
		if !strings.Contains(firstText, want) {
			t.Errorf("composed AGENTS.refactor.md missing %q:\n%s", want, firstText)
		}
	}

	// 3. Re-running graph emitter does not duplicate the section.
	if _, err := graphEm.Emit(plan, composedDir); err != nil {
		t.Fatalf("second graph Emit() error = %v", err)
	}
	secondPass, err := os.ReadFile(composedAgents)
	if err != nil {
		t.Fatalf("re-read composed AGENTS.refactor.md: %v", err)
	}
	if strings.Count(string(secondPass), "## Turn-1 Semantic Graph") != 1 {
		t.Errorf("AGENTS.refactor.md duplicated Turn-1 Semantic Graph section:\n%s", string(secondPass))
	}
	if !bytes.Equal(firstPass, secondPass) {
		t.Errorf("repeat graph Emit() modified AGENTS.refactor.md unexpectedly")
	}
}

func TestGraphEmitterErrorsOnInvalidOutDir(t *testing.T) {
	e := requireEmitter(t, "graph")
	plan := sampleMigrationPlan()

	for _, badDir := range []string{"", "   "} {
		if _, err := e.Emit(plan, badDir); err == nil {
			t.Errorf("graph Emit(plan, %q) = nil error, want error", badDir)
		}
	}

	fileAsDir := filepath.Join(t.TempDir(), "not-a-dir")
	if err := os.WriteFile(fileAsDir, []byte("x"), 0o644); err != nil {
		t.Fatalf("write fileAsDir: %v", err)
	}
	if _, err := e.Emit(plan, fileAsDir); err == nil {
		t.Errorf("graph Emit(plan, regularFile) = nil error, want error")
	}
}

func TestGraphEmitterEmitIntoRepoPassesCheckImmediatelyAndMasksStrings(t *testing.T) {
	e := requireEmitter(t, "graph")
	repo := buildMultiLangTempRepo(t)

	// Add tricky fixtures covering B1 (HTML chars in AGENT_UNIT) and B2 (multi-line strings + func Register* decls + TS export type).
	writeFixtureFile(t, repo, "internal/registry/tricky.go", strings.Join([]string{
		"// AGENT_UNIT: Enforce <= 150 & > 0 limits.",
		"package registry",
		"",
		"func RegisterThing(name string) {}",
		"",
		"const fixture = `",
		"type FakeRawType struct{}",
		"func FakeRawExport() {}",
		"mux.HandleFunc(\"/fake\", nil)",
		"`",
		"",
	}, "\n"))
	writeFixtureFile(t, repo, "web/types.ts", strings.Join([]string{
		"// AGENT_UNIT: Exported TS types & templates.",
		"interface TypedExport { id: string; }",
		"const RealExport = 1;",
		"const tpl = `",
		"export function FakeTemplateExport() {}",
		"`;",
		"export { type TypedExport, RealExport };",
		"",
	}, "\n"))
	writeFixtureFile(t, repo, "Sources/App/Multiline.swift", strings.Join([]string{
		"// AGENT_UNIT: Swift multiline string fixture.",
		"let doc = \"\"\"",
		"public func FakeSwiftExport() {}",
		"\"\"\"",
		"public func RealSwiftExport() {}",
		"",
	}, "\n"))

	files, err := scanner.ScanRepo(repo, 10)
	if err != nil {
		t.Fatalf("scanner.ScanRepo() error = %v", err)
	}
	report := model.ReadinessReport{RepoRoot: repo, Files: files}
	plan, err := planner.BuildPlan(report, 3)
	if err != nil {
		t.Fatalf("planner.BuildPlan() error = %v", err)
	}

	// Emit directly into repo and immediately verify --check passes without manual regeneration.
	if _, err := e.Emit(plan, repo); err != nil {
		t.Fatalf("Emit(plan, repo) error = %v", err)
	}
	scriptPath := filepath.Join(repo, "scripts", "gen_graph.py")
	checkCmd := exec.Command("python3", scriptPath, "--check")
	checkCmd.Dir = repo
	if out, err := checkCmd.CombinedOutput(); err != nil {
		t.Fatalf("python3 scripts/gen_graph.py --check failed immediately after Emit: %v\n%s", err, string(out))
	}

	raw, err := os.ReadFile(filepath.Join(repo, ".agent", "graph.json"))
	if err != nil {
		t.Fatalf("read .agent/graph.json: %v", err)
	}
	text := string(raw)
	for _, escaped := range []string{`\u003c`, `\u003e`, `\u0026`} {
		if strings.Contains(text, escaped) {
			t.Errorf(".agent/graph.json contains HTML escape %s", escaped)
		}
	}
	if !strings.Contains(text, "Enforce <= 150 & > 0 limits.") {
		t.Errorf(".agent/graph.json missing unescaped AGENT_UNIT text")
	}

	var graph parsedSemanticGraph
	if err := json.Unmarshal(raw, &graph); err != nil {
		t.Fatalf("unmarshal .agent/graph.json: %v", err)
	}
	_ = graphNodeByFile(t, graph, "scripts/gen_graph.py")

	goTricky := graphNodeByFile(t, graph, "internal/registry/tricky.go")
	if slices.Contains(goTricky.Exports, "FakeRawExport") || slices.Contains(goTricky.Exports, "FakeRawType") {
		t.Errorf("go exports leaked raw-string declarations: %v", goTricky.Exports)
	}
	if len(goTricky.Registrations) != 0 {
		t.Errorf("go registrations leaked func RegisterThing or raw-string HandleFunc: %v", goTricky.Registrations)
	}

	tsTricky := graphNodeByFile(t, graph, "web/types.ts")
	for _, want := range []string{"TypedExport", "RealExport"} {
		if !slices.Contains(tsTricky.Exports, want) {
			t.Errorf("ts exports = %v, missing %q", tsTricky.Exports, want)
		}
	}
	if slices.Contains(tsTricky.Exports, "FakeTemplateExport") {
		t.Errorf("ts exports leaked template literal declaration: %v", tsTricky.Exports)
	}

	swiftTricky := graphNodeByFile(t, graph, "Sources/App/Multiline.swift")
	if !slices.Contains(swiftTricky.Exports, "RealSwiftExport") {
		t.Errorf("swift exports = %v, missing RealSwiftExport", swiftTricky.Exports)
	}
	if slices.Contains(swiftTricky.Exports, "FakeSwiftExport") {
		t.Errorf("swift exports leaked triple-quoted declaration: %v", swiftTricky.Exports)
	}

	// Verify Go fallback writer (outDir != repoRoot, RepoRoot only on Readiness) also preserves unescaped <, >, &.
	outOther := t.TempDir()
	fallbackPlan := model.MigrationPlan{
		Readiness: model.ReadinessReport{
			RepoRoot: repo,
			Files: []model.FileMetrics{
				{RelPath: "internal/registry/tricky.go", Language: "go", LineCount: 10},
			},
		},
	}
	if _, err := e.Emit(fallbackPlan, outOther); err != nil {
		t.Fatalf("Emit(fallbackPlan, outOther) error = %v", err)
	}
	fbRaw, err := os.ReadFile(filepath.Join(outOther, ".agent", "graph.json"))
	if err != nil {
		t.Fatalf("read fallback .agent/graph.json: %v", err)
	}
	if strings.Contains(string(fbRaw), `\u003c`) || !strings.Contains(string(fbRaw), "Enforce <= 150 & > 0 limits.") {
		t.Errorf("fallback .agent/graph.json escaped HTML or missed Readiness.RepoRoot AGENT_UNIT:\n%s", string(fbRaw))
	}
}

func TestRatchetEmitterPreservesGraphAgentsSection(t *testing.T) {
	outDir := t.TempDir()
	plan := model.MigrationPlan{
		RepoRoot:        outDir,
		RatchetCeilings: map[string]int{"legacy.go": 420},
	}
	graphEm, ok := registry.EmitterByName("graph")
	if !ok {
		t.Fatal("graph emitter not registered")
	}
	ratchetEm, ok := registry.EmitterByName("ratchet")
	if !ok {
		t.Fatal("ratchet emitter not registered")
	}
	if _, err := graphEm.Emit(plan, outDir); err != nil {
		t.Fatalf("graph.Emit() error = %v", err)
	}
	if _, err := ratchetEm.Emit(plan, outDir); err != nil {
		t.Fatalf("ratchet.Emit() error = %v", err)
	}
	raw, err := os.ReadFile(filepath.Join(outDir, "AGENTS.refactor.md"))
	if err != nil {
		t.Fatalf("read AGENTS.refactor.md: %v", err)
	}
	text := string(raw)
	if !strings.Contains(text, "## Non-Negotiable Ratchet Rules") {
		t.Errorf("AGENTS.refactor.md missing ratchet rules:\n%s", text)
	}
	if !strings.Contains(text, "## Turn-1 Semantic Graph") {
		t.Errorf("RatchetEmitter overwrote Turn-1 Semantic Graph section:\n%s", text)
	}
}
