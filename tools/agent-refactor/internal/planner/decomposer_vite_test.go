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
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/planner"
)

func viteWriteFile(t *testing.T, root, rel, content string) {
	t.Helper()
	full := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatalf("MkdirAll(%s): %v", full, err)
	}
	if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
		t.Fatalf("WriteFile(%s): %v", full, err)
	}
}

func viteTSXMetrics(rel string) model.FileMetrics {
	return model.FileMetrics{
		RelPath:   rel,
		Language:  "typescript",
		LineCount: 340,
		Analysis: &model.FileAnalysis{
			RelPath:   rel,
			Language:  "typescript",
			LineCount: 340,
			Symbols: []model.SymbolInfo{
				{Name: "HeaderPanel", Kind: "component", StartLine: 1, EndLine: 90, ClusterHint: "header"},
				{Name: "SummaryPanel", Kind: "component", StartLine: 91, EndLine: 190, ClusterHint: "summary"},
			},
		},
	}
}

func vitePhase0For(t *testing.T, tickets []model.RefactorTicket, target string) model.RefactorTicket {
	t.Helper()
	for _, tk := range tickets {
		if tk.Phase == 0 && tk.TargetFile == target {
			return tk
		}
	}
	t.Fatalf("missing Phase 0 ticket for %s", target)
	return model.RefactorTicket{}
}

func viteHasIncludeAC(ac []string, cfgPath, glob string) bool {
	for _, item := range ac {
		if strings.Contains(item, "test.include") &&
			strings.Contains(item, cfgPath) &&
			strings.Contains(item, glob) &&
			strings.Contains(strings.ToLower(item), "vitest") {
			return true
		}
	}
	return false
}

func viteHasAnyViteAC(ac []string) bool {
	for _, item := range ac {
		low := strings.ToLower(item)
		if strings.Contains(item, "test.include") || strings.Contains(low, "vite.config.ts") || strings.Contains(low, "vitest.config.ts") {
			return true
		}
	}
	return false
}

