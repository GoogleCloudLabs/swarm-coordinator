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

package commands_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	_ "github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/analyzers"
	_ "github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/commands"
	_ "github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/emitters"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/registry"
)

type ratchetBaseline struct {
	DefaultMaxLines       int            `json:"default_max_lines"`
	GrandfatheredCeilings map[string]int `json:"grandfathered_ceilings"`
}

func runRegisteredCommand(t *testing.T, name string, args []string) (int, string, string) {
	t.Helper()
	cmd, ok := registry.CommandByName(name)
	if !ok {
		t.Fatalf("command %q is not registered in registry", name)
	}
	var stdout, stderr bytes.Buffer
	code := cmd.Run(args, &stdout, &stderr)
	return code, stdout.String(), stderr.String()
}

func generateGoFile(pkg string, funcPrefix string, totalLines int) string {
	var b strings.Builder
	fmt.Fprintf(&b, "package %s\n\n", pkg)
	lines := 2
	fnIdx := 1
	for lines+4 <= totalLines {
		fmt.Fprintf(&b, "func %s%d(v int) int {\n\tx := v + %d\n\treturn x\n}\n", funcPrefix, fnIdx, fnIdx)
		lines += 4
		fnIdx++
	}
	for lines < totalLines {
		b.WriteString("// padding\n")
		lines++
	}
	return b.String()
}

func generatePythonFile(totalLines int) string {
	var b strings.Builder
	lines := 0
	fnIdx := 1
	for lines+3 <= totalLines {
		fmt.Fprintf(&b, "def worker_%d(x):\n    return x + %d\n\n", fnIdx, fnIdx)
		lines += 3
		fnIdx++
	}
	for lines < totalLines {
		b.WriteString("# padding\n")
		lines++
	}
	return b.String()
}

func writeFixtureFile(t *testing.T, repoDir, relPath, content string) {
	t.Helper()
	full := filepath.Join(repoDir, filepath.FromSlash(relPath))
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", full, err)
	}
	if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
		t.Fatalf("write %s: %v", full, err)
	}
}

func runGit(t *testing.T, repoDir string, args ...string) {
	t.Helper()
	fullArgs := append([]string{"-C", repoDir, "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"}, args...)
	cmd := exec.Command("git", fullArgs...)
	cmd.Env = append(os.Environ(),
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_CONFIG_GLOBAL=/dev/null",
		"GIT_AUTHOR_NAME=Test User",
		"GIT_AUTHOR_EMAIL=test@example.com",
		"GIT_COMMITTER_NAME=Test User",
		"GIT_COMMITTER_EMAIL=test@example.com",
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
	}
}

func makeFixtureRepo(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	runGit(t, dir, "init", "-q")

	writeFixtureFile(t, dir, "pkg/small.go", generateGoFile("pkg", "Small", 20))
	writeFixtureFile(t, dir, "pkg/monolith.go", generateGoFile("pkg", "Handle", 380))
	writeFixtureFile(t, dir, "pkg/monolith_test.go", generateGoFile("pkg", "TestHelper", 350))
	writeFixtureFile(t, dir, "scripts/worker.py", generatePythonFile(340))

	runGit(t, dir, "add", ".")
	runGit(t, dir, "commit", "-q", "-m", "initial fixture")
	return dir
}

func readRatchetBaseline(t *testing.T, path string) ratchetBaseline {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read baseline %s: %v", path, err)
	}
	var cfg ratchetBaseline
	if err := json.Unmarshal(data, &cfg); err != nil {
		t.Fatalf("unmarshal baseline %s: %v", path, err)
	}
	return cfg
}

// AC1: All 4 subcommands self-register via init() without editing main.go or registry.go.
func TestCommandsAutoRegistered(t *testing.T) {
	expected := []string{"emit", "plan", "ratchet-check", "scan"}
	for _, name := range expected {
		cmd, ok := registry.CommandByName(name)
		if !ok {
			t.Fatalf("expected command %q to be auto-registered via init()", name)
		}
		if cmd.Name() != name {
			t.Errorf("command %q returned Name()=%q", name, cmd.Name())
		}
		if strings.TrimSpace(cmd.Summary()) == "" {
			t.Errorf("command %q returned empty Summary()", name)
		}
	}

	listed := registry.Commands()
	found := make(map[string]bool, len(listed))
	for _, c := range listed {
		found[c.Name()] = true
	}
	for _, name := range expected {
		if !found[name] {
			t.Errorf("registry.Commands() missing %q", name)
		}
	}
}

