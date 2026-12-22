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

// AGENT_UNIT: Current-diff scope (tickets and changed files) that filters coordinator transition findings.
package providers

import (
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
)

// diffScope records which tickets and file paths belong to the diff under review.
type diffScope struct {
	tickets map[string]bool
	paths   map[string]bool
	files   []model.FileEntry
}

func newDiffScope(files []model.FileEntry, subjects []string) diffScope {
	s := diffScope{tickets: map[string]bool{}, paths: map[string]bool{}, files: files}
	for _, f := range files {
		s.paths[f.Path] = true
		if t := strings.TrimLeft(strings.TrimSpace(f.TicketID), "#"); t != "" {
			s.tickets["#"+t] = true
		}
	}
	for _, subj := range subjects {
		for _, m := range commitTicketRe.FindAllStringSubmatch(subj, -1) {
			s.tickets["#"+m[1]] = true
		}
	}
	return s
}

// matchFile returns the changed file a record names, or "". An explicit file field wins over paths in the reason.
func (s diffScope) matchFile(rf *transitionRecord) string {
	if rf.File != "" {
		if s.paths[rf.File] {
			return rf.File
		}
		return ""
	}
	return matchFileInReason(rf.Reason, s.files)
}

// includes reports whether a record for ticket belongs to this diff.
func (s diffScope) includes(ticket, matchedFile string) bool {
	return matchedFile != "" || s.tickets[ticket]
}

func matchFileInReason(reason string, files []model.FileEntry) string {
	best := ""
	for _, f := range files {
		if f.Path != "" && len(f.Path) > len(best) && containsPath(reason, f.Path) {
			best = f.Path
		}
	}
	return best
}

// containsPath reports whether path occurs in text as a whole path token, so "a/README.md" never matches "README.md".
// A trailing sentence period, ":line", quotes, backticks, and parentheses still count as boundaries.
func containsPath(text, path string) bool {
	for from := 0; from <= len(text)-len(path); {
		i := strings.Index(text[from:], path)
		if i < 0 {
			return false
		}
		start, end := from+i, from+i+len(path)
		before := start == 0 || !isPathByte(text[start-1])
		after := end == len(text) || !isPathByte(text[end]) ||
			(text[end] == '.' && (end+1 == len(text) || !isPathByte(text[end+1])))
		if before && after {
			return true
		}
		from = start + 1
	}
	return false
}

func isPathByte(c byte) bool {
	return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.IndexByte("/._-", c) >= 0
}
