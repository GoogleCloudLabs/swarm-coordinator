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
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	_ "github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/analyzers"
	_ "github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/commands"
	_ "github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/emitters"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/registry"
)

func capsuleWriteFile(t *testing.T, path, content string, perm os.FileMode) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("MkdirAll(%s): %v", path, err)
	}
	if err := os.WriteFile(path, []byte(content), perm); err != nil {
		t.Fatalf("WriteFile(%s): %v", path, err)
	}
}

func capsuleAssertExecutable(t *testing.T, path string) string {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("expected script %s to exist: %v", path, err)
	}
	if info.Mode().Perm()&0o111 == 0 {
		t.Fatalf("expected %s to have executable permission bits, got mode %#o", path, info.Mode().Perm())
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	text := string(raw)
	if !strings.HasPrefix(text, "#!/usr/bin/env bash\n") {
		t.Errorf("script %s must start with #!/usr/bin/env bash, got prefix %q", path, text[:min(len(text), 40)])
	}
	if !strings.Contains(text, "set -euo pipefail") {
		t.Errorf("script %s missing 'set -euo pipefail'", path)
	}
	cmd := exec.Command("bash", "-n", path)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("bash -n %s failed: %v\n%s", path, err, string(out))
	}
	return text
}

func capsuleRunCmd(dir string, extraEnv []string, name string, args ...string) (string, error) {
	cmd := exec.Command(name, args...)
	cmd.Dir = dir
	if len(extraEnv) > 0 {
		cmd.Env = append(os.Environ(), extraEnv...)
	}
	out, err := cmd.CombinedOutput()
	return string(out), err
}

func capsuleInstallStub(t *testing.T, binDir, toolName, logPath string) {
	t.Helper()
	script := "#!/usr/bin/env bash\nset -euo pipefail\necho \"" + toolName + " $*\" >> \"" + logPath + "\"\n"
	capsuleWriteFile(t, filepath.Join(binDir, toolName), script, 0o755)
}

// AC1: Auto-registers "capsule" via init() with zero edits to locked wiring files.
func TestCapsuleEmitterAutoRegistration(t *testing.T) {
	names := registry.Emitters()
	if !slices.Contains(names, "capsule") {
		t.Fatalf("registry.Emitters() = %v, missing %q", names, "capsule")
	}
	em, ok := registry.EmitterByName("capsule")
	if !ok || em == nil {
		t.Fatalf("registry.EmitterByName(%q) = (%v, %v), want registered emitter", "capsule", em, ok)
	}
	if em.Name() != "capsule" {
		t.Fatalf("emitter.Name() = %q, want %q", em.Name(), "capsule")
	}
	if _, ok := registry.EmitterByName("CAPSULE"); !ok {
		t.Errorf("registry.EmitterByName(%q) failed case-insensitive lookup", "CAPSULE")
	}
}