// AC2, AC3: scan subcommand table + JSON output, flags before/after <repo>, and error handling.
func TestScanCommandTableAndJSON(t *testing.T) {
	repo := makeFixtureRepo(t)

	// Plain-English summary table with positional arg.
	code, stdout, stderr := runRegisteredCommand(t, "scan", []string{repo})
	if code != 0 {
		t.Fatalf("scan table exited %d, stderr=%q", code, stderr)
	}
	for _, want := range []string{"pkg/monolith.go", "scripts/worker.py", "/100"} {
		if !strings.Contains(stdout, want) {
			t.Errorf("scan table stdout missing %q:\n%s", want, stdout)
		}
	}
	if strings.Contains(stdout, "monolith_test.go") {
		t.Errorf("scan table should not list test file as hotspot:\n%s", stdout)
	}

	// JSON output with flags AFTER <repo>.
	code, stdout, stderr = runRegisteredCommand(t, "scan", []string{repo, "--json", "--commits", "50"})
	if code != 0 {
		t.Fatalf("scan --json (after repo) exited %d, stderr=%q", code, stderr)
	}
	var reportAfter model.ReadinessReport
	if err := json.Unmarshal([]byte(stdout), &reportAfter); err != nil {
		t.Fatalf("scan --json output invalid JSON: %v\n%s", err, stdout)
	}
	if reportAfter.TotalProdFiles != 3 {
		t.Errorf("TotalProdFiles = %d, want 3", reportAfter.TotalProdFiles)
	}
	if reportAfter.FilesOver300 != 2 {
		t.Errorf("FilesOver300 = %d, want 2", reportAfter.FilesOver300)
	}
	if reportAfter.MaxProdLines != 380 {
		t.Errorf("MaxProdLines = %d, want 380", reportAfter.MaxProdLines)
	}
	if len(reportAfter.Hotspots) != 2 {
		t.Fatalf("len(Hotspots) = %d, want 2", len(reportAfter.Hotspots))
	}
	analyzedGo := false
	for _, f := range reportAfter.Files {
		if f.RelPath == "pkg/monolith.go" && f.Analysis != nil && len(f.Analysis.Symbols) > 0 {
			analyzedGo = true
		}
	}
	if !analyzedGo {
		t.Errorf("expected real auto-registered Go analyzer to populate symbols for pkg/monolith.go")
	}

	// JSON output with flags BEFORE <repo> and --flag=value syntax.
	code, stdout, stderr = runRegisteredCommand(t, "scan", []string{"--json", "--commits=50", repo})
	if code != 0 {
		t.Fatalf("scan --json (before repo) exited %d, stderr=%q", code, stderr)
	}
	var reportBefore model.ReadinessReport
	if err := json.Unmarshal([]byte(stdout), &reportBefore); err != nil {
		t.Fatalf("scan --json (before repo) invalid JSON: %v", err)
	}
	if reportBefore.Score != reportAfter.Score || reportBefore.TotalProdFiles != reportAfter.TotalProdFiles {
		t.Errorf("flags-before-repo mismatch: got score=%d files=%d, want score=%d files=%d",
			reportBefore.Score, reportBefore.TotalProdFiles, reportAfter.Score, reportAfter.TotalProdFiles)
	}

	// Nonexistent repository path exits 1.
	badRepo := filepath.Join(t.TempDir(), "does-not-exist")
	code, _, stderr = runRegisteredCommand(t, "scan", []string{badRepo})
	if code != 1 {
		t.Errorf("scan nonexistent repo exited %d, want 1", code)
	}
	if strings.TrimSpace(stderr) == "" {
		t.Errorf("expected error message on stderr for nonexistent repo")
	}
}

// AC2, AC4: plan subcommand phased breakdown + JSON output and --max-hotspots capping.
func TestPlanCommandBreakdownAndJSON(t *testing.T) {
	repo := makeFixtureRepo(t)

	// Plain-English phased breakdown.
	code, stdout, stderr := runRegisteredCommand(t, "plan", []string{repo})
	if code != 0 {
		t.Fatalf("plan breakdown exited %d, stderr=%q", code, stderr)
	}
	for _, want := range []string{"Phase 0", "Phase 1", "Phase 2", "Phase 3", "pkg/monolith.go", "scripts/worker.py"} {
		if !strings.Contains(stdout, want) {
			t.Errorf("plan stdout missing %q:\n%s", want, stdout)
		}
	}

	// Full JSON plan.
	code, stdout, stderr = runRegisteredCommand(t, "plan", []string{repo, "--json"})
	if code != 0 {
		t.Fatalf("plan --json exited %d, stderr=%q", code, stderr)
	}
	var fullPlan model.MigrationPlan
	if err := json.Unmarshal([]byte(stdout), &fullPlan); err != nil {
		t.Fatalf("plan --json invalid JSON: %v\n%s", err, stdout)
	}
	if len(fullPlan.LockedWiringFiles) != 2 {
		t.Errorf("len(LockedWiringFiles) = %d, want 2 (%v)", len(fullPlan.LockedWiringFiles), fullPlan.LockedWiringFiles)
	}
	if fullPlan.RatchetCeilings["pkg/monolith.go"] != 380 || fullPlan.RatchetCeilings["scripts/worker.py"] != 340 {
		t.Errorf("unexpected RatchetCeilings: %v", fullPlan.RatchetCeilings)
	}
	phases := map[int]int{}
	for _, tk := range fullPlan.Tickets {
		phases[tk.Phase]++
	}
	for p := 0; p <= 3; p++ {
		if phases[p] == 0 {
			t.Errorf("expected at least 1 ticket in Phase %d, got 0", p)
		}
	}

	// Capped with --max-hotspots 1 after <repo>.
	code, stdout, stderr = runRegisteredCommand(t, "plan", []string{repo, "--max-hotspots", "1", "--json"})
	if code != 0 {
		t.Fatalf("plan --max-hotspots 1 exited %d, stderr=%q", code, stderr)
	}
	var cappedPlan model.MigrationPlan
	if err := json.Unmarshal([]byte(stdout), &cappedPlan); err != nil {
		t.Fatalf("plan capped JSON invalid: %v", err)
	}
	if len(cappedPlan.LockedWiringFiles) != 1 {
		t.Errorf("capped LockedWiringFiles = %v, want length 1", cappedPlan.LockedWiringFiles)
	}

	// Capped with flags before <repo>.
	code, stdout, stderr = runRegisteredCommand(t, "plan", []string{"--max-hotspots=1", "--json", repo})
	if code != 0 {
		t.Fatalf("plan flags-before-repo exited %d, stderr=%q", code, stderr)
	}
	var cappedBefore model.MigrationPlan
	if err := json.Unmarshal([]byte(stdout), &cappedBefore); err != nil {
		t.Fatalf("plan flags-before-repo JSON invalid: %v", err)
	}
	if len(cappedBefore.LockedWiringFiles) != 1 {
		t.Errorf("flags-before-repo LockedWiringFiles = %v, want length 1", cappedBefore.LockedWiringFiles)
	}
}

