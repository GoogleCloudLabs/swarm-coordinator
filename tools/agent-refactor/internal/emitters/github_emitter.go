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

// AGENT_UNIT: GitHub issue JSON payload emitter plugin (init auto-registered as "github-json").
package emitters

import (
	"fmt"
	"path/filepath"
	"slices"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/registry"
)

var _ model.Emitter = GitHubEmitter{}

func init() {
	registry.RegisterEmitter(GitHubEmitter{})
}

// GitHubIssuePayload is a ready-to-create GitHub issue JSON entry.
type GitHubIssuePayload struct {
	TicketID      string   `json:"ticket_id"`
	Phase         int      `json:"phase"`
	Title         string   `json:"title"`
	Labels        []string `json:"labels"`
	Body          string   `json:"body"`
	DependsOn     []string `json:"depends_on,omitempty"`
	AssignedFiles []string `json:"assigned_files,omitempty"`
}

// GitHubEmitter writes <outDir>/github-issues.json from a MigrationPlan.
type GitHubEmitter struct{}

// Name returns the canonical format name for the GitHub JSON emitter.
func (GitHubEmitter) Name() string {
	return "github-json"
}

// Emit serializes all plan tickets into <outDir>/github-issues.json.
func (GitHubEmitter) Emit(plan model.MigrationPlan, outDir string) ([]string, error) {
	root, err := ensureOutDir(outDir)
	if err != nil {
		return nil, err
	}

	payloads := make([]GitHubIssuePayload, 0, len(plan.Tickets))
	for _, tk := range plan.Tickets {
		payloads = append(payloads, buildGitHubIssuePayload(tk))
	}

	outPath := filepath.Join(root, "github-issues.json")
	if err := writeJSONFile(outPath, payloads); err != nil {
		return nil, err
	}
	return []string{outPath}, nil
}

func buildGitHubIssuePayload(tk model.RefactorTicket) GitHubIssuePayload {
	title := tk.Title
	if tk.TicketID != "" {
		title = fmt.Sprintf("[%s] %s", tk.TicketID, tk.Title)
	}
	labels := []string{"ready", fmt.Sprintf("phase-%d", tk.Phase)}
	if area := strings.TrimSpace(tk.Area); area != "" {
		labels = append(labels, "area:"+area)
	}
	labels = append(labels, "agent-refactor")

	payload := GitHubIssuePayload{
		TicketID:      tk.TicketID,
		Phase:         tk.Phase,
		Title:         title,
		Labels:        labels,
		Body:          renderGitHubIssueBody(tk),
		DependsOn:     slices.Clone(tk.DependsOn),
		AssignedFiles: slices.Clone(tk.AssignedFiles),
	}
	return payload
}

func renderGitHubIssueBody(tk model.RefactorTicket) string {
	var b strings.Builder
	if len(tk.DependsOn) > 0 {
		fmt.Fprintf(&b, "Depends on: %s\n\n", strings.Join(tk.DependsOn, ", "))
	} else {
		b.WriteString("Depends on: none\n\n")
	}
	if body := strings.TrimSpace(tk.BodyMarkdown); body != "" {
		b.WriteString(body)
		b.WriteString("\n")
	}
	writeTicketMarkdownSections(&b, tk)
	return strings.TrimRight(b.String(), "\n") + "\n"
}
