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

// AGENT_UNIT: Cross-file import index construction and fan-in resolution across Go, JS/TS, and Python modules.
package scanner

import (
	"path"
	"path/filepath"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
)

var knownPyRoots = map[string]bool{"src": true, "backend": true, "dashboard": true, "scripts": true}

type importIndex struct {
	byPath, byStem, byDir, byPyMod, byPySuffix, byPyDirSuf map[string][]int
}

// ComputeImportFanIn populates ImportFanIn across analyzed production files in place.
func ComputeImportFanIn(files []model.FileMetrics) {
	idx := newImportIndex(files)
	for i := range files {
		if files[i].IsTest || files[i].Analysis == nil {
			continue
		}
		seen := make(map[int]struct{})
		for _, raw := range files[i].Analysis.Imports {
			for _, target := range idx.resolve(files[i].RelPath, files[i].Language, raw) {
				if _, dup := seen[target]; target != i && !dup {
					seen[target] = struct{}{}
					files[target].ImportFanIn++
				}
			}
		}
	}
}

func newImportIndex(files []model.FileMetrics) importIndex {
	n := len(files)
	idx := importIndex{
		byPath: make(map[string][]int, n), byStem: make(map[string][]int, n), byDir: make(map[string][]int, n),
		byPyMod: map[string][]int{}, byPySuffix: map[string][]int{}, byPyDirSuf: map[string][]int{},
	}
	for i := range files {
		files[i].ImportFanIn = 0
		if files[i].IsTest {
			continue
		}
		rel := filepath.ToSlash(files[i].RelPath)
		stem, dir := strings.TrimSuffix(rel, path.Ext(rel)), path.Dir(rel)
		idx.byPath[rel] = append(idx.byPath[rel], i)
		idx.byStem[stem] = append(idx.byStem[stem], i)
		if dir != "." {
			idx.byDir[dir] = append(idx.byDir[dir], i)
		}
		if isPythonFile(rel, files[i].Language) {
			idx.indexPythonFile(rel, stem, dir, i)
		}
	}
	return idx
}

func isPythonFile(rel, lang string) bool {
	return lang == "python" || strings.EqualFold(path.Ext(rel), ".py")
}

func (idx *importIndex) indexPythonFile(rel, stem, dir string, fileIdx int) {
	mod := stem
	if path.Base(rel) == "__init__.py" {
		mod = dir
	} else if dir != "." {
		addMultiSegSuffixes(idx.byPyDirSuf, dir, 0, fileIdx)
	}
	if mod != "." {
		idx.byPyMod[mod] = append(idx.byPyMod[mod], fileIdx)
		addMultiSegSuffixes(idx.byPySuffix, mod, 1, fileIdx)
	}
}

func addMultiSegSuffixes(dst map[string][]int, slashPath string, startIdx, fileIdx int) {
	segs := strings.Split(slashPath, "/")
	for k := startIdx; k < len(segs)-1; k++ {
		suf := strings.Join(segs[k:], "/")
		dst[suf] = append(dst[suf], fileIdx)
	}
}

func (idx importIndex) resolve(importer, lang, raw string) []int {
	imp := strings.TrimSpace(raw)
	if imp == "" {
		return nil
	}
	dir := path.Dir(filepath.ToSlash(importer))
	if strings.HasPrefix(imp, "./") || strings.HasPrefix(imp, "../") {
		return idx.lookup(path.Clean(path.Join(dir, imp)))
	}
	if strings.HasPrefix(imp, ".") && !strings.Contains(imp, "/") {
		dots, base := len(imp)-len(strings.TrimLeft(imp, ".")), dir
		for k := 1; k < dots; k++ {
			base = path.Dir(base)
		}
		key := path.Clean(path.Join(base, strings.ReplaceAll(imp[dots:], ".", "/")))
		return firstHit(idx.byPyMod[key], idx.lookup(key))
	}
	if isPythonFile(importer, lang) && !strings.Contains(imp, "/") {
		return idx.resolvePython(dir, imp)
	}
	parts := strings.Split(imp, "/")
	for k := 0; k < len(parts); k++ {
		if hits := idx.lookup(strings.Join(parts[k:], "/")); len(hits) > 0 {
			return hits
		}
	}
	return nil
}

func (idx importIndex) resolvePython(dir, imp string) []int {
	if !strings.Contains(imp, ".") {
		return firstHit(idx.byPyMod[path.Join(dir, imp)], idx.lookupPyAncestors(path.Dir(dir), imp, true), idx.byPyMod[imp], idx.byPyMod[path.Join("src", imp)])
	}
	modPath := strings.ReplaceAll(imp, ".", "/")
	return firstHit(idx.byPyMod[modPath], idx.lookupPyAncestors(dir, modPath, false), idx.byPySuffix[modPath], idx.byPyDirSuf[modPath])
}

func (idx importIndex) lookupPyAncestors(startDir, relMod string, rootsOnly bool) []int {
	for cur := startDir; cur != "." && cur != "/" && cur != ""; cur = path.Dir(cur) {
		if rootsOnly && !knownPyRoots[path.Base(cur)] {
			continue
		}
		if hits := idx.byPyMod[path.Join(cur, relMod)]; len(hits) > 0 {
			return hits
		}
	}
	return nil
}

func (idx importIndex) lookup(key string) []int {
	return firstHit(idx.byPath[key], idx.byStem[key], idx.byDir[key])
}

func firstHit(candidates ...[]int) []int {
	for _, c := range candidates {
		if len(c) > 0 {
			return c
		}
	}
	return nil
}