// AC2, AC5: emit subcommand default formats, single format, unknown format fail-fast, missing --out.
func TestEmitCommandFormatsAndValidation(t *testing.T) {
	repo := makeFixtureRepo(t)
	outAll := filepath.Join(t.TempDir(), "all-out")

	// Default formats (markdown,github-json,ratchet) with --out after <repo>.
	code, stdout, stderr := runRegisteredCommand(t, "emit", []string{repo, "--out", outAll})
	if code != 0 {
		t.Fatalf("emit default exited %d, stderr=%q", code, stderr)
	}
	expectedFiles := []string{
		filepath.Join(outAll, "PLAN.md"),
		filepath.Join(outAll, "github-issues.json"),
		filepath.Join(outAll, "max_unit_lines_ratchet.json"),
		filepath.Join(outAll, "AGENTS.refactor.md"),
		filepath.Join(outAll, "coordinator.patch.json"),
	}
	for _, f := range expectedFiles {
		if _, err := os.Stat(f); err != nil {
			t.Errorf("expected emitted file %s to exist: %v", f, err)
		}
		if !strings.Contains(stdout, f) {
			t.Errorf("emit stdout missing emitted path %q:\n%s", f, stdout)
		}
	}
	ticketMatches, err := filepath.Glob(filepath.Join(outAll, "tickets", "*.md"))
	if err != nil || len(ticketMatches) == 0 {
		t.Errorf("expected markdown ticket files under %s/tickets, got %v (err=%v)", outAll, ticketMatches, err)
	}

	// Single format with flags before <repo>.
	outRatchet := filepath.Join(t.TempDir(), "ratchet-only")
	code, _, stderr = runRegisteredCommand(t, "emit", []string{"--formats", "ratchet", "--out", outRatchet, repo})
	if code != 0 {
		t.Fatalf("emit ratchet-only exited %d, stderr=%q", code, stderr)
	}
	if _, err := os.Stat(filepath.Join(outRatchet, "max_unit_lines_ratchet.json")); err != nil {
		t.Errorf("expected max_unit_lines_ratchet.json in ratchet-only output: %v", err)
	}
	if _, err := os.Stat(filepath.Join(outRatchet, "PLAN.md")); !os.IsNotExist(err) {
		t.Errorf("did not expect PLAN.md when --formats=ratchet")
	}

	// Unknown format must fail fast (exit 2) before emitting earlier formats.
	outBad := filepath.Join(t.TempDir(), "bad-format")
	code, _, stderr = runRegisteredCommand(t, "emit", []string{repo, "--out", outBad, "--formats", "markdown,nonexistent-format"})
	if code != 2 {
		t.Errorf("emit unknown format exited %d, want 2", code)
	}
	if !strings.Contains(stderr, "nonexistent-format") {
		t.Errorf("stderr should mention unknown format, got: %q", stderr)
	}
	if _, err := os.Stat(filepath.Join(outBad, "PLAN.md")); !os.IsNotExist(err) {
		t.Errorf("emit should fail fast before writing PLAN.md on unknown format")
	}

	// Missing required --out flag returns exit 2.
	code, _, stderr = runRegisteredCommand(t, "emit", []string{repo})
	if code != 2 {
		t.Errorf("emit without --out exited %d, want 2", code)
	}
	if strings.TrimSpace(stderr) == "" {
		t.Errorf("expected stderr message when --out is missing")
	}
}

// AC2, AC6: ratchet-check pass, grandfathered growth failure, new-file-over-limit failure, bad baselines.
func TestRatchetCheckPassAndFailures(t *testing.T) {
	repo := makeFixtureRepo(t)
	outDir := filepath.Join(t.TempDir(), "ratchet")

	code, _, stderr := runRegisteredCommand(t, "emit", []string{repo, "--out", outDir, "--formats", "ratchet"})
	if code != 0 {
		t.Fatalf("emit ratchet setup failed (exit %d): %s", code, stderr)
	}
	baseline := filepath.Join(outDir, "max_unit_lines_ratchet.json")

	// Pass with <repo> before --baseline (and 210L test file ignored).
	code, stdout, stderr := runRegisteredCommand(t, "ratchet-check", []string{repo, "--baseline", baseline})
	if code != 0 {
		t.Fatalf("ratchet-check pass exited %d, stdout=%q stderr=%q", code, stdout, stderr)
	}

	// Pass with --baseline= before <repo>.
	code, _, stderr = runRegisteredCommand(t, "ratchet-check", []string{"--baseline=" + baseline, repo})
	if code != 0 {
		t.Fatalf("ratchet-check flags-before-repo exited %d, stderr=%q", code, stderr)
	}

	// Growth failure: grandfathered pkg/monolith.go grows from 380 to 395 lines.
	writeFixtureFile(t, repo, "pkg/monolith.go", generateGoFile("pkg", "Handle", 395))
	code, _, stderr = runRegisteredCommand(t, "ratchet-check", []string{repo, "--baseline", baseline})
	if code != 1 {
		t.Fatalf("ratchet-check growth exited %d, want 1", code)
	}
	for _, want := range []string{"pkg/monolith.go", "395", "380"} {
		if !strings.Contains(stderr, want) {
			t.Errorf("growth stderr missing %q: %q", want, stderr)
		}
	}

	// Restore monolith.go and verify pass again.
	writeFixtureFile(t, repo, "pkg/monolith.go", generateGoFile("pkg", "Handle", 380))
	code, _, stderr = runRegisteredCommand(t, "ratchet-check", []string{repo, "--baseline", baseline})
	if code != 0 {
		t.Fatalf("ratchet-check after restore exited %d, stderr=%q", code, stderr)
	}

	// New production file over default_max_lines (300) fails with exit 1.
	writeFixtureFile(t, repo, "pkg/new_big.go", generateGoFile("pkg", "NewBig", 310))
	runGit(t, repo, "add", "pkg/new_big.go")
	code, _, stderr = runRegisteredCommand(t, "ratchet-check", []string{repo, "--baseline", baseline})
	if code != 1 {
		t.Fatalf("ratchet-check new file over 300 exited %d, want 1", code)
	}
	for _, want := range []string{"pkg/new_big.go", "310", "300"} {
		if !strings.Contains(stderr, want) {
			t.Errorf("new-file stderr missing %q: %q", want, stderr)
		}
	}

	// Missing --baseline exits 2.
	code, _, _ = runRegisteredCommand(t, "ratchet-check", []string{repo})
	if code != 2 {
		t.Errorf("ratchet-check missing --baseline exited %d, want 2", code)
	}

	// Malformed JSON baseline exits 1.
	badJSON := filepath.Join(t.TempDir(), "bad.json")
	if err := os.WriteFile(badJSON, []byte("{not-json"), 0o644); err != nil {
		t.Fatalf("write bad.json: %v", err)
	}
	code, _, stderr = runRegisteredCommand(t, "ratchet-check", []string{repo, "--baseline", badJSON})
	if code != 1 {
		t.Errorf("ratchet-check malformed baseline exited %d, want 1", code)
	}
	if strings.TrimSpace(stderr) == "" {
		t.Errorf("expected stderr message for malformed baseline")
	}
}

