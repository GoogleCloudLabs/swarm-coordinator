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

package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
)

type pluginManifest struct {
	Name             string   `json:"name"`
	DisplayName      string   `json:"displayName"`
	Version          string   `json:"version"`
	Description      string   `json:"description"`
	Category         string   `json:"category"`
	License          string   `json:"license"`
	SuggestedPrompts []string `json:"suggestedPrompts"`
}

type ratchetBaselineJSON struct {
	DefaultMaxLines       int            `json:"default_max_lines"`
	GrandfatheredCeilings map[string]int `json:"grandfathered_ceilings"`
}

type githubIssueJSON struct {
	TicketID      string   `json:"ticket_id"`
	Phase         int      `json:"phase"`
	Title         string   `json:"title"`
	Labels        []string `json:"labels"`
	Body          string   `json:"body"`
	DependsOn     []string `json:"depends_on"`
	AssignedFiles []string `json:"assigned_files"`
}

type coordinatorPatchJSON struct {
	WorkflowProfile      string   `json:"workflow_profile"`
	DeliveryMode         string   `json:"delivery_mode"`
	MaxUnitLines         int      `json:"max_unit_lines"`
	LockedWiringFiles    []string `json:"locked_wiring_files"`
	ProtectedWiringFiles []string `json:"protected_wiring_files"`
}

func repoRootDir(t *testing.T) string {
	t.Helper()
	root, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatalf("resolve repo root: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "go.mod")); err != nil {
		t.Fatalf("go.mod not found at resolved repo root %s: %v", root, err)
	}
	return root
}

func runExec(t *testing.T, dir, bin string, args ...string) (int, string, string) {
	t.Helper()
	cmd := exec.Command(bin, args...)
	if dir != "" {
		cmd.Dir = dir
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	if err == nil {
		return 0, stdout.String(), stderr.String()
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		return exitErr.ExitCode(), stdout.String(), stderr.String()
	}
	t.Fatalf("run %s %v failed to start: %v", bin, args, err)
	return -1, "", ""
}

func runGitFixture(t *testing.T, repoDir string, args ...string) string {
	t.Helper()
	fullArgs := append([]string{"-C", repoDir, "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"}, args...)
	cmd := exec.Command("git", fullArgs...)
	cmd.Env = append(os.Environ(),
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_CONFIG_GLOBAL=/dev/null",
		"GIT_AUTHOR_NAME=Fixture Author",
		"GIT_AUTHOR_EMAIL=fixture@example.com",
		"GIT_COMMITTER_NAME=Fixture Author",
		"GIT_COMMITTER_EMAIL=fixture@example.com",
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
	}
	return string(out)
}

func writeFileChecked(t *testing.T, root, relPath, content string) string {
	t.Helper()
	full := filepath.Join(root, filepath.FromSlash(relPath))
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", filepath.Dir(full), err)
	}
	if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
		t.Fatalf("write %s: %v", full, err)
	}
	return full
}

func countTextLines(s string) int {
	if s == "" {
		return 0
	}
	n := strings.Count(s, "\n")
	if !strings.HasSuffix(s, "\n") {
		n++
	}
	return n
}

// TestPluginManifestE2E verifies AC1: plugin.json is a valid Antigravity manifest.
func TestPluginManifestE2E(t *testing.T) {
	root := repoRootDir(t)
	manifestPath := filepath.Join(root, "plugin.json")
	data, err := os.ReadFile(manifestPath)
	if os.IsNotExist(err) {
		t.Skip("standalone plugin.json omitted when folded into swarm-coordinator")
	}
	if err != nil {
		t.Fatalf("read plugin.json: %v", err)
	}

	var m pluginManifest
	if err := json.Unmarshal(data, &m); err != nil {
		t.Fatalf("parse plugin.json: %v", err)
	}

	if m.Name != "agent-refactor" {
		t.Errorf("plugin.json name = %q, want %q", m.Name, "agent-refactor")
	}
	if m.DisplayName != "Agent Refactor" {
		t.Errorf("plugin.json displayName = %q, want %q", m.DisplayName, "Agent Refactor")
	}
	if m.Version != "0.1.0" {
		t.Errorf("plugin.json version = %q, want %q", m.Version, "0.1.0")
	}
	if strings.TrimSpace(m.Description) == "" {
		t.Errorf("plugin.json description must be non-empty")
	}
	if strings.TrimSpace(m.Category) == "" {
		t.Errorf("plugin.json category must be non-empty")
	}
	if m.License != "Apache-2.0" {
		t.Errorf("plugin.json license = %q, want %q", m.License, "Apache-2.0")
	}
	if len(m.SuggestedPrompts) < 3 {
		t.Fatalf("plugin.json suggestedPrompts len = %d, want at least 3", len(m.SuggestedPrompts))
	}
	for i, prompt := range m.SuggestedPrompts {
		if strings.TrimSpace(prompt) == "" {
			t.Errorf("plugin.json suggestedPrompts[%d] is empty", i)
		}
	}
}

// TestSkillMarkdownE2E verifies AC2: SKILL.md frontmatter, 4-step workflow, and plain-spoken prose.
func TestSkillMarkdownE2E(t *testing.T) {
	root := repoRootDir(t)
	skillPath := filepath.Join(root, "skills", "agent-refactor", "SKILL.md")
	if _, statErr := os.Stat(skillPath); statErr != nil {
		skillPath = filepath.Join(root, "..", "..", "skills", "agent-refactor", "SKILL.md")
	}
	data, err := os.ReadFile(skillPath)
	if err != nil {
		t.Fatalf("read skills/agent-refactor/SKILL.md: %v", err)
	}
	content := string(data)

	if !strings.HasPrefix(content, "---\n") {
		t.Fatalf("SKILL.md must begin with YAML frontmatter delimiter ---")
	}
	rest := content[len("---\n"):]
	endIdx := strings.Index(rest, "\n---\n")
	if endIdx < 0 {
		t.Fatalf("SKILL.md missing closing YAML frontmatter delimiter ---")
	}
	frontmatter := rest[:endIdx]
	body := rest[endIdx+len("\n---\n"):]

	if !regexp.MustCompile(`(?m)^name:\s*agent-refactor\s*$`).MatchString(frontmatter) {
		t.Errorf("SKILL.md frontmatter missing 'name: agent-refactor'\nfrontmatter:\n%s", frontmatter)
	}
	if !regexp.MustCompile(`(?m)^description:\s*\S+`).MatchString(frontmatter) {
		t.Errorf("SKILL.md frontmatter missing non-empty 'description:'\nfrontmatter:\n%s", frontmatter)
	}

	requiredSnippets := []string{
		"scripts/agent-refactor scan",
		"Agent-Readiness Score",
		"scripts/agent-refactor emit",
		"--out .agents/refactor-plan",
		"--formats markdown,github-json,ratchet,graph,capsule",
		"scripts/gen_graph.py",
		".agent/graph.json",
		"Turn-1 Semantic Graph",
		"scripts/test_capsule.sh",
		"scripts/gen_capsule_imports.sh",
		".agents/refactor/CAPSULES.md",
		"subpackage",
		"tests/unit/",
		"pkgutil.iter_modules",
		"monkeypatch.setattr",
		"[tool.coverage.run]",
		"ratchet-check",
		"Swarm Coordinator",
	}
	for _, want := range requiredSnippets {
		if !strings.Contains(body, want) {
			t.Errorf("SKILL.md body missing required workflow reference %q", want)
		}
	}

	jargonRe := regexp.MustCompile(`(?i)\b(seams?|footguns?|blast radius)\b`)
	if match := jargonRe.FindString(content); match != "" {
		t.Errorf("SKILL.md must avoid engineering jargon metaphor %q", match)
	}
}

// TestLauncherShimAndGitIgnoreE2E verifies AC3 and AC4: scripts/agent-refactor caching, rebuilds, and .gitignore.
func TestLauncherShimAndGitIgnoreE2E(t *testing.T) {
	root := repoRootDir(t)

	gitignoreBytes, err := os.ReadFile(filepath.Join(root, ".gitignore"))
	if err != nil {
		t.Fatalf("read .gitignore: %v", err)
	}
	hasCacheIgnore := false
	for _, line := range strings.Split(string(gitignoreBytes), "\n") {
		if strings.TrimSpace(line) == ".cache/" {
			hasCacheIgnore = true
			break
		}
	}
	if !hasCacheIgnore {
		t.Errorf(".gitignore missing '.cache/' entry")
	}

	shimPath := filepath.Join(root, "scripts", "agent-refactor")
	info, err := os.Stat(shimPath)
	if err != nil {
		t.Fatalf("stat scripts/agent-refactor: %v", err)
	}
	if info.Mode()&0o111 == 0 {
		t.Errorf("scripts/agent-refactor mode = %o, want executable", info.Mode())
	}
	shimBytes, err := os.ReadFile(shimPath)
	if err != nil {
		t.Fatalf("read scripts/agent-refactor: %v", err)
	}
	shimLines := strings.Split(string(shimBytes), "\n")
	if len(shimLines) < 2 || strings.TrimSpace(shimLines[0]) != "#!/usr/bin/env sh" {
		t.Errorf("scripts/agent-refactor line 1 = %q, want %q", shimLines[0], "#!/usr/bin/env sh")
	}
	if len(shimLines) < 2 || !strings.Contains(shimLines[1], "AGENT_UNIT:") {
		t.Errorf("scripts/agent-refactor line 2 missing AGENT_UNIT: header")
	}

	beforeStatus := runGitFixture(t, root, "status", "--porcelain")

	cacheDir := filepath.Join(root, ".cache")
	cachedBin := filepath.Join(cacheDir, "agent-refactor")
	_, cacheDirExistedErr := os.Stat(cacheDir)
	_, cachedBinExistedErr := os.Stat(cachedBin)
	t.Cleanup(func() {
		if cachedBinExistedErr != nil {
			_ = os.Remove(cachedBin)
		}
		if cacheDirExistedErr != nil {
			_ = os.Remove(cacheDir)
		}
	})

	// Invoke from a separate working directory to verify caller CWD independence.
	callerDir := t.TempDir()
	code, stdout, stderr := runExec(t, callerDir, shimPath, "--version")
	if code != 0 {
		t.Fatalf("scripts/agent-refactor --version exit=%d\nstdout:\n%s\nstderr:\n%s", code, stdout, stderr)
	}
	if strings.TrimSpace(stdout) != "agent-refactor 0.1.0" {
		t.Errorf("scripts/agent-refactor --version stdout = %q, want %q", strings.TrimSpace(stdout), "agent-refactor 0.1.0")
	}

	stat1, err := os.Stat(cachedBin)
	if err != nil {
		t.Fatalf("expected cached binary at %s: %v", cachedBin, err)
	}
	if stat1.Mode()&0o111 == 0 {
		t.Errorf("cached binary %s is not executable (mode %o)", cachedBin, stat1.Mode())
	}

	// Second invocation must reuse the cached binary without rebuilding.
	code2, stdout2, stderr2 := runExec(t, callerDir, shimPath, "--version")
	if code2 != 0 || strings.TrimSpace(stdout2) != "agent-refactor 0.1.0" {
		t.Fatalf("second shim run failed: exit=%d stdout=%q stderr=%q", code2, stdout2, stderr2)
	}
	stat2, err := os.Stat(cachedBin)
	if err != nil {
		t.Fatalf("stat cached binary after second run: %v", err)
	}
	if !stat2.ModTime().Equal(stat1.ModTime()) {
		t.Errorf("cached binary rebuilt unexpectedly on unchanged sources: mtime %v -> %v", stat1.ModTime(), stat2.ModTime())
	}

	// Running the shim must not dirty git status because .cache/ is ignored.
	afterStatus := runGitFixture(t, root, "status", "--porcelain")
	if afterStatus != beforeStatus {
		t.Errorf("git status changed after running scripts/agent-refactor:\nbefore:\n%s\nafter:\n%s", beforeStatus, afterStatus)
	}
	cacheStatus := runGitFixture(t, root, "status", "--porcelain", "--", ".cache")
	if strings.TrimSpace(cacheStatus) != "" {
		t.Errorf(".cache should be ignored by git, got status: %q", cacheStatus)
	}

	// Verify source-change rebuild behavior in an isolated temporary mini-repo copy.
	verifyShimRebuildOnSourceChange(t, shimBytes)
}