// AC1: Detects missing colocated .test.tsx glob in vite.config.ts / vitest.config.ts
// across repo root and parent frontend dirs, adding a clear Phase 0 acceptance criterion.
func TestBuildPlanViteMissingGlobAddsPhase0AC(t *testing.T) {
	cases := []struct {
		name     string
		cfgRel   string
		cfgBody  string
		target   string
		wantGlob string
	}{
		{
			name:   "root_vite_config_restricted_to_dunder_tests",
			cfgRel: "vite.config.ts",
			cfgBody: `import { defineConfig } from 'vitest/config'
export default defineConfig({
  test: {
    environment: 'jsdom',
    include: ['src/__tests__/**/*.test.tsx'],
  },
})
`,
			target:   "src/pages/Dashboard.tsx",
			wantGlob: "src/**/*.test.tsx",
		},
		{
			name:   "parent_frontend_dir_vite_config",
			cfgRel: "dashboard/frontend/vite.config.ts",
			cfgBody: `import { defineConfig } from 'vitest/config'
export default defineConfig({
  test: {
    include: ["src/__tests__/**/*.{test,spec}.{ts,tsx}"],
  },
})
`,
			target:   "dashboard/frontend/src/pages/OrderBuilderPage.tsx",
			wantGlob: "src/**/*.test.tsx",
		},
		{
			name:   "parent_frontend_dir_vitest_config_ts_only",
			cfgRel: "dashboard/frontend/vitest.config.ts",
			cfgBody: `import { defineConfig } from 'vitest/config'
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
  },
})
`,
			target:   "dashboard/frontend/src/components/WorkflowCanvas.tsx",
			wantGlob: "src/**/*.test.tsx",
		},
		{
			name:   "tests_dir_only_misses_src_colocated",
			cfgRel: "vite.config.ts",
			cfgBody: `export default {
  test: {
    include: ['tests/**/*.test.tsx'],
  },
}
`,
			target:   "src/App.tsx",
			wantGlob: "src/**/*.test.tsx",
		},
		{
			name:   "empty_include_array",
			cfgRel: "vite.config.ts",
			cfgBody: `export default {
  test: {
    include: [],
  },
}
`,
			target:   "src/App.tsx",
			wantGlob: "src/**/*.test.tsx",
		},
		{
			name:   "single_star_misses_nested_subdir",
			cfgRel: "vite.config.ts",
			cfgBody: `export default {
  test: {
    include: ['src/*.test.tsx'],
  },
}
`,
			target:   "src/pages/DeepPage.tsx",
			wantGlob: "src/**/*.test.tsx",
		},
		{
			name:   "hardcoded_characterization_file_misses_leaf_tests",
			cfgRel: "dashboard/frontend/vite.config.ts",
			cfgBody: `export default {
  test: {
    include: ['src/pages/OrderBuilderPage.characterization.test.tsx'],
  },
}
`,
			target:   "dashboard/frontend/src/pages/OrderBuilderPage.tsx",
			wantGlob: "src/**/*.test.tsx",
		},
		{
			name:   "non_src_layout_recommends_matching_top_dir_glob",
			cfgRel: "vite.config.ts",
			cfgBody: `export default {
  test: {
    include: ['__tests__/**/*.test.tsx'],
  },
}
`,
			target:   "app/views/MainView.tsx",
			wantGlob: "app/**/*.test.tsx",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			viteWriteFile(t, root, tc.cfgRel, tc.cfgBody)
			report := planner.ScoreRepository(root, []model.FileMetrics{viteTSXMetrics(tc.target)}, planner.DefaultTargetLines)

			plan, err := planner.BuildPlan(report, 5)
			if err != nil {
				t.Fatalf("BuildPlan unexpected error: %v", err)
			}
			p0 := vitePhase0For(t, plan.Tickets, tc.target)
			if len(p0.AcceptanceCriteria) != 3 {
				t.Fatalf("Phase 0 AcceptanceCriteria count = %d, want 3; AC=%v", len(p0.AcceptanceCriteria), p0.AcceptanceCriteria)
			}
			if !viteHasIncludeAC(p0.AcceptanceCriteria, tc.cfgRel, tc.wantGlob) {
				t.Errorf("Phase 0 missing expected Vite test.include AC (cfg=%q, glob=%q); got AC=%v", tc.cfgRel, tc.wantGlob, p0.AcceptanceCriteria)
			}
		})
	}
}

