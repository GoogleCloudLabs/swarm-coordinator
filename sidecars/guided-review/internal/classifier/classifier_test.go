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

package classifier_test

import (
	"strings"
	"testing"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/classifier"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
)

func TestAC1_StrictFocusCodeExcludesStylesAndAssets(t *testing.T) {
	paths := []string{
		"frontend/src/styles/app.css",
		"frontend/src/theme/tokens.scss",
		"frontend/src/theme/legacy.sass",
		"frontend/src/theme/grid.less",
		"frontend/src/theme/base.styl",
		"frontend/public/logo.svg",
		"assets/hero.png",
		"assets/banner.jpg",
		"assets/avatar.jpeg",
		"assets/icon.webp",
		"assets/spinner.gif",
		"frontend/public/favicon.ico",
		"assets/fonts/inter.ttf",
		"assets/fonts/inter.eot",
		"assets/fonts/inter.otf",
		"assets/fonts/inter.woff",
		"assets/fonts/inter.woff2",
	}

	for _, p := range paths {
		t.Run(p, func(t *testing.T) {
			entry := model.FileEntry{
				Path:      p,
				Status:    "modified",
				Additions: 420,
				Deletions: 180,
			}
			opts := classifier.ClassifyOptions{
				HotspotPaths:    map[string]bool{p: true},
				ProtectedWiring: []string{p},
				SharedContracts: []string{p},
				SensitivePaths:  []string{"**/*"},
			}
			classifier.ClassifyFile(&entry, opts)
			if entry.Tier != model.TierStyles {
				t.Fatalf("path %q: got tier %q, want %q", p, entry.Tier, model.TierStyles)
			}
			if len(entry.Reasons) != 0 {
				t.Fatalf("path %q: expected no must_read reasons, got %v", p, entry.Reasons)
			}
		})
	}
}

func TestAC2_StrictFocusCodeExcludesTestsAndFixtures(t *testing.T) {
	paths := []string{
		"internal/auth/oauth_test.go",
		"frontend/src/auth/login.test.ts",
		"frontend/src/auth/session.spec.tsx",
		"tests/test_permissions.py",
		"tests/conftest.py",
		"pkg/__tests__/secret.js",
		"pkg/__mocks__/token.ts",
		"internal/fixtures/auth_fixture.json",
		"pkg/__fixtures__/users.json",
		"testdata/credentials.json",
		"pkg/auth_fixture.go",
		"pkg/session.fixture.ts",
	}

	for _, p := range paths {
		t.Run(p, func(t *testing.T) {
			entry := model.FileEntry{
				Path:      p,
				Status:    "modified",
				Additions: 310,
				Deletions: 95,
			}
			opts := classifier.ClassifyOptions{
				HotspotPaths:    map[string]bool{p: true},
				ProtectedWiring: []string{p},
				SharedContracts: []string{p},
				SensitivePaths:  []string{"**/*auth*", "**/*secret*", "**/*token*"},
			}
			classifier.ClassifyFile(&entry, opts)
			if entry.Tier != model.TierTests {
				t.Fatalf("path %q: got tier %q, want %q", p, entry.Tier, model.TierTests)
			}
			if len(entry.Reasons) != 0 {
				t.Fatalf("path %q: expected no must_read reasons, got %v", p, entry.Reasons)
			}
		})
	}
}

func TestAC3_StrictFocusCodeExcludesGeneratedAndLockfiles(t *testing.T) {
	paths := []string{
		"go.sum",
		"package-lock.json",
		"pnpm-lock.yaml",
		"yarn.lock",
		"uv.lock",
		"poetry.lock",
		"Cargo.lock",
		"Gemfile.lock",
		"composer.lock",
		"api/v1/service.pb.go",
		"proto/auth_pb2.py",
		"dist/bundle.min.js",
		"dist/theme.min.css",
		"internal/generated/client.go",
		"frontend/src/App.test.tsx.snap",
		"internal/parser/output.golden",
	}

	for _, p := range paths {
		t.Run(p, func(t *testing.T) {
			entry := model.FileEntry{
				Path:      p,
				Status:    "modified",
				Additions: 900,
				Deletions: 450,
			}
			opts := classifier.ClassifyOptions{
				HotspotPaths:    map[string]bool{p: true},
				ProtectedWiring: []string{p},
				SharedContracts: []string{p, "go.sum", "package-lock.json"},
				SensitivePaths:  []string{"**/*"},
			}
			classifier.ClassifyFile(&entry, opts)
			if entry.Tier != model.TierGenerated {
				t.Fatalf("path %q: got tier %q, want %q", p, entry.Tier, model.TierGenerated)
			}
			if len(entry.Reasons) != 0 {
				t.Fatalf("path %q: expected no must_read reasons, got %v", p, entry.Reasons)
			}
		})
	}
}

