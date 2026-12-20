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

package scanner_test

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/registry"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/scanner"
)

type stubAnalyzer struct {
	lang string
	exts []string
}

func (s stubAnalyzer) Language() string     { return s.lang }
func (s stubAnalyzer) Extensions() []string { return s.exts }

func (s stubAnalyzer) Analyze(relPath string, src []byte) (model.FileAnalysis, error) {
	var imports []string
	for _, line := range strings.Split(string(src), "\n") {
		trimmed := strings.TrimSpace(line)
		if rest, ok := strings.CutPrefix(trimmed, "// import "); ok {
			imports = append(imports, strings.TrimSpace(rest))
		}
		if rest, ok := strings.CutPrefix(trimmed, "# import "); ok {
			imports = append(imports, strings.TrimSpace(rest))
		}
	}
	lines := 0
	if len(src) > 0 {
		lines = bytes.Count(src, []byte{'\n'})
		if src[len(src)-1] != '\n' {
			lines++
		}
	}
	res := model.FileAnalysis{
		RelPath:   relPath,
		Language:  s.lang,
		LineCount: lines,
		Imports:   imports,
	}
	return res, nil
}

var registerStubOnce sync.Once

func ensureStubAnalyzers() {
	registerStubOnce.Do(func() {
		registry.RegisterAnalyzer(stubAnalyzer{lang: "go", exts: []string{".go"}})
		registry.RegisterAnalyzer(stubAnalyzer{lang: "python", exts: []string{".py"}})
		registry.RegisterAnalyzer(stubAnalyzer{lang: "typescript", exts: []string{".ts", ".tsx"}})
	})
}

func writeTestFile(t *testing.T, root, rel string, content []byte) {
	t.Helper()
	full := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", full, err)
	}
	if err := os.WriteFile(full, content, 0o644); err != nil {
		t.Fatalf("write %s: %v", full, err)
	}
}

func runGit(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(),
		"GIT_AUTHOR_NAME=Test Author",
		"GIT_AUTHOR_EMAIL=test@example.com",
		"GIT_COMMITTER_NAME=Test Author",
		"GIT_COMMITTER_EMAIL=test@example.com",
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
	}
}

func initTestRepo(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	runGit(t, dir, "init")
	runGit(t, dir, "config", "user.name", "Test Author")
	runGit(t, dir, "config", "user.email", "test@example.com")
	runGit(t, dir, "config", "commit.gpgsign", "false")
	return dir
}

func commitFiles(t *testing.T, dir, msg string, files map[string]string) {
	t.Helper()
	for rel, body := range files {
		writeTestFile(t, dir, rel, []byte(body))
	}
	runGit(t, dir, "add", "-A")
	runGit(t, dir, "commit", "-m", msg)
}

func metricsByPath(files []model.FileMetrics) map[string]model.FileMetrics {
	out := make(map[string]model.FileMetrics, len(files))
	for _, f := range files {
		out[f.RelPath] = f
	}
	return out
}