// AC7: ratchet-check reports shrunk files, leaves baseline untouched without --update,
// does not mutate baseline on violations, and persists tightened/graduated ceilings with --update.
func TestRatchetCheckUpdateShrinkingAndGraduation(t *testing.T) {
	repo := makeFixtureRepo(t)
	outDir := filepath.Join(t.TempDir(), "ratchet")

	code, _, stderr := runRegisteredCommand(t, "emit", []string{repo, "--out", outDir, "--formats", "ratchet"})
	if code != 0 {
		t.Fatalf("emit ratchet setup failed (exit %d): %s", code, stderr)
	}
	baseline := filepath.Join(outDir, "max_unit_lines_ratchet.json")

	// Shrink monolith.go (380 -> 340, still >300) and worker.py (340 -> 200, <=300 graduated).
	writeFixtureFile(t, repo, "pkg/monolith.go", generateGoFile("pkg", "Handle", 340))
	writeFixtureFile(t, repo, "scripts/worker.py", generatePythonFile(200))

	// Dry check (no --update): exits 0, reports both shrunk files, baseline untouched.
	code, stdout, stderr := runRegisteredCommand(t, "ratchet-check", []string{repo, "--baseline", baseline})
	if code != 0 {
		t.Fatalf("ratchet-check dry shrink exited %d, stderr=%q", code, stderr)
	}
	for _, want := range []string{"pkg/monolith.go", "scripts/worker.py"} {
		if !strings.Contains(stdout, want) {
			t.Errorf("shrink stdout missing %q:\n%s", want, stdout)
		}
	}
	unchanged := readRatchetBaseline(t, baseline)
	if unchanged.GrandfatheredCeilings["pkg/monolith.go"] != 380 || unchanged.GrandfatheredCeilings["scripts/worker.py"] != 340 {
		t.Errorf("baseline mutated without --update: %+v", unchanged)
	}

	// Violation + --update: must exit 1 and NOT mutate baseline.
	writeFixtureFile(t, repo, "pkg/monolith.go", generateGoFile("pkg", "Handle", 390))
	code, _, _ = runRegisteredCommand(t, "ratchet-check", []string{repo, "--baseline", baseline, "--update"})
	if code != 1 {
		t.Fatalf("ratchet-check violation with --update exited %d, want 1", code)
	}
	stillUnchanged := readRatchetBaseline(t, baseline)
	if stillUnchanged.GrandfatheredCeilings["pkg/monolith.go"] != 380 || stillUnchanged.GrandfatheredCeilings["scripts/worker.py"] != 340 {
		t.Errorf("baseline mutated during failing check with --update: %+v", stillUnchanged)
	}

	// Passing --update: tightens monolith.go to 340 and graduates worker.py out of grandfathered_ceilings.
	writeFixtureFile(t, repo, "pkg/monolith.go", generateGoFile("pkg", "Handle", 340))
	code, stdout, stderr = runRegisteredCommand(t, "ratchet-check", []string{repo, "--baseline", baseline, "--update"})
	if code != 0 {
		t.Fatalf("ratchet-check --update exited %d, stderr=%q", code, stderr)
	}
	if !strings.Contains(stdout, "pkg/monolith.go") {
		t.Errorf("expected stdout to mention tightened pkg/monolith.go:\n%s", stdout)
	}
	updated := readRatchetBaseline(t, baseline)
	if updated.DefaultMaxLines != 300 {
		t.Errorf("updated DefaultMaxLines = %d, want 300", updated.DefaultMaxLines)
	}
	if updated.GrandfatheredCeilings["pkg/monolith.go"] != 340 {
		t.Errorf("updated ceiling for pkg/monolith.go = %d, want 340", updated.GrandfatheredCeilings["pkg/monolith.go"])
	}
	if _, exists := updated.GrandfatheredCeilings["scripts/worker.py"]; exists {
		t.Errorf("expected graduated scripts/worker.py (200L <= 300L) to be removed from grandfathered_ceilings: %+v", updated.GrandfatheredCeilings)
	}

	// Verify tightened ceiling is enforced (345 > 340 fails).
	writeFixtureFile(t, repo, "pkg/monolith.go", generateGoFile("pkg", "Handle", 345))
	code, _, stderr = runRegisteredCommand(t, "ratchet-check", []string{repo, "--baseline", baseline})
	if code != 1 {
		t.Fatalf("expected tightened ceiling failure (345 > 340), got exit %d", code)
	}
	if !strings.Contains(stderr, "340") {
		t.Errorf("expected stderr to reference tightened ceiling 340, got: %q", stderr)
	}

	// Verify graduated file is now enforced against default_max_lines (310 > 300 fails).
	writeFixtureFile(t, repo, "pkg/monolith.go", generateGoFile("pkg", "Handle", 340))
	writeFixtureFile(t, repo, "scripts/worker.py", generatePythonFile(310))
	code, _, stderr = runRegisteredCommand(t, "ratchet-check", []string{repo, "--baseline", baseline})
	if code != 1 {
		t.Fatalf("expected graduated file failure (310 > 300), got exit %d", code)
	}
	if !strings.Contains(stderr, "scripts/worker.py") || !strings.Contains(stderr, "300") {
		t.Errorf("expected stderr to reference scripts/worker.py and 300, got: %q", stderr)
	}
}

