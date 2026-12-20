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

// AGENT_UNIT: Initial .agent/graph.json node builder, role classifier, and owning test-file matcher.
package emitters

import (
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
)

type graphRepoContext struct {
	repoRoot, goModule          string
	fileSet, pyRoots, swTargets map[string]bool
	sortedFiles                 []string
}

func resolveGraphRepoRoot(plan model.MigrationPlan) string {
	if r := strings.TrimSpace(plan.RepoRoot); r != "" {
		return r
	}
	return strings.TrimSpace(plan.Readiness.RepoRoot)
}

func buildInitialGraph(plan model.MigrationPlan) SemanticGraph {
	files := slices.Clone(plan.Readiness.Files)
	slices.SortFunc(files, func(a, b model.FileMetrics) int {
		return strings.Compare(filepath.ToSlash(a.RelPath), filepath.ToSlash(b.RelPath))
	})
	repoRoot := resolveGraphRepoRoot(plan)
	ctx := graphRepoContext{
		repoRoot: repoRoot, goModule: readGoModulePath(repoRoot),
		fileSet: make(map[string]bool, len(files)), pyRoots: map[string]bool{}, swTargets: map[string]bool{},
		sortedFiles: make([]string, 0, len(files)),
	}
	for _, fm := range files {
		if rel := filepath.ToSlash(fm.RelPath); rel != "" {
			ctx.fileSet[rel], ctx.sortedFiles = true, append(ctx.sortedFiles, rel)
			if p := strings.Split(rel, "/"); strings.HasSuffix(rel, ".py") && len(p) > 1 {
				ctx.pyRoots[p[0]] = true
				if p[0] == "src" && len(p) > 2 {
					ctx.pyRoots[p[1]] = true
				}
			} else if strings.HasSuffix(rel, ".swift") && len(p) >= 3 && p[0] == "Sources" {
				ctx.swTargets[p[1]] = true
			}
		}
	}
	nodes := make([]GraphNode, 0, len(files))
	for _, fm := range files {
		if rel := filepath.ToSlash(fm.RelPath); rel != "" {
			lines, exp, imp, reg := fm.LineCount, []string{}, []string{}, []string{}
			if a := fm.Analysis; a != nil {
				if lines == 0 {
					lines = a.LineCount
				}
				rawReg := slices.Clone(a.Routes)
				if a.HasAutoRegister {
					rawReg = append(rawReg, "auto-register")
				}
				exp, imp, reg = nonNilSortedUnique(a.Exports), nonNilSortedUnique(filterInternalImports(fm.Language, a.Imports, ctx)), nonNilSortedUnique(rawReg)
			}
			nodes = append(nodes, GraphNode{
				File: rel, AgentUnit: readAgentUnitHeader(ctx.repoRoot, rel), Role: classifyGraphRole(rel, fm.IsTest),
				Lines: lines, Exports: exp, InternalImports: imp, Registrations: reg, TestFile: matchOwningTestFile(rel, fm.IsTest, ctx),
			})
		}
	}
	return SemanticGraph{SchemaVersion: 1, Nodes: nodes}
}

func readAgentUnitHeader(repoRoot, rel string) string {
	clean := filepath.Clean(filepath.FromSlash(rel))
	if repoRoot == "" || strings.HasPrefix(clean, "..") || filepath.IsAbs(clean) {
		return ""
	}
	if raw, err := os.ReadFile(filepath.Join(repoRoot, clean)); err == nil {
		for i, line := range strings.SplitN(string(raw), "\n", 4) {
			if _, after, ok := strings.Cut(line, "AGENT_UNIT:"); i < 3 && ok {
				return strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(after), "*/"))
			}
		}
	}
	return ""
}

func nonNilSortedUnique(items []string) []string {
	if out := sortedUniqueStrings(items); len(out) > 0 {
		return out
	}
	return []string{}
}

func classifyGraphRole(rel string, isTest bool) string {
	low, base := strings.ToLower(rel), strings.ToLower(path.Base(rel))
	switch {
	case isTest:
		return "test"
	case strings.HasPrefix(low, "cmd/") || base == "main.go" || base == "main.py" || base == "main.swift":
		return "entrypoint"
	case strings.HasPrefix(low, "scripts/"):
		return "script"
	}
	for _, r := range [][2]string{{"emitter", "/emitters/"}, {"analyzer", "/analyzers/"}, {"command", "/commands/"}, {"registry", "/registry/"}, {"model", "/model/"}} {
		if strings.Contains("/"+low, r[1]) || strings.Contains(base, r[0]) || (r[0] == "command" && strings.HasSuffix(base, "_cmd.go")) {
			return r[0]
		}
	}
	return "module"
}

func filterInternalImports(lang string, imports []string, ctx graphRepoContext) []string {
	var out []string
	l := strings.ToLower(lang)
	for _, imp := range imports {
		head := strings.SplitN(imp, ".", 2)[0]
		if imp != "" && ((l == "go" && ((ctx.goModule != "" && (imp == ctx.goModule || strings.HasPrefix(imp, ctx.goModule+"/"))) || strings.HasPrefix(imp, "./") || strings.HasPrefix(imp, "../"))) ||
			(l == "python" && (strings.HasPrefix(imp, ".") || ctx.pyRoots[head])) ||
			((l == "typescript" || l == "javascript") && (strings.HasPrefix(imp, "./") || strings.HasPrefix(imp, "../") || strings.HasPrefix(imp, "@/") || strings.HasPrefix(imp, "~/"))) ||
			(l == "swift" && ctx.swTargets[head])) {
			out = append(out, imp)
		}
	}
	return out
}

func matchOwningTestFile(rel string, isTest bool, ctx graphRepoContext) string {
	if isTest {
		return ""
	}
	dir, base := path.Dir(rel), path.Base(rel)
	ext, stem := strings.ToLower(path.Ext(base)), strings.TrimSuffix(base, path.Ext(base))
	cands := map[string][]string{".go": {path.Join(dir, stem+"_test.go")}, ".py": {path.Join(dir, "test_"+stem+".py"), path.Join(dir, stem+"_test.py"), "tests/test_" + stem + ".py", "tests/unit/test_" + stem + ".py"}}[ext]
	if slices.Contains([]string{".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"}, ext) {
		for _, e := range []string{ext, ".ts", ".tsx", ".js", ".jsx"} {
			cands = append(cands, path.Join(dir, stem+".test"+e), path.Join(dir, stem+".spec"+e), path.Join(dir, "__tests__", stem+".test"+e), path.Join(dir, "__tests__", stem+".spec"+e))
		}
	}
	if idx := slices.IndexFunc(cands, func(c string) bool { return ctx.fileSet[c] }); idx >= 0 {
		return cands[idx]
	}
	for _, f := range ctx.sortedFiles {
		if fb := path.Base(f); (ext == ".py" && (fb == "test_"+stem+".py" || fb == stem+"_test.py")) || (ext == ".swift" && fb == stem+"Tests.swift") {
			return f
		}
	}
	return ""
}