func TestAC4_MustReadSignalsAndPlainEnglishReasons(t *testing.T) {
	cases := []struct {
		name           string
		entry          model.FileEntry
		opts           classifier.ClassifyOptions
		wantTier       model.RiskTier
		wantReasonHint string
		minReasons     int
	}{
		{
			name:           "hotspot_path",
			entry:          model.FileEntry{Path: "internal/app/calc.go", Additions: 12, Deletions: 4},
			opts:           classifier.ClassifyOptions{HotspotPaths: map[string]bool{"internal/app/calc.go": true}},
			wantTier:       model.TierMustRead,
			wantReasonHint: "hotspot",
			minReasons:     1,
		},
		{
			name:           "builtin_sensitive_auth",
			entry:          model.FileEntry{Path: "internal/auth/oauth.go", Additions: 20, Deletions: 5},
			opts:           classifier.ClassifyOptions{},
			wantTier:       model.TierMustRead,
			wantReasonHint: "auth",
			minReasons:     1,
		},
		{
			name:           "builtin_sensitive_migration_sql",
			entry:          model.FileEntry{Path: "db/migrations/001_init.sql", Additions: 35, Deletions: 0},
			opts:           classifier.ClassifyOptions{},
			wantTier:       model.TierMustRead,
			wantReasonHint: "schema",
			minReasons:     1,
		},
		{
			name:           "builtin_sensitive_ci_workflow",
			entry:          model.FileEntry{Path: ".github/workflows/ci.yml", Additions: 10, Deletions: 2},
			opts:           classifier.ClassifyOptions{},
			wantTier:       model.TierMustRead,
			wantReasonHint: "security",
			minReasons:     1,
		},
		{
			name:           "custom_sensitive_path",
			entry:          model.FileEntry{Path: "payments/ledger.go", Additions: 15, Deletions: 3},
			opts:           classifier.ClassifyOptions{SensitivePaths: []string{"payments/**"}},
			wantTier:       model.TierMustRead,
			wantReasonHint: "sensitive",
			minReasons:     1,
		},
		{
			name:           "protected_wiring",
			entry:          model.FileEntry{Path: "cmd/guided-review/main.go", Additions: 5, Deletions: 1},
			opts:           classifier.ClassifyOptions{ProtectedWiring: []string{"cmd/guided-review/main.go"}},
			wantTier:       model.TierMustRead,
			wantReasonHint: "wiring",
			minReasons:     1,
		},
		{
			name:           "shared_contract",
			entry:          model.FileEntry{Path: "internal/model/review_bundle.go", Additions: 10, Deletions: 2},
			opts:           classifier.ClassifyOptions{SharedContracts: []string{"internal/model/*.go"}},
			wantTier:       model.TierMustRead,
			wantReasonHint: "contract",
			minReasons:     1,
		},
		{
			name:           "concurrency_path",
			entry:          model.FileEntry{Path: "internal/worker/mutex_pool.go", Additions: 25, Deletions: 8},
			opts:           classifier.ClassifyOptions{},
			wantTier:       model.TierMustRead,
			wantReasonHint: "concurrency",
			minReasons:     1,
		},
		{
			name:           "state_transition_path",
			entry:          model.FileEntry{Path: "internal/review/state_transition.go", Additions: 25, Deletions: 8},
			opts:           classifier.ClassifyOptions{},
			wantTier:       model.TierMustRead,
			wantReasonHint: "state",
			minReasons:     1,
		},
		{
			name:           "large_source_diff_exact_threshold",
			entry:          model.FileEntry{Path: "internal/render/formatter.go", Additions: 140, Deletions: 60},
			opts:           classifier.ClassifyOptions{},
			wantTier:       model.TierMustRead,
			wantReasonHint: "200",
			minReasons:     1,
		},
		{
			name:       "below_large_diff_threshold_stays_skim",
			entry:      model.FileEntry{Path: "internal/render/formatter.go", Additions: 140, Deletions: 59},
			opts:       classifier.ClassifyOptions{},
			wantTier:   model.TierSkim,
			minReasons: 0,
		},
		{
			name:       "large_markdown_doc_stays_skim",
			entry:      model.FileEntry{Path: "docs/architecture.md", Additions: 350, Deletions: 20},
			opts:       classifier.ClassifyOptions{},
			wantTier:   model.TierSkim,
			minReasons: 0,
		},
		{
			name:           "multiple_signals_emit_multiple_reasons",
			entry:          model.FileEntry{Path: "internal/auth/session_mutex.go", Additions: 180, Deletions: 40},
			opts:           classifier.ClassifyOptions{HotspotPaths: map[string]bool{"internal/auth/session_mutex.go": true}},
			wantTier:       model.TierMustRead,
			wantReasonHint: "hotspot",
			minReasons:     4,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			entry := tc.entry
			classifier.ClassifyFile(&entry, tc.opts)
			if entry.Tier != tc.wantTier {
				t.Fatalf("got tier %q, want %q (reasons=%v)", entry.Tier, tc.wantTier, entry.Reasons)
			}
			if len(entry.Reasons) < tc.minReasons {
				t.Fatalf("got %d reasons (%v), want at least %d", len(entry.Reasons), entry.Reasons, tc.minReasons)
			}
			if tc.wantTier == model.TierMustRead {
				joined := strings.ToLower(strings.Join(entry.Reasons, " | "))
				if !strings.Contains(joined, tc.wantReasonHint) {
					t.Fatalf("reasons %q do not contain plain-English hint %q", joined, tc.wantReasonHint)
				}
			}
		})
	}
}

