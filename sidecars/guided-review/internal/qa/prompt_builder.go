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

// AGENT_UNIT: Bounded prompt assembly prioritizing focused files, selections, and must-read patches.
package qa

import (
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
)

// DefaultMaxPromptBytes is the default upper bound on assembled Q&A prompts.
const DefaultMaxPromptBytes = 24 * 1024

const promptInstructions = "You are a grounded code-review assistant. Answer strictly from the PR diff below. " +
	"Cite exact path:start-end line ranges and optionally include a concise draft_comment. " +
	"Respond as JSON: {\"answer\":\"...\",\"citations\":[{\"path\":\"...\",\"start_line\":1,\"end_line\":2}],\"draft_comment\":\"...\"}.\n"

// BuildPrompt assembles a bounded Q&A prompt using DefaultMaxPromptBytes.
func BuildPrompt(bundle model.ReviewBundle, req model.QARequest) string {
	return BuildPromptWithLimit(bundle, req, DefaultMaxPromptBytes)
}

// BuildPromptWithLimit assembles a bounded Q&A prompt capped at maxBytes.
func BuildPromptWithLimit(bundle model.ReviewBundle, req model.QARequest, maxBytes int) string {
	if maxBytes <= 0 {
		maxBytes = DefaultMaxPromptBytes
	}
	var b strings.Builder
	appendBounded(&b, promptInstructions, maxBytes)
	appendBounded(&b, "Question: "+strings.TrimSpace(req.Question)+"\n", maxBytes)
	if fp := normalizePath(req.FocusPath); fp != "" {
		appendBounded(&b, "FocusPath: "+fp+"\n", maxBytes)
	}
	if sel := strings.TrimSpace(req.Selection); sel != "" {
		selCap := max(maxBytes/4, 256)
		appendBounded(&b, "Selection:\n"+truncateUTF8(sel, selCap)+"\n", maxBytes)
	}
	writeBundleHeader(&b, bundle, maxBytes)
	appendBounded(&b, "\nDiffs:\n", maxBytes)

	ordered := prioritizeFiles(bundle.Files, req.FocusPath)
	for i, f := range ordered {
		rem := maxBytes - b.Len()
		if rem <= 32 {
			break
		}
		header := fmt.Sprintf("\n--- %s (%s, %s) ---\n", f.Path, f.Tier, f.Status)
		if len(header) >= rem {
			break
		}
		b.WriteString(header)
		patch := strings.TrimSpace(f.Patch)
		if patch == "" {
			continue
		}
		rem = maxBytes - b.Len()
		patchCap := rem - 1
		if i == 0 && len(ordered) > 1 && patchCap > maxBytes/2 {
			patchCap = maxBytes / 2
		}
		if patchCap > 0 {
			b.WriteString(truncateUTF8(patch, patchCap))
			if b.Len() < maxBytes {
				b.WriteByte('\n')
			}
		}
	}
	return truncateUTF8(b.String(), maxBytes)
}

func writeBundleHeader(b *strings.Builder, bundle model.ReviewBundle, maxBytes int) {
	if bundle.Repo != "" || bundle.Title != "" {
		appendBounded(b, fmt.Sprintf("PR: %s #%d (%s..%s) %s\n", bundle.Repo, bundle.PRNumber, bundle.BaseRef, bundle.HeadRef, strings.TrimSpace(bundle.Title)), maxBytes)
	}
	if sum := strings.TrimSpace(bundle.Summary); sum != "" {
		sumCap := min(max(maxBytes/4, 256), 2048)
		appendBounded(b, "Summary: "+truncateUTF8(sum, sumCap)+"\n", maxBytes)
	}
	if len(bundle.FocusGuide) > 0 {
		appendBounded(b, "FocusGuide: "+truncateUTF8(strings.Join(bundle.FocusGuide, "; "), 512)+"\n", maxBytes)
	}
	for _, f := range bundle.Findings {
		if b.Len() >= maxBytes-64 {
			break
		}
		line := fmt.Sprintf("Finding [%s] %s (%s): %s\n", f.Severity, f.Title, f.File, f.Detail)
		appendBounded(b, truncateUTF8(line, 256), maxBytes)
	}
}

func prioritizeFiles(files []model.FileEntry, focusPath string) []model.FileEntry {
	focus := normalizePath(focusPath)
	out := make([]model.FileEntry, len(files))
	copy(out, files)
	slices.SortStableFunc(out, func(a, b model.FileEntry) int {
		return filePriority(a, focus) - filePriority(b, focus)
	})
	return out
}

var tierPriority = map[model.RiskTier]int{model.TierMustRead: 1, model.TierSkim: 2, model.TierTests: 3, model.TierStyles: 4}

func filePriority(f model.FileEntry, focus string) int {
	if focus != "" && normalizePath(f.Path) == focus {
		return 0
	}
	if p, ok := tierPriority[f.Tier]; ok {
		return p
	}
	return 5
}

func appendBounded(b *strings.Builder, s string, maxBytes int) {
	rem := maxBytes - b.Len()
	if rem <= 0 || s == "" {
		return
	}
	b.WriteString(truncateUTF8(s, rem))
}

func truncateUTF8(s string, maxBytes int) string {
	if maxBytes <= 0 {
		return ""
	}
	if len(s) <= maxBytes {
		return s
	}
	end := maxBytes
	for end > 0 && !utf8.RuneStart(s[end]) {
		end--
	}
	return s[:end]
}
