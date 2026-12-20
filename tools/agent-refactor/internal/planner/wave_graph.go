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

// AGENT_UNIT: Wave dependency graph validator, Phase 2 disjointness checker, and RF-NNN ID assigner.
package planner

import (
	"cmp"
	"fmt"
	"path"
	"slices"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
)

// ValidateWaveGraph validates DAG acyclicity, phase ordering, and Phase 2 disjointness,
// returning cloned tickets in deterministic topological order with canonical RF-NNN IDs.
func ValidateWaveGraph(tickets []model.RefactorTicket) ([]model.RefactorTicket, error) {
	if len(tickets) == 0 {
		return nil, nil
	}
	idToIdx := make(map[string]int, len(tickets))
	for i, tk := range tickets {
		if strings.TrimSpace(tk.TicketID) == "" {
			return nil, fmt.Errorf("ticket at index %d has empty ticket_id", i)
		}
		if _, exists := idToIdx[tk.TicketID]; exists {
			return nil, fmt.Errorf("duplicate ticket_id %q in wave graph", tk.TicketID)
		}
		idToIdx[tk.TicketID] = i
	}
	if err := waveCheckPhase2Disjoint(tickets); err != nil {
		return nil, err
	}
	adj, inDeg, err := waveBuildDAG(tickets, idToIdx)
	if err != nil {
		return nil, err
	}
	order, err := waveTopoSort(tickets, adj, inDeg)
	if err != nil {
		return nil, err
	}
	return waveAssignCanonicalIDs(tickets, order), nil
}

func waveCheckPhase2Disjoint(tickets []model.RefactorTicket) error {
	var indices []int
	for i, tk := range tickets {
		if tk.Phase == 2 {
			indices = append(indices, i)
		}
	}
	slices.SortFunc(indices, func(a, b int) int { return waveCompareTickets(tickets[a], tickets[b]) })
	owners := make(map[string]string)
	for _, idx := range indices {
		for _, raw := range tickets[idx].AssignedFiles {
			trimmed := strings.TrimSpace(raw)
			if trimmed == "" {
				continue
			}
			clean := path.Clean(trimmed)
			if prev, exists := owners[clean]; exists && prev != tickets[idx].TicketID {
				return fmt.Errorf("phase 2 assigned_files overlap on %q between %q and %q (must be disjoint)", clean, prev, tickets[idx].TicketID)
			}
			owners[clean] = tickets[idx].TicketID
		}
	}
	return nil
}

func waveBuildDAG(tickets []model.RefactorTicket, idToIdx map[string]int) ([][]int, []int, error) {
	adj, inDeg := make([][]int, len(tickets)), make([]int, len(tickets))
	for i, tk := range tickets {
		seen := make(map[string]bool, len(tk.DependsOn))
		for _, dep := range tk.DependsOn {
			if seen[dep] {
				continue
			}
			seen[dep] = true
			if dep == tk.TicketID {
				return nil, nil, fmt.Errorf("wave graph dependency cycle: ticket %q depends on itself", tk.TicketID)
			}
			depIdx, ok := idToIdx[dep]
			if !ok {
				return nil, nil, fmt.Errorf("ticket %q depends on unknown ticket %q", tk.TicketID, dep)
			}
			if tickets[depIdx].Phase > tk.Phase {
				return nil, nil, fmt.Errorf("phase inversion: ticket %q (phase %d) depends on %q (phase %d)", tk.TicketID, tk.Phase, dep, tickets[depIdx].Phase)
			}
			adj[depIdx] = append(adj[depIdx], i)
			inDeg[i]++
		}
	}
	return adj, inDeg, nil
}

func waveTopoSort(tickets []model.RefactorTicket, adj [][]int, inDeg []int) ([]int, error) {
	ready, order := make([]int, 0, len(tickets)), make([]int, 0, len(tickets))
	for i, deg := range inDeg {
		if deg == 0 {
			ready = append(ready, i)
		}
	}
	cmpIdx := func(a, b int) int { return waveCompareTickets(tickets[a], tickets[b]) }
	for slices.SortFunc(ready, cmpIdx); len(ready) > 0; slices.SortFunc(ready, cmpIdx) {
		curr := ready[0]
		ready = ready[1:]
		order = append(order, curr)
		for _, next := range adj[curr] {
			if inDeg[next]--; inDeg[next] == 0 {
				ready = append(ready, next)
			}
		}
	}
	if len(order) != len(tickets) {
		var stuck []string
		for i, deg := range inDeg {
			if deg > 0 {
				stuck = append(stuck, tickets[i].TicketID)
			}
		}
		slices.Sort(stuck)
		return nil, fmt.Errorf("wave graph contains a dependency cycle involving: %s", strings.Join(stuck, ", "))
	}
	return order, nil
}

func waveAssignCanonicalIDs(tickets []model.RefactorTicket, order []int) []model.RefactorTicket {
	oldToNew, out := make(map[string]string, len(order)), make([]model.RefactorTicket, len(order))
	for pos, idx := range order {
		oldToNew[tickets[idx].TicketID] = fmt.Sprintf("RF-%03d", pos+1)
	}
	for pos, idx := range order {
		tk := tickets[idx]
		tk.TicketID = oldToNew[tk.TicketID]
		tk.AssignedFiles, tk.AcceptanceCriteria = slices.Clone(tk.AssignedFiles), slices.Clone(tk.AcceptanceCriteria)
		var remapped []string
		for _, dep := range tk.DependsOn {
			remapped = append(remapped, oldToNew[dep])
		}
		slices.Sort(remapped)
		tk.DependsOn = slices.Compact(remapped)
		out[pos] = tk
	}
	return out
}

func waveCompareTickets(a, b model.RefactorTicket) int {
	return cmp.Or(cmp.Compare(a.Phase, b.Phase), strings.Compare(a.TargetFile, b.TargetFile),
		strings.Compare(a.Area, b.Area), strings.Compare(a.Title, b.Title),
		strings.Compare(strings.Join(a.AssignedFiles, ","), strings.Join(b.AssignedFiles, ",")), strings.Compare(a.TicketID, b.TicketID))
}