func TestAC5_SkimDefaultBatchPurityAndIdempotency(t *testing.T) {
	// Safe nil handling
	classifier.ClassifyFile(nil, classifier.ClassifyOptions{})

	input := []model.FileEntry{
		{Path: "internal/ui/helper.go", Additions: 25, Deletions: 5},
		{Path: "./internal/app/calc.go", Additions: 10, Deletions: 2},
		{Path: "frontend/src/styles/main.css", Additions: 50, Deletions: 10},
		{Path: "internal/ui/helper_test.go", Additions: 60, Deletions: 0},
		{Path: "README.md", Additions: 15, Deletions: 3},
	}
	opts := classifier.ClassifyOptions{
		HotspotPaths: map[string]bool{"internal/app/calc.go": true},
	}

	got := classifier.ClassifyFiles(input, opts)
	if len(got) != len(input) {
		t.Fatalf("got %d files, want %d", len(got), len(input))
	}

	wantTiers := []model.RiskTier{
		model.TierSkim,
		model.TierMustRead,
		model.TierStyles,
		model.TierTests,
		model.TierSkim,
	}
	for i, want := range wantTiers {
		if got[i].Path != input[i].Path {
			t.Fatalf("index %d: path order changed: got %q, want %q", i, got[i].Path, input[i].Path)
		}
		if got[i].Tier != want {
			t.Fatalf("index %d (%s): got tier %q, want %q", i, got[i].Path, got[i].Tier, want)
		}
		if input[i].Tier != "" {
			t.Fatalf("index %d: input slice was mutated (tier=%q)", i, input[i].Tier)
		}
	}

	// Re-classifying an entry without signals clears stale Reasons and demotes to TierSkim.
	stale := model.FileEntry{
		Path:      "internal/ui/helper.go",
		Additions: 10,
		Deletions: 2,
		Tier:      model.TierMustRead,
		Reasons:   []string{"stale reason"},
	}
	classifier.ClassifyFile(&stale, classifier.ClassifyOptions{})
	if stale.Tier != model.TierSkim || len(stale.Reasons) != 0 {
		t.Fatalf("re-classify failed: tier=%q reasons=%v", stale.Tier, stale.Reasons)
	}
}

