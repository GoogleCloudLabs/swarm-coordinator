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
	"path/filepath"
	"slices"
	"strings"
	"testing"

	_ "github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/emitters"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/planner"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/registry"
)

func sampleMigrationPlan() model.MigrationPlan {
	return model.MigrationPlan{
		RepoRoot: "/workspace/demo-app",
		Readiness: model.ReadinessReport{
			RepoRoot:        "/workspace/demo-app",
			Score:           62,
			TotalProdFiles:  12,
			TotalProdLines:  1950,
			MedianProdLines: 95.5,
			MaxProdLines:    420,
			FilesOver150:    2,
			FilesOver500:    0,
			Hotspots: []model.HotspotRank{
				{
					RelPath:         "internal/server/monolith.go",
					LineCount:       420,
					CommitsInWindow: 18,
					ImportFanIn:     4,
					ROIScore:        88.4,
					Reasons:         []string{"420 lines (2.8x 150L cap)", "high churn"},
				},
			},
		},
		Tickets: []model.RefactorTicket{
			{
				TicketID:           "RF-001",
				Phase:              0,
				Title:              "Add characterization tests for internal/server/monolith.go",
				Area:               "characterization",
				TargetFile:         "internal/server/monolith.go",
				AssignedFiles:      []string{"internal/server/monolith_characterization_test.go"},
				AcceptanceCriteria: []string{"Lock existing HTTP responses", "Record 420-line ratchet ceiling"},
				BodyMarkdown:       "Phase 0 safety net before extracting handlers.",
			},
			{
				TicketID:           "RF-002",
				Phase:              1,
				Title:              "Extract contracts and registry for internal/server/monolith.go",
				Area:               "contracts-and-registry",
				TargetFile:         "internal/server/monolith.go",
				AssignedFiles:      []string{"internal/server/monolith_contracts.go", "internal/server/monolith_registry.go"},
				DependsOn:          []string{"RF-001"},
				AcceptanceCriteria: []string{"Introduce init() registry", "Keep files <= 150 lines"},
				BodyMarkdown:       "Phase 1 seam establishing auto-registration.",
			},
			{
				TicketID:           "RF-003",
				Phase:              2,
				Title:              "Extract auth leaf module from internal/server/monolith.go",
				Area:               "parallel-leaf-extraction",
				TargetFile:         "internal/server/monolith.go",
				AssignedFiles:      []string{"internal/server/monolith_auth.go", "internal/server/monolith_auth_test.go"},
				DependsOn:          []string{"RF-002"},
				AcceptanceCriteria: []string{"Extract auth handlers <= 150 lines"},
				BodyMarkdown:       "Phase 2 leaf extraction for auth endpoints.",
			},
			{
				TicketID:           "RF-004",
				Phase:              3,
				Title:              "Slim internal/server/monolith.go to facade and lock wiring",
				Area:               "slim-facade-and-lock",
				TargetFile:         "internal/server/monolith.go",
				AssignedFiles:      []string{"internal/server/monolith.go"},
				DependsOn:          []string{"RF-003"},
				AcceptanceCriteria: []string{"Delegate to registry", "Lock wiring file"},
				BodyMarkdown:       "Phase 3 finalization.",
			},
		},
		LockedWiringFiles: []string{"web/app.ts", "internal/server/monolith.go", "web/app.ts"},
		RatchetCeilings: map[string]int{
			"internal/server/monolith.go": 420,
			"web/app.ts":                  280,
		},
	}
}

func requireEmitter(t *testing.T, name string) model.Emitter {
	t.Helper()
	e, ok := registry.EmitterByName(name)
	if !ok {
		t.Fatalf("expected emitter %q to be auto-registered in registry; got %v", name, registry.Emitters())
	}
	if e.Name() != name {
		t.Fatalf("emitter.Name() = %q, want %q", e.Name(), name)
	}
	return e
}

