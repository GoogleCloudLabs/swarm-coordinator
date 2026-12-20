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

// AGENT_UNIT: Coordinator transitions.jsonl parser, finding deduplicator, and CODE_BUG-only hotspot extractor.
package providers

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
)

type transitionRecord struct {
	Issue    int    `json:"issue"`
	Event    string `json:"event"`
	Origin   string `json:"origin"`
	Reason   string `json:"reason"`
	File     string `json:"file"`
	resolved bool
}

func loadTransitions(repoDir string, files []model.FileEntry) ([]model.ReviewFinding, map[string]bool) {
	raw, err := os.ReadFile(filepath.Join(repoDir, filepath.FromSlash(runtimeRelDir), "transitions.jsonl"))
	if err != nil {
		return nil, nil
	}
	perIssue := map[int][]*transitionRecord{}
	var issueOrder []int
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		var rec transitionRecord
		if json.Unmarshal([]byte(line), &rec) != nil || rec.Issue <= 0 {
			continue
		}
		rec.Event = strings.ToUpper(strings.TrimSpace(rec.Event))
		rec.Origin = strings.ToUpper(strings.TrimSpace(rec.Origin))
		rec.Reason = strings.TrimSpace(rec.Reason)
		rec.File = normalizeRelPath(rec.File)
		switch rec.Event {
		case "REOPENED":
			perIssue[rec.Issue] = nil
		case "ADV_CHANGES_NEEDED", "BOUNCE", "TESTS_CHANGES_NEEDED":
			if _, seen := perIssue[rec.Issue]; !seen {
				issueOrder = append(issueOrder, rec.Issue)
			}
			cp := rec
			perIssue[rec.Issue] = append(perIssue[rec.Issue], &cp)
		case "ADV_REVIEW_CLEAN", "MERGED", "WAVE_MERGED":
			for _, rf := range perIssue[rec.Issue] {
				rf.resolved = true
			}
		case "TESTS_APPROVED":
			for _, rf := range perIssue[rec.Issue] {
				if rf.Event == "TESTS_CHANGES_NEEDED" {
					rf.resolved = true
				}
			}
		}
	}
	return finalizeFindings(perIssue, issueOrder, files)
}

func finalizeFindings(perIssue map[int][]*transitionRecord, issueOrder []int, files []model.FileEntry) ([]model.ReviewFinding, map[string]bool) {
	hotspots := map[string]bool{}
	seenIdx := map[string]int{}
	var findings []model.ReviewFinding
	for _, issue := range issueOrder {
		ticket := fmt.Sprintf("#%d", issue)
		for _, rf := range perIssue[issue] {
			if rf.Reason == "" {
				continue
			}
			matchedFile := firstNonEmpty(rf.File, matchFileInReason(rf.Reason, files))
			// CRITICAL: Only CODE_BUG findings populate hotspots; never WEAK_TESTS.
			if rf.Origin == "CODE_BUG" {
				if matchedFile != "" {
					hotspots[matchedFile] = true
				} else {
					for _, f := range files {
						if f.TicketID == ticket {
							hotspots[f.Path] = true
						}
					}
				}
			}
			key := normalizeFindingKey(rf.Reason) + "|" + rf.Origin
			if idx, dup := seenIdx[key]; dup {
				findings[idx].Resolved = findings[idx].Resolved || rf.resolved
				continue
			}
			seenIdx[key] = len(findings)
			findings = append(findings, model.ReviewFinding{
				Severity: findingSeverity(rf.Origin),
				Title:    firstNonEmpty(rf.Origin, rf.Event),
				Detail:   rf.Reason,
				File:     matchedFile,
				TicketID: ticket,
				Resolved: rf.resolved,
			})
		}
	}
	return findings, hotspots
}

func matchFileInReason(reason string, files []model.FileEntry) string {
	best := ""
	for _, f := range files {
		if f.Path != "" && len(f.Path) > len(best) && strings.Contains(reason, f.Path) {
			best = f.Path
		}
	}
	return best
}

func normalizeFindingKey(s string) string {
	var b strings.Builder
	prevSpace := true
	for _, r := range strings.ToLower(s) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
			prevSpace = false
		} else if !prevSpace {
			b.WriteByte(' ')
			prevSpace = true
		}
	}
	return strings.TrimSpace(b.String())
}

func findingSeverity(origin string) string {
	switch origin {
	case "CODE_BUG":
		return "high"
	case "WEAK_TESTS":
		return "low"
	default:
		return "medium"
	}
}
