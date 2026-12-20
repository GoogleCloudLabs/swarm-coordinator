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
	"fmt"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
)

type hygieneRule struct {
	name    string
	needle  string
	pattern *regexp.Regexp
}

type hygieneFinding struct {
	path   string
	line   int
	rule   string
	detail string
}

func (f hygieneFinding) String() string {
	return fmt.Sprintf("%s:%d: [%s] %s", f.path, f.line, f.rule, f.detail)
}

// ossHygieneRules assembles forbidden internal patterns from split string literals so
// this test file contains zero raw internal strings and scans itself cleanly.
func ossHygieneRules() []hygieneRule {
	corpGoog := "corp" + ".goog"
	gplex := "google" + "plex"
	workstationDomain := "googlers" + ".com"
	corpGoogle := "corp." + "google.com"
	internalGoogle := "internal." + "google.com"
	depotCode := "depot." + "code"
	googleEmail := "@google" + ".com"
	personalHandle := "joe" + "shirey"
	internalCodename := "jet" + "ski"
	privateProject := "model" + "rec"

	rules := []hygieneRule{
		{
			name:    "internal-corp-domain",
			needle:  corpGoog,
			pattern: regexp.MustCompile(`(?i)` + regexp.QuoteMeta(corpGoog)),
		},
		{
			name:    "internal-campus-domain",
			needle:  gplex,
			pattern: regexp.MustCompile(`(?i)` + regexp.QuoteMeta(gplex)),
		},
		{
			name:    "internal-workstation-domain",
			needle:  workstationDomain,
			pattern: regexp.MustCompile(`(?i)` + regexp.QuoteMeta(workstationDomain)),
		},
		{
			name:    "internal-corp-google-domain",
			needle:  corpGoogle,
			pattern: regexp.MustCompile(`(?i)` + regexp.QuoteMeta(corpGoogle)),
		},
		{
			name:    "internal-google-domain",
			needle:  internalGoogle,
			pattern: regexp.MustCompile(`(?i)` + regexp.QuoteMeta(internalGoogle)),
		},
		{
			name:    "internal-code-host",
			needle:  depotCode,
			pattern: regexp.MustCompile(`(?i)` + regexp.QuoteMeta(depotCode)),
		},
		{
			name:    "employee-email",
			needle:  googleEmail,
			pattern: regexp.MustCompile(`(?i)[A-Za-z0-9._%+-]+` + regexp.QuoteMeta(googleEmail) + `\b`),
		},
		{
			name:    "personal-handle",
			needle:  personalHandle,
			pattern: regexp.MustCompile(`(?i)` + regexp.QuoteMeta(personalHandle)),
		},
		{
			name:    "internal-codename",
			needle:  internalCodename,
			pattern: regexp.MustCompile(`(?i)\b` + regexp.QuoteMeta(internalCodename) + `\b`),
		},
		{
			name:    "private-project-name",
			needle:  privateProject,
			pattern: regexp.MustCompile(`(?i)\b` + regexp.QuoteMeta(privateProject) + `[A-Za-z0-9_]*\b`),
		},
	}
	return rules
}

func resolveModuleRoot(t *testing.T) string {
	t.Helper()
	root, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatalf("resolve module root: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "go.mod")); err != nil {
		t.Fatalf("go.mod not found at module root %s: %v", root, err)
	}
	return root
}

func readGoModulePath(root string) (string, error) {
	data, err := os.ReadFile(filepath.Join(root, "go.mod"))
	if err != nil {
		if os.IsNotExist(err) {
			return "", nil
		}
		return "", err
	}
	for _, rawLine := range strings.Split(string(data), "\n") {
		line := strings.TrimSpace(rawLine)
		if strings.HasPrefix(line, "module ") {
			fields := strings.Fields(line)
			if len(fields) >= 2 {
				return strings.Trim(fields[1], `"`), nil
			}
		}
	}
	return "", nil
}