func parseFrontmatter(t *testing.T, content string) (map[string]string, string) {
	t.Helper()
	if !strings.HasPrefix(content, "---\n") {
		t.Fatalf("expected YAML frontmatter starting with ---\\n, got:\n%s", content)
	}
	end := strings.Index(content[4:], "\n---\n")
	if end == -1 {
		t.Fatalf("expected closing ---\\n delimiter in frontmatter, got:\n%s", content)
	}
	fmBlock := content[4 : 4+end]
	body := content[4+end+5:]
	fields := make(map[string]string)
	for _, line := range strings.Split(fmBlock, "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		k, v, ok := strings.Cut(line, ":")
		if !ok {
			t.Fatalf("malformed frontmatter line %q", line)
		}
		fields[strings.TrimSpace(k)] = strings.TrimSpace(v)
	}
	return fields, body
}

func TestAutoDiscoveryRegistersAllEmitters(t *testing.T) {
	got := registry.Emitters()
	for _, want := range []string{"github-json", "markdown", "ratchet"} {
		if !slices.Contains(got, want) {
			t.Errorf("registry.Emitters() = %v, missing %q", got, want)
		}
		e := requireEmitter(t, want)
		if e == nil {
			t.Errorf("registry.EmitterByName(%q) returned nil", want)
		}
	}
}

func TestMarkdownEmitterWritesTicketsAndPlan(t *testing.T) {
	e := requireEmitter(t, "markdown")
	plan := sampleMigrationPlan()
	outDir := t.TempDir()

	written, err := e.Emit(plan, outDir)
	if err != nil {
		t.Fatalf("markdown Emit() error = %v", err)
	}
	if len(written) != len(plan.Tickets)+1 {
		t.Fatalf("written count = %d (%v), want %d (PLAN.md + %d tickets)", len(written), written, len(plan.Tickets)+1, len(plan.Tickets))
	}

	planPath := filepath.Join(outDir, "PLAN.md")
	if !slices.Contains(written, planPath) {
		t.Fatalf("written paths %v missing %q", written, planPath)
	}
	planBytes, err := os.ReadFile(planPath)
	if err != nil {
		t.Fatalf("read PLAN.md: %v", err)
	}
	planText := string(planBytes)
	for _, want := range []string{
		"/workspace/demo-app",
		"62",
		"internal/server/monolith.go",
		"RF-001",
		"RF-002",
		"RF-003",
		"RF-004",
		"tickets/",
		"web/app.ts",
	} {
		if !strings.Contains(planText, want) {
			t.Errorf("PLAN.md missing %q:\n%s", want, planText)
		}
	}

	ticketFiles := make(map[string]string)
	for _, p := range written {
		if p == planPath {
			continue
		}
		rel, err := filepath.Rel(filepath.Join(outDir, "tickets"), p)
		if err != nil || strings.HasPrefix(rel, "..") || filepath.Dir(rel) != "." {
			t.Fatalf("ticket file %q is not directly under <outDir>/tickets/", p)
		}
		if !strings.HasSuffix(rel, ".md") {
			t.Fatalf("ticket file %q missing .md suffix", rel)
		}
		raw, err := os.ReadFile(p)
		if err != nil {
			t.Fatalf("read ticket %q: %v", p, err)
		}
		fm, body := parseFrontmatter(t, string(raw))
		ticketFiles[fm["id"]] = p

		for _, key := range []string{"id", "status", "phase", "area", "depends_on", "assigned_files"} {
			if _, ok := fm[key]; !ok {
				t.Errorf("ticket %q missing frontmatter key %q", rel, key)
			}
		}
		if fm["status"] != "ready" {
			t.Errorf("ticket %q frontmatter status = %q, want %q", rel, fm["status"], "ready")
		}
		if !strings.Contains(body, "## Assigned Files") {
			t.Errorf("ticket %q body missing Assigned Files section:\n%s", rel, body)
		}
		if !strings.Contains(body, "## Acceptance Criteria") {
			t.Errorf("ticket %q body missing Acceptance Criteria section:\n%s", rel, body)
		}
		if !strings.Contains(planText, "tickets/"+rel) {
			t.Errorf("PLAN.md missing link to tickets/%s", rel)
		}
	}

	// Verify specific RF-001 and RF-002 details.
	rf1Raw, err := os.ReadFile(ticketFiles["RF-001"])
	if err != nil {
		t.Fatalf("RF-001 ticket missing from written files %v", ticketFiles)
	}
	fm1, body1 := parseFrontmatter(t, string(rf1Raw))
	if fm1["phase"] != "0" || fm1["area"] != "characterization" {
		t.Errorf("RF-001 frontmatter phase=%q area=%q, want 0 / characterization", fm1["phase"], fm1["area"])
	}
	if !strings.Contains(fm1["assigned_files"], "internal/server/monolith_characterization_test.go") {
		t.Errorf("RF-001 assigned_files = %q, want monolith_characterization_test.go", fm1["assigned_files"])
	}
	if !strings.Contains(body1, "Lock existing HTTP responses") {
		t.Errorf("RF-001 body missing acceptance criterion:\n%s", body1)
	}

	rf2Raw, err := os.ReadFile(ticketFiles["RF-002"])
	if err != nil {
		t.Fatalf("RF-002 ticket missing from written files %v", ticketFiles)
	}
	fm2, body2 := parseFrontmatter(t, string(rf2Raw))
	if fm2["phase"] != "1" || !strings.Contains(fm2["depends_on"], "RF-001") {
		t.Errorf("RF-002 frontmatter phase=%q depends_on=%q, want 1 and RF-001", fm2["phase"], fm2["depends_on"])
	}
	if !strings.Contains(body2, "**Blocked by:**") || !strings.Contains(body2, "RF-001") {
		t.Errorf("RF-002 body missing Swarm Coordinator Blocked by metadata:\n%s", body2)
	}
}