// AC2: Go repository emits CAPSULES.md, executable test_capsule.sh, and executable gen_capsule_imports.sh.
func TestCapsuleEmitterGoRepoAndExecutableScripts(t *testing.T) {
	em := requireEmitter(t, "capsule")
	outDir := t.TempDir()

	plan := model.MigrationPlan{
		RepoRoot: "/workspace/go-service",
		Readiness: model.ReadinessReport{
			RepoRoot: "/workspace/go-service",
			Files: []model.FileMetrics{
				{RelPath: "cmd/app/main.go", Language: "go", LineCount: 45},
				{RelPath: "internal/server/routes.go", Language: "go", LineCount: 220},
			},
		},
		LockedWiringFiles: []string{"cmd/app/main.go", "internal/registry/registry.go"},
	}

	written, err := em.Emit(plan, outDir)
	if err != nil {
		t.Fatalf("capsule Emit(go) error = %v", err)
	}

	capsulesDoc := filepath.Join(outDir, ".agents", "refactor", "CAPSULES.md")
	testScript := filepath.Join(outDir, "scripts", "test_capsule.sh")
	genScript := filepath.Join(outDir, "scripts", "gen_capsule_imports.sh")
	wantPaths := []string{capsulesDoc, testScript, genScript}
	slices.Sort(wantPaths)
	gotPaths := slices.Clone(written)
	slices.Sort(gotPaths)
	if !slices.Equal(gotPaths, wantPaths) {
		t.Fatalf("written = %v, want %v", gotPaths, wantPaths)
	}

	docBytes, err := os.ReadFile(capsulesDoc)
	if err != nil {
		t.Fatalf("read CAPSULES.md: %v", err)
	}
	doc := string(docBytes)
	for _, want := range []string{
		"units/<name>/",
		"spec.md",
		"150",
		"_test.go",
		"scripts/test_capsule.sh",
		"scripts/gen_capsule_imports.sh",
		"units/capsules_gen.go",
		"cmd/app/main.go",
		"internal/registry/registry.go",
	} {
		if !strings.Contains(doc, want) {
			t.Errorf("CAPSULES.md missing expected content %q:\n%s", want, doc)
		}
	}

	capsuleAssertExecutable(t, testScript)
	capsuleAssertExecutable(t, genScript)

	// Exercise scripts/gen_capsule_imports.sh and scripts/test_capsule.sh on a real temp Go module.
	capsuleWriteFile(t, filepath.Join(outDir, "go.mod"), "module example.com/capsuledemo\n\ngo 1.23\n", 0o644)

	// Empty units/ case first: gen_capsule_imports.sh must still produce a valid, gofmt-clean units/capsules_gen.go.
	if out, err := capsuleRunCmd(outDir, nil, genScript); err != nil {
		t.Fatalf("gen_capsule_imports.sh on empty units/ failed: %v\n%s", err, out)
	}
	genFile := filepath.Join(outDir, "units", "capsules_gen.go")
	emptyGenBytes, err := os.ReadFile(genFile)
	if err != nil {
		t.Fatalf("read empty units/capsules_gen.go: %v", err)
	}
	if !strings.Contains(string(emptyGenBytes), "package units") {
		t.Errorf("empty units/capsules_gen.go missing package units:\n%s", string(emptyGenBytes))
	}
	if out, err := capsuleRunCmd(outDir, nil, "gofmt", "-l", genFile); err != nil || strings.TrimSpace(out) != "" {
		t.Fatalf("empty units/capsules_gen.go not gofmt-clean: err=%v out=%q", err, out)
	}

	// Create two capsules: billing (passing) and broken (failing) to prove hermetic execution.
	capsuleWriteFile(t, filepath.Join(outDir, "units", "billing", "billing.go"),
		"package billing\n\nfunc Total() int { return 42 }\n", 0o644)
	capsuleWriteFile(t, filepath.Join(outDir, "units", "billing", "billing_test.go"),
		"package billing\n\nimport \"testing\"\n\nfunc TestTotal(t *testing.T) { if Total() != 42 { t.Fatal(\"bad\") } }\n", 0o644)
	capsuleWriteFile(t, filepath.Join(outDir, "units", "broken", "broken.go"),
		"package broken\n\nfunc Broken() int { return 0 }\n", 0o644)
	capsuleWriteFile(t, filepath.Join(outDir, "units", "broken", "broken_test.go"),
		"package broken\n\nimport \"testing\"\n\nfunc TestBroken(t *testing.T) { t.Fatal(\"intentional failure\") }\n", 0o644)

	if out, err := capsuleRunCmd(outDir, nil, genScript); err != nil {
		t.Fatalf("gen_capsule_imports.sh failed: %v\n%s", err, out)
	}
	genBytes, err := os.ReadFile(genFile)
	if err != nil {
		t.Fatalf("read units/capsules_gen.go: %v", err)
	}
	genContent := string(genBytes)
	billingImport := `_ "example.com/capsuledemo/units/billing"`
	brokenImport := `_ "example.com/capsuledemo/units/broken"`
	if !strings.Contains(genContent, "Code generated") {
		t.Errorf("units/capsules_gen.go missing generated header:\n%s", genContent)
	}
	billingIdx := strings.Index(genContent, billingImport)
	brokenIdx := strings.Index(genContent, brokenImport)
	if billingIdx < 0 || brokenIdx < 0 || billingIdx >= brokenIdx {
		t.Errorf("units/capsules_gen.go missing sorted blank imports:\n%s", genContent)
	}
	if out, err := capsuleRunCmd(outDir, nil, "gofmt", "-l", genFile); err != nil || strings.TrimSpace(out) != "" {
		t.Fatalf("units/capsules_gen.go not gofmt-clean: err=%v out=%q", err, out)
	}

	// Hermetic pass: testing 'billing' succeeds even though 'broken' fails.
	if out, err := capsuleRunCmd(outDir, nil, testScript, "billing"); err != nil {
		t.Fatalf("test_capsule.sh billing failed unexpectedly: %v\n%s", err, out)
	}
	// Hermetic fail: testing 'broken' fails as expected.
	if out, err := capsuleRunCmd(outDir, nil, testScript, "broken"); err == nil {
		t.Fatalf("test_capsule.sh broken succeeded unexpectedly:\n%s", out)
	}
	// Missing capsule returns non-zero.
	if out, err := capsuleRunCmd(outDir, nil, testScript, "nonexistent"); err == nil {
		t.Fatalf("test_capsule.sh nonexistent succeeded unexpectedly:\n%s", out)
	}
}

