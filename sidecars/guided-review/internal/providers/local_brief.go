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
	"os"
	"path/filepath"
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
	Tickets               json.RawMessage            `json:"tickets"`
	Invariants            json.RawMessage            `json:"invariants"`
	GateVerdict           string                     `json:"gate_verdict"`
}

func buildLocalBundle(repoDir, displayRepo, baseRef, headRef, headSHA string, files []model.FileEntry, commitTickets map[string]string, subjects []string) model.ReviewBundle {
	brief := loadWaveBrief(repoDir, headRef, headSHA)
	briefTickets := extractBriefTickets(brief)
	for i := range files {
		files[i].TicketID = firstNonEmpty(briefTickets[files[i].Path], commitTickets[files[i].Path])
	}
	findings, hotspots := loadTransitions(repoDir, newDiffScope(files, subjects))
	classified := classifier.ClassifyFiles(files, classifier.ClassifyOptions{HotspotPaths: hotspots, ProtectedWiring: loadProtectedWiring(repoDir)})
	classifier.DetectMovedBlocks(classified)
	breakdown := classifier.ComputeBreakdown(classified)
	title, summary, guide := synthesizeMetadata(brief, baseRef, headRef, subjects, classified, breakdown, findings)
	var tickets map[string]model.TicketMeta
	var invariants *model.InvariantsSummary
	if brief != nil {
		tickets = parseTicketMetadata(brief.Tickets, displayRepo)
		invariants = parseInvariants(brief.Invariants, brief.GateVerdict)
	}
	tickets = enrichTicketsFromFiles(tickets, classified, displayRepo)
	return model.ReviewBundle{
		SchemaVersion: "1.0", Source: "local", Repo: firstNonEmpty(displayRepo, repoDir),
		BaseRef: baseRef, HeadRef: headRef, Title: title, Summary: summary,
		FocusGuide: guide, Breakdown: breakdown, Files: classified, Findings: findings,
		Tickets: tickets, Invariants: invariants,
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

func normalizeRelPath(raw string) string {
	p := strings.TrimPrefix(strings.ReplaceAll(strings.TrimSpace(raw), "\\", "/"), "/")
	for strings.HasPrefix(p, "./") {
		p = p[2:]
	}
	return strings.TrimPrefix(p, "/")
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}
