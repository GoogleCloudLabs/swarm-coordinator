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

// AGENT_UNIT: Comment, string, regex, and brace-aware TypeScript parser extracting test.include from Vite/Vitest configs.
package planner

import "strings"

type decomposerTSTok struct {
	k byte
	v string
}

func decomposerParseViteTestInclude(src string) decomposerViteConfig {
	toks := decomposerTokenizeTS(src)
	isProp := func(i int, name string) bool {
		return i > 0 && (toks[i-1].k == '{' || toks[i-1].k == ',') && (toks[i].k == 'I' || toks[i].k == 'S') && toks[i].v == name && i+1 < len(toks) && toks[i+1].k == ':'
	}
	isDef := func(i int) bool {
		return toks[i].k == 'I' && (toks[i].v == "defaultInclude" || (toks[i].v == "configDefaults" && i+2 < len(toks) && toks[i+1].k == '.' && toks[i+2].v == "include"))
	}
	for i := 0; i < len(toks); i++ {
		if !isProp(i, "test") || i+2 >= len(toks) || toks[i+2].k != '{' {
			continue
		}
		for depth, j := 0, i+3; j < len(toks); j++ {
			if toks[j].k == '{' {
				depth++
			} else if toks[j].k == '}' {
				if depth == 0 {
					i = j
					break
				}
				depth--
			} else if depth == 0 && isProp(j, "include") && j+2 < len(toks) {
				return decomposerReadViteInclude(toks, j+2, isDef)
			}
		}
	}
	return decomposerViteConfig{}
}

func decomposerReadViteInclude(toks []decomposerTSTok, p int, isDef func(int) bool) decomposerViteConfig {
	cfg := decomposerViteConfig{hasInclude: true}
	if toks[p].k == 'S' {
		cfg.patterns = []string{toks[p].v}
		return cfg
	}
	if isDef(p) {
		cfg.hasDefaults = true
		return cfg
	}
	if toks[p].k != '[' {
		return cfg
	}
	for ad, pd, q := 0, 0, p+1; q < len(toks); q++ {
		switch toks[q].k {
		case '[':
			ad++
		case ']':
			if ad == 0 {
				return cfg
			}
			ad--
		case '(':
			pd++
		case ')':
			pd = max(0, pd-1)
		case 'S':
			if ad == 0 && pd == 0 {
				cfg.patterns = append(cfg.patterns, toks[q].v)
			}
		case 'I':
			if ad == 0 && pd == 0 && isDef(q) {
				cfg.hasDefaults = true
			}
		}
	}
	return cfg
}

func decomposerTokenizeTS(src string) []decomposerTSTok {
	var toks []decomposerTSTok
	for i, n := 0, len(src); i < n; {
		c := src[i]
		if c <= ' ' {
			i++
		} else if c == '/' && i+1 < n && src[i+1] == '/' {
			for i += 2; i < n && src[i] != '\n'; i++ {
			}
		} else if c == '/' && i+1 < n && src[i+1] == '*' {
			end := strings.Index(src[i+2:], "*/")
			if end < 0 {
				return toks
			}
			i += end + 4
		} else if c == '\'' || c == '"' || c == '`' {
			var sb strings.Builder
			dyn := false
			for i++; i < n && src[i] != c; i++ {
				if src[i] == '\\' && i+1 < n {
					i++
				} else if c == '`' && src[i] == '$' && i+1 < n && src[i+1] == '{' {
					dyn = true
				}
				sb.WriteByte(src[i])
			}
			tok := decomposerTSTok{k: 'T'}
			if i < n && !dyn {
				tok = decomposerTSTok{k: 'S', v: sb.String()}
			}
			toks, i = append(toks, tok), i+1
		} else if c == '/' && decomposerCanStartRegex(toks) {
			j, cls := i+1, false
			for ; j < n && src[j] != '\n' && (cls || src[j] != '/'); j++ {
				if src[j] == '\\' && j+1 < n {
					j++
				} else if src[j] == '[' || src[j] == ']' {
					cls = src[j] == '['
				}
			}
			if j < n && src[j] == '/' {
				toks, i = append(toks, decomposerTSTok{k: 'T'}), j+1
			} else {
				toks, i = append(toks, decomposerTSTok{k: c}), i+1
			}
		} else if (c|32 >= 'a' && c|32 <= 'z') || c == '_' || c == '$' {
			start := i
			for i++; i < n && ((src[i]|32 >= 'a' && src[i]|32 <= 'z') || (src[i] >= '0' && src[i] <= '9') || src[i] == '_' || src[i] == '$'); i++ {
			}
			toks = append(toks, decomposerTSTok{k: 'I', v: src[start:i]})
		} else {
			toks, i = append(toks, decomposerTSTok{k: c}), i+1
		}
	}
	return toks
}

func decomposerCanStartRegex(toks []decomposerTSTok) bool {
	if len(toks) == 0 {
		return true
	}
	last := toks[len(toks)-1]
	if last.k == 'I' {
		return last.v == "return" || last.v == "case"
	}
	return !strings.ContainsRune("ST)]}0123456789", rune(last.k))
}
