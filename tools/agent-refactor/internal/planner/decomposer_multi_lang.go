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

// AGENT_UNIT: Multi-language oversized leaf subfolder/subpackage/capsule splitting and giant React TSX Phase 3 guidance.
package planner

import (
	"cmp"
	"fmt"
	"path"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
)

const giantTSXMinLines = 500

func decomposerSupportsSubfolder(p decomposerLangProfile) bool {
	return p.kind == "python" || p.kind == "ts" || p.kind == "go" || p.kind == "swift"
}

func decomposerSwiftTarget(cleanTarget string) (string, string) {
	segs := strings.Split(cleanTarget, "/")
	for i := 0; i+2 < len(segs); i++ {
		if segs[i] == "Sources" && segs[i+1] != "" {
			return strings.Join(segs[:i], "/"), segs[i+1]
		}
	}
	if len(segs) >= 2 && segs[0] != "" && segs[0] != "." && segs[0] != "Sources" {
		return "", segs[0]
	}
	return "", "App"
}

func decomposerSubfolderPaths(cleanTarget, cand string, p decomposerLangProfile, useTestsUnit bool) ([]string, []string) {
	dir, stem := path.Dir(cleanTarget), decomposerStem(cleanTarget)
	stemSnake := cmp.Or(decomposerSnake(stem), "module")
	if p.kind == "python" {
		subBase := decomposerFormatPath(cleanTarget, "%s_%s", false, cand)
		subDir, subInit := subBase+"/", subBase+"/__init__.py"
		src, tst := decomposerFormatPath(cleanTarget, p.leafFmt, p.pascal, cand), decomposerFormatPath(cleanTarget, p.tstFmt, p.pascal, cand)
		if useTestsUnit {
			tst = fmt.Sprintf("tests/unit/test_%s_%s.py", stem, cand)
		}
		files, keys := []string{subDir, subInit, tst}, []string{subBase, subDir, subInit, src, tst}
		return files, keys
	}
	var subBase, tst string
	switch p.kind {
	case "ts":
		subBase = decomposerJoinDir(dir, path.Join(stemSnake, cand))
		tst = path.Join(subBase, cand+".test"+p.ext)
	case "go":
		subBase = decomposerJoinDir(dir, fmt.Sprintf("%s_%s", stemSnake, cand))
		tst = path.Join(subBase, cand+"_test.go")
	case "swift":
		pkgPrefix, targetName := decomposerSwiftTarget(cleanTarget)
		unitName := cmp.Or(decomposerPascal(stem), "Module") + cmp.Or(decomposerPascal(cand), "Unit")
		subBase = decomposerJoinDir(pkgPrefix, path.Join("Sources", targetName, "Units", unitName))
		tst = decomposerJoinDir(pkgPrefix, path.Join("Tests", targetName+"Tests", unitName+"Tests.swift"))
	default:
		return nil, nil
	}
	subDir := subBase + "/"
	files, keys := []string{subDir, tst}, []string{subBase, subDir, tst}
	return files, keys
}

func decomposerKeysConflict(cleanTarget string, keys []string, used map[string]bool) bool {
	for _, k := range keys {
		if k == cleanTarget || used[k] {
			return true
		}
	}
	return false
}

func decomposerBuildLeafTicket(p2ID, p1ID, target string, leaf decomposerLeaf, p decomposerLangProfile, maxUnitLines int, useTestsUnit bool, used map[string]bool) model.RefactorTicket {
	isSub := decomposerSupportsSubfolder(p) && leaf.estLines > maxUnitLines
	lf := decomposerLeafFiles(target, leaf.slug, p, isSub, useTestsUnit, used)
	title, ac := decomposerLeafTitleAndAC(target, leaf.slug, lf, p, maxUnitLines, isSub)
	body := decomposerLeafBody(target, leaf, lf[0], p, maxUnitLines, isSub)
	return decomposerTicket(p2ID, 2, "parallel-leaf-extraction", target, lf, []string{p1ID}, title, ac, body)
}

func decomposerLeafTitleAndAC(target, slug string, lf []string, p decomposerLangProfile, maxUnitLines int, isSub bool) (string, []string) {
	testPath := lf[len(lf)-1]
	title := fmt.Sprintf("Extract %s leaf module from %s", slug, target)
	firstAC := fmt.Sprintf("Extract `%s` leaf into `%s` (<= %d lines)", slug, lf[0], maxUnitLines)
	regAC := fmt.Sprintf("Register via %s with tests in `%s`", p.seamName, testPath)
	if isSub {
		switch p.kind {
		case "python":
			title = fmt.Sprintf("Extract %s leaf subpackage from %s", slug, target)
			firstAC = fmt.Sprintf("Extract `%s` leaf into disjoint Python subpackage `%s` (`%s` + <= %dL helper modules; every `.py` file <= %d lines)", slug, lf[0], lf[1], maxUnitLines, maxUnitLines)
		case "ts":
			title = fmt.Sprintf("Extract %s leaf subfolder from %s", slug, target)
			firstAC = fmt.Sprintf("Extract `%s` leaf into disjoint subfolder `%s` with <= %dL helper/component modules (every `%s` file <= %d lines; zero barrel `index.ts`/`index.tsx` files)", slug, lf[0], maxUnitLines, p.ext, maxUnitLines)
			regAC = fmt.Sprintf("Register via %s with colocated tests in `%s`", p.seamName, testPath)
		case "go":
			title = fmt.Sprintf("Extract %s leaf subpackage from %s", slug, target)
			firstAC = fmt.Sprintf("Extract `%s` leaf into disjoint Go subpackage directory `%s` with <= %dL `.go` files (every non-test `.go` file <= %d lines)", slug, lf[0], maxUnitLines, maxUnitLines)
		case "swift":
			title = fmt.Sprintf("Extract %s leaf capsule folder from %s", slug, target)
			firstAC = fmt.Sprintf("Extract `%s` leaf into disjoint Swift capsule folder `%s` with <= %dL `.swift` files (every `.swift` file <= %d lines; zero `.md` files inside `Sources/`)", slug, lf[0], maxUnitLines, maxUnitLines)
		}
	}
	ac := []string{firstAC, regAC}
	return title, ac
}

