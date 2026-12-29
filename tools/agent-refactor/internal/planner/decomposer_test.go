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
	"fmt"
	"os"
	"path"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/planner"
)

var (
	rfIDPattern     = regexp.MustCompile(`^RF-\d{3,}$`)
	locRangePattern = regexp.MustCompile(`L(\d+)-L(\d+)\s+\(~(\d+)L est\)`)
)

func TestBuildPlanDefaultAndCustomMaxHotspots(t *testing.T) {
	if planner.DefaultMaxHotspots != 5 {
		t.Fatalf("DefaultMaxHotspots = %d, want 5", planner.DefaultMaxHotspots)
	}

	files := make([]model.FileMetrics, 0, 8)
	for i := 1; i <= 7; i++ {
		files = append(files, model.FileMetrics{
			RelPath:         fmt.Sprintf("internal/mod%d/mega_%d.go", i, i),
			Language:        "go",
			LineCount:       200 + i*100,
			CommitsInWindow: i * 2,
			ImportFanIn:     i,
		})
	}
	files = append(files, model.FileMetrics{
		RelPath:   "internal/small/ok.go",
		Language:  "go",
		LineCount: 120,
	})
	report := planner.ScoreRepository("/tmp/example-repo", files, planner.DefaultTargetLines)

	// Default maxHotspots <= 0 should cap at 5.
	for _, maxH := range []int{0, -3} {
		plan, err := planner.BuildPlan(report, maxH)
		if err != nil {
			t.Fatalf("BuildPlan(maxHotspots=%d) unexpected error: %v", maxH, err)
		}
		if plan.RepoRoot != "/tmp/example-repo" {
			t.Fatalf("RepoRoot = %q, want /tmp/example-repo", plan.RepoRoot)
		}
		if plan.Readiness.Score != report.Score {
			t.Fatalf("Readiness.Score = %d, want %d", plan.Readiness.Score, report.Score)
		}
		if len(plan.LockedWiringFiles) != 5 {
			t.Fatalf("maxHotspots=%d locked %d hotspots, want 5: %v", maxH, len(plan.LockedWiringFiles), plan.LockedWiringFiles)
		}
		expectedTop := make([]string, 0, 5)
		for i := 0; i < 5; i++ {
			expectedTop = append(expectedTop, report.Hotspots[i].RelPath)
		}
		slices.Sort(expectedTop)
		if !slices.Equal(plan.LockedWiringFiles, expectedTop) {
			t.Fatalf("LockedWiringFiles = %v, want %v", plan.LockedWiringFiles, expectedTop)
		}
	}

	// Custom maxHotspots=2 should decompose only the top 2 hotspots.
	plan2, err := planner.BuildPlan(report, 2)
	if err != nil {
		t.Fatalf("BuildPlan(maxHotspots=2) unexpected error: %v", err)
	}
	if len(plan2.LockedWiringFiles) != 2 {
		t.Fatalf("maxHotspots=2 locked %d hotspots, want 2: %v", len(plan2.LockedWiringFiles), plan2.LockedWiringFiles)
	}

	// Fallback when report.Hotspots is empty but report.Files has oversized files.
	fallbackReport := model.ReadinessReport{
		RepoRoot: "/tmp/fallback",
		Files: []model.FileMetrics{
			{RelPath: "pkg/big.go", Language: "go", LineCount: 340},
		},
	}
	fallbackPlan, err := planner.BuildPlan(fallbackReport, 5)
	if err != nil {
		t.Fatalf("BuildPlan(fallback) unexpected error: %v", err)
	}
	if !slices.Equal(fallbackPlan.LockedWiringFiles, []string{"pkg/big.go"}) {
		t.Fatalf("fallback LockedWiringFiles = %v, want [pkg/big.go]", fallbackPlan.LockedWiringFiles)
	}

	// Deduplicates hotspots with equivalent paths.
	dupReport := model.ReadinessReport{
		RepoRoot: "/tmp/dup",
		Hotspots: []model.HotspotRank{
			{RelPath: "pkg/dup.go", LineCount: 320, ROIScore: 15},
			{RelPath: "./pkg/dup.go", LineCount: 320, ROIScore: 15},
		},
		Files: []model.FileMetrics{
			{RelPath: "pkg/dup.go", Language: "go", LineCount: 320},
		},
	}
	dupPlan, err := planner.BuildPlan(dupReport, 5)
	if err != nil {
		t.Fatalf("BuildPlan(dup hotspots) unexpected error: %v", err)
	}
	if !slices.Equal(dupPlan.LockedWiringFiles, []string{"pkg/dup.go"}) {
		t.Fatalf("dup LockedWiringFiles = %v, want [pkg/dup.go]", dupPlan.LockedWiringFiles)
	}

	// Clean repo with no oversized production files yields an empty valid plan.
	cleanReport := planner.ScoreRepository("/tmp/clean", []model.FileMetrics{
		{RelPath: "pkg/a.go", Language: "go", LineCount: 150},
		{RelPath: "pkg/a_test.go", Language: "go", LineCount: 600, IsTest: true},
	}, planner.DefaultTargetLines)
	cleanPlan, err := planner.BuildPlan(cleanReport, 5)
	if err != nil {
		t.Fatalf("BuildPlan(clean) unexpected error: %v", err)
	}
	if len(cleanPlan.Tickets) != 0 || len(cleanPlan.LockedWiringFiles) != 0 || len(cleanPlan.RatchetCeilings) != 0 {
		t.Fatalf("clean repo should yield empty plan, got tickets=%d locked=%v ratchet=%v",
			len(cleanPlan.Tickets), cleanPlan.LockedWiringFiles, cleanPlan.RatchetCeilings)
	}
}

func TestBuildPlanRatchetCeilings(t *testing.T) {
	files := []model.FileMetrics{
		{RelPath: "pkg/huge.go", Language: "go", LineCount: 900, CommitsInWindow: 10},
		{RelPath: "pkg/large.go", Language: "go", LineCount: 520, CommitsInWindow: 5},
		{RelPath: "pkg/mid.go", Language: "go", LineCount: 410, CommitsInWindow: 2},
		{RelPath: "pkg/just_over.go", Language: "go", LineCount: 301, CommitsInWindow: 0},
		{RelPath: "pkg/exact_300.go", Language: "go", LineCount: 300, CommitsInWindow: 12},
		{RelPath: "pkg/small.go", Language: "go", LineCount: 75, CommitsInWindow: 4},
		{RelPath: "pkg/huge_test.go", Language: "go", LineCount: 800, IsTest: true},
	}
	report := planner.ScoreRepository("/tmp/ratchet", files, planner.DefaultTargetLines)
	// Also append a hotspot not listed in report.Files.
	report.Hotspots = append(report.Hotspots, model.HotspotRank{
		RelPath:   "extra/only_hotspot.go",
		LineCount: 310,
		ROIScore:  5.0,
	})

	plan, err := planner.BuildPlan(report, 2)
	if err != nil {
		t.Fatalf("BuildPlan unexpected error: %v", err)
	}

	wantRatchet := map[string]int{
		"pkg/huge.go":           900,
		"pkg/large.go":          520,
		"pkg/mid.go":            410,
		"pkg/just_over.go":      301,
		"extra/only_hotspot.go": 310,
	}
	if !reflect.DeepEqual(plan.RatchetCeilings, wantRatchet) {
		t.Fatalf("RatchetCeilings = %v, want %v", plan.RatchetCeilings, wantRatchet)
	}

	// Verify Phase 0 tickets mention ratchet / baseline ceiling.
	phase0Count := 0
	for _, tk := range plan.Tickets {
		if tk.Phase == 0 {
			phase0Count++
			combined := strings.ToLower(tk.BodyMarkdown + " " + strings.Join(tk.AcceptanceCriteria, " "))
			if !strings.Contains(combined, "ratchet") && !strings.Contains(combined, "ceiling") {
				t.Errorf("Phase 0 ticket %s should mention ratchet ceiling: %+v", tk.TicketID, tk)
			}
		}
	}
	if phase0Count != 2 {
		t.Fatalf("expected 2 Phase 0 tickets for maxHotspots=2, got %d", phase0Count)
	}
}

func TestBuildPlanSymbolAndRouteClustering(t *testing.T) {
	t.Run("clusters_symbols_and_routes_into_cohesive_leaves", func(t *testing.T) {
		// LineCount=360 ensures naive ceil(360/300)=2 fallback cannot satisfy 4 cluster leaves.
		report := planner.ScoreRepository("/tmp/api", []model.FileMetrics{
			{
				RelPath:   "internal/api/server.go",
				Language:  "go",
				LineCount: 360,
				Analysis: &model.FileAnalysis{
					RelPath:   "internal/api/server.go",
					Language:  "go",
					LineCount: 360,
					Routes:    []string{"GET /users", "POST /users", "GET /orders/:id"},
					Symbols: []model.SymbolInfo{
						{Name: "VerifyToken", Kind: "func", StartLine: 10, EndLine: 60, ClusterHint: "auth"},
						{Name: "ChargeCard", Kind: "func", StartLine: 65, EndLine: 120, ClusterHint: "billing"},
						{Name: "ListUsers", Kind: "func", StartLine: 125, EndLine: 185, ClusterHint: "users"},
						{Name: "GetOrder", Kind: "func", StartLine: 190, EndLine: 250, ClusterHint: "orders"},
					},
				},
			},
		}, planner.DefaultTargetLines)

		// Explicit MaxLeavesPerHotspot=12 preserves all 4 distinct cluster leaves on a 360L file
		// (default auto-budget clamps <2,000L files to 3 leaves).
		plan, err := planner.BuildPlanWithOptions(report, planner.PlanOptions{MaxHotspots: 5, MaxLeavesPerHotspot: planner.DefaultMaxLeavesPerHotspot})
		if err != nil {
			t.Fatalf("BuildPlan unexpected error: %v", err)
		}
		var phase2 []model.RefactorTicket
		for _, tk := range plan.Tickets {
			if tk.Phase == 2 {
				phase2 = append(phase2, tk)
			}
		}
		if len(phase2) != 4 {
			t.Fatalf("expected 4 Phase 2 leaf tickets for 4 clusters, got %d: %+v", len(phase2), phase2)
		}
		wantClusters := map[string]string{
			"auth":    "VerifyToken",
			"billing": "ChargeCard",
			"users":   "ListUsers",
			"orders":  "GetOrder",
		}
		matched := map[string]bool{}
		for _, tk := range phase2 {
			combined := tk.BodyMarkdown + " " + strings.Join(tk.AcceptanceCriteria, " ")
			if !strings.Contains(combined, "300") {
				t.Errorf("Phase 2 ticket %s should reference 300-line cap: %q", tk.TicketID, combined)
			}
			if len(tk.AssignedFiles) == 0 {
				t.Errorf("Phase 2 ticket %s has empty AssignedFiles", tk.TicketID)
			}
			filesText := strings.ToLower(strings.Join(tk.AssignedFiles, " "))
			for cluster, sym := range wantClusters {
				if strings.Contains(filesText, cluster) {
					matched[cluster] = true
					if !strings.Contains(tk.BodyMarkdown, sym) {
						t.Errorf("Phase 2 ticket %s for cluster %q should reference symbol %q in body: %q", tk.TicketID, cluster, sym, tk.BodyMarkdown)
					}
				}
			}
		}
		for cluster := range wantClusters {
			if !matched[cluster] {
				t.Errorf("missing Phase 2 leaf ticket for cluster %q; tickets=%+v", cluster, phase2)
			}
		}
		assertPhase2Disjoint(t, phase2)
	})

	t.Run("routes_only_clustering_when_symbols_empty", func(t *testing.T) {
		// LineCount=360 ensures naive ceil(360/300)=2 fallback cannot satisfy 3 route groups.
		report := planner.ScoreRepository("/tmp/routes", []model.FileMetrics{
			{
				RelPath:   "internal/http/routes.go",
				Language:  "go",
				LineCount: 360,
				Analysis: &model.FileAnalysis{
					RelPath:   "internal/http/routes.go",
					Language:  "go",
					LineCount: 360,
					Routes:    []string{"GET /users", "POST /users/:id", "GET /orders", "DELETE /billing/invoices"},
				},
			},
		}, planner.DefaultTargetLines)

		plan, err := planner.BuildPlan(report, 5)
		if err != nil {
			t.Fatalf("BuildPlan unexpected error: %v", err)
		}
		var phase2 []model.RefactorTicket
		for _, tk := range plan.Tickets {
			if tk.Phase == 2 {
				phase2 = append(phase2, tk)
			}
		}
		if len(phase2) != 3 {
			t.Fatalf("expected 3 Phase 2 leaf tickets for 3 route groups (users/orders/billing), got %d: %+v", len(phase2), phase2)
		}
		for _, wantGroup := range []string{"users", "orders", "billing"} {
			found := false
			for _, tk := range phase2 {
				if strings.Contains(strings.ToLower(strings.Join(tk.AssignedFiles, " ")), wantGroup) {
					found = true
					break
				}
			}
			if !found {
				t.Errorf("missing Phase 2 leaf ticket for route group %q; tickets=%+v", wantGroup, phase2)
			}
		}
		assertPhase2Disjoint(t, phase2)
	})

	t.Run("splits_oversized_single_cluster_into_300L_sub_leaves", func(t *testing.T) {
		report := planner.ScoreRepository("/tmp/engine", []model.FileMetrics{
			{
				RelPath:   "internal/worker/engine.go",
				Language:  "go",
				LineCount: 780,
				Analysis: &model.FileAnalysis{
					RelPath:   "internal/worker/engine.go",
					Language:  "go",
					LineCount: 780,
					Symbols: []model.SymbolInfo{
						{Name: "Step1", Kind: "func", StartLine: 1, EndLine: 130, ClusterHint: "pipeline"},
						{Name: "Step2", Kind: "func", StartLine: 131, EndLine: 260, ClusterHint: "pipeline"},
						{Name: "Step3", Kind: "func", StartLine: 261, EndLine: 390, ClusterHint: "pipeline"},
						{Name: "Step4", Kind: "func", StartLine: 391, EndLine: 520, ClusterHint: "pipeline"},
						{Name: "Step5", Kind: "func", StartLine: 521, EndLine: 650, ClusterHint: "pipeline"},
						{Name: "Step6", Kind: "func", StartLine: 651, EndLine: 780, ClusterHint: "pipeline"},
					},
				},
			},
		}, planner.DefaultTargetLines)

		plan, err := planner.BuildPlan(report, 5)
		if err != nil {
			t.Fatalf("BuildPlan unexpected error: %v", err)
		}
		var phase2 []model.RefactorTicket
		for _, tk := range plan.Tickets {
			if tk.Phase == 2 {
				phase2 = append(phase2, tk)
			}
		}
		if len(phase2) < 3 {
			t.Fatalf("780L single cluster should split into >= 3 <=300L leaves, got %d: %+v", len(phase2), phase2)
		}
		assertPhase2Disjoint(t, phase2)
	})

	t.Run("nil_and_empty_analysis_fall_back_to_line_budgeted_leaves", func(t *testing.T) {
		cases := []struct {
			name     string
			relPath  string
			analysis *model.FileAnalysis
		}{
			{
				name:     "nil_analysis",
				relPath:  "legacy/blob.go",
				analysis: nil,
			},
			{
				name:    "non_nil_empty_analysis",
				relPath: "legacy/empty.go",
				analysis: &model.FileAnalysis{
					RelPath:   "legacy/empty.go",
					Language:  "go",
					LineCount: 920,
				},
			},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				report := planner.ScoreRepository("/tmp/legacy", []model.FileMetrics{
					{
						RelPath:   tc.relPath,
						Language:  "go",
						LineCount: 920,
						Analysis:  tc.analysis,
					},
				}, planner.DefaultTargetLines)

				// Explicit MaxLeavesPerHotspot=12 exercises ceil(920/300)=4 fallback leaves
				// (default auto-budget clamps <2,000L files to 3 leaves).
				plan, err := planner.BuildPlanWithOptions(report, planner.PlanOptions{MaxHotspots: 5, MaxLeavesPerHotspot: planner.DefaultMaxLeavesPerHotspot})
				if err != nil {
					t.Fatalf("BuildPlan unexpected error: %v", err)
				}
				var phase2 []model.RefactorTicket
				for _, tk := range plan.Tickets {
					if tk.Phase == 2 {
						phase2 = append(phase2, tk)
					}
				}
				if len(phase2) < 4 {
					t.Fatalf("920L file (%s) should yield >= 4 line-budgeted leaves (ceil(920/300)=4), got %d", tc.name, len(phase2))
				}
				assertPhase2Disjoint(t, phase2)
			})
		}
	})
}

