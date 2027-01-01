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

// AGENT_UNIT: Generated-file header marker detection within the first 50 lines.
package scanner

import (
	"bytes"
	"regexp"
	"strings"
)

const generatedMarkerMaxLines = 50

var (
	goGeneratedRe = regexp.MustCompile(`^// Code generated (?:.* )?DO NOT EDIT\.$`)
	atGeneratedRe = regexp.MustCompile(`@generated\b`)
)

type genScanState struct {
	inBlock        bool
	blockAfterCode bool
	multiQuote     string
}

// IsGeneratedContent reports whether the first 50 lines contain a generated-code marker comment.
func IsGeneratedContent(lang string, data []byte) bool {
	rest := bytes.TrimPrefix(data, []byte{0xEF, 0xBB, 0xBF})
	var st genScanState
	for lineNo := 0; lineNo < generatedMarkerMaxLines && len(rest) > 0; lineNo++ {
		var rawLine []byte
		if nl := bytes.IndexByte(rest, '\n'); nl >= 0 {
			rawLine, rest = rest[:nl], rest[nl+1:]
		} else {
			rawLine, rest = rest, nil
		}
		line := strings.TrimSuffix(string(rawLine), "\r")
		if scanGeneratedLine(lang, line, &st) {
			return true
		}
	}
	return false
}

func scanGeneratedLine(lang, line string, st *genScanState) bool {
	i, sawCode := 0, false
	if st.multiQuote != "" {
		closed, next := advanceDelimiter(line, st.multiQuote, lang != "go" || st.multiQuote != "`")
		if !closed {
			return false
		}
		st.multiQuote, i, sawCode = "", next, true
	}
	if st.inBlock {
		end := strings.Index(line[i:], "*/")
		seg := line[i:]
		if end >= 0 {
			seg = line[i : i+end]
		}
		if !st.blockAfterCode && atGeneratedRe.MatchString(seg) {
			return true
		}
		if end < 0 {
			return false
		}
		st.inBlock, st.blockAfterCode, i = false, false, i+end+2
	}
	for i < len(line) {
		switch ch := line[i]; {
		case ch == ' ' || ch == '\t':
			i++
		case lang == "python" && ch == '#':
			return !sawCode && atGeneratedRe.MatchString(line[i:])
		case strings.HasPrefix(line[i:], "//"):
			if sawCode {
				return false
			}
			comment := strings.TrimRight(line[i:], " \t")
			return goGeneratedRe.MatchString(comment) || atGeneratedRe.MatchString(comment)
		case strings.HasPrefix(line[i:], "/*"):
			start := i + 2
			if end := strings.Index(line[start:], "*/"); end >= 0 {
				if !sawCode && atGeneratedRe.MatchString(line[start:start+end]) {
					return true
				}
				i = start + end + 2
				continue
			}
			st.inBlock, st.blockAfterCode = true, sawCode
			return !sawCode && atGeneratedRe.MatchString(line[start:])
		case lang == "python" && (strings.HasPrefix(line[i:], `"""`) || strings.HasPrefix(line[i:], `'''`)):
			sawCode = true
			delim := line[i : i+3]
			closed, next := advanceDelimiter(line[i+3:], delim, true)
			if !closed {
				st.multiQuote = delim
				return false
			}
			i += 3 + next
		case ch == '"' || ch == '\'':
			sawCode = true
			_, next := advanceDelimiter(line[i+1:], string(ch), true)
			i += 1 + next
		case ch == '`' && (lang == "go" || lang == "typescript" || lang == "javascript"):
			sawCode = true
			closed, next := advanceDelimiter(line[i+1:], "`", lang != "go")
			if !closed {
				st.multiQuote = "`"
				return false
			}
			i += 1 + next
		default:
			sawCode = true
			i++
		}
	}
	return false
}

func advanceDelimiter(s, delim string, allowEscape bool) (bool, int) {
	for i := 0; i < len(s); {
		if allowEscape && s[i] == '\\' && i+1 < len(s) {
			i += 2
			continue
		}
		if strings.HasPrefix(s[i:], delim) {
			return true, i + len(delim)
		}
		i++
	}
	return false, len(s)
}