func TestWalkFiles_GitTrackedAndSkipRules(t *testing.T) {
	ensureStubAnalyzers()
	repo := initTestRepo(t)

	writeTestFile(t, repo, "cmd/app/main.go", []byte("package main\nfunc main() {}\n"))
	writeTestFile(t, repo, "pkg/util/helper.go", []byte("package util\n"))
	writeTestFile(t, repo, "pkg/util/helper_test.go", []byte("package util\n"))
	writeTestFile(t, repo, "web/app.tsx", []byte("export const App = () => null;\n"))
	writeTestFile(t, repo, "styles/site.css", []byte("body { color: black; }\n"))

	// Vendored dirs, lockfiles, binary file, and non-source doc committed to git.
	writeTestFile(t, repo, "node_modules/leftpad/index.js", []byte("module.exports = 1;\n"))
	writeTestFile(t, repo, ".venv/lib/site.py", []byte("x = 1\n"))
	writeTestFile(t, repo, "dist/bundle.js", []byte("console.log(1);\n"))
	writeTestFile(t, repo, "build/gen.go", []byte("package gen\n"))
	writeTestFile(t, repo, "package-lock.json", []byte("{}\n"))
	writeTestFile(t, repo, "yarn.lock", []byte("# yarn\n"))
	writeTestFile(t, repo, "pnpm-lock.yaml", []byte("lockfileVersion: 6\n"))
	writeTestFile(t, repo, "go.sum", []byte("example.com/mod v1.0.0 h1:abc\n"))
	writeTestFile(t, repo, "Cargo.lock", []byte("version = 3\n"))
	writeTestFile(t, repo, "poetry.lock", []byte("package = []\n"))
	writeTestFile(t, repo, "uv.lock", []byte("version = 1\n"))
	writeTestFile(t, repo, "custom.lock", []byte("locked\n"))
	writeTestFile(t, repo, "assets/binary.go", []byte{'p', 'a', 'c', 'k', 'a', 'g', 'e', ' ', 'x', 0x00, 0x01})
	writeTestFile(t, repo, "README.md", []byte("# readme\n"))

	runGit(t, repo, "add", "-A")
	runGit(t, repo, "commit", "-m", "initial commit")

	// Untracked source file must NOT be included when .git exists.
	writeTestFile(t, repo, "untracked.go", []byte("package untracked\n"))

	got, err := scanner.WalkFiles(repo)
	if err != nil {
		t.Fatalf("WalkFiles returned error: %v", err)
	}

	wantPaths := []string{
		"cmd/app/main.go",
		"pkg/util/helper.go",
		"pkg/util/helper_test.go",
		"styles/site.css",
		"web/app.tsx",
	}
	gotPaths := make([]string, 0, len(got))
	for _, f := range got {
		gotPaths = append(gotPaths, f.RelPath)
	}
	if !slices.Equal(gotPaths, wantPaths) {
		t.Fatalf("WalkFiles paths = %v, want %v", gotPaths, wantPaths)
	}
}

func TestWalkFiles_NonGitFallback(t *testing.T) {
	ensureStubAnalyzers()
	dir := t.TempDir()

	writeTestFile(t, dir, "src/a.py", []byte("x = 1\ny = 2\n"))
	writeTestFile(t, dir, "src/b.ts", []byte("export const b = 1;\n"))
	writeTestFile(t, dir, "node_modules/pkg/index.js", []byte("export {};\n"))
	writeTestFile(t, dir, ".venv/mod.py", []byte("z = 0\n"))
	writeTestFile(t, dir, "dist/app.js", []byte("var a = 1;\n"))
	writeTestFile(t, dir, "build/out.go", []byte("package out\n"))
	writeTestFile(t, dir, "package-lock.json", []byte("{}\n"))
	writeTestFile(t, dir, "src/blob.py", []byte{'#', ' ', 0x00, 'b', 'i', 'n'})
	writeTestFile(t, dir, "notes.txt", []byte("plain notes\n"))

	got, err := scanner.WalkFiles(dir)
	if err != nil {
		t.Fatalf("WalkFiles(non-git) returned error: %v", err)
	}

	wantPaths := []string{"src/a.py", "src/b.ts"}
	gotPaths := make([]string, 0, len(got))
	for _, f := range got {
		gotPaths = append(gotPaths, f.RelPath)
	}
	if !slices.Equal(gotPaths, wantPaths) {
		t.Fatalf("WalkFiles(non-git) paths = %v, want %v", gotPaths, wantPaths)
	}
}