func TestBuildPlanFourPhaseOrderingAndLocking(t *testing.T) {
	report := planner.ScoreRepository("/tmp/core", []model.FileMetrics{
		{
			RelPath:   "internal/core/monolith.go",
			Language:  "go",
			LineCount: 500,
			Analysis: &model.FileAnalysis{
				RelPath:   "internal/core/monolith.go",
				Language:  "go",
				LineCount: 500,
				Symbols: []model.SymbolInfo{
					{Name: "ParseConfig", Kind: "func", StartLine: 1, EndLine: 90, ClusterHint: "config"},
					{Name: "RunScheduler", Kind: "func", StartLine: 91, EndLine: 190, ClusterHint: "scheduler"},
					{Name: "EmitMetrics", Kind: "func", StartLine: 191, EndLine: 280, ClusterHint: "metrics"},
				},
			},
		},
	}, planner.DefaultTargetLines)

	plan, err := planner.BuildPlan(report, 5)
	if err != nil {
		t.Fatalf("BuildPlan unexpected error: %v", err)
	}

	byPhase := map[int][]model.RefactorTicket{}
	for idx, tk := range plan.Tickets {
		wantID := fmt.Sprintf("RF-%03d", idx+1)
		if tk.TicketID != wantID || !rfIDPattern.MatchString(tk.TicketID) {
			t.Fatalf("ticket[%d].TicketID = %q, want %q", idx, tk.TicketID, wantID)
		}
		if tk.TargetFile != "internal/core/monolith.go" {
			t.Fatalf("ticket %s TargetFile = %q, want internal/core/monolith.go", tk.TicketID, tk.TargetFile)
		}
		if tk.Title == "" || tk.BodyMarkdown == "" || len(tk.AcceptanceCriteria) == 0 || len(tk.AssignedFiles) == 0 {
			t.Fatalf("ticket %s missing required fields: %+v", tk.TicketID, tk)
		}
		byPhase[tk.Phase] = append(byPhase[tk.Phase], tk)
	}

	if len(byPhase[0]) != 1 || byPhase[0][0].Area != "characterization" {
		t.Fatalf("Phase 0 = %+v, want 1 characterization ticket", byPhase[0])
	}
	if len(byPhase[0][0].DependsOn) != 0 {
		t.Fatalf("Phase 0 DependsOn = %v, want empty", byPhase[0][0].DependsOn)
	}
	p0ID := byPhase[0][0].TicketID

	if len(byPhase[1]) != 1 || byPhase[1][0].Area != "contracts-and-registry" {
		t.Fatalf("Phase 1 = %+v, want 1 contracts-and-registry ticket", byPhase[1])
	}
	if !slices.Equal(byPhase[1][0].DependsOn, []string{p0ID}) {
		t.Fatalf("Phase 1 DependsOn = %v, want [%s]", byPhase[1][0].DependsOn, p0ID)
	}
	p1ID := byPhase[1][0].TicketID

	if len(byPhase[2]) < 3 {
		t.Fatalf("Phase 2 count = %d, want >= 3", len(byPhase[2]))
	}
	p2IDs := make([]string, 0, len(byPhase[2]))
	for _, tk := range byPhase[2] {
		if tk.Area != "parallel-leaf-extraction" {
			t.Fatalf("Phase 2 ticket %s Area = %q, want parallel-leaf-extraction", tk.TicketID, tk.Area)
		}
		if !slices.Equal(tk.DependsOn, []string{p1ID}) {
			t.Fatalf("Phase 2 ticket %s DependsOn = %v, want [%s]", tk.TicketID, tk.DependsOn, p1ID)
		}
		if slices.Contains(tk.AssignedFiles, "internal/core/monolith.go") {
			t.Fatalf("Phase 2 ticket %s must not lock monolith file: %v", tk.TicketID, tk.AssignedFiles)
		}
		p2IDs = append(p2IDs, tk.TicketID)
	}
	assertPhase2Disjoint(t, byPhase[2])
	slices.Sort(p2IDs)

	if len(byPhase[3]) != 1 || byPhase[3][0].Area != "slim-facade-and-lock" {
		t.Fatalf("Phase 3 = %+v, want 1 slim-facade-and-lock ticket", byPhase[3])
	}
	p3Deps := slices.Clone(byPhase[3][0].DependsOn)
	slices.Sort(p3Deps)
	if !slices.Equal(p3Deps, p2IDs) {
		t.Fatalf("Phase 3 DependsOn = %v, want all Phase 2 IDs %v", p3Deps, p2IDs)
	}
	if !slices.Contains(byPhase[3][0].AssignedFiles, "internal/core/monolith.go") {
		t.Fatalf("Phase 3 AssignedFiles = %v, want monolith included", byPhase[3][0].AssignedFiles)
	}
	if !slices.Equal(plan.LockedWiringFiles, []string{"internal/core/monolith.go"}) {
		t.Fatalf("LockedWiringFiles = %v, want [internal/core/monolith.go]", plan.LockedWiringFiles)
	}
	assertDAGTopologicalOrder(t, plan.Tickets)
}

func TestBuildPlanLanguageSpecificRegistrySeams(t *testing.T) {
	cases := []struct {
		name         string
		language     string
		relPath      string
		wantSeamSub  []string
		wantFileExt  string
		wantTestHint string
	}{
		{
			name:         "go_init",
			language:     "go",
			relPath:      "internal/srv/app.go",
			wantSeamSub:  []string{"init()"},
			wantFileExt:  ".go",
			wantTestHint: "_test.go",
		},
		{
			name:         "python_pkgutil_decorator",
			language:     "python",
			relPath:      "app/server.py",
			wantSeamSub:  []string{"pkgutil", "decorator"},
			wantFileExt:  ".py",
			wantTestHint: "test_",
		},
		{
			name:         "typescript_import_meta_glob",
			language:     "typescript",
			relPath:      "src/router.ts",
			wantSeamSub:  []string{"import.meta.glob"},
			wantFileExt:  ".ts",
			wantTestHint: ".test.ts",
		},
		{
			name:         "javascript_jsx_import_meta_glob",
			language:     "javascript",
			relPath:      "src/legacy.jsx",
			wantSeamSub:  []string{"import.meta.glob"},
			wantFileExt:  ".jsx",
			wantTestHint: ".test.jsx",
		},
		{
			name:         "swift_protocol_registry",
			language:     "swift",
			relPath:      "Sources/App/Coordinator.swift",
			wantSeamSub:  []string{"protocol"},
			wantFileExt:  ".swift",
			wantTestHint: "Tests.swift",
		},
		{
			name:         "generic_fallback",
			language:     "ruby",
			relPath:      "lib/mega.rb",
			wantSeamSub:  []string{"registry"},
			wantFileExt:  ".rb",
			wantTestHint: ".rb",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			report := planner.ScoreRepository("/tmp/lang", []model.FileMetrics{
				{
					RelPath:   tc.relPath,
					Language:  tc.language,
					LineCount: 360,
					Analysis: &model.FileAnalysis{
						RelPath:   tc.relPath,
						Language:  tc.language,
						LineCount: 360,
						Symbols: []model.SymbolInfo{
							{Name: "AuthHandler", Kind: "func", StartLine: 1, EndLine: 90, ClusterHint: "auth"},
							{Name: "BillingHandler", Kind: "func", StartLine: 91, EndLine: 180, ClusterHint: "billing"},
						},
					},
				},
			}, planner.DefaultTargetLines)

			plan, err := planner.BuildPlan(report, 5)
			if err != nil {
				t.Fatalf("BuildPlan(%s) unexpected error: %v", tc.language, err)
			}

			var sawPhase0, sawPhase1, sawPhase2, sawPhase3 bool
			for _, tk := range plan.Tickets {
				switch tk.Phase {
				case 0:
					sawPhase0 = true
					joined := strings.Join(tk.AssignedFiles, " ")
					if !strings.Contains(joined, tc.wantTestHint) {
						t.Errorf("%s Phase 0 AssignedFiles %v missing test convention %q", tc.language, tk.AssignedFiles, tc.wantTestHint)
					}
				case 1:
					sawPhase1 = true
					text := strings.ToLower(tk.Title + " " + tk.BodyMarkdown + " " + strings.Join(tk.AcceptanceCriteria, " "))
					for _, sub := range tc.wantSeamSub {
						if !strings.Contains(text, strings.ToLower(sub)) {
							t.Errorf("%s Phase 1 text missing seam %q: %s", tc.language, sub, text)
						}
					}
					for _, af := range tk.AssignedFiles {
						if !strings.HasSuffix(af, tc.wantFileExt) {
							t.Errorf("%s Phase 1 AssignedFile %q does not end with %q", tc.language, af, tc.wantFileExt)
						}
					}
				case 2:
					sawPhase2 = true
					for _, af := range tk.AssignedFiles {
						if !strings.HasSuffix(af, tc.wantFileExt) {
							t.Errorf("%s Phase 2 AssignedFile %q does not end with %q", tc.language, af, tc.wantFileExt)
						}
					}
				case 3:
					sawPhase3 = true
				}
			}
			if !sawPhase0 || !sawPhase1 || !sawPhase2 || !sawPhase3 {
				t.Fatalf("%s missing phases: p0=%v p1=%v p2=%v p3=%v", tc.language, sawPhase0, sawPhase1, sawPhase2, sawPhase3)
			}
		})
	}
}

func TestValidateWaveGraphAcyclicityDisjointAndIDs(t *testing.T) {
	t.Run("valid_unsorted_dag_canonical_ids_and_immutability", func(t *testing.T) {
		input := []model.RefactorTicket{
			{TicketID: "p3", Phase: 3, Area: "slim-facade-and-lock", TargetFile: "a.go", Title: "Slim", AssignedFiles: []string{"a.go"}, DependsOn: []string{"p2b", "p2a"}},
			{TicketID: "p2b", Phase: 2, Area: "parallel-leaf-extraction", TargetFile: "a.go", Title: "Leaf B", AssignedFiles: []string{"a_b.go"}, DependsOn: []string{"p1"}},
			{TicketID: "p1", Phase: 1, Area: "contracts-and-registry", TargetFile: "a.go", Title: "Seam", AssignedFiles: []string{"a_registry.go"}, DependsOn: []string{"p0"}},
			{TicketID: "p2a", Phase: 2, Area: "parallel-leaf-extraction", TargetFile: "a.go", Title: "Leaf A", AssignedFiles: []string{"a_a.go"}, DependsOn: []string{"p1"}},
			{TicketID: "p0", Phase: 0, Area: "characterization", TargetFile: "a.go", Title: "Char", AssignedFiles: []string{"a_characterization_test.go"}},
		}
		origSnapshot := cloneTickets(input)

		got, err := planner.ValidateWaveGraph(input)
		if err != nil {
			t.Fatalf("ValidateWaveGraph unexpected error: %v", err)
		}
		if !reflect.DeepEqual(input, origSnapshot) {
			t.Fatalf("ValidateWaveGraph mutated input slice")
		}
		if len(got) != 5 {
			t.Fatalf("len(got) = %d, want 5", len(got))
		}
		wantTitles := []string{"Char", "Seam", "Leaf A", "Leaf B", "Slim"}
		for i, wantTitle := range wantTitles {
			wantID := fmt.Sprintf("RF-%03d", i+1)
			if got[i].TicketID != wantID || got[i].Title != wantTitle {
				t.Fatalf("got[%d] = (%s, %s), want (%s, %s)", i, got[i].TicketID, got[i].Title, wantID, wantTitle)
			}
		}
		if !slices.Equal(got[4].DependsOn, []string{"RF-003", "RF-004"}) {
			t.Fatalf("Phase 3 remapped DependsOn = %v, want [RF-003 RF-004]", got[4].DependsOn)
		}

		// Permuted input produces identical canonical output.
		reversed := slices.Clone(input)
		slices.Reverse(reversed)
		got2, err := planner.ValidateWaveGraph(reversed)
		if err != nil {
			t.Fatalf("ValidateWaveGraph(reversed) unexpected error: %v", err)
		}
		if !reflect.DeepEqual(got, got2) {
			t.Fatalf("ValidateWaveGraph not permutation-invariant:\ngot1=%+v\ngot2=%+v", got, got2)
		}
	})

	t.Run("rejects_self_cycle", func(t *testing.T) {
		_, err := planner.ValidateWaveGraph([]model.RefactorTicket{
			{TicketID: "t1", Phase: 0, DependsOn: []string{"t1"}},
		})
		if err == nil || !strings.Contains(strings.ToLower(err.Error()), "cycle") {
			t.Fatalf("expected cycle error, got %v", err)
		}
	})

	t.Run("rejects_multi_node_cycle", func(t *testing.T) {
		_, err := planner.ValidateWaveGraph([]model.RefactorTicket{
			{TicketID: "a", Phase: 1, DependsOn: []string{"c"}},
			{TicketID: "b", Phase: 1, DependsOn: []string{"a"}},
			{TicketID: "c", Phase: 1, DependsOn: []string{"b"}},
		})
		if err == nil || !strings.Contains(strings.ToLower(err.Error()), "cycle") {
			t.Fatalf("expected cycle error, got %v", err)
		}
	})

	t.Run("rejects_unknown_dependency", func(t *testing.T) {
		_, err := planner.ValidateWaveGraph([]model.RefactorTicket{
			{TicketID: "a", Phase: 1, DependsOn: []string{"missing-ref"}},
		})
		if err == nil || !strings.Contains(err.Error(), "missing-ref") {
			t.Fatalf("expected error mentioning missing-ref, got %v", err)
		}
	})

	t.Run("rejects_empty_and_duplicate_ids", func(t *testing.T) {
		_, errEmpty := planner.ValidateWaveGraph([]model.RefactorTicket{
			{TicketID: "", Phase: 0},
		})
		if errEmpty == nil || !strings.Contains(strings.ToLower(errEmpty.Error()), "empty") {
			t.Fatalf("expected empty ID error, got %v", errEmpty)
		}

		_, errDup := planner.ValidateWaveGraph([]model.RefactorTicket{
			{TicketID: "dup", Phase: 0},
			{TicketID: "dup", Phase: 1},
		})
		if errDup == nil || !strings.Contains(strings.ToLower(errDup.Error()), "duplicate") {
			t.Fatalf("expected duplicate ID error, got %v", errDup)
		}
	})

	t.Run("rejects_phase_inversion", func(t *testing.T) {
		_, err := planner.ValidateWaveGraph([]model.RefactorTicket{
			{TicketID: "p2", Phase: 2},
			{TicketID: "p1", Phase: 1, DependsOn: []string{"p2"}},
		})
		if err == nil || !strings.Contains(strings.ToLower(err.Error()), "phase") {
			t.Fatalf("expected phase ordering error, got %v", err)
		}
	})

	t.Run("rejects_overlapping_phase2_assigned_files", func(t *testing.T) {
		_, err := planner.ValidateWaveGraph([]model.RefactorTicket{
			{TicketID: "p2a", Phase: 2, AssignedFiles: []string{"pkg/shared.go", "pkg/a.go"}},
			{TicketID: "p2b", Phase: 2, AssignedFiles: []string{"pkg/./shared.go", "pkg/b.go"}},
		})
		if err == nil || !strings.Contains(err.Error(), "pkg/shared.go") {
			t.Fatalf("expected Phase 2 overlap error mentioning pkg/shared.go, got %v", err)
		}
	})
}

func TestBuildPlanMultiHotspotDeterminismAndDisjointness(t *testing.T) {
	files := []model.FileMetrics{
		{
			RelPath:         "pkg/app.go",
			Language:        "go",
			LineCount:       400,
			CommitsInWindow: 8,
			Analysis: &model.FileAnalysis{
				RelPath: "pkg/app.go", Language: "go", LineCount: 400,
				Symbols: []model.SymbolInfo{
					{Name: "HandleAuth", Kind: "func", StartLine: 1, EndLine: 90, ClusterHint: "auth"},
					{Name: "HandleUsers", Kind: "func", StartLine: 91, EndLine: 190, ClusterHint: "users"},
				},
			},
		},
		{
			RelPath:         "pkg/app.py",
			Language:        "python",
			LineCount:       380,
			CommitsInWindow: 6,
			Analysis: &model.FileAnalysis{
				RelPath: "pkg/app.py", Language: "python", LineCount: 380,
				Symbols: []model.SymbolInfo{
					{Name: "handle_auth", Kind: "func", StartLine: 1, EndLine: 90, ClusterHint: "auth"},
					{Name: "handle_users", Kind: "func", StartLine: 91, EndLine: 190, ClusterHint: "users"},
				},
			},
		},
		{
			RelPath:         "pkg/service.go",
			Language:        "go",
			LineCount:       350,
			CommitsInWindow: 4,
			Analysis: &model.FileAnalysis{
				RelPath: "pkg/service.go", Language: "go", LineCount: 350,
				Symbols: []model.SymbolInfo{
					{Name: "RunV2", Kind: "func", StartLine: 1, EndLine: 100, ClusterHint: "v2_jobs"},
					{Name: "RunCore", Kind: "func", StartLine: 101, EndLine: 200, ClusterHint: "core"},
				},
			},
		},
		{
			RelPath:         "pkg/service_v2.go",
			Language:        "go",
			LineCount:       320,
			CommitsInWindow: 3,
			Analysis: &model.FileAnalysis{
				RelPath: "pkg/service_v2.go", Language: "go", LineCount: 320,
				Symbols: []model.SymbolInfo{
					{Name: "Jobs", Kind: "func", StartLine: 1, EndLine: 100, ClusterHint: "jobs"},
					{Name: "Admin", Kind: "func", StartLine: 101, EndLine: 200, ClusterHint: "admin"},
				},
			},
		},
	}

	reportA := planner.ScoreRepository("/tmp/multi", files, planner.DefaultTargetLines)
	reversed := slices.Clone(files)
	slices.Reverse(reversed)
	reportB := planner.ScoreRepository("/tmp/multi", reversed, planner.DefaultTargetLines)

	planA, err := planner.BuildPlan(reportA, 5)
	if err != nil {
		t.Fatalf("BuildPlan(A) unexpected error: %v", err)
	}
	planB, err := planner.BuildPlan(reportB, 5)
	if err != nil {
		t.Fatalf("BuildPlan(B) unexpected error: %v", err)
	}

	if !reflect.DeepEqual(planA, planB) {
		t.Fatalf("BuildPlan not deterministic across input order")
	}
	wantLocked := []string{"pkg/app.go", "pkg/app.py", "pkg/service.go", "pkg/service_v2.go"}
	if !slices.Equal(planA.LockedWiringFiles, wantLocked) {
		t.Fatalf("LockedWiringFiles = %v, want %v", planA.LockedWiringFiles, wantLocked)
	}

	var allPhase2 []model.RefactorTicket
	for _, tk := range planA.Tickets {
		if tk.Phase == 2 {
			allPhase2 = append(allPhase2, tk)
		}
	}
	if len(allPhase2) < 8 {
		t.Fatalf("expected >= 8 Phase 2 tickets across 4 hotspots, got %d", len(allPhase2))
	}
	assertPhase2Disjoint(t, allPhase2)
	assertDAGTopologicalOrder(t, planA.Tickets)

	// Race-safety check across concurrent BuildPlan invocations.
	var wg sync.WaitGroup
	errs := make(chan error, 8)
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			p, e := planner.BuildPlan(reportA, 5)
			if e != nil {
				errs <- e
				return
			}
			if !reflect.DeepEqual(p, planA) {
				errs <- fmt.Errorf("concurrent BuildPlan diverged")
			}
		}()
	}
	wg.Wait()
	close(errs)
	for e := range errs {
		t.Fatalf("concurrent BuildPlan error: %v", e)
	}
}

func assertPhase2Disjoint(t *testing.T, phase2 []model.RefactorTicket) {
	t.Helper()
	owners := map[string]string{}
	for _, tk := range phase2 {
		for _, raw := range tk.AssignedFiles {
			clean := path.Clean(raw)
			if prev, exists := owners[clean]; exists {
				t.Fatalf("Phase 2 AssignedFiles collision on %q between %s and %s", clean, prev, tk.TicketID)
			}
			owners[clean] = tk.TicketID
		}
	}
}

func assertDAGTopologicalOrder(t *testing.T, tickets []model.RefactorTicket) {
	t.Helper()
	pos := make(map[string]int, len(tickets))
	for i, tk := range tickets {
		pos[tk.TicketID] = i
	}
	for i, tk := range tickets {
		for _, dep := range tk.DependsOn {
			depIdx, ok := pos[dep]
			if !ok {
				t.Fatalf("ticket %s depends on unknown %s", tk.TicketID, dep)
			}
			if depIdx >= i {
				t.Fatalf("ticket %s (idx %d) depends on %s (idx %d): not topologically ordered", tk.TicketID, i, dep, depIdx)
			}
		}
	}
}