// AC3: Python and TypeScript repositories emit language-appropriate conventions and test_capsule.sh without Go script.
func TestCapsuleEmitterPythonAndTypeScriptRepo(t *testing.T) {
	em := requireEmitter(t, "capsule")
	outDir := t.TempDir()

	plan := model.MigrationPlan{
		RepoRoot: "/workspace/fullstack-app",
		Readiness: model.ReadinessReport{
			RepoRoot: "/workspace/fullstack-app",
			Files: []model.FileMetrics{
				{RelPath: "backend/api/routes.py", Language: "python", LineCount: 240},
				{RelPath: "frontend/src/App.tsx", Language: "typescript", LineCount: 190},
			},
		},
	}

	written, err := em.Emit(plan, outDir)
	if err != nil {
		t.Fatalf("capsule Emit(python+ts) error = %v", err)
	}

	capsulesDoc := filepath.Join(outDir, ".agents", "refactor", "CAPSULES.md")
	testScript := filepath.Join(outDir, "scripts", "test_capsule.sh")
	genScript := filepath.Join(outDir, "scripts", "gen_capsule_imports.sh")
	if len(written) != 2 {
		t.Fatalf("written = %v, want exactly 2 files (no Go gen_capsule_imports.sh)", written)
	}
	if _, err := os.Stat(genScript); !os.IsNotExist(err) {
		t.Fatalf("expected %s not to be emitted for non-Go repo, stat err=%v", genScript, err)
	}

	docBytes, err := os.ReadFile(capsulesDoc)
	if err != nil {
		t.Fatalf("read CAPSULES.md: %v", err)
	}
	doc := string(docBytes)
	for _, want := range []string{
		"backend/<pkg>/units/<name>/",
		"frontend/src/units/<name>/",
		"spec.md",
		"150",
		"scripts/test_capsule.sh",
	} {
		if !strings.Contains(doc, want) {
			t.Errorf("CAPSULES.md missing %q:\n%s", want, doc)
		}
	}

	capsuleAssertExecutable(t, testScript)

	// Verify test_capsule.sh dispatches hermetically to both Python and TypeScript capsule paths via PATH stubs.
	capsuleWriteFile(t, filepath.Join(outDir, "backend", "api", "units", "orders", "test_orders.py"), "def test_ok(): assert True\n", 0o644)
	capsuleWriteFile(t, filepath.Join(outDir, "frontend", "src", "units", "orders", "orders.test.ts"), "export {}\n", 0o644)
	capsuleWriteFile(t, filepath.Join(outDir, "backend", "api", "units", "ledger", "test_ledger.py"), "def test_ok(): assert True\n", 0o644)

	binDir := t.TempDir()
	logPath := filepath.Join(t.TempDir(), "calls.log")
	capsuleInstallStub(t, binDir, "pytest", logPath)
	capsuleInstallStub(t, binDir, "npx", logPath)
	capsuleInstallStub(t, binDir, "npm", logPath)
	env := []string{"PATH=" + binDir + string(os.PathListSeparator) + os.Getenv("PATH")}

	if out, err := capsuleRunCmd(outDir, env, testScript, "orders"); err != nil {
		t.Fatalf("test_capsule.sh orders failed: %v\n%s", err, out)
	}
	callsBytes, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("read stub calls log: %v", err)
	}
	calls := string(callsBytes)
	if !strings.Contains(calls, "pytest") || !strings.Contains(calls, "backend/api/units/orders") {
		t.Errorf("expected pytest invocation for backend/api/units/orders, got:\n%s", calls)
	}
	if !strings.Contains(calls, "frontend/src/units/orders") {
		t.Errorf("expected frontend runner invocation for frontend/src/units/orders, got:\n%s", calls)
	}

	// Backend-only capsule should only invoke pytest, not frontend runner.
	if err := os.WriteFile(logPath, nil, 0o644); err != nil {
		t.Fatalf("reset calls.log: %v", err)
	}
	if out, err := capsuleRunCmd(outDir, env, testScript, "ledger"); err != nil {
		t.Fatalf("test_capsule.sh ledger failed: %v\n%s", err, out)
	}
	ledgerCallsBytes, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("read ledger calls.log: %v", err)
	}
	ledgerCalls := string(ledgerCallsBytes)
	if !strings.Contains(ledgerCalls, "backend/api/units/ledger") {
		t.Errorf("expected pytest invocation for backend/api/units/ledger, got:\n%s", ledgerCalls)
	}
	if strings.Contains(ledgerCalls, "frontend/src/units") {
		t.Errorf("unexpected frontend invocation for backend-only capsule:\n%s", ledgerCalls)
	}
}