func TestClassifyLanguageAndIsTest(t *testing.T) {
	cases := []struct {
		path     string
		wantLang string
		wantTest bool
	}{
		{"main.go", "go", false},
		{"pkg/foo_test.go", "go", true},
		{"app/service.py", "python", false},
		{"app/test_service.py", "python", true},
		{"app/service_test.py", "python", true},
		{"tests/helpers.py", "python", true},
		{"pkg/tests/conftest.py", "python", true},
		{"src/index.ts", "typescript", false},
		{"src/App.tsx", "typescript", false},
		{"src/index.test.ts", "typescript", true},
		{"src/App.spec.tsx", "typescript", true},
		{"src/util.js", "javascript", false},
		{"src/Widget.jsx", "javascript", false},
		{"src/util.test.js", "javascript", true},
		{"src/Widget.spec.jsx", "javascript", true},
		{"Sources/Core/Auth.swift", "swift", false},
		{"Sources/Core/AuthTests.swift", "swift", true},
		{"Tests/CoreTests/Helper.swift", "swift", true},
		{"styles/main.css", "css", false},
		{"README.md", "", false},
	}

	for _, tc := range cases {
		if got := scanner.ClassifyLanguage(tc.path); got != tc.wantLang {
			t.Errorf("ClassifyLanguage(%q) = %q, want %q", tc.path, got, tc.wantLang)
		}
		if got := scanner.IsTestFile(tc.path); got != tc.wantTest {
			t.Errorf("IsTestFile(%q) = %v, want %v", tc.path, got, tc.wantTest)
		}
	}
}

func TestWalkFiles_LineCountAndAnalyzerDispatch(t *testing.T) {
	ensureStubAnalyzers()
	dir := t.TempDir()

	writeTestFile(t, dir, "empty.go", []byte(""))
	writeTestFile(t, dir, "one_no_nl.go", []byte("package a"))
	writeTestFile(t, dir, "two_no_nl.go", []byte("package a\n// import example.com/repo/util"))
	writeTestFile(t, dir, "three_nl.go", []byte("package a\n\nfunc f() {}\n"))
	writeTestFile(t, dir, "style.css", []byte("body {}\n"))

	got, err := scanner.WalkFiles(dir)
	if err != nil {
		t.Fatalf("WalkFiles error: %v", err)
	}
	byPath := metricsByPath(got)

	wantLines := map[string]int{
		"empty.go":     0,
		"one_no_nl.go": 1,
		"two_no_nl.go": 2,
		"three_nl.go":  3,
		"style.css":    1,
	}
	for path, want := range wantLines {
		m, ok := byPath[path]
		if !ok {
			t.Fatalf("missing file %q in results", path)
		}
		if m.LineCount != want {
			t.Errorf("%s LineCount = %d, want %d", path, m.LineCount, want)
		}
	}

	m := byPath["two_no_nl.go"]
	if m.Analysis == nil {
		t.Fatalf("two_no_nl.go Analysis is nil; expected analyzer dispatch")
	}
	if m.Analysis.Language != "go" || m.Analysis.RelPath != "two_no_nl.go" {
		t.Errorf("unexpected Analysis metadata: %+v", m.Analysis)
	}
	if !slices.Equal(m.Analysis.Imports, []string{"example.com/repo/util"}) {
		t.Errorf("two_no_nl.go Analysis.Imports = %v, want [example.com/repo/util]", m.Analysis.Imports)
	}
	if byPath["style.css"].Analysis != nil {
		t.Errorf("style.css should have nil Analysis when no CSS analyzer is registered")
	}
}