func cloneTickets(in []model.RefactorTicket) []model.RefactorTicket {
	out := make([]model.RefactorTicket, len(in))
	for i, tk := range in {
		tk.AssignedFiles = slices.Clone(tk.AssignedFiles)
		tk.DependsOn = slices.Clone(tk.DependsOn)
		tk.AcceptanceCriteria = slices.Clone(tk.AcceptanceCriteria)
		out[i] = tk
	}
	return out
}

func phase2TicketsFor(tickets []model.RefactorTicket, target string) []model.RefactorTicket {
	var out []model.RefactorTicket
	for _, tk := range tickets {
		if tk.Phase == 2 && (target == "" || tk.TargetFile == target) {
			out = append(out, tk)
		}
	}
	return out
}

func assertValidLOCRange(t *testing.T, tk model.RefactorTicket) {
	t.Helper()
	m := locRangePattern.FindStringSubmatch(tk.BodyMarkdown)
	if len(m) != 4 {
		t.Fatalf("Phase 2 ticket %s body missing LOC range L<start>-L<end> (~<est>L est): %q", tk.TicketID, tk.BodyMarkdown)
	}
	start, err1 := strconv.Atoi(m[1])
	end, err2 := strconv.Atoi(m[2])
	est, err3 := strconv.Atoi(m[3])
	if err1 != nil || err2 != nil || err3 != nil || start <= 0 || end < start || est <= 0 {
		t.Fatalf("Phase 2 ticket %s invalid LOC range %q in body: %q", tk.TicketID, m[0], tk.BodyMarkdown)
	}
}

// AC1, AC3: Exported DefaultMaxLeavesPerHotspot, PlanOptions, BuildPlanWithOptions, and BuildPlan backward compatibility.
func TestBuildPlanWithOptionsAPIAndDefaults(t *testing.T) {
	if planner.DefaultMaxLeavesPerHotspot != 12 {
		t.Fatalf("DefaultMaxLeavesPerHotspot = %d, want 12", planner.DefaultMaxLeavesPerHotspot)
	}

	syms := make([]model.SymbolInfo, 0, 20)
	for i := 1; i <= 20; i++ {
		start := (i-1)*80 + 1
		syms = append(syms, model.SymbolInfo{
			Name:        fmt.Sprintf("HandleDomain%02d", i),
			Kind:        "func",
			StartLine:   start,
			EndLine:     start + 79,
			ClusterHint: fmt.Sprintf("domain%02d", i),
		})
	}
	report := planner.ScoreRepository("/tmp/opts-repo", []model.FileMetrics{
		{
			RelPath:   "internal/app/service.go",
			Language:  "go",
			LineCount: 1600,
			Analysis: &model.FileAnalysis{
				RelPath:   "internal/app/service.go",
				Language:  "go",
				LineCount: 1600,
				Symbols:   syms,
			},
		},
	}, planner.DefaultTargetLines)

	planZero, err := planner.BuildPlanWithOptions(report, planner.PlanOptions{})
	if err != nil {
		t.Fatalf("BuildPlanWithOptions(zero) unexpected error: %v", err)
	}
	planNeg, err := planner.BuildPlanWithOptions(report, planner.PlanOptions{MaxHotspots: -2, MaxLeavesPerHotspot: -5})
	if err != nil {
		t.Fatalf("BuildPlanWithOptions(neg) unexpected error: %v", err)
	}
	planCompat, err := planner.BuildPlan(report, 5)
	if err != nil {
		t.Fatalf("BuildPlan(compat) unexpected error: %v", err)
	}
	if !reflect.DeepEqual(planZero, planNeg) {
		t.Fatalf("non-positive PlanOptions should match zero-value defaults")
	}
	if !reflect.DeepEqual(planCompat, planZero) {
		t.Fatalf("BuildPlan(report, 5) diverged from BuildPlanWithOptions defaults")
	}

	p2Default := phase2TicketsFor(planZero.Tickets, "internal/app/service.go")
	if len(p2Default) < 1 || len(p2Default) > 12 {
		t.Fatalf("default Phase 2 count = %d, want 1..12", len(p2Default))
	}
	assertPhase2Disjoint(t, p2Default)

	// Custom cap of 6 leaves.
	plan6, err := planner.BuildPlanWithOptions(report, planner.PlanOptions{MaxHotspots: 5, MaxLeavesPerHotspot: 6})
	if err != nil {
		t.Fatalf("BuildPlanWithOptions(maxLeaves=6) unexpected error: %v", err)
	}
	p2Six := phase2TicketsFor(plan6.Tickets, "internal/app/service.go")
	if len(p2Six) < 1 || len(p2Six) > 6 {
		t.Fatalf("maxLeaves=6 Phase 2 count = %d, want 1..6", len(p2Six))
	}
	allBodies6 := ""
	for _, tk := range p2Six {
		assertValidLOCRange(t, tk)
		allBodies6 += " " + tk.BodyMarkdown
	}
	for _, s := range syms {
		if !strings.Contains(allBodies6, s.Name) {
			t.Errorf("maxLeaves=6 missing symbol %q across Phase 2 ticket bodies", s.Name)
		}
	}
	assertPhase2Disjoint(t, p2Six)
	assertDAGTopologicalOrder(t, plan6.Tickets)

	// Extreme cap of 1 leaf.
	plan1, err := planner.BuildPlanWithOptions(report, planner.PlanOptions{MaxHotspots: 5, MaxLeavesPerHotspot: 1})
	if err != nil {
		t.Fatalf("BuildPlanWithOptions(maxLeaves=1) unexpected error: %v", err)
	}
	p2One := phase2TicketsFor(plan1.Tickets, "internal/app/service.go")
	if len(p2One) != 1 {
		t.Fatalf("maxLeaves=1 Phase 2 count = %d, want 1", len(p2One))
	}
	assertValidLOCRange(t, p2One[0])
	for _, s := range syms {
		if !strings.Contains(p2One[0].BodyMarkdown, s.Name) {
			t.Errorf("maxLeaves=1 missing symbol %q in single Phase 2 ticket body", s.Name)
		}
	}
	assertDAGTopologicalOrder(t, plan1.Tickets)
}

// AC2, AC4: Synthetic 3,000-line, 90-symbol monolith emits <= 12 cohesive Phase 2 tickets
// accounting for all 90 symbols, LOC ranges, disjoint AssignedFiles, and deterministic order.
func TestBuildPlanDomainCohesion3000Line90SymbolMonolith(t *testing.T) {
	domains := []struct {
		prefix   string
		subHints []string
		useHint  bool
	}{
		{prefix: "Auth", subHints: []string{"auth_login", "auth_token", "auth_session"}, useHint: true},
		{prefix: "Billing", subHints: []string{"billing_invoice", "billing_charge", "billing_refund"}, useHint: true},
		{prefix: "Catalog", useHint: false},
		{prefix: "Inventory", subHints: []string{"InventoryManager"}, useHint: true},
		{prefix: "Order", subHints: []string{"OrderService"}, useHint: true},
		{prefix: "Shipping", useHint: false},
	}

	syms := make([]model.SymbolInfo, 0, 90)
	verbs := []string{"Get", "Update", "Validate", "Build", "Handle"}
	line := 1
	for _, dom := range domains {
		for i := 0; i < 15; i++ {
			hint := ""
			if dom.useHint {
				hint = dom.subHints[i%len(dom.subHints)]
			}
			verb := verbs[i%len(verbs)]
			name := fmt.Sprintf("%s%sItem%02d", verb, dom.prefix, i+1)
			syms = append(syms, model.SymbolInfo{
				Name:        name,
				Kind:        "func",
				StartLine:   line,
				EndLine:     line + 32,
				ClusterHint: hint,
			})
			line += 33
		}
	}
	if len(syms) != 90 {
		t.Fatalf("fixture setup: got %d symbols, want 90", len(syms))
	}

	makeReport := func(symList []model.SymbolInfo) model.ReadinessReport {
		return planner.ScoreRepository("/tmp/monolith-3k", []model.FileMetrics{
			{
				RelPath:   "internal/legacy/monolith.go",
				Language:  "go",
				LineCount: 3000,
				Analysis: &model.FileAnalysis{
					RelPath:   "internal/legacy/monolith.go",
					Language:  "go",
					LineCount: 3000,
					Routes:    []string{"GET /orders", "POST /billing/charge"},
					Symbols:   symList,
				},
			},
		}, planner.DefaultTargetLines)
	}

	plan, err := planner.BuildPlan(makeReport(syms), 5)
	if err != nil {
		t.Fatalf("BuildPlan(3000L/90sym) unexpected error: %v", err)
	}
	phase2 := phase2TicketsFor(plan.Tickets, "internal/legacy/monolith.go")
	if len(phase2) < 2 || len(phase2) > 12 {
		t.Fatalf("3000L/90-symbol monolith emitted %d Phase 2 tickets, want 2..12", len(phase2))
	}

	var combinedBodies strings.Builder
	for _, tk := range phase2 {
		assertValidLOCRange(t, tk)
		if !strings.Contains(tk.BodyMarkdown, "Symbols:") {
			t.Errorf("Phase 2 ticket %s body missing Symbols list: %q", tk.TicketID, tk.BodyMarkdown)
		}
		if slices.Contains(tk.AssignedFiles, "internal/legacy/monolith.go") {
			t.Errorf("Phase 2 ticket %s must not assign monolith target file: %v", tk.TicketID, tk.AssignedFiles)
		}
		combinedBodies.WriteString(" ")
		combinedBodies.WriteString(tk.BodyMarkdown)
	}
	allText := combinedBodies.String()
	for _, s := range syms {
		if !strings.Contains(allText, s.Name) {
			t.Errorf("symbol %q not accounted for in any Phase 2 ticket body", s.Name)
		}
	}
	assertPhase2Disjoint(t, phase2)
	assertDAGTopologicalOrder(t, plan.Tickets)

	// Reversed symbol input order must produce identical deterministic plan.
	reversed := slices.Clone(syms)
	slices.Reverse(reversed)
	planRev, err := planner.BuildPlan(makeReport(reversed), 5)
	if err != nil {
		t.Fatalf("BuildPlan(reversed) unexpected error: %v", err)
	}
	if !reflect.DeepEqual(plan.Tickets, planRev.Tickets) ||
		!slices.Equal(plan.LockedWiringFiles, planRev.LockedWiringFiles) ||
		!reflect.DeepEqual(plan.RatchetCeilings, planRev.RatchetCeilings) {
		t.Fatalf("BuildPlan not deterministic across symbol order permutation")
	}
}

// AC2, AC3, AC4: Hard cap enforcement across 10,571L symbol monoliths, 5 monoliths (<=60),
// routes-only monoliths, and nil/empty-analysis line-budgeted fallbacks.
func TestBuildPlanHardCapAllDecompositionPaths(t *testing.T) {
	makeHugeSymbols := func(count int) []model.SymbolInfo {
		syms := make([]model.SymbolInfo, 0, count)
		for i := 0; i < count; i++ {
			start := i*50 + 1
			syms = append(syms, model.SymbolInfo{
				Name:        fmt.Sprintf("Sym%03d", i+1),
				Kind:        "func",
				StartLine:   start,
				EndLine:     start + 49,
				ClusterHint: fmt.Sprintf("mod%02d_op%d", i%70, i/70),
			})
		}
		return syms
	}

	t.Run("single_10571L_210_symbol_monolith", func(t *testing.T) {
		syms := makeHugeSymbols(210)
		report := planner.ScoreRepository("/tmp/huge10k", []model.FileMetrics{
			{
				RelPath:   "src/giant.py",
				Language:  "python",
				LineCount: 10571,
				Analysis: &model.FileAnalysis{
					RelPath:   "src/giant.py",
					Language:  "python",
					LineCount: 10571,
					Symbols:   syms,
				},
			},
		}, planner.DefaultTargetLines)

		plan, err := planner.BuildPlan(report, 5)
		if err != nil {
			t.Fatalf("BuildPlan(10571L) unexpected error: %v", err)
		}
		p2 := phase2TicketsFor(plan.Tickets, "src/giant.py")
		if len(p2) < 1 || len(p2) > 12 {
			t.Fatalf("10571L monolith emitted %d Phase 2 tickets, want 1..12", len(p2))
		}
		var all strings.Builder
		for _, tk := range p2 {
			assertValidLOCRange(t, tk)
			all.WriteString(" ")
			all.WriteString(tk.BodyMarkdown)
		}
		bodyText := all.String()
		for _, s := range syms {
			if !strings.Contains(bodyText, s.Name) {
				t.Errorf("10571L monolith missing symbol %q in Phase 2 bodies", s.Name)
			}
		}
		assertPhase2Disjoint(t, p2)
	})

	t.Run("five_10571L_monoliths_cap_at_60_phase2", func(t *testing.T) {
		files := make([]model.FileMetrics, 0, 5)
		for i := 1; i <= 5; i++ {
			rel := fmt.Sprintf("services/svc%d/monolith.go", i)
			files = append(files, model.FileMetrics{
				RelPath:         rel,
				Language:        "go",
				LineCount:       10571,
				CommitsInWindow: 10 + i,
				Analysis: &model.FileAnalysis{
					RelPath:   rel,
					Language:  "go",
					LineCount: 10571,
					Symbols:   makeHugeSymbols(200),
				},
			})
		}
		report := planner.ScoreRepository("/tmp/five-monoliths", files, planner.DefaultTargetLines)
		plan, err := planner.BuildPlan(report, 5)
		if err != nil {
			t.Fatalf("BuildPlan(5 monoliths) unexpected error: %v", err)
		}
		allP2 := phase2TicketsFor(plan.Tickets, "")
		if len(allP2) < 5 || len(allP2) > 60 {
			t.Fatalf("5 monoliths emitted %d total Phase 2 tickets, want 5..60", len(allP2))
		}
		byTarget := map[string]int{}
		for _, tk := range allP2 {
			byTarget[tk.TargetFile]++
		}
		for target, count := range byTarget {
			if count > 12 {
				t.Errorf("hotspot %s emitted %d Phase 2 tickets, want <= 12", target, count)
			}
		}
		assertPhase2Disjoint(t, allP2)
		assertDAGTopologicalOrder(t, plan.Tickets)
	})

	t.Run("routes_only_25_groups_capped", func(t *testing.T) {
		routes := make([]string, 0, 25)
		for i := 1; i <= 25; i++ {
			routes = append(routes, fmt.Sprintf("GET /api/v1/resource%02d", i))
		}
		report := planner.ScoreRepository("/tmp/routes-many", []model.FileMetrics{
			{
				RelPath:   "internal/http/router.go",
				Language:  "go",
				LineCount: 4000,
				Analysis: &model.FileAnalysis{
					RelPath:   "internal/http/router.go",
					Language:  "go",
					LineCount: 4000,
					Routes:    routes,
				},
			},
		}, planner.DefaultTargetLines)

		planDef, err := planner.BuildPlan(report, 5)
		if err != nil {
			t.Fatalf("BuildPlan(routes-only) unexpected error: %v", err)
		}
		p2Def := phase2TicketsFor(planDef.Tickets, "internal/http/router.go")
		if len(p2Def) < 1 || len(p2Def) > 12 {
			t.Fatalf("routes-only 25 groups emitted %d Phase 2 tickets, want 1..12", len(p2Def))
		}
		var bodies strings.Builder
		for _, tk := range p2Def {
			bodies.WriteString(" ")
			bodies.WriteString(tk.BodyMarkdown)
		}
		for _, r := range routes {
			if !strings.Contains(bodies.String(), r) {
				t.Errorf("routes-only cap lost route %q", r)
			}
		}
		assertPhase2Disjoint(t, p2Def)

		planCustom, err := planner.BuildPlanWithOptions(report, planner.PlanOptions{MaxHotspots: 5, MaxLeavesPerHotspot: 4})
		if err != nil {
			t.Fatalf("BuildPlanWithOptions(routes-only, 4) unexpected error: %v", err)
		}
		p2Custom := phase2TicketsFor(planCustom.Tickets, "internal/http/router.go")
		if len(p2Custom) < 1 || len(p2Custom) > 4 {
			t.Fatalf("routes-only maxLeaves=4 emitted %d Phase 2 tickets, want 1..4", len(p2Custom))
		}
		assertPhase2Disjoint(t, p2Custom)
	})

	t.Run("nil_and_empty_analysis_10571L_capped", func(t *testing.T) {
		for _, tc := range []struct {
			name     string
			relPath  string
			analysis *model.FileAnalysis
		}{
			{name: "nil_analysis", relPath: "legacy/blob10k.go", analysis: nil},
			{
				name:    "empty_analysis",
				relPath: "legacy/empty10k.go",
				analysis: &model.FileAnalysis{
					RelPath:   "legacy/empty10k.go",
					Language:  "go",
					LineCount: 10571,
				},
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				report := planner.ScoreRepository("/tmp/fallback10k", []model.FileMetrics{
					{
						RelPath:   tc.relPath,
						Language:  "go",
						LineCount: 10571,
						Analysis:  tc.analysis,
					},
				}, planner.DefaultTargetLines)

				planDef, err := planner.BuildPlan(report, 5)
				if err != nil {
					t.Fatalf("BuildPlan(%s) unexpected error: %v", tc.name, err)
				}
				p2Def := phase2TicketsFor(planDef.Tickets, tc.relPath)
				if len(p2Def) < 1 || len(p2Def) > 12 {
					t.Fatalf("10571L %s emitted %d Phase 2 tickets, want 1..12", tc.name, len(p2Def))
				}
				for _, tk := range p2Def {
					assertValidLOCRange(t, tk)
				}
				assertPhase2Disjoint(t, p2Def)

				plan5, err := planner.BuildPlanWithOptions(report, planner.PlanOptions{MaxHotspots: 5, MaxLeavesPerHotspot: 5})
				if err != nil {
					t.Fatalf("BuildPlanWithOptions(%s, 5) unexpected error: %v", tc.name, err)
				}
				p2Five := phase2TicketsFor(plan5.Tickets, tc.relPath)
				if len(p2Five) != 5 {
					t.Fatalf("10571L %s maxLeaves=5 emitted %d Phase 2 tickets, want 5", tc.name, len(p2Five))
				}
				assertPhase2Disjoint(t, p2Five)
			})
		}
	})
}

