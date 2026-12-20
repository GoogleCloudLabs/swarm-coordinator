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

// AGENT_UNIT: Language-specific auto-discovery registry seam profiles and deterministic leaf path naming.
package planner

import (
	"fmt"
	"maps"
	"path"
	"slices"
	"strings"
	"unicode"
)

type decomposerLangProfile struct {
	kind, ext                         string
	seamName, seamDetails             string
	charFmt, contractFmt, registryFmt string
	leafFmt, tstFmt                   string
	pascal, isPython                  bool
}

func decomposerProfileFor(language, relPath string) decomposerLangProfile {
	lang, ext := strings.ToLower(strings.TrimSpace(language)), path.Ext(relPath)
	extLow := strings.ToLower(ext)
	switch {
	case lang == "go" || (lang == "" && extLow == ".go"):
		return decomposerLangProfile{"go", ".go", "Go init() auto-discovery registry", "self-register leaves in init() via a package registry", "%s_characterization_test.go", "%s_contracts.go", "%s_registry.go", "%s_%s.go", "%s_%s_test.go", false, false}
	case lang == "python" || (lang == "" && extLow == ".py"):
		return decomposerLangProfile{"python", ".py", "Python pkgutil + decorator auto-discovery registry", "discover leaf modules via pkgutil.iter_modules and a decorator registry", "test_%s_characterization.py", "%s_contracts.py", "%s_registry.py", "%s_%s.py", "test_%s_%s.py", false, true}
	case lang == "typescript" || lang == "javascript" || (lang == "" && slices.Contains([]string{".ts", ".tsx", ".js", ".jsx"}, extLow)):
		if ext == "" {
			ext = ".ts"
		}
		return decomposerLangProfile{"ts", ext, "TS/JS import.meta.glob auto-discovery registry", "auto-load leaf modules via import.meta.glob registry", "%s.characterization.test" + ext, "%s.contracts" + ext, "%s.registry" + ext, "%s.%s" + ext, "%s.%s.test" + ext, false, false}
	case lang == "swift" || (lang == "" && extLow == ".swift"):
		return decomposerLangProfile{"swift", ".swift", "Swift protocol registry", "register leaf types conforming to a shared Swift protocol registry", "%sCharacterizationTests.swift", "%sContracts.swift", "%sRegistry.swift", "%s%s.swift", "%s%sTests.swift", true, false}
	default:
		if ext == "" {
			ext = ".txt"
		}
		return decomposerLangProfile{"generic", ext, "auto-discovery registry", "register leaf modules via an auto-discovery registry", "%s_characterization_test" + ext, "%s_contracts" + ext, "%s_registry" + ext, "%s_%s" + ext, "%s_%s_test" + ext, false, false}
	}
}

func decomposerStem(relPath string) string {
	base := path.Base(path.Clean(relPath))
	return strings.TrimSuffix(base, path.Ext(base))
}

func decomposerJoinDir(dir, rel string) string {
	if dir == "." || dir == "" {
		return rel
	}
	return path.Join(dir, rel)
}

func decomposerFormatPath(relPath, pattern string, pascal bool, extra ...string) string {
	clean := path.Clean(relPath)
	dir, stem := path.Dir(clean), decomposerStem(clean)
	if pascal {
		stem = decomposerPascal(stem)
	}
	args := make([]any, 1, 1+len(extra))
	args[0] = stem
	for _, s := range extra {
		if pascal {
			s = decomposerPascal(s)
		}
		args = append(args, s)
	}
	return decomposerJoinDir(dir, fmt.Sprintf(pattern, args...))
}

func decomposerLeafFiles(relPath, slug string, p decomposerLangProfile, isSubpkg, useTestsUnit bool, used map[string]bool) []string {
	cleanTarget, stem := path.Clean(relPath), decomposerStem(relPath)
	for attempt := 1; ; attempt++ {
		cand := slug
		if attempt > 1 {
			cand = fmt.Sprintf("%s_%d", slug, attempt)
		}
		if isSubpkg && decomposerSupportsSubfolder(p) {
			files, keys := decomposerSubfolderPaths(cleanTarget, cand, p, useTestsUnit)
			if len(files) == 0 || decomposerKeysConflict(cleanTarget, keys, used) {
				continue
			}
			for _, k := range keys {
				used[k] = true
			}
			return files
		}
		src, tst := decomposerFormatPath(cleanTarget, p.leafFmt, p.pascal, cand), decomposerFormatPath(cleanTarget, p.tstFmt, p.pascal, cand)
		if p.isPython && useTestsUnit {
			tst = fmt.Sprintf("tests/unit/test_%s_%s.py", stem, cand)
		}
		if src == cleanTarget || tst == cleanTarget || used[src] || used[tst] || (p.isPython && used[strings.TrimSuffix(src, ".py")]) {
			continue
		}
		used[src], used[tst] = true, true
		if p.isPython {
			used[strings.TrimSuffix(src, ".py")] = true
		}
		return []string{src, tst}
	}
}

func decomposerSanitizeSlug(raw string) string {
	var b strings.Builder
	prevUnder := true
	for _, r := range strings.ToLower(strings.TrimSpace(raw)) {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			b.WriteRune(r)
			prevUnder = false
		} else if !prevUnder {
			b.WriteByte('_')
			prevUnder = true
		}
	}
	return strings.Trim(b.String(), "_")
}

func decomposerSnake(raw string) string {
	if toks := decomposerSplitTokens(raw); len(toks) > 0 {
		return strings.Join(toks, "_")
	}
	return decomposerSanitizeSlug(raw)
}

func decomposerPascal(raw string) string {
	var b strings.Builder
	for _, part := range decomposerSplitTokens(raw) {
		if runes := []rune(part); len(runes) > 0 {
			b.WriteRune(unicode.ToUpper(runes[0]))
			b.WriteString(string(runes[1:]))
		}
	}
	return b.String()
}

func decomposerIsVersionSeg(seg string) bool {
	return len(seg) >= 2 && seg[0] == 'v' && strings.Trim(seg[1:], "0123456789") == ""
}

func decomposerSortedKeys[V any](m map[string]V) []string {
	return slices.Sorted(maps.Keys(m))
}