// AC2: Omits Phase 0 Vite test.include AC when colocated .test.tsx files are already covered,
// when test.include is omitted (Vitest default applies), or when no config file exists.
func TestBuildPlanViteCoveredAndDefaultOmitPhase0AC(t *testing.T) {
	cases := []struct {
		name     string
		emptyDir bool
		cfgRel   string
		cfgBody  string
		target   string
		wantAC   bool
	}{
		{
			name:    "control_missing_dunder_tests_only",
			cfgRel:  "vite.config.ts",
			cfgBody: "export default { test: { include: ['src/__tests__/**/*.test.tsx'] } }\n",
			target:  "src/pages/Editor.tsx",
			wantAC:  true,
		},
		{
			name:    "negated_pattern_does_not_cover",
			cfgRel:  "vite.config.ts",
			cfgBody: "export default { test: { include: ['!src/**/*.test.tsx'] } }\n",
			target:  "src/pages/Editor.tsx",
			wantAC:  true,
		},
		{
			name:    "exact_src_glob_covered",
			cfgRel:  "vite.config.ts",
			cfgBody: `export default { test: { include: ["src/**/*.test.tsx"] } }` + "\n",
			target:  "src/pages/Editor.tsx",
			wantAC:  false,
		},
		{
			name:    "exact_src_glob_covers_direct_child_of_src",
			cfgRel:  "vite.config.ts",
			cfgBody: `export default { test: { include: ["src/**/*.test.tsx"] } }` + "\n",
			target:  "src/App.tsx",
			wantAC:  false,
		},
		{
			name:    "brace_expansion_test_spec_ts_tsx",
			cfgRel:  "dashboard/frontend/vite.config.ts",
			cfgBody: `export default { test: { include: ['src/**/*.{test,spec}.{ts,tsx}'] } }` + "\n",
			target:  "dashboard/frontend/src/pages/Editor.tsx",
			wantAC:  false,
		},
		{
			name:    "brace_expansion_multi_ext",
			cfgRel:  "vite.config.ts",
			cfgBody: `export default { test: { include: ['src/**/*.test.{js,ts,jsx,tsx}'] } }` + "\n",
			target:  "src/pages/Editor.tsx",
			wantAC:  false,
		},
		{
			name:    "global_double_star_test_tsx",
			cfgRel:  "vite.config.ts",
			cfgBody: `export default { test: { include: ['**/*.test.tsx'] } }` + "\n",
			target:  "src/pages/Editor.tsx",
			wantAC:  false,
		},
		{
			name:    "vitest_builtin_default_glob_pattern",
			cfgRel:  "vitest.config.ts",
			cfgBody: `export default { test: { include: ['**/*.{test,spec}.?(c|m)[jt]s?(x)'] } }` + "\n",
			target:  "src/pages/Editor.tsx",
			wantAC:  false,
		},
		{
			name:    "extglob_jest_style_pattern",
			cfgRel:  "vitest.config.ts",
			cfgBody: `export default { test: { include: ['src/**/?(*.)+(spec|test).[jt]s?(x)'] } }` + "\n",
			target:  "src/pages/Editor.tsx",
			wantAC:  false,
		},
		{
			name:    "leading_dot_slash_normalized",
			cfgRel:  "vite.config.ts",
			cfgBody: `export default { test: { include: ['./src/**/*.test.tsx'] } }` + "\n",
			target:  "src/pages/Editor.tsx",
			wantAC:  false,
		},
		{
			name:    "spread_config_defaults_include",
			cfgRel:  "vitest.config.ts",
			cfgBody: `export default { test: { include: [...configDefaults.include, 'extra/**/*.test.tsx'] } }` + "\n",
			target:  "src/pages/Editor.tsx",
			wantAC:  false,
		},
		{
			name:    "parent_dir_star_glob_covers_same_dir",
			cfgRel:  "vite.config.ts",
			cfgBody: `export default { test: { include: ['src/pages/*.test.tsx'] } }` + "\n",
			target:  "src/pages/Editor.tsx",
			wantAC:  false,
		},
		{
			name:    "test_block_without_include_uses_vitest_default",
			cfgRel:  "vite.config.ts",
			cfgBody: `export default { test: { environment: 'jsdom', globals: true } }` + "\n",
			target:  "src/pages/Editor.tsx",
			wantAC:  false,
		},
		{
			name:    "vite_config_without_test_block_uses_vitest_default",
			cfgRel:  "vite.config.ts",
			cfgBody: `export default { plugins: [react()] }` + "\n",
			target:  "src/pages/Editor.tsx",
			wantAC:  false,
		},
		{
			name:   "no_vite_or_vitest_config_file",
			target: "src/pages/Editor.tsx",
			wantAC: false,
		},
		{
			name:     "empty_repo_root_graceful",
			emptyDir: true,
			target:   "src/pages/Editor.tsx",
			wantAC:   false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := ""
			if !tc.emptyDir {
				root = t.TempDir()
				if tc.cfgRel != "" {
					viteWriteFile(t, root, tc.cfgRel, tc.cfgBody)
				}
			}
			report := planner.ScoreRepository(root, []model.FileMetrics{viteTSXMetrics(tc.target)}, planner.DefaultTargetLines)

			plan, err := planner.BuildPlan(report, 5)
			if err != nil {
				t.Fatalf("BuildPlan unexpected error: %v", err)
			}
			p0 := vitePhase0For(t, plan.Tickets, tc.target)
			gotAC := viteHasAnyViteAC(p0.AcceptanceCriteria)
			if gotAC != tc.wantAC {
				t.Errorf("hasViteAC = %v, want %v; AC=%v", gotAC, tc.wantAC, p0.AcceptanceCriteria)
			}
		})
	}
}