// AC2, AC3, AC4: Preserves small distinct clusters with exact LOC ranges, and groups
// unhinted symbols sharing domain prefixes into cohesive leaves.
func TestBuildPlanCohesionSmallClustersAndPrefixGrouping(t *testing.T) {
	t.Run("exact_loc_ranges_on_four_distinct_clusters", func(t *testing.T) {
		report := planner.ScoreRepository("/tmp/api-loc", []model.FileMetrics{
			{
				RelPath:   "internal/api/server.go",
				Language:  "go",
				LineCount: 360,
				Analysis: &model.FileAnalysis{
					RelPath:   "internal/api/server.go",
					Language:  "go",
					LineCount: 360,
					Symbols: []model.SymbolInfo{
						{Name: "VerifyToken", Kind: "func", StartLine: 10, EndLine: 60, ClusterHint: "auth"},
						{Name: "ChargeCard", Kind: "func", StartLine: 65, EndLine: 120, ClusterHint: "billing"},
						{Name: "ListUsers", Kind: "func", StartLine: 125, EndLine: 185, ClusterHint: "users"},
						{Name: "GetOrder", Kind: "func", StartLine: 190, EndLine: 250, ClusterHint: "orders"},
					},
				},
			},
		}, planner.DefaultTargetLines)

		// Explicit MaxLeavesPerHotspot=12 preserves all 4 distinct cluster leaves on a 260L file.
		plan, err := planner.BuildPlanWithOptions(report, planner.PlanOptions{MaxHotspots: 5, MaxLeavesPerHotspot: planner.DefaultMaxLeavesPerHotspot})
		if err != nil {
			t.Fatalf("BuildPlan unexpected error: %v", err)
		}
		p2 := phase2TicketsFor(plan.Tickets, "internal/api/server.go")
		if len(p2) != 4 {
			t.Fatalf("expected 4 distinct clusters preserved, got %d", len(p2))
		}
		wantRanges := map[string]string{
			"VerifyToken": "L10-L60 (~51L est)",
			"ChargeCard":  "L65-L120 (~56L est)",
			"ListUsers":   "L125-L185 (~61L est)",
			"GetOrder":    "L190-L250 (~61L est)",
		}
		for _, tk := range p2 {
			assertValidLOCRange(t, tk)
			for sym, wantRange := range wantRanges {
				if strings.Contains(tk.BodyMarkdown, sym) && !strings.Contains(tk.BodyMarkdown, wantRange) {
					t.Errorf("ticket %s for %s missing expected LOC range %q: %q", tk.TicketID, sym, wantRange, tk.BodyMarkdown)
				}
			}
		}
	})

	t.Run("groups_unhinted_symbols_by_shared_domain_prefix", func(t *testing.T) {
		syms := []model.SymbolInfo{
			{Name: "AuthLogin", Kind: "func", StartLine: 1, EndLine: 30},
			{Name: "AuthLogout", Kind: "func", StartLine: 31, EndLine: 60},
			{Name: "AuthRefresh", Kind: "func", StartLine: 61, EndLine: 90},
			{Name: "AuthVerify", Kind: "func", StartLine: 91, EndLine: 120},
			{Name: "BillingCharge", Kind: "func", StartLine: 121, EndLine: 150},
			{Name: "BillingRefund", Kind: "func", StartLine: 151, EndLine: 180},
			{Name: "BillingInvoice", Kind: "func", StartLine: 181, EndLine: 210},
			{Name: "BillingTax", Kind: "func", StartLine: 211, EndLine: 240},
			{Name: "UsersList", Kind: "func", StartLine: 241, EndLine: 270},
			{Name: "UsersGet", Kind: "func", StartLine: 271, EndLine: 300},
			{Name: "UsersCreate", Kind: "func", StartLine: 301, EndLine: 330},
			{Name: "UsersDelete", Kind: "func", StartLine: 331, EndLine: 360},
		}
		report := planner.ScoreRepository("/tmp/prefix-group", []model.FileMetrics{
			{
				RelPath:   "internal/app/handlers.go",
				Language:  "go",
				LineCount: 380,
				Analysis: &model.FileAnalysis{
					RelPath:   "internal/app/handlers.go",
					Language:  "go",
					LineCount: 380,
					Symbols:   syms,
				},
			},
		}, planner.DefaultTargetLines)

		plan, err := planner.BuildPlan(report, 5)
		if err != nil {
			t.Fatalf("BuildPlan unexpected error: %v", err)
		}
		p2 := phase2TicketsFor(plan.Tickets, "internal/app/handlers.go")
		if len(p2) != 3 {
			t.Fatalf("expected 3 cohesive domain leaves (auth/billing/users), got %d: %+v", len(p2), p2)
		}
		for _, wantDom := range []string{"auth", "billing", "users"} {
			found := false
			for _, tk := range p2 {
				if strings.Contains(strings.ToLower(strings.Join(tk.AssignedFiles, " ")), wantDom) {
					found = true
					assertValidLOCRange(t, tk)
					break
				}
			}
			if !found {
				t.Errorf("missing cohesive domain leaf for %q in %+v", wantDom, p2)
			}
		}
		assertPhase2Disjoint(t, p2)
	})
}

// AC6: Surfaces contract tests with literal hotspot path reads in Phase 3 ticket body and acceptance criteria.
func TestBuildPlanContractTestReferencesInPhase3(t *testing.T) {
	root := t.TempDir()
	writeFile := func(rel, content string) {
		t.Helper()
		full := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatalf("MkdirAll(%s): %v", rel, err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatalf("WriteFile(%s): %v", rel, err)
		}
	}

	writeFile("tests/test_z_contract.py", `from pathlib import Path
def test_api_contract():
    text = (ROOT / "api" / "client.ts").read_text()
    assert "fetchModels" in text
`)
	writeFile("tests/test_a_contract.py", `def test_full_path_contract():
    with open("dashboard/frontend/src/api/client.ts") as fh:
        assert fh.read()
`)
	writeFile("frontend/src/api/client.test.ts", `import { fetchModels } from "./client.ts";
test("normal import only", () => {
  expect(fetchModels).toBeDefined();
});
`)

	report := planner.ScoreRepository(root, []model.FileMetrics{
		{
			RelPath:   "dashboard/frontend/src/api/client.ts",
			Language:  "typescript",
			LineCount: 380,
			Analysis: &model.FileAnalysis{
				RelPath:   "dashboard/frontend/src/api/client.ts",
				Language:  "typescript",
				LineCount: 380,
				Symbols: []model.SymbolInfo{
					{Name: "fetchModels", Kind: "func", StartLine: 1, EndLine: 90, ClusterHint: "models"},
					{Name: "fetchRuns", Kind: "func", StartLine: 91, EndLine: 190, ClusterHint: "runs"},
				},
			},
		},
		{
			RelPath:   "backend/worker.py",
			Language:  "python",
			LineCount: 320,
			Analysis: &model.FileAnalysis{
				RelPath:   "backend/worker.py",
				Language:  "python",
				LineCount: 320,
				Symbols: []model.SymbolInfo{
					{Name: "run_job", Kind: "func", StartLine: 1, EndLine: 100, ClusterHint: "jobs"},
					{Name: "flush_queue", Kind: "func", StartLine: 101, EndLine: 200, ClusterHint: "queue"},
				},
			},
		},
		{RelPath: "tests/test_z_contract.py", Language: "python", LineCount: 20, IsTest: true},
		{RelPath: "tests/test_a_contract.py", Language: "python", LineCount: 20, IsTest: true},
		{RelPath: "frontend/src/api/client.test.ts", Language: "typescript", LineCount: 15, IsTest: true},
	}, planner.DefaultTargetLines)

	plan, err := planner.BuildPlanWithOptions(report, planner.PlanOptions{MaxHotspots: 5, MaxLeavesPerHotspot: 12})
	if err != nil {
		t.Fatalf("BuildPlanWithOptions unexpected error: %v", err)
	}

	const heading = "## Contract Tests Reading This File Directly"
	var sawClientP3, sawWorkerP3 bool
	for _, tk := range plan.Tickets {
		switch {
		case tk.TargetFile == "dashboard/frontend/src/api/client.ts" && tk.Phase == 3:
			sawClientP3 = true
			if tk.Area != "slim-facade-and-lock" {
				t.Fatalf("Phase 3 Area = %q, want slim-facade-and-lock", tk.Area)
			}
			if !strings.Contains(tk.BodyMarkdown, heading) {
				t.Fatalf("Phase 3 BodyMarkdown missing %q:\n%s", heading, tk.BodyMarkdown)
			}
			idxA := strings.Index(tk.BodyMarkdown, "tests/test_a_contract.py")
			idxZ := strings.Index(tk.BodyMarkdown, "tests/test_z_contract.py")
			if idxA < 0 || idxZ < 0 || idxA >= idxZ {
				t.Errorf("Phase 3 BodyMarkdown should list contract tests in sorted order:\n%s", tk.BodyMarkdown)
			}
			if strings.Contains(tk.BodyMarkdown, "frontend/src/api/client.test.ts") {
				t.Errorf("Phase 3 BodyMarkdown must exclude normal-import test:\n%s", tk.BodyMarkdown)
			}
			foundAC := false
			for _, ac := range tk.AcceptanceCriteria {
				lower := strings.ToLower(ac)
				if strings.Contains(lower, "submodule") && (strings.Contains(lower, "contract") || strings.Contains(lower, "test")) {
					foundAC = true
					break
				}
			}
			if !foundAC {
				t.Errorf("Phase 3 AcceptanceCriteria missing update-contract-tests criterion: %v", tk.AcceptanceCriteria)
			}
		case tk.TargetFile == "dashboard/frontend/src/api/client.ts" && tk.Phase != 3:
			if strings.Contains(tk.BodyMarkdown, heading) {
				t.Errorf("Phase %d ticket %s should not contain %q", tk.Phase, tk.TicketID, heading)
			}
		case tk.TargetFile == "backend/worker.py" && tk.Phase == 3:
			sawWorkerP3 = true
			if strings.Contains(tk.BodyMarkdown, heading) {
				t.Errorf("unreferenced hotspot Phase 3 ticket should not contain %q:\n%s", heading, tk.BodyMarkdown)
			}
		}
	}
	if !sawClientP3 || !sawWorkerP3 {
		t.Fatalf("missing Phase 3 tickets: client=%v worker=%v", sawClientP3, sawWorkerP3)
	}
}

func writeTestRepoFile(t *testing.T, root, rel, content string) {
	t.Helper()
	full := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatalf("MkdirAll(%s): %v", rel, err)
	}
	if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
		t.Fatalf("WriteFile(%s): %v", rel, err)
	}
}

// AC1: Oversized Python leaves (estLines > maxUnitLines) emit disjoint subpackage paths + <=150L guidance,
// while <=150L Python leaves and non-Python leaves keep flat module paths.
func TestBuildPlanPythonSubpackageDecomposition(t *testing.T) {
	t.Run("oversized_python_leaves_emit_subpackage_paths_and_guidance", func(t *testing.T) {
		syms := make([]model.SymbolInfo, 0, 24)
		domains := []string{"sessions", "workers", "events", "metrics"}
		line := 1
		for _, dom := range domains {
			for i := 1; i <= 6; i++ {
				syms = append(syms, model.SymbolInfo{
					Name:        fmt.Sprintf("handle_%s_%02d", dom, i),
					Kind:        "func",
					StartLine:   line,
					EndLine:     line + 99,
					ClusterHint: fmt.Sprintf("%s_part%d", dom, i),
				})
				line += 100
			}
		}
		report := planner.ScoreRepository(t.TempDir(), []model.FileMetrics{
			{
				RelPath:   "src/control_plane/order_state.py",
				Language:  "python",
				LineCount: 2400,
				Analysis: &model.FileAnalysis{
					RelPath:   "src/control_plane/order_state.py",
					Language:  "python",
					LineCount: 2400,
					Symbols:   syms,
				},
			},
		}, planner.DefaultTargetLines)

		plan, err := planner.BuildPlanWithOptions(report, planner.PlanOptions{MaxHotspots: 5, MaxLeavesPerHotspot: 4})
		if err != nil {
			t.Fatalf("BuildPlanWithOptions unexpected error: %v", err)
		}
		p2 := phase2TicketsFor(plan.Tickets, "src/control_plane/order_state.py")
		if len(p2) != 4 {
			t.Fatalf("expected 4 Phase 2 tickets, got %d: %+v", len(p2), p2)
		}
		for _, tk := range p2 {
			assertValidLOCRange(t, tk)
			hasSubpkgDir := false
			hasInitPy := false
			for _, af := range tk.AssignedFiles {
				if strings.HasPrefix(af, "src/control_plane/order_state_") && strings.HasSuffix(af, "/") {
					hasSubpkgDir = true
				}
				if strings.HasPrefix(af, "src/control_plane/order_state_") && strings.HasSuffix(af, "/__init__.py") {
					hasInitPy = true
				}
				if strings.HasPrefix(af, "src/control_plane/order_state_") && strings.HasSuffix(af, ".py") && !strings.HasSuffix(af, "/__init__.py") {
					t.Errorf("oversized Python leaf %s assigned flat module %q instead of subpackage", tk.TicketID, af)
				}
			}
			if !hasSubpkgDir || !hasInitPy {
				t.Errorf("oversized Python leaf %s AssignedFiles = %v, want subpackage dir + __init__.py", tk.TicketID, tk.AssignedFiles)
			}
			combined := strings.ToLower(tk.BodyMarkdown + " " + strings.Join(tk.AcceptanceCriteria, " "))
			if !strings.Contains(combined, "subpackage") || !strings.Contains(combined, "__init__.py") || !strings.Contains(combined, "300") {
				t.Errorf("oversized Python leaf %s missing subpackage <=300L guidance: body=%q ac=%v", tk.TicketID, tk.BodyMarkdown, tk.AcceptanceCriteria)
			}
		}
		assertPhase2Disjoint(t, p2)
		assertDAGTopologicalOrder(t, plan.Tickets)
	})

	t.Run("boundary_300L_stays_flat_while_301L_becomes_subpackage", func(t *testing.T) {
		report := planner.ScoreRepository(t.TempDir(), []model.FileMetrics{
			{
				RelPath:   "src/pkg/order_state.py",
				Language:  "python",
				LineCount: 620,
				Analysis: &model.FileAnalysis{
					RelPath:   "src/pkg/order_state.py",
					Language:  "python",
					LineCount: 620,
					Symbols: []model.SymbolInfo{
						{Name: "exact_fn", Kind: "func", StartLine: 1, EndLine: 300, ClusterHint: "exact"},
						{Name: "heavy_a", Kind: "func", StartLine: 301, EndLine: 451, ClusterHint: "heavy_a"},
						{Name: "heavy_b", Kind: "func", StartLine: 452, EndLine: 601, ClusterHint: "heavy_b"},
					},
				},
			},
		}, planner.DefaultTargetLines)

		plan, err := planner.BuildPlanWithOptions(report, planner.PlanOptions{MaxHotspots: 5, MaxLeavesPerHotspot: 2})
		if err != nil {
			t.Fatalf("BuildPlanWithOptions unexpected error: %v", err)
		}
		p2 := phase2TicketsFor(plan.Tickets, "src/pkg/order_state.py")
		if len(p2) != 2 {
			t.Fatalf("expected 2 Phase 2 tickets, got %d: %+v", len(p2), p2)
		}
		var sawExactFlat, sawHeavySubpkg bool
		for _, tk := range p2 {
			if slices.Contains(tk.AssignedFiles, "src/pkg/order_state_exact.py") {
				sawExactFlat = true
			}
			if slices.Contains(tk.AssignedFiles, "src/pkg/order_state_heavy/") && slices.Contains(tk.AssignedFiles, "src/pkg/order_state_heavy/__init__.py") {
				sawHeavySubpkg = true
			}
		}
		if !sawExactFlat {
			t.Errorf("300L Python leaf should stay flat src/pkg/order_state_exact.py; tickets=%+v", p2)
		}
		if !sawHeavySubpkg {
			t.Errorf("301L Python leaf should emit subpackage src/pkg/order_state_heavy/ + __init__.py; tickets=%+v", p2)
		}
	})

	t.Run("custom_max_unit_lines_controls_subpackage_threshold", func(t *testing.T) {
		report := planner.ScoreRepository(t.TempDir(), []model.FileMetrics{
			{
				RelPath:   "src/pkg/order_state.py",
				Language:  "python",
				LineCount: 360,
				Analysis: &model.FileAnalysis{
					RelPath:   "src/pkg/order_state.py",
					Language:  "python",
					LineCount: 360,
					Symbols: []model.SymbolInfo{
						{Name: "small_fn", Kind: "func", StartLine: 1, EndLine: 90, ClusterHint: "small"},
						{Name: "medium_fn", Kind: "func", StartLine: 91, EndLine: 200, ClusterHint: "medium"},
					},
				},
			},
		}, planner.DefaultTargetLines)

		plan, err := planner.BuildPlanWithOptions(report, planner.PlanOptions{MaxHotspots: 5, MaxLeavesPerHotspot: 12, MaxUnitLines: 100})
		if err != nil {
			t.Fatalf("BuildPlanWithOptions(MaxUnitLines=100) unexpected error: %v", err)
		}
		p2 := phase2TicketsFor(plan.Tickets, "src/pkg/order_state.py")
		if len(p2) != 2 {
			t.Fatalf("expected 2 Phase 2 tickets, got %d: %+v", len(p2), p2)
		}
		var sawSmallFlat, sawMediumSubpkg bool
		for _, tk := range p2 {
			if slices.Contains(tk.AssignedFiles, "src/pkg/order_state_small.py") {
				sawSmallFlat = true
			}
			if slices.Contains(tk.AssignedFiles, "src/pkg/order_state_medium/") && slices.Contains(tk.AssignedFiles, "src/pkg/order_state_medium/__init__.py") {
				sawMediumSubpkg = true
				if !strings.Contains(tk.BodyMarkdown, "100") {
					t.Errorf("custom MaxUnitLines=100 subpackage body should mention 100L cap: %q", tk.BodyMarkdown)
				}
			}
		}
		if !sawSmallFlat || !sawMediumSubpkg {
			t.Fatalf("MaxUnitLines=100 threshold failed: smallFlat=%v mediumSubpkg=%v; tickets=%+v", sawSmallFlat, sawMediumSubpkg, p2)
		}
	})

	t.Run("root_level_python_subpackage_and_non_python_control", func(t *testing.T) {
		report := planner.ScoreRepository(t.TempDir(), []model.FileMetrics{
			{
				RelPath:   "order_state.py",
				Language:  "",
				LineCount: 400,
				Analysis: &model.FileAnalysis{
					RelPath:   "order_state.py",
					LineCount: 400,
					Symbols: []model.SymbolInfo{
						{Name: "job_a", Kind: "func", StartLine: 1, EndLine: 180, ClusterHint: "jobs_a"},
						{Name: "job_b", Kind: "func", StartLine: 181, EndLine: 360, ClusterHint: "jobs_b"},
					},
				},
			},
			{
				RelPath:   "internal/app/mega.go",
				Language:  "go",
				LineCount: 400,
				Analysis: &model.FileAnalysis{
					RelPath:   "internal/app/mega.go",
					Language:  "go",
					LineCount: 400,
					Symbols: []model.SymbolInfo{
						{Name: "JobA", Kind: "func", StartLine: 1, EndLine: 180, ClusterHint: "jobs_a"},
						{Name: "JobB", Kind: "func", StartLine: 181, EndLine: 360, ClusterHint: "jobs_b"},
					},
				},
			},
			{
				RelPath:   "lib/mega.rb",
				Language:  "ruby",
				LineCount: 400,
				Analysis: &model.FileAnalysis{
					RelPath:   "lib/mega.rb",
					Language:  "ruby",
					LineCount: 400,
					Symbols: []model.SymbolInfo{
						{Name: "job_a", Kind: "func", StartLine: 1, EndLine: 180, ClusterHint: "jobs_a"},
						{Name: "job_b", Kind: "func", StartLine: 181, EndLine: 360, ClusterHint: "jobs_b"},
					},
				},
			},
		}, planner.DefaultTargetLines)

		plan, err := planner.BuildPlanWithOptions(report, planner.PlanOptions{MaxHotspots: 5, MaxLeavesPerHotspot: 1})
		if err != nil {
			t.Fatalf("BuildPlanWithOptions unexpected error: %v", err)
		}
		pyP2 := phase2TicketsFor(plan.Tickets, "order_state.py")
		if len(pyP2) != 1 {
			t.Fatalf("expected 1 root Python Phase 2 ticket, got %d", len(pyP2))
		}
		if !slices.Contains(pyP2[0].AssignedFiles, "order_state_jobs/") || !slices.Contains(pyP2[0].AssignedFiles, "order_state_jobs/__init__.py") {
			t.Fatalf("root Python subpackage AssignedFiles = %v, want order_state_jobs/ + order_state_jobs/__init__.py", pyP2[0].AssignedFiles)
		}
		goP2 := phase2TicketsFor(plan.Tickets, "internal/app/mega.go")
		if len(goP2) != 1 {
			t.Fatalf("expected 1 Go Phase 2 ticket, got %d", len(goP2))
		}
		if !slices.Contains(goP2[0].AssignedFiles, "internal/app/mega_jobs/") {
			t.Errorf("oversized Go leaf AssignedFiles = %v, want internal/app/mega_jobs/", goP2[0].AssignedFiles)
		}
		for _, af := range goP2[0].AssignedFiles {
			if strings.Contains(af, "__init__.py") {
				t.Errorf("Go leaf must not emit Python __init__.py path: %q", af)
			}
		}
		rbP2 := phase2TicketsFor(plan.Tickets, "lib/mega.rb")
		if len(rbP2) != 1 {
			t.Fatalf("expected 1 Ruby Phase 2 ticket, got %d", len(rbP2))
		}
		if !slices.Contains(rbP2[0].AssignedFiles, "lib/mega_jobs.rb") || !slices.Contains(rbP2[0].AssignedFiles, "lib/mega_jobs_test.rb") {
			t.Errorf("unsupported generic language leaf AssignedFiles = %v, want flat lib/mega_jobs.rb + lib/mega_jobs_test.rb", rbP2[0].AssignedFiles)
		}
		for _, af := range rbP2[0].AssignedFiles {
			if strings.HasSuffix(af, "/") || strings.Contains(af, "__init__.py") {
				t.Errorf("unsupported generic language leaf should stay flat, got %q", af)
			}
		}
	})
}

