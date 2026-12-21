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

// AGENT_UNIT: Embedded guided-review-bundle and wave_brief.json PR comment parsing and metadata indexing.
package providers

import (
	"cmp"
	"encoding/json"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
)

const bundleCommentPrefix = "<!-- guided-review-bundle:"

type embeddedFileMeta struct {
	Path        string   `json:"path"`
	TicketID    string   `json:"ticket_id"`
	VirtualUnit string   `json:"virtual_unit"`
	AgentRole   string   `json:"agent_role"`
	Reasons     []string `json:"reasons"`
}

type embeddedBundlePayload struct {
	Summary               string                     `json:"summary"`
	Overview              string                     `json:"overview"`
	ExecutiveSummary      string                     `json:"executive_summary"`
	FocusGuide            []string                   `json:"focus_guide"`
	HumanJudgmentCallouts []string                   `json:"human_judgment_callouts"`
	PreviewWalkthrough    []string                   `json:"preview_walkthrough"`
	Findings              []model.ReviewFinding      `json:"findings"`
	Hotspots              []string                   `json:"hotspots"`
	Files                 []embeddedFileMeta         `json:"files"`
	FileSummaries         map[string]json.RawMessage `json:"file_summaries"`
	Tickets               json.RawMessage            `json:"tickets"`
	Invariants            json.RawMessage            `json:"invariants"`
	GateVerdict           string                     `json:"gate_verdict"`
}

func extractEmbeddedBundle(comments []ghIssueComment) *embeddedBundlePayload {
	for i := len(comments) - 1; i >= 0; i-- {
		body := comments[i].Body
		for idx, raw := range [2]string{cutBetween(body, bundleCommentPrefix, "-->"), cutBetween(body, "```json", "```")} {
			var payload embeddedBundlePayload
			if raw != "" && (idx == 0 || strings.Contains(body, "wave_brief.json")) && json.Unmarshal([]byte(raw), &payload) == nil {
				return &payload
			}
		}
	}
	return nil
}

func indexEmbeddedMeta(embedded *embeddedBundlePayload) (map[string]embeddedFileMeta, map[string]bool) {
	fileMeta, hotspots := map[string]embeddedFileMeta{}, map[string]bool{}
	if embedded == nil {
		return fileMeta, hotspots
	}
	for _, h := range embedded.Hotspots {
		if h = normalizeEmbeddedPath(h); h != "" {
			hotspots[h] = true
		}
	}
	indexEmbeddedTickets(embedded.Tickets, fileMeta)
	indexFileSummaries(embedded.FileSummaries, fileMeta)
	for _, f := range embedded.Files {
		if key := normalizeEmbeddedPath(f.Path); key != "" {
			m := fileMeta[key]
			m.TicketID, m.VirtualUnit, m.AgentRole = cmp.Or(strings.TrimSpace(f.TicketID), m.TicketID), cmp.Or(strings.TrimSpace(f.VirtualUnit), m.VirtualUnit), cmp.Or(strings.TrimSpace(f.AgentRole), m.AgentRole)
			m.Reasons = mergeFileReasons(m.Reasons, f.Reasons)
			fileMeta[key] = m
		}
	}
	return fileMeta, hotspots
}

func indexEmbeddedTickets(raw json.RawMessage, fileMeta map[string]embeddedFileMeta) {
	var byID map[string]struct{ Files []string }
	if len(raw) == 0 || json.Unmarshal(raw, &byID) != nil {
		return
	}
	for tid, t := range byID {
		for _, p := range t.Files {
			if key := normalizeEmbeddedPath(p); key != "" && (fileMeta[key].TicketID == "" || tid < fileMeta[key].TicketID) {
				m := fileMeta[key]
				m.TicketID = tid
				fileMeta[key] = m
			}
		}
	}
}

func indexFileSummaries(summaries map[string]json.RawMessage, fileMeta map[string]embeddedFileMeta) {
	for rawPath, rawVal := range summaries {
		key := normalizeEmbeddedPath(rawPath)
		if key == "" {
			continue
		}
		m := fileMeta[key]
		var obj struct {
			Summary    string `json:"summary"`
			WhyFlagged string `json:"why_flagged"`
			TicketID   string `json:"ticket_id"`
		}
		var plain string
		if json.Unmarshal(rawVal, &obj) == nil {
			m.TicketID = cmp.Or(strings.TrimSpace(obj.TicketID), m.TicketID)
			m.Reasons = mergeFileReasons(m.Reasons, []string{obj.WhyFlagged, obj.Summary})
		} else if json.Unmarshal(rawVal, &plain) == nil {
			m.Reasons = mergeFileReasons(m.Reasons, []string{plain})
		} else {
			continue
		}
		fileMeta[key] = m
	}
}

func buildEmbeddedFocusGuide(embedded *embeddedBundlePayload) []string {
	raw := embedded.FocusGuide
	if len(raw) == 0 {
		raw = append(append([]string{}, embedded.HumanJudgmentCallouts...), embedded.PreviewWalkthrough...)
	}
	var out []string
	for _, item := range raw {
		if trimmed := strings.TrimSpace(item); trimmed != "" {
			out = append(out, trimmed)
		}
	}
	return out
}

func cutBetween(s, start, end string) string {
	if _, after, ok := strings.Cut(s, start); ok {
		if raw, _, ok := strings.Cut(after, end); ok {
			return strings.TrimSpace(raw)
		}
	}
	return ""
}