func listHygieneTargetFiles(root string) ([]string, error) {
	cmd := exec.Command("git", "-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard")
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err == nil {
		var files []string
		for _, raw := range bytes.Split(stdout.Bytes(), []byte{0}) {
			if len(raw) == 0 {
				continue
			}
			rel := filepath.ToSlash(string(raw))
			if isHygieneScannable(rel) {
				files = append(files, rel)
			}
		}
		slices.Sort(files)
		return files, nil
	}

	ignoredDirs := map[string]bool{
		".git":         true,
		".cache":       true,
		"node_modules": true,
		".venv":        true,
		"__pycache__":  true,
	}
	var files []string
	walkErr := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if path != root && ignoredDirs[d.Name()] {
				return filepath.SkipDir
			}
			return nil
		}
		rel, relErr := filepath.Rel(root, path)
		if relErr != nil {
			return relErr
		}
		rel = filepath.ToSlash(rel)
		if isHygieneScannable(rel) {
			files = append(files, rel)
		}
		return nil
	})
	if walkErr != nil {
		return nil, walkErr
	}
	slices.Sort(files)
	return files, nil
}

func isHygieneScannable(rel string) bool {
	if rel == "go.mod" || rel == "go.sum" {
		return false
	}
	if strings.HasPrefix(rel, "scripts/") {
		return true
	}
	ext := strings.ToLower(filepath.Ext(rel))
	switch ext {
	case ".go", ".md", ".sh", ".yml", ".yaml", ".json":
		return true
	default:
		return false
	}
}

// maskSelfModuleImports masks only the quoted import path literals in Go import specs
// that belong to the repository's current go.mod module path. Comments, non-import
// literals, and imports of any other module remain intact and are fully scanned.
func maskSelfModuleImports(rel string, src []byte, modPath string) ([]byte, error) {
	if modPath == "" || !strings.HasSuffix(rel, ".go") {
		return src, nil
	}
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, rel, src, parser.ImportsOnly)
	if err != nil {
		return src, err
	}
	masked := make([]byte, len(src))
	copy(masked, src)

	for _, spec := range file.Imports {
		if spec.Path == nil {
			continue
		}
		impPath, err := strconv.Unquote(spec.Path.Value)
		if err != nil {
			continue
		}
		if impPath != modPath && !strings.HasPrefix(impPath, modPath+"/") {
			continue
		}
		start := fset.Position(spec.Path.Pos()).Offset
		end := fset.Position(spec.Path.End()).Offset
		if start < 0 || end > len(masked) || start >= end {
			continue
		}
		for i := start; i < end; i++ {
			if masked[i] != '\n' && masked[i] != '\r' {
				masked[i] = ' '
			}
		}
	}
	return masked, nil
}

func scanOSSHygieneContent(root string, rules []hygieneRule) ([]hygieneFinding, error) {
	modPath, err := readGoModulePath(root)
	if err != nil {
		return nil, err
	}
	files, err := listHygieneTargetFiles(root)
	if err != nil {
		return nil, err
	}

	var findings []hygieneFinding
	for _, rel := range files {
		full := filepath.Join(root, filepath.FromSlash(rel))
		raw, readErr := os.ReadFile(full)
		if readErr != nil {
			return nil, fmt.Errorf("read %s: %w", rel, readErr)
		}
		scannable, parseErr := maskSelfModuleImports(rel, raw, modPath)
		if parseErr != nil {
			findings = append(findings, hygieneFinding{
				path:   rel,
				line:   1,
				rule:   "go-parse-error",
				detail: fmt.Sprintf("failed to parse Go imports: %v", parseErr),
			})
		}
		text := string(scannable)
		lowerText := strings.ToLower(text)
		var matchedRules []hygieneRule
		for _, rule := range rules {
			if rule.needle == "" || strings.Contains(lowerText, rule.needle) {
				matchedRules = append(matchedRules, rule)
			}
		}
		if len(matchedRules) == 0 {
			continue
		}
		lines := strings.Split(text, "\n")
		for idx, line := range lines {
			for _, rule := range matchedRules {
				if match := rule.pattern.FindString(line); match != "" {
					findings = append(findings, hygieneFinding{
						path:   rel,
						line:   idx + 1,
						rule:   rule.name,
						detail: fmt.Sprintf("matched forbidden pattern %q", match),
					})
				}
			}
		}
	}
	return findings, nil
}

