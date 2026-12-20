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

// AGENT_UNIT: Markdown ticket and PLAN.md emitter plugin (init auto-registered as "markdown").
package emitters

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/registry"
)

var _ model.Emitter = MarkdownEmitter{}

func init() {
	registry.RegisterEmitter(MarkdownEmitter{})
}

// MarkdownEmitter writes Swarm Coordinator local Markdown tickets and PLAN.md.
type MarkdownEmitter struct{}

// Name returns the canonical format name for the Markdown emitter.
func (MarkdownEmitter) Name() string {
	return "markdown"
}

// Emit writes <outDir>/PLAN.md and one <outDir>/tickets/<ticketID>-<slug>.md file per ticket.
func (MarkdownEmitter) Emit(plan model.MigrationPlan, outDir string) ([]string, error) {
	root, err := ensureOutDir(outDir)
	if err != nil {
		return nil, err
	}
	ticketsDir := filepath.Join(root, "tickets")
	if err := os.MkdirAll(ticketsDir, 0o755); err != nil {
		return nil, fmt.Errorf("create tickets dir: %w", err)
	}

	usedNames := make(map[string]bool, len(plan.Tickets))
	ticketRels := make([]string, len(plan.Tickets))
	planPath := filepath.Join(root, "PLAN.md")
	written := make([]string, 0, len(plan.Tickets)+1)
	written = append(written, planPath)

	for i, tk := range plan.Tickets {
		fileName := uniqueTicketFileName(tk, i, usedNames)
		ticketRels[i] = "tickets/" + fileName
		fullPath := filepath.Join(ticketsDir, fileName)
		if err := os.WriteFile(fullPath, []byte(renderMarkdownTicket(tk)), 0o644); err != nil {
			return nil, fmt.Errorf("write ticket %s: %w", fullPath, err)
		}
		written = append(written, fullPath)
	}

	if err := os.WriteFile(planPath, []byte(renderPlanMarkdown(plan, ticketRels)), 0o644); err != nil {
		return nil, fmt.Errorf("write PLAN.md: %w", err)
	}
	return written, nil
}

func uniqueTicketFileName(tk model.RefactorTicket, idx int, used map[string]bool) string {
	base := sanitizeTicketID(tk.TicketID, idx) + "-" + slugify(tk.Title, 48)
	candidate := base + ".md"
	for suffix := 2; used[candidate]; suffix++ {
		candidate = fmt.Sprintf("%s-%d.md", base, suffix)
	}
	used[candidate] = true
	return candidate
}

func renderMarkdownTicket(tk model.RefactorTicket) string {
	var b strings.Builder
	fmt.Fprintf(&b, "---\nid: %s\ntitle: %s\nstatus: ready\nphase: %d\narea: %s\ndepends_on: %s\nassigned_files: %s\n---\n\n",
		yamlScalar(tk.TicketID), yamlQuoted(tk.Title), tk.Phase, yamlScalar(tk.Area),
		yamlStringList(tk.DependsOn), yamlStringList(tk.AssignedFiles))

	if tk.TicketID != "" {
		fmt.Fprintf(&b, "# %s: %s\n\n", tk.TicketID, tk.Title)
	} else {
		fmt.Fprintf(&b, "# %s\n\n", tk.Title)
	}
	blocked := "none"
	if len(tk.DependsOn) > 0 {
		blocked = strings.Join(tk.DependsOn, ", ")
	}
	fmt.Fprintf(&b, "**Blocked by:** %s\n\n", blocked)
	if body := strings.TrimSpace(tk.BodyMarkdown); body != "" {
		b.WriteString(body + "\n")
	}
	writeTicketMarkdownSections(&b, tk)
	return b.String()
}

func renderPlanMarkdown(plan model.MigrationPlan, ticketRels []string) string {
	r := plan.Readiness
	var b strings.Builder
	fmt.Fprintf(&b, "# Strangler-Fig Refactoring Plan\n\n- **Repository:** `%s`\n- **Agent-Readiness Score:** %d / 100\n- **Production Files:** %d (%d total lines, median %.1fL, max %dL)\n- **Files > 150L / > 500L:** %d / %d\n- **Grandfathered Ratchet Ceilings:** %d\n",
		plan.RepoRoot, r.Score, r.TotalProdFiles, r.TotalProdLines, r.MedianProdLines, r.MaxProdLines,
		r.FilesOver150, r.FilesOver500, len(plan.RatchetCeilings))

	if len(r.Hotspots) > 0 {
		b.WriteString("\n## Top Hotspots\n\n| File | Lines | Commits | Fan-In | ROI |\n| --- | ---: | ---: | ---: | ---: |\n")
		for _, h := range r.Hotspots {
			fmt.Fprintf(&b, "| `%s` | %d | %d | %d | %.1f |\n",
				h.RelPath, h.LineCount, h.CommitsInWindow, h.ImportFanIn, h.ROIScore)
		}
	}

	b.WriteString("\n## Phased Wave Backlog\n\n")
	if len(plan.Tickets) == 0 {
		b.WriteString("No refactoring tickets required.\n")
	} else {
		b.WriteString("| Ticket | Phase | Area | Target | Depends On |\n| --- | ---: | --- | --- | --- |\n")
		for i, tk := range plan.Tickets {
			deps := "none"
			if len(tk.DependsOn) > 0 {
				deps = strings.Join(tk.DependsOn, ", ")
			}
			fmt.Fprintf(&b, "| [%s](%s) | %d | %s | `%s` | %s |\n",
				tk.TicketID, ticketRels[i], tk.Phase, tk.Area, tk.TargetFile, deps)
		}
	}

	locked := sortedUniqueStrings(plan.LockedWiringFiles)
	b.WriteString("\n## Locked Wiring Files\n\n")
	if len(locked) == 0 {
		b.WriteString("- None\n")
	} else {
		for _, f := range locked {
			fmt.Fprintf(&b, "- `%s`\n", f)
		}
	}
	return b.String()
}