// AC3: Verifies vitest.config.ts vs vite.config.ts precedence, sibling fallback,
// monorepo per-frontend isolation, and comment/string/brace-aware TypeScript parsing.
func TestBuildPlanVitePrecedenceMonorepoAndTSSyntax(t *testing.T) {
	t.Run("vitest_config_overrides_vite_config_when_covered", func(t *testing.T) {
		root := t.TempDir()
		viteWriteFile(t, root, "dashboard/frontend/vite.config.ts", "export default { test: { include: ['src/__tests__/**/*.test.tsx'] } }\n")
		viteWriteFile(t, root, "dashboard/frontend/vitest.config.ts", "export default { test: { include: ['src/**/*.test.tsx'] } }\n")

		target := "dashboard/frontend/src/pages/Board.tsx"
		report := planner.ScoreRepository(root, []model.FileMetrics{viteTSXMetrics(target)}, planner.DefaultTargetLines)
		plan, err := planner.BuildPlan(report, 5)
		if err != nil {
			t.Fatalf("BuildPlan unexpected error: %v", err)
		}
		p0 := vitePhase0For(t, plan.Tickets, target)
		if viteHasAnyViteAC(p0.AcceptanceCriteria) {
			t.Errorf("vitest.config.ts covers colocated tests, expected no Vite AC; got %v", p0.AcceptanceCriteria)
		}
	})

	t.Run("vitest_config_overrides_vite_config_when_restrictive", func(t *testing.T) {
		root := t.TempDir()
		viteWriteFile(t, root, "dashboard/frontend/vite.config.ts", "export default { test: { include: ['src/**/*.test.tsx'] } }\n")
		viteWriteFile(t, root, "dashboard/frontend/vitest.config.ts", "export default { test: { include: ['src/__tests__/**/*.test.tsx'] } }\n")

		target := "dashboard/frontend/src/pages/Board.tsx"
		report := planner.ScoreRepository(root, []model.FileMetrics{viteTSXMetrics(target)}, planner.DefaultTargetLines)
		plan, err := planner.BuildPlan(report, 5)
		if err != nil {
			t.Fatalf("BuildPlan unexpected error: %v", err)
		}
		p0 := vitePhase0For(t, plan.Tickets, target)
		if !viteHasIncludeAC(p0.AcceptanceCriteria, "dashboard/frontend/vitest.config.ts", "src/**/*.test.tsx") {
			t.Errorf("expected AC pointing to dashboard/frontend/vitest.config.ts; got %v", p0.AcceptanceCriteria)
		}
	})

	t.Run("vitest_without_include_falls_back_to_sibling_vite_config", func(t *testing.T) {
		root := t.TempDir()
		viteWriteFile(t, root, "dashboard/frontend/vite.config.ts", "export default { test: { include: ['src/__tests__/**/*.test.tsx'] } }\n")
		viteWriteFile(t, root, "dashboard/frontend/vitest.config.ts", "export default mergeConfig(viteConfig, defineConfig({ test: { environment: 'jsdom' } }))\n")

		target := "dashboard/frontend/src/pages/Board.tsx"
		report := planner.ScoreRepository(root, []model.FileMetrics{viteTSXMetrics(target)}, planner.DefaultTargetLines)
		plan, err := planner.BuildPlan(report, 5)
		if err != nil {
			t.Fatalf("BuildPlan unexpected error: %v", err)
		}
		p0 := vitePhase0For(t, plan.Tickets, target)
		if !viteHasIncludeAC(p0.AcceptanceCriteria, "dashboard/frontend/vite.config.ts", "src/**/*.test.tsx") {
			t.Errorf("expected fallback AC pointing to dashboard/frontend/vite.config.ts; got %v", p0.AcceptanceCriteria)
		}
	})

	t.Run("nearest_frontend_root_does_not_leak_to_repo_root_config", func(t *testing.T) {
		root := t.TempDir()
		viteWriteFile(t, root, "vite.config.ts", "export default { test: { include: ['src/__tests__/**/*.test.tsx'] } }\n")
		viteWriteFile(t, root, "dashboard/frontend/vite.config.ts", "export default { test: { environment: 'jsdom' } }\n")

		target := "dashboard/frontend/src/pages/Board.tsx"
		report := planner.ScoreRepository(root, []model.FileMetrics{viteTSXMetrics(target)}, planner.DefaultTargetLines)
		plan, err := planner.BuildPlan(report, 5)
		if err != nil {
			t.Fatalf("BuildPlan unexpected error: %v", err)
		}
		p0 := vitePhase0For(t, plan.Tickets, target)
		if viteHasAnyViteAC(p0.AcceptanceCriteria) {
			t.Errorf("nearest frontend config omits test.include (Vitest default); should not leak to root vite.config.ts: %v", p0.AcceptanceCriteria)
		}
	})

	t.Run("monorepo_two_frontends_resolved_independently", func(t *testing.T) {
		root := t.TempDir()
		viteWriteFile(t, root, "apps/admin/vite.config.ts", "export default { test: { include: ['src/__tests__/**/*.test.tsx'] } }\n")
		viteWriteFile(t, root, "apps/web/vite.config.ts", "export default { test: { include: ['src/**/*.test.tsx'] } }\n")

		adminTarget := "apps/admin/src/views/AdminConsole.tsx"
		webTarget := "apps/web/src/views/Landing.tsx"
		report := planner.ScoreRepository(root, []model.FileMetrics{
			viteTSXMetrics(adminTarget),
			viteTSXMetrics(webTarget),
		}, planner.DefaultTargetLines)
		plan, err := planner.BuildPlan(report, 5)
		if err != nil {
			t.Fatalf("BuildPlan unexpected error: %v", err)
		}

		adminP0 := vitePhase0For(t, plan.Tickets, adminTarget)
		if !viteHasIncludeAC(adminP0.AcceptanceCriteria, "apps/admin/vite.config.ts", "src/**/*.test.tsx") {
			t.Errorf("admin Phase 0 missing AC for apps/admin/vite.config.ts: %v", adminP0.AcceptanceCriteria)
		}
		webP0 := vitePhase0For(t, plan.Tickets, webTarget)
		if viteHasAnyViteAC(webP0.AcceptanceCriteria) {
			t.Errorf("web Phase 0 should omit Vite AC: %v", webP0.AcceptanceCriteria)
		}
	})

	t.Run("ts_comments_url_strings_sibling_and_nested_include_decoys", func(t *testing.T) {
		root := t.TempDir()
		viteWriteFile(t, root, "vite.config.ts", `/// <reference types="vitest" />
import { defineConfig } from 'vite'

export default defineConfig(({ mode }) => ({
  server: {
    proxy: {
      '/api': 'http://localhost:8000',
    },
  },
  optimizeDeps: {
    include: ['src/**/*.test.tsx'],
  },
  test: {
    /* include: ['src/pages/*.test.tsx'], */
    // include: ['src/**/*.test.tsx'],
    coverage: {
      include: ['src/**/*.test.tsx'],
    },
    include: [
      'src/__tests__/**/*.test.tsx',
      // 'src/**/*.test.tsx',
    ],
  },
}))
`)
		target := "src/pages/MetricsPage.tsx"
		report := planner.ScoreRepository(root, []model.FileMetrics{viteTSXMetrics(target)}, planner.DefaultTargetLines)
		plan, err := planner.BuildPlan(report, 5)
		if err != nil {
			t.Fatalf("BuildPlan unexpected error: %v", err)
		}
		p0 := vitePhase0For(t, plan.Tickets, target)
		if !viteHasIncludeAC(p0.AcceptanceCriteria, "vite.config.ts", "src/**/*.test.tsx") {
			t.Errorf("decoy comments/URL/optimizeDeps/coverage.include should not suppress Vite AC; got %v", p0.AcceptanceCriteria)
		}
	})

	t.Run("template_literal_pattern_recognized", func(t *testing.T) {
		root := t.TempDir()
		viteWriteFile(t, root, "vite.config.ts", "export default { test: { include: [`src/**/*.test.tsx`] } }\n")
		target := "src/pages/MetricsPage.tsx"
		report := planner.ScoreRepository(root, []model.FileMetrics{viteTSXMetrics(target)}, planner.DefaultTargetLines)
		plan, err := planner.BuildPlan(report, 5)
		if err != nil {
			t.Fatalf("BuildPlan unexpected error: %v", err)
		}
		p0 := vitePhase0For(t, plan.Tickets, target)
		if viteHasAnyViteAC(p0.AcceptanceCriteria) {
			t.Errorf("template literal glob should be recognized as covered; got %v", p0.AcceptanceCriteria)
		}
	})
}

