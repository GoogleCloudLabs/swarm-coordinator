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
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

var default300Stale150RE = regexp.MustCompile(`<= ?150L?\b|\b150L\b|\b150-line\b|\b150 lines\b|` + "`150`")

func default300RunCLI(args ...string) (int, string, string) {
	var stdout, stderr bytes.Buffer
	code := run(args, &stdout, &stderr)
	return code, stdout.String(), stderr.String()
}

func default300MakeGoFile(lines int) string {
	var b strings.Builder
	b.WriteString("package demo\n\n")
	for i := 0; i < lines-2; i++ {
		b.WriteString("// line\n")
	}
	return b.String()
}

func TestDefaultTarget300EndToEndCLI(t *testing.T) {
	// 0. scan on a <=300L repo reports zero hotspots and cites <= 300 lines.
	cleanRepo := t.TempDir()
	writeFileChecked(t, cleanRepo, "go.mod", "module example.com/clean300\n\ngo 1.23\n")
	writeFileChecked(t, cleanRepo, "pkg/mid.go", default300MakeGoFile(240))
	code, cleanScanOut, cleanScanErr := default300RunCLI("scan", cleanRepo)
	if code != 0 {
		t.Fatalf("clean scan exit=%d stderr=%s", code, cleanScanErr)
	}
	for _, want := range []string{
		"Files > 300L / > 500L: 0 / 0",
		"Top Hotspots: none (all production files <= 300 lines)",
	} {
		if !strings.Contains(cleanScanOut, want) {
			t.Errorf("clean scan output missing %q:\n%s", want, cleanScanOut)
		}
	}

	repoDir := t.TempDir()
	writeFileChecked(t, repoDir, "go.mod", "module example.com/demo300\n\ngo 1.23\n")
	writeFileChecked(t, repoDir, "pkg/mid.go", default300MakeGoFile(240))
	writeFileChecked(t, repoDir, "pkg/big.go", default300MakeGoFile(360))

	// 1. scan text and JSON output report 300L threshold and files_over_300.
	code, scanOut, scanErr := default300RunCLI("scan", repoDir)
	if code != 0 {
		t.Fatalf("scan exit=%d stderr=%s", code, scanErr)
	}
	if !strings.Contains(scanOut, "Files > 300L / > 500L: 1 / 0") {
		t.Errorf("scan text output should report 'Files > 300L / > 500L: 1 / 0', got:\n%s", scanOut)
	}

	code, scanJSON, scanJSONErr := default300RunCLI("scan", repoDir, "--json")
	if code != 0 {
		t.Fatalf("scan --json exit=%d stderr=%s", code, scanJSONErr)
	}
	var reportMap map[string]any
	if err := json.Unmarshal([]byte(scanJSON), &reportMap); err != nil {
		t.Fatalf("unmarshal scan JSON: %v", err)
	}
	if _, hasOld := reportMap["files_over_150"]; hasOld {
		t.Errorf("scan --json must not emit files_over_150: %s", scanJSON)
	}
	if got, ok := reportMap["files_over_300"].(float64); !ok || int(got) != 1 {
		t.Errorf("scan --json files_over_300 = %v (present=%v), want 1", reportMap["files_over_300"], ok)
	}

	// 2. plan --json exposes files_over_300 and <= 300 tickets with no stale 150 cap.
	code, planJSON, planErr := default300RunCLI("plan", repoDir, "--json")
	if code != 0 {
		t.Fatalf("plan --json exit=%d stderr=%s", code, planErr)
	}
	var planMap map[string]any
	if err := json.Unmarshal([]byte(planJSON), &planMap); err != nil {
		t.Fatalf("unmarshal plan JSON: %v", err)
	}
	readinessMap, _ := planMap["readiness"].(map[string]any)
	if _, hasOld := readinessMap["files_over_150"]; hasOld {
		t.Errorf("plan --json readiness must not contain files_over_150: %s", planJSON)
	}
	if got, ok := readinessMap["files_over_300"].(float64); !ok || int(got) != 1 {
		t.Errorf("plan --json readiness.files_over_300 = %v (present=%v), want 1", readinessMap["files_over_300"], ok)
	}
	if !strings.Contains(planJSON, "300") || default300Stale150RE.MatchString(planJSON) {
		t.Errorf("plan --json should reference 300 and avoid stale 150 cap:\n%s", planJSON)
	}

	// 3. emit writes 300 default in ratchet, coordinator.patch.json, PLAN.md, AGENTS.refactor.md,
	// CAPSULES.md, tickets/*.md, and github-issues.json, with zero stale 150 cap text.
	outDir := filepath.Join(t.TempDir(), "plan-out")
	code, _, emitErr := default300RunCLI("emit", repoDir, "--out", outDir)
	if code != 0 {
		t.Fatalf("emit exit=%d stderr=%s", code, emitErr)
	}

	ratchetBytes, err := os.ReadFile(filepath.Join(outDir, "max_unit_lines_ratchet.json"))
	if err != nil {
		t.Fatalf("read ratchet: %v", err)
	}
	var ratchet ratchetBaselineJSON
	if err := json.Unmarshal(ratchetBytes, &ratchet); err != nil {
		t.Fatalf("unmarshal ratchet: %v", err)
	}
	if ratchet.DefaultMaxLines != 300 {
		t.Errorf("ratchet default_max_lines = %d, want 300", ratchet.DefaultMaxLines)
	}
	if _, hasMid := ratchet.GrandfatheredCeilings["pkg/mid.go"]; hasMid {
		t.Errorf("240L file should not be grandfathered at 300L default: %+v", ratchet.GrandfatheredCeilings)
	}
	if ratchet.GrandfatheredCeilings["pkg/big.go"] != 360 {
		t.Errorf("360L file ceiling = %d, want 360", ratchet.GrandfatheredCeilings["pkg/big.go"])
	}

	patchBytes, err := os.ReadFile(filepath.Join(outDir, "coordinator.patch.json"))
	if err != nil {
		t.Fatalf("read coordinator.patch.json: %v", err)
	}
	var patch coordinatorPatchJSON
	if err := json.Unmarshal(patchBytes, &patch); err != nil {
		t.Fatalf("unmarshal coordinator.patch.json: %v", err)
	}
	if patch.MaxUnitLines != 300 {
		t.Errorf("coordinator.patch.json max_unit_lines = %d, want 300", patch.MaxUnitLines)
	}

	for _, check := range []struct {
		rel  string
		want string
	}{
		{"PLAN.md", "Files > 300L / > 500L"},
		{"AGENTS.refactor.md", "<= 300"},
		{filepath.Join(".agents", "refactor", "CAPSULES.md"), "<= 300"},
	} {
		raw, err := os.ReadFile(filepath.Join(outDir, check.rel))
		if err != nil {
			t.Fatalf("read %s: %v", check.rel, err)
		}
		text := string(raw)
		if !strings.Contains(text, check.want) {
			t.Errorf("%s missing %q:\n%s", check.rel, check.want, text)
		}
		if m := default300Stale150RE.FindString(text); m != "" {
			t.Errorf("%s still contains stale 150 cap text %q:\n%s", check.rel, m, text)
		}
	}

	// Scope graph conflict assertion strictly to the "## Turn-1 Semantic Graph" section.
	agentsRaw, err := os.ReadFile(filepath.Join(outDir, "AGENTS.refactor.md"))
	if err != nil {
		t.Fatalf("read AGENTS.refactor.md: %v", err)
	}
	_, graphSection, hasGraphHeading := strings.Cut(string(agentsRaw), "## Turn-1 Semantic Graph")
	if !hasGraphHeading {
		t.Fatalf("AGENTS.refactor.md missing ## Turn-1 Semantic Graph section")
	}
	lowGraph := strings.ToLower(graphSection)
	if !strings.Contains(lowGraph, "conflict") || !strings.Contains(lowGraph, "parallel") {
		t.Errorf("## Turn-1 Semantic Graph section must warn about parallel-branch conflicts:\n%s", graphSection)
	}
	if !strings.Contains(lowGraph, "on demand") && !strings.Contains(lowGraph, "at merge") {
		t.Errorf("## Turn-1 Semantic Graph section must recommend on-demand or at-merge regeneration:\n%s", graphSection)
	}

	// Emitted Markdown tickets and github-issues.json reference 300 and have zero stale 150 caps.
	ticketFiles, err := filepath.Glob(filepath.Join(outDir, "tickets", "*.md"))
	if err != nil || len(ticketFiles) == 0 {
		t.Fatalf("expected emitted tickets/*.md, got %v (err=%v)", ticketFiles, err)
	}
	saw300Ticket := false
	for _, tf := range ticketFiles {
		raw, err := os.ReadFile(tf)
		if err != nil {
			t.Fatalf("read %s: %v", tf, err)
		}
		txt := string(raw)
		if strings.Contains(txt, "300") {
			saw300Ticket = true
		}
		if m := default300Stale150RE.FindString(txt); m != "" {
			t.Errorf("ticket %s still contains stale 150 cap text %q:\n%s", filepath.Base(tf), m, txt)
		}
	}
	if !saw300Ticket {
		t.Errorf("expected at least one emitted ticket to reference 300")
	}
	ghRaw, err := os.ReadFile(filepath.Join(outDir, "github-issues.json"))
	if err != nil {
		t.Fatalf("read github-issues.json: %v", err)
	}
	ghText := string(ghRaw)
	if !strings.Contains(ghText, "300") || default300Stale150RE.MatchString(ghText) {
		t.Errorf("github-issues.json should reference 300 and contain no stale 150 cap:\n%s", ghText)
	}

	// 4. ratchet-check allows a new 250L file, rejects a new 301L file, and --update graduates <=300L.
	baseline := filepath.Join(outDir, "max_unit_lines_ratchet.json")
	writeFileChecked(t, repoDir, "pkg/new_ok.go", default300MakeGoFile(250))
	if code, out, errOut := default300RunCLI("ratchet-check", repoDir, "--baseline", baseline); code != 0 {
		t.Errorf("ratchet-check rejected new 250L file (exit %d): stdout=%s stderr=%s", code, out, errOut)
	}
	writeFileChecked(t, repoDir, "pkg/new_over.go", default300MakeGoFile(301))
	if code, _, errOut := default300RunCLI("ratchet-check", repoDir, "--baseline", baseline); code != 1 || !strings.Contains(errOut, "300") {
		t.Errorf("ratchet-check on 301L file: exit=%d stderr=%q (want exit 1 citing 300)", code, errOut)
	}
	if err := os.Remove(filepath.Join(repoDir, "pkg", "new_over.go")); err != nil {
		t.Fatalf("remove pkg/new_over.go: %v", err)
	}

	// Shrink grandfathered pkg/big.go from 360L -> 250L and verify --update graduates it under 300L.
	writeFileChecked(t, repoDir, "pkg/big.go", default300MakeGoFile(250))
	if code, out, errOut := default300RunCLI("ratchet-check", repoDir, "--baseline", baseline, "--update"); code != 0 {
		t.Fatalf("ratchet-check --update exit=%d stdout=%s stderr=%s", code, out, errOut)
	}
	updatedBytes, err := os.ReadFile(baseline)
	if err != nil {
		t.Fatalf("read updated baseline: %v", err)
	}
	var updated ratchetBaselineJSON
	if err := json.Unmarshal(updatedBytes, &updated); err != nil {
		t.Fatalf("unmarshal updated baseline: %v", err)
	}
	if updated.DefaultMaxLines != 300 {
		t.Errorf("updated default_max_lines = %d, want 300", updated.DefaultMaxLines)
	}
	if _, stillGrandfathered := updated.GrandfatheredCeilings["pkg/big.go"]; stillGrandfathered {
		t.Errorf("pkg/big.go shrunk to 250L should graduate from grandfathered_ceilings: %+v", updated.GrandfatheredCeilings)
	}
	writeFileChecked(t, repoDir, "pkg/big.go", default300MakeGoFile(301))
	if code, _, errOut := default300RunCLI("ratchet-check", repoDir, "--baseline", baseline); code != 1 || !strings.Contains(errOut, "300") {
		t.Errorf("graduated pkg/big.go grown to 301L: exit=%d stderr=%q (want exit 1 citing 300)", code, errOut)
	}
}