func TestGitHubEmitterWritesIssuePayloads(t *testing.T) {
	e := requireEmitter(t, "github-json")
	plan := sampleMigrationPlan()
	outDir := t.TempDir()

	written, err := e.Emit(plan, outDir)
	if err != nil {
		t.Fatalf("github-json Emit() error = %v", err)
	}
	wantPath := filepath.Join(outDir, "github-issues.json")
	if !slices.Equal(written, []string{wantPath}) {
		t.Fatalf("written = %v, want [%q]", written, wantPath)
	}

	raw, err := os.ReadFile(wantPath)
	if err != nil {
		t.Fatalf("read github-issues.json: %v", err)
	}

	var issues []struct {
		TicketID string   `json:"ticket_id"`
		Phase    int      `json:"phase"`
		Title    string   `json:"title"`
		Labels   []string `json:"labels"`
		Body     string   `json:"body"`
	}
	if err := json.Unmarshal(raw, &issues); err != nil {
		t.Fatalf("unmarshal github-issues.json: %v\nraw:\n%s", err, string(raw))
	}
	if len(issues) != len(plan.Tickets) {
		t.Fatalf("issues len = %d, want %d", len(issues), len(plan.Tickets))
	}

	// Verify RF-002 issue payload fields.
	got := issues[1]
	if got.TicketID != "RF-002" || got.Phase != 1 {
		t.Errorf("issue[1] ticket_id=%q phase=%d, want RF-002 / 1", got.TicketID, got.Phase)
	}
	if !strings.Contains(got.Title, "Extract contracts and registry for internal/server/monolith.go") {
		t.Errorf("issue[1] title = %q", got.Title)
	}
	for _, wantLabel := range []string{"ready", "phase-1", "area:contracts-and-registry"} {
		if !slices.Contains(got.Labels, wantLabel) {
			t.Errorf("issue[1] labels = %v, missing %q", got.Labels, wantLabel)
		}
	}
	for _, wantBody := range []string{
		"Depends on",
		"RF-001",
		"Assigned Files",
		"internal/server/monolith_contracts.go",
		"internal/server/monolith_registry.go",
		"Introduce init() registry",
	} {
		if !strings.Contains(got.Body, wantBody) {
			t.Errorf("issue[1] body missing %q:\n%s", wantBody, got.Body)
		}
	}
}

