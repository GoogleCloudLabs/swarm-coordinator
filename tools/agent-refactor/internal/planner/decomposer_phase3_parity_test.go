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
	"strings"
	"testing"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/planner"
)

// Verifies that every emitted Phase 3 slim-facade ticket enforces superset export parity
// (legacy exports are a subset of current exports, never exact-set == equality) so future
// auto-registered public exports do not break refactor parity tests.
func TestBuildPlanPhase3SupersetExportParity(t *testing.T) {
	t.Parallel()

	report := planner.ScoreRepository(t.TempDir(), []model.FileMetrics{
		{RelPath: "src/pkg/service.py", Language: "python", LineCount: 420},
		{RelPath: "src/web/dashboard.ts", Language: "typescript", LineCount: 420},
		{RelPath: "src/web/BigView.tsx", Language: "typescript", LineCount: 620},
		{RelPath: "internal/app/server.go", Language: "go", LineCount: 420},
		{RelPath: "Sources/App/Router.swift", Language: "swift", LineCount: 420},
	}, planner.DefaultTargetLines)

	plan, err := planner.BuildPlan(report, 5)
	if err != nil {
		t.Fatalf("BuildPlan unexpected error: %v", err)
	}

	p3Targets := make(map[string]bool)
	for _, tk := range plan.Tickets {
		acJoined := strings.Join(tk.AcceptanceCriteria, "\n")
		if tk.Phase != 3 {
			if strings.Contains(strings.ToLower(acJoined), "superset") || strings.Contains(strings.ToLower(tk.BodyMarkdown), "superset") {
				t.Errorf("Phase %d ticket %s should not carry Phase 3 superset export-parity guidance", tk.Phase, tk.TicketID)
			}
			continue
		}
		p3Targets[tk.TargetFile] = true
		for label, text := range map[string]string{
			"AcceptanceCriteria": acJoined,
			"BodyMarkdown":       tk.BodyMarkdown,
		} {
			low := strings.ToLower(text)
			for _, want := range []string{"superset", "subset", "__all__", "never exact-set `==`"} {
				if !strings.Contains(low, want) {
					t.Errorf("Phase 3 ticket %s (%s) %s missing %q:\n%s", tk.TicketID, tk.TargetFile, label, want, text)
				}
			}
		}
	}

	for _, wantTarget := range []string{
		"src/pkg/service.py",
		"src/web/dashboard.ts",
		"src/web/BigView.tsx",
		"internal/app/server.go",
		"Sources/App/Router.swift",
	} {
		if !p3Targets[wantTarget] {
			t.Errorf("missing Phase 3 ticket for %s", wantTarget)
		}
	}
}
