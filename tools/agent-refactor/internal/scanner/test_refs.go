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

// AGENT_UNIT: Scans tracked test files for literal path and Python monkeypatch references to monolith hotspots.
package scanner

import (
	"bytes"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
)

var importOrRequireRe = regexp.MustCompile(`^(?:import(?:\s|["'{*(])|from\s+\S+\s+import\b|export\b.*\bfrom\b|\}\s*from\b)|(?:^|[\s=(])(?:require|import)\(`)

type hotspotRefMatcher struct {
	key, fullPath, parentBase string
	joinRe, rootRe            *regexp.Regexp
}

// FindTestFileRefs scans tracked test files under repoRoot for literal path and Python monkeypatch references to each hotspot.
func FindTestFileRefs(repoRoot string, files []model.FileMetrics, hotspotPaths []string) map[string][]string {
	out := make(map[string][]string)
	if strings.TrimSpace(repoRoot) == "" || len(files) == 0 || len(hotspotPaths) == 0 {
		return out
	}
	matchers, pyMatchers, seenTests := buildHotspotMatchers(hotspotPaths), buildPyModMatchers(hotspotPaths), make(map[string]bool, len(files))
	for _, f := range files {
		rel := path.Clean(filepath.ToSlash(strings.TrimSpace(f.RelPath)))
		if !f.IsTest || rel == "" || rel == "." || seenTests[rel] || len(matchers) == 0 {
			continue
		}
		seenTests[rel] = true
		data, err := os.ReadFile(filepath.Join(repoRoot, filepath.FromSlash(rel)))
		if err != nil || len(data) == 0 || bytes.IndexByte(data[:min(len(data), binarySniffBytes)], 0) >= 0 {
			continue
		}
		if filtered := filterTestSource(data); filtered != "" {
			for _, m := range matchers {
				if m.matches(filtered) {
					out[m.key] = append(out[m.key], rel)
				}
			}
		}
		appendPyTestRefs(out, rel, f.Language, data, pyMatchers)
	}
	for k, refs := range out {
		slices.Sort(refs)
		out[k] = slices.Compact(refs)
	}
	return out
}

func buildHotspotMatchers(hotspotPaths []string) []hotspotRefMatcher {
	seen, matchers := make(map[string]bool, len(hotspotPaths)), make([]hotspotRefMatcher, 0, len(hotspotPaths))
	const q = "[\"'`]"
	for _, raw := range hotspotPaths {
		clean := path.Clean(filepath.ToSlash(strings.TrimSpace(raw)))
		if clean == "" || clean == "." || seen[clean] {
			continue
		}
		seen[clean] = true
		dir, base := path.Dir(clean), path.Base(clean)
		m := hotspotRefMatcher{key: clean, fullPath: clean}
		if dir != "." && dir != "/" {
			parent := path.Base(dir)
			m.parentBase = parent + "/" + base
			m.joinRe = regexp.MustCompile(q + regexp.QuoteMeta(parent) + q + `\s*(?:/|,)\s*` + q + regexp.QuoteMeta(base) + q)
		} else {
			m.rootRe = regexp.MustCompile(q + `(?:\./)?` + regexp.QuoteMeta(base) + q)
		}
		matchers = append(matchers, m)
	}
	return matchers
}

func (m hotspotRefMatcher) matches(text string) bool {
	if m.rootRe != nil {
		return m.rootRe.MatchString(text)
	}
	return hasBoundedPathToken(text, m.fullPath) || hasBoundedPathToken(text, m.parentBase) || (m.joinRe != nil && m.joinRe.MatchString(text))
}

func hasBoundedPathToken(text, token string) bool {
	for offset := 0; token != "" && offset < len(text); {
		idx := strings.Index(text[offset:], token)
		if idx < 0 {
			return false
		}
		start, end := offset+idx, offset+idx+len(token)
		if (start == 0 || !isPathIdentChar(text[start-1])) && (end == len(text) || !isPathIdentChar(text[end])) {
			return true
		}
		offset = start + 1
	}
	return false
}

func isPathIdentChar(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') || b == '_' || b == '-' || b == '.'
}

func filterTestSource(data []byte) string {
	lines := strings.Split(string(data), "\n")
	kept := make([]string, 0, len(lines))
	inBlock, inGoImport := false, false
	for _, rawLine := range lines {
		line := strings.TrimSpace(rawLine)
		if inBlock {
			if end := strings.Index(line, "*/"); end >= 0 {
				inBlock, line = false, strings.TrimSpace(line[end+2:])
			} else {
				continue
			}
		}
		if inGoImport {
			if strings.HasPrefix(line, ")") {
				inGoImport = false
			}
			continue
		}
		if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, "//") || strings.HasPrefix(line, "*") {
			continue
		}
		if strings.HasPrefix(line, "/*") {
			if end := strings.Index(line[2:], "*/"); end >= 0 {
				if line = strings.TrimSpace(line[end+4:]); line == "" {
					continue
				}
			} else {
				inBlock = true
				continue
			}
		}
		if strings.HasPrefix(line, "import (") || line == "import(" {
			inGoImport = !strings.Contains(line, ")")
			continue
		}
		if !importOrRequireRe.MatchString(line) {
			kept = append(kept, line)
		}
	}
	return strings.Join(kept, "\n")
}