func TestComputeImportFanIn(t *testing.T) {
	files := []model.FileMetrics{
		{
			RelPath: "cmd/main.go", Language: "go", IsTest: false,
			Analysis: &model.FileAnalysis{
				RelPath: "cmd/main.go",
				Imports: []string{"example.com/repo/internal/util", "example.com/repo/internal/util"},
			},
		},
		{
			RelPath: "cmd/main_test.go", Language: "go", IsTest: true,
			Analysis: &model.FileAnalysis{
				RelPath: "cmd/main_test.go",
				Imports: []string{"example.com/repo/internal/util"},
			},
		},
		{
			RelPath: "internal/api/handler.go", Language: "go", IsTest: false,
			Analysis: &model.FileAnalysis{
				RelPath: "internal/api/handler.go",
				Imports: []string{"example.com/repo/internal/util"},
			},
		},
		{
			RelPath: "internal/util/a.go", Language: "go", IsTest: false,
			Analysis: &model.FileAnalysis{
				RelPath: "internal/util/a.go",
				Imports: []string{"example.com/repo/internal/util"},
			},
		},
		{
			RelPath: "internal/util/b.go", Language: "go", IsTest: false,
		},
		{
			RelPath: "internal/util/a_test.go", Language: "go", IsTest: true,
		},
		{
			RelPath: "web/app.ts", Language: "typescript", IsTest: false,
			Analysis: &model.FileAnalysis{
				RelPath: "web/app.ts",
				Imports: []string{"./shared/format", "../lib/calc"},
			},
		},
		{RelPath: "web/shared/format.ts", Language: "typescript", IsTest: false},
		{RelPath: "lib/calc.ts", Language: "typescript", IsTest: false},
		{
			RelPath: "pyapp/main.py", Language: "python", IsTest: false,
			Analysis: &model.FileAnalysis{
				RelPath: "pyapp/main.py",
				Imports: []string{"pyapp.core.auth"},
			},
		},
		{RelPath: "pyapp/core/auth.py", Language: "python", IsTest: false},
	}

	scanner.ComputeImportFanIn(files)
	byPath := metricsByPath(files)

	wantFanIn := map[string]int{
		"cmd/main.go":             0,
		"cmd/main_test.go":        0,
		"internal/api/handler.go": 0,
		"internal/util/a.go":      2, // cmd/main.go (deduped) + internal/api/handler.go; not self, not main_test.go
		"internal/util/b.go":      3, // cmd/main.go + internal/api/handler.go + internal/util/a.go
		"internal/util/a_test.go": 0, // test targets do not accrue production fan-in
		"web/shared/format.ts":    1,
		"lib/calc.ts":             1,
		"pyapp/core/auth.py":      1,
	}
	for path, want := range wantFanIn {
		if got := byPath[path].ImportFanIn; got != want {
			t.Errorf("%s ImportFanIn = %d, want %d", path, got, want)
		}
	}
}

func TestScanRepo_GitChurnCochangeAndFanIn(t *testing.T) {
	ensureStubAnalyzers()
	repo := initTestRepo(t)

	commitFiles(t, repo, "c1", map[string]string{
		"pkg/a.go":      "package pkg\n// import example.com/repo/core\n",
		"pkg/b.go":      "package pkg\n// import example.com/repo/core\n",
		"pkg/c.go":      "package pkg\n",
		"core/core.go":  "package core\nfunc Run() {}\n",
		"pkg/a_test.go": "package pkg\n// import example.com/repo/core\n",
	})
	commitFiles(t, repo, "c2", map[string]string{
		"pkg/a.go": "package pkg\n// import example.com/repo/core\n// v2\n",
		"pkg/b.go": "package pkg\n// import example.com/repo/core\n// v2\n",
	})
	commitFiles(t, repo, "c3", map[string]string{
		"pkg/a.go": "package pkg\n// import example.com/repo/core\n// v3\n",
		"pkg/b.go": "package pkg\n// import example.com/repo/core\n// v3\n",
		"pkg/c.go": "package pkg\n// v3\n",
	})
	commitFiles(t, repo, "c4", map[string]string{
		"pkg/a.go":    "package pkg\n// import example.com/repo/core\n// v4\n",
		"pkg/solo.go": "package pkg\n",
	})

	files, err := scanner.ScanRepo(repo, 0)
	if err != nil {
		t.Fatalf("ScanRepo error: %v", err)
	}
	byPath := metricsByPath(files)

	if got := byPath["pkg/a.go"]; got.CommitsInWindow != 4 || got.LineCount != 3 || got.IsTest {
		t.Errorf("pkg/a.go metrics = %+v, want commits=4 lines=3 isTest=false", got)
	}
	if !slices.Equal(byPath["pkg/a.go"].CochangePartners, []string{"pkg/b.go", "pkg/c.go"}) {
		t.Errorf("pkg/a.go CochangePartners = %v, want [pkg/b.go pkg/c.go]", byPath["pkg/a.go"].CochangePartners)
	}
	if got := byPath["pkg/b.go"]; got.CommitsInWindow != 3 {
		t.Errorf("pkg/b.go CommitsInWindow = %d, want 3", got.CommitsInWindow)
	}
	if !slices.Equal(byPath["pkg/b.go"].CochangePartners, []string{"pkg/a.go", "pkg/c.go"}) {
		t.Errorf("pkg/b.go CochangePartners = %v, want [pkg/a.go pkg/c.go]", byPath["pkg/b.go"].CochangePartners)
	}
	if got := byPath["pkg/c.go"]; got.CommitsInWindow != 2 {
		t.Errorf("pkg/c.go CommitsInWindow = %d, want 2", got.CommitsInWindow)
	}
	if !slices.Equal(byPath["pkg/c.go"].CochangePartners, []string{"pkg/a.go", "pkg/b.go"}) {
		t.Errorf("pkg/c.go CochangePartners = %v, want [pkg/a.go pkg/b.go]", byPath["pkg/c.go"].CochangePartners)
	}
	if got := byPath["pkg/solo.go"]; got.CommitsInWindow != 1 || len(got.CochangePartners) != 0 {
		t.Errorf("pkg/solo.go = %+v, want commits=1 and no cochange partners", got)
	}
	if !byPath["pkg/a_test.go"].IsTest {
		t.Errorf("pkg/a_test.go IsTest = false, want true")
	}
	if got := byPath["core/core.go"].ImportFanIn; got != 2 {
		t.Errorf("core/core.go ImportFanIn = %d, want 2", got)
	}

	// Verify commit window cap limits history to the 2 most recent commits (c3, c4).
	windowed, err := scanner.CollectGitChurn(repo, 2)
	if err != nil {
		t.Fatalf("CollectGitChurn(window=2) error: %v", err)
	}
	if windowed["pkg/a.go"].CommitsInWindow != 2 || windowed["pkg/b.go"].CommitsInWindow != 1 {
		t.Errorf("windowed churn = %+v, want a=2 b=1", windowed)
	}
	if len(windowed["pkg/a.go"].CochangePartners) != 0 {
		t.Errorf("windowed pkg/a.go CochangePartners = %v, want empty", windowed["pkg/a.go"].CochangePartners)
	}
}