func hasApacheHeader(text string) bool {
	lines := strings.Split(text, "\n")
	limit := 25
	if len(lines) < limit {
		limit = len(lines)
	}
	head := strings.Join(lines[:limit], "\n")
	return strings.Contains(head, "Copyright 2026 Google LLC") &&
		strings.Contains(head, "Licensed under the Apache License, Version 2.0") &&
		strings.Contains(head, "http://www.apache.org/licenses/LICENSE-2.0")
}

func checkApacheHeaders(root string, requiredFiles []string) ([]hygieneFinding, error) {
	files, err := listHygieneTargetFiles(root)
	if err != nil {
		return nil, err
	}
	targetSet := make(map[string]bool, len(requiredFiles))
	for _, req := range requiredFiles {
		targetSet[req] = true
	}
	for _, rel := range files {
		if strings.HasPrefix(rel, "scripts/") {
			targetSet[rel] = true
		}
		if strings.HasPrefix(rel, ".github/workflows/") &&
			(strings.HasSuffix(rel, ".yml") || strings.HasSuffix(rel, ".yaml")) {
			targetSet[rel] = true
		}
	}

	targets := make([]string, 0, len(targetSet))
	for rel := range targetSet {
		targets = append(targets, rel)
	}
	slices.Sort(targets)

	var findings []hygieneFinding
	for _, rel := range targets {
		full := filepath.Join(root, filepath.FromSlash(rel))
		raw, readErr := os.ReadFile(full)
		if readErr != nil {
			findings = append(findings, hygieneFinding{
				path:   rel,
				line:   1,
				rule:   "missing-header-target",
				detail: fmt.Sprintf("cannot read file: %v", readErr),
			})
			continue
		}
		text := string(raw)
		if !hasApacheHeader(text) {
			findings = append(findings, hygieneFinding{
				path:   rel,
				line:   1,
				rule:   "missing-apache-header",
				detail: "missing Google LLC Apache 2.0 license header in first 25 lines",
			})
		}
		lines := strings.Split(text, "\n")
		if strings.HasPrefix(rel, "scripts/") {
			if len(lines) == 0 || !strings.HasPrefix(lines[0], "#!") {
				findings = append(findings, hygieneFinding{
					path:   rel,
					line:   1,
					rule:   "missing-shebang",
					detail: "script must keep #! shebang on line 1",
				})
			}
		}
		if rel == "scripts/agent-refactor" {
			if len(lines) < 2 || !strings.Contains(lines[1], "AGENT_UNIT:") {
				findings = append(findings, hygieneFinding{
					path:   rel,
					line:   2,
					rule:   "missing-agent-unit",
					detail: "scripts/agent-refactor must preserve AGENT_UNIT: on line 2",
				})
			}
		}
	}
	return findings, nil
}

// AC1: Apache 2.0 headers present on scripts and CI workflow, preserving shebangs
// and AGENT_UNIT: on line 2 of scripts/agent-refactor.
func TestOSSHygieneApacheHeaders(t *testing.T) {
	root := resolveModuleRoot(t)
	required := []string{
		"scripts/agent-refactor",
		"scripts/check.sh",
		"scripts/wave_check.sh",
	}
	if _, err := os.Stat(filepath.Join(root, ".github/workflows/ci.yml")); err == nil {
		required = append(required, ".github/workflows/ci.yml")
	}
	findings, err := checkApacheHeaders(root, required)
	if err != nil {
		t.Fatalf("checkApacheHeaders failed: %v", err)
	}
	for _, f := range findings {
		t.Errorf("Apache header violation: %s", f.String())
	}
}

// AC2: Zero internal-only domain/host references, employee emails, personal handles,
// internal codenames, or private project names in tracked docs, scripts, workflows,
// or Go source/tests (excluding go.mod/go.sum and current go.mod self-module imports).
func TestOSSHygieneNoInternalReferences(t *testing.T) {
	root := resolveModuleRoot(t)
	findings, err := scanOSSHygieneContent(root, ossHygieneRules())
	if err != nil {
		t.Fatalf("scanOSSHygieneContent failed: %v", err)
	}
	for _, f := range findings {
		t.Errorf("OSS hygiene leak finding: %s", f.String())
	}
}

