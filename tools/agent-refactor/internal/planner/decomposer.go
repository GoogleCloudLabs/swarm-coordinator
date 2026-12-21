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

// AGENT_UNIT: Strangler-fig decomposition planner transforming ReadinessReport into phased MigrationPlan.
package planner

import (
	"fmt"
	"path"
	"slices"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
)

// DefaultMaxHotspots is the default maximum number of hotspots decomposed per plan.
const DefaultMaxHotspots = 5

// DefaultMaxLeavesPerHotspot caps Phase 2 leaf tickets emitted per hotspot monolith.
const DefaultMaxLeavesPerHotspot = 12

const (
	defaultMinLeavesPerHotspot = 3
	leafLinesPerTicket         = 500
)

// PlanOptions configures hotspot, Phase 2 leaf, and unit-line caps for BuildPlanWithOptions.
type PlanOptions struct {
	MaxHotspots, MaxLeavesPerHotspot, MaxUnitLines int
}

// BuildPlan transforms a ReadinessReport into a validated, phased strangler-fig MigrationPlan.
func BuildPlan(report model.ReadinessReport, maxHotspots int) (model.MigrationPlan, error) {
	return BuildPlanWithOptions(report, PlanOptions{MaxHotspots: maxHotspots, MaxUnitLines: DefaultTargetLines})
}

// BuildPlanWithOptions transforms a ReadinessReport into a MigrationPlan using explicit or size-scaled caps.
func BuildPlanWithOptions(report model.ReadinessReport, opts PlanOptions) (model.MigrationPlan, error) {
	opts.MaxHotspots = decomposerPositiveOr(opts.MaxHotspots, DefaultMaxHotspots)
	opts.MaxUnitLines = decomposerPositiveOr(opts.MaxUnitLines, DefaultTargetLines)
	fileIndex, ratchet := decomposerIndexAndRatchet(report.Files, report.Hotspots)
	selected := decomposerSelectHotspots(report, opts.MaxHotspots, fileIndex)
	if len(selected) == 0 {
		return model.MigrationPlan{RepoRoot: report.RepoRoot, Readiness: report, RatchetCeilings: ratchet}, nil
	}
	pyRepo, usedPhase0, usedPhase2, locked := decomposerDetectPyRepo(report), make(map[string]bool, len(selected)), make(map[string]bool, len(selected)*4), make([]string, 0, len(selected))
	for _, h := range selected {
		usedPhase2[h.RelPath], locked = true, append(locked, h.RelPath)
	}
	slices.Sort(locked)
	locked = slices.Compact(locked)
	var rawTickets []model.RefactorTicket
	for idx, h := range selected {
		fm, lang := fileIndex[h.RelPath], ""
		if lang = fm.Language; lang == "" && fm.Analysis != nil {
			lang = fm.Analysis.Language
		}
		rawTickets = append(rawTickets, decomposerEmitHotspot(idx, h.RelPath, lang, max(h.LineCount, fm.LineCount), opts, fm.Analysis, pyRepo, usedPhase0, usedPhase2)...)
	}
	validated, err := ValidateWaveGraph(rawTickets)
	if err != nil {
		return model.MigrationPlan{}, err
	}
	decomposerAttachTestRefs(report, locked, validated)
	decomposerAttachViteTestInclude(report, validated)
	return model.MigrationPlan{RepoRoot: report.RepoRoot, Readiness: report, Tickets: validated, LockedWiringFiles: locked, RatchetCeilings: ratchet}, nil
}

func decomposerPositiveOr(v, fallback int) int {
	if v <= 0 {
		return fallback
	}
	return v
}

func decomposerIndexAndRatchet(files []model.FileMetrics, hotspots []model.HotspotRank) (map[string]model.FileMetrics, map[string]int) {
	index, tests, ratchet := make(map[string]model.FileMetrics, len(files)), make(map[string]bool), make(map[string]int)
	for _, f := range files {
		if clean := path.Clean(strings.TrimSpace(f.RelPath)); clean == "" || clean == "." {
			continue
		} else if f.IsTest {
			tests[clean] = true
		} else if index[clean] = f; f.LineCount > DefaultTargetLines {
			ratchet[clean] = max(ratchet[clean], f.LineCount)
		}
	}
	for _, h := range hotspots {
		if clean := path.Clean(strings.TrimSpace(h.RelPath)); clean != "" && clean != "." && !tests[clean] && h.LineCount > DefaultTargetLines {
			ratchet[clean] = max(ratchet[clean], h.LineCount)
		}
	}
	if len(ratchet) == 0 {
		return index, nil
	}
	return index, ratchet
}

