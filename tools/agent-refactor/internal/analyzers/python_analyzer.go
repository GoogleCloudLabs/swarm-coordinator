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

// AGENT_UNIT: Auto-registered Python language analyzer implementing model.Analyzer.
package analyzers

import (
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/registry"
)

// PythonAnalyzer extracts structural metadata from Python source files.
type PythonAnalyzer struct{}

func init() { registry.RegisterAnalyzer(PythonAnalyzer{}) }

// Language returns the canonical language identifier for Python.
func (PythonAnalyzer) Language() string { return "python" }

// Extensions returns the file extensions handled by PythonAnalyzer.
func (PythonAnalyzer) Extensions() []string { return []string{".py"} }

// Analyze performs indent- and decorator-aware line scanning of a Python source file.
func (PythonAnalyzer) Analyze(relPath string, src []byte) (model.FileAnalysis, error) {
	lines := pySplitLines(src)
	var (
		imports, routes, allExports []string
		seenImports                 = map[string]bool{}
		symbols                     []model.SymbolInfo
		hasAll, inAll, hasAutoReg   bool
		inTriple, allClose          byte
		parenDepth, decStart        int
		routePath                   string
		activeSym                   = -1
	)

	for idx, line := range lines {
		lineNo, wasInTriple, prevParen := idx+1, inTriple != 0, parenDepth
		var code string
		code, inTriple, parenDepth = pyScanLine(line, inTriple, parenDepth)
		if wasInTriple {
			if activeSym >= 0 {
				symbols[activeSym].EndLine = lineNo
			}
			continue
		}

		trimmed := strings.TrimSpace(code)
		indented := len(line) > 0 && (line[0] == ' ' || line[0] == '\t')
		if trimmed == "" {
			rawTrim := strings.TrimSpace(line)
			if rawTrim != "" && !strings.HasPrefix(rawTrim, "#") {
				if !indented && prevParen == 0 {
					activeSym, decStart, routePath = -1, 0, ""
				} else if activeSym >= 0 {
					symbols[activeSym].EndLine = lineNo
				}
			}
			continue
		}

		if !hasAutoReg && (pyAutoRegRe.MatchString(trimmed) || strings.Contains(pyStrLitRe.ReplaceAllString(trimmed, ""), "pkgutil.iter_modules")) {
			hasAutoReg = true
		}
		if prevParen == 0 {
			for _, imp := range pyParseImports(trimmed) {
				if !seenImports[imp] {
					seenImports[imp] = true
					imports = append(imports, imp)
				}
			}
		}

		if inAll {
			allExports = append(allExports, pyQuotedStrings(trimmed)...)
			if strings.IndexByte(trimmed, allClose) >= 0 {
				inAll = false
			}
			if !indented && prevParen == 0 {
				activeSym = -1
			}
			continue
		}
		if prevParen > 0 || indented {
			if activeSym >= 0 {
				symbols[activeSym].EndLine = lineNo
			}
			if indented && prevParen == 0 {
				if route, _ := pyParseRoute(trimmed); route != "" {
					routes = append(routes, route)
				}
			}
			continue
		}

		activeSym = -1
		if strings.HasPrefix(trimmed, "@") {
			if decStart == 0 {
				decStart = lineNo
			}
			if route, path := pyParseRoute(trimmed); route != "" {
				routes = append(routes, route)
				if routePath == "" {
					routePath = path
				}
			}
			continue
		}
		if items, closeCh, ok := pyParseDunderAll(trimmed); ok {
			decStart, routePath, hasAll = 0, "", true
			allExports = append(allExports, items...)
			inAll, allClose = closeCh != 0, closeCh
			continue
		}
		if name, kind, ok := pyParseTopDef(trimmed); ok {
			start := lineNo
			if decStart > 0 {
				start = decStart
			}
			sym := model.SymbolInfo{
				Name: name, Kind: kind, StartLine: start, EndLine: lineNo,
				ClusterHint: pyClusterHint(name, kind, routePath),
			}
			symbols = append(symbols, sym)
			activeSym, decStart, routePath = len(symbols)-1, 0, ""
			continue
		}
		decStart, routePath = 0, ""
	}

	exports := allExports
	if !hasAll {
		exports = nil
		for _, s := range symbols {
			if !strings.HasPrefix(s.Name, "_") {
				exports = append(exports, s.Name)
			}
		}
	}
	result := model.FileAnalysis{
		RelPath: relPath, Language: "python", LineCount: len(lines),
		Imports: imports, Exports: exports, Symbols: symbols,
		Routes: routes, HasAutoRegister: hasAutoReg,
	}
	return result, nil
}