func verifyShimRebuildOnSourceChange(t *testing.T, shimBytes []byte) {
	t.Helper()
	miniRepo := t.TempDir()
	miniShim := filepath.Join(miniRepo, "scripts", "agent-refactor")
	if err := os.MkdirAll(filepath.Dir(miniShim), 0o755); err != nil {
		t.Fatalf("mkdir mini scripts: %v", err)
	}
	if err := os.WriteFile(miniShim, shimBytes, 0o755); err != nil {
		t.Fatalf("write mini shim: %v", err)
	}
	goModFile := writeFileChecked(t, miniRepo, "go.mod", "module example.com/mini\n\ngo 1.23\n")
	verFile := writeFileChecked(t, miniRepo, "internal/ver/ver.go", "package ver\n\nconst Value = \"v1\"\n")
	writeFileChecked(t, miniRepo, "cmd/agent-refactor/main.go", "package main\n\nimport (\n\t\"fmt\"\n\t\"example.com/mini/internal/ver\"\n)\n\nfunc main() { fmt.Println(ver.Value) }\n")

	// Concurrent cold-cache invocations must all succeed via atomic build + mv.
	callerDir := t.TempDir()
	var wg sync.WaitGroup
	errs := make(chan string, 4)
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			cmd := exec.Command(miniShim)
			cmd.Dir = callerDir
			out, err := cmd.CombinedOutput()
			if err != nil || strings.TrimSpace(string(out)) != "v1" {
				errs <- fmt.Sprintf("concurrent mini shim failed: err=%v out=%q", err, string(out))
			}
		}()
	}
	wg.Wait()
	close(errs)
	for msg := range errs {
		t.Fatal(msg)
	}

	miniBin := filepath.Join(miniRepo, ".cache", "agent-refactor")
	binStat1, err := os.Stat(miniBin)
	if err != nil {
		t.Fatalf("stat mini cached binary: %v", err)
	}

	// Update internal/*.go and bump mtime forward via os.Chtimes (zero time.Sleep).
	writeFileChecked(t, miniRepo, "internal/ver/ver.go", "package ver\n\nconst Value = \"v2\"\n")
	future := binStat1.ModTime().Add(5 * time.Second)
	if err := os.Chtimes(verFile, future, future); err != nil {
		t.Fatalf("chtimes %s: %v", verFile, err)
	}

	code, out2, errOut := runExec(t, t.TempDir(), miniShim)
	if code != 0 || strings.TrimSpace(out2) != "v2" {
		t.Fatalf("mini shim rebuild after internal/*.go edit failed: exit=%d stdout=%q stderr=%q", code, out2, errOut)
	}

	// Bump go.mod mtime forward and update source to v3 to confirm go.mod triggers rebuild too.
	binStat2, err := os.Stat(miniBin)
	if err != nil {
		t.Fatalf("stat mini cached binary after v2: %v", err)
	}
	writeFileChecked(t, miniRepo, "internal/ver/ver.go", "package ver\n\nconst Value = \"v3\"\n")
	older := binStat2.ModTime().Add(-5 * time.Second)
	if err := os.Chtimes(verFile, older, older); err != nil {
		t.Fatalf("backdate %s: %v", verFile, err)
	}
	newerGoMod := binStat2.ModTime().Add(10 * time.Second)
	if err := os.Chtimes(goModFile, newerGoMod, newerGoMod); err != nil {
		t.Fatalf("chtimes %s: %v", goModFile, err)
	}
	code, out3, errOut := runExec(t, t.TempDir(), miniShim)
	if code != 0 || strings.TrimSpace(out3) != "v3" {
		t.Fatalf("mini shim rebuild after go.mod mtime bump failed: exit=%d stdout=%q stderr=%q", code, out3, errOut)
	}
}

type langFixtureSpec struct {
	name          string
	wantLang      string
	monolithRel   string
	smallRel      string
	newSmallRel   string
	newBigRel     string
	wantMinRoutes int
	buildRepo     func(t *testing.T) (repoDir string, monolithLines int)
	appendOneLine func(orig string) string
	makeSmallFile func() string
	makeBigFile   func() string
}

// TestMultiLanguageBrownfieldPipelineE2E verifies AC5 and AC6 across Go, Python, TypeScript, and Swift.
func TestMultiLanguageBrownfieldPipelineE2E(t *testing.T) {
	root := repoRootDir(t)
	binPath := filepath.Join(t.TempDir(), "agent-refactor")
	code, stdout, stderr := runExec(t, root, "go", "build", "-o", binPath, "./cmd/agent-refactor")
	if code != 0 {
		t.Fatalf("go build ./cmd/agent-refactor failed (exit=%d):\nstdout:\n%s\nstderr:\n%s", code, stdout, stderr)
	}

	specs := []langFixtureSpec{
		{
			name:          "go-http-monolith",
			wantLang:      "go",
			monolithRel:   "cmd/api/server.go",
			smallRel:      "internal/config/config.go",
			newSmallRel:   "internal/health/health.go",
			newBigRel:     "internal/oversized/blob.go",
			wantMinRoutes: 2,
			buildRepo:     buildGoFixtureRepo,
			appendOneLine: func(orig string) string { return orig + "// extra line triggering ratchet\n" },
			makeSmallFile: func() string { return "package health\n\nfunc OK() bool { return true }\n" },
			makeBigFile:   func() string { return generateGoMonolith("oversized", "Blob", 310, false) },
		},
		{
			name:          "python-fastapi-monolith",
			wantLang:      "python",
			monolithRel:   "app/main.py",
			smallRel:      "app/settings.py",
			newSmallRel:   "app/health.py",
			newBigRel:     "app/oversized_worker.py",
			wantMinRoutes: 2,
			buildRepo:     buildPythonFixtureRepo,
			appendOneLine: func(orig string) string { return orig + "# extra line triggering ratchet\n" },
			makeSmallFile: func() string { return "def health_check():\n    return {'ok': True}\n" },
			makeBigFile:   func() string { return generatePythonMonolith(310, false) },
		},
		{
			name:          "typescript-react-monolith",
			wantLang:      "typescript",
			monolithRel:   "src/App.tsx",
			smallRel:      "src/config.ts",
			newSmallRel:   "src/health.ts",
			newBigRel:     "src/OversizedPanel.tsx",
			wantMinRoutes: 2,
			buildRepo:     buildTypeScriptFixtureRepo,
			appendOneLine: func(orig string) string { return orig + "// extra line triggering ratchet\n" },
			makeSmallFile: func() string { return "export function isHealthy(): boolean {\n  return true;\n}\n" },
			makeBigFile:   func() string { return generateTSMonolith(310, false) },
		},
		{
			name:          "swift-package-monolith",
			wantLang:      "swift",
			monolithRel:   "Sources/App/AppController.swift",
			smallRel:      "Sources/App/Config.swift",
			newSmallRel:   "Sources/App/Health.swift",
			newBigRel:     "Sources/App/OversizedService.swift",
			wantMinRoutes: 0,
			buildRepo:     buildSwiftFixtureRepo,
			appendOneLine: func(orig string) string { return orig + "// extra line triggering ratchet\n" },
			makeSmallFile: func() string { return "import Foundation\n\npublic func isHealthy() -> Bool { true }\n" },
			makeBigFile:   func() string { return generateSwiftMonolith(310) },
		},
	}

	triggeredLangs := make(map[string]bool, len(specs))
	for _, tc := range specs {
		t.Run(tc.name, func(t *testing.T) {
			repoDir, monolithLines := tc.buildRepo(t)
			if monolithLines <= 200 {
				t.Fatalf("fixture monolith %s has %d lines, want >200", tc.monolithRel, monolithLines)
			}

			// 1. scan --json
			code, scanOut, scanErr := runExec(t, root, binPath, "scan", repoDir, "--json")
			if code != 0 {
				t.Fatalf("scan failed (exit=%d):\nstderr:\n%s", code, scanErr)
			}
			var report model.ReadinessReport
			if err := json.Unmarshal([]byte(scanOut), &report); err != nil {
				t.Fatalf("unmarshal scan report: %v\nraw:\n%s", err, scanOut)
			}
			verifyScanReport(t, tc, report, monolithLines)
			triggeredLangs[tc.wantLang] = true

			// 2. plan --json
			code, planOut, planErr := runExec(t, root, binPath, "plan", repoDir, "--json")
			if code != 0 {
				t.Fatalf("plan failed (exit=%d):\nstderr:\n%s", code, planErr)
			}
			var plan model.MigrationPlan
			if err := json.Unmarshal([]byte(planOut), &plan); err != nil {
				t.Fatalf("unmarshal plan JSON: %v\nraw:\n%s", err, planOut)
			}
			verifyMigrationPlan(t, tc, plan, monolithLines)

			// 3. emit --out <dir>
			outDir := filepath.Join(t.TempDir(), "refactor-plan")
			code, emitOut, emitErr := runExec(t, root, binPath, "emit", repoDir, "--out", outDir)
			if code != 0 {
				t.Fatalf("emit failed (exit=%d):\nstdout:\n%s\nstderr:\n%s", code, emitOut, emitErr)
			}
			ratchetPath := verifyEmittedArtifacts(t, tc, outDir, plan, monolithLines)

			// 4. ratchet-check enforcement
			verifyRatchetEnforcement(t, root, binPath, repoDir, ratchetPath, tc)
		})
	}

	for _, lang := range []string{"go", "python", "typescript", "swift"} {
		if !triggeredLangs[lang] {
			t.Errorf("expected analyzer for language %q to trigger in E2E suite", lang)
		}
	}
}

func verifyScanReport(t *testing.T, tc langFixtureSpec, report model.ReadinessReport, monolithLines int) {
	t.Helper()
	if report.Score < 0 || report.Score >= 100 {
		t.Errorf("score = %d, want in [0, 99] for brownfield monolith", report.Score)
	}
	if report.FilesOver300 < 1 {
		t.Errorf("files_over_300 = %d, want >= 1", report.FilesOver300)
	}
	if report.MaxProdLines != monolithLines {
		t.Errorf("max_prod_lines = %d, want %d", report.MaxProdLines, monolithLines)
	}

	foundHotspot := false
	for _, h := range report.Hotspots {
		if h.RelPath == tc.monolithRel {
			foundHotspot = true
			if h.CommitsInWindow < 2 {
				t.Errorf("hotspot %s commits_in_window = %d, want >= 2", tc.monolithRel, h.CommitsInWindow)
			}
			if h.LineCount != monolithLines {
				t.Errorf("hotspot %s line_count = %d, want %d", tc.monolithRel, h.LineCount, monolithLines)
			}
		}
	}
	if !foundHotspot {
		t.Errorf("monolith %s not ranked in scan hotspots: %+v", tc.monolithRel, report.Hotspots)
	}

	var monolithFile *model.FileMetrics
	for i := range report.Files {
		if report.Files[i].RelPath == tc.monolithRel {
			monolithFile = &report.Files[i]
			break
		}
	}
	if monolithFile == nil {
		t.Fatalf("monolith %s missing from report.Files", tc.monolithRel)
	}
	if monolithFile.Language != tc.wantLang {
		t.Errorf("monolith language = %q, want %q", monolithFile.Language, tc.wantLang)
	}
	if monolithFile.Analysis == nil {
		t.Fatalf("monolith %s has nil Analysis; analyzer for %s did not trigger", tc.monolithRel, tc.wantLang)
	}
	if monolithFile.Analysis.Language != tc.wantLang {
		t.Errorf("analysis.language = %q, want %q", monolithFile.Analysis.Language, tc.wantLang)
	}
	if len(monolithFile.Analysis.Symbols) < 4 {
		t.Errorf("analysis.symbols len = %d, want >= 4", len(monolithFile.Analysis.Symbols))
	}
	if tc.wantMinRoutes > 0 && len(monolithFile.Analysis.Routes) < tc.wantMinRoutes {
		t.Errorf("analysis.routes len = %d, want >= %d", len(monolithFile.Analysis.Routes), tc.wantMinRoutes)
	}
	if len(monolithFile.Analysis.Exports) < 2 {
		t.Errorf("analysis.exports len = %d, want >= 2", len(monolithFile.Analysis.Exports))
	}
}