// AC3: Verify the hygiene scanner catches injected leaks and missing headers while
// allowing current go.mod self-module imports and public github.com / github.example.com examples.
func TestOSSHygieneScannerBehavior(t *testing.T) {
	rules := ossHygieneRules()
	selfMod := "depot." + "code." + "corp" + ".goog/personal/" + "joe" + "shirey-demo"
	otherInternalMod := "depot." + "code." + "corp" + ".goog/other/private-lib"

	t.Run("clean fixture with self-module import and valid headers passes", func(t *testing.T) {
		dir := t.TempDir()
		writeFixtureFile(t, dir, "go.mod", "module "+selfMod+"\n\ngo 1.23\n")
		writeFixtureFile(t, dir, "internal/pkg/sample.go", strings.Join([]string{
			"package pkg",
			"",
			"import (",
			"\t\"fmt\"",
			"\t\"" + selfMod + "/internal/model\"",
			")",
			"",
			"func Example() { fmt.Println(model.Name) }",
			"",
		}, "\n"))
		writeFixtureFile(t, dir, "README.md", strings.Join([]string{
			"# Demo",
			"",
			"Use with https://github.com/GoogleCloudLabs/swarm-coordinator or https://github.example.com/org/repo.",
			"",
		}, "\n"))
		writeFixtureFile(t, dir, "scripts/agent-refactor", strings.Join([]string{
			"#!/usr/bin/env sh",
			"# AGENT_UNIT: Launcher shim.",
			"# Copyright 2026 Google LLC",
			"#",
			"# Licensed under the Apache License, Version 2.0 (the \"License\");",
			"# you may not use this file except in compliance with the License.",
			"# You may obtain a copy of the License at",
			"#",
			"#     http://www.apache.org/licenses/LICENSE-2.0",
			"set -eu",
			"",
		}, "\n"))
		writeFixtureFile(t, dir, ".github/workflows/ci.yml", strings.Join([]string{
			"# Copyright 2026 Google LLC",
			"#",
			"# Licensed under the Apache License, Version 2.0 (the \"License\");",
			"# you may not use this file except in compliance with the License.",
			"# You may obtain a copy of the License at",
			"#",
			"#     http://www.apache.org/licenses/LICENSE-2.0",
			"name: CI",
			"",
		}, "\n"))

		contentFindings, err := scanOSSHygieneContent(dir, rules)
		if err != nil {
			t.Fatalf("scanOSSHygieneContent clean fixture: %v", err)
		}
		if len(contentFindings) != 0 {
			t.Errorf("clean fixture produced unexpected content findings: %v", contentFindings)
		}
		headerFindings, err := checkApacheHeaders(dir, []string{"scripts/agent-refactor", ".github/workflows/ci.yml"})
		if err != nil {
			t.Fatalf("checkApacheHeaders clean fixture: %v", err)
		}
		if len(headerFindings) != 0 {
			t.Errorf("clean fixture produced unexpected header findings: %v", headerFindings)
		}
	})

	t.Run("dirty fixture catches leaks, non-import comments, foreign internal imports, and header defects", func(t *testing.T) {
		dir := t.TempDir()
		writeFixtureFile(t, dir, "go.mod", "module "+selfMod+"\n\ngo 1.23\n")
		writeFixtureFile(t, dir, "internal/pkg/leaky.go", strings.Join([]string{
			"package pkg",
			"",
			"import (",
			"\t\"" + selfMod + "/internal/model\" // mentions " + "jet" + "ski",
			"\t\"" + otherInternalMod + "\"",
			")",
			"",
			"const leak = \"https://host." + "google" + "plex.com\"",
			"",
		}, "\n"))
		writeFixtureFile(t, dir, "README.md", strings.Join([]string{
			"Contact owner" + "@google" + ".com about " + "model" + "rec_v2 on box.c." + "googlers" + ".com.",
			"",
		}, "\n"))
		writeFixtureFile(t, dir, "scripts/agent-refactor", "#!/usr/bin/env sh\n# missing headers\nset -eu\n")
		writeFixtureFile(t, dir, ".github/workflows/ci.yml", "name: CI\n")

		contentFindings, err := scanOSSHygieneContent(dir, rules)
		if err != nil {
			t.Fatalf("scanOSSHygieneContent dirty fixture: %v", err)
		}
		gotRules := make(map[string]bool, len(contentFindings))
		for _, f := range contentFindings {
			gotRules[f.rule] = true
		}
		wantRules := []string{
			"internal-codename",
			"internal-corp-domain",
			"internal-campus-domain",
			"employee-email",
			"private-project-name",
			"internal-workstation-domain",
		}
		for _, want := range wantRules {
			if !gotRules[want] {
				t.Errorf("dirty fixture missed expected rule %q; findings=%v", want, contentFindings)
			}
		}

		headerFindings, err := checkApacheHeaders(dir, []string{"scripts/agent-refactor", ".github/workflows/ci.yml"})
		if err != nil {
			t.Fatalf("checkApacheHeaders dirty fixture: %v", err)
		}
		gotHeaderRules := make(map[string]bool, len(headerFindings))
		for _, f := range headerFindings {
			gotHeaderRules[f.path+":"+f.rule] = true
		}
		for _, want := range []string{
			"scripts/agent-refactor:missing-apache-header",
			"scripts/agent-refactor:missing-agent-unit",
			".github/workflows/ci.yml:missing-apache-header",
		} {
			if !gotHeaderRules[want] {
				t.Errorf("dirty fixture missed header finding %q; findings=%v", want, headerFindings)
			}
		}
	})
}