// AC2: Help flags (exit 0) and CLI usage/validation errors (exit 2) across all 4 commands.
func TestCommandsUsageAndHelpErrors(t *testing.T) {
	repo := t.TempDir()
	outDir := filepath.Join(t.TempDir(), "out")

	for _, name := range []string{"scan", "plan", "emit", "ratchet-check"} {
		for _, helpFlag := range []string{"-h", "--help"} {
			code, stdout, stderr := runRegisteredCommand(t, name, []string{helpFlag})
			if code != 0 {
				t.Errorf("%s %s exited %d, want 0 (stderr=%q)", name, helpFlag, code, stderr)
			}
			if strings.TrimSpace(stdout+stderr) == "" {
				t.Errorf("%s %s produced no help output", name, helpFlag)
			}
		}

		// Missing <repo>.
		code, _, stderr := runRegisteredCommand(t, name, nil)
		if code != 2 || strings.TrimSpace(stderr) == "" {
			t.Errorf("%s with no args: code=%d stderr=%q, want code=2 with stderr", name, code, stderr)
		}

		// Extra positional args.
		code, _, stderr = runRegisteredCommand(t, name, []string{repo, "extra-arg"})
		if code != 2 || strings.TrimSpace(stderr) == "" {
			t.Errorf("%s with extra arg: code=%d stderr=%q, want code=2 with stderr", name, code, stderr)
		}

		// Unknown flag after <repo>.
		code, _, stderr = runRegisteredCommand(t, name, []string{repo, "--no-such-flag"})
		if code != 2 || strings.TrimSpace(stderr) == "" {
			t.Errorf("%s with unknown flag: code=%d stderr=%q, want code=2 with stderr", name, code, stderr)
		}
	}

	// Invalid numeric bounds.
	invalidCases := []struct {
		cmd  string
		args []string
	}{
		{"scan", []string{repo, "--commits", "0"}},
		{"scan", []string{repo, "--commits", "-5"}},
		{"plan", []string{repo, "--max-hotspots", "0"}},
		{"plan", []string{repo, "--max-hotspots", "-2"}},
		{"plan", []string{repo, "--max-leaves-per-hotspot", "0"}},
		{"plan", []string{repo, "--max-leaves-per-hotspot", "-3"}},
		{"emit", []string{repo, "--out", outDir, "--max-hotspots", "0"}},
		{"emit", []string{repo, "--out", outDir, "--max-leaves-per-hotspot", "0"}},
		{"emit", []string{repo, "--out", outDir, "--max-leaves-per-hotspot", "-1"}},
	}
	for _, tc := range invalidCases {
		code, _, stderr := runRegisteredCommand(t, tc.cmd, tc.args)
		if code != 2 || strings.TrimSpace(stderr) == "" {
			t.Errorf("%s %v: code=%d stderr=%q, want code=2 with stderr", tc.cmd, tc.args, code, stderr)
		}
	}
}

func generateMultiDomainGoMonolith(pkg string, domains []string, funcsPerDomain int) string {
	var b strings.Builder
	fmt.Fprintf(&b, "package %s\n\n", pkg)
	for _, dom := range domains {
		fmt.Fprintf(&b, "type %sService struct{}\n\n", dom)
		for i := 1; i <= funcsPerDomain; i++ {
			fmt.Fprintf(&b, "func (%sService) Op%d(v int) int {\n", dom, i)
			for j := 0; j < 25; j++ {
				fmt.Fprintf(&b, "\tv += %d\n", j+1)
			}
			b.WriteString("\treturn v\n}\n\n")
		}
	}
	return b.String()
}

// AC5: --max-leaves-per-hotspot flag wiring, default capping, custom capping, and validation in plan & emit.
func TestPlanAndEmitMaxLeavesPerHotspotFlag(t *testing.T) {
	repo := t.TempDir()
	runGit(t, repo, "init", "-q")

	domains := []string{
		"Auth", "Billing", "Catalog", "Delivery", "Events",
		"Fulfill", "Gateway", "Health", "Inventory", "Jobs",
		"Ledger", "Metrics", "Notify", "Orders", "Profile",
	}
	writeFixtureFile(t, repo, "pkg/big_monolith.go", generateMultiDomainGoMonolith("pkg", domains, 4))
	runGit(t, repo, "add", ".")
	runGit(t, repo, "commit", "-q", "-m", "add large multi-domain monolith")

	countPhase2ForTarget := func(tickets []model.RefactorTicket, target string) int {
		n := 0
		for _, tk := range tickets {
			if tk.Phase == 2 && tk.TargetFile == target {
				n++
			}
		}
		return n
	}

	// Default plan caps Phase 2 leaves per hotspot at 12.
	code, stdout, stderr := runRegisteredCommand(t, "plan", []string{repo, "--json"})
	if code != 0 {
		t.Fatalf("plan default exited %d, stderr=%q", code, stderr)
	}
	var defaultPlan model.MigrationPlan
	if err := json.Unmarshal([]byte(stdout), &defaultPlan); err != nil {
		t.Fatalf("plan default invalid JSON: %v", err)
	}
	defaultP2 := countPhase2ForTarget(defaultPlan.Tickets, "pkg/big_monolith.go")
	if defaultP2 < 1 || defaultP2 > 12 {
		t.Errorf("plan default Phase 2 count = %d, want 1..12", defaultP2)
	}

	// plan --max-leaves-per-hotspot 4 after <repo>.
	code, stdout, stderr = runRegisteredCommand(t, "plan", []string{repo, "--max-leaves-per-hotspot", "4", "--json"})
	if code != 0 {
		t.Fatalf("plan --max-leaves-per-hotspot 4 exited %d, stderr=%q", code, stderr)
	}
	var plan4 model.MigrationPlan
	if err := json.Unmarshal([]byte(stdout), &plan4); err != nil {
		t.Fatalf("plan4 invalid JSON: %v", err)
	}
	p2Count4 := countPhase2ForTarget(plan4.Tickets, "pkg/big_monolith.go")
	if p2Count4 < 1 || p2Count4 > 4 {
		t.Errorf("plan --max-leaves-per-hotspot 4 Phase 2 count = %d, want 1..4", p2Count4)
	}

	// plan --max-leaves-per-hotspot=3 before <repo>.
	code, stdout, stderr = runRegisteredCommand(t, "plan", []string{"--max-leaves-per-hotspot=3", "--json", repo})
	if code != 0 {
		t.Fatalf("plan --max-leaves-per-hotspot=3 exited %d, stderr=%q", code, stderr)
	}
	var plan3 model.MigrationPlan
	if err := json.Unmarshal([]byte(stdout), &plan3); err != nil {
		t.Fatalf("plan3 invalid JSON: %v", err)
	}
	p2Count3 := countPhase2ForTarget(plan3.Tickets, "pkg/big_monolith.go")
	if p2Count3 < 1 || p2Count3 > 3 {
		t.Errorf("plan --max-leaves-per-hotspot=3 Phase 2 count = %d, want 1..3", p2Count3)
	}

	// emit --max-leaves-per-hotspot 4 after <repo>.
	type issuePayload struct {
		TicketID string `json:"ticket_id"`
		Phase    int    `json:"phase"`
	}
	out4 := filepath.Join(t.TempDir(), "emit-4")
	code, _, stderr = runRegisteredCommand(t, "emit", []string{repo, "--out", out4, "--formats", "github-json", "--max-leaves-per-hotspot", "4"})
	if code != 0 {
		t.Fatalf("emit --max-leaves-per-hotspot 4 exited %d, stderr=%q", code, stderr)
	}
	rawIssues4, err := os.ReadFile(filepath.Join(out4, "github-issues.json"))
	if err != nil {
		t.Fatalf("read github-issues.json (4): %v", err)
	}
	var issues4 []issuePayload
	if err := json.Unmarshal(rawIssues4, &issues4); err != nil {
		t.Fatalf("unmarshal github-issues.json (4): %v", err)
	}
	emitP2Count4 := 0
	for _, iss := range issues4 {
		if iss.Phase == 2 {
			emitP2Count4++
		}
	}
	if emitP2Count4 < 1 || emitP2Count4 > 4 {
		t.Errorf("emit --max-leaves-per-hotspot 4 Phase 2 issues = %d, want 1..4", emitP2Count4)
	}

	// emit --max-leaves-per-hotspot=3 before <repo>.
	out3 := filepath.Join(t.TempDir(), "emit-3")
	code, _, stderr = runRegisteredCommand(t, "emit", []string{"--max-leaves-per-hotspot=3", "--formats", "github-json", "--out", out3, repo})
	if code != 0 {
		t.Fatalf("emit --max-leaves-per-hotspot=3 exited %d, stderr=%q", code, stderr)
	}
	rawIssues3, err := os.ReadFile(filepath.Join(out3, "github-issues.json"))
	if err != nil {
		t.Fatalf("read github-issues.json (3): %v", err)
	}
	var issues3 []issuePayload
	if err := json.Unmarshal(rawIssues3, &issues3); err != nil {
		t.Fatalf("unmarshal github-issues.json (3): %v", err)
	}
	emitP2Count3 := 0
	for _, iss := range issues3 {
		if iss.Phase == 2 {
			emitP2Count3++
		}
	}
	if emitP2Count3 < 1 || emitP2Count3 > 3 {
		t.Errorf("emit --max-leaves-per-hotspot=3 Phase 2 issues = %d, want 1..3", emitP2Count3)
	}

	// Invalid <= 0 values exit 2 and mention --max-leaves-per-hotspot.
	for _, tc := range []struct {
		cmd  string
		args []string
	}{
		{"plan", []string{repo, "--max-leaves-per-hotspot", "0"}},
		{"plan", []string{repo, "--max-leaves-per-hotspot", "-4"}},
		{"emit", []string{repo, "--out", filepath.Join(t.TempDir(), "bad"), "--max-leaves-per-hotspot", "0"}},
		{"emit", []string{repo, "--out", filepath.Join(t.TempDir(), "bad2"), "--max-leaves-per-hotspot", "-2"}},
	} {
		code, _, stderr := runRegisteredCommand(t, tc.cmd, tc.args)
		if code != 2 {
			t.Errorf("%s %v exited %d, want 2", tc.cmd, tc.args, code)
		}
		if !strings.Contains(stderr, "--max-leaves-per-hotspot") || strings.Contains(stderr, "not defined") {
			t.Errorf("%s %v stderr should validate --max-leaves-per-hotspot (not unknown flag), got %q", tc.cmd, tc.args, stderr)
		}
	}
}