func verifyMigrationPlan(t *testing.T, tc langFixtureSpec, plan model.MigrationPlan, monolithLines int) {
	t.Helper()
	phaseByID := make(map[string]int, len(plan.Tickets))
	phaseCounts := [4]int{}
	for _, tk := range plan.Tickets {
		if tk.Phase < 0 || tk.Phase > 3 {
			t.Fatalf("ticket %s has invalid phase %d", tk.TicketID, tk.Phase)
		}
		phaseByID[tk.TicketID] = tk.Phase
		phaseCounts[tk.Phase]++
	}
	if phaseCounts[0] < 1 || phaseCounts[1] < 1 || phaseCounts[2] < 2 || phaseCounts[3] < 1 {
		t.Errorf("unexpected phase counts %v (want p0>=1, p1>=1, p2>=2, p3>=1)", phaseCounts)
	}

	phase2Files := make(map[string]string)
	for _, tk := range plan.Tickets {
		for _, dep := range tk.DependsOn {
			depPhase, ok := phaseByID[dep]
			if !ok {
				t.Errorf("ticket %s depends on unknown ticket %q", tk.TicketID, dep)
			} else if depPhase >= tk.Phase {
				t.Errorf("ticket %s (phase %d) depends on %s (phase %d); want strictly lower phase", tk.TicketID, tk.Phase, dep, depPhase)
			}
		}
		if tk.Phase == 2 {
			if len(tk.AssignedFiles) == 0 {
				t.Errorf("phase 2 ticket %s has empty assigned_files", tk.TicketID)
			}
			for _, f := range tk.AssignedFiles {
				if f == tc.monolithRel {
					t.Errorf("phase 2 ticket %s must not assign monolith %s directly", tk.TicketID, tc.monolithRel)
				}
				if prev, dup := phase2Files[f]; dup {
					t.Errorf("phase 2 assigned_files collision on %q between %s and %s", f, prev, tk.TicketID)
				}
				phase2Files[f] = tk.TicketID
			}
		}
	}

	if got := plan.RatchetCeilings[tc.monolithRel]; got != monolithLines {
		t.Errorf("plan.RatchetCeilings[%q] = %d, want %d", tc.monolithRel, got, monolithLines)
	}
}

func verifyEmittedArtifacts(t *testing.T, tc langFixtureSpec, outDir string, plan model.MigrationPlan, monolithLines int) string {
	t.Helper()

	for _, name := range []string{"PLAN.md", "AGENTS.refactor.md"} {
		b, err := os.ReadFile(filepath.Join(outDir, name))
		if err != nil {
			t.Fatalf("read emitted %s: %v", name, err)
		}
		if !strings.Contains(string(b), tc.monolithRel) {
			t.Errorf("emitted %s missing monolith path %q", name, tc.monolithRel)
		}
	}

	ticketEntries, err := os.ReadDir(filepath.Join(outDir, "tickets"))
	if err != nil {
		t.Fatalf("read emitted tickets dir: %v", err)
	}
	if len(ticketEntries) != len(plan.Tickets) {
		t.Errorf("emitted ticket markdown count = %d, want %d", len(ticketEntries), len(plan.Tickets))
	}

	ghBytes, err := os.ReadFile(filepath.Join(outDir, "github-issues.json"))
	if err != nil {
		t.Fatalf("read emitted github-issues.json: %v", err)
	}
	var issues []githubIssueJSON
	if err := json.Unmarshal(ghBytes, &issues); err != nil {
		t.Fatalf("unmarshal github-issues.json: %v", err)
	}
	if len(issues) != len(plan.Tickets) {
		t.Errorf("github-issues.json count = %d, want %d", len(issues), len(plan.Tickets))
	}
	seenGHPhase2 := make(map[string]string)
	for _, iss := range issues {
		if iss.Phase == 2 {
			for _, f := range iss.AssignedFiles {
				if prev, dup := seenGHPhase2[f]; dup {
					t.Errorf("github-issues.json phase 2 assigned_files overlap on %q (%s vs %s)", f, prev, iss.TicketID)
				}
				seenGHPhase2[f] = iss.TicketID
			}
		}
	}

	ratchetPath := filepath.Join(outDir, "max_unit_lines_ratchet.json")
	ratchetBytes, err := os.ReadFile(ratchetPath)
	if err != nil {
		t.Fatalf("read emitted max_unit_lines_ratchet.json: %v", err)
	}
	var ratchet ratchetBaselineJSON
	if err := json.Unmarshal(ratchetBytes, &ratchet); err != nil {
		t.Fatalf("unmarshal max_unit_lines_ratchet.json: %v", err)
	}
	if ratchet.DefaultMaxLines != 300 {
		t.Errorf("ratchet default_max_lines = %d, want 300", ratchet.DefaultMaxLines)
	}
	if got := ratchet.GrandfatheredCeilings[tc.monolithRel]; got != monolithLines {
		t.Errorf("ratchet ceiling[%q] = %d, want %d", tc.monolithRel, got, monolithLines)
	}

	patchBytes, err := os.ReadFile(filepath.Join(outDir, "coordinator.patch.json"))
	if err != nil {
		t.Fatalf("read emitted coordinator.patch.json: %v", err)
	}
	var patch coordinatorPatchJSON
	if err := json.Unmarshal(patchBytes, &patch); err != nil {
		t.Fatalf("unmarshal coordinator.patch.json: %v", err)
	}
	if patch.WorkflowProfile != "agent_optimized" {
		t.Errorf("coordinator.patch.json workflow_profile = %q, want %q", patch.WorkflowProfile, "agent_optimized")
	}
	if patch.MaxUnitLines != 300 {
		t.Errorf("coordinator.patch.json max_unit_lines = %d, want 300", patch.MaxUnitLines)
	}
	return ratchetPath
}

func verifyRatchetEnforcement(t *testing.T, root, binPath, repoDir, ratchetPath string, tc langFixtureSpec) {
	t.Helper()

	// 1. Initial baseline passes (exit 0).
	code, out, errOut := runExec(t, root, binPath, "ratchet-check", repoDir, "--baseline", ratchetPath)
	if code != 0 {
		t.Fatalf("initial ratchet-check failed (exit=%d):\nstdout:\n%s\nstderr:\n%s", code, out, errOut)
	}

	// 2. Adding a new small file <= 150 lines still passes (exit 0).
	writeFileChecked(t, repoDir, tc.newSmallRel, tc.makeSmallFile())
	runGitFixture(t, repoDir, "add", tc.newSmallRel)
	code, out, errOut = runExec(t, root, binPath, "ratchet-check", repoDir, "--baseline", ratchetPath)
	if code != 0 {
		t.Fatalf("ratchet-check failed after adding small file %s (exit=%d):\nstdout:\n%s\nstderr:\n%s", tc.newSmallRel, code, out, errOut)
	}

	// 3. Growing grandfathered monolith by 1 line fails (exit 1).
	monolithFull := filepath.Join(repoDir, filepath.FromSlash(tc.monolithRel))
	origBytes, err := os.ReadFile(monolithFull)
	if err != nil {
		t.Fatalf("read monolith %s: %v", monolithFull, err)
	}
	if err := os.WriteFile(monolithFull, []byte(tc.appendOneLine(string(origBytes))), 0o644); err != nil {
		t.Fatalf("grow monolith %s: %v", monolithFull, err)
	}
	code, out, errOut = runExec(t, root, binPath, "ratchet-check", repoDir, "--baseline", ratchetPath)
	if code != 1 {
		t.Errorf("ratchet-check on 1-line monolith growth exit = %d, want 1\nstdout:\n%s\nstderr:\n%s", code, out, errOut)
	}
	if !strings.Contains(errOut, tc.monolithRel) {
		t.Errorf("ratchet-check stderr missing monolith path %q:\n%s", tc.monolithRel, errOut)
	}

	// Restore monolith to baseline and confirm pass before testing new oversized file.
	if err := os.WriteFile(monolithFull, origBytes, 0o644); err != nil {
		t.Fatalf("restore monolith %s: %v", monolithFull, err)
	}
	code, out, errOut = runExec(t, root, binPath, "ratchet-check", repoDir, "--baseline", ratchetPath)
	if code != 0 {
		t.Fatalf("ratchet-check after restoring monolith exit = %d, want 0\nstdout:\n%s\nstderr:\n%s", code, out, errOut)
	}

	// 4. Adding a new production file > 300 lines fails (exit 1).
	writeFileChecked(t, repoDir, tc.newBigRel, tc.makeBigFile())
	runGitFixture(t, repoDir, "add", tc.newBigRel)
	code, out, errOut = runExec(t, root, binPath, "ratchet-check", repoDir, "--baseline", ratchetPath)
	if code != 1 {
		t.Errorf("ratchet-check on new >300L file %s exit = %d, want 1\nstdout:\n%s\nstderr:\n%s", tc.newBigRel, code, out, errOut)
	}
	if !strings.Contains(errOut, tc.newBigRel) {
		t.Errorf("ratchet-check stderr missing new oversized file %q:\n%s", tc.newBigRel, errOut)
	}
}

func initRepoWithTwoCommits(t *testing.T, files map[string]string, secondCommitFile, secondCommitContent string) string {
	t.Helper()
	dir := t.TempDir()
	runGitFixture(t, dir, "init", "-q")
	for rel, content := range files {
		writeFileChecked(t, dir, rel, content)
	}
	runGitFixture(t, dir, "add", ".")
	runGitFixture(t, dir, "commit", "-q", "-m", "initial brownfield monolith")

	writeFileChecked(t, dir, secondCommitFile, secondCommitContent)
	runGitFixture(t, dir, "add", ".")
	runGitFixture(t, dir, "commit", "-q", "-m", "add endpoints to monolith")
	return dir
}

func buildGoFixtureRepo(t *testing.T) (string, int) {
	t.Helper()
	v1 := generateGoMonolith("main", "Handle", 340, true)
	v2 := generateGoMonolith("main", "Handle", 360, true)
	files := map[string]string{
		"go.mod":                    "module example.com/brownfield-go\n\ngo 1.23\n",
		"internal/config/config.go": "package config\n\ntype Config struct{ Port string }\n\nfunc Default() Config { return Config{Port: \":8080\"} }\n",
		"cmd/api/server.go":         v1,
	}
	dir := initRepoWithTwoCommits(t, files, "cmd/api/server.go", v2)
	return dir, countTextLines(v2)
}

func generateGoMonolith(pkg, prefix string, targetLines int, withHTTP bool) string {
	var b strings.Builder
	fmt.Fprintf(&b, "package %s\n\n", pkg)
	if withHTTP {
		b.WriteString("import (\n\t\"fmt\"\n\t\"net/http\"\n)\n\n")
		b.WriteString("type AuthService struct{}\ntype BillingService struct{}\ntype UserService struct{}\ntype ReportService struct{}\n\n")
		b.WriteString("func RegisterRoutes(mux *http.ServeMux) {\n")
		b.WriteString("\tmux.HandleFunc(\"/api/auth/login\", AuthLogin)\n")
		b.WriteString("\tmux.HandleFunc(\"/api/billing/charge\", BillingCharge)\n")
		b.WriteString("\tmux.HandleFunc(\"/api/users/list\", UsersList)\n")
		b.WriteString("\tmux.HandleFunc(\"/api/reports/daily\", ReportsDaily)\n")
		b.WriteString("}\n\n")
		b.WriteString("func AuthLogin(w http.ResponseWriter, r *http.Request) { fmt.Fprintln(w, \"auth\") }\n")
		b.WriteString("func BillingCharge(w http.ResponseWriter, r *http.Request) { fmt.Fprintln(w, \"billing\") }\n")
		b.WriteString("func UsersList(w http.ResponseWriter, r *http.Request) { fmt.Fprintln(w, \"users\") }\n")
		b.WriteString("func ReportsDaily(w http.ResponseWriter, r *http.Request) { fmt.Fprintln(w, \"reports\") }\n\n")
	}
	domains := []string{"Auth", "Billing", "User", "Report"}
	for i := 1; countTextLines(b.String())+5 <= targetLines; i++ {
		dom := domains[(i-1)%len(domains)]
		if withHTTP {
			fmt.Fprintf(&b, "func (%sService) %s%s%d(v int) int {\n\tstep := v + %d\n\treturn step * 2\n}\n\n", dom, prefix, dom, i, i)
		} else {
			fmt.Fprintf(&b, "func %s%s%d(v int) int {\n\tstep := v + %d\n\treturn step * 2\n}\n\n", prefix, dom, i, i)
		}
	}
	for countTextLines(b.String()) < targetLines {
		b.WriteString("// padding line\n")
	}
	return b.String()
}

