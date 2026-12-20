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

// AGENT_UNIT: Detects Python monkeypatch.setattr and mock.patch module-attribute references in test files.
package scanner

import (
	"path"
	"path/filepath"
	"regexp"
	"strings"
)

type pyModMatcher struct {
	key  string
	mods map[string]bool
}

var (
	pyObjPatchRe = regexp.MustCompile(
		`(?:\bmonkeypatch\.(?:setattr|delattr)|(?:\b(?:unittest\.)?mock\.|\bmocker\.|(?:^|[^.\w]))patch\.object)\s*\(\s*(?:target\s*=\s*)?([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)\s*,`,
	)
	pyStrPatchRe = regexp.MustCompile(
		`(?:\bmonkeypatch\.(?:setattr|delattr)|(?:\b(?:unittest\.)?mock\.|\bmocker\.|(?:^|[^.\w]))patch(?:\.dict)?)\s*\(\s*(?:(?:target|in_dict)\s*=\s*)?["']([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+)["']`,
	)
)

func buildPyModMatchers(hotspotPaths []string) []pyModMatcher {
	seen, matchers := make(map[string]bool, len(hotspotPaths)), make([]pyModMatcher, 0, len(hotspotPaths))
	for _, raw := range hotspotPaths {
		clean := path.Clean(filepath.ToSlash(strings.TrimSpace(raw)))
		if clean == "" || clean == "." || seen[clean] || !isPythonFile(clean, "") {
			continue
		}
		seen[clean] = true
		modSlash := strings.TrimSuffix(clean, path.Ext(clean))
		if path.Base(clean) == "__init__.py" {
			modSlash = path.Dir(clean)
		}
		if modSlash == "" || modSlash == "." || modSlash == "/" {
			continue
		}
		segs := strings.Split(modSlash, "/")
		mods := make(map[string]bool, len(segs))
		if len(segs) == 1 {
			mods[segs[0]] = true
		} else {
			for k := 0; k <= len(segs)-2; k++ {
				mods[strings.Join(segs[k:], ".")] = true
			}
			if len(segs) == 2 && knownPyRoots[segs[0]] {
				mods[segs[1]] = true
			}
		}
		matchers = append(matchers, pyModMatcher{key: clean, mods: mods})
	}
	return matchers
}

func (m pyModMatcher) matchesModule(cand string) bool {
	if m.mods[cand] {
		return true
	}
	if idx := strings.LastIndexByte(cand, '.'); idx > 0 && idx+1 < len(cand) {
		return cand[idx+1] >= 'A' && cand[idx+1] <= 'Z' && m.mods[cand[:idx]]
	}
	return false
}

func (m pyModMatcher) matchesPatchTarget(target string) bool {
	idx := strings.LastIndexByte(target, '.')
	return idx > 0 && m.matchesModule(target[:idx])
}

func appendPyTestRefs(out map[string][]string, rel, lang string, data []byte, matchers []pyModMatcher) {
	if len(matchers) == 0 || !isPythonFile(rel, lang) {
		return
	}
	modAliases := make(map[string][]string)
	var localAliases map[string][]string
	inLocal, localIndent := false, 0
	matched := make(map[string]bool)
	for _, st := range parsePyLogicalStmts(data) {
		isDef := strings.HasPrefix(st.text, "def ") || strings.HasPrefix(st.text, "async def ")
		if isDef {
			if !inLocal || st.indent <= localIndent {
				localAliases, inLocal, localIndent = make(map[string][]string), true, st.indent
			}
		} else if st.indent == 0 && !strings.HasPrefix(st.text, "@") {
			localAliases, inLocal = nil, false
		}
		dst := modAliases
		if inLocal && st.indent > localIndent && localAliases != nil {
			dst = localAliases
		}
		if addPyImports(rel, st.text, dst) {
			continue
		}
		for _, m := range pyObjPatchRe.FindAllStringSubmatch(st.text, -1) {
			for _, cand := range resolvePyAliasExpr(m[1], localAliases, modAliases) {
				markPyMatches(matchers, matched, cand, false)
			}
		}
		for _, m := range pyStrPatchRe.FindAllStringSubmatch(st.text, -1) {
			markPyMatches(matchers, matched, m[1], true)
		}
	}
	for k := range matched {
		out[k] = append(out[k], rel)
	}
}

func markPyMatches(matchers []pyModMatcher, matched map[string]bool, target string, isAttrTarget bool) {
	for _, m := range matchers {
		if !matched[m.key] && ((isAttrTarget && m.matchesPatchTarget(target)) || (!isAttrTarget && m.matchesModule(target))) {
			matched[m.key] = true
		}
	}
}

func resolvePyAliasExpr(expr string, localAliases, modAliases map[string][]string) []string {
	var out []string
	if hits := lookupAlias(expr, localAliases, modAliases); len(hits) > 0 {
		out = append(out, hits...)
	}
	for i := 0; i < len(expr); i++ {
		if expr[i] == '.' {
			for _, base := range lookupAlias(expr[:i], localAliases, modAliases) {
				out = append(out, base+expr[i:])
			}
		}
	}
	return out
}

func lookupAlias(name string, localAliases, modAliases map[string][]string) []string {
	if hits := localAliases[name]; len(hits) > 0 {
		return hits
	}
	return modAliases[name]
}