// AC2: Python repos with tests/unit/ (on disk or in report.Files) or pyproject.toml testpaths=["tests"]
// place generated Phase 0 and Phase 2 tests in tests/unit/test_*.py instead of under src/.
func TestBuildPlanPythonTestsUnitPlacement(t *testing.T) {
	makePyFile := func(rel string) model.FileMetrics {
		return model.FileMetrics{
			RelPath:   rel,
			Language:  "python",
			LineCount: 360,
			Analysis: &model.FileAnalysis{
				RelPath:   rel,
				Language:  "python",
				LineCount: 360,
				Symbols: []model.SymbolInfo{
					{Name: "save_session", Kind: "func", StartLine: 1, EndLine: 90, ClusterHint: "sessions"},
					{Name: "emit_event_a", Kind: "func", StartLine: 91, EndLine: 180, ClusterHint: "events_a"},
					{Name: "emit_event_b", Kind: "func", StartLine: 181, EndLine: 270, ClusterHint: "events_b"},
				},
			},
		}
	}

	assertTestsInTestsUnit := func(t *testing.T, plan model.MigrationPlan, target string) {
		t.Helper()
		var sawP0, sawP2 bool
		for _, tk := range plan.Tickets {
			if tk.TargetFile != target {
				continue
			}
			switch tk.Phase {
			case 0:
				sawP0 = true
				if !slices.Equal(tk.AssignedFiles, []string{"tests/unit/test_order_state_characterization.py"}) {
					t.Errorf("Phase 0 AssignedFiles = %v, want [tests/unit/test_order_state_characterization.py]", tk.AssignedFiles)
				}
			case 2:
				sawP2 = true
				foundTest := false
				for _, af := range tk.AssignedFiles {
					if strings.HasPrefix(af, "src/") && strings.Contains(af, "test_") {
						t.Errorf("Phase 2 ticket %s placed test under src/: %q", tk.TicketID, af)
					}
					if strings.HasPrefix(af, "tests/unit/test_order_state_") && strings.HasSuffix(af, ".py") {
						foundTest = true
					}
				}
				if !foundTest {
					t.Errorf("Phase 2 ticket %s missing tests/unit/test_order_state_*.py in %v", tk.TicketID, tk.AssignedFiles)
				}
			}
		}
		if !sawP0 || !sawP2 {
			t.Fatalf("missing phases for %s: p0=%v p2=%v", target, sawP0, sawP2)
		}
	}

	t.Run("tests_unit_dir_on_disk", func(t *testing.T) {
		root := t.TempDir()
		if err := os.MkdirAll(filepath.Join(root, "tests", "unit"), 0o755); err != nil {
			t.Fatalf("MkdirAll: %v", err)
		}
		report := planner.ScoreRepository(root, []model.FileMetrics{makePyFile("src/control_plane/order_state.py")}, planner.DefaultTargetLines)
		plan, err := planner.BuildPlanWithOptions(report, planner.PlanOptions{MaxHotspots: 5, MaxLeavesPerHotspot: 2})
		if err != nil {
			t.Fatalf("BuildPlanWithOptions unexpected error: %v", err)
		}
		assertTestsInTestsUnit(t, plan, "src/control_plane/order_state.py")
	})

	t.Run("tests_unit_in_report_files_without_disk_dir", func(t *testing.T) {
		report := planner.ScoreRepository("/tmp/nonexistent-py-tests-unit", []model.FileMetrics{
			makePyFile("src/control_plane/order_state.py"),
			{RelPath: "tests/unit/test_existing.py", Language: "python", LineCount: 40, IsTest: true},
		}, planner.DefaultTargetLines)
		plan, err := planner.BuildPlanWithOptions(report, planner.PlanOptions{MaxHotspots: 5, MaxLeavesPerHotspot: 2})
		if err != nil {
			t.Fatalf("BuildPlanWithOptions unexpected error: %v", err)
		}
		assertTestsInTestsUnit(t, plan, "src/control_plane/order_state.py")
	})

	t.Run("pyproject_testpaths_tests_multiline", func(t *testing.T) {
		root := t.TempDir()
		writeTestRepoFile(t, root, "pyproject.toml", "[tool.pytest.ini_options]\ntestpaths = [\n  \"tests\",\n]\n")
		report := planner.ScoreRepository(root, []model.FileMetrics{makePyFile("src/control_plane/order_state.py")}, planner.DefaultTargetLines)
		plan, err := planner.BuildPlanWithOptions(report, planner.PlanOptions{MaxHotspots: 5, MaxLeavesPerHotspot: 2})
		if err != nil {
			t.Fatalf("BuildPlanWithOptions unexpected error: %v", err)
		}
		assertTestsInTestsUnit(t, plan, "src/control_plane/order_state.py")
	})

	t.Run("two_hotspots_same_stem_deduplicated_in_tests_unit", func(t *testing.T) {
		root := t.TempDir()
		if err := os.MkdirAll(filepath.Join(root, "tests", "unit"), 0o755); err != nil {
			t.Fatalf("MkdirAll: %v", err)
		}
		report := planner.ScoreRepository(root, []model.FileMetrics{
			makePyFile("src/a/state.py"),
			makePyFile("src/b/state.py"),
		}, planner.DefaultTargetLines)
		plan, err := planner.BuildPlanWithOptions(report, planner.PlanOptions{MaxHotspots: 5, MaxLeavesPerHotspot: 2})
		if err != nil {
			t.Fatalf("BuildPlanWithOptions unexpected error: %v", err)
		}
		p0Tests := map[string]bool{}
		for _, tk := range plan.Tickets {
			if tk.Phase == 0 {
				if len(tk.AssignedFiles) != 1 || !strings.HasPrefix(tk.AssignedFiles[0], "tests/unit/test_state_") {
					t.Fatalf("Phase 0 AssignedFiles = %v, want tests/unit/test_state_*.py", tk.AssignedFiles)
				}
				if p0Tests[tk.AssignedFiles[0]] {
					t.Fatalf("duplicate Phase 0 test path across hotspots: %q", tk.AssignedFiles[0])
				}
				p0Tests[tk.AssignedFiles[0]] = true
			}
		}
		assertPhase2Disjoint(t, phase2TicketsFor(plan.Tickets, ""))
	})

	t.Run("no_tests_unit_keeps_adjacent_test_placement", func(t *testing.T) {
		root := t.TempDir()
		report := planner.ScoreRepository(root, []model.FileMetrics{makePyFile("src/pkg/order_state.py")}, planner.DefaultTargetLines)
		plan, err := planner.BuildPlan(report, 5)
		if err != nil {
			t.Fatalf("BuildPlan unexpected error: %v", err)
		}
		for _, tk := range plan.Tickets {
			if tk.Phase == 0 && !slices.Equal(tk.AssignedFiles, []string{"src/pkg/test_order_state_characterization.py"}) {
				t.Errorf("without tests/unit/, Phase 0 AssignedFiles = %v, want adjacent src/pkg/test_order_state_characterization.py", tk.AssignedFiles)
			}
			if tk.Phase == 2 {
				for _, af := range tk.AssignedFiles {
					if strings.HasPrefix(af, "tests/unit/") {
						t.Errorf("without tests/unit/, Phase 2 should not emit %q", af)
					}
				}
			}
		}
	})
}

// AC3: When pyproject.toml measures src/ coverage without omitting test files, Python Phase 0 tickets
// include an acceptance criterion to add omit = ["*/test_*.py", "*_test.py"] to [tool.coverage.run].
func TestBuildPlanPythonCoverageOmitAC(t *testing.T) {
	const wantOmit = `omit = ["*/test_*.py", "*_test.py"]`
	const wantSection = "[tool.coverage.run]"

	cases := []struct {
		name      string
		pyproject string
		wantAC    bool
	}{
		{
			name:      "coverage_run_source_src",
			pyproject: "[tool.coverage.run]\nsource = [\"src\"]\n",
			wantAC:    true,
		},
		{
			name:      "coverage_run_source_src_subpkg_multiline",
			pyproject: "[tool.coverage.run]\nsource = [\n  \"src/control_plane\",\n]\n",
			wantAC:    true,
		},
		{
			name:      "pytest_addopts_cov_src",
			pyproject: "[tool.pytest.ini_options]\naddopts = \"--cov=src --cov-report=term\"\n",
			wantAC:    true,
		},
		{
			name:      "coverage_run_already_omits_both_patterns",
			pyproject: "[tool.coverage.run]\nsource = [\"src\"]\nomit = [\"*/test_*.py\", \"*_test.py\"]\n",
			wantAC:    false,
		},
		{
			name:      "coverage_run_partial_omit_still_warns",
			pyproject: "[tool.coverage.run]\nsource = [\"src\"]\nomit = [\"tests/*\"]\n",
			wantAC:    true,
		},
		{
			name:      "coverage_run_non_src_source",
			pyproject: "[tool.coverage.run]\nsource = [\"lib\"]\n",
			wantAC:    false,
		},
		{
			name:      "no_pyproject",
			pyproject: "",
			wantAC:    false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			if tc.pyproject != "" {
				writeTestRepoFile(t, root, "pyproject.toml", tc.pyproject)
			}
			report := planner.ScoreRepository(root, []model.FileMetrics{
				{
					RelPath:   "src/control_plane/order_state.py",
					Language:  "python",
					LineCount: 360,
					Analysis: &model.FileAnalysis{
						RelPath:   "src/control_plane/order_state.py",
						Language:  "python",
						LineCount: 360,
						Symbols: []model.SymbolInfo{
							{Name: "load_state", Kind: "func", StartLine: 1, EndLine: 90, ClusterHint: "load"},
							{Name: "save_state", Kind: "func", StartLine: 91, EndLine: 180, ClusterHint: "save"},
						},
					},
				},
				{
					RelPath:   "internal/app/server.go",
					Language:  "go",
					LineCount: 360,
				},
			}, planner.DefaultTargetLines)

			plan, err := planner.BuildPlan(report, 5)
			if err != nil {
				t.Fatalf("BuildPlan unexpected error: %v", err)
			}
			var sawPyP0 bool
			for _, tk := range plan.Tickets {
				if tk.Phase != 0 {
					continue
				}
				joinedAC := strings.Join(tk.AcceptanceCriteria, "\n")
				hasOmitAC := strings.Contains(joinedAC, wantOmit) && strings.Contains(joinedAC, wantSection)
				if tk.TargetFile == "src/control_plane/order_state.py" {
					sawPyP0 = true
					if hasOmitAC != tc.wantAC {
						t.Errorf("Python Phase 0 hasOmitAC=%v, want %v; AC=%v", hasOmitAC, tc.wantAC, tk.AcceptanceCriteria)
					}
				} else if hasOmitAC {
					t.Errorf("non-Python Phase 0 ticket %s should not include Python coverage omit AC: %v", tk.TicketID, tk.AcceptanceCriteria)
				}
			}
			if !sawPyP0 {
				t.Fatalf("missing Python Phase 0 ticket")
			}
		})
	}
}

// AC4: Phase 1 and Phase 3 Python tickets specify the strict non-test <stem>_* pkgutil.iter_modules filter.
func TestBuildPlanPythonPkgutilDiscoveryFilter(t *testing.T) {
	wantFilter := `name.startswith("order_state_") and not name.startswith("test_") and name not in ("order_state_contracts", "order_state_registry")`

	report := planner.ScoreRepository(t.TempDir(), []model.FileMetrics{
		{
			RelPath:   "src/control_plane/order_state.py",
			Language:  "python",
			LineCount: 360,
			Analysis: &model.FileAnalysis{
				RelPath:   "src/control_plane/order_state.py",
				Language:  "python",
				LineCount: 360,
				Symbols: []model.SymbolInfo{
					{Name: "load_study", Kind: "func", StartLine: 1, EndLine: 90, ClusterHint: "load"},
					{Name: "save_study", Kind: "func", StartLine: 91, EndLine: 180, ClusterHint: "save"},
				},
			},
		},
		{
			RelPath:   "internal/srv/router.go",
			Language:  "go",
			LineCount: 360,
		},
	}, planner.DefaultTargetLines)

	plan, err := planner.BuildPlan(report, 5)
	if err != nil {
		t.Fatalf("BuildPlan unexpected error: %v", err)
	}

	var sawP1, sawP3 bool
	for _, tk := range plan.Tickets {
		if tk.TargetFile == "internal/srv/router.go" {
			if strings.Contains(tk.BodyMarkdown+strings.Join(tk.AcceptanceCriteria, " "), "pkgutil.iter_modules") {
				t.Errorf("Go ticket %s should not include pkgutil.iter_modules filter", tk.TicketID)
			}
			continue
		}
		if tk.Phase == 1 || tk.Phase == 3 {
			if tk.Phase == 1 {
				sawP1 = true
			}
			if tk.Phase == 3 {
				sawP3 = true
			}
			acText := strings.Join(tk.AcceptanceCriteria, "\n")
			if !strings.Contains(acText, "pkgutil.iter_modules") || !strings.Contains(acText, wantFilter) {
				t.Errorf("Python Phase %d AcceptanceCriteria missing strict pkgutil filter %q:\n%s", tk.Phase, wantFilter, acText)
			}
			if !strings.Contains(tk.BodyMarkdown, "pkgutil.iter_modules") || !strings.Contains(tk.BodyMarkdown, wantFilter) {
				t.Errorf("Python Phase %d BodyMarkdown missing strict pkgutil filter %q:\n%s", tk.Phase, wantFilter, tk.BodyMarkdown)
			}
		}
	}
	if !sawP1 || !sawP3 {
		t.Fatalf("missing Python Phase 1 or Phase 3 ticket: p1=%v p3=%v", sawP1, sawP3)
	}
}