// AC4: Restricts the Vite test.include AC to Phase 0 tickets of .tsx hotspots only,
// leaving non-.tsx hotspots, Phases 1-3, and Phase 0 AssignedFiles unchanged.
func TestBuildPlanViteTSXPhase0ScopingAndAssignedFiles(t *testing.T) {
	root := t.TempDir()
	viteWriteFile(t, root, "vite.config.ts", "export default { test: { include: ['src/__tests__/**/*.test.tsx'] } }\n")

	tsxTarget := "src/pages/Panel.tsx"
	files := []model.FileMetrics{
		viteTSXMetrics(tsxTarget),
		{RelPath: "src/api/client.ts", Language: "typescript", LineCount: 320},
		{RelPath: "internal/app/server.go", Language: "go", LineCount: 320},
		{RelPath: "src/worker/jobs.py", Language: "python", LineCount: 320},
		{RelPath: "Sources/App/Router.swift", Language: "swift", LineCount: 320},
	}
	report := planner.ScoreRepository(root, files, planner.DefaultTargetLines)

	plan, err := planner.BuildPlan(report, 5)
	if err != nil {
		t.Fatalf("BuildPlan unexpected error: %v", err)
	}
	planOpts, err := planner.BuildPlanWithOptions(report, planner.PlanOptions{})
	if err != nil {
		t.Fatalf("BuildPlanWithOptions unexpected error: %v", err)
	}
	if !reflect.DeepEqual(plan, planOpts) {
		t.Fatalf("BuildPlan and BuildPlanWithOptions(default) diverged")
	}

	var sawTSXP0 bool
	for _, tk := range plan.Tickets {
		hasVite := viteHasAnyViteAC(tk.AcceptanceCriteria)
		if tk.TargetFile == tsxTarget && tk.Phase == 0 {
			sawTSXP0 = true
			if !viteHasIncludeAC(tk.AcceptanceCriteria, "vite.config.ts", "src/**/*.test.tsx") {
				t.Errorf(".tsx Phase 0 missing Vite test.include AC: %v", tk.AcceptanceCriteria)
			}
			wantAssigned := []string{"src/pages/Panel.characterization.test.tsx"}
			if !slices.Equal(tk.AssignedFiles, wantAssigned) {
				t.Errorf(".tsx Phase 0 AssignedFiles = %v, want %v", tk.AssignedFiles, wantAssigned)
			}
		} else if hasVite {
			t.Errorf("ticket %s (target=%s phase=%d) should not receive Vite test.include AC: %v",
				tk.TicketID, tk.TargetFile, tk.Phase, tk.AcceptanceCriteria)
		}
	}
	if !sawTSXP0 {
		t.Fatalf("missing Phase 0 ticket for %s", tsxTarget)
	}
}