func TestAC6_ParseAgentUnitHeader(t *testing.T) {
	cases := []struct {
		name     string
		content  string
		wantUnit string
		wantRole string
	}{
		{
			name:     "go_single_summary_line1",
			content:  "// AGENT_UNIT: Focus Code risk classifier\npackage classifier\n",
			wantUnit: "Focus Code risk classifier",
			wantRole: "",
		},
		{
			name:     "python_pipe_unit_and_role",
			content:  "# AGENT_UNIT: classifier | Risk tiering engine\nimport sys\n",
			wantUnit: "classifier",
			wantRole: "Risk tiering engine",
		},
		{
			name:     "shebang_then_line2_emdash",
			content:  "#!/usr/bin/env python3\n# AGENT_UNIT: runner — Executes checks\nprint('ok')\n",
			wantUnit: "runner",
			wantRole: "Executes checks",
		},
		{
			name:     "block_comment_double_dash",
			content:  "/* AGENT_UNIT: theme-core -- Manages CSS tokens */\nbody {}\n",
			wantUnit: "theme-core",
			wantRole: "Manages CSS tokens",
		},
		{
			name:     "html_comment_closer_stripped",
			content:  "<!-- AGENT_UNIT: Summary header template -->\n<div></div>\n",
			wantUnit: "Summary header template",
			wantRole: "",
		},
		{
			name:     "utf8_bom_and_crlf",
			content:  "\xef\xbb\xbf// AGENT_UNIT: bom-unit | Handles BOM\r\npackage main\r\n",
			wantUnit: "bom-unit",
			wantRole: "Handles BOM",
		},
		{
			name:     "line3_ignored",
			content:  "#!/usr/bin/env bash\n# regular comment\n# AGENT_UNIT: too-late\n",
			wantUnit: "",
			wantRole: "",
		},
		{
			name:     "line2_without_shebang_ignored",
			content:  "package foo\n// AGENT_UNIT: not-line-one\n",
			wantUnit: "",
			wantRole: "",
		},
		{
			name:     "non_comment_code_line_ignored",
			content:  "const marker = \"AGENT_UNIT: fake\"\n",
			wantUnit: "",
			wantRole: "",
		},
		{
			name:     "empty_marker_ignored",
			content:  "// AGENT_UNIT:   \npackage foo\n",
			wantUnit: "",
			wantRole: "",
		},
		{
			name:     "empty_content",
			content:  "",
			wantUnit: "",
			wantRole: "",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			unit, role := classifier.ParseAgentUnitHeader(tc.content)
			if unit != tc.wantUnit || role != tc.wantRole {
				t.Fatalf("got (%q, %q), want (%q, %q)", unit, role, tc.wantUnit, tc.wantRole)
			}
		})
	}
}

