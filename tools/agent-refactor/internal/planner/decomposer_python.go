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

// AGENT_UNIT: Python repo layout detection, subpackage leaf paths, coverage safety, and pkgutil filter guidance.
package planner

import (
	"fmt"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
)

const pyCoverageOmitAC = "Add `omit = [\"*/test_*.py\", \"*_test.py\"]` to `[tool.coverage.run]` in `pyproject.toml` so generated test files do not distort `src/` coverage"

type decomposerPyRepo struct{ useTestsUnit, needsCovOmit bool }

func decomposerDetectPyRepo(report model.ReadinessReport) decomposerPyRepo {
	out := decomposerPyRepo{useTestsUnit: slices.ContainsFunc(report.Files, func(f model.FileMetrics) bool { return decomposerMatchRoot(f.RelPath, "tests/unit") })}
	if root := strings.TrimSpace(report.RepoRoot); root != "" {
		if fi, err := os.Stat(filepath.Join(root, "tests", "unit")); !out.useTestsUnit && err == nil && fi.IsDir() {
			out.useTestsUnit = true
		}
		if data, err := os.ReadFile(filepath.Join(root, "pyproject.toml")); err == nil {
			hasTestpaths, needsCovOmit := decomposerParsePyproject(string(data))
			out.useTestsUnit, out.needsCovOmit = out.useTestsUnit || hasTestpaths, needsCovOmit
		}
	}
	return out
}

func decomposerParsePyproject(content string) (bool, bool) {
	var sec, pendKey, pendVal string
	var hasTestpaths, measuresSrc, omitPre, omitSuf bool
	applyKV := func(s, k, v string) {
		strs := decomposerTOMLStrings(v)
		switch {
		case (s == "tool.pytest.ini_options" || s == "tool.pytest") && k == "testpaths":
			hasTestpaths = hasTestpaths || slices.ContainsFunc(strs, func(x string) bool { return decomposerMatchRoot(x, "tests") })
		case (s == "tool.pytest.ini_options" || s == "tool.pytest") && k == "addopts":
			measuresSrc = measuresSrc || decomposerHasCovSrc(strs)
		case s == "tool.coverage.run" && k == "source":
			measuresSrc = measuresSrc || slices.ContainsFunc(strs, func(x string) bool { return decomposerMatchRoot(x, "src") })
		case s == "tool.coverage.run" && k == "omit":
			omitPre = omitPre || slices.ContainsFunc(strs, func(x string) bool { return strings.TrimSpace(x) == "*/test_*.py" })
			omitSuf = omitSuf || slices.ContainsFunc(strs, func(x string) bool { return strings.TrimSpace(x) == "*_test.py" })
		}
	}
	for _, raw := range strings.Split(content, "\n") {
		stripped, hasClose := decomposerScanTOMLLine(raw)
		if line := strings.TrimSpace(stripped); line == "" {
			continue
		} else if pendKey != "" {
			if pendVal += " " + line; hasClose {
				applyKV(sec, pendKey, pendVal)
				pendKey, pendVal = "", ""
			}
		} else if strings.HasPrefix(line, "[") && strings.HasSuffix(line, "]") {
			sec = strings.ToLower(strings.TrimSpace(line[1 : len(line)-1]))
		} else if k, v, ok := strings.Cut(line, "="); ok {
			key, val := strings.ToLower(strings.TrimSpace(k)), strings.TrimSpace(v)
			if strings.HasPrefix(val, "[") && !hasClose {
				pendKey, pendVal = key, val
			} else {
				applyKV(sec, key, val)
			}
		}
	}
	return hasTestpaths, measuresSrc && !(omitPre && omitSuf)
}

func decomposerHasCovSrc(vals []string) bool {
	return slices.ContainsFunc(vals, func(x string) bool {
		for fs, i := strings.Fields(x), 0; i < len(fs); i++ {
			if fs[i] == "--cov=src" || strings.HasPrefix(fs[i], "--cov=src/") || (fs[i] == "--cov" && i+1 < len(fs) && decomposerMatchRoot(fs[i+1], "src")) {
				return true
			}
		}
		return false
	})
}

func decomposerMatchRoot(raw, root string) bool {
	clean := strings.Trim(path.Clean(strings.TrimSpace(raw)), "/")
	return clean == root || strings.HasPrefix(clean, root+"/")
}

func decomposerScanTOMLLine(line string) (stripped string, hasClose bool) {
	var q byte
	for i := 0; i < len(line); i++ {
		switch c := line[i]; {
		case q != 0 && c == '\\' && q == '"' && i+1 < len(line):
			i++
		case q != 0 && c == q:
			q = 0
		case q == 0 && (c == '"' || c == '\''):
			q = c
		case q == 0 && c == ']':
			hasClose = true
		case q == 0 && c == '#':
			return line[:i], hasClose
		}
	}
	return line, hasClose
}

func decomposerTOMLStrings(val string) []string {
	var out []string
	for i := 0; i < len(val); i++ {
		if q := val[i]; q == '"' || q == '\'' {
			for start, j := i+1, i+1; j < len(val); j++ {
				if val[j] == '\\' && q == '"' && j+1 < len(val) {
					j++
				} else if val[j] == q {
					out, i = append(out, val[start:j]), j
					break
				}
			}
		}
	}
	return out
}

func decomposerPythonCharFile(relPath string, pyRepo decomposerPyRepo, used map[string]bool) string {
	if !pyRepo.useTestsUnit {
		return decomposerFormatPath(relPath, "test_%s_characterization.py", false)
	}
	for stem, n := decomposerStem(relPath), 1; ; n++ {
		cand := fmt.Sprintf("tests/unit/test_%s_characterization_%d.py", stem, n)
		if n == 1 {
			cand = fmt.Sprintf("tests/unit/test_%s_characterization.py", stem)
		}
		if !used[cand] {
			used[cand] = true
			return cand
		}
	}
}

func decomposerPythonPhaseFilter(target string, phase int) (string, string) {
	stem := decomposerStem(target)
	expr := fmt.Sprintf(`name.startswith("%s_") and not name.startswith("test_") and name not in ("%s_contracts", "%s_registry")`, stem, stem, stem)
	if phase == 1 {
		return fmt.Sprintf("Filter pkgutil.iter_modules strictly to non-test %s_* leaf modules/subpackages (`%s`) so auto-discovery never imports sibling routes or test_* files", stem, expr), fmt.Sprintf(" Filter `pkgutil.iter_modules` strictly to non-test `%s_*` leaf modules/subpackages (`%s`) to avoid circular sibling imports and importing `test_*` files in `--no-dev` containers.", stem, expr)
	}
	return fmt.Sprintf("Verify pkgutil.iter_modules filters strictly to non-test %s_* leaf modules/subpackages (`%s`) so auto-discovery skips sibling routes and test_* files", stem, expr), fmt.Sprintf(" Ensure `pkgutil.iter_modules` filters strictly to non-test `%s_*` leaf modules/subpackages (`%s`) so sibling routes and `test_*` files are never imported.", stem, expr)
}