func decomposerSelectHotspots(report model.ReadinessReport, maxHotspots int, fileIndex map[string]model.FileMetrics) []model.HotspotRank {
	source := report.Hotspots
	if len(source) == 0 {
		source = RankHotspots(report.Files, DefaultTargetLines)
	}
	selected, seen := make([]model.HotspotRank, 0, min(maxHotspots, len(source))), make(map[string]bool, len(source))
	for _, h := range source {
		clean := path.Clean(strings.TrimSpace(h.RelPath))
		lines := max(h.LineCount, fileIndex[clean].LineCount)
		if clean == "" || clean == "." || seen[clean] || lines <= DefaultTargetLines {
			continue
		}
		seen[clean], h.RelPath, h.LineCount = true, clean, lines
		if selected = append(selected, h); len(selected) >= maxHotspots {
			break
		}
	}
	return selected
}

func decomposerLeafBudget(lines int) int {
	return min(DefaultMaxLeavesPerHotspot, max(defaultMinLeavesPerHotspot, lines/leafLinesPerTicket))
}

func decomposerEmitHotspot(idx int, target, lang string, lines int, opts PlanOptions, analysis *model.FileAnalysis, pyRepo decomposerPyRepo, usedPhase0, usedPhase2 map[string]bool) []model.RefactorTicket {
	maxLeaves := opts.MaxLeavesPerHotspot
	if maxLeaves <= 0 {
		maxLeaves = decomposerLeafBudget(lines)
	}
	p, leaves := decomposerProfileFor(lang, target), decomposerProposeLeaves(lines, maxLeaves, analysis)
	p0ID, p1ID, p3ID, charFile := fmt.Sprintf("h%d-p0", idx), fmt.Sprintf("h%d-p1", idx), fmt.Sprintf("h%d-p3", idx), decomposerFormatPath(target, p.charFmt, p.pascal)
	p0AC := []string{fmt.Sprintf("Lock behavior of %s in %s", target, charFile), fmt.Sprintf("Record %d-line ratchet ceiling for %s", lines, target)}
	p1AC, p1Body := []string{fmt.Sprintf("Introduce %s (%s)", p.seamName, p.seamDetails), fmt.Sprintf("Keep each contract/registry file <= %d lines", opts.MaxUnitLines)}, fmt.Sprintf("Phase 1 seam for `%s`. Extract shared contracts and %s (%s).", target, p.seamName, p.seamDetails)
	p3AC, p3Body := []string{fmt.Sprintf("Delegate `%s` to %s (<= %d lines)", target, p.seamName, opts.MaxUnitLines), fmt.Sprintf("Add `%s` to locked wiring files", target)}, fmt.Sprintf("Phase 3 finalization for `%s`. Delegate through %s (<= %d lines) and lock as wiring facade.", target, p.seamName, opts.MaxUnitLines)
	if p.isPython {
		charFile = decomposerPythonCharFile(target, pyRepo, usedPhase0)
		p0AC[0] = fmt.Sprintf("Lock behavior of %s in %s", target, charFile)
		if pyRepo.needsCovOmit {
			p0AC = append(p0AC, pyCoverageOmitAC)
		}
		ac1, s1 := decomposerPythonPhaseFilter(target, 1)
		ac3, s3 := decomposerPythonPhaseFilter(target, 3)
		p1AC, p1Body, p3AC, p3Body = append(p1AC, ac1), p1Body+s1, append(p3AC, ac3), p3Body+s3
	}
	p3AC, p3Body = decomposerApplyPhase3Guidance(target, lines, opts.MaxUnitLines, p3AC, p3Body)
	tickets := make([]model.RefactorTicket, 0, 3+len(leaves))
	tickets = append(tickets,
		decomposerTicket(p0ID, 0, "characterization", target, []string{charFile}, nil, fmt.Sprintf("Add characterization tests and ratchet ceiling for %s", target), p0AC, fmt.Sprintf("Phase 0 safety net for `%s` (%dL). Lock behavior in `%s` and record a %d-line ratchet ceiling.", target, lines, charFile, lines)),
		decomposerTicket(p1ID, 1, "contracts-and-registry", target, []string{decomposerFormatPath(target, p.contractFmt, p.pascal), decomposerFormatPath(target, p.registryFmt, p.pascal)}, []string{p0ID}, fmt.Sprintf("Extract contracts and %s for %s", p.seamName, target), p1AC, p1Body),
	)
	p2IDs := make([]string, 0, len(leaves))
	for li, leaf := range leaves {
		p2ID := fmt.Sprintf("h%d-p2-%d", idx, li)
		p2IDs = append(p2IDs, p2ID)
		tickets = append(tickets, decomposerBuildLeafTicket(p2ID, p1ID, target, leaf, p, opts.MaxUnitLines, pyRepo.useTestsUnit, usedPhase2))
	}
	return append(tickets, decomposerTicket(p3ID, 3, "slim-facade-and-lock", target, []string{target}, p2IDs, fmt.Sprintf("Slim %s to <=%dL facade and lock wiring", target, opts.MaxUnitLines), p3AC, p3Body))
}

func decomposerTicket(id string, phase int, area, target string, assigned, deps []string, title string, ac []string, body string) model.RefactorTicket {
	return model.RefactorTicket{TicketID: id, Phase: phase, Area: area, TargetFile: target, AssignedFiles: assigned, DependsOn: deps, Title: title, AcceptanceCriteria: ac, BodyMarkdown: body}
}