// AC5: Combined Python brownfield scenario (subpackages + tests/unit/ + coverage omit + pkgutil filter)
// is deterministic across input permutations and race-free under concurrent BuildPlan calls.
func TestBuildPlanPythonBrownfieldDeterminismAndRaceSafety(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "tests", "unit"), 0o755); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	writeTestRepoFile(t, root, "pyproject.toml", "[tool.pytest.ini_options]\ntestpaths = [\"tests\"]\n\n[tool.coverage.run]\nsource = [\"src\"]\n")

	syms := []model.SymbolInfo{
		{Name: "load_study", Kind: "func", StartLine: 1, EndLine: 90, ClusterHint: "load"},
		{Name: "parse_a", Kind: "func", StartLine: 91, EndLine: 260, ClusterHint: "parse_a"},
		{Name: "parse_b", Kind: "func", StartLine: 261, EndLine: 430, ClusterHint: "parse_b"},
	}
	makeReport := func(list []model.SymbolInfo) model.ReadinessReport {
		return planner.ScoreRepository(root, []model.FileMetrics{
			{
				RelPath:   "src/control_plane/order_state.py",
				Language:  "python",
				LineCount: 450,
				Analysis: &model.FileAnalysis{
					RelPath:   "src/control_plane/order_state.py",
					Language:  "python",
					LineCount: 450,
					Symbols:   list,
				},
			},
		}, planner.DefaultTargetLines)
	}

	opts := planner.PlanOptions{MaxHotspots: 5, MaxLeavesPerHotspot: 2}
	planA, err := planner.BuildPlanWithOptions(makeReport(syms), opts)
	if err != nil {
		t.Fatalf("BuildPlanWithOptions(A): %v", err)
	}
	rev := slices.Clone(syms)
	slices.Reverse(rev)
	planB, err := planner.BuildPlanWithOptions(makeReport(rev), opts)
	if err != nil {
		t.Fatalf("BuildPlanWithOptions(B): %v", err)
	}
	if !reflect.DeepEqual(planA.Tickets, planB.Tickets) ||
		!slices.Equal(planA.LockedWiringFiles, planB.LockedWiringFiles) ||
		!reflect.DeepEqual(planA.RatchetCeilings, planB.RatchetCeilings) {
		t.Fatalf("Python brownfield plan not deterministic across symbol order permutation")
	}
	assertPhase2Disjoint(t, phase2TicketsFor(planA.Tickets, ""))
	assertDAGTopologicalOrder(t, planA.Tickets)

	// Confirm combined features are present in planA.
	wantFilter := `name.startswith("order_state_") and not name.startswith("test_") and name not in ("order_state_contracts", "order_state_registry")`
	var sawCovOmit, sawSubpkg, sawTestsUnit, sawFilterP1, sawFilterP3 bool
	for _, tk := range planA.Tickets {
		acText := strings.Join(tk.AcceptanceCriteria, "\n")
		switch tk.Phase {
		case 0:
			if slices.Equal(tk.AssignedFiles, []string{"tests/unit/test_order_state_characterization.py"}) {
				sawTestsUnit = true
			}
			if strings.Contains(acText, `omit = ["*/test_*.py", "*_test.py"]`) {
				sawCovOmit = true
			}
		case 1:
			if strings.Contains(acText, wantFilter) {
				sawFilterP1 = true
			}
		case 2:
			if slices.Contains(tk.AssignedFiles, "src/control_plane/order_state_parse/") &&
				slices.Contains(tk.AssignedFiles, "src/control_plane/order_state_parse/__init__.py") &&
				slices.Contains(tk.AssignedFiles, "tests/unit/test_order_state_parse.py") {
				sawSubpkg = true
			}
		case 3:
			if strings.Contains(acText, wantFilter) {
				sawFilterP3 = true
			}
		}
	}
	if !sawCovOmit || !sawSubpkg || !sawTestsUnit || !sawFilterP1 || !sawFilterP3 {
		t.Fatalf("combined brownfield checks failed: covOmit=%v subpkg=%v testsUnit=%v filterP1=%v filterP3=%v",
			sawCovOmit, sawSubpkg, sawTestsUnit, sawFilterP1, sawFilterP3)
	}

	var wg sync.WaitGroup
	errs := make(chan error, 8)
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			p, e := planner.BuildPlanWithOptions(makeReport(syms), opts)
			if e != nil {
				errs <- e
				return
			}
			if !reflect.DeepEqual(p, planA) {
				errs <- fmt.Errorf("concurrent Python BuildPlanWithOptions diverged")
			}
		}()
	}
	wg.Wait()
	close(errs)
	for e := range errs {
		t.Fatalf("concurrent error: %v", e)
	}
}

// AC1, AC4: Oversized TS/TSX/JSX Phase 2 leaves (>MaxUnitLines) assign disjoint <dir>/<stem_snake>/<leaf>/
// subfolders + colocated tests with <=MaxUnitLines guidance and zero barrel index.ts files, while <=MaxUnitLines stay flat.
func TestBuildPlanTSSubfolderDecomposition(t *testing.T) {
	t.Run("oversized_tsx_camel_case_emits_snake_subfolder_and_no_barrels", func(t *testing.T) {
		syms := make([]model.SymbolInfo, 0, 24)
		domains := []string{"metrics", "timeline", "agents", "logs"}
		line := 1
		for _, dom := range domains {
			for i := 1; i <= 6; i++ {
				syms = append(syms, model.SymbolInfo{
					Name:        fmt.Sprintf("render_%s_%02d", dom, i),
					Kind:        "component",
					StartLine:   line,
					EndLine:     line + 99,
					ClusterHint: fmt.Sprintf("%s_part%d", dom, i),
				})
				line += 100
			}
		}
		const target = "dashboard/frontend/src/components/SwarmDashboard.tsx"
		report := planner.ScoreRepository(t.TempDir(), []model.FileMetrics{
			{
				RelPath:   target,
				Language:  "typescript",
				LineCount: 2400,
				Analysis: &model.FileAnalysis{
					RelPath:   target,
					Language:  "typescript",
					LineCount: 2400,
					Symbols:   syms,
				},
			},
		}, planner.DefaultTargetLines)

		plan, err := planner.BuildPlanWithOptions(report, planner.PlanOptions{MaxHotspots: 5, MaxLeavesPerHotspot: 4})
		if err != nil {
			t.Fatalf("BuildPlanWithOptions unexpected error: %v", err)
		}
		p2 := phase2TicketsFor(plan.Tickets, target)
		if len(p2) != 4 {
			t.Fatalf("expected 4 Phase 2 tickets, got %d: %+v", len(p2), p2)
		}
		const wantPrefix = "dashboard/frontend/src/components/swarm_dashboard/"
		seenDomains := map[string]bool{}
		for _, tk := range p2 {
			assertValidLOCRange(t, tk)
			var subDir, testFile string
			for _, af := range tk.AssignedFiles {
				low := strings.ToLower(af)
				if strings.HasSuffix(low, "/index.ts") || strings.HasSuffix(low, "/index.tsx") || strings.HasSuffix(low, "/index.js") || strings.HasSuffix(low, "/index.jsx") {
					t.Errorf("TS/TSX leaf %s must not assign barrel file %q", tk.TicketID, af)
				}
				if strings.Contains(af, "__init__.py") {
					t.Errorf("TS/TSX leaf %s must not assign Python __init__.py %q", tk.TicketID, af)
				}
				if strings.HasPrefix(af, "dashboard/frontend/src/components/SwarmDashboard.") {
					t.Errorf("oversized TS/TSX leaf %s assigned flat file %q instead of subfolder", tk.TicketID, af)
				}
				if strings.HasPrefix(af, wantPrefix) && strings.HasSuffix(af, "/") {
					subDir = af
				}
				if strings.HasPrefix(af, wantPrefix) && strings.HasSuffix(af, ".test.tsx") {
					testFile = af
				}
			}
			if subDir == "" || testFile == "" {
				t.Fatalf("oversized TSX leaf %s AssignedFiles = %v, want %s<leaf>/ + colocated .test.tsx", tk.TicketID, tk.AssignedFiles, wantPrefix)
			}
			if !strings.HasPrefix(testFile, subDir) {
				t.Errorf("oversized TSX leaf %s test %q not colocated inside subfolder %q", tk.TicketID, testFile, subDir)
			}
			leafName := strings.TrimSuffix(strings.TrimPrefix(subDir, wantPrefix), "/")
			seenDomains[leafName] = true

			acText := strings.ToLower(strings.Join(tk.AcceptanceCriteria, "\n"))
			bodyText := strings.ToLower(tk.BodyMarkdown)
			for label, txt := range map[string]string{"AC": acText, "Body": bodyText} {
				if !strings.Contains(txt, "300") || !strings.Contains(txt, "subfolder") || !strings.Contains(txt, "index.ts") {
					t.Errorf("oversized TSX leaf %s %s missing <=300L subfolder / zero-barrel guidance: %q", tk.TicketID, label, txt)
				}
			}
		}
		for _, dom := range domains {
			if !seenDomains[dom] {
				t.Errorf("missing expected TS subfolder for domain %q; got %v", dom, seenDomains)
			}
		}
		assertPhase2Disjoint(t, p2)
		assertDAGTopologicalOrder(t, plan.Tickets)
	})

	t.Run("boundary_300L_stays_flat_while_301L_becomes_subfolder", func(t *testing.T) {
		const target = "src/api/ClientRouter.ts"
		report := planner.ScoreRepository(t.TempDir(), []model.FileMetrics{
			{
				RelPath:   target,
				Language:  "typescript",
				LineCount: 620,
				Analysis: &model.FileAnalysis{
					RelPath:   target,
					Language:  "typescript",
					LineCount: 620,
					Symbols: []model.SymbolInfo{
						{Name: "exactHandler", Kind: "function", StartLine: 1, EndLine: 300, ClusterHint: "exact"},
						{Name: "heavyPartA", Kind: "function", StartLine: 301, EndLine: 451, ClusterHint: "heavy_a"},
						{Name: "heavyPartB", Kind: "function", StartLine: 452, EndLine: 601, ClusterHint: "heavy_b"},
					},
				},
			},
		}, planner.DefaultTargetLines)

		plan, err := planner.BuildPlanWithOptions(report, planner.PlanOptions{MaxHotspots: 5, MaxLeavesPerHotspot: 2})
		if err != nil {
			t.Fatalf("BuildPlanWithOptions unexpected error: %v", err)
		}
		p2 := phase2TicketsFor(plan.Tickets, target)
		if len(p2) != 2 {
			t.Fatalf("expected 2 Phase 2 tickets, got %d: %+v", len(p2), p2)
		}
		var sawExactFlat, sawHeavySubfolder bool
		for _, tk := range p2 {
			if slices.Contains(tk.AssignedFiles, "src/api/ClientRouter.exact.ts") &&
				slices.Contains(tk.AssignedFiles, "src/api/ClientRouter.exact.test.ts") {
				sawExactFlat = true
			}
			if slices.Contains(tk.AssignedFiles, "src/api/client_router/heavy/") &&
				slices.Contains(tk.AssignedFiles, "src/api/client_router/heavy/heavy.test.ts") {
				sawHeavySubfolder = true
			}
		}
		if !sawExactFlat {
			t.Errorf("300L TS leaf should stay flat src/api/ClientRouter.exact.ts; tickets=%+v", p2)
		}
		if !sawHeavySubfolder {
			t.Errorf("301L TS leaf should emit subfolder src/api/client_router/heavy/ + colocated heavy.test.ts; tickets=%+v", p2)
		}
	})

	t.Run("custom_max_unit_lines_root_tsx_and_jsx_extension_inferred", func(t *testing.T) {
		report := planner.ScoreRepository(t.TempDir(), []model.FileMetrics{
			{
				RelPath:   "AppShell.tsx",
				Language:  "",
				LineCount: 360,
				Analysis: &model.FileAnalysis{
					RelPath:   "AppShell.tsx",
					LineCount: 360,
					Symbols: []model.SymbolInfo{
						{Name: "SmallPanel", Kind: "component", StartLine: 1, EndLine: 90, ClusterHint: "small"},
						{Name: "MediumPanel", Kind: "component", StartLine: 91, EndLine: 200, ClusterHint: "medium"},
					},
				},
			},
			{
				RelPath:   "src/LegacyView.jsx",
				Language:  "javascript",
				LineCount: 360,
				Analysis: &model.FileAnalysis{
					RelPath:   "src/LegacyView.jsx",
					Language:  "javascript",
					LineCount: 360,
					Symbols: []model.SymbolInfo{
						{Name: "PanelView", Kind: "component", StartLine: 1, EndLine: 110, ClusterHint: "panel"},
					},
				},
			},
		}, planner.DefaultTargetLines)

		plan, err := planner.BuildPlanWithOptions(report, planner.PlanOptions{MaxHotspots: 5, MaxLeavesPerHotspot: 12, MaxUnitLines: 100})
		if err != nil {
			t.Fatalf("BuildPlanWithOptions(MaxUnitLines=100) unexpected error: %v", err)
		}

		var sawSmallFlat, sawMediumRootSub, sawJSXSub bool
		for _, tk := range phase2TicketsFor(plan.Tickets, "AppShell.tsx") {
			if slices.Contains(tk.AssignedFiles, "AppShell.small.tsx") {
				sawSmallFlat = true
			}
			if slices.Contains(tk.AssignedFiles, "app_shell/medium/") &&
				slices.Contains(tk.AssignedFiles, "app_shell/medium/medium.test.tsx") {
				sawMediumRootSub = true
				if !strings.Contains(tk.BodyMarkdown, "100") || !strings.Contains(strings.Join(tk.AcceptanceCriteria, " "), "100") {
					t.Errorf("custom MaxUnitLines=100 TSX subfolder missing 100L cap: body=%q ac=%v", tk.BodyMarkdown, tk.AcceptanceCriteria)
				}
			}
		}
		for _, tk := range phase2TicketsFor(plan.Tickets, "src/LegacyView.jsx") {
			if slices.Contains(tk.AssignedFiles, "src/legacy_view/panel/") &&
				slices.Contains(tk.AssignedFiles, "src/legacy_view/panel/panel.test.jsx") {
				sawJSXSub = true
			}
		}
		if !sawSmallFlat || !sawMediumRootSub || !sawJSXSub {
			t.Fatalf("custom MaxUnitLines=100 TS/JSX failed: smallFlat=%v mediumRootSub=%v jsxSub=%v; tickets=%+v",
				sawSmallFlat, sawMediumRootSub, sawJSXSub, phase2TicketsFor(plan.Tickets, ""))
		}
	})
}

// AC2, AC4: Oversized Go Phase 2 leaves (>MaxUnitLines) assign disjoint <dir>/<stem_snake>_<leaf>/
// subpackages + co-located <leaf>_test.go with <=MaxUnitLines .go guidance, while <=MaxUnitLines stay flat.
func TestBuildPlanGoSubpackageDecomposition(t *testing.T) {
	t.Run("oversized_go_leaves_emit_disjoint_subpackages", func(t *testing.T) {
		syms := make([]model.SymbolInfo, 0, 24)
		domains := []string{"auth", "billing", "events", "sync"}
		line := 1
		for _, dom := range domains {
			for i := 1; i <= 6; i++ {
				syms = append(syms, model.SymbolInfo{
					Name:        fmt.Sprintf("Handle%s%02d", dom, i),
					Kind:        "func",
					StartLine:   line,
					EndLine:     line + 99,
					ClusterHint: fmt.Sprintf("%s_part%d", dom, i),
				})
				line += 100
			}
		}
		const target = "internal/control/ServerEngine.go"
		report := planner.ScoreRepository(t.TempDir(), []model.FileMetrics{
			{
				RelPath:   target,
				Language:  "go",
				LineCount: 2400,
				Analysis: &model.FileAnalysis{
					RelPath:   target,
					Language:  "go",
					LineCount: 2400,
					Symbols:   syms,
				},
			},
		}, planner.DefaultTargetLines)

		plan, err := planner.BuildPlanWithOptions(report, planner.PlanOptions{MaxHotspots: 5, MaxLeavesPerHotspot: 4})
		if err != nil {
			t.Fatalf("BuildPlanWithOptions unexpected error: %v", err)
		}
		p2 := phase2TicketsFor(plan.Tickets, target)
		if len(p2) != 4 {
			t.Fatalf("expected 4 Go Phase 2 tickets, got %d: %+v", len(p2), p2)
		}
		seenDomains := map[string]bool{}
		for _, tk := range p2 {
			assertValidLOCRange(t, tk)
			var subDir, testFile string
			for _, af := range tk.AssignedFiles {
				if strings.Contains(af, "__init__.py") {
					t.Errorf("Go leaf %s must not emit __init__.py: %q", tk.TicketID, af)
				}
				if strings.HasPrefix(af, "internal/control/ServerEngine_") && strings.HasSuffix(af, ".go") {
					t.Errorf("oversized Go leaf %s assigned flat file %q instead of subpackage dir", tk.TicketID, af)
				}
				if strings.HasPrefix(af, "internal/control/server_engine_") && strings.HasSuffix(af, "/") {
					subDir = af
				}
				if strings.HasPrefix(af, "internal/control/server_engine_") && strings.HasSuffix(af, "_test.go") {
					testFile = af
				}
			}
			if subDir == "" || testFile == "" || !strings.HasPrefix(testFile, subDir) {
				t.Fatalf("oversized Go leaf %s AssignedFiles = %v, want internal/control/server_engine_<leaf>/ + co-located <leaf>_test.go", tk.TicketID, tk.AssignedFiles)
			}
			leafName := strings.TrimSuffix(strings.TrimPrefix(subDir, "internal/control/server_engine_"), "/")
			seenDomains[leafName] = true

			acText := strings.ToLower(strings.Join(tk.AcceptanceCriteria, "\n"))
			bodyText := strings.ToLower(tk.BodyMarkdown)
			for label, txt := range map[string]string{"AC": acText, "Body": bodyText} {
				if !strings.Contains(txt, "subpackage") || !strings.Contains(txt, ".go") || !strings.Contains(txt, "300") {
					t.Errorf("oversized Go leaf %s %s missing <=300L Go subpackage guidance: %q", tk.TicketID, label, txt)
				}
			}
		}
		for _, dom := range domains {
			if !seenDomains[dom] {
				t.Errorf("missing expected Go subpackage for domain %q; got %v", dom, seenDomains)
			}
		}
		assertPhase2Disjoint(t, p2)
		assertDAGTopologicalOrder(t, plan.Tickets)
	})

	t.Run("boundary_300L_stays_flat_while_301L_becomes_subpackage_and_custom_cap", func(t *testing.T) {
		report := planner.ScoreRepository(t.TempDir(), []model.FileMetrics{
			{
				RelPath:   "internal/pkg/router.go",
				Language:  "go",
				LineCount: 620,
				Analysis: &model.FileAnalysis{
					RelPath:   "internal/pkg/router.go",
					Language:  "go",
					LineCount: 620,
					Symbols: []model.SymbolInfo{
						{Name: "ExactRoute", Kind: "func", StartLine: 1, EndLine: 300, ClusterHint: "exact"},
						{Name: "HeavyA", Kind: "func", StartLine: 301, EndLine: 451, ClusterHint: "heavy_a"},
						{Name: "HeavyB", Kind: "func", StartLine: 452, EndLine: 601, ClusterHint: "heavy_b"},
					},
				},
			},
		}, planner.DefaultTargetLines)

		plan, err := planner.BuildPlanWithOptions(report, planner.PlanOptions{MaxHotspots: 5, MaxLeavesPerHotspot: 2})
		if err != nil {
			t.Fatalf("BuildPlanWithOptions unexpected error: %v", err)
		}
		var sawExactFlat, sawHeavySubpkg bool
		for _, tk := range phase2TicketsFor(plan.Tickets, "internal/pkg/router.go") {
			if slices.Contains(tk.AssignedFiles, "internal/pkg/router_exact.go") &&
				slices.Contains(tk.AssignedFiles, "internal/pkg/router_exact_test.go") {
				sawExactFlat = true
			}
			if slices.Contains(tk.AssignedFiles, "internal/pkg/router_heavy/") &&
				slices.Contains(tk.AssignedFiles, "internal/pkg/router_heavy/heavy_test.go") {
				sawHeavySubpkg = true
			}
		}
		if !sawExactFlat || !sawHeavySubpkg {
			t.Fatalf("Go 300/301 boundary failed: exactFlat=%v heavySubpkg=%v; tickets=%+v", sawExactFlat, sawHeavySubpkg, phase2TicketsFor(plan.Tickets, "internal/pkg/router.go"))
		}

		rootReport := planner.ScoreRepository(t.TempDir(), []model.FileMetrics{
			{
				RelPath:   "main.go",
				Language:  "",
				LineCount: 360,
				Analysis: &model.FileAnalysis{
					RelPath:   "main.go",
					LineCount: 360,
					Symbols: []model.SymbolInfo{
						{Name: "RunSmall", Kind: "func", StartLine: 1, EndLine: 90, ClusterHint: "small"},
						{Name: "RunMedium", Kind: "func", StartLine: 91, EndLine: 200, ClusterHint: "medium"},
					},
				},
			},
		}, planner.DefaultTargetLines)
		plan100, err := planner.BuildPlanWithOptions(rootReport, planner.PlanOptions{MaxHotspots: 5, MaxLeavesPerHotspot: 12, MaxUnitLines: 100})
		if err != nil {
			t.Fatalf("BuildPlanWithOptions(MaxUnitLines=100) unexpected error: %v", err)
		}
		var sawRootFlat, sawRootSub bool
		for _, tk := range phase2TicketsFor(plan100.Tickets, "main.go") {
			if slices.Contains(tk.AssignedFiles, "main_small.go") {
				sawRootFlat = true
			}
			if slices.Contains(tk.AssignedFiles, "main_medium/") && slices.Contains(tk.AssignedFiles, "main_medium/medium_test.go") {
				sawRootSub = true
				if !strings.Contains(tk.BodyMarkdown, "100") || !strings.Contains(strings.Join(tk.AcceptanceCriteria, " "), "100") {
					t.Errorf("custom MaxUnitLines=100 Go subpackage missing 100L cap: body=%q ac=%v", tk.BodyMarkdown, tk.AcceptanceCriteria)
				}
			}
		}
		if !sawRootFlat || !sawRootSub {
			t.Fatalf("root Go custom MaxUnitLines=100 failed: rootFlat=%v rootSub=%v; tickets=%+v", sawRootFlat, sawRootSub, phase2TicketsFor(plan100.Tickets, "main.go"))
		}
	})
}