func TestRatchetEmitterWritesBaselineAgentsAndCoordinatorPatch(t *testing.T) {
	e := requireEmitter(t, "ratchet")
	plan := sampleMigrationPlan()
	outDir := t.TempDir()

	written, err := e.Emit(plan, outDir)
	if err != nil {
		t.Fatalf("ratchet Emit() error = %v", err)
	}
	ratchetPath := filepath.Join(outDir, "max_unit_lines_ratchet.json")
	agentsPath := filepath.Join(outDir, "AGENTS.refactor.md")
	patchPath := filepath.Join(outDir, "coordinator.patch.json")

	for _, want := range []string{ratchetPath, agentsPath, patchPath} {
		if !slices.Contains(written, want) {
			t.Fatalf("written = %v, missing %q", written, want)
		}
	}

	// Verify max_unit_lines_ratchet.json exact wire contract for downstream #9.
	ratchetRaw, err := os.ReadFile(ratchetPath)
	if err != nil {
		t.Fatalf("read max_unit_lines_ratchet.json: %v", err)
	}
	var ratchetMap map[string]json.RawMessage
	if err := json.Unmarshal(ratchetRaw, &ratchetMap); err != nil {
		t.Fatalf("unmarshal ratchet json: %v", err)
	}
	if _, ok := ratchetMap["default_max_lines"]; !ok {
		t.Fatalf("max_unit_lines_ratchet.json missing key default_max_lines: %s", string(ratchetRaw))
	}
	if _, ok := ratchetMap["grandfathered_ceilings"]; !ok {
		t.Fatalf("max_unit_lines_ratchet.json missing key grandfathered_ceilings: %s", string(ratchetRaw))
	}
	var ratchet struct {
		DefaultMaxLines       int            `json:"default_max_lines"`
		GrandfatheredCeilings map[string]int `json:"grandfathered_ceilings"`
	}
	if err := json.Unmarshal(ratchetRaw, &ratchet); err != nil {
		t.Fatalf("unmarshal typed ratchet json: %v", err)
	}
	if ratchet.DefaultMaxLines != 150 {
		t.Errorf("default_max_lines = %d, want 150", ratchet.DefaultMaxLines)
	}
	if ratchet.GrandfatheredCeilings["internal/server/monolith.go"] != 420 || ratchet.GrandfatheredCeilings["web/app.ts"] != 280 {
		t.Errorf("grandfathered_ceilings = %v, want monolith=420 and web/app.ts=280", ratchet.GrandfatheredCeilings)
	}

	// Verify coordinator.patch.json.
	patchRaw, err := os.ReadFile(patchPath)
	if err != nil {
		t.Fatalf("read coordinator.patch.json: %v", err)
	}
	var patch struct {
		WorkflowProfile      string   `json:"workflow_profile"`
		DeliveryMode         string   `json:"delivery_mode"`
		MaxUnitLines         int      `json:"max_unit_lines"`
		LockedWiringFiles    []string `json:"locked_wiring_files"`
		ProtectedWiringFiles []string `json:"protected_wiring_files"`
	}
	if err := json.Unmarshal(patchRaw, &patch); err != nil {
		t.Fatalf("unmarshal coordinator.patch.json: %v", err)
	}
	if patch.WorkflowProfile != "agent_optimized" {
		t.Errorf("workflow_profile = %q, want agent_optimized", patch.WorkflowProfile)
	}
	if patch.DeliveryMode != "wave_preview" {
		t.Errorf("delivery_mode = %q, want wave_preview", patch.DeliveryMode)
	}
	if patch.MaxUnitLines != 150 {
		t.Errorf("max_unit_lines = %d, want 150", patch.MaxUnitLines)
	}
	wantLocked := []string{"internal/server/monolith.go", "web/app.ts"}
	if !slices.Equal(patch.LockedWiringFiles, wantLocked) {
		t.Errorf("locked_wiring_files = %v, want %v", patch.LockedWiringFiles, wantLocked)
	}
	if !slices.Equal(patch.ProtectedWiringFiles, wantLocked) {
		t.Errorf("protected_wiring_files = %v, want %v", patch.ProtectedWiringFiles, wantLocked)
	}

	// Verify AGENTS.refactor.md.
	agentsRaw, err := os.ReadFile(agentsPath)
	if err != nil {
		t.Fatalf("read AGENTS.refactor.md: %v", err)
	}
	agentsText := string(agentsRaw)
	for _, want := range []string{
		"150",
		"max_unit_lines_ratchet.json",
		"ratchet-check",
		"internal/server/monolith.go",
		"web/app.ts",
		"Phase 0",
		"Phase 1",
		"Phase 2",
		"Phase 3",
	} {
		if !strings.Contains(agentsText, want) {
			t.Errorf("AGENTS.refactor.md missing %q:\n%s", want, agentsText)
		}
	}
}