func TestCollectGitChurnAndScanRepo_EdgeCases(t *testing.T) {
	ensureStubAnalyzers()

	t.Run("empty_git_repo", func(t *testing.T) {
		repo := initTestRepo(t)
		writeTestFile(t, repo, "untracked.go", []byte("package u\n"))

		churn, err := scanner.CollectGitChurn(repo, 500)
		if err != nil {
			t.Fatalf("CollectGitChurn(empty repo) error: %v", err)
		}
		if len(churn) != 0 {
			t.Errorf("expected empty churn map, got %+v", churn)
		}
		files, err := scanner.ScanRepo(repo, 500)
		if err != nil {
			t.Fatalf("ScanRepo(empty repo) error: %v", err)
		}
		if len(files) != 0 {
			t.Errorf("expected 0 tracked files in empty repo, got %+v", files)
		}
	})

	t.Run("non_git_directory", func(t *testing.T) {
		dir := t.TempDir()
		writeTestFile(t, dir, "app.go", []byte("package app\nfunc Main() {}\n"))

		churn, err := scanner.CollectGitChurn(dir, 500)
		if err != nil {
			t.Fatalf("CollectGitChurn(non-git) error: %v", err)
		}
		if len(churn) != 0 {
			t.Errorf("expected empty churn map, got %+v", churn)
		}
		files, err := scanner.ScanRepo(dir, 500)
		if err != nil {
			t.Fatalf("ScanRepo(non-git) error: %v", err)
		}
		if len(files) != 1 || files[0].RelPath != "app.go" || files[0].LineCount != 2 || files[0].CommitsInWindow != 0 {
			t.Errorf("unexpected ScanRepo(non-git) result: %+v", files)
		}
	})

	t.Run("shallow_clone", func(t *testing.T) {
		origin := initTestRepo(t)
		commitFiles(t, origin, "c1", map[string]string{"a.go": "package a\n", "b.go": "package a\n"})
		commitFiles(t, origin, "c2", map[string]string{"a.go": "package a\n// 2\n", "b.go": "package a\n// 2\n"})
		commitFiles(t, origin, "c3", map[string]string{"a.go": "package a\n// 3\n"})

		shallow := filepath.Join(t.TempDir(), "shallow")
		runGit(t, t.TempDir(), "clone", "--depth", "1", "file://"+origin, shallow)

		churn, err := scanner.CollectGitChurn(shallow, 500)
		if err != nil {
			t.Fatalf("CollectGitChurn(shallow) error: %v", err)
		}
		if churn["a.go"].CommitsInWindow != 1 {
			t.Errorf("shallow a.go CommitsInWindow = %d, want 1", churn["a.go"].CommitsInWindow)
		}
		files, err := scanner.ScanRepo(shallow, 500)
		if err != nil {
			t.Fatalf("ScanRepo(shallow) error: %v", err)
		}
		byPath := metricsByPath(files)
		if byPath["a.go"].LineCount != 2 || byPath["a.go"].CommitsInWindow != 1 {
			t.Errorf("shallow ScanRepo a.go = %+v, want lines=2 commits=1", byPath["a.go"])
		}
	})
}