func decomposerLeafBody(target string, leaf decomposerLeaf, srcFile string, p decomposerLangProfile, maxUnitLines int, isSubpkg bool) string {
	est := fmt.Sprintf("~%dL est", leaf.estLines)
	if leaf.startLine > 0 && leaf.endLine >= leaf.startLine {
		est = fmt.Sprintf("L%d-L%d (~%dL est)", leaf.startLine, leaf.endLine, leaf.estLines)
	}
	lead := fmt.Sprintf("Phase 2 leaf extraction from `%s` into `%s` (<= %d lines, %s).", target, srcFile, maxUnitLines, est)
	if isSubpkg {
		switch p.kind {
		case "python":
			lead = fmt.Sprintf("Phase 2 subpackage leaf extraction from `%s` into `%s` (disjoint subpackage with `__init__.py` + <= %dL helper modules; every `.py` file <= %d lines, %s).", target, srcFile, maxUnitLines, maxUnitLines, est)
		case "ts":
			lead = fmt.Sprintf("Phase 2 subfolder leaf extraction from `%s` into `%s` (disjoint subfolder with <= %dL helper/component modules; every `%s` file <= %d lines, zero barrel `index.ts`/`index.tsx` files, %s).", target, srcFile, maxUnitLines, p.ext, maxUnitLines, est)
		case "go":
			lead = fmt.Sprintf("Phase 2 subpackage leaf extraction from `%s` into `%s` (disjoint Go subpackage directory with <= %dL `.go` files; every non-test `.go` file <= %d lines, %s).", target, srcFile, maxUnitLines, maxUnitLines, est)
		case "swift":
			lead = fmt.Sprintf("Phase 2 capsule folder leaf extraction from `%s` into `%s` (disjoint Swift capsule folder with <= %dL `.swift` files; every `.swift` file <= %d lines, zero `.md` files inside `Sources/`, %s).", target, srcFile, maxUnitLines, maxUnitLines, est)
		}
	}
	parts := []string{lead}
	if len(leaf.symbols) > 0 {
		parts = append(parts, "Symbols: "+strings.Join(leaf.symbols, ", ")+".")
	}
	if len(leaf.routes) > 0 {
		parts = append(parts, "Routes: "+strings.Join(leaf.routes, ", ")+".")
	}
	return strings.Join(append(parts, "Register via "+p.seamName+"."), " ")
}

func decomposerApplyPhase3Guidance(target string, lines, maxUnitLines int, ac []string, body string) ([]string, string) {
	ac = append(ac, fmt.Sprintf("Verify facade export parity for `%s` using superset compatibility (legacy public exports are a subset of current `__all__` / barrel exports, e.g. `legacy <= current`, NEVER exact-set `==` equality) so future features that auto-register new public exports do not break the parity test", target))
	body += " Export parity: assert superset compatibility (legacy public exports are a subset of current `__all__` / barrel exports, NEVER exact-set `==` equality) so future features that auto-register new public exports do not break the old refactor parity test."
	clean := path.Clean(target)
	if lines <= giantTSXMinLines || !strings.EqualFold(path.Ext(clean), ".tsx") {
		return ac, body
	}
	baseDir := decomposerJoinDir(path.Dir(clean), cmp.Or(decomposerSnake(decomposerStem(clean)), "component")) + "/"
	acItem := fmt.Sprintf("Extract monolithic JSX sections and state hooks from `%s` into cohesive <= %dL modules under `%s` (`hooks/`, `sections/`, `components/`, zero barrel `index.ts`/`index.tsx` files) while keeping `%s` as a <= %dL public facade", target, maxUnitLines, baseDir, target, maxUnitLines)
	bodyNote := fmt.Sprintf(" Giant React/TSX component (>500L): extract monolithic JSX sections and state hooks into cohesive <= %dL modules under `%s` (`hooks/`, `sections/`, `components/`, zero barrel `index.ts`/`index.tsx` files) while keeping `%s` as a <= %dL public facade.", maxUnitLines, baseDir, target, maxUnitLines)
	return append(ac, acItem), body + bodyNote
}
