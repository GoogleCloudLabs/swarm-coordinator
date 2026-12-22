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

// AGENT_UNIT: Bounded prompt assembly wrapping the question and PR diff in untrusted-data tags, prioritizing focused files.
package qa

import (
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
)

// DefaultMaxPromptBytes is the default upper bound on assembled Q&A prompts.
const DefaultMaxPromptBytes = 24 * 1024

// BuildPrompt assembles a bounded Q&A prompt using DefaultMaxPromptBytes.
func BuildPrompt(bundle model.ReviewBundle, req model.QARequest) string {
	return BuildPromptWithLimit(bundle, req, DefaultMaxPromptBytes)
}

// BuildPromptWithLimit assembles a <user_question> block then a <pr_diff> block, capped at maxBytes.
// Framing tags inside untrusted text are neutralized and the closing tags always survive the cap.
func BuildPromptWithLimit(bundle model.ReviewBundle, req model.QARequest, maxBytes int) string {
	if maxBytes <= 0 {
		maxBytes = DefaultMaxPromptBytes
	}
	body := max(maxBytes-len(questionOpen)-len(questionClose)-len(diffOpen)-len(diffClose), 0)
	question := buildQuestionBlock(req, maxBytes, body/2)
	diff := buildDiffBlock(bundle, req, body-len(question))
	return questionOpen + question + questionClose + diffOpen + diff + diffClose
}

func buildQuestionBlock(req model.QARequest, maxBytes, budget int) string {
	var b strings.Builder
	appendBounded(&b, "Question: "+strings.TrimSpace(req.Question)+"\n", budget)
	if fp := normalizePath(req.FocusPath); fp != "" {
		appendBounded(&b, "FocusPath: "+fp+"\n", budget)
	}
	if sel := strings.TrimSpace(req.Selection); sel != "" {
		appendBounded(&b, "Selection:\n"+truncateUTF8(sel, max(maxBytes/4, 256))+"\n", budget)
	}
	return strings.TrimRight(b.String(), "\n")
}

func buildDiffBlock(bundle model.ReviewBundle, req model.QARequest, maxBytes int) string {
	var b strings.Builder
	writeBundleHeader(&b, bundle, maxBytes)
	appendBounded(&b, "Diffs:\n", maxBytes)
	ordered := prioritizeFiles(bundle.Files, req.FocusPath, req.Question)
	for i, f := range ordered {
		rem := maxBytes - b.Len()
		if rem <= 32 {
			break
		}
		header := neutralizeTags(fmt.Sprintf("\n--- %s (%s, %s) ---\n", f.Path, f.Tier, f.Status))
		if len(header) >= rem {
			break
		}
		b.WriteString(header)
		patch := neutralizeTags(strings.TrimSpace(f.Patch))
		if patch == "" {
			continue
		}
		patchCap := maxBytes - b.Len() - 1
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
	return strings.TrimRight(truncateUTF8(b.String(), maxBytes), "\n")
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

func appendBounded(b *strings.Builder, s string, maxBytes int) {
	rem := maxBytes - b.Len()
	if rem <= 0 || s == "" {
		return
	}
	b.WriteString(truncateUTF8(neutralizeTags(s), rem))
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