func TestComputeImportFanIn_PythonNestedSrcAndRoots(t *testing.T) {
	files := []model.FileMetrics{
		{
			RelPath: "src/sample_app/control_plane/order_state.py", Language: "python", IsTest: false,
			Analysis: &model.FileAnalysis{
				RelPath: "src/sample_app/control_plane/order_state.py",
				Imports: []string{"sample_app.control_plane.order_state"}, // self-import must not count
			},
		},
		{
			RelPath: "src/sample_app/control_plane/runner.py", Language: "python", IsTest: false,
			Analysis: &model.FileAnalysis{
				RelPath: "src/sample_app/control_plane/runner.py",
				Imports: []string{
					"sample_app.control_plane.order_state",
					"sample_app.control_plane.order_state", // duplicate import from same file
				},
			},
		},
		{
			RelPath: "src/sample_app/analyst/agent.py", Language: "python", IsTest: false,
			Analysis: &model.FileAnalysis{
				RelPath: "src/sample_app/analyst/agent.py",
				Imports: []string{"sample_app.control_plane.order_state"},
			},
		},
		{
			RelPath: "tests/test_order_state.py", Language: "python", IsTest: true,
			Analysis: &model.FileAnalysis{
				RelPath: "tests/test_order_state.py",
				Imports: []string{"sample_app.control_plane.order_state"}, // test importer must not count
			},
		},
		{
			RelPath: "scripts/run_eval.py", Language: "python", IsTest: false,
			Analysis: &model.FileAnalysis{
				RelPath: "scripts/run_eval.py",
				Imports: []string{"sample_app.analyst.agent"},
			},
		},
		{RelPath: "skills/coordinator/scripts/coord_lib/worktrees_gates.py", Language: "python", IsTest: false},
		{
			RelPath: "skills/coordinator/scripts/coord_cli.py", Language: "python", IsTest: false,
			Analysis: &model.FileAnalysis{
				RelPath: "skills/coordinator/scripts/coord_cli.py",
				Imports: []string{"coord_lib.worktrees_gates"},
			},
		},
		{
			RelPath: "skills/coordinator/scripts/coord_lib/runner.py", Language: "python", IsTest: false,
			Analysis: &model.FileAnalysis{
				RelPath: "skills/coordinator/scripts/coord_lib/runner.py",
				Imports: []string{"coord_lib.worktrees_gates"},
			},
		},
		{RelPath: "backend/api/auth.py", Language: "python", IsTest: false},
		{
			RelPath: "backend/routes/login.py", Language: "python", IsTest: false,
			Analysis: &model.FileAnalysis{
				RelPath: "backend/routes/login.py",
				Imports: []string{"api.auth"},
			},
		},
		{RelPath: "dashboard/ui/charts.py", Language: "python", IsTest: false},
		{
			RelPath: "dashboard/app.py", Language: "python", IsTest: false,
			Analysis: &model.FileAnalysis{
				RelPath: "dashboard/app.py",
				Imports: []string{"ui.charts"},
			},
		},
		{RelPath: "scripts/pkg/mod.py", Language: "python", IsTest: false},
		{
			RelPath: "scripts/cli.py", Language: "python", IsTest: false,
			Analysis: &model.FileAnalysis{
				RelPath: "scripts/cli.py",
				Imports: []string{"pkg.mod"},
			},
		},
	}

	scanner.ComputeImportFanIn(files)
	byPath := metricsByPath(files)

	wantFanIn := map[string]int{
		"src/sample_app/control_plane/order_state.py":             2,
		"src/sample_app/analyst/agent.py":                         1,
		"skills/coordinator/scripts/coord_lib/worktrees_gates.py": 2,
		"backend/api/auth.py":                                     1,
		"dashboard/ui/charts.py":                                  1,
		"scripts/pkg/mod.py":                                      1,
		"tests/test_order_state.py":                               0,
	}
	for rel, want := range wantFanIn {
		if got := byPath[rel].ImportFanIn; got != want {
			t.Errorf("%s ImportFanIn = %d, want %d", rel, got, want)
		}
	}
}