// AC3, AC4: Oversized Swift Phase 2 leaves (>MaxUnitLines) assign disjoint Sources/<Target>/Units/<Name>/
// capsule folders + Tests/<Target>Tests/<Name>Tests.swift with <=MaxUnitLines .swift guidance and zero .md inside Sources/.
func TestBuildPlanSwiftCapsuleDecomposition(t *testing.T) {
	t.Run("oversized_swift_leaves_under_sources_target_emit_capsule_folders", func(t *testing.T) {
		syms := make([]model.SymbolInfo, 0, 24)
		domains := []string{"auth", "billing", "metrics", "sync"}
		line := 1
		for _, dom := range domains {
			for i := 1; i <= 6; i++ {
				syms = append(syms, model.SymbolInfo{
					Name:        fmt.Sprintf("%sHandler%02d", dom, i),
					Kind:        "struct",
					StartLine:   line,
					EndLine:     line + 99,
					ClusterHint: fmt.Sprintf("%s_part%d", dom, i),
				})
				line += 100
			}
		}
		const target = "Sources/MyApp/Features/DashboardController.swift"
		report := planner.ScoreRepository(t.TempDir(), []model.FileMetrics{
			{
				RelPath:   target,
				Language:  "swift",
				LineCount: 2400,
				Analysis: &model.FileAnalysis{
					RelPath:   target,
					Language:  "swift",
					LineCount: 2400,
					Symbols:   syms,
				},
			},
		}, planner.DefaultTargetLines)

		plan, err := planner.BuildPlanWithOptions(report, planner.PlanOptions{MaxHotspots: 5, MaxLeavesPerHotspot: 4})
		if err != nil {
			t.Fatalf("BuildPlanWithOptions unexpected error: %v", err)
		}
		p2 := phase2TicketsFor(plan.Tickets, target)
		if len(p2) != 4 {
			t.Fatalf("expected 4 Swift Phase 2 tickets, got %d: %+v", len(p2), p2)
		}
		wantUnits := map[string]bool{
			"DashboardControllerAuth":    false,
			"DashboardControllerBilling": false,
			"DashboardControllerMetrics": false,
			"DashboardControllerSync":    false,
		}
		for _, tk := range p2 {
			assertValidLOCRange(t, tk)
			var capsuleDir, testFile string
			for _, af := range tk.AssignedFiles {
				if strings.HasSuffix(strings.ToLower(af), ".md") || strings.Contains(af, "__init__.py") {
					t.Errorf("Swift leaf %s must not assign .md or __init__.py: %q", tk.TicketID, af)
				}
				if strings.HasPrefix(af, "Sources/MyApp/Features/") {
					t.Errorf("oversized Swift leaf %s assigned flat path under Features/ %q instead of Sources/MyApp/Units/", tk.TicketID, af)
				}
				if strings.HasPrefix(af, "Sources/MyApp/Units/") && strings.HasSuffix(af, "/") {
					capsuleDir = af
				}
				if strings.HasPrefix(af, "Tests/MyAppTests/") && strings.HasSuffix(af, "Tests.swift") {
					testFile = af
				}
			}
			if capsuleDir == "" || testFile == "" {
				t.Fatalf("oversized Swift leaf %s AssignedFiles = %v, want Sources/MyApp/Units/<Name>/ + Tests/MyAppTests/<Name>Tests.swift", tk.TicketID, tk.AssignedFiles)
			}
			unitName := strings.TrimSuffix(strings.TrimPrefix(capsuleDir, "Sources/MyApp/Units/"), "/")
			if _, ok := wantUnits[unitName]; !ok {
				t.Errorf("unexpected Swift capsule unit name %q from %q", unitName, capsuleDir)
			} else {
				wantUnits[unitName] = true
			}
			wantTest := "Tests/MyAppTests/" + unitName + "Tests.swift"
			if testFile != wantTest {
				t.Errorf("Swift leaf %s testFile = %q, want %q", tk.TicketID, testFile, wantTest)
			}

			acText := strings.ToLower(strings.Join(tk.AcceptanceCriteria, "\n"))
			bodyText := strings.ToLower(tk.BodyMarkdown)
			for label, txt := range map[string]string{"AC": acText, "Body": bodyText} {
				if !strings.Contains(txt, "capsule") || !strings.Contains(txt, ".swift") || !strings.Contains(txt, "300") || !strings.Contains(txt, ".md") || !strings.Contains(txt, "sources/") {
					t.Errorf("oversized Swift leaf %s %s missing <=300L capsule / zero-.md-in-Sources guidance: %q", tk.TicketID, label, txt)
				}
			}
		}
		for unit, seen := range wantUnits {
			if !seen {
				t.Errorf("missing expected Swift capsule unit %q", unit)
			}
		}
		assertPhase2Disjoint(t, p2)
		assertDAGTopologicalOrder(t, plan.Tickets)
	})

	t.Run("boundary_300L_stays_flat_while_301L_becomes_capsule_and_root_fallback", func(t *testing.T) {
		report := planner.ScoreRepository(t.TempDir(), []model.FileMetrics{
			{
				RelPath:   "Sources/CoreKit/Coordinator.swift",
				Language:  "swift",
				LineCount: 620,
				Analysis: &model.FileAnalysis{
					RelPath:   "Sources/CoreKit/Coordinator.swift",
					Language:  "swift",
					LineCount: 620,
					Symbols: []model.SymbolInfo{
						{Name: "ExactFlow", Kind: "struct", StartLine: 1, EndLine: 300, ClusterHint: "exact"},
						{Name: "HeavyA", Kind: "struct", StartLine: 301, EndLine: 451, ClusterHint: "heavy_a"},
						{Name: "HeavyB", Kind: "struct", StartLine: 452, EndLine: 601, ClusterHint: "heavy_b"},
					},
				},
			},
		}, planner.DefaultTargetLines)

		plan, err := planner.BuildPlanWithOptions(report, planner.PlanOptions{MaxHotspots: 5, MaxLeavesPerHotspot: 2})
		if err != nil {
			t.Fatalf("BuildPlanWithOptions unexpected error: %v", err)
		}
		var sawExactFlat, sawHeavyCapsule bool
		for _, tk := range phase2TicketsFor(plan.Tickets, "Sources/CoreKit/Coordinator.swift") {
			if slices.Contains(tk.AssignedFiles, "Sources/CoreKit/CoordinatorExact.swift") &&
				slices.Contains(tk.AssignedFiles, "Sources/CoreKit/CoordinatorExactTests.swift") {
				sawExactFlat = true
			}
			if slices.Contains(tk.AssignedFiles, "Sources/CoreKit/Units/CoordinatorHeavy/") &&
				slices.Contains(tk.AssignedFiles, "Tests/CoreKitTests/CoordinatorHeavyTests.swift") {
				sawHeavyCapsule = true
			}
		}
		if !sawExactFlat || !sawHeavyCapsule {
			t.Fatalf("Swift 300/301 boundary failed: exactFlat=%v heavyCapsule=%v; tickets=%+v", sawExactFlat, sawHeavyCapsule, phase2TicketsFor(plan.Tickets, "Sources/CoreKit/Coordinator.swift"))
		}

		rootReport := planner.ScoreRepository(t.TempDir(), []model.FileMetrics{
			{
				RelPath:   "MainView.swift",
				Language:  "",
				LineCount: 360,
				Analysis: &model.FileAnalysis{
					RelPath:   "MainView.swift",
					LineCount: 360,
					Symbols: []model.SymbolInfo{
						{Name: "SettingsPane", Kind: "struct", StartLine: 1, EndLine: 110, ClusterHint: "settings"},
					},
				},
			},
		}, planner.DefaultTargetLines)
		plan100, err := planner.BuildPlanWithOptions(rootReport, planner.PlanOptions{MaxHotspots: 5, MaxLeavesPerHotspot: 12, MaxUnitLines: 100})
		if err != nil {
			t.Fatalf("BuildPlanWithOptions(MaxUnitLines=100) unexpected error: %v", err)
		}
		p2Root := phase2TicketsFor(plan100.Tickets, "MainView.swift")
		if len(p2Root) != 1 ||
			!slices.Contains(p2Root[0].AssignedFiles, "Sources/App/Units/MainViewSettings/") ||
			!slices.Contains(p2Root[0].AssignedFiles, "Tests/AppTests/MainViewSettingsTests.swift") {
			t.Fatalf("root Swift fallback AssignedFiles = %+v, want Sources/App/Units/MainViewSettings/ + Tests/AppTests/MainViewSettingsTests.swift", p2Root)
		}
		if !strings.Contains(p2Root[0].BodyMarkdown, "100") || !strings.Contains(strings.Join(p2Root[0].AcceptanceCriteria, " "), "100") {
			t.Errorf("custom MaxUnitLines=100 Swift capsule missing 100L cap: body=%q ac=%v", p2Root[0].BodyMarkdown, p2Root[0].AcceptanceCriteria)
		}
	})
}

// AC5: Giant .tsx hotspots (>500L) include explicit Phase 3 acceptance criteria & body guidance to extract
// monolithic JSX sections and state hooks under <dir>/<stem_snake>/ (hooks/, sections/, components/)
// while keeping the original .tsx as a <=MaxUnitLines public facade.
func TestBuildPlanGiantTSXComponentPhase3Guidance(t *testing.T) {
	containsAllGiantClauses := func(text, wantDir, wantCap string) bool {
		low := strings.ToLower(text)
		return strings.Contains(text, wantDir) &&
			strings.Contains(text, "hooks/") &&
			strings.Contains(text, "sections/") &&
			strings.Contains(text, "components/") &&
			strings.Contains(low, "jsx") &&
			strings.Contains(low, "facade") &&
			strings.Contains(text, wantCap)
	}
	hasGiantTSXGuidance := func(tk model.RefactorTicket, wantDir, wantCap string) bool {
		matchedAC := false
		for _, ac := range tk.AcceptanceCriteria {
			if containsAllGiantClauses(ac, wantDir, wantCap) {
				matchedAC = true
				break
			}
		}
		if !matchedAC {
			return false
		}
		bodyIdx := strings.Index(tk.BodyMarkdown, wantDir)
		if bodyIdx < 0 {
			return false
		}
		// Inspect the body clause containing the giant-TSX guidance rather than matching the base Phase 3 sentence.
		clauseStart := strings.LastIndex(tk.BodyMarkdown[:bodyIdx], ". ")
		bodyClause := tk.BodyMarkdown
		if clauseStart >= 0 {
			bodyClause = tk.BodyMarkdown[clauseStart+2:]
		}
		return containsAllGiantClauses(bodyClause, wantDir, wantCap)
	}

	t.Run("tsx_over_500L_includes_hooks_sections_components_guidance_in_phase3_only", func(t *testing.T) {
		const target = "dashboard/frontend/src/components/SwarmDashboard.tsx"
		report := planner.ScoreRepository(t.TempDir(), []model.FileMetrics{
			{
				RelPath:   target,
				Language:  "typescript",
				LineCount: 10566,
				Analysis: &model.FileAnalysis{
					RelPath:   target,
					Language:  "typescript",
					LineCount: 10566,
					Exports:   []string{"SwarmDashboard"},
					Symbols: []model.SymbolInfo{
						{Name: "SwarmDashboard", Kind: "component", StartLine: 1, EndLine: 10566, ClusterHint: "dashboard"},
					},
				},
			},
		}, planner.DefaultTargetLines)

		plan, err := planner.BuildPlan(report, 5)
		if err != nil {
			t.Fatalf("BuildPlan unexpected error: %v", err)
		}
		var sawP3 bool
		for _, tk := range plan.Tickets {
			if tk.TargetFile != target {
				continue
			}
			combined := tk.BodyMarkdown + "\n" + strings.Join(tk.AcceptanceCriteria, "\n")
			if tk.Phase == 3 {
				sawP3 = true
				if !hasGiantTSXGuidance(tk, "dashboard/frontend/src/components/swarm_dashboard/", "300") {
					t.Errorf("giant TSX Phase 3 missing hooks/sections/components guidance:\nAC=%v\nBody=%s", tk.AcceptanceCriteria, tk.BodyMarkdown)
				}
				if !strings.Contains(strings.ToLower(combined), "index.ts") {
					t.Errorf("giant TSX Phase 3 should warn against barrel index.ts files:\nAC=%v\nBody=%s", tk.AcceptanceCriteria, tk.BodyMarkdown)
				}
			} else if strings.Contains(combined, "sections/") && strings.Contains(combined, "hooks/") && strings.Contains(combined, "components/") {
				t.Errorf("Phase %d ticket %s should not carry Phase 3 giant TSX guidance: %s", tk.Phase, tk.TicketID, combined)
			}
		}
		if !sawP3 {
			t.Fatalf("missing Phase 3 ticket for %s", target)
		}
	})

	t.Run("boundary_500L_omits_while_501L_and_root_tsx_trigger_with_custom_cap", func(t *testing.T) {
		report := planner.ScoreRepository(t.TempDir(), []model.FileMetrics{
			{RelPath: "src/MediumView.tsx", Language: "typescript", LineCount: 500},
			{RelPath: "src/GiantView.tsx", Language: "typescript", LineCount: 501},
			{RelPath: "AppShell.tsx", Language: "", LineCount: 620},
		}, planner.DefaultTargetLines)

		plan, err := planner.BuildPlanWithOptions(report, planner.PlanOptions{MaxHotspots: 5, MaxLeavesPerHotspot: 4, MaxUnitLines: 100})
		if err != nil {
			t.Fatalf("BuildPlanWithOptions unexpected error: %v", err)
		}
		var sawMed, sawGiant, sawRoot bool
		for _, tk := range plan.Tickets {
			if tk.Phase != 3 {
				continue
			}
			combined := tk.BodyMarkdown + "\n" + strings.Join(tk.AcceptanceCriteria, "\n")
			switch tk.TargetFile {
			case "src/MediumView.tsx":
				sawMed = true
				if strings.Contains(combined, "hooks/") || strings.Contains(combined, "sections/") {
					t.Errorf("500L .tsx should not trigger >500L giant TSX guidance: AC=%v Body=%s", tk.AcceptanceCriteria, tk.BodyMarkdown)
				}
			case "src/GiantView.tsx":
				sawGiant = true
				if !hasGiantTSXGuidance(tk, "src/giant_view/", "100") {
					t.Errorf("501L .tsx Phase 3 missing src/giant_view/ + 100L cap guidance: AC=%v Body=%s", tk.AcceptanceCriteria, tk.BodyMarkdown)
				}
				if strings.Contains(combined, "150") {
					t.Errorf("501L .tsx with MaxUnitLines=100 must not hardcode 150 in Phase 3: AC=%v Body=%s", tk.AcceptanceCriteria, tk.BodyMarkdown)
				}
			case "AppShell.tsx":
				sawRoot = true
				if !hasGiantTSXGuidance(tk, "app_shell/", "100") || strings.Contains(combined, "./app_shell/") {
					t.Errorf("root-level 620L .tsx Phase 3 missing clean app_shell/ guidance: AC=%v Body=%s", tk.AcceptanceCriteria, tk.BodyMarkdown)
				}
				if strings.Contains(combined, "150") {
					t.Errorf("root-level 620L .tsx with MaxUnitLines=100 must not hardcode 150 in Phase 3: AC=%v Body=%s", tk.AcceptanceCriteria, tk.BodyMarkdown)
				}
			}
		}
		if !sawMed || !sawGiant || !sawRoot {
			t.Fatalf("missing Phase 3 tickets: med=%v giant=%v root=%v", sawMed, sawGiant, sawRoot)
		}
	})

	t.Run("non_tsx_over_500L_files_do_not_trigger_giant_tsx_guidance", func(t *testing.T) {
		report := planner.ScoreRepository(t.TempDir(), []model.FileMetrics{
			{RelPath: "src/api/client.ts", Language: "typescript", LineCount: 900},
			{RelPath: "internal/srv/app.go", Language: "go", LineCount: 900},
			{RelPath: "src/app/state.py", Language: "python", LineCount: 900},
			{RelPath: "Sources/App/Main.swift", Language: "swift", LineCount: 900},
		}, planner.DefaultTargetLines)

		plan, err := planner.BuildPlan(report, 5)
		if err != nil {
			t.Fatalf("BuildPlan unexpected error: %v", err)
		}
		p3Count := 0
		for _, tk := range plan.Tickets {
			if tk.Phase != 3 {
				continue
			}
			p3Count++
			combined := tk.BodyMarkdown + "\n" + strings.Join(tk.AcceptanceCriteria, "\n")
			if strings.Contains(combined, "hooks/") || strings.Contains(combined, "sections/") || strings.Contains(combined, "components/") {
				t.Errorf("non-.tsx file %s Phase 3 must not include giant TSX hooks/sections/components guidance: %s", tk.TargetFile, combined)
			}
		}
		if p3Count != 4 {
			t.Fatalf("expected 4 Phase 3 tickets, got %d", p3Count)
		}
	})
}