// AC4: Public documentation hygiene and pure Go 1.23 stdlib go.mod preservation.
func TestOSSHygienePublicDocs(t *testing.T) {
	root := resolveModuleRoot(t)

	for _, docRel := range []string{"README.md", "PRD.md", "AGENTS.md", "skills/agent-refactor/SKILL.md"} {
		docPath := filepath.Join(root, filepath.FromSlash(docRel))
		if docRel == "skills/agent-refactor/SKILL.md" {
			if _, statErr := os.Stat(docPath); statErr != nil {
				docPath = filepath.Join(root, "..", "..", filepath.FromSlash(docRel))
			}
		}
		data, err := os.ReadFile(docPath)
		if err != nil {
			t.Fatalf("read %s: %v", docRel, err)
		}
		if strings.TrimSpace(string(data)) == "" {
			t.Errorf("%s must not be empty", docRel)
		}
	}

	readmeBytes, err := os.ReadFile(filepath.Join(root, "README.md"))
	if err != nil {
		t.Fatalf("read README.md: %v", err)
	}
	readme := string(readmeBytes)
	if strings.Contains(readme, "## Planned Commands") {
		t.Errorf("README.md still has stale '## Planned Commands' heading; update to reflect implemented commands")
	}
	for _, want := range []string{
		"## Commands",
		"Antigravity",
		"scripts/agent-refactor",
		"scan",
		"plan",
		"emit",
		"ratchet-check",
		"Apache 2.0",
	} {
		if !strings.Contains(readme, want) {
			t.Errorf("README.md missing expected public documentation section/term %q", want)
		}
	}

	goModBytes, err := os.ReadFile(filepath.Join(root, "go.mod"))
	if err != nil {
		t.Fatalf("read go.mod: %v", err)
	}
	goMod := string(goModBytes)
	if !strings.Contains(goMod, "module ") {
		t.Errorf("go.mod missing module directive")
	}
	if !strings.Contains(goMod, "go 1.23") {
		t.Errorf("go.mod missing go 1.23 directive")
	}
	for _, rawLine := range strings.Split(goMod, "\n") {
		trimmed := strings.TrimSpace(rawLine)
		if strings.HasPrefix(trimmed, "require ") || trimmed == "require (" {
			t.Errorf("go.mod must stay pure Go 1.23 stdlib with zero external dependencies, found: %q", trimmed)
		}
	}
}
