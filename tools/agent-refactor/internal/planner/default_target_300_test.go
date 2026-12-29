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

package planner_test

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/planner"
)

func TestDefaultTarget300ScoringAndHotspots(t *testing.T) {
	if planner.DefaultTargetLines != 300 {
		t.Fatalf("DefaultTargetLines = %d, want 300", planner.DefaultTargetLines)
	}

	files := []model.FileMetrics{
		{RelPath: "pkg/under.go", Language: "go", LineCount: 220, CommitsInWindow: 5},
		{RelPath: "pkg/exact.go", Language: "go", LineCount: 300, CommitsInWindow: 8},
		{RelPath: "pkg/over.go", Language: "go", LineCount: 301, CommitsInWindow: 3},
		{RelPath: "pkg/huge.go", Language: "go", LineCount: 600, CommitsInWindow: 6},
	}

	rep := planner.ScoreRepository("/demo", files, 0)

	// Verify wire JSON exposes files_over_300 and drops files_over_150.
	raw, err := json.Marshal(rep)
	if err != nil {
		t.Fatalf("marshal ReadinessReport: %v", err)
	}
	var fields map[string]any
	if err := json.Unmarshal(raw, &fields); err != nil {
		t.Fatalf("unmarshal ReadinessReport map: %v", err)
	}
	if _, hasOld := fields["files_over_150"]; hasOld {
		t.Errorf("ReadinessReport JSON must not contain files_over_150: %s", string(raw))
	}
	gotOver300, ok := fields["files_over_300"].(float64)
	if !ok || int(gotOver300) != 2 {
		t.Errorf("ReadinessReport JSON files_over_300 = %v (present=%v), want 2", fields["files_over_300"], ok)
	}

	// Only files > 300 lines become hotspots, and reasons reference the 300L target.
	if len(rep.Hotspots) != 2 {
		t.Fatalf("len(Hotspots) = %d, want 2 (only >300L files): %+v", len(rep.Hotspots), rep.Hotspots)
	}
	for _, h := range rep.Hotspots {
		if h.LineCount <= 300 {
			t.Errorf("file <= 300L ranked as hotspot: %+v", h)
		}
		joined := strings.Join(h.Reasons, "; ")
		if !strings.Contains(joined, "300L target") {
			t.Errorf("hotspot %s reasons %q should mention 300L target", h.RelPath, joined)
		}
	}
}

func TestDefaultTarget300BuildPlanAndCohesion(t *testing.T) {
	// Files at or under 300 lines produce zero tickets and no ratchet ceilings.
	cleanFiles := []model.FileMetrics{
		{RelPath: "pkg/a.go", Language: "go", LineCount: 240, CommitsInWindow: 4},
		{RelPath: "pkg/b.go", Language: "go", LineCount: 300, CommitsInWindow: 6},
	}
	cleanReport := planner.ScoreRepository("/clean", cleanFiles, 0)
	cleanPlan, err := planner.BuildPlan(cleanReport, 5)
	if err != nil {
		t.Fatalf("BuildPlan(clean) error = %v", err)
	}
	if len(cleanPlan.Tickets) != 0 || len(cleanPlan.RatchetCeilings) != 0 {
		t.Errorf("<=300L files should yield 0 tickets and 0 ratchet ceilings, got %d tickets, %+v ceilings",
			len(cleanPlan.Tickets), cleanPlan.RatchetCeilings)
	}

	// A 620L file with two 130L symbols in the same domain packs them into one <=280L leaf
	// (rather than splitting at the old 140L cohesion threshold) and emits <=300 guidance.
	monolith := model.FileMetrics{
		RelPath:         "pkg/service.go",
		Language:        "go",
		LineCount:       620,
		CommitsInWindow: 10,
		Analysis: &model.FileAnalysis{
			RelPath:   "pkg/service.go",
			Language:  "go",
			LineCount: 620,
			Symbols: []model.SymbolInfo{
				{Name: "BillingQuote", Kind: "func", StartLine: 1, EndLine: 130, ClusterHint: "billing"},
				{Name: "BillingCharge", Kind: "func", StartLine: 131, EndLine: 260, ClusterHint: "billing"},
				{Name: "AuthCheck", Kind: "func", StartLine: 261, EndLine: 390, ClusterHint: "auth"},
			},
		},
	}
	rep := planner.ScoreRepository("/mono", []model.FileMetrics{monolith}, 0)
	plan, err := planner.BuildPlan(rep, 5)
	if err != nil {
		t.Fatalf("BuildPlan(mono) error = %v", err)
	}
	if plan.RatchetCeilings["pkg/service.go"] != 620 {
		t.Errorf("RatchetCeilings[pkg/service.go] = %d, want 620", plan.RatchetCeilings["pkg/service.go"])
	}
	var billingLeaves int
	for _, tk := range plan.Tickets {
		if tk.Phase == 2 {
			combined := tk.BodyMarkdown + " " + strings.Join(tk.AcceptanceCriteria, " ")
			if !strings.Contains(combined, "300") {
				t.Errorf("Phase 2 ticket %s should reference 300-line cap: %q", tk.TicketID, combined)
			}
			if strings.Contains(tk.Title, "billing") {
				billingLeaves++
			}
		}
	}
	if billingLeaves != 1 {
		t.Errorf("two 130L billing symbols (260L total) should stay in 1 cohesive leaf under 300L default, got %d", billingLeaves)
	}
}