func buildPythonFixtureRepo(t *testing.T) (string, int) {
	t.Helper()
	v1 := generatePythonMonolith(340, true)
	v2 := generatePythonMonolith(360, true)
	files := map[string]string{
		"pyproject.toml":  "[project]\nname = \"brownfield-py\"\nversion = \"0.1.0\"\n",
		"app/settings.py": "APP_NAME = 'brownfield-py'\nDEFAULT_PORT = 8000\n",
		"app/main.py":     v1,
	}
	dir := initRepoWithTwoCommits(t, files, "app/main.py", v2)
	return dir, countTextLines(v2)
}

func generatePythonMonolith(targetLines int, withFastAPI bool) string {
	var b strings.Builder
	if withFastAPI {
		b.WriteString("from fastapi import FastAPI\nimport json\n\napp = FastAPI()\n\n")
		b.WriteString("@app.post('/auth/login')\ndef auth_login(payload: dict):\n    return {'ok': True, 'user': payload.get('user')}\n\n")
		b.WriteString("@app.post('/billing/charge')\ndef billing_charge(amount: int):\n    return {'charged': amount}\n\n")
		b.WriteString("@app.get('/users/list')\ndef users_list():\n    return {'users': []}\n\n")
		b.WriteString("@app.get('/reports/summary')\ndef reports_summary():\n    return {'total': 0}\n\n")
	}
	domains := []string{"auth", "billing", "users", "reports"}
	for i := 1; countTextLines(b.String())+4 <= targetLines; i++ {
		dom := domains[(i-1)%len(domains)]
		fmt.Fprintf(&b, "def %s_handler_%d(value: int) -> int:\n    result = value + %d\n    return result\n\n", dom, i, i)
	}
	for countTextLines(b.String()) < targetLines {
		b.WriteString("# padding line\n")
	}
	return b.String()
}

func buildTypeScriptFixtureRepo(t *testing.T) (string, int) {
	t.Helper()
	v1 := generateTSMonolith(340, true)
	v2 := generateTSMonolith(360, true)
	files := map[string]string{
		"package.json":  "{\n  \"name\": \"brownfield-ts\",\n  \"version\": \"0.1.0\"\n}\n",
		"src/config.ts": "export const API_BASE = '/api';\n",
		"src/App.tsx":   v1,
	}
	dir := initRepoWithTwoCommits(t, files, "src/App.tsx", v2)
	return dir, countTextLines(v2)
}

func generateTSMonolith(targetLines int, withRoutes bool) string {
	var b strings.Builder
	b.WriteString("import React from 'react';\nimport { API_BASE } from './config';\n\n")
	if withRoutes {
		b.WriteString("export function AppShell() {\n")
		b.WriteString("  return (\n")
		b.WriteString("    <div>\n")
		b.WriteString("      <Route path=\"/auth\" element={<AuthPanel />} />\n")
		b.WriteString("      <Route path=\"/billing\" element={<BillingPanel />} />\n")
		b.WriteString("      <Route path=\"/users\" element={<UsersPanel />} />\n")
		b.WriteString("      <Route path=\"/reports\" element={<ReportsPanel />} />\n")
		b.WriteString("    </div>\n")
		b.WriteString("  );\n")
		b.WriteString("}\n\n")
		b.WriteString("export function useAuthState() { return API_BASE + '/auth'; }\n")
		b.WriteString("export function useBillingState() { return API_BASE + '/billing'; }\n")
		b.WriteString("export function useUsersState() { return API_BASE + '/users'; }\n")
		b.WriteString("export function useReportsState() { return API_BASE + '/reports'; }\n\n")
	}
	domains := []string{"Auth", "Billing", "Users", "Reports"}
	for i := 1; countTextLines(b.String())+5 <= targetLines; i++ {
		dom := domains[(i-1)%len(domains)]
		fmt.Fprintf(&b, "export function %sSection%d() {\n  const label = '%s-%d';\n  return <section>{label}</section>;\n}\n\n", dom, i, dom, i)
	}
	for countTextLines(b.String()) < targetLines {
		b.WriteString("// padding line\n")
	}
	return b.String()
}

func buildSwiftFixtureRepo(t *testing.T) (string, int) {
	t.Helper()
	v1 := generateSwiftMonolith(340)
	v2 := generateSwiftMonolith(360)
	files := map[string]string{
		"Package.swift":                   "// swift-tools-version: 5.9\nimport PackageDescription\nlet package = Package(name: \"BrownfieldSwift\")\n",
		"Sources/App/Config.swift":        "import Foundation\n\npublic struct AppConfig {\n    public let port: Int\n}\n",
		"Sources/App/AppController.swift": v1,
	}
	dir := initRepoWithTwoCommits(t, files, "Sources/App/AppController.swift", v2)
	return dir, countTextLines(v2)
}

func generateSwiftMonolith(targetLines int) string {
	var b strings.Builder
	b.WriteString("import Foundation\n\n")
	b.WriteString("public final class AppRouter {\n    public func route(_ path: String) -> String { path }\n}\n\n")
	b.WriteString("public struct AuthViewModel {\n    public let username: String\n}\n\n")
	b.WriteString("public final class BillingService {\n    public func charge(_ cents: Int) -> Int { cents }\n}\n\n")
	b.WriteString("public struct ReportModel {\n    public let total: Int\n}\n\n")

	suffixes := []string{"View", "Service", "Model", "Handler"}
	prefixes := []string{"Auth", "Billing", "User", "Report"}
	for i := 1; countTextLines(b.String())+5 <= targetLines; i++ {
		pref := prefixes[(i-1)%len(prefixes)]
		suf := suffixes[(i-1)%len(suffixes)]
		fmt.Fprintf(&b, "public struct %sItem%d%s {\n    public func compute(_ x: Int) -> Int {\n        return x + %d\n    }\n}\n\n", pref, i, suf, i)
	}
	for countTextLines(b.String()) < targetLines {
		b.WriteString("// padding line\n")
	}
	return b.String()
}

type semanticGraphJSON struct {
	SchemaVersion int             `json:"schema_version"`
	Nodes         []graphNodeJSON `json:"nodes"`
}

type graphNodeJSON struct {
	File            string   `json:"file"`
	AgentUnit       string   `json:"agent_unit"`
	Role            string   `json:"role"`
	Lines           int      `json:"lines"`
	Exports         []string `json:"exports"`
	InternalImports []string `json:"internal_imports"`
	Registrations   []string `json:"registrations"`
	TestFile        string   `json:"test_file"`
}

// TestLevel2BrownfieldE2E verifies Wave 3 (#16, #17, #18, #19) end-to-end across scan, plan,
// emit (--formats markdown,github-json,ratchet,graph,capsule), and ratchet-check on a multi-language
// fixture containing a >500L Python monolith with tests/unit/ and a monkeypatch.setattr test.
func TestLevel2BrownfieldE2E(t *testing.T) {
	root := repoRootDir(t)
	binPath := filepath.Join(t.TempDir(), "agent-refactor")
	code, stdout, stderr := runExec(t, root, "go", "build", "-o", binPath, "./cmd/agent-refactor")
	if code != 0 {
		t.Fatalf("go build ./cmd/agent-refactor failed (exit=%d):\nstdout:\n%s\nstderr:\n%s", code, stdout, stderr)
	}

	const (
		pyMonolithRel  = "src/control_plane/order_state.py"
		pyMonkeyTest   = "tests/unit/test_order_state_monkeypatch.py"
		goMonolithRel  = "cmd/api/server.go"
		wantPkgFilter  = `name.startswith("order_state_") and not name.startswith("test_") and name not in ("order_state_contracts", "order_state_registry")`
		wantCovOmitStr = `omit = ["*/test_*.py", "*_test.py"]`
	)

	repoDir, pyLines, goLines := buildLevel2MultiLangFixtureRepo(t)
	if pyLines <= 500 {
		t.Fatalf("Python fixture monolith %s has %d lines, want >500", pyMonolithRel, pyLines)
	}
	if goLines <= 200 {
		t.Fatalf("Go fixture monolith %s has %d lines, want >200", goMonolithRel, goLines)
	}

	// 1. scan --json
	code, scanOut, scanErr := runExec(t, root, binPath, "scan", repoDir, "--json")
	if code != 0 {
		t.Fatalf("scan failed (exit=%d):\nstderr:\n%s", code, scanErr)
	}
	var report model.ReadinessReport
	if err := json.Unmarshal([]byte(scanOut), &report); err != nil {
		t.Fatalf("unmarshal scan report: %v\nraw:\n%s", err, scanOut)
	}
	if report.FilesOver500 < 1 {
		t.Errorf("scan files_over_500 = %d, want >= 1", report.FilesOver500)
	}
	if report.MaxProdLines != pyLines {
		t.Errorf("scan max_prod_lines = %d, want %d", report.MaxProdLines, pyLines)
	}
	var sawPyHotspot, sawGoHotspot bool
	for _, h := range report.Hotspots {
		if h.RelPath == pyMonolithRel {
			sawPyHotspot = true
			if h.CommitsInWindow < 2 {
				t.Errorf("Python hotspot %s commits_in_window = %d, want >= 2", pyMonolithRel, h.CommitsInWindow)
			}
			if h.LineCount != pyLines {
				t.Errorf("Python hotspot %s line_count = %d, want %d", pyMonolithRel, h.LineCount, pyLines)
			}
		}
		if h.RelPath == goMonolithRel {
			sawGoHotspot = true
		}
	}
	if !sawPyHotspot || !sawGoHotspot {
		t.Errorf("scan hotspots missing multi-language monoliths: py=%v go=%v", sawPyHotspot, sawGoHotspot)
	}

	// 2. plan --json
	code, planOut, planErr := runExec(t, root, binPath, "plan", repoDir, "--json")
	if code != 0 {
		t.Fatalf("plan failed (exit=%d):\nstderr:\n%s", code, planErr)
	}
	var plan model.MigrationPlan
	if err := json.Unmarshal([]byte(planOut), &plan); err != nil {
		t.Fatalf("unmarshal plan JSON: %v\nraw:\n%s", err, planOut)
	}
	verifyLevel2PythonPlan(t, plan, pyMonolithRel, pyMonkeyTest, wantPkgFilter, wantCovOmitStr)

	// 3. emit --out <dir> --formats markdown,github-json,ratchet,graph,capsule
	outDir := filepath.Join(t.TempDir(), "level2-refactor-plan")
	code, emitOut, emitErr := runExec(
		t, root, binPath, "emit", repoDir,
		"--out", outDir,
		"--formats", "markdown,github-json,ratchet,graph,capsule",
	)
	if code != 0 {
		t.Fatalf("emit failed (exit=%d):\nstdout:\n%s\nstderr:\n%s", code, emitOut, emitErr)
	}
	ratchetPath := verifyLevel2EmittedArtifacts(t, outDir, plan, pyMonolithRel, goMonolithRel, pyMonkeyTest, wantPkgFilter, wantCovOmitStr, pyLines)

	// 4. ratchet-check enforcement on the >500L Python monolith
	pySpec := langFixtureSpec{
		name:          "level2-python-monolith",
		wantLang:      "python",
		monolithRel:   pyMonolithRel,
		newSmallRel:   "src/control_plane/health.py",
		newBigRel:     "src/control_plane/oversized_worker.py",
		appendOneLine: func(orig string) string { return orig + "# extra line triggering ratchet\n" },
		makeSmallFile: func() string { return "def health_check() -> bool:\n    return True\n" },
		makeBigFile:   func() string { return generatePythonMonolith(310, false) },
	}
	verifyRatchetEnforcement(t, root, binPath, repoDir, ratchetPath, pySpec)
	if err := os.Remove(filepath.Join(repoDir, filepath.FromSlash(pySpec.newBigRel))); err != nil {
		t.Fatalf("cleanup %s: %v", pySpec.newBigRel, err)
	}

	// 5. In-repo emit for Level-2 (H + F): immediate gen_graph.py --check and capsule script execution
	verifyLevel2InRepoExecution(t, root, binPath, repoDir, pyMonolithRel, goMonolithRel)
}

