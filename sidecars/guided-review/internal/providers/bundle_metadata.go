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

// AGENT_UNIT: Ticket metadata and repository invariants parsers shared by local and GitHub providers.
package providers

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
)

type rawTicketEntry struct {
	ID    string   `json:"id"`
	Title string   `json:"title"`
	URL   string   `json:"url"`
	Files []string `json:"files"`
}

func parseTicketMetadata(raw json.RawMessage, repo string) map[string]model.TicketMeta {
	if len(raw) == 0 {
		return nil
	}
	out := map[string]model.TicketMeta{}
	var byID map[string]rawTicketEntry
	if json.Unmarshal(raw, &byID) == nil {
		for k, v := range byID {
			id := normalizeTicketID(firstNonEmpty(v.ID, k))
			if id == "" {
				continue
			}
			out[id] = model.TicketMeta{
				ID:    id,
				Title: strings.TrimSpace(v.Title),
				URL:   firstNonEmpty(v.URL, defaultTicketURL(repo, id)),
			}
		}
		if len(out) > 0 {
			return out
		}
	}
	var list []rawTicketEntry
	if json.Unmarshal(raw, &list) == nil {
		for _, v := range list {
			id := normalizeTicketID(v.ID)
			if id == "" {
				continue
			}
			out[id] = model.TicketMeta{
				ID:    id,
				Title: strings.TrimSpace(v.Title),
				URL:   firstNonEmpty(v.URL, defaultTicketURL(repo, id)),
			}
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func enrichTicketsFromFiles(tickets map[string]model.TicketMeta, files []model.FileEntry, repo string) map[string]model.TicketMeta {
	for _, f := range files {
		id := normalizeTicketID(f.TicketID)
		if id == "" || strings.EqualFold(id, "unlinked") {
			continue
		}
		if tickets == nil {
			tickets = map[string]model.TicketMeta{}
		}
		if _, ok := tickets[id]; !ok {
			tickets[id] = model.TicketMeta{ID: id, URL: defaultTicketURL(repo, id)}
		}
	}
	return tickets
}

func parseInvariants(raw json.RawMessage, gateVerdict string) *model.InvariantsSummary {
	var summary model.InvariantsSummary
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &summary); err != nil {
			var signals []model.InvariantSignal
			if json.Unmarshal(raw, &signals) == nil {
				summary.Signals = signals
			}
		}
	}
	summary.GateVerdict = strings.TrimSpace(firstNonEmpty(summary.GateVerdict, gateVerdict))
	var cleaned []model.InvariantSignal
	for _, sig := range summary.Signals {
		sig.ID = strings.TrimSpace(sig.ID)
		sig.Label = strings.TrimSpace(sig.Label)
		sig.Status = strings.ToLower(strings.TrimSpace(sig.Status))
		sig.Detail = strings.TrimSpace(sig.Detail)
		if sig.Label == "" && sig.ID == "" {
			continue
		}
		if sig.Label == "" {
			sig.Label = sig.ID
		}
		if sig.ID == "" {
			sig.ID = strings.ToLower(strings.ReplaceAll(sig.Label, " ", "_"))
		}
		if sig.Status == "" {
			sig.Status = "unknown"
		}
		cleaned = append(cleaned, sig)
	}
	summary.Signals = cleaned
	if summary.GateVerdict == "" && len(summary.Signals) == 0 {
		return nil
	}
	return &summary
}

func normalizeTicketID(raw string) string {
	return strings.TrimLeft(strings.TrimSpace(raw), "#")
}

func defaultTicketURL(repo, ticketID string) string {
	repo = strings.TrimSpace(repo)
	if ticketID == "" || strings.Count(repo, "/") != 1 || strings.HasPrefix(repo, "/") {
		return ""
	}
	for _, r := range ticketID {
		if r < '0' || r > '9' {
			return ""
		}
	}
	return fmt.Sprintf("https://github.com/%s/issues/%s", repo, ticketID)
}
