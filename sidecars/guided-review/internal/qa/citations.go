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

// AGENT_UNIT: Citation parsing, normalization against bundle files, Gemini/structured response parsing, and diff hunk line-range extraction.
package qa

import (
	"encoding/json"
	"errors"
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
	if len(matches) == 0 {
		return nil
	}
	raw := make([]model.QACitation, 0, len(matches))
	for _, m := range matches {
		if m[0] >= 2 && text[m[0]-2:m[0]] == "//" {
			continue
		}
		startLine, err := strconv.Atoi(text[m[4]:m[5]])
		if err != nil || startLine <= 0 {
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

// ParseStructuredResponse parses a JSON or plain-text model output into a grounded QAResponse.
func ParseStructuredResponse(raw string, bundle model.ReviewBundle) model.QAResponse {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return model.QAResponse{}
	}
	var parsed model.QAResponse
	if json.Unmarshal([]byte(stripCodeFence(trimmed)), &parsed) == nil && strings.TrimSpace(parsed.Answer) != "" {
		parsed.Answer, parsed.DraftComment = strings.TrimSpace(parsed.Answer), strings.TrimSpace(parsed.DraftComment)
		parsed.Citations = normalizeCitations(parsed.Citations, bundle)
		if len(parsed.Citations) == 0 {
			parsed.Citations = ParseCitations(parsed.Answer, bundle)
		}
		return parsed
	}
	return model.QAResponse{Answer: trimmed, Citations: ParseCitations(trimmed, bundle)}
}

func extractGeminiText(raw []byte) (string, error) {
	var decoded struct {
		Candidates []struct {
			Content struct{ Parts []struct{ Text string } }
		}
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return "", fmt.Errorf("decode gemini response: %w", err)
	}
	if len(decoded.Candidates) == 0 {
		return "", errors.New("gemini returned empty response")
	}
	var parts []string
	for _, p := range decoded.Candidates[0].Content.Parts {
		if t := strings.TrimSpace(p.Text); t != "" {
			parts = append(parts, t)
		}
	}
	if len(parts) == 0 {
		return "", errors.New("gemini returned empty response")
	}
	return strings.Join(parts, "\n"), nil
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
		key := fmt.Sprintf("%s:%d-%d", p, start, end)
		if !seen[key] {
			seen[key] = true
			out = append(out, model.QACitation{Path: p, StartLine: start, EndLine: end})
		}
	}
	return out
}

func stripCodeFence(s string) string {
	if !strings.HasPrefix(s, "```") {
		return s
	}
	if _, rest, ok := strings.Cut(s, "\n"); ok {
		return strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(rest), "```"))
	}
	return s
}

func extractPatchLineRange(patch string) (int, int) {
	m := hunkHeadRe.FindStringSubmatch(patch)
	if len(m) < 2 {
		return 1, 1
	}
	start, err := strconv.Atoi(m[1])
	if err != nil || start <= 0 {
		return 1, 1
	}
	count, _ := strconv.Atoi(m[2])
	return start, start + max(count, 1) - 1
}

func normalizePath(raw string) string {
	p := strings.TrimSpace(strings.ReplaceAll(raw, "\\", "/"))
	for strings.HasPrefix(p, "./") {
		p = p[2:]
	}
	return strings.TrimPrefix(p, "/")
}
