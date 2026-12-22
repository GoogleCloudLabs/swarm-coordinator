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

// AGENT_UNIT: Citation parsing, normalization against bundle files, and diff hunk line-range extraction.
package qa

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
)

var (
	citationRe = regexp.MustCompile(`([A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+|[A-Za-z0-9_-]+\.[A-Za-z0-9_+-]+):([1-9][0-9]*)(?:-([1-9][0-9]*))?`)
	hunkHeadRe = regexp.MustCompile(`@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@`)
)

// ParseCitations extracts normalized path:start-end and path:line citations from text.
func ParseCitations(text string, bundle model.ReviewBundle) []model.QACitation {
	matches := citationRe.FindAllStringSubmatchIndex(text, -1)
	raw := make([]model.QACitation, 0, len(matches))
	for _, m := range matches {
		startLine, err := strconv.Atoi(text[m[4]:m[5]])
		if (m[0] >= 2 && text[m[0]-2:m[0]] == "//") || err != nil || startLine <= 0 {
			continue
		}
		endLine := startLine
		if m[6] >= 0 && m[7] > m[6] {
			if parsed, err := strconv.Atoi(text[m[6]:m[7]]); err == nil && parsed > 0 {
				endLine = parsed
			}
		}
		raw = append(raw, model.QACitation{Path: text[m[2]:m[3]], StartLine: startLine, EndLine: endLine})
	}
	return normalizeCitations(raw, bundle)
}

func normalizeCitations(cites []model.QACitation, bundle model.ReviewBundle) []model.QACitation {
	if len(cites) == 0 {
		return nil
	}
	allowed, seen := map[string]bool{}, map[string]bool{}
	for _, f := range bundle.Files {
		if p := normalizePath(f.Path); p != "" {
			allowed[p] = true
		}
	}
	out := make([]model.QACitation, 0, len(cites))
	for _, c := range cites {
		p := normalizePath(c.Path)
		if p == "" || c.StartLine <= 0 || (len(allowed) > 0 && !allowed[p]) {
			continue
		}
		start, end := c.StartLine, c.EndLine
		if end <= 0 {
			end = start
		} else if end < start {
			start, end = end, start
		}
		if key := fmt.Sprintf("%s:%d-%d", p, start, end); !seen[key] {
			seen[key] = true
			out = append(out, model.QACitation{Path: p, StartLine: start, EndLine: end})
		}
	}
	return out
}

func extractPatchLineRange(patch string) (int, int) {
	if m := hunkHeadRe.FindStringSubmatch(patch); len(m) >= 2 {
		if start, err := strconv.Atoi(m[1]); err == nil && start > 0 {
			count, _ := strconv.Atoi(m[2])
			return start, start + max(count, 1) - 1
		}
	}
	return 1, 1
}

func normalizePath(raw string) string {
	p := strings.TrimSpace(strings.ReplaceAll(raw, "\\", "/"))
	for strings.HasPrefix(p, "./") {
		p = p[2:]
	}
	return strings.TrimPrefix(p, "/")
}
