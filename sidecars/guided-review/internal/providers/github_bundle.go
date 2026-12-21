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

// AGENT_UNIT: GitHub PR bundle assembly, patch header extraction, and classifier integration.
package providers

import (
	"cmp"
	"slices"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/classifier"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
)

type (
	ghRef struct {
		Ref string `json:"ref"`
	}
	ghIssueComment struct {
		Body string `json:"body"`
	}
	ghPullRequest struct {
		Number int    `json:"number"`
		Title  string `json:"title"`
		Body   string `json:"body"`
		Base   ghRef  `json:"base"`
		Head   ghRef  `json:"head"`
	}
	ghPullFile struct {
		Filename  string `json:"filename"`
		Status    string `json:"status"`
		Additions int    `json:"additions"`
		Deletions int    `json:"deletions"`
		Patch     string `json:"patch"`
	}
)

func buildGitHubBundle(repo string, pr ghPullRequest, ghFiles []ghPullFile, comments []ghIssueComment) model.ReviewBundle {
	embedded := extractEmbeddedBundle(comments)
	fileMeta, hotspots := indexEmbeddedMeta(embedded)
	entries := make([]model.FileEntry, 0, len(ghFiles))
	for _, f := range ghFiles {
		e := model.FileEntry{
			Path:      f.Filename,
			Status:    f.Status,
			Additions: f.Additions,
			Deletions: f.Deletions,
			Patch:     f.Patch,
		}
		classifier.AssignVirtualUnit(&e, extractTopLinesFromPatch(f.Patch))
		if m, ok := fileMeta[normalizeEmbeddedPath(f.Filename)]; ok {
			e.TicketID = cmp.Or(m.TicketID, e.TicketID)
			e.VirtualUnit = cmp.Or(m.VirtualUnit, e.VirtualUnit)
			e.AgentRole = cmp.Or(m.AgentRole, e.AgentRole)
		}
		entries = append(entries, e)
	}

	classified := classifier.ClassifyFiles(entries, classifier.ClassifyOptions{HotspotPaths: hotspots})
	classifier.DetectMovedBlocks(classified)
	for i := range classified {
		if m, ok := fileMeta[normalizeEmbeddedPath(classified[i].Path)]; ok && len(m.Reasons) > 0 {
			classified[i].Reasons = mergeFileReasons(classified[i].Reasons, m.Reasons)
		}
	}

	bundle := model.ReviewBundle{
		SchemaVersion: "1.0",
		Source:        "github",
		Repo:          repo,
		PRNumber:      pr.Number,
		BaseRef:       pr.Base.Ref,
		HeadRef:       pr.Head.Ref,
		Title:         pr.Title,
		Summary:       cmp.Or(strings.TrimSpace(pr.Body), strings.TrimSpace(pr.Title)),
		Breakdown:     classifier.ComputeBreakdown(classified),
		Files:         classified,
	}
	if embedded != nil {
		bundle.Summary = cmp.Or(
			strings.TrimSpace(embedded.Summary),
			strings.TrimSpace(embedded.Overview),
			strings.TrimSpace(embedded.ExecutiveSummary),
			bundle.Summary,
		)
		bundle.FocusGuide = buildEmbeddedFocusGuide(embedded)
		bundle.Findings = embedded.Findings
		bundle.Tickets = parseTicketMetadata(embedded.Tickets, repo)
		bundle.Invariants = parseInvariants(embedded.Invariants, embedded.GateVerdict)
	}
	bundle.Tickets = enrichTicketsFromFiles(bundle.Tickets, bundle.Files, repo)
	return bundle
}

func extractTopLinesFromPatch(patch string) string {
	_, rest, ok := strings.Cut(patch, "@@")
	hunkRange, afterRange, ok2 := strings.Cut(rest, "@@")
	_, body, ok3 := strings.Cut(afterRange, "\n")
	if !ok || !ok2 || !ok3 || (!strings.Contains(hunkRange, "+1,") && !strings.Contains(hunkRange, "+1 ")) {
		return ""
	}
	var top []string
	for _, line := range strings.Split(body, "\n") {
		if strings.HasPrefix(line, "@@") || len(top) == 2 {
			break
		}
		if strings.HasPrefix(line, "+") || strings.HasPrefix(line, " ") {
			top = append(top, line[1:])
		}
	}
	return strings.Join(top, "\n")
}

func mergeFileReasons(existing, extra []string) []string {
	out := slices.Clone(existing)
	for _, r := range extra {
		if trimmed := strings.TrimSpace(r); trimmed != "" && !slices.Contains(out, trimmed) {
			out = append(out, trimmed)
		}
	}
	return out
}

func normalizeEmbeddedPath(p string) string {
	cleaned := strings.ReplaceAll(strings.TrimSpace(p), "\\", "/")
	for strings.HasPrefix(cleaned, "./") {
		cleaned = strings.TrimPrefix(cleaned, "./")
	}
	return strings.TrimPrefix(cleaned, "/")
}
