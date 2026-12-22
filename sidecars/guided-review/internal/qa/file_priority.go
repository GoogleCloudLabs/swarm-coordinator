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

// AGENT_UNIT: File prioritization for Q&A prompts and offline summaries, boosting files named in the question.
package qa

import (
	"path"
	"slices"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
)

var tierPriority = map[model.RiskTier]int{
	model.TierMustRead: 2,
	model.TierSkim:     3,
	model.TierTests:    4,
	model.TierStyles:   5,
}

func prioritizeFiles(files []model.FileEntry, focusPath, question string) []model.FileEntry {
	focus := normalizePath(focusPath)
	qLower := strings.ToLower(strings.TrimSpace(question))
	baseCounts := countBasenames(files)

	out := make([]model.FileEntry, len(files))
	copy(out, files)
	slices.SortStableFunc(out, func(a, b model.FileEntry) int {
		return filePriority(a, focus, qLower, baseCounts) - filePriority(b, focus, qLower, baseCounts)
	})
	return out
}

func filePriority(f model.FileEntry, focus, qLower string, baseCounts map[string]int) int {
	p := normalizePath(f.Path)
	if qLower != "" && questionMentionsFile(qLower, p, baseCounts) {
		return 0
	}
	if focus != "" && p == focus {
		return 1
	}
	if prio, ok := tierPriority[f.Tier]; ok {
		return prio
	}
	return 6
}

func countBasenames(files []model.FileEntry) map[string]int {
	counts := make(map[string]int, len(files))
	for _, f := range files {
		if p := normalizePath(f.Path); p != "" {
			counts[strings.ToLower(path.Base(p))]++
		}
	}
	return counts
}

func questionMentionsFile(qLower, normPath string, baseCounts map[string]int) bool {
	if normPath == "" {
		return false
	}
	pathLower := strings.ToLower(normPath)
	if containsToken(qLower, pathLower) {
		return true
	}
	baseLower := strings.ToLower(path.Base(normPath))
	if baseLower != "" && baseLower != pathLower && baseCounts[baseLower] == 1 {
		return containsToken(qLower, baseLower)
	}
	return false
}

func containsToken(haystack, needle string) bool {
	if needle == "" {
		return false
	}
	offset := 0
	for {
		idx := strings.Index(haystack[offset:], needle)
		if idx < 0 {
			return false
		}
		start := offset + idx
		end := start + len(needle)
		leftOK := start == 0 || !isPathTokenChar(haystack[start-1])
		rightOK := end == len(haystack) || !isPathTokenChar(haystack[end])
		if leftOK && rightOK {
			return true
		}
		offset = start + 1
	}
}

func isPathTokenChar(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= '0' && b <= '9') || b == '_' || b == '-' || b == '.' || b == '/'
}