func TestEmittersHandleEmptyPlanAndDeterminism(t *testing.T) {
	emptyPlan := model.MigrationPlan{
		RepoRoot: "/workspace/clean",
		Readiness: model.ReadinessReport{
			RepoRoot: "/workspace/clean",
			Score:    100,
		},
	}

	// Empty plan checks.
	outEmpty := t.TempDir()
	md := requireEmitter(t, "markdown")
	gh := requireEmitter(t, "github-json")
	rt := requireEmitter(t, "ratchet")

	if _, err := md.Emit(emptyPlan, outEmpty); err != nil {
		t.Fatalf("markdown Emit(empty) error = %v", err)
	}
	if _, err := gh.Emit(emptyPlan, outEmpty); err != nil {
		t.Fatalf("github-json Emit(empty) error = %v", err)
	}
	if _, err := rt.Emit(emptyPlan, outEmpty); err != nil {
		t.Fatalf("ratchet Emit(empty) error = %v", err)
	}

	ghBytes, err := os.ReadFile(filepath.Join(outEmpty, "github-issues.json"))
	if err != nil {
		t.Fatalf("read empty github-issues.json: %v", err)
	}
	if strings.TrimSpace(string(ghBytes)) != "[]" {
		t.Errorf("empty github-issues.json = %q, want []", string(ghBytes))
	}

	ratchetBytes, err := os.ReadFile(filepath.Join(outEmpty, "max_unit_lines_ratchet.json"))
	if err != nil {
		t.Fatalf("read empty max_unit_lines_ratchet.json: %v", err)
	}
	if strings.Contains(string(ratchetBytes), "null") {
		t.Errorf("empty max_unit_lines_ratchet.json contains null: %s", string(ratchetBytes))
	}

	patchBytes, err := os.ReadFile(filepath.Join(outEmpty, "coordinator.patch.json"))
	if err != nil {
		t.Fatalf("read empty coordinator.patch.json: %v", err)
	}
	if strings.Contains(string(patchBytes), "null") {
		t.Errorf("empty coordinator.patch.json contains null: %s", string(patchBytes))
	}

	// Byte-for-byte determinism and non-mutation check across all three emitters.
	plan := sampleMigrationPlan()
	origLocked := slices.Clone(plan.LockedWiringFiles)
	dirA, dirB := t.TempDir(), t.TempDir()

	for _, e := range []model.Emitter{md, gh, rt} {
		filesA, err := e.Emit(plan, dirA)
		if err != nil {
			t.Fatalf("%s Emit(dirA) error = %v", e.Name(), err)
		}
		filesB, err := e.Emit(plan, dirB)
		if err != nil {
			t.Fatalf("%s Emit(dirB) error = %v", e.Name(), err)
		}
		if len(filesA) != len(filesB) {
			t.Fatalf("%s wrote %d files vs %d files", e.Name(), len(filesA), len(filesB))
		}
		for i := range filesA {
			relA, _ := filepath.Rel(dirA, filesA[i])
			relB, _ := filepath.Rel(dirB, filesB[i])
			if relA != relB {
				t.Errorf("%s relative path mismatch: %q vs %q", e.Name(), relA, relB)
			}
			bA, err := os.ReadFile(filesA[i])
			if err != nil {
				t.Fatalf("read %q: %v", filesA[i], err)
			}
			bB, err := os.ReadFile(filesB[i])
			if err != nil {
				t.Fatalf("read %q: %v", filesB[i], err)
			}
			if !bytes.Equal(bA, bB) {
				t.Errorf("%s output for %q is non-deterministic", e.Name(), relA)
			}
		}
	}
	if !slices.Equal(plan.LockedWiringFiles, origLocked) {
		t.Errorf("emitters mutated input plan.LockedWiringFiles: got %v, want %v", plan.LockedWiringFiles, origLocked)
	}
}