// AC5: Confirms determinism across input permutations and race-free concurrent execution.
func TestBuildPlanViteDeterminismAndRaceSafety(t *testing.T) {
	root := t.TempDir()
	viteWriteFile(t, root, "vite.config.ts", "export default { test: { include: ['src/__tests__/**/*.test.tsx'] } }\n")
	viteWriteFile(t, root, "dashboard/frontend/vite.config.ts", "export default { test: { include: ['src/__tests__/**/*.test.tsx'] } }\n")

	filesA := []model.FileMetrics{
		viteTSXMetrics("src/views/Alpha.tsx"),
		viteTSXMetrics("dashboard/frontend/src/views/Beta.tsx"),
	}
	filesB := slices.Clone(filesA)
	slices.Reverse(filesB)

	opts := planner.PlanOptions{MaxHotspots: 5, MaxLeavesPerHotspot: 4}
	planA, err := planner.BuildPlanWithOptions(planner.ScoreRepository(root, filesA, planner.DefaultTargetLines), opts)
	if err != nil {
		t.Fatalf("BuildPlanWithOptions(A): %v", err)
	}
	planB, err := planner.BuildPlanWithOptions(planner.ScoreRepository(root, filesB, planner.DefaultTargetLines), opts)
	if err != nil {
		t.Fatalf("BuildPlanWithOptions(B): %v", err)
	}

	if !reflect.DeepEqual(planA.Tickets, planB.Tickets) ||
		!slices.Equal(planA.LockedWiringFiles, planB.LockedWiringFiles) ||
		!reflect.DeepEqual(planA.RatchetCeilings, planB.RatchetCeilings) {
		t.Fatalf("Vite plan not deterministic across file order permutation")
	}

	alphaP0 := vitePhase0For(t, planA.Tickets, "src/views/Alpha.tsx")
	betaP0 := vitePhase0For(t, planA.Tickets, "dashboard/frontend/src/views/Beta.tsx")
	if !viteHasIncludeAC(alphaP0.AcceptanceCriteria, "vite.config.ts", "src/**/*.test.tsx") {
		t.Errorf("Alpha Phase 0 missing root vite.config.ts AC: %v", alphaP0.AcceptanceCriteria)
	}
	if !viteHasIncludeAC(betaP0.AcceptanceCriteria, "dashboard/frontend/vite.config.ts", "src/**/*.test.tsx") {
		t.Errorf("Beta Phase 0 missing dashboard/frontend/vite.config.ts AC: %v", betaP0.AcceptanceCriteria)
	}

	var wg sync.WaitGroup
	errs := make(chan error, 8)
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			p, e := planner.BuildPlanWithOptions(planner.ScoreRepository(root, filesA, planner.DefaultTargetLines), opts)
			if e != nil {
				errs <- e
				return
			}
			if !reflect.DeepEqual(p, planA) {
				errs <- fmt.Errorf("concurrent BuildPlanWithOptions diverged")
			}
		}()
	}
	wg.Wait()
	close(errs)
	for e := range errs {
		t.Fatalf("concurrent error: %v", e)
	}
}