// AC4: Swift repositories emit Sources/<Target>/Units/<Name>/ conventions and Swift test_capsule.sh without Go script.
func TestCapsuleEmitterSwiftRepo(t *testing.T) {
	em := requireEmitter(t, "capsule")
	outDir := t.TempDir()

	plan := model.MigrationPlan{
		RepoRoot: "/workspace/swift-app",
		Readiness: model.ReadinessReport{
			RepoRoot: "/workspace/swift-app",
			Files: []model.FileMetrics{
				{RelPath: "Sources/DemoApp/App.swift", Language: "swift", LineCount: 160},
			},
		},
	}

	written, err := em.Emit(plan, outDir)
	if err != nil {
		t.Fatalf("capsule Emit(swift) error = %v", err)
	}
	if len(written) != 2 {
		t.Fatalf("written = %v, want exactly 2 files", written)
	}
	if _, err := os.Stat(filepath.Join(outDir, "scripts", "gen_capsule_imports.sh")); !os.IsNotExist(err) {
		t.Fatalf("gen_capsule_imports.sh should not be emitted for Swift repo")
	}

	docBytes, err := os.ReadFile(filepath.Join(outDir, ".agents", "refactor", "CAPSULES.md"))
	if err != nil {
		t.Fatalf("read CAPSULES.md: %v", err)
	}
	doc := string(docBytes)
	for _, want := range []string{
		"Sources/<Target>/Units/<Name>/",
		"spec.md",
		"150",
		"scripts/test_capsule.sh",
	} {
		if !strings.Contains(doc, want) {
			t.Errorf("CAPSULES.md missing %q:\n%s", want, doc)
		}
	}

	testScript := filepath.Join(outDir, "scripts", "test_capsule.sh")
	capsuleAssertExecutable(t, testScript)

	capsuleWriteFile(t, filepath.Join(outDir, "Sources", "DemoApp", "Units", "Billing", "Billing.swift"), "struct Billing {}\n", 0o644)
	binDir := t.TempDir()
	logPath := filepath.Join(t.TempDir(), "swift-calls.log")
	capsuleInstallStub(t, binDir, "swift", logPath)
	env := []string{"PATH=" + binDir + string(os.PathListSeparator) + os.Getenv("PATH")}

	if out, err := capsuleRunCmd(outDir, env, testScript, "Billing"); err != nil {
		t.Fatalf("test_capsule.sh Billing failed: %v\n%s", err, out)
	}
	callsBytes, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("read swift calls log: %v", err)
	}
	calls := string(callsBytes)
	if !strings.Contains(calls, "swift test --filter Billing") {
		t.Errorf("expected 'swift test --filter Billing', got:\n%s", calls)
	}
}