func verifyLevel2PythonPlan(t *testing.T, plan model.MigrationPlan, pyMonolithRel, pyMonkeyTest, wantPkgFilter, wantCovOmitStr string) {
	t.Helper()

	var (
		sawP0TestsUnit bool
		sawP0CovOmit   bool
		sawP1Filter    bool
		sawP2Subpkg    bool
		sawP2TestsUnit bool
		sawP3Filter    bool
		sawP3Monkey    bool
	)
	phase2Files := make(map[string]string)

	for _, tk := range plan.Tickets {
		if tk.TargetFile != pyMonolithRel {
			continue
		}
		acJoined := strings.Join(tk.AcceptanceCriteria, "\n")
		combined := tk.BodyMarkdown + "\n" + acJoined

		switch tk.Phase {
		case 0:
			for _, f := range tk.AssignedFiles {
				if f == "tests/unit/test_order_state_characterization.py" {
					sawP0TestsUnit = true
				}
				if strings.HasPrefix(f, "src/") && strings.Contains(f, "test_") {
					t.Errorf("Phase 0 ticket %s placed Python test under src/: %q", tk.TicketID, f)
				}
			}
			if strings.Contains(acJoined, wantCovOmitStr) && strings.Contains(acJoined, "[tool.coverage.run]") {
				sawP0CovOmit = true
			}
		case 1:
			if strings.Contains(combined, "pkgutil.iter_modules") && strings.Contains(combined, wantPkgFilter) {
				sawP1Filter = true
			}
		case 2:
			hasSubDir := false
			hasInit := false
			hasUnitTest := false
			for _, f := range tk.AssignedFiles {
				if prev, dup := phase2Files[f]; dup {
					t.Errorf("Phase 2 assigned_files collision on %q between %s and %s", f, prev, tk.TicketID)
				}
				phase2Files[f] = tk.TicketID
				if strings.HasPrefix(f, "src/") && strings.Contains(f, "test_") {
					t.Errorf("Phase 2 ticket %s placed Python test under src/: %q", tk.TicketID, f)
				}
				if strings.HasPrefix(f, "src/control_plane/order_state_") && strings.HasSuffix(f, "/") {
					hasSubDir = true
				}
				if strings.HasPrefix(f, "src/control_plane/order_state_") && strings.HasSuffix(f, "/__init__.py") {
					hasInit = true
				}
				if strings.HasPrefix(f, "tests/unit/test_order_state_") && strings.HasSuffix(f, ".py") {
					hasUnitTest = true
				}
			}
			if !hasUnitTest {
				t.Errorf("Phase 2 ticket %s missing tests/unit/test_order_state_*.py in %v", tk.TicketID, tk.AssignedFiles)
			} else {
				sawP2TestsUnit = true
			}
			if hasSubDir && hasInit {
				sawP2Subpkg = true
				low := strings.ToLower(combined)
				if !strings.Contains(low, "subpackage") || !strings.Contains(low, "__init__.py") {
					t.Errorf("subpackage Phase 2 ticket %s missing subpackage guidance: %s", tk.TicketID, combined)
				}
			}
		case 3:
			if strings.Contains(combined, "pkgutil.iter_modules") && strings.Contains(combined, wantPkgFilter) {
				sawP3Filter = true
			}
			if strings.Contains(tk.BodyMarkdown, pyMonkeyTest) && strings.Contains(acJoined, pyMonkeyTest) {
				sawP3Monkey = true
			}
		}
	}

	if !sawP0TestsUnit {
		t.Errorf("Python Phase 0 ticket missing tests/unit/test_order_state_characterization.py")
	}
	if !sawP0CovOmit {
		t.Errorf("Python Phase 0 ticket missing [tool.coverage.run] omit AC")
	}
	if !sawP1Filter {
		t.Errorf("Python Phase 1 ticket missing strict pkgutil.iter_modules filter %q", wantPkgFilter)
	}
	if !sawP2Subpkg {
		t.Errorf("Python Phase 2 tickets missing subpackage decomposition (dir + __init__.py) for >500L monolith")
	}
	if !sawP2TestsUnit {
		t.Errorf("Python Phase 2 tickets missing tests/unit/ test paths")
	}
	if !sawP3Filter {
		t.Errorf("Python Phase 3 ticket missing strict pkgutil.iter_modules filter %q", wantPkgFilter)
	}
	if !sawP3Monkey {
		t.Errorf("Python Phase 3 ticket missing monkeypatch.setattr test ref %q", pyMonkeyTest)
	}
}

func verifyLevel2EmittedArtifacts(
	t *testing.T,
	outDir string,
	plan model.MigrationPlan,
	pyMonolithRel, goMonolithRel, pyMonkeyTest, wantPkgFilter, wantCovOmitStr string,
	pyLines int,
) string {
	t.Helper()

	// Verify emitted PLAN.md references both monoliths and links the Python subpackage ticket.
	planMDBytes, err := os.ReadFile(filepath.Join(outDir, "PLAN.md"))
	if err != nil {
		t.Fatalf("read PLAN.md: %v", err)
	}
	planMDText := string(planMDBytes)
	for _, want := range []string{pyMonolithRel, goMonolithRel, "leaf-subpackage"} {
		if !strings.Contains(planMDText, want) {
			t.Errorf("emitted PLAN.md missing %q", want)
		}
	}

	// Verify github-issues.json carries subpackage, tests/unit/, Phase 1 & 3 pkgutil filter, and monkeypatch test ref.
	ghBytes, err := os.ReadFile(filepath.Join(outDir, "github-issues.json"))
	if err != nil {
		t.Fatalf("read github-issues.json: %v", err)
	}
	var issues []githubIssueJSON
	if err := json.Unmarshal(ghBytes, &issues); err != nil {
		t.Fatalf("unmarshal github-issues.json: %v", err)
	}
	if len(issues) != len(plan.Tickets) {
		t.Errorf("github-issues.json count = %d, want %d", len(issues), len(plan.Tickets))
	}
	var ghSubpkg, ghTestsUnit, ghFilterP1, ghFilterP3, ghMonkey, ghCovOmit bool
	for _, iss := range issues {
		for _, f := range iss.AssignedFiles {
			if strings.HasPrefix(f, "src/control_plane/order_state_") && strings.HasSuffix(f, "/__init__.py") {
				ghSubpkg = true
			}
			if strings.HasPrefix(f, "tests/unit/test_order_state_") {
				ghTestsUnit = true
			}
		}
		if iss.Phase == 0 && strings.Contains(iss.Body, wantCovOmitStr) {
			ghCovOmit = true
		}
		if iss.Phase == 1 && strings.Contains(iss.Body, wantPkgFilter) {
			ghFilterP1 = true
		}
		if iss.Phase == 3 && strings.Contains(iss.Body, wantPkgFilter) {
			ghFilterP3 = true
		}
		if iss.Phase == 3 && strings.Contains(iss.Body, pyMonkeyTest) {
			ghMonkey = true
		}
	}
	if !ghSubpkg || !ghTestsUnit || !ghFilterP1 || !ghFilterP3 || !ghMonkey || !ghCovOmit {
		t.Errorf("github-issues.json missing Level-2 Python fields: subpkg=%v testsUnit=%v filterP1=%v filterP3=%v monkey=%v covOmit=%v",
			ghSubpkg, ghTestsUnit, ghFilterP1, ghFilterP3, ghMonkey, ghCovOmit)
	}

	// Verify emitted ticket markdown files contain Phase 1/3 pkgutil filter, Phase 3 monkeypatch test ref, and subpackage paths.
	ticketEntries, err := os.ReadDir(filepath.Join(outDir, "tickets"))
	if err != nil {
		t.Fatalf("read tickets dir: %v", err)
	}
	var mdP1Filter, mdP3Monkey, mdSubpkg, mdTestsUnit bool
	for _, entry := range ticketEntries {
		b, err := os.ReadFile(filepath.Join(outDir, "tickets", entry.Name()))
		if err != nil {
			t.Fatalf("read ticket %s: %v", entry.Name(), err)
		}
		text := string(b)
		if strings.Contains(text, "contracts-and-registry") && strings.Contains(text, wantPkgFilter) {
			mdP1Filter = true
		}
		if strings.Contains(text, "slim-facade-and-lock") && strings.Contains(text, pyMonkeyTest) && strings.Contains(text, wantPkgFilter) {
			mdP3Monkey = true
		}
		if strings.Contains(text, "src/control_plane/order_state_") && strings.Contains(text, "/__init__.py") {
			mdSubpkg = true
		}
		if strings.Contains(text, "tests/unit/test_order_state_") {
			mdTestsUnit = true
		}
	}
	if !mdP1Filter {
		t.Errorf("emitted tickets/*.md missing Phase 1 strict pkgutil filter %q", wantPkgFilter)
	}
	if !mdP3Monkey {
		t.Errorf("emitted tickets/*.md missing Phase 3 monkeypatch test ref %q + pkgutil filter", pyMonkeyTest)
	}
	if !mdSubpkg || !mdTestsUnit {
		t.Errorf("emitted tickets/*.md missing Python subpackage (%v) or tests/unit/ (%v) paths", mdSubpkg, mdTestsUnit)
	}

	// Verify coordinator.patch.json locks both multi-language monoliths.
	patchBytes, err := os.ReadFile(filepath.Join(outDir, "coordinator.patch.json"))
	if err != nil {
		t.Fatalf("read coordinator.patch.json: %v", err)
	}
	var patch coordinatorPatchJSON
	if err := json.Unmarshal(patchBytes, &patch); err != nil {
		t.Fatalf("unmarshal coordinator.patch.json: %v", err)
	}
	var lockedPy, lockedGo bool
	for _, f := range patch.LockedWiringFiles {
		if f == pyMonolithRel {
			lockedPy = true
		}
		if f == goMonolithRel {
			lockedGo = true
		}
	}
	if !lockedPy || !lockedGo {
		t.Errorf("coordinator.patch.json locked_wiring_files missing monoliths: py=%v go=%v (%v)", lockedPy, lockedGo, patch.LockedWiringFiles)
	}

	// Verify Level-2 (F) Turn-1 Semantic Graph artifacts.
	genGraphPath := filepath.Join(outDir, "scripts", "gen_graph.py")
	genInfo, err := os.Stat(genGraphPath)
	if err != nil {
		t.Fatalf("stat scripts/gen_graph.py: %v", err)
	}
	if genInfo.Mode()&0o111 == 0 {
		t.Errorf("scripts/gen_graph.py mode = %o, want executable", genInfo.Mode())
	}
	if code, out, errOut := runExec(t, outDir, "python3", "-m", "py_compile", genGraphPath); code != 0 {
		t.Errorf("python3 -m py_compile scripts/gen_graph.py failed (exit=%d):\nstdout:\n%s\nstderr:\n%s", code, out, errOut)
	}

	graphBytes, err := os.ReadFile(filepath.Join(outDir, ".agent", "graph.json"))
	if err != nil {
		t.Fatalf("read .agent/graph.json: %v", err)
	}
	var graph semanticGraphJSON
	if err := json.Unmarshal(graphBytes, &graph); err != nil {
		t.Fatalf("unmarshal .agent/graph.json: %v", err)
	}
	if graph.SchemaVersion != 1 {
		t.Errorf(".agent/graph.json schema_version = %d, want 1", graph.SchemaVersion)
	}
	var sawPyNode, sawGoNode bool
	for _, node := range graph.Nodes {
		if node.File == pyMonolithRel {
			sawPyNode = true
			if node.Lines != pyLines {
				t.Errorf("graph node %s lines = %d, want %d", pyMonolithRel, node.Lines, pyLines)
			}
			if len(node.Exports) == 0 {
				t.Errorf("graph node %s has empty exports", pyMonolithRel)
			}
		}
		if node.File == goMonolithRel {
			sawGoNode = true
		}
	}
	if !sawPyNode || !sawGoNode {
		t.Errorf(".agent/graph.json missing fixture monolith nodes: py=%v go=%v", sawPyNode, sawGoNode)
	}

	agentsBytes, err := os.ReadFile(filepath.Join(outDir, "AGENTS.refactor.md"))
	if err != nil {
		t.Fatalf("read AGENTS.refactor.md: %v", err)
	}
	agentsText := string(agentsBytes)
	for _, want := range []string{"## Turn-1 Semantic Graph", ".agent/graph.json", "python3 scripts/gen_graph.py"} {
		if !strings.Contains(agentsText, want) {
			t.Errorf("AGENTS.refactor.md missing %q", want)
		}
	}

	// Verify Level-2 (H) Co-Located Atomic Capsules artifacts.
	testCapsulePath := filepath.Join(outDir, "scripts", "test_capsule.sh")
	capScriptInfo, err := os.Stat(testCapsulePath)
	if err != nil {
		t.Fatalf("stat scripts/test_capsule.sh: %v", err)
	}
	if capScriptInfo.Mode()&0o111 == 0 {
		t.Errorf("scripts/test_capsule.sh mode = %o, want executable", capScriptInfo.Mode())
	}
	if code, out, errOut := runExec(t, outDir, "bash", "-n", testCapsulePath); code != 0 {
		t.Errorf("bash -n scripts/test_capsule.sh failed (exit=%d):\nstdout:\n%s\nstderr:\n%s", code, out, errOut)
	}
	if code, _, _ := runExec(t, outDir, testCapsulePath); code != 2 {
		t.Errorf("scripts/test_capsule.sh with no args exit = %d, want 2", code)
	}
	if code, _, _ := runExec(t, outDir, testCapsulePath, "nonexistent-capsule"); code != 1 {
		t.Errorf("scripts/test_capsule.sh with missing capsule exit = %d, want 1", code)
	}

	genImportsPath := filepath.Join(outDir, "scripts", "gen_capsule_imports.sh")
	genImpInfo, err := os.Stat(genImportsPath)
	if err != nil {
		t.Fatalf("stat scripts/gen_capsule_imports.sh: %v", err)
	}
	if genImpInfo.Mode()&0o111 == 0 {
		t.Errorf("scripts/gen_capsule_imports.sh mode = %o, want executable", genImpInfo.Mode())
	}
	if code, out, errOut := runExec(t, outDir, "bash", "-n", genImportsPath); code != 0 {
		t.Errorf("bash -n scripts/gen_capsule_imports.sh failed (exit=%d):\nstdout:\n%s\nstderr:\n%s", code, out, errOut)
	}

	capsulesBytes, err := os.ReadFile(filepath.Join(outDir, ".agents", "refactor", "CAPSULES.md"))
	if err != nil {
		t.Fatalf("read .agents/refactor/CAPSULES.md: %v", err)
	}
	capsulesText := string(capsulesBytes)
	for _, want := range []string{
		"CAPSULES.md",
		"backend/<pkg>/units/<name>/",
		"units/<name>/",
		"./scripts/test_capsule.sh",
		pyMonolithRel,
		goMonolithRel,
	} {
		if !strings.Contains(capsulesText, want) {
			t.Errorf(".agents/refactor/CAPSULES.md missing %q", want)
		}
	}

	ratchetPath := filepath.Join(outDir, "max_unit_lines_ratchet.json")
	ratchetBytes, err := os.ReadFile(ratchetPath)
	if err != nil {
		t.Fatalf("read max_unit_lines_ratchet.json: %v", err)
	}
	var ratchet ratchetBaselineJSON
	if err := json.Unmarshal(ratchetBytes, &ratchet); err != nil {
		t.Fatalf("unmarshal max_unit_lines_ratchet.json: %v", err)
	}
	if ratchet.GrandfatheredCeilings[pyMonolithRel] != pyLines {
		t.Errorf("ratchet ceiling[%q] = %d, want %d", pyMonolithRel, ratchet.GrandfatheredCeilings[pyMonolithRel], pyLines)
	}
	return ratchetPath
}

