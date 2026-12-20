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

// AGENT_UNIT: Swift comment/string stripper and line counter preserving 1-based line numbers.
package analyzers

import (
	"bytes"
	"strings"
)

// swiftCountLines returns the number of source lines (0 for empty input).
func swiftCountLines(src []byte) int {
	if len(src) == 0 {
		return 0
	}
	n := bytes.Count(src, []byte{'\n'})
	if src[len(src)-1] != '\n' {
		n++
	}
	return n
}

// swiftStripToLines masks Swift comments (// and nested /* */) and string literals
// ("...", """...""", #"..."#, #"""..."""#, including \(...)) while preserving line count.
func swiftStripToLines(src []byte) []string {
	if len(src) == 0 {
		return nil
	}
	var out bytes.Buffer
	out.Grow(len(src))
	for i, n := 0, len(src); i < n; {
		if next, ok := swiftSkipTrivia(src, i, &out); ok {
			i = next
			continue
		}
		if src[i] != '\r' {
			out.WriteByte(src[i])
		}
		i++
	}
	lines := strings.Split(out.String(), "\n")
	if len(lines) > 0 && src[len(src)-1] == '\n' {
		lines = lines[:len(lines)-1]
	}
	return lines
}

func swiftSkipTrivia(src []byte, i int, out *bytes.Buffer) (int, bool) {
	n := len(src)
	switch src[i] {
	case '/':
		if i+1 < n && src[i+1] == '/' {
			for i += 2; i < n && src[i] != '\n'; i++ {
			}
			return i, true
		}
		if i+1 < n && src[i+1] == '*' {
			return swiftSkipBlockComment(src, i+2, out), true
		}
	case '#':
		j := i
		for j < n && src[j] == '#' {
			j++
		}
		if j < n && src[j] == '"' {
			return swiftSkipString(src, j, j-i, out), true
		}
	case '"':
		return swiftSkipString(src, i, 0, out), true
	}
	return i, false
}

func swiftSkipBlockComment(src []byte, i int, out *bytes.Buffer) int {
	for depth, n := 1, len(src); i < n && depth > 0; {
		switch {
		case src[i] == '/' && i+1 < n && src[i+1] == '*':
			depth++
			i += 2
		case src[i] == '*' && i+1 < n && src[i+1] == '/':
			depth--
			i += 2
		case src[i] == '\n':
			out.WriteByte('\n')
			i++
		default:
			i++
		}
	}
	out.WriteByte(' ')
	return i
}

func swiftSkipString(src []byte, quoteIdx, hashes int, out *bytes.Buffer) int {
	n := len(src)
	multiline := quoteIdx+2 < n && src[quoteIdx+1] == '"' && src[quoteIdx+2] == '"'
	i := quoteIdx + 1
	if multiline {
		i = quoteIdx + 3
	}
	out.WriteByte(' ')
	for i < n {
		switch {
		case src[i] == '\n':
			if !multiline {
				return i
			}
			out.WriteByte('\n')
			i++
		case src[i] == '\\' && swiftHasHashes(src, i+1, hashes):
			i += 1 + hashes
			if i < n && src[i] == '(' {
				i = swiftSkipInterpolation(src, i+1, out)
			} else if i < n && src[i] != '\n' {
				i++
			}
		case multiline && i+2 < n && src[i] == '"' && src[i+1] == '"' && src[i+2] == '"' && swiftHasHashes(src, i+3, hashes):
			return i + 3 + hashes
		case !multiline && src[i] == '"' && swiftHasHashes(src, i+1, hashes):
			return i + 1 + hashes
		default:
			i++
		}
	}
	return i
}

func swiftSkipInterpolation(src []byte, i int, out *bytes.Buffer) int {
	for depth, n := 1, len(src); i < n && depth > 0; {
		if next, ok := swiftSkipTrivia(src, i, out); ok {
			i = next
			continue
		}
		if src[i] == '(' {
			depth++
		} else if src[i] == ')' {
			depth--
		} else if src[i] == '\n' {
			out.WriteByte('\n')
		}
		i++
	}
	return i
}

func swiftHasHashes(src []byte, i, count int) bool {
	return i+count <= len(src) && bytes.Count(src[i:i+count], []byte{'#'}) == count
}