// AC5: Fallback language detection (hotspots/tickets/ceilings or empty plan), sorted deduped locked wiring, determinism.
func TestCapsuleEmitterFallbackLanguageDetectionAndDeterminism(t *testing.T) {
	em := requireEmitter(t, "capsule")

	// Fallback to hotspots/ceilings when Readiness.Files is empty.
	inferredDir := t.TempDir()
	inferredPlan := model.MigrationPlan{
		Readiness: model.ReadinessReport{
			Hotspots: []model.HotspotRank{
				{RelPath: "internal/server/monolith.go", LineCount: 300},
			},
		},
		LockedWiringFiles: []string{"z_wiring.go", "a_wiring.go", "z_wiring.go"},
	}
	written, err := em.Emit(inferredPlan, inferredDir)
	if err != nil {
		t.Fatalf("Emit(inferred go) error = %v", err)
	}
	if len(written) != 3 {
		t.Fatalf("expected 3 files (including gen_capsule_imports.sh) when Go inferred from hotspots, got %v", written)
	}
	if !slices.Equal(inferredPlan.LockedWiringFiles, []string{"z_wiring.go", "a_wiring.go", "z_wiring.go"}) {
		t.Errorf("Emit mutated plan.LockedWiringFiles: %v", inferredPlan.LockedWiringFiles)
	}
	docBytes, err := os.ReadFile(filepath.Join(inferredDir, ".agents", "refactor", "CAPSULES.md"))
	if err != nil {
		t.Fatalf("read CAPSULES.md: %v", err)
	}
	doc := string(docBytes)
	if strings.Count(doc, "`z_wiring.go`") != 1 {
		t.Errorf("expected z_wiring.go deduplicated once in CAPSULES.md:\n%s", doc)
	}
	if strings.Index(doc, "`a_wiring.go`") >= strings.Index(doc, "`z_wiring.go`") {
		t.Errorf("expected sorted LockedWiringFiles (a_wiring.go before z_wiring.go):\n%s", doc)
	}

	// Empty plan emits multi-language fallback without gen_capsule_imports.sh.
	emptyDir1 := t.TempDir()
	emptyDir2 := t.TempDir()
	w1, err := em.Emit(model.MigrationPlan{}, emptyDir1)
	if err != nil {
		t.Fatalf("Emit(empty1) error = %v", err)
	}
	w2, err := em.Emit(model.MigrationPlan{}, emptyDir2)
	if err != nil {
		t.Fatalf("Emit(empty2) error = %v", err)
	}
	if len(w1) != 2 || len(w2) != 2 {
		t.Fatalf("empty plan written counts = (%d, %d), want (2, 2)", len(w1), len(w2))
	}
	capsuleAssertExecutable(t, filepath.Join(emptyDir1, "scripts", "test_capsule.sh"))

	emptyDoc1, err := os.ReadFile(filepath.Join(emptyDir1, ".agents", "refactor", "CAPSULES.md"))
	if err != nil {
		t.Fatalf("read empty1 CAPSULES.md: %v", err)
	}
	for _, conv := range []string{
		"units/<name>/",
		"backend/<pkg>/units/<name>/",
		"frontend/src/units/<name>/",
		"Sources/<Target>/Units/<Name>/",
	} {
		if !strings.Contains(string(emptyDoc1), conv) {
			t.Errorf("empty-plan CAPSULES.md missing fallback convention %q", conv)
		}
	}

	// Byte-for-byte determinism across runs.
	for _, rel := range []string{
		filepath.Join(".agents", "refactor", "CAPSULES.md"),
		filepath.Join("scripts", "test_capsule.sh"),
	} {
		b1, err := os.ReadFile(filepath.Join(emptyDir1, rel))
		if err != nil {
			t.Fatalf("read dir1 %s: %v", rel, err)
		}
		b2, err := os.ReadFile(filepath.Join(emptyDir2, rel))
		if err != nil {
			t.Fatalf("read dir2 %s: %v", rel, err)
		}
		if !bytes.Equal(b1, b2) {
			t.Errorf("non-deterministic output for %s", rel)
		}
	}
}