func verifyLevel2InRepoExecution(t *testing.T, root, binPath, repoDir, pyMonolithRel, goMonolithRel string) {
	t.Helper()

	code, out, errOut := runExec(t, root, binPath, "emit", repoDir, "--out", repoDir, "--formats", "graph,capsule")
	if code != 0 {
		t.Fatalf("in-repo emit --formats graph,capsule failed (exit=%d):\nstdout:\n%s\nstderr:\n%s", code, out, errOut)
	}

	// Emitted .agent/graph.json must pass scripts/gen_graph.py --check immediately.
	code, out, errOut = runExec(t, repoDir, "python3", filepath.Join(repoDir, "scripts", "gen_graph.py"), "--check")
	if code != 0 {
		t.Errorf("python3 scripts/gen_graph.py --check failed (exit=%d):\nstdout:\n%s\nstderr:\n%s", code, out, errOut)
	}

	// Verify graph JSON in repo includes both monoliths.
	graphBytes, err := os.ReadFile(filepath.Join(repoDir, ".agent", "graph.json"))
	if err != nil {
		t.Fatalf("read in-repo .agent/graph.json: %v", err)
	}
	var graph semanticGraphJSON
	if err := json.Unmarshal(graphBytes, &graph); err != nil {
		t.Fatalf("unmarshal in-repo .agent/graph.json: %v", err)
	}
	var sawPy, sawGo bool
	for _, n := range graph.Nodes {
		if n.File == pyMonolithRel {
			sawPy = true
		}
		if n.File == goMonolithRel {
			sawGo = true
		}
	}
	if !sawPy || !sawGo {
		t.Errorf("in-repo .agent/graph.json missing monolith nodes: py=%v go=%v", sawPy, sawGo)
	}

	// Add a co-located Go capsule and exercise gen_capsule_imports.sh + test_capsule.sh.
	writeFileChecked(t, repoDir, "units/demo/spec.md", "# Capsule: demo\n")
	writeFileChecked(t, repoDir, "units/demo/demo.go", "// AGENT_UNIT: Demo capsule.\npackage demo\n\nfunc Value() int { return 42 }\n")
	writeFileChecked(t, repoDir, "units/demo/demo_test.go", "package demo\n\nimport \"testing\"\n\nfunc TestValue(t *testing.T) {\n\tif Value() != 42 {\n\t\tt.Fatalf(\"got %d, want 42\", Value())\n\t}\n}\n")

	code, out, errOut = runExec(t, repoDir, filepath.Join(repoDir, "scripts", "gen_capsule_imports.sh"))
	if code != 0 {
		t.Fatalf("scripts/gen_capsule_imports.sh failed (exit=%d):\nstdout:\n%s\nstderr:\n%s", code, out, errOut)
	}
	genImports, err := os.ReadFile(filepath.Join(repoDir, "units", "capsules_gen.go"))
	if err != nil {
		t.Fatalf("read units/capsules_gen.go: %v", err)
	}
	wantImport := `_ "example.com/brownfield-level2/units/demo"`
	if !strings.Contains(string(genImports), wantImport) {
		t.Errorf("units/capsules_gen.go missing %q:\n%s", wantImport, string(genImports))
	}

	code, out, errOut = runExec(t, repoDir, filepath.Join(repoDir, "scripts", "test_capsule.sh"), "demo")
	if code != 0 {
		t.Errorf("scripts/test_capsule.sh demo failed (exit=%d):\nstdout:\n%s\nstderr:\n%s", code, out, errOut)
	}
}

func buildLevel2MultiLangFixtureRepo(t *testing.T) (string, int, int) {
	t.Helper()
	pyV1 := generateLevel2PythonMonolith(false)
	pyV2 := generateLevel2PythonMonolith(true)
	goMonolith := generateGoMonolith("main", "Handle", 340, true)

	pyproject := strings.Join([]string{
		"[project]",
		`name = "brownfield-level2"`,
		`version = "0.1.0"`,
		"",
		"[tool.pytest.ini_options]",
		`testpaths = ["tests"]`,
		"",
		"[tool.coverage.run]",
		`source = ["src"]`,
		"",
	}, "\n")

	monkeyTest := strings.Join([]string{
		"from control_plane import order_state",
		"",
		"def test_order_state_monkeypatch(monkeypatch):",
		`    monkeypatch.setattr(order_state, "sessions_alpha_flow", lambda v: v + 1)`,
		"    assert order_state.sessions_alpha_flow(1) == 2",
		"",
	}, "\n")

	files := map[string]string{
		"pyproject.toml":                             pyproject,
		"go.mod":                                     "module example.com/brownfield-level2\n\ngo 1.23\n",
		"src/control_plane/__init__.py":              "",
		"src/control_plane/config.py":                "DEFAULT_TIMEOUT = 30\n",
		"src/control_plane/order_state.py":           pyV1,
		"tests/unit/test_order_state_monkeypatch.py": monkeyTest,
		"internal/config/config.go":                  "package config\n\ntype Config struct{ Port string }\n",
		"cmd/api/server.go":                          goMonolith,
	}
	dir := initRepoWithTwoCommits(t, files, "src/control_plane/order_state.py", pyV2)
	return dir, countTextLines(pyV2), countTextLines(goMonolith)
}

func generateLevel2PythonMonolith(withExtraTail bool) string {
	var b strings.Builder
	b.WriteString("from typing import Dict\n\n")

	// Two ~90L functions in the "sessions" domain exceed cohesionTargetLines (140L) so they form
	// sessions_part1 and sessions_part2; combined with 11 distinct domains below (13 chunks > 12),
	// capping merges sessions_part1 + sessions_part2 into a ~180L leaf -> Python subpackage.
	writePyFunc := func(name string, bodyLines int) {
		fmt.Fprintf(&b, "def %s(value: int) -> int:\n", name)
		b.WriteString("    total = value\n")
		for i := 1; i <= bodyLines; i++ {
			fmt.Fprintf(&b, "    total += %d\n", i%7)
		}
		b.WriteString("    return total\n\n")
	}

	writePyFunc("sessions_alpha_flow", 165)
	writePyFunc("sessions_beta_flow", 165)

	otherDomains := []string{
		"auth", "billing", "catalog", "dispatch", "events", "flags",
		"grants", "hooks", "indexes", "jobs", "kpis",
	}
	for _, dom := range otherDomains {
		writePyFunc(dom+"_process", 32)
	}
	if withExtraTail {
		writePyFunc("sessions_gamma_note", 10)
	}
	return b.String()
}