func TestComputeImportFanIn_PythonPackageInit(t *testing.T) {
	files := []model.FileMetrics{
		{RelPath: "src/sample_app/control_plane/__init__.py", Language: "python", IsTest: false},
		{RelPath: "src/sample_app/control_plane/order_state.py", Language: "python", IsTest: false},
		{
			RelPath: "src/pkg/sub/__init__.py", Language: "python", IsTest: false,
			Analysis: &model.FileAnalysis{
				RelPath: "src/pkg/sub/__init__.py",
				Imports: []string{".helper", "pkg.sub"}, // relative sibling + self-package import
			},
		},
		{RelPath: "src/pkg/sub/helper.py", Language: "python", IsTest: false},
		{
			RelPath: "src/pkg/sub/consumer.py", Language: "python", IsTest: false,
			Analysis: &model.FileAnalysis{
				RelPath: "src/pkg/sub/consumer.py",
				Imports: []string{"pkg.sub"},
			},
		},
		{RelPath: "src/ns_pkg/sub/leaf.py", Language: "python", IsTest: false},
		{
			RelPath: "scripts/driver.py", Language: "python", IsTest: false,
			Analysis: &model.FileAnalysis{
				RelPath: "scripts/driver.py",
				Imports: []string{"sample_app.control_plane", "pkg.sub", "ns_pkg.sub"},
			},
		},
	}

	scanner.ComputeImportFanIn(files)
	byPath := metricsByPath(files)

	wantFanIn := map[string]int{
		"src/sample_app/control_plane/__init__.py":    1,
		"src/sample_app/control_plane/order_state.py": 0, // __init__.py matched; sibling module not inflated
		"src/pkg/sub/__init__.py":                     2, // driver.py + consumer.py; not self
		"src/pkg/sub/helper.py":                       1, // only via relative .helper from __init__.py
		"src/ns_pkg/sub/leaf.py":                      1, // namespace package fallback when __init__.py is absent
	}
	for rel, want := range wantFanIn {
		if got := byPath[rel].ImportFanIn; got != want {
			t.Errorf("%s ImportFanIn = %d, want %d", rel, got, want)
		}
	}
}

