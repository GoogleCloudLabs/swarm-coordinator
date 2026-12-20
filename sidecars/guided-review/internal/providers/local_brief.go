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

// AGENT_UNIT: Local wave_brief.json enrichment, classifier integration, and deterministic fallback synthesis.
package providers

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/classifier"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
)

const runtimeRelDir = ".agents/coordinator/runtime"

type waveBriefDoc struct {
	HeadSHA               string                     `json:"head_sha"`
	HeadOID               string                     `json:"head_oid"`
	Head                  string                     `json:"head"`
	Wave                  int                        `json:"wave"`
	Title                 string                     `json:"title"`
	ExecutiveSummary      string                     `json:"executive_summary"`
	Summary               string                     `json:"summary"`
	FocusGuide            []string                   `json:"focus_guide"`
	HumanJudgmentCallouts []string                   `json:"human_judgment_callouts"`
	PreviewWalkthrough    []string                   `json:"preview_walkthrough"`
	FileSummaries         map[string]json.RawMessage `json:"file_summaries"`
}

func buildLocalBundle(repoDir, displayRepo, baseRef, headRef, headSHA string, files []model.FileEntry, commitTickets map[string]string) model.ReviewBundle {
	brief := loadWaveBrief(repoDir, headRef, headSHA)
	briefTickets := extractBriefTickets(brief)
	for i := range files {
		files[i].TicketID = firstNonEmpty(briefTickets[files[i].Path], commitTickets[files[i].Path])
	}
	findings, hotspots := loadTransitions(repoDir, files)
	classified := classifier.ClassifyFiles(files, classifier.ClassifyOptions{HotspotPaths: hotspots, ProtectedWiring: loadProtectedWiring(repoDir)})
	breakdown := classifier.ComputeBreakdown(classified)
	title, summary, guide := synthesizeMetadata(brief, baseRef, headRef, classified, breakdown, findings)
	return model.ReviewBundle{
		SchemaVersion: "1.0", Source: "local", Repo: firstNonEmpty(displayRepo, repoDir),
		BaseRef: baseRef, HeadRef: headRef, Title: title, Summary: summary,
		FocusGuide: guide, Breakdown: breakdown, Files: classified, Findings: findings,
	}
}

func loadWaveBrief(repoDir, headRef, headSHA string) *waveBriefDoc {
	raw, err := os.ReadFile(filepath.Join(repoDir, filepath.FromSlash(runtimeRelDir), "wave_brief.json"))
	var doc waveBriefDoc
	if err != nil || json.Unmarshal(raw, &doc) != nil {
		return nil
	}
	if briefSHA := firstNonEmpty(doc.HeadSHA, doc.HeadOID, doc.Head); briefSHA != "" && !strings.EqualFold(briefSHA, headSHA) {
		return nil
	}
	if headWave := parseWaveNumber(headRef); doc.Wave > 0 && headWave > 0 && doc.Wave != headWave {
		return nil
	}
	return &doc
}

func extractBriefTickets(brief *waveBriefDoc) map[string]string {
	out := map[string]string{}
	if brief == nil {
		return out
	}
	for k, raw := range brief.FileSummaries {
		var obj struct {
			TicketID string `json:"ticket_id"`
		}
		if json.Unmarshal(raw, &obj) == nil && strings.TrimSpace(obj.TicketID) != "" {
			out[normalizeRelPath(k)] = strings.TrimSpace(obj.TicketID)
		}
	}
	return out
}

func loadProtectedWiring(repoDir string) []string {
	raw, err := os.ReadFile(filepath.Join(repoDir, ".agents", "coordinator", "coordinator.json"))
	var cfg struct {
		Locked    []string `json:"locked_wiring_files"`
		Protected []string `json:"protected_wiring_files"`
	}
	if err != nil || json.Unmarshal(raw, &cfg) != nil {
		return nil
	}
	return append(cfg.Locked, cfg.Protected...)
}

func synthesizeMetadata(brief *waveBriefDoc, baseRef, headRef string, files []model.FileEntry, br model.LineBreakdown, findings []model.ReviewFinding) (string, string, []string) {
	var mustRead, guide []string
	skim, other, add, del := 0, 0, 0, 0
	unitSet := map[string]bool{}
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
			rawGuide = append(append([]string{}, brief.HumanJudgmentCallouts...), brief.PreviewWalkthrough...)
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
	s1 := "Step 1 (Must-Read): No high-risk must-read files flagged; confirm overall change scope."
	if len(mustRead) > 0 {
		s1 = fmt.Sprintf("Step 1 (Must-Read): Inspect %d high-risk file(s) first: %s.", len(mustRead), strings.Join(mustRead[:min(3, len(mustRead))], ", "))
	}
	units := make([]string, 0, len(unitSet))
	for u := range unitSet {
		units = append(units, u)
	}
	slices.Sort(units)
	s2 := fmt.Sprintf("Step 2 (Core Logic): Skim %d production file(s) across %s.", skim, firstNonEmpty(strings.Join(units[:min(3, len(units))], ", "), "changed packages"))
	s3 := fmt.Sprintf("Step 3 (Tests & Findings): Check test changes (+%d/-%d lines) and %d automated finding(s).", br.TestAdded, br.TestDeleted, findingCount)
	s4 := fmt.Sprintf("Step 4 (Sign-Off): Record approve, request_changes, or comment for %s.", headRef)
	return []string{s1, s2, s3, s4}
}