func TestEmittersPathSafetyAndErrors(t *testing.T) {
	plan := sampleMigrationPlan()
	md := requireEmitter(t, "markdown")
	gh := requireEmitter(t, "github-json")
	rt := requireEmitter(t, "ratchet")

	// Empty or whitespace outDir must fail.
	for _, e := range []model.Emitter{md, gh, rt} {
		for _, badDir := range []string{"", "   "} {
			if _, err := e.Emit(plan, badDir); err == nil {
				t.Errorf("%s Emit(plan, %q) = nil error, want error", e.Name(), badDir)
			}
		}
	}

	// Regular file path as outDir must fail.
	fileAsDir := filepath.Join(t.TempDir(), "not-a-dir")
	if err := os.WriteFile(fileAsDir, []byte("x"), 0o644); err != nil {
		t.Fatalf("write fileAsDir: %v", err)
	}
	for _, e := range []model.Emitter{md, gh, rt} {
		if _, err := e.Emit(plan, fileAsDir); err == nil {
			t.Errorf("%s Emit(plan, regularFile) = nil error, want error", e.Name())
		}
	}

	// Unsafe ticket IDs, special YAML chars, and colliding slugs must stay inside <outDir>/tickets/.
	unsafePlan := model.MigrationPlan{
		RepoRoot: "/workspace/unsafe",
		Tickets: []model.RefactorTicket{
			{
				TicketID:      "../escape/RF-001",
				Phase:         0,
				Title:         "../../etc/passwd: \"quoted\" title",
				Area:          "characterization",
				TargetFile:    "a.go",
				AssignedFiles: []string{"a_test.go"},
			},
			{
				TicketID:      "../escape/RF-001",
				Phase:         1,
				Title:         "../../etc/passwd: \"quoted\" title",
				Area:          "contracts-and-registry",
				TargetFile:    "a.go",
				AssignedFiles: []string{"a_contracts.go"},
			},
		},
	}
	outDir := t.TempDir()
	written, err := md.Emit(unsafePlan, outDir)
	if err != nil {
		t.Fatalf("markdown Emit(unsafePlan) error = %v", err)
	}
	ticketCount := 0
	seenPaths := make(map[string]bool)
	for _, p := range written {
		if p == filepath.Join(outDir, "PLAN.md") {
			continue
		}
		ticketCount++
		if seenPaths[p] {
			t.Fatalf("duplicate ticket path returned: %q", p)
		}
		seenPaths[p] = true
		rel, err := filepath.Rel(filepath.Join(outDir, "tickets"), p)
		if err != nil || strings.HasPrefix(rel, "..") || filepath.Dir(rel) != "." {
			t.Fatalf("unsafe ticket escaped tickets dir: %q (rel=%q)", p, rel)
		}
		raw, err := os.ReadFile(p)
		if err != nil {
			t.Fatalf("read sanitized ticket %q: %v", p, err)
		}
		fm, _ := parseFrontmatter(t, string(raw))
		if fm["status"] != "ready" {
			t.Errorf("sanitized ticket status = %q, want ready", fm["status"])
		}
	}
	if ticketCount != 2 {
		t.Fatalf("sanitized colliding tickets produced %d files, want 2 distinct files", ticketCount)
	}
}

func TestEmittersIntegrateWithPlannerBuildPlan(t *testing.T) {
	report := model.ReadinessReport{
		RepoRoot:       "/workspace/go-service",
		Score:          58,
		TotalProdFiles: 4,
		TotalProdLines: 620,
		MaxProdLines:   360,
		FilesOver150:   1,
		Files: []model.FileMetrics{
			{
				RelPath:         "internal/api/server.go",
				Language:        "go",
				LineCount:       360,
				CommitsInWindow: 12,
				ImportFanIn:     3,
				Analysis: &model.FileAnalysis{
					RelPath:   "internal/api/server.go",
					Language:  "go",
					LineCount: 360,
					Routes:    []string{"/health", "/users", "/orders"},
				},
			},
		},
	}
	plan, err := planner.BuildPlan(report, 3)
	if err != nil {
		t.Fatalf("planner.BuildPlan() error = %v", err)
	}
	if len(plan.Tickets) == 0 {
		t.Fatal("planner.BuildPlan() returned 0 tickets")
	}

	outDir := t.TempDir()
	for _, name := range []string{"markdown", "github-json", "ratchet"} {
		e := requireEmitter(t, name)
		paths, err := e.Emit(plan, outDir)
		if err != nil {
			t.Fatalf("%s Emit(BuildPlan) error = %v", name, err)
		}
		if len(paths) == 0 {
			t.Fatalf("%s Emit(BuildPlan) returned 0 paths", name)
		}
		for _, p := range paths {
			if _, statErr := os.Stat(p); statErr != nil {
				t.Fatalf("%s reported missing path %q: %v", name, p, statErr)
			}
		}
	}
}