// AC3: Omitting --max-leaves-per-hotspot scales Phase 2 leaf count to hotspot line count,
// while explicit --max-leaves-per-hotspot overrides take precedence in both plan and emit.
func TestPlanAndEmitFileSizeAwareDefaultAndOverride(t *testing.T) {
	repo := t.TempDir()
	runGit(t, repo, "init", "-q")

	domains := []string{
		"Alpha", "Bravo", "Charlie", "Delta", "Echo",
		"Foxtrot", "Golf", "Hotel", "India", "Juliet",
		"Kilo", "Lima", "Mike", "November", "Oscar",
	}
	// 15 domains * 1 func * ~135 lines ≈ 2,040 lines -> auto budget clamp(2040/500, 3, 12) = 4.
	var b strings.Builder
	b.WriteString("package pkg\n\n")
	for _, dom := range domains {
		fmt.Fprintf(&b, "type %sService struct{}\n\n", dom)
		fmt.Fprintf(&b, "func (%sService) Run(v int) int {\n", dom)
		for j := 0; j < 130; j++ {
			fmt.Fprintf(&b, "\tv += %d\n", j+1)
		}
		b.WriteString("\treturn v\n}\n\n")
	}
	writeFixtureFile(t, repo, "pkg/medium_2k.go", b.String())
	runGit(t, repo, "add", ".")
	runGit(t, repo, "commit", "-q", "-m", "add 2k-line multi-domain monolith")

	countPhase2 := func(tickets []model.RefactorTicket) int {
		n := 0
		for _, tk := range tickets {
			if tk.Phase == 2 && tk.TargetFile == "pkg/medium_2k.go" {
				n++
			}
		}
		return n
	}

	// Default plan (flag omitted) should scale 2,040L file to 4 Phase 2 leaves.
	code, stdout, stderr := runRegisteredCommand(t, "plan", []string{repo, "--json"})
	if code != 0 {
		t.Fatalf("plan default exited %d, stderr=%q", code, stderr)
	}
	var autoPlan model.MigrationPlan
	if err := json.Unmarshal([]byte(stdout), &autoPlan); err != nil {
		t.Fatalf("plan default invalid JSON: %v", err)
	}
	if got := countPhase2(autoPlan.Tickets); got != 4 {
		t.Fatalf("plan default on ~2040L file emitted %d Phase 2 tickets, want 4", got)
	}

	// Default emit (flag omitted) should also scale 2,040L file to 4 Phase 2 issues.
	type issuePayload struct {
		Phase int `json:"phase"`
	}
	outAuto := filepath.Join(t.TempDir(), "emit-auto")
	code, _, stderr = runRegisteredCommand(t, "emit", []string{repo, "--out", outAuto, "--formats", "github-json"})
	if code != 0 {
		t.Fatalf("emit default exited %d, stderr=%q", code, stderr)
	}
	rawAuto, err := os.ReadFile(filepath.Join(outAuto, "github-issues.json"))
	if err != nil {
		t.Fatalf("read emit auto github-issues.json: %v", err)
	}
	var autoIssues []issuePayload
	if err := json.Unmarshal(rawAuto, &autoIssues); err != nil {
		t.Fatalf("unmarshal emit auto github-issues.json: %v", err)
	}
	autoP2 := 0
	for _, iss := range autoIssues {
		if iss.Phase == 2 {
			autoP2++
		}
	}
	if autoP2 != 4 {
		t.Fatalf("emit default on ~2040L file emitted %d Phase 2 issues, want 4", autoP2)
	}

	// Explicit --max-leaves-per-hotspot=12 overrides the 4-leaf auto budget upward.
	code, stdout, stderr = runRegisteredCommand(t, "plan", []string{repo, "--max-leaves-per-hotspot", "12", "--json"})
	if code != 0 {
		t.Fatalf("plan explicit 12 exited %d, stderr=%q", code, stderr)
	}
	var overridePlan model.MigrationPlan
	if err := json.Unmarshal([]byte(stdout), &overridePlan); err != nil {
		t.Fatalf("plan explicit 12 invalid JSON: %v", err)
	}
	if got := countPhase2(overridePlan.Tickets); got != 12 {
		t.Fatalf("plan --max-leaves-per-hotspot 12 emitted %d Phase 2 tickets, want 12", got)
	}

	out12 := filepath.Join(t.TempDir(), "emit-12")
	code, _, stderr = runRegisteredCommand(t, "emit", []string{repo, "--out", out12, "--formats", "github-json", "--max-leaves-per-hotspot", "12"})
	if code != 0 {
		t.Fatalf("emit explicit 12 exited %d, stderr=%q", code, stderr)
	}
	raw12, err := os.ReadFile(filepath.Join(out12, "github-issues.json"))
	if err != nil {
		t.Fatalf("read emit explicit 12 github-issues.json: %v", err)
	}
	var issues12 []issuePayload
	if err := json.Unmarshal(raw12, &issues12); err != nil {
		t.Fatalf("unmarshal emit explicit 12 github-issues.json: %v", err)
	}
	p2Explicit12 := 0
	for _, iss := range issues12 {
		if iss.Phase == 2 {
			p2Explicit12++
		}
	}
	if p2Explicit12 != 12 {
		t.Fatalf("emit --max-leaves-per-hotspot 12 emitted %d Phase 2 issues, want 12", p2Explicit12)
	}

	// Explicit --max-leaves-per-hotspot 2 overrides the 4-leaf auto budget downward in both plan and emit.
	code, stdout, stderr = runRegisteredCommand(t, "plan", []string{repo, "--max-leaves-per-hotspot", "2", "--json"})
	if code != 0 {
		t.Fatalf("plan explicit 2 exited %d, stderr=%q", code, stderr)
	}
	var overridePlan2 model.MigrationPlan
	if err := json.Unmarshal([]byte(stdout), &overridePlan2); err != nil {
		t.Fatalf("plan explicit 2 invalid JSON: %v", err)
	}
	if got := countPhase2(overridePlan2.Tickets); got != 2 {
		t.Fatalf("plan --max-leaves-per-hotspot 2 emitted %d Phase 2 tickets, want 2", got)
	}

	out2 := filepath.Join(t.TempDir(), "emit-2")
	code, _, stderr = runRegisteredCommand(t, "emit", []string{repo, "--out", out2, "--formats", "github-json", "--max-leaves-per-hotspot", "2"})
	if code != 0 {
		t.Fatalf("emit explicit 2 exited %d, stderr=%q", code, stderr)
	}
	raw2, err := os.ReadFile(filepath.Join(out2, "github-issues.json"))
	if err != nil {
		t.Fatalf("read emit explicit 2 github-issues.json: %v", err)
	}
	var issues2 []issuePayload
	if err := json.Unmarshal(raw2, &issues2); err != nil {
		t.Fatalf("unmarshal emit explicit 2 github-issues.json: %v", err)
	}
	p2Explicit2 := 0
	for _, iss := range issues2 {
		if iss.Phase == 2 {
			p2Explicit2++
		}
	}
	if p2Explicit2 != 2 {
		t.Fatalf("emit --max-leaves-per-hotspot 2 emitted %d Phase 2 issues, want 2", p2Explicit2)
	}
}

