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

// AGENT_UNIT: Auto-registered TypeScript/JavaScript analyzer extracting imports, exports, routes, and auto-register signals.
package analyzers

import (
	"path/filepath"
	"regexp"
	"strings"
	"unicode"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/registry"
)

func init() {
	registry.RegisterAnalyzer(TSAnalyzer{})
}

// TSAnalyzer implements model.Analyzer for TypeScript and JavaScript files.
type TSAnalyzer struct{}

var (
	tsImportRe        = regexp.MustCompile(`(?m)(?:^\s*import\s+(?:(?:type\s+)?[^;'"]+?\s+from\s+)?['"]([^'"]+)['"]|\brequire\s*\(\s*['"]([^'"]+)['"]\s*\))`)
	tsExportDeclRe    = regexp.MustCompile(`^\s*export\s+(?:default\s+)?(?:async\s+|abstract\s+)?(?:function\*?|const|let|var|class|interface|type)\s+([A-Za-z_$][A-Za-z0-9_$]*)`)
	tsExportDefaultRe = regexp.MustCompile(`^\s*export\s+default\b`)
	tsRouteRe         = regexp.MustCompile(`<Route\b[^>]*?\bpath\s*=\s*['"]([^'"]+)['"]|\b[A-Za-z_$][A-Za-z0-9_$]*\.(get|post|put|delete|patch|options|head|all)\s*\(\s*['"](/[^'"]*)['"]`)
	tsAutoRegRe       = regexp.MustCompile(`\b(?:import\.meta\.glob|registerPanel|registerPlugin)\b`)
	tsJSXBodyRe       = regexp.MustCompile(`</[A-Za-z]|<[A-Za-z][^>]*/>`)
)

// Language returns the canonical language identifier.
func (TSAnalyzer) Language() string { return "typescript" }

// Extensions returns the supported TypeScript and JavaScript file extensions.
func (TSAnalyzer) Extensions() []string { return []string{".ts", ".tsx", ".js", ".jsx"} }

// Analyze extracts structural metadata from TypeScript or JavaScript source.
func (TSAnalyzer) Analyze(relPath string, src []byte) (model.FileAnalysis, error) {
	norm := strings.ReplaceAll(strings.ReplaceAll(string(src), "\r\n", "\n"), "\r", "\n")
	lineCount := tsCountLines(norm)
	noComments, codeOnly := tsMaskSource(norm)
	res := model.FileAnalysis{
		RelPath:         relPath,
		Language:        "typescript",
		LineCount:       lineCount,
		Imports:         tsExtractRegex(noComments, codeOnly, tsImportRe),
		Exports:         tsExtractExports(codeOnly),
		Symbols:         tsExtractSymbols(relPath, codeOnly, lineCount),
		Routes:          tsExtractRegex(noComments, codeOnly, tsRouteRe),
		HasAutoRegister: tsAutoRegRe.MatchString(codeOnly),
	}
	return res, nil
}

func tsCountLines(norm string) int {
	if norm == "" {
		return 0
	}
	n := strings.Count(norm, "\n")
	if norm[len(norm)-1] != '\n' {
		n++
	}
	return n
}

func tsAppendUnique(out []string, seen map[string]struct{}, v string) []string {
	if v == "" {
		return out
	}
	if _, dup := seen[v]; !dup {
		seen[v] = struct{}{}
		out = append(out, v)
	}
	return out
}

func tsExtractRegex(noComments, codeOnly string, re *regexp.Regexp) []string {
	matches := re.FindAllStringSubmatchIndex(noComments, -1)
	seen := make(map[string]struct{}, len(matches))
	var out []string
	for _, m := range matches {
		pos := m[0]
		for pos < m[1] && (noComments[pos] == ' ' || noComments[pos] == '\t' || noComments[pos] == '\n') {
			pos++
		}
		if pos >= m[1] || codeOnly[pos] == ' ' {
			continue
		}
		val := ""
		if m[2] >= 0 {
			val = noComments[m[2]:m[3]]
		} else if len(m) >= 8 && m[6] >= 0 {
			val = strings.ToUpper(noComments[m[4]:m[5]]) + " " + noComments[m[6]:m[7]]
		} else if m[4] >= 0 {
			val = noComments[m[4]:m[5]]
		}
		out = tsAppendUnique(out, seen, val)
	}
	return out
}

func tsExtractExports(codeOnly string) []string {
	seen := map[string]struct{}{}
	var out []string
	for _, line := range strings.Split(codeOnly, "\n") {
		if m := tsExportDeclRe.FindStringSubmatch(line); len(m) == 2 {
			out = tsAppendUnique(out, seen, m[1])
		} else if tsExportDefaultRe.MatchString(line) {
			out = tsAppendUnique(out, seen, "default")
		}
	}
	return out
}

func tsClassifyFuncKind(name, relPath, body string) string {
	if len(name) > 3 && strings.HasPrefix(name, "use") && name[3] >= 'A' && name[3] <= 'Z' {
		return "hook"
	}
	ext := strings.ToLower(filepath.Ext(relPath))
	if len(name) > 0 && name[0] >= 'A' && name[0] <= 'Z' && (ext == ".tsx" || ext == ".jsx" || tsJSXBodyRe.MatchString(body)) {
		return "component"
	}
	return "function"
}

func tsClusterHint(name, kind string) string {
	if kind == "hook" && len(name) > 3 && strings.HasPrefix(name, "use") && name[3] >= 'A' && name[3] <= 'Z' {
		name = name[3:]
	}
	runes := []rune(strings.TrimLeft(name, "_$"))
	if len(runes) == 0 {
		return kind
	}
	end := 1
	if unicode.IsUpper(runes[0]) && len(runes) > 1 && unicode.IsUpper(runes[1]) {
		for end < len(runes) && unicode.IsUpper(runes[end]) && (end+1 >= len(runes) || !unicode.IsLower(runes[end+1])) {
			end++
		}
	} else if unicode.IsUpper(runes[0]) {
		for end < len(runes) && unicode.IsLower(runes[end]) {
			end++
		}
	} else {
		for end < len(runes) && (unicode.IsLower(runes[end]) || unicode.IsDigit(runes[end])) {
			end++
		}
	}
	return strings.ToLower(string(runes[:end]))
}
