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

// AGENT_UNIT: Single-pass TypeScript/JavaScript comment/string masker and brace/paren-tracked symbol extractor.
package analyzers

import (
	"regexp"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
)

var tsDeclPatterns = []struct {
	re   *regexp.Regexp
	kind string
}{
	{regexp.MustCompile(`^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][A-Za-z0-9_$]*)`), "function"},
	{regexp.MustCompile(`^\s*(?:export\s+)?const\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*:(?:[^=]|=>)+)?\s*=\s*(?:async\s+)?(?:function\b|(?:<[^>]+>\s*)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=>)`), "function"},
	{regexp.MustCompile(`^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)`), "class"},
	{regexp.MustCompile(`^\s*(?:export\s+)?(?:interface|type)\s+([A-Za-z_$][A-Za-z0-9_$]*)`), "type"},
}

func tsBlank(buf []byte, i int) {
	if buf[i] != '\n' {
		buf[i] = ' '
	}
}

func tsMaskSource(src string) (string, string) {
	n, nc, co := len(src), []byte(src), []byte(src)
	tplStack, inTpl := []int(nil), false
	for i := 0; i < n; i++ {
		c := src[i]
		switch {
		case inTpl:
			tsBlank(co, i)
			if c == '\\' && i+1 < n {
				i++
				tsBlank(co, i)
			} else if c == '`' {
				inTpl = false
			} else if c == '$' && i+1 < n && src[i+1] == '{' {
				i++
				co[i], inTpl = ' ', false
				tplStack = append(tplStack, 0)
			}
		case c == '/' && i+1 < n && src[i+1] == '/':
			for ; i < n && src[i] != '\n'; i++ {
				nc[i], co[i] = ' ', ' '
			}
		case c == '/' && i+1 < n && src[i+1] == '*':
			nc[i], nc[i+1], co[i], co[i+1] = ' ', ' ', ' ', ' '
			for i += 2; i < n; i++ {
				tsBlank(nc, i)
				tsBlank(co, i)
				if src[i] == '*' && i+1 < n && src[i+1] == '/' {
					nc[i+1], co[i+1], i = ' ', ' ', i+1
					break
				}
			}
		case c == '\'' || c == '"':
			for co[i], i = ' ', i+1; i < n; i++ {
				tsBlank(co, i)
				if src[i] == '\\' && i+1 < n {
					i++
					tsBlank(co, i)
				} else if src[i] == c || src[i] == '\n' {
					break
				}
			}
		case c == '`':
			co[i], inTpl = ' ', true
		case len(tplStack) > 0 && (c == '{' || c == '}'):
			top := len(tplStack) - 1
			if c == '{' {
				tplStack[top]++
			} else if tplStack[top] == 0 {
				tplStack, inTpl, co[i] = tplStack[:top], true, ' '
			} else {
				tplStack[top]--
			}
		}
	}
	return string(nc), string(co)
}

func tsScanSymLine(line string, bDepth, pDepth int, body byte, sawArrow bool) (int, int, byte, bool, bool) {
	arrowTail := false
	for i := 0; i < len(line); i++ {
		switch line[i] {
		case '(':
			if body == 0 && sawArrow && bDepth == 0 && pDepth == 0 {
				body = '('
			}
			pDepth++
		case ')':
			pDepth = max(0, pDepth-1)
		case '{':
			if body == 0 && bDepth == 0 && pDepth == 0 {
				body = '{'
			}
			bDepth++
		case '}':
			bDepth = max(0, bDepth-1)
		case '=':
			if bDepth == 0 && pDepth == 0 && i+1 < len(line) && line[i+1] == '>' {
				body, sawArrow, arrowTail = 0, true, strings.TrimSpace(line[i+2:]) != ""
				i++
			}
		}
	}
	return bDepth, pDepth, body, sawArrow, arrowTail
}

func tsExtractSymbols(relPath, codeOnly string, lineCount int) []model.SymbolInfo {
	lines := strings.Split(codeOnly, "\n")
	var out []model.SymbolInfo
	emit := func(sym model.SymbolInfo, endLine int) {
		sym.EndLine = endLine
		if sym.Kind == "function" {
			sym.Kind = tsClassifyFuncKind(sym.Name, relPath, strings.Join(lines[sym.StartLine-1:min(endLine, len(lines))], "\n"))
		}
		sym.ClusterHint = tsClusterHint(sym.Name, sym.Kind)
		out = append(out, sym)
	}
	active, body := (*model.SymbolInfo)(nil), byte(0)
	bDepth, pDepth, sawArrow, arrowTail := 0, 0, false, false
	for idx := 0; idx < lineCount && idx < len(lines); idx++ {
		line, lineNo := lines[idx], idx+1
		if active == nil && bDepth == 0 && pDepth == 0 {
			for _, pat := range tsDeclPatterns {
				if m := pat.re.FindStringSubmatch(line); len(m) == 2 {
					sym := model.SymbolInfo{Name: m[1], Kind: pat.kind, StartLine: lineNo}
					active, body, sawArrow = &sym, 0, false
					break
				}
			}
		}
		bDepth, pDepth, body, sawArrow, arrowTail = tsScanSymLine(line, bDepth, pDepth, body, sawArrow)
		if active != nil && ((body == '{' && bDepth == 0) || (body == '(' && pDepth == 0) ||
			(body == 0 && bDepth == 0 && pDepth == 0 && (strings.HasSuffix(strings.TrimSpace(line), ";") || arrowTail))) {
			emit(*active, lineNo)
			active, body, sawArrow = nil, 0, false
		}
	}
	if active != nil {
		emit(*active, lineCount)
	}
	return out
}