func TestCommandsIgnoreGeneratedFiles(t *testing.T) {
	t.Run("generated_file_does_not_affect_score_hotspots_or_plan", func(t *testing.T) {
		repoWithoutGen := t.TempDir()
		runGit(t, repoWithoutGen, "init", "-q")
		writeFixtureFile(t, repoWithoutGen, "pkg/handwritten.go", generateGoFile("pkg", "Hand", 120))
		writeFixtureFile(t, repoWithoutGen, "pkg/generator.go", "package pkg\n\nfunc GenHeader() string {\n\treturn \"// Code generated by mygen. DO NOT EDIT.\"\n}\n")
		writeFixtureFile(t, repoWithoutGen, "pkg/late_marker.go", generateGoFile("pkg", "Late", 55)+"// Code generated by late. DO NOT EDIT.\n")
		runGit(t, repoWithoutGen, "add", ".")
		runGit(t, repoWithoutGen, "commit", "-q", "-m", "handwritten only")

		code, outBase, stderr := runRegisteredCommand(t, "scan", []string{repoWithoutGen, "--json"})
		if code != 0 {
			t.Fatalf("baseline scan failed: %d %s", code, stderr)
		}
		var baseReport model.ReadinessReport
		if err := json.Unmarshal([]byte(outBase), &baseReport); err != nil {
			t.Fatalf("unmarshal baseReport: %v", err)
		}
		if baseReport.GeneratedFilesSkipped != 0 {
			t.Fatalf("baseReport.GeneratedFilesSkipped = %d, want 0", baseReport.GeneratedFilesSkipped)
		}

		repoWithGen := t.TempDir()
		runGit(t, repoWithGen, "init", "-q")
		writeFixtureFile(t, repoWithGen, ".gitattributes", "*.attr.go linguist-generated=true\n")
		writeFixtureFile(t, repoWithGen, "pkg/handwritten.go", generateGoFile("pkg", "Hand", 120))
		writeFixtureFile(t, repoWithGen, "pkg/generator.go", "package pkg\n\nfunc GenHeader() string {\n\treturn \"// Code generated by mygen. DO NOT EDIT.\"\n}\n")
		writeFixtureFile(t, repoWithGen, "pkg/late_marker.go", generateGoFile("pkg", "Late", 55)+"// Code generated by late. DO NOT EDIT.\n")
		writeFixtureFile(t, repoWithGen, "pkg/big.pb.go", "// Code generated by protoc-gen-go. DO NOT EDIT.\n"+generateGoFile("pkg", "GenPB", 520))
		writeFixtureFile(t, repoWithGen, "pkg/by_attr.attr.go", generateGoFile("pkg", "AttrGen", 420))
		runGit(t, repoWithGen, "add", ".")
		runGit(t, repoWithGen, "commit", "-q", "-m", "add generated files")

		code, outGenJSON, stderr := runRegisteredCommand(t, "scan", []string{repoWithGen, "--json"})
		if code != 0 {
			t.Fatalf("scan with generated failed: %d %s", code, stderr)
		}
		var genReport model.ReadinessReport
		if err := json.Unmarshal([]byte(outGenJSON), &genReport); err != nil {
			t.Fatalf("unmarshal genReport: %v", err)
		}
		if genReport.Score != baseReport.Score {
			t.Errorf("Score changed with generated files: got %d, want %d", genReport.Score, baseReport.Score)
		}
		if genReport.TotalProdFiles != baseReport.TotalProdFiles {
			t.Errorf("TotalProdFiles = %d, want %d", genReport.TotalProdFiles, baseReport.TotalProdFiles)
		}
		if genReport.GeneratedFilesSkipped != 2 {
			t.Errorf("GeneratedFilesSkipped = %d, want 2", genReport.GeneratedFilesSkipped)
		}
		if len(genReport.Hotspots) != 0 {
			t.Errorf("expected no hotspots, got %+v", genReport.Hotspots)
		}

		// Text output reports how many generated files were left out.
		code, outGenText, stderr := runRegisteredCommand(t, "scan", []string{repoWithGen})
		if code != 0 {
			t.Fatalf("scan text failed: %d %s", code, stderr)
		}
		if !strings.Contains(outGenText, "2") || !strings.Contains(strings.ToLower(outGenText), "generated") {
			t.Errorf("scan text output should report 2 generated files left out:\n%s", outGenText)
		}
		if strings.Contains(outGenText, "big.pb.go") || strings.Contains(outGenText, "by_attr.attr.go") {
			t.Errorf("scan text output leaked generated files:\n%s", outGenText)
		}

		// plan leaves generated files out of tickets, ceilings, and locked wiring files.
		code, planOut, stderr := runRegisteredCommand(t, "plan", []string{repoWithGen, "--json"})
		if code != 0 {
			t.Fatalf("plan failed: %d %s", code, stderr)
		}
		var plan model.MigrationPlan
		if err := json.Unmarshal([]byte(planOut), &plan); err != nil {
			t.Fatalf("unmarshal plan: %v", err)
		}
		if len(plan.Tickets) != 0 || len(plan.LockedWiringFiles) != 0 || len(plan.RatchetCeilings) != 0 {
			t.Errorf("expected empty plan for repo with only generated oversized files, got %+v", plan)
		}

		// emit leaves generated files out of ratchet ceilings.
		outDir := filepath.Join(t.TempDir(), "emit-gen")
		code, _, stderr = runRegisteredCommand(t, "emit", []string{repoWithGen, "--out", outDir, "--formats", "ratchet"})
		if code != 0 {
			t.Fatalf("emit failed: %d %s", code, stderr)
		}
		cfg := readRatchetBaseline(t, filepath.Join(outDir, "max_unit_lines_ratchet.json"))
		if len(cfg.GrandfatheredCeilings) != 0 {
			t.Errorf("expected no grandfathered ceilings for generated files, got %+v", cfg.GrandfatheredCeilings)
		}
	})

	t.Run("ratchet_check_ignores_generated_growth_and_loads_old_baselines", func(t *testing.T) {
		repo := t.TempDir()
		runGit(t, repo, "init", "-q")
		writeFixtureFile(t, repo, ".gitattributes", "*.attr.go linguist-generated=true\n")
		writeFixtureFile(t, repo, "pkg/handwritten.go", generateGoFile("pkg", "Hand", 100))
		writeFixtureFile(t, repo, "pkg/api.pb.go", "// Code generated by protoc-gen-go. DO NOT EDIT.\n"+generateGoFile("pkg", "API", 400))
		writeFixtureFile(t, repo, "pkg/schema.attr.go", generateGoFile("pkg", "Schema", 380))
		runGit(t, repo, "add", ".")
		runGit(t, repo, "commit", "-q", "-m", "initial")

		// Legacy baseline that already lists a generated file still loads and passes even after growth.
		baseline := filepath.Join(t.TempDir(), "ratchet.json")
		legacy := ratchetBaseline{
			DefaultMaxLines: 300,
			GrandfatheredCeilings: map[string]int{
				"pkg/api.pb.go": 400,
			},
		}
		raw, err := json.Marshal(legacy)
		if err != nil {
			t.Fatalf("marshal legacy baseline: %v", err)
		}
		if err := os.WriteFile(baseline, raw, 0o644); err != nil {
			t.Fatalf("write legacy baseline: %v", err)
		}

		// Grow both generated files significantly.
		writeFixtureFile(t, repo, "pkg/api.pb.go", "// Code generated by protoc-gen-go. DO NOT EDIT.\n"+generateGoFile("pkg", "API", 650))
		writeFixtureFile(t, repo, "pkg/schema.attr.go", generateGoFile("pkg", "Schema", 520))

		code, stdout, stderr := runRegisteredCommand(t, "ratchet-check", []string{repo, "--baseline", baseline})
		if code != 0 {
			t.Fatalf("ratchet-check failed when generated files grew (exit=%d):\nstdout:\n%s\nstderr:\n%s", code, stdout, stderr)
		}
	})
}