// TestWave4ReactEmitE2E verifies Wave 4 (#22, #23, #24) end-to-end under -race:
// bare `agent-refactor emit` on a fixture containing a >500L React .tsx monolith and a
// vite.config.ts missing "src/**/*.test.tsx" produces disjoint TS/TSX subfolder leaves
// (<=150L per file), Phase 0 Vite test.include check, Phase 3 giant React guidance, and
// all 5 default emitter formats including merged AGENTS.refactor.md.
func TestWave4ReactEmitE2E(t *testing.T) {
	root := repoRootDir(t)
	binPath := filepath.Join(t.TempDir(), "agent-refactor")
	code, stdout, stderr := runExec(t, root, "go", "build", "-o", binPath, "./cmd/agent-refactor")
	if code != 0 {
		t.Fatalf("go build ./cmd/agent-refactor failed (exit=%d):\nstdout:\n%s\nstderr:\n%s", code, stdout, stderr)
	}

	const (
		monolithRel  = "src/pages/StudioDashboard.tsx"
		charTestRel  = "src/pages/StudioDashboard.characterization.test.tsx"
		subDirPrefix = "src/pages/studio_dashboard/"
		wantViteAC   = "Add `\"src/**/*.test.tsx\"` to `test.include` in `vite.config.ts` so colocated `*.test.tsx` characterization and leaf tests execute under `vitest`"
	)

	repoDir, monolithLines := buildWave4ReactFixtureRepo(t)
	if monolithLines <= 500 {
		t.Fatalf("React fixture monolith %s has %d lines, want >500", monolithRel, monolithLines)
	}

	// 1. plan --json: verify typed MigrationPlan invariants for Wave 4 (#22, #23).
	// Pass --max-leaves-per-hotspot 12 so the ~550L fixture preserves its >150L subfolders + flat leaves.
	code, planOut, planErr := runExec(t, root, binPath, "plan", repoDir, "--max-leaves-per-hotspot", "12", "--json")
	if code != 0 {
		t.Fatalf("plan failed (exit=%d):\nstderr:\n%s", code, planErr)
	}
	var plan model.MigrationPlan
	if err := json.Unmarshal([]byte(planOut), &plan); err != nil {
		t.Fatalf("unmarshal plan JSON: %v\nraw:\n%s", err, planOut)
	}
	subSlugs := verifyWave4ReactPlan(t, plan, monolithRel, charTestRel, subDirPrefix, wantViteAC, monolithLines)

	// 2. Bare `agent-refactor emit <repo> --out <dir>` (no --formats flag): verify all 5 formats.
	outDir := filepath.Join(t.TempDir(), "wave4-refactor-plan")
	code, emitOut, emitErr := runExec(t, root, binPath, "emit", repoDir, "--out", outDir, "--max-leaves-per-hotspot", "12")
	if code != 0 {
		t.Fatalf("bare emit failed (exit=%d):\nstdout:\n%s\nstderr:\n%s", code, emitOut, emitErr)
	}
	if strings.TrimSpace(emitOut) == "" {
		t.Errorf("bare emit produced empty stdout; expected emitted file paths")
	}
	ratchetPath := verifyWave4BareEmitArtifacts(t, outDir, plan, monolithRel, charTestRel, subDirPrefix, wantViteAC, subSlugs, monolithLines)

	// 3. Confirm baseline ratchet-check passes against the bare-emitted ratchet file.
	code, rcOut, rcErr := runExec(t, root, binPath, "ratchet-check", repoDir, "--baseline", ratchetPath)
	if code != 0 {
		t.Fatalf("ratchet-check against bare-emitted baseline failed (exit=%d):\nstdout:\n%s\nstderr:\n%s", code, rcOut, rcErr)
	}

	// 4. Bare in-repo emit verifies generated .agent/graph.json passes scripts/gen_graph.py --check immediately.
	code, inOut, inErr := runExec(t, root, binPath, "emit", repoDir, "--out", repoDir, "--max-leaves-per-hotspot", "12")
	if code != 0 {
		t.Fatalf("bare in-repo emit failed (exit=%d):\nstdout:\n%s\nstderr:\n%s", code, inOut, inErr)
	}
	code, chkOut, chkErr := runExec(t, repoDir, "python3", filepath.Join(repoDir, "scripts", "gen_graph.py"), "--check")
	if code != 0 {
		t.Errorf("python3 scripts/gen_graph.py --check failed after bare in-repo emit (exit=%d):\nstdout:\n%s\nstderr:\n%s", code, chkOut, chkErr)
	}
}

func verifyWave4ReactPlan(
	t *testing.T,
	plan model.MigrationPlan,
	monolithRel, charTestRel, subDirPrefix, wantViteAC string,
	monolithLines int,
) []string {
	t.Helper()

	if got := plan.RatchetCeilings[monolithRel]; got != monolithLines {
		t.Errorf("plan.RatchetCeilings[%q] = %d, want %d", monolithRel, got, monolithLines)
	}

	var (
		sawP0         bool
		sawP3         bool
		flatLeafCount int
		subSlugs      []string
	)
	phase2Files := make(map[string]string)

	for _, tk := range plan.Tickets {
		if tk.TargetFile != monolithRel {
			continue
		}
		acJoined := strings.Join(tk.AcceptanceCriteria, "\n")

		switch tk.Phase {
		case 0:
			sawP0 = true
			if !slices.Equal(tk.AssignedFiles, []string{charTestRel}) {
				t.Errorf("Phase 0 AssignedFiles = %v, want [%s]", tk.AssignedFiles, charTestRel)
			}
			if !slices.Contains(tk.AcceptanceCriteria, wantViteAC) {
				t.Errorf("Phase 0 AcceptanceCriteria missing Vite colocated test check %q:\n%v", wantViteAC, tk.AcceptanceCriteria)
			}
		case 1:
			if strings.Contains(acJoined, "vite.config.ts") || strings.Contains(acJoined, "test.include") {
				t.Errorf("Phase 1 ticket %s must not include Vite test.include AC: %v", tk.TicketID, tk.AcceptanceCriteria)
			}
		case 2:
			if strings.Contains(acJoined, "vite.config.ts") || strings.Contains(acJoined, "test.include") {
				t.Errorf("Phase 2 ticket %s must not include Vite test.include AC: %v", tk.TicketID, tk.AcceptanceCriteria)
			}
			if len(tk.AssignedFiles) != 2 {
				t.Errorf("Phase 2 ticket %s AssignedFiles len = %d (%v), want 2", tk.TicketID, len(tk.AssignedFiles), tk.AssignedFiles)
			}
			for _, f := range tk.AssignedFiles {
				if f == monolithRel {
					t.Errorf("Phase 2 ticket %s must not assign monolith %s directly", tk.TicketID, monolithRel)
				}
				if prev, dup := phase2Files[f]; dup {
					t.Errorf("Phase 2 assigned_files collision on %q between %s and %s", f, prev, tk.TicketID)
				}
				phase2Files[f] = tk.TicketID
			}
			if len(tk.AssignedFiles) == 2 && strings.HasPrefix(tk.AssignedFiles[0], subDirPrefix) && strings.HasSuffix(tk.AssignedFiles[0], "/") {
				slug := strings.TrimSuffix(strings.TrimPrefix(tk.AssignedFiles[0], subDirPrefix), "/")
				if slug == "" || strings.Contains(slug, "/") {
					t.Errorf("Phase 2 subfolder %q has unexpected slug %q", tk.AssignedFiles[0], slug)
				}
				wantTest := tk.AssignedFiles[0] + slug + ".test.tsx"
				if tk.AssignedFiles[1] != wantTest {
					t.Errorf("Phase 2 subfolder ticket %s colocated test = %q, want %q", tk.TicketID, tk.AssignedFiles[1], wantTest)
				}
				for _, want := range []string{"disjoint subfolder", "every `.tsx` file <= 300 lines", "zero barrel `index.ts`/`index.tsx` files"} {
					if !strings.Contains(acJoined, want) {
						t.Errorf("Phase 2 subfolder ticket %s AC missing %q:\n%s", tk.TicketID, want, acJoined)
					}
					if !strings.Contains(tk.BodyMarkdown, want) {
						t.Errorf("Phase 2 subfolder ticket %s body missing %q:\n%s", tk.TicketID, want, tk.BodyMarkdown)
					}
				}
				subSlugs = append(subSlugs, slug)
			} else if len(tk.AssignedFiles) == 2 {
				if !strings.HasPrefix(tk.AssignedFiles[0], "src/pages/StudioDashboard.") || !strings.HasSuffix(tk.AssignedFiles[0], ".tsx") {
					t.Errorf("Phase 2 flat leaf %s unexpected path %q", tk.TicketID, tk.AssignedFiles[0])
				}
				flatLeafCount++
			}
		case 3:
			sawP3 = true
			if strings.Contains(acJoined, "vite.config.ts") || strings.Contains(acJoined, "test.include") {
				t.Errorf("Phase 3 ticket %s must not include Vite test.include AC: %v", tk.TicketID, tk.AcceptanceCriteria)
			}
			wantP3Snippets := []string{
				subDirPrefix,
				"`hooks/`",
				"`sections/`",
				"`components/`",
				"zero barrel `index.ts`/`index.tsx` files",
				"<= 300L public facade",
			}
			for _, want := range wantP3Snippets {
				if !strings.Contains(acJoined, want) {
					t.Errorf("Phase 3 ticket %s AC missing giant React guidance %q:\n%s", tk.TicketID, want, acJoined)
				}
				if !strings.Contains(tk.BodyMarkdown, want) {
					t.Errorf("Phase 3 ticket %s body missing giant React guidance %q:\n%s", tk.TicketID, want, tk.BodyMarkdown)
				}
			}
		}
	}

	if !sawP0 {
		t.Errorf("missing Phase 0 ticket for %s", monolithRel)
	}
	if !sawP3 {
		t.Errorf("missing Phase 3 ticket for %s", monolithRel)
	}
	if len(subSlugs) < 2 {
		t.Errorf("expected at least 2 oversized TS/TSX subfolder Phase 2 leaves, got %d (%v)", len(subSlugs), subSlugs)
	}
	for _, wantSlug := range []string{"workspace", "timeline"} {
		if !slices.Contains(subSlugs, wantSlug) {
			t.Errorf("expected oversized TS/TSX subfolder leaf %q in %v", wantSlug, subSlugs)
		}
	}
	if flatLeafCount < 1 {
		t.Errorf("expected at least 1 <=150L flat TS/TSX Phase 2 leaf alongside subfolder leaves, got %d", flatLeafCount)
	}
	return subSlugs
}