func TestAC7_AssignVirtualUnit(t *testing.T) {
	// Safe nil handling
	classifier.AssignVirtualUnit(nil, "// AGENT_UNIT: ignored\n")

	cases := []struct {
		name     string
		path     string
		content  string
		wantUnit string
		wantRole string
	}{
		{
			name:     "explicit_unit_and_role_header",
			path:     "internal/server/oauth.go",
			content:  "// AGENT_UNIT: auth-flow | Manages OAuth cookies\npackage server\n",
			wantUnit: "auth-flow",
			wantRole: "Manages OAuth cookies",
		},
		{
			name:     "single_summary_header_groups_by_dir_and_sets_role",
			path:     "internal/classifier/risk_tier.go",
			content:  "// AGENT_UNIT: Focus Code risk classifier\npackage classifier\n",
			wantUnit: "internal/classifier",
			wantRole: "Focus Code risk classifier",
		},
		{
			name:     "shebang_python_agent_unit",
			path:     "scripts/check.py",
			content:  "#!/usr/bin/env python3\n# AGENT_UNIT: gate-checks | Runs lint and tests\n",
			wantUnit: "gate-checks",
			wantRole: "Runs lint and tests",
		},
		{
			name:     "traditional_repo_directory_fallback",
			path:     "internal/providers/github_client.go",
			content:  "package providers\n",
			wantUnit: "internal/providers",
			wantRole: "",
		},
		{
			name:     "traditional_root_file_fallback",
			path:     "main.go",
			content:  "package main\n",
			wantUnit: ".",
			wantRole: "",
		},
		{
			name:     "traditional_dot_slash_normalized",
			path:     "./pkg/util/math.go",
			content:  "package util\n",
			wantUnit: "pkg/util",
			wantRole: "",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			entry := model.FileEntry{Path: tc.path}
			classifier.AssignVirtualUnit(&entry, tc.content)
			if entry.VirtualUnit != tc.wantUnit || entry.AgentRole != tc.wantRole {
				t.Fatalf("got VirtualUnit=%q AgentRole=%q, want (%q, %q)",
					entry.VirtualUnit, entry.AgentRole, tc.wantUnit, tc.wantRole)
			}
		})
	}
}

func TestAC8_ComputeBreakdown(t *testing.T) {
	classified := []model.FileEntry{
		{Path: "internal/auth/oauth.go", Tier: model.TierMustRead, Additions: 80, Deletions: 20},
		{Path: "frontend/src/panels/summary.tsx", Tier: model.TierSkim, Additions: 45, Deletions: 10},
		{Path: "internal/auth/oauth_test.go", Tier: model.TierTests, Additions: 90, Deletions: 15},
		{Path: "internal/fixtures/user_fixture.json", Tier: model.TierTests, Additions: 30, Deletions: 5},
		{Path: "frontend/src/styles/app.css", Tier: model.TierStyles, Additions: 40, Deletions: 12},
		{Path: "frontend/public/logo.svg", Tier: model.TierStyles, Additions: 10, Deletions: 0},
		{Path: "go.sum", Tier: model.TierGenerated, Additions: 200, Deletions: 100},
		{Path: ".github/workflows/ci.yml", Tier: model.TierMustRead, Additions: 15, Deletions: 3},
		{Path: "README.md", Tier: model.TierSkim, Additions: 25, Deletions: 5},
	}

	want := model.LineBreakdown{
		ProdAdded:    125,
		ProdDeleted:  30,
		TestAdded:    120,
		TestDeleted:  20,
		StyleAdded:   50,
		StyleDeleted: 12,
		OtherAdded:   240,
		OtherDeleted: 108,
	}
	got := classifier.ComputeBreakdown(classified)
	if got != want {
		t.Fatalf("classified breakdown:\ngot  %+v\nwant %+v", got, want)
	}

	// Unclassified entries fall back to path rules and clamp negative values to 0.
	unclassified := []model.FileEntry{
		{Path: "internal/engine/core.go", Additions: 50, Deletions: 10},
		{Path: "internal/engine/core_test.go", Additions: 30, Deletions: -4},
		{Path: "web/app.scss", Additions: 12, Deletions: 3},
		{Path: "package-lock.json", Additions: 100, Deletions: 50},
		{Path: "docs/guide.md", Additions: 8, Deletions: 2},
	}
	wantUnclassified := model.LineBreakdown{
		ProdAdded:    50,
		ProdDeleted:  10,
		TestAdded:    30,
		TestDeleted:  0,
		StyleAdded:   12,
		StyleDeleted: 3,
		OtherAdded:   108,
		OtherDeleted: 52,
	}
	gotUnclassified := classifier.ComputeBreakdown(unclassified)
	if gotUnclassified != wantUnclassified {
		t.Fatalf("unclassified breakdown:\ngot  %+v\nwant %+v", gotUnclassified, wantUnclassified)
	}

	// Empty slice yields zero breakdown.
	if empty := classifier.ComputeBreakdown(nil); empty != (model.LineBreakdown{}) {
		t.Fatalf("empty breakdown: got %+v, want zero", empty)
	}
}
