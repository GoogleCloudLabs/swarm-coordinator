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

// AGENT_UNIT: Auto-registered Swift language analyzer plugin implementing model.Analyzer.
package analyzers

import (
	"regexp"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/registry"
)

func init() {
	registry.RegisterAnalyzer(SwiftAnalyzer{})
}

// SwiftAnalyzer analyzes Swift source files using pure Go 1.23 stdlib scanning.
type SwiftAnalyzer struct{}

// Language returns the canonical language identifier for Swift.
func (SwiftAnalyzer) Language() string { return "swift" }

// Extensions returns file extensions handled by SwiftAnalyzer.
func (SwiftAnalyzer) Extensions() []string { return []string{".swift"} }

var (
	swiftImportRe = regexp.MustCompile(`^(?:@[A-Za-z_][A-Za-z0-9_]*(?:\([^)]*\))?\s+)*(?:(?:public|internal|package|fileprivate|private)\s+)?import\s+(?:(?:typealias|struct|class|enum|protocol|let|var|func)\s+)?([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)\b`)
	swiftDeclRe   = regexp.MustCompile(`^(?:@[A-Za-z_][A-Za-z0-9_]*(?:\([^)]*\))?\s+)*((?:(?:public|open|internal|fileprivate|private|package|final|indirect|nonisolated|distributed|convenience|required|override|mutating|nonmutating|async|static)\s+)*)(struct|class|enum|protocol|actor|extension|func)\s+(?:` + "`([^`]+)`" + `|([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*))`)
	swiftPublicRe = regexp.MustCompile(`\b(?:public|open)\b`)
	swiftAutoRe   = []*regexp.Regexp{
		regexp.MustCompile(`(?i)\b[A-Za-z0-9_]*Registry(?:\.[A-Za-z0-9_]+)*\.register\s*\(`),
		regexp.MustCompile(`\bregister(?:Plugin|Analyzer|Emitter|Command|Handler|Module)\s*\(`),
		regexp.MustCompile(`\bstatic\s+func\s+register\s*\(`),
		regexp.MustCompile(`\b(?:struct|class|enum|actor|extension)\s+[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*(?:<[^>]*>)?\s*:[^{;]*\b(?:[A-Za-z0-9_]*Plugin|Registrable|AutoRegister[A-Za-z0-9_]*)\b`),
	}
	swiftClusterRules = []struct {
		hint     string
		suffixes []string
	}{
		{"ui", []string{"ViewController", "ViewModel", "View", "Screen", "Widget"}},
		{"routing", []string{"Router", "Route", "Coordinator", "Navigator"}},
		{"service", []string{"Service", "Client", "Store", "Repository", "Manager", "Cache", "Provider"}},
		{"plugin", []string{"Plugin", "Registry", "Analyzer", "Emitter"}},
		{"model", []string{"Model", "State", "Entity", "DTO", "Config", "Event", "Error"}},
		{"handler", []string{"Handler", "Controller"}},
	}
)

type swiftScanState struct {
	depth, parenDepth, activeIdx int
	opened                       bool
}

// Analyze inspects Swift source bytes and extracts structural metadata.
func (SwiftAnalyzer) Analyze(relPath string, src []byte) (model.FileAnalysis, error) {
	res := model.FileAnalysis{RelPath: relPath, Language: "swift", LineCount: swiftCountLines(src)}
	lines := swiftStripToLines(src)
	if len(lines) == 0 {
		return res, nil
	}
	seenImports, seenExports := map[string]struct{}{}, map[string]struct{}{}
	st := swiftScanState{activeIdx: -1}
	for i, line := range lines {
		if st.depth == 0 && st.parenDepth == 0 {
			swiftParseTopLine(strings.TrimSpace(line), i+1, &st, &res, seenImports, seenExports)
		}
		swiftTrackDelims(line, i+1, &st, res.Symbols)
	}
	if st.activeIdx >= 0 && st.opened {
		res.Symbols[st.activeIdx].EndLine = len(lines)
	}
	stripped := strings.Join(lines, "\n")
	for _, re := range swiftAutoRe {
		if re.MatchString(stripped) {
			res.HasAutoRegister = true
			break
		}
	}
	return res, nil
}

func swiftParseTopLine(trimmed string, lineNum int, st *swiftScanState, res *model.FileAnalysis, seenImports, seenExports map[string]struct{}) {
	if trimmed == "" {
		return
	}
	if m := swiftImportRe.FindStringSubmatch(trimmed); m != nil {
		swiftAppendUnique(&res.Imports, seenImports, m[1])
		st.activeIdx, st.opened = -1, false
		return
	}
	m := swiftDeclRe.FindStringSubmatch(trimmed)
	if m == nil {
		return
	}
	mods, kind, name := m[1], m[2], m[3]
	if name == "" {
		name = m[4]
	}
	res.Symbols = append(res.Symbols, model.SymbolInfo{Name: name, Kind: kind, StartLine: lineNum, EndLine: lineNum, ClusterHint: swiftClusterHint(kind, name)})
	st.activeIdx, st.opened = len(res.Symbols)-1, false
	if kind != "extension" && swiftPublicRe.MatchString(mods) {
		swiftAppendUnique(&res.Exports, seenExports, name)
	}
}

func swiftTrackDelims(line string, lineNum int, st *swiftScanState, syms []model.SymbolInfo) {
	for j := 0; j < len(line); j++ {
		switch line[j] {
		case '(':
			st.parenDepth++
		case ')':
			st.parenDepth = max(0, st.parenDepth-1)
		case '{':
			st.depth++
			if st.activeIdx >= 0 && !st.opened && st.parenDepth == 0 {
				st.opened = true
			}
		case '}':
			st.depth = max(0, st.depth-1)
			if st.activeIdx >= 0 && st.opened && st.depth == 0 {
				syms[st.activeIdx].EndLine = lineNum
				st.activeIdx, st.opened = -1, false
			}
		}
	}
}

func swiftAppendUnique(dst *[]string, seen map[string]struct{}, val string) {
	if _, ok := seen[val]; !ok {
		seen[val] = struct{}{}
		*dst = append(*dst, val)
	}
}

func swiftClusterHint(kind, name string) string {
	for _, r := range swiftClusterRules {
		for _, suffix := range r.suffixes {
			if strings.HasSuffix(name, suffix) {
				return r.hint
			}
		}
	}
	if kind == "func" {
		return "func"
	}
	return strings.ToLower(name)
}