func verifyWave4BareEmitArtifacts(
	t *testing.T,
	outDir string,
	plan model.MigrationPlan,
	monolithRel, charTestRel, subDirPrefix, wantViteAC string,
	subSlugs []string,
	monolithLines int,
) string {
	t.Helper()

	// Format 1: markdown (PLAN.md + tickets/*.md)
	planMDBytes, err := os.ReadFile(filepath.Join(outDir, "PLAN.md"))
	if err != nil {
		t.Fatalf("read emitted PLAN.md: %v", err)
	}
	planMD := string(planMDBytes)
	for _, want := range []string{monolithRel, "leaf-subfolder"} {
		if !strings.Contains(planMD, want) {
			t.Errorf("emitted PLAN.md missing %q", want)
		}
	}

	ticketEntries, err := os.ReadDir(filepath.Join(outDir, "tickets"))
	if err != nil {
		t.Fatalf("read emitted tickets dir: %v", err)
	}
	if len(ticketEntries) != len(plan.Tickets) {
		t.Errorf("emitted tickets/*.md count = %d, want %d", len(ticketEntries), len(plan.Tickets))
	}
	var mdViteP0, mdGiantP3 bool
	mdSubfolders := make(map[string]bool)
	for _, entry := range ticketEntries {
		b, err := os.ReadFile(filepath.Join(outDir, "tickets", entry.Name()))
		if err != nil {
			t.Fatalf("read ticket %s: %v", entry.Name(), err)
		}
		text := string(b)
		if strings.Contains(text, "area: characterization") && strings.Contains(text, wantViteAC) {
			mdViteP0 = true
		}
		if strings.Contains(text, "area: slim-facade-and-lock") &&
			strings.Contains(text, subDirPrefix) &&
			strings.Contains(text, "`hooks/`") &&
			strings.Contains(text, "`sections/`") &&
			strings.Contains(text, "`components/`") {
			mdGiantP3 = true
		}
		if strings.Contains(text, "area: parallel-leaf-extraction") && strings.Contains(text, "every `.tsx` file <= 300 lines") {
			for _, slug := range subSlugs {
				dirPath := subDirPrefix + slug + "/"
				testPath := dirPath + slug + ".test.tsx"
				if strings.Contains(text, dirPath) && strings.Contains(text, testPath) {
					mdSubfolders[slug] = true
				}
			}
		}
	}
	if !mdViteP0 {
		t.Errorf("emitted tickets/*.md missing Phase 0 Vite check %q", wantViteAC)
	}
	if !mdGiantP3 {
		t.Errorf("emitted tickets/*.md missing Phase 3 giant React hooks/sections/components guidance")
	}
	for _, slug := range subSlugs {
		if !mdSubfolders[slug] {
			t.Errorf("emitted tickets/*.md missing Phase 2 subfolder ticket for %q", slug)
		}
	}

	// Format 2: github-json (github-issues.json)
	ghBytes, err := os.ReadFile(filepath.Join(outDir, "github-issues.json"))
	if err != nil {
		t.Fatalf("read emitted github-issues.json: %v", err)
	}
	var issues []githubIssueJSON
	if err := json.Unmarshal(ghBytes, &issues); err != nil {
		t.Fatalf("unmarshal github-issues.json: %v", err)
	}
	if len(issues) != len(plan.Tickets) {
		t.Errorf("github-issues.json count = %d, want %d", len(issues), len(plan.Tickets))
	}
	var ghViteP0, ghGiantP3 bool
	ghSubfolders := make(map[string]bool)
	seenGHPhase2 := make(map[string]string)
	for _, iss := range issues {
		switch iss.Phase {
		case 0:
			if strings.Contains(iss.Body, wantViteAC) && slices.Equal(iss.AssignedFiles, []string{charTestRel}) {
				ghViteP0 = true
			}
		case 2:
			for _, f := range iss.AssignedFiles {
				if prev, dup := seenGHPhase2[f]; dup {
					t.Errorf("github-issues.json phase 2 assigned_files overlap on %q (%s vs %s)", f, prev, iss.TicketID)
				}
				seenGHPhase2[f] = iss.TicketID
			}
			if len(iss.AssignedFiles) == 2 && strings.HasPrefix(iss.AssignedFiles[0], subDirPrefix) && strings.HasSuffix(iss.AssignedFiles[0], "/") {
				slug := strings.TrimSuffix(strings.TrimPrefix(iss.AssignedFiles[0], subDirPrefix), "/")
				if iss.AssignedFiles[1] == iss.AssignedFiles[0]+slug+".test.tsx" && strings.Contains(iss.Body, "every `.tsx` file <= 300 lines") {
					ghSubfolders[slug] = true
				}
			}
		case 3:
			if strings.Contains(iss.Body, subDirPrefix) &&
				strings.Contains(iss.Body, "`hooks/`") &&
				strings.Contains(iss.Body, "`sections/`") &&
				strings.Contains(iss.Body, "`components/`") {
				ghGiantP3 = true
			}
		}
	}
	if !ghViteP0 {
		t.Errorf("github-issues.json missing Phase 0 Vite test.include check or unexpected assigned_files")
	}
	if !ghGiantP3 {
		t.Errorf("github-issues.json missing Phase 3 giant React hooks/sections/components guidance")
	}
	for _, slug := range subSlugs {
		if !ghSubfolders[slug] {
			t.Errorf("github-issues.json missing Phase 2 subfolder issue for %q", slug)
		}
	}

	// Format 3: ratchet (max_unit_lines_ratchet.json, coordinator.patch.json, merged AGENTS.refactor.md)
	ratchetPath := filepath.Join(outDir, "max_unit_lines_ratchet.json")
	ratchetBytes, err := os.ReadFile(ratchetPath)
	if err != nil {
		t.Fatalf("read emitted max_unit_lines_ratchet.json: %v", err)
	}
	var ratchet ratchetBaselineJSON
	if err := json.Unmarshal(ratchetBytes, &ratchet); err != nil {
		t.Fatalf("unmarshal max_unit_lines_ratchet.json: %v", err)
	}
	if ratchet.DefaultMaxLines != 300 {
		t.Errorf("ratchet default_max_lines = %d, want 300", ratchet.DefaultMaxLines)
	}
	if got := ratchet.GrandfatheredCeilings[monolithRel]; got != monolithLines {
		t.Errorf("ratchet ceiling[%q] = %d, want %d", monolithRel, got, monolithLines)
	}

	patchBytes, err := os.ReadFile(filepath.Join(outDir, "coordinator.patch.json"))
	if err != nil {
		t.Fatalf("read emitted coordinator.patch.json: %v", err)
	}
	var patch coordinatorPatchJSON
	if err := json.Unmarshal(patchBytes, &patch); err != nil {
		t.Fatalf("unmarshal coordinator.patch.json: %v", err)
	}
	if patch.WorkflowProfile != "agent_optimized" || patch.MaxUnitLines != 300 {
		t.Errorf("coordinator.patch.json profile=%q max_unit_lines=%d, want agent_optimized/300", patch.WorkflowProfile, patch.MaxUnitLines)
	}
	if !slices.Contains(patch.LockedWiringFiles, monolithRel) || !slices.Contains(patch.ProtectedWiringFiles, monolithRel) {
		t.Errorf("coordinator.patch.json missing monolith %q in locked/protected wiring files: locked=%v protected=%v",
			monolithRel, patch.LockedWiringFiles, patch.ProtectedWiringFiles)
	}

	agentsBytes, err := os.ReadFile(filepath.Join(outDir, "AGENTS.refactor.md"))
	if err != nil {
		t.Fatalf("read emitted AGENTS.refactor.md: %v", err)
	}
	agentsText := string(agentsBytes)
	for _, want := range []string{
		"# AGENTS.refactor.md — Strangler-Fig Refactoring Rules",
		"## Non-Negotiable Ratchet Rules",
		"max_unit_lines_ratchet.json",
		monolithRel,
		"## Turn-1 Semantic Graph",
		".agent/graph.json",
		"python3 scripts/gen_graph.py",
	} {
		if !strings.Contains(agentsText, want) {
			t.Errorf("merged AGENTS.refactor.md missing %q", want)
		}
	}

	// Format 4: graph (scripts/gen_graph.py + .agent/graph.json)
	genGraphPath := filepath.Join(outDir, "scripts", "gen_graph.py")
	genInfo, err := os.Stat(genGraphPath)
	if err != nil {
		t.Fatalf("stat emitted scripts/gen_graph.py: %v", err)
	}
	if genInfo.Mode()&0o111 == 0 {
		t.Errorf("scripts/gen_graph.py mode = %o, want executable", genInfo.Mode())
	}
	if code, out, errOut := runExec(t, outDir, "python3", "-m", "py_compile", genGraphPath); code != 0 {
		t.Errorf("python3 -m py_compile scripts/gen_graph.py failed (exit=%d):\nstdout:\n%s\nstderr:\n%s", code, out, errOut)
	}

	graphBytes, err := os.ReadFile(filepath.Join(outDir, ".agent", "graph.json"))
	if err != nil {
		t.Fatalf("read emitted .agent/graph.json: %v", err)
	}
	var graph semanticGraphJSON
	if err := json.Unmarshal(graphBytes, &graph); err != nil {
		t.Fatalf("unmarshal .agent/graph.json: %v", err)
	}
	if graph.SchemaVersion != 1 {
		t.Errorf(".agent/graph.json schema_version = %d, want 1", graph.SchemaVersion)
	}
	var sawMonolithNode bool
	for _, node := range graph.Nodes {
		if node.File == monolithRel {
			sawMonolithNode = true
			if node.Lines != monolithLines {
				t.Errorf(".agent/graph.json node %s lines = %d, want %d", monolithRel, node.Lines, monolithLines)
			}
			if len(node.Exports) == 0 {
				t.Errorf(".agent/graph.json node %s has empty exports", monolithRel)
			}
		}
	}
	if !sawMonolithNode {
		t.Errorf(".agent/graph.json missing node for %s", monolithRel)
	}

	// Format 5: capsule (scripts/test_capsule.sh + .agents/refactor/CAPSULES.md)
	testCapsulePath := filepath.Join(outDir, "scripts", "test_capsule.sh")
	capInfo, err := os.Stat(testCapsulePath)
	if err != nil {
		t.Fatalf("stat emitted scripts/test_capsule.sh: %v", err)
	}
	if capInfo.Mode()&0o111 == 0 {
		t.Errorf("scripts/test_capsule.sh mode = %o, want executable", capInfo.Mode())
	}
	if code, out, errOut := runExec(t, outDir, "bash", "-n", testCapsulePath); code != 0 {
		t.Errorf("bash -n scripts/test_capsule.sh failed (exit=%d):\nstdout:\n%s\nstderr:\n%s", code, out, errOut)
	}
	if code, _, _ := runExec(t, outDir, testCapsulePath); code != 2 {
		t.Errorf("scripts/test_capsule.sh with no args exit = %d, want 2", code)
	}
	if code, _, _ := runExec(t, outDir, testCapsulePath, "nonexistent-capsule"); code != 1 {
		t.Errorf("scripts/test_capsule.sh with missing capsule exit = %d, want 1", code)
	}
	if _, err := os.Stat(filepath.Join(outDir, "scripts", "gen_capsule_imports.sh")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("scripts/gen_capsule_imports.sh should not be emitted for non-Go React fixture (stat err=%v)", err)
	}

	capsulesBytes, err := os.ReadFile(filepath.Join(outDir, ".agents", "refactor", "CAPSULES.md"))
	if err != nil {
		t.Fatalf("read emitted .agents/refactor/CAPSULES.md: %v", err)
	}
	capsulesText := string(capsulesBytes)
	for _, want := range []string{"CAPSULES.md", "./scripts/test_capsule.sh", monolithRel} {
		if !strings.Contains(capsulesText, want) {
			t.Errorf(".agents/refactor/CAPSULES.md missing %q", want)
		}
	}
	return ratchetPath
}

func buildWave4ReactFixtureRepo(t *testing.T) (string, int) {
	t.Helper()
	v1 := generateWave4ReactMonolith(false)
	v2 := generateWave4ReactMonolith(true)

	viteConfig := strings.Join([]string{
		"import { defineConfig } from 'vite';",
		"",
		"export default defineConfig({",
		"  test: {",
		"    include: ['src/__tests__/**/*.test.tsx'],",
		"  },",
		"});",
		"",
	}, "\n")

	pkgJSON := strings.Join([]string{
		"{",
		`  "name": "brownfield-react",`,
		`  "version": "0.1.0",`,
		`  "devDependencies": {`,
		`    "vitest": "^2.0.0"`,
		"  }",
		"}",
		"",
	}, "\n")

	files := map[string]string{
		"package.json":                  pkgJSON,
		"vite.config.ts":                viteConfig,
		"src/config.ts":                 "export const API_BASE = '/api';\n",
		"src/pages/StudioDashboard.tsx": v1,
	}
	dir := initRepoWithTwoCommits(t, files, "src/pages/StudioDashboard.tsx", v2)
	return dir, countTextLines(v2)
}

func generateWave4ReactMonolith(withExtraTail bool) string {
	var b strings.Builder
	b.WriteString("import React from 'react';\nimport { API_BASE } from '../config';\n\n")

	// Two oversized domains ("workspace" and "timeline"), each split into two ~88L components
	// (> cohesionTargetLines = 140L -> 4 chunks), plus 10 distinct ~32L domains = 14 chunks (> 12).
	// Capping merges workspace_part1+part2 (~186L) and timeline_part1+part2 (~176L), producing
	// two disjoint >150L TS/TSX subfolder leaves alongside <=150L flat leaves in a >500L .tsx file.
	writeComponent := func(name, routePath string, bodyLines int) {
		fmt.Fprintf(&b, "export function %s(seed: number) {\n", name)
		b.WriteString("  let score = seed;\n")
		for i := 1; i <= bodyLines; i++ {
			fmt.Fprintf(&b, "  score += %d;\n", i%5+1)
		}
		if routePath != "" {
			fmt.Fprintf(&b, "  return <Route path=%q element={<section>{API_BASE}:{score}</section>} />;\n", routePath)
		} else {
			b.WriteString("  return <section>{API_BASE}:{score}</section>;\n")
		}
		b.WriteString("}\n\n")
	}

	b.WriteString("export function useWorkspaceState() {\n")
	b.WriteString("  const endpoint = API_BASE + '/workspace';\n")
	b.WriteString("  return { endpoint, ready: true };\n")
	b.WriteString("}\n\n")

	writeComponent("WorkspaceOverviewPanel", "/workspace", 165)
	writeComponent("WorkspaceDetailsPanel", "", 165)
	writeComponent("TimelineHeaderPanel", "/timeline", 165)
	writeComponent("TimelineGridPanel", "", 165)

	otherDomains := []string{
		"Alerts", "Billing", "Catalog", "Dispatch", "Events",
		"Filters", "Grants", "History", "Insights", "Metrics",
	}
	for _, dom := range otherDomains {
		writeComponent(dom+"Panel", "", 28)
	}
	if withExtraTail {
		writeComponent("WorkspaceSummaryBadge", "", 8)
	}
	return b.String()
}