func TestComputeImportFanIn_PythonSingleSegmentAndFalsePositiveGuards(t *testing.T) {
	files := []model.FileMetrics{
		// Same-dir sibling match
		{RelPath: "dashboard/report_views.py", Language: "python", IsTest: false},
		{
			RelPath: "dashboard/app.py", Language: "python", IsTest: false,
			Analysis: &model.FileAnalysis{
				RelPath: "dashboard/app.py",
				Imports: []string{"report_views"},
			},
		},
		// Ancestor known root sibling match (backend/)
		{RelPath: "backend/service.py", Language: "python", IsTest: false},
		{
			RelPath: "backend/routes/orders.py", Language: "python", IsTest: false,
			Analysis: &model.FileAnalysis{
				RelPath: "backend/routes/orders.py",
				Imports: []string{"service"},
			},
		},
		// Repo-root sibling and src/ root package match
		{RelPath: "root_mod.py", Language: "python", IsTest: false},
		{RelPath: "src/sample_app/__init__.py", Language: "python", IsTest: false},
		{
			RelPath: "scripts/tool.py", Language: "python", IsTest: false,
			Analysis: &model.FileAnalysis{
				RelPath: "scripts/tool.py",
				Imports: []string{"root_mod", "sample_app"},
			},
		},
		// Negative false-positive targets that must stay at 0
		{RelPath: "other/deep/nested/service.py", Language: "python", IsTest: false},
		{RelPath: "src/unrelated/pkg/report_views.py", Language: "python", IsTest: false},
		{RelPath: "src/unrelated/pkg/os.py", Language: "python", IsTest: false},
		{RelPath: "src/unrelated/pkg/json.py", Language: "python", IsTest: false},
		{RelPath: "src/custom/responses.py", Language: "python", IsTest: false},
		{RelPath: "src/local/pkg/mod.py", Language: "python", IsTest: false},
		{RelPath: "skills/coordinator/scripts/coord_lib/worktrees_gates.py", Language: "python", IsTest: false},
		{
			RelPath: "app/main.py", Language: "python", IsTest: false,
			Analysis: &model.FileAnalysis{
				RelPath: "app/main.py",
				Imports: []string{
					"service",           // must NOT match backend/service.py or other/deep/nested/service.py
					"report_views",          // must NOT match dashboard/report_views.py or src/unrelated/pkg/report_views.py
					"os",                // must NOT match src/unrelated/pkg/os.py
					"json",              // must NOT match src/unrelated/pkg/json.py
					"fastapi.responses", // must NOT match src/custom/responses.py
					"external.pkg.mod",  // must NOT match src/local/pkg/mod.py
				},
			},
		},
		{
			RelPath: "web/client.ts", Language: "typescript", IsTest: false,
			Analysis: &model.FileAnalysis{
				RelPath: "web/client.ts",
				Imports: []string{"coord_lib.worktrees_gates"}, // non-Python importer must not match Python suffix
			},
		},
	}

	scanner.ComputeImportFanIn(files)
	byPath := metricsByPath(files)

	wantFanIn := map[string]int{
		"dashboard/report_views.py":                                   1,
		"backend/service.py":                                      1,
		"root_mod.py":                                             1,
		"src/sample_app/__init__.py":                              1,
		"other/deep/nested/service.py":                            0,
		"src/unrelated/pkg/report_views.py":                           0,
		"src/unrelated/pkg/os.py":                                 0,
		"src/unrelated/pkg/json.py":                               0,
		"src/custom/responses.py":                                 0,
		"src/local/pkg/mod.py":                                    0,
		"skills/coordinator/scripts/coord_lib/worktrees_gates.py": 0,
	}
	for rel, want := range wantFanIn {
		if got := byPath[rel].ImportFanIn; got != want {
			t.Errorf("%s ImportFanIn = %d, want %d", rel, got, want)
		}
	}
}

func TestScanRepo_PythonNestedDottedFanIn(t *testing.T) {
	ensureStubAnalyzers()
	dir := t.TempDir()

	writeTestFile(t, dir, "src/pkg/mod.py", []byte("def run():\n    return 1\n"))
	writeTestFile(t, dir, "src/pkg/sub/__init__.py", []byte("VAL = 1\n"))
	writeTestFile(t, dir, "scripts/run.py", []byte("# import pkg.mod\n# import pkg.sub\n"))

	files, err := scanner.ScanRepo(dir, 0)
	if err != nil {
		t.Fatalf("ScanRepo error: %v", err)
	}
	byPath := metricsByPath(files)
	if got := byPath["src/pkg/mod.py"].ImportFanIn; got != 1 {
		t.Errorf("src/pkg/mod.py ImportFanIn = %d, want 1", got)
	}
	if got := byPath["src/pkg/sub/__init__.py"].ImportFanIn; got != 1 {
		t.Errorf("src/pkg/sub/__init__.py ImportFanIn = %d, want 1", got)
	}
}