// AC6: Error handling for invalid outDir and script input validation (missing arg, path traversal).
func TestCapsuleEmitterErrorsAndScriptInputValidation(t *testing.T) {
	em := requireEmitter(t, "capsule")

	for _, badDir := range []string{"", "   "} {
		if _, err := em.Emit(model.MigrationPlan{}, badDir); err == nil {
			t.Errorf("Emit(%q) succeeded, want error", badDir)
		}
	}

	fileAsDir := filepath.Join(t.TempDir(), "not-a-dir")
	capsuleWriteFile(t, fileAsDir, "plain file", 0o644)
	if _, err := em.Emit(model.MigrationPlan{}, fileAsDir); err == nil {
		t.Errorf("Emit(regular file) succeeded, want error")
	}

	outDir := t.TempDir()
	plan := model.MigrationPlan{
		Readiness: model.ReadinessReport{
			Files: []model.FileMetrics{{RelPath: "main.go", Language: "go", LineCount: 20}},
		},
	}
	if _, err := em.Emit(plan, outDir); err != nil {
		t.Fatalf("Emit(go) error = %v", err)
	}
	testScript := filepath.Join(outDir, "scripts", "test_capsule.sh")

	// Missing argument must exit non-zero with usage message.
	out, err := capsuleRunCmd(outDir, nil, testScript)
	if err == nil {
		t.Fatalf("test_capsule.sh with no args succeeded unexpectedly:\n%s", out)
	}
	if !strings.Contains(strings.ToLower(out), "usage") {
		t.Errorf("expected usage message on missing arg, got:\n%s", out)
	}

	// Path traversal and invalid names must be rejected.
	for _, badName := range []string{"../escape", "a/b", "-flag", "..", "bad name"} {
		if out, err := capsuleRunCmd(outDir, nil, testScript, badName); err == nil {
			t.Errorf("test_capsule.sh %q succeeded unexpectedly:\n%s", badName, out)
		}
	}
}

// AC7: End-to-end CLI 'emit --formats capsule' integration via auto-registered command.
func TestCapsuleEmitterCLIEmitIntegration(t *testing.T) {
	cmd, ok := registry.CommandByName("emit")
	if !ok {
		t.Fatalf("expected 'emit' command to be registered")
	}

	repoDir := t.TempDir()
	capsuleWriteFile(t, filepath.Join(repoDir, "main.go"), "package main\n\nfunc main() {}\n", 0o644)
	outDir := filepath.Join(t.TempDir(), "emitted")

	var stdout, stderr bytes.Buffer
	code := cmd.Run([]string{repoDir, "--out", outDir, "--formats", "capsule"}, &stdout, &stderr)
	if code != 0 {
		t.Fatalf("emit --formats capsule exited %d, stderr=%q, stdout=%q", code, stderr.String(), stdout.String())
	}
	if stderr.Len() != 0 {
		t.Errorf("unexpected stderr: %q", stderr.String())
	}

	for _, rel := range []string{
		filepath.Join(".agents", "refactor", "CAPSULES.md"),
		filepath.Join("scripts", "test_capsule.sh"),
		filepath.Join("scripts", "gen_capsule_imports.sh"),
	} {
		full := filepath.Join(outDir, rel)
		if _, err := os.Stat(full); err != nil {
			t.Errorf("expected CLI-emitted file %s to exist: %v", full, err)
		}
		if !strings.Contains(stdout.String(), full) {
			t.Errorf("emit stdout missing %q:\n%s", full, stdout.String())
		}
	}
}