// Regression test (Wave 4 B1): When an oversized (>150L) .tsx leaf emits a nested subfolder test
// (e.g. src/pages/<stem>/<leaf>/<leaf>.test.tsx), a single-level glob like src/pages/*.test.tsx
// covers the Phase 0 characterization test and flat leaves but misses the subfolder leaf test,
// so Phase 0 MUST emit the Vite test.include AC (and omit it for recursive **/*.test.tsx globs).
func TestBuildPlanViteOversizedSubfolderLeafCoverage(t *testing.T) {
	makeOversizedTSX := func(rel string) model.FileMetrics {
		syms := []model.SymbolInfo{
			{Name: "WorkspaceCanvas", Kind: "component", StartLine: 1, EndLine: 110, ClusterHint: "workspace_canvas"},
			{Name: "WorkspaceToolbar", Kind: "component", StartLine: 111, EndLine: 220, ClusterHint: "workspace_toolbar"},
		}
		line := 221
		for i := 1; i <= 11; i++ {
			syms = append(syms, model.SymbolInfo{
				Name:        fmt.Sprintf("Section%02dView", i),
				Kind:        "component",
				StartLine:   line,
				EndLine:     line + 49,
				ClusterHint: fmt.Sprintf("section%02d", i),
			})
			line += 50
		}
		return model.FileMetrics{
			RelPath:   rel,
			Language:  "typescript",
			LineCount: line - 1,
			Analysis: &model.FileAnalysis{
				RelPath:   rel,
				Language:  "typescript",
				LineCount: line - 1,
				Symbols:   syms,
			},
		}
	}

	cases := []struct {
		name           string
		cfgRel         string
		includeGlob    string
		target         string
		wantSubTestRel string
		wantAC         bool
	}{
		{
			name:           "single_level_glob_misses_subfolder_leaf_root_config",
			cfgRel:         "vite.config.ts",
			includeGlob:    "src/pages/*.test.tsx",
			target:         "src/pages/StudioDashboard.tsx",
			wantSubTestRel: "src/pages/studio_dashboard/workspace/workspace.test.tsx",
			wantAC:         true,
		},
		{
			name:           "single_level_glob_misses_subfolder_leaf_frontend_dir",
			cfgRel:         "dashboard/frontend/vite.config.ts",
			includeGlob:    "src/pages/*.test.tsx",
			target:         "dashboard/frontend/src/pages/StudioDashboard.tsx",
			wantSubTestRel: "dashboard/frontend/src/pages/studio_dashboard/workspace/workspace.test.tsx",
			wantAC:         true,
		},
		{
			name:           "recursive_pages_glob_covers_subfolder_leaf",
			cfgRel:         "vite.config.ts",
			includeGlob:    "src/pages/**/*.test.tsx",
			target:         "src/pages/StudioDashboard.tsx",
			wantSubTestRel: "src/pages/studio_dashboard/workspace/workspace.test.tsx",
			wantAC:         false,
		},
		{
			name:           "recursive_src_glob_covers_subfolder_leaf",
			cfgRel:         "dashboard/frontend/vite.config.ts",
			includeGlob:    "src/**/*.test.tsx",
			target:         "dashboard/frontend/src/pages/StudioDashboard.tsx",
			wantSubTestRel: "dashboard/frontend/src/pages/studio_dashboard/workspace/workspace.test.tsx",
			wantAC:         false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			viteWriteFile(t, root, tc.cfgRel, fmt.Sprintf("export default { test: { include: [%q] } }\n", tc.includeGlob))
			report := planner.ScoreRepository(root, []model.FileMetrics{makeOversizedTSX(tc.target)}, planner.DefaultTargetLines)

			plan, err := planner.BuildPlan(report, 5)
			if err != nil {
				t.Fatalf("BuildPlan unexpected error: %v", err)
			}
			var sawSubTest bool
			for _, tk := range plan.Tickets {
				if tk.Phase == 2 && tk.TargetFile == tc.target && slices.Contains(tk.AssignedFiles, tc.wantSubTestRel) {
					sawSubTest = true
				}
			}
			if !sawSubTest {
				t.Fatalf("precondition failed: expected Phase 2 subfolder test %q in tickets", tc.wantSubTestRel)
			}

			p0 := vitePhase0For(t, plan.Tickets, tc.target)
			if tc.wantAC {
				if !viteHasIncludeAC(p0.AcceptanceCriteria, tc.cfgRel, "src/**/*.test.tsx") {
					t.Errorf("Phase 0 missing Vite test.include AC for uncovered subfolder leaf %q; AC=%v", tc.wantSubTestRel, p0.AcceptanceCriteria)
				}
			} else if viteHasAnyViteAC(p0.AcceptanceCriteria) {
				t.Errorf("Phase 0 should omit Vite AC when %q covers %q; AC=%v", tc.includeGlob, tc.wantSubTestRel, p0.AcceptanceCriteria)
			}
		})
	}
}
