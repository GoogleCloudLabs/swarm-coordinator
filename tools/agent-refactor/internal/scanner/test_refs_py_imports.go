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

// AGENT_UNIT: Strips Python comments/docstrings and parses scope-aware module import aliases for test ref scanning.
package scanner

import (
	"path"
	"regexp"
	"strings"
)

type pyStmt struct {
	indent int
	text   string
}

var (
	pyFromImportRe = regexp.MustCompile(`^from\s+(\.+[A-Za-z0-9_.]*|[A-Za-z_][A-Za-z0-9_.]*)\s+import\s+(.+)$`)
	pyIdentRe      = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
	pyDottedRe     = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$`)
)

func parsePyLogicalStmts(data []byte) []pyStmt {
	src := strings.ReplaceAll(string(data), "\r\n", "\n")
	var stmts []pyStmt
	var cur strings.Builder
	var inTriple, inQuote byte
	escaped, atStart, indent, depth := false, true, 0, 0
	flush := func() {
		if text := strings.TrimSpace(cur.String()); text != "" {
			stmts = append(stmts, pyStmt{indent: indent, text: text})
		}
		cur.Reset()
		indent, atStart = 0, true
	}
	for i := 0; i < len(src); i++ {
		c := src[i]
		if inTriple != 0 {
			if escaped || c == '\\' {
				escaped = !escaped
			} else if c == inTriple && i+2 < len(src) && src[i+1] == inTriple && src[i+2] == inTriple {
				inTriple, i = 0, i+2
			}
			continue
		}
		if inQuote != 0 {
			if c == '\n' {
				inQuote = 0
				if depth == 0 {
					flush()
				}
				continue
			}
			cur.WriteByte(c)
			if escaped || c == '\\' {
				escaped = !escaped
			} else if c == inQuote {
				inQuote = 0
			}
			continue
		}
		switch {
		case c == '#':
			for i+1 < len(src) && src[i+1] != '\n' {
				i++
			}
		case c == '\\' && i+1 < len(src) && src[i+1] == '\n':
			i++
			cur.WriteByte(' ')
		case (c == '"' || c == '\'') && i+2 < len(src) && src[i+1] == c && src[i+2] == c:
			inTriple, i = c, i+2
		case c == '\n':
			if depth == 0 {
				flush()
			} else {
				cur.WriteByte(' ')
			}
		case atStart && cur.Len() == 0 && (c == ' ' || c == '\t'):
			indent++
		default:
			atStart = false
			if c == '"' || c == '\'' {
				inQuote = c
			} else if c == '(' {
				depth++
			} else if c == ')' && depth > 0 {
				depth--
			}
			cur.WriteByte(c)
		}
	}
	flush()
	return stmts
}

func addPyImports(testRel, stmt string, dst map[string][]string) bool {
	if rest, ok := strings.CutPrefix(stmt, "import "); ok {
		for _, item := range strings.Split(rest, ",") {
			if p := strings.Fields(item); len(p) == 3 && p[1] == "as" && pyDottedRe.MatchString(p[0]) && pyIdentRe.MatchString(p[2]) {
				dst[p[2]] = append(dst[p[2]], p[0])
			} else if len(p) == 1 && pyDottedRe.MatchString(p[0]) {
				dst[p[0]] = append(dst[p[0]], p[0])
			}
		}
		return true
	}
	m := pyFromImportRe.FindStringSubmatch(stmt)
	if len(m) != 3 {
		return false
	}
	base := resolvePyImportBase(testRel, m[1])
	rest := strings.TrimSpace(strings.TrimSuffix(strings.TrimPrefix(strings.TrimSpace(m[2]), "("), ")"))
	for _, item := range strings.Split(rest, ",") {
		p := strings.Fields(item)
		if len(p) == 0 || !pyIdentRe.MatchString(p[0]) {
			continue
		}
		full := p[0]
		if base != "" {
			full = base + "." + p[0]
		}
		if len(p) == 3 && p[1] == "as" && pyIdentRe.MatchString(p[2]) {
			dst[p[2]] = append(dst[p[2]], full)
		} else if len(p) == 1 {
			dst[p[0]] = append(dst[p[0]], full)
		}
	}
	return true
}

func resolvePyImportBase(testRel, rawMod string) string {
	if !strings.HasPrefix(rawMod, ".") {
		return rawMod
	}
	dots, dir := len(rawMod)-len(strings.TrimLeft(rawMod, ".")), path.Dir(testRel)
	for k := 1; k < dots && dir != "." && dir != "/"; k++ {
		dir = path.Dir(dir)
	}
	if tail := rawMod[dots:]; dir == "." || dir == "/" {
		return tail
	} else if tail == "" {
		return strings.ReplaceAll(dir, "/", ".")
	} else {
		return strings.ReplaceAll(dir, "/", ".") + "." + tail
	}
}