// AC4, AC6: Multi-language oversized subfolder/subpackage/capsule splitting resolves cross-hotspot
// stem collisions cleanly, stays disjoint and DAG-valid, is permutation-invariant, and is race-free.
func TestBuildPlanMultiLangSubfolderDisjointnessDeterminismAndRaceSafety(t *testing.T) {
	makeTwoPartSyms := func(prefix, hint string) []model.SymbolInfo {
		return []model.SymbolInfo{
			{Name: prefix + "PartA", Kind: "func", StartLine: 1, EndLine: 180, ClusterHint: hint + "_a"},
			{Name: prefix + "PartB", Kind: "func", StartLine: 181, EndLine: 360, ClusterHint: hint + "_b"},
		}
	}
	files := []model.FileMetrics{
		{
			RelPath: "src/ui/UserCard.tsx", Language: "typescript", LineCount: 700, CommitsInWindow: 10,
			Analysis: &model.FileAnalysis{RelPath: "src/ui/UserCard.tsx", Language: "typescript", LineCount: 700, Symbols: makeTwoPartSyms("Card", "header")},
		},
		{
			RelPath: "src/ui/user_card.ts", Language: "typescript", LineCount: 680, CommitsInWindow: 9,
			Analysis: &model.FileAnalysis{RelPath: "src/ui/user_card.ts", Language: "typescript", LineCount: 680, Symbols: makeTwoPartSyms("CardTS", "header")},
		},
		{
			RelPath: "Sources/App/A/View.swift", Language: "swift", LineCount: 640, CommitsInWindow: 8,
			Analysis: &model.FileAnalysis{RelPath: "Sources/App/A/View.swift", Language: "swift", LineCount: 640, Symbols: makeTwoPartSyms("ViewA", "list")},
		},
		{
			RelPath: "Sources/App/B/View.swift", Language: "swift", LineCount: 620, CommitsInWindow: 7,
			Analysis: &model.FileAnalysis{RelPath: "Sources/App/B/View.swift", Language: "swift", LineCount: 620, Symbols: makeTwoPartSyms("ViewB", "list")},
		},
		{
			RelPath: "internal/srv/Engine.go", Language: "go", LineCount: 610, CommitsInWindow: 6,
			Analysis: &model.FileAnalysis{RelPath: "internal/srv/Engine.go", Language: "go", LineCount: 610, Symbols: makeTwoPartSyms("EngineA", "jobs")},
		},
		{
			RelPath: "internal/srv/engine.go", Language: "go", LineCount: 600, CommitsInWindow: 6,
			Analysis: &model.FileAnalysis{RelPath: "internal/srv/engine.go", Language: "go", LineCount: 600, Symbols: makeTwoPartSyms("EngineB", "jobs")},
		},
		{
			RelPath: "src/pkg/state.py", Language: "python", LineCount: 580, CommitsInWindow: 5,
			Analysis: &model.FileAnalysis{RelPath: "src/pkg/state.py", Language: "python", LineCount: 580, Symbols: makeTwoPartSyms("state", "store")},
		},
		{
			RelPath: "lib/legacy.rb", Language: "ruby", LineCount: 560, CommitsInWindow: 4,
			Analysis: &model.FileAnalysis{RelPath: "lib/legacy.rb", Language: "ruby", LineCount: 560, Symbols: makeTwoPartSyms("legacy", "jobs")},
		},
	}

	root := t.TempDir()
	opts := planner.PlanOptions{MaxHotspots: 10, MaxLeavesPerHotspot: 1}
	planA, err := planner.BuildPlanWithOptions(planner.ScoreRepository(root, files, planner.DefaultTargetLines), opts)
	if err != nil {
		t.Fatalf("BuildPlanWithOptions(A) unexpected error: %v", err)
	}
	rev := slices.Clone(files)
	slices.Reverse(rev)
	planB, err := planner.BuildPlanWithOptions(planner.ScoreRepository(root, rev, planner.DefaultTargetLines), opts)
	if err != nil {
		t.Fatalf("BuildPlanWithOptions(B) unexpected error: %v", err)
	}
	if !reflect.DeepEqual(planA.Tickets, planB.Tickets) ||
		!slices.Equal(planA.LockedWiringFiles, planB.LockedWiringFiles) ||
		!reflect.DeepEqual(planA.RatchetCeilings, planB.RatchetCeilings) {
		t.Fatalf("multi-lang plan not deterministic across file order permutation")
	}

	allP2 := phase2TicketsFor(planA.Tickets, "")
	if len(allP2) != 8 {
		t.Fatalf("expected 8 Phase 2 tickets across 8 hotspots, got %d", len(allP2))
	}
	assertPhase2Disjoint(t, allP2)
	assertDAGTopologicalOrder(t, planA.Tickets)

	// Confirm colliding TS, Go, and Swift stems produced distinct subfolder/subpackage/capsule paths
	// with matching owned test files, while Python kept subpackages and Ruby stayed flat.
	tsDirs := map[string]bool{}
	goDirs := map[string]bool{}
	swiftDirs := map[string]bool{}
	for _, tk := range allP2 {
		switch tk.TargetFile {
		case "src/ui/UserCard.tsx", "src/ui/user_card.ts":
			if len(tk.AssignedFiles) < 2 || !strings.HasPrefix(tk.AssignedFiles[0], "src/ui/user_card/header") || !strings.HasSuffix(tk.AssignedFiles[0], "/") {
				t.Errorf("TS colliding hotspot %s got unexpected subfolder %v", tk.TargetFile, tk.AssignedFiles)
			} else if !strings.HasPrefix(tk.AssignedFiles[1], tk.AssignedFiles[0]) || !strings.HasSuffix(tk.AssignedFiles[1], ".test"+path.Ext(tk.TargetFile)) {
				t.Errorf("TS colliding hotspot %s test %q not colocated inside its own subfolder %q", tk.TargetFile, tk.AssignedFiles[1], tk.AssignedFiles[0])
			}
			tsDirs[tk.AssignedFiles[0]] = true
		case "Sources/App/A/View.swift", "Sources/App/B/View.swift":
			if len(tk.AssignedFiles) < 2 || !strings.HasPrefix(tk.AssignedFiles[0], "Sources/App/Units/ViewList") || !strings.HasSuffix(tk.AssignedFiles[0], "/") {
				t.Errorf("Swift colliding hotspot %s got unexpected capsule %v", tk.TargetFile, tk.AssignedFiles)
			} else {
				unitName := strings.TrimSuffix(strings.TrimPrefix(tk.AssignedFiles[0], "Sources/App/Units/"), "/")
				wantTest := "Tests/AppTests/" + unitName + "Tests.swift"
				if tk.AssignedFiles[1] != wantTest {
					t.Errorf("Swift colliding hotspot %s test = %q, want %q matching capsule %q", tk.TargetFile, tk.AssignedFiles[1], wantTest, tk.AssignedFiles[0])
				}
			}
			swiftDirs[tk.AssignedFiles[0]] = true
		case "internal/srv/Engine.go", "internal/srv/engine.go":
			if len(tk.AssignedFiles) < 2 || !strings.HasPrefix(tk.AssignedFiles[0], "internal/srv/engine_jobs") || !strings.HasSuffix(tk.AssignedFiles[0], "/") {
				t.Errorf("Go colliding hotspot %s got unexpected subpackage %v", tk.TargetFile, tk.AssignedFiles)
			} else if !strings.HasPrefix(tk.AssignedFiles[1], tk.AssignedFiles[0]) || !strings.HasSuffix(tk.AssignedFiles[1], "_test.go") {
				t.Errorf("Go colliding hotspot %s test %q not colocated inside its own subpackage %q", tk.TargetFile, tk.AssignedFiles[1], tk.AssignedFiles[0])
			}
			goDirs[tk.AssignedFiles[0]] = true
		case "src/pkg/state.py":
			if !slices.Contains(tk.AssignedFiles, "src/pkg/state_store/") || !slices.Contains(tk.AssignedFiles, "src/pkg/state_store/__init__.py") {
				t.Errorf("Python hotspot regression: AssignedFiles %v", tk.AssignedFiles)
			}
		case "lib/legacy.rb":
			if !slices.Contains(tk.AssignedFiles, "lib/legacy_jobs.rb") || !slices.Contains(tk.AssignedFiles, "lib/legacy_jobs_test.rb") {
				t.Errorf("Ruby hotspot AssignedFiles = %v, want flat lib/legacy_jobs.rb + lib/legacy_jobs_test.rb", tk.AssignedFiles)
			}
			for _, af := range tk.AssignedFiles {
				if strings.HasSuffix(af, "/") {
					t.Errorf("Ruby hotspot should stay flat, got %q", af)
				}
			}
		}
	}
	if len(tsDirs) != 2 {
		t.Errorf("expected 2 distinct TS subfolder paths for colliding stems, got %v", tsDirs)
	}
	if len(goDirs) != 2 {
		t.Errorf("expected 2 distinct Go subpackage paths for colliding stems, got %v", goDirs)
	}
	if len(swiftDirs) != 2 {
		t.Errorf("expected 2 distinct Swift capsule paths for colliding stems, got %v", swiftDirs)
	}

	var wg sync.WaitGroup
	errs := make(chan error, 8)
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			p, e := planner.BuildPlanWithOptions(planner.ScoreRepository(root, files, planner.DefaultTargetLines), opts)
			if e != nil {
				errs <- e
				return
			}
			if !reflect.DeepEqual(p, planA) {
				errs <- fmt.Errorf("concurrent multi-lang BuildPlanWithOptions diverged")
			}
		}()
	}
	wg.Wait()
	close(errs)
	for e := range errs {
		t.Fatalf("concurrent error: %v", e)
	}
}

// AC1, AC2: Proportional Phase 2 leaf budget clamp(lines/500, 3, DefaultMaxLeavesPerHotspot)
// when PlanOptions.MaxLeavesPerHotspot is not overridden, plus explicit override precedence.
func TestBuildPlanFileSizeAwareLeafBudget(t *testing.T) {
	domains := []string{
		"alpha", "bravo", "charlie", "delta", "echo",
		"foxtrot", "golf", "hotel", "india", "juliet",
		"kilo", "lima", "mike", "november", "oscar",
		"papa", "quebec", "romeo", "sierra", "tango",
	}
	makeDomainSymbols := func(totalLines int) []model.SymbolInfo {
		syms := make([]model.SymbolInfo, 0, len(domains))
		span := max(20, totalLines/len(domains))
		for i, dom := range domains {
			start := i*span + 1
			end := start + span - 1
			syms = append(syms, model.SymbolInfo{
				Name:        fmt.Sprintf("Handle%s", strings.ToUpper(dom[:1])+dom[1:]),
				Kind:        "func",
				StartLine:   start,
				EndLine:     end,
				ClusterHint: dom,
			})
		}
		return syms
	}

	t.Run("proportional_budget_across_file_sizes", func(t *testing.T) {
		cases := []struct {
			name      string
			lineCount int
			wantCount int
		}{
			{name: "400L_clamped_to_min_3", lineCount: 400, wantCount: 3},
			{name: "1000L_clamped_to_min_3", lineCount: 1000, wantCount: 3},
			{name: "1500L_budget_3", lineCount: 1500, wantCount: 3},
			{name: "2000L_budget_4", lineCount: 2000, wantCount: 4},
			{name: "4000L_budget_8", lineCount: 4000, wantCount: 8},
			{name: "5999L_budget_11", lineCount: 5999, wantCount: 11},
			{name: "6000L_budget_12", lineCount: 6000, wantCount: 12},
			{name: "8000L_clamped_to_max_12", lineCount: 8000, wantCount: 12},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				target := fmt.Sprintf("internal/app/file_%d.go", tc.lineCount)
				report := planner.ScoreRepository("/tmp/budget-repo", []model.FileMetrics{
					{
						RelPath:   target,
						Language:  "go",
						LineCount: tc.lineCount,
						Analysis: &model.FileAnalysis{
							RelPath:   target,
							Language:  "go",
							LineCount: tc.lineCount,
							Symbols:   makeDomainSymbols(tc.lineCount),
						},
					},
				}, planner.DefaultTargetLines)

				planOpts, err := planner.BuildPlanWithOptions(report, planner.PlanOptions{})
				if err != nil {
					t.Fatalf("BuildPlanWithOptions unexpected error: %v", err)
				}
				p2Opts := phase2TicketsFor(planOpts.Tickets, target)
				if len(p2Opts) != tc.wantCount {
					t.Fatalf("BuildPlanWithOptions(%dL) emitted %d Phase 2 tickets, want %d", tc.lineCount, len(p2Opts), tc.wantCount)
				}
				assertPhase2Disjoint(t, p2Opts)

				planCompat, err := planner.BuildPlan(report, 5)
				if err != nil {
					t.Fatalf("BuildPlan unexpected error: %v", err)
				}
				p2Compat := phase2TicketsFor(planCompat.Tickets, target)
				if len(p2Compat) != tc.wantCount {
					t.Fatalf("BuildPlan(%dL) emitted %d Phase 2 tickets, want %d", tc.lineCount, len(p2Compat), tc.wantCount)
				}
			})
		}
	})

	t.Run("routes_only_and_nil_analysis_scale_with_file_size", func(t *testing.T) {
		routes := make([]string, 0, len(domains))
		for _, dom := range domains {
			routes = append(routes, "GET /"+dom)
		}
		report := planner.ScoreRepository("/tmp/routes-nil-scale", []model.FileMetrics{
			{
				RelPath:         "internal/http/routes_2k.go",
				Language:        "go",
				LineCount:       2000,
				CommitsInWindow: 10,
				Analysis: &model.FileAnalysis{
					RelPath:   "internal/http/routes_2k.go",
					Language:  "go",
					LineCount: 2000,
					Routes:    routes,
				},
			},
			{
				RelPath:         "internal/legacy/nil_2k.go",
				Language:        "go",
				LineCount:       2000,
				CommitsInWindow: 9,
				Analysis:        nil,
			},
		}, planner.DefaultTargetLines)

		plan, err := planner.BuildPlanWithOptions(report, planner.PlanOptions{})
		if err != nil {
			t.Fatalf("BuildPlanWithOptions unexpected error: %v", err)
		}
		if got := len(phase2TicketsFor(plan.Tickets, "internal/http/routes_2k.go")); got != 4 {
			t.Fatalf("routes-only 2000L emitted %d Phase 2 tickets, want 4", got)
		}
		if got := len(phase2TicketsFor(plan.Tickets, "internal/legacy/nil_2k.go")); got != 4 {
			t.Fatalf("nil-analysis 2000L emitted %d Phase 2 tickets, want 4", got)
		}
	})

	t.Run("multi_hotspot_plan_scales_each_hotspot_independently", func(t *testing.T) {
		report := planner.ScoreRepository("/tmp/multi-scale", []model.FileMetrics{
			{
				RelPath:         "internal/svc/small_2k.go",
				Language:        "go",
				LineCount:       2000,
				CommitsInWindow: 10,
				Analysis: &model.FileAnalysis{
					RelPath: "internal/svc/small_2k.go", Language: "go", LineCount: 2000,
					Symbols: makeDomainSymbols(2000),
				},
			},
			{
				RelPath:         "internal/svc/medium_4k.go",
				Language:        "go",
				LineCount:       4000,
				CommitsInWindow: 8,
				Analysis: &model.FileAnalysis{
					RelPath: "internal/svc/medium_4k.go", Language: "go", LineCount: 4000,
					Symbols: makeDomainSymbols(4000),
				},
			},
		}, planner.DefaultTargetLines)

		plan, err := planner.BuildPlanWithOptions(report, planner.PlanOptions{})
		if err != nil {
			t.Fatalf("BuildPlanWithOptions unexpected error: %v", err)
		}
		if got := len(phase2TicketsFor(plan.Tickets, "internal/svc/small_2k.go")); got != 4 {
			t.Fatalf("2000L hotspot emitted %d Phase 2 tickets, want 4", got)
		}
		if got := len(phase2TicketsFor(plan.Tickets, "internal/svc/medium_4k.go")); got != 8 {
			t.Fatalf("4000L hotspot emitted %d Phase 2 tickets, want 8", got)
		}
		assertPhase2Disjoint(t, phase2TicketsFor(plan.Tickets, ""))
	})

	t.Run("explicit_override_takes_precedence_above_and_below_budget", func(t *testing.T) {
		cases := []struct {
			name        string
			lineCount   int
			overrideCap int
			wantCount   int
		}{
			{name: "1500L_explicit_12_overrides_auto_3", lineCount: 1500, overrideCap: 12, wantCount: 12},
			{name: "2000L_explicit_10_overrides_auto_4", lineCount: 2000, overrideCap: 10, wantCount: 10},
			{name: "2000L_explicit_2_overrides_auto_4", lineCount: 2000, overrideCap: 2, wantCount: 2},
			{name: "8000L_explicit_5_overrides_auto_12", lineCount: 8000, overrideCap: 5, wantCount: 5},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				target := fmt.Sprintf("internal/ovr/file_%d_%d.go", tc.lineCount, tc.overrideCap)
				report := planner.ScoreRepository("/tmp/override-repo", []model.FileMetrics{
					{
						RelPath:   target,
						Language:  "go",
						LineCount: tc.lineCount,
						Analysis: &model.FileAnalysis{
							RelPath:   target,
							Language:  "go",
							LineCount: tc.lineCount,
							Symbols:   makeDomainSymbols(tc.lineCount),
						},
					},
				}, planner.DefaultTargetLines)

				plan, err := planner.BuildPlanWithOptions(report, planner.PlanOptions{
					MaxHotspots:         5,
					MaxLeavesPerHotspot: tc.overrideCap,
				})
				if err != nil {
					t.Fatalf("BuildPlanWithOptions unexpected error: %v", err)
				}
				p2 := phase2TicketsFor(plan.Tickets, target)
				if len(p2) != tc.wantCount {
					t.Fatalf("override(%dL, cap=%d) emitted %d Phase 2 tickets, want %d", tc.lineCount, tc.overrideCap, len(p2), tc.wantCount)
				}
				assertPhase2Disjoint(t, p2)
			})
		}
	})
}
