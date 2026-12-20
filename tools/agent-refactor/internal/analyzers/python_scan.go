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

// AGENT_UNIT: Pure-Go Python line-scanning helpers for imports, routes, __all__ exports, and cluster hints.
package analyzers

import (
	"regexp"
	"strings"
)

var (
	pyTopDefRe     = regexp.MustCompile(`^(?:(async)\s+)?(def|class)\s+([A-Za-z_][A-Za-z0-9_]*)\b`)
	pyRouteRe      = regexp.MustCompile(`^@[A-Za-z_][A-Za-z0-9_.]*\.(get|post|put|delete|patch|options|head|route|api_route|websocket)\s*\((.*)$`)
	pyDunderAllRe  = regexp.MustCompile(`^__all__\s*(?::[^=]+)?\+?\s*=\s*(.*)$`)
	pyAutoRegRe    = regexp.MustCompile(`^@(?:[A-Za-z_][A-Za-z0-9_.]*\.)?register_[A-Za-z0-9_]*\b`)
	pyImportRe     = regexp.MustCompile(`^import\s+(.+)$`)
	pyFromImportRe = regexp.MustCompile(`^from\s+(\.+[A-Za-z0-9_.]*|[A-Za-z_][A-Za-z0-9_.]*)\s*import(?:[\s(]|$)`)
	pyStrLitRe     = regexp.MustCompile(`"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'`)
	pyKindMap      = map[string]string{"def": "function", "class": "class"}
	pyAllCloseMap  = map[byte]byte{'[': ']', '(': ')'}
)

func pySplitLines(src []byte) []string {
	if len(src) == 0 {
		return nil
	}
	return strings.Split(strings.TrimSuffix(strings.NewReplacer("\r\n", "\n", "\r", "\n").Replace(string(src)), "\n"), "\n")
}

func pyScanLine(line string, inTriple byte, depth int) (string, byte, int) {
	var b strings.Builder
	var quote byte
	for i := 0; i < len(line); i++ {
		c := line[i]
		if inTriple != 0 {
			if c == '\\' && i+1 < len(line) {
				i++
			} else if i+2 < len(line) && c == inTriple && line[i+1] == inTriple && line[i+2] == inTriple {
				inTriple, i = 0, i+2
			}
			continue
		}
		if quote != 0 {
			b.WriteByte(c)
			if c == '\\' && i+1 < len(line) {
				b.WriteByte(line[i+1])
				i++
			} else if c == quote {
				quote = 0
			}
			continue
		}
		if c == '#' {
			break
		}
		if c == '"' || c == '\'' {
			if i+2 < len(line) && line[i+1] == c && line[i+2] == c {
				inTriple, i = c, i+2
				continue
			}
			quote = c
		} else if strings.IndexByte("([{", c) >= 0 {
			depth++
		} else if strings.IndexByte(")]}", c) >= 0 && depth > 0 {
			depth--
		}
		b.WriteByte(c)
	}
	return b.String(), inTriple, depth
}

func pyParseImports(trimmed string) []string {
	if m := pyFromImportRe.FindStringSubmatch(trimmed); len(m) == 2 {
		return []string{m[1]}
	}
	var out []string
	if m := pyImportRe.FindStringSubmatch(trimmed); len(m) == 2 {
		for _, part := range strings.Split(m[1], ",") {
			if f := strings.Fields(part); len(f) > 0 {
				out = append(out, f[0])
			}
		}
	}
	return out
}

func pyParseTopDef(trimmed string) (string, string, bool) {
	m := pyTopDefRe.FindStringSubmatch(trimmed)
	if len(m) != 4 || (m[1] != "" && m[2] == "class") {
		return "", "", false
	}
	if m[1] != "" {
		return m[3], "async_function", true
	}
	return m[3], pyKindMap[m[2]], true
}

func pyParseRoute(trimmed string) (string, string) {
	m := pyRouteRe.FindStringSubmatch(trimmed)
	if len(m) != 3 {
		return "", ""
	}
	method := strings.ToUpper(m[1])
	if strs := pyQuotedStrings(m[2]); len(strs) > 0 {
		return method + " " + strs[0], strs[0]
	}
	return method, ""
}

func pyParseDunderAll(trimmed string) ([]string, byte, bool) {
	m := pyDunderAllRe.FindStringSubmatch(trimmed)
	if len(m) != 2 {
		return nil, 0, false
	}
	rhs := strings.TrimSpace(m[1])
	if len(rhs) > 0 && pyAllCloseMap[rhs[0]] != 0 && strings.IndexByte(rhs, pyAllCloseMap[rhs[0]]) < 0 {
		return pyQuotedStrings(rhs), pyAllCloseMap[rhs[0]], true
	}
	return pyQuotedStrings(rhs), 0, true
}

func pyQuotedStrings(s string) []string {
	raw := pyStrLitRe.FindAllString(s, -1)
	for i, tok := range raw {
		raw[i] = tok[1 : len(tok)-1]
	}
	return raw
}

func pyClusterHint(name, kind, routePath string) string {
	if routePath != "" {
		if seg := strings.SplitN(strings.TrimPrefix(routePath, "/"), "/", 2)[0]; seg != "" {
			return "route:" + strings.ToLower(seg)
		}
		return "route:root"
	}
	clean := strings.TrimLeft(name, "_")
	if clean == "" {
		return kind
	}
	if idx := strings.IndexByte(clean, '_'); idx > 0 {
		return strings.ToLower(clean[:idx])
	}
	if kind == "class" {
		end := 1
		for end < len(clean) && (clean[end] < 'A' || clean[end] > 'Z') {
			end++
		}
		clean = clean[:end]
	}
	return strings.ToLower(clean)
}
