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

// AGENT_UNIT: Local review bundle metadata synthesis and deterministic fallback focus guide.
package providers

import (
	"fmt"
	"slices"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
)

func synthesizeMetadata(brief *waveBriefDoc, baseRef, headRef string, files []model.FileEntry, br model.LineBreakdown, findings []model.ReviewFinding) (string, string, []string) {
	var mustRead, guide []string
	skim, other, add, del, unitSet := 0, 0, 0, 0, map[string]bool{}
	for _, f := range files {
		add, del = add+f.Additions, del+f.Deletions
		if f.Tier == model.TierMustRead {
			mustRead = append(mustRead, f.Path)
		} else if f.Tier == model.TierSkim {
			skim++
			if f.VirtualUnit != "" {
				unitSet[f.VirtualUnit] = true
			}
		} else {
			other++
		}
	}
	title := fmt.Sprintf("Local Review: %s (%s..%s)", headRef, baseRef, headRef)
	summary := fmt.Sprintf("%d file(s) changed (+%d/-%d lines) from %s to %s: %d must-read, %d skim, %d tests/styles/generated.", len(files), add, del, baseRef, headRef, len(mustRead), skim, other)
	if brief != nil {
		if t := strings.TrimSpace(brief.Title); t != "" {
			title = t
		} else if brief.Wave > 0 {
			title = fmt.Sprintf("Wave %d Review (%s)", brief.Wave, headRef)
		}
		summary = firstNonEmpty(brief.ExecutiveSummary, brief.Summary, summary)
		rawGuide := brief.FocusGuide
		if len(rawGuide) == 0 {
			rawGuide = slices.Concat(brief.HumanJudgmentCallouts, brief.PreviewWalkthrough)
		}
		for _, s := range rawGuide {
			if t := strings.TrimSpace(s); t != "" {
				guide = append(guide, t)
			}
		}
	}
	if len(guide) == 0 {
		guide = buildFallbackGuide(headRef, mustRead, skim, unitSet, br, len(findings))
	}
	return title, summary, guide
}

func buildFallbackGuide(headRef string, mustRead []string, skim int, unitSet map[string]bool, br model.LineBreakdown, findingCount int) []string {
	s1 := "Must Read: No high-risk must-read files flagged; confirm overall change scope."
	if len(mustRead) > 0 {
		s1 = fmt.Sprintf("Must Read: Inspect %d high-risk file(s) first: %s.", len(mustRead), strings.Join(mustRead[:min(3, len(mustRead))], ", "))
	}
	units := make([]string, 0, len(unitSet))
	for u := range unitSet {
		units = append(units, u)
	}
	slices.Sort(units)
	return []string{
		s1,
		fmt.Sprintf("Core logic: Skim %d production file(s) across %s.", skim, firstNonEmpty(strings.Join(units[:min(3, len(units))], ", "), "changed packages")),
		fmt.Sprintf("Tests and findings: Check test changes (+%d/-%d lines) and %d automated finding(s).", br.TestAdded, br.TestDeleted, findingCount),
		fmt.Sprintf("Sign-off: Record approve, request changes, or comment on %s.", headRef),
	}
}
