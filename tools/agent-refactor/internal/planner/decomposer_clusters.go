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

// AGENT_UNIT: Cohesive <=150L leaf module clusterer driven by Analysis.Symbols and Analysis.Routes.
package planner

import (
	"cmp"
	"fmt"
	"slices"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
)

type decomposerLeaf struct {
	slug                         string
	symbols, routes              []string
	estLines, startLine, endLine int
}

func decomposerProposeLeaves(lineCount, maxLeaves int, analysis *model.FileAnalysis) []decomposerLeaf {
	routeGroups := decomposerGroupRoutes(analysis)
	if analysis != nil && len(analysis.Symbols) > 0 {
		return decomposerCoalesceAndCap(decomposerClusterSymbols(analysis.Symbols, routeGroups), maxLeaves, true)
	}
	if len(routeGroups) > 0 {
		return decomposerCoalesceAndCap(decomposerLeavesFromRoutes(lineCount, routeGroups), maxLeaves, false)
	}
	if maxLeaves <= 0 {
		maxLeaves = DefaultMaxLeavesPerHotspot
	}
	count, total := max(1, min(maxLeaves, max(2, (lineCount+DefaultTargetLines-1)/DefaultTargetLines))), max(1, lineCount)
	leaves := make([]decomposerLeaf, 0, count)
	for i := 0; i < count; i++ {
		start, end := (i*total)/count+1, max((i*total)/count+1, ((i+1)*total)/count)
		leaves = append(leaves, decomposerLeaf{slug: fmt.Sprintf("part%d", i+1), estLines: end - start + 1, startLine: start, endLine: end})
	}
	return leaves
}

func decomposerClusterSymbols(symbols []model.SymbolInfo, routeGroups map[string][]string) []decomposerLeaf {
	byCluster, routeKeys := map[string][]model.SymbolInfo{}, decomposerSortedKeys(routeGroups)
	for _, sym := range symbols {
		key := decomposerSymbolDomainKey(sym, routeKeys)
		byCluster[key] = append(byCluster[key], sym)
	}
	var leaves []decomposerLeaf
	consumed := map[string]bool{}
	for _, key := range decomposerSortedKeys(byCluster) {
		syms := slices.Clone(byCluster[key])
		slices.SortFunc(syms, func(a, b model.SymbolInfo) int {
			return cmp.Or(cmp.Compare(a.StartLine, b.StartLine), cmp.Compare(a.EndLine, b.EndLine), strings.Compare(a.Name, b.Name))
		})
		leaves, consumed[key] = append(leaves, decomposerPackChunks(key, syms, routeGroups[key])...), len(routeGroups[key]) > 0
	}
	for _, rk := range routeKeys {
		if !consumed[rk] {
			if idx := slices.IndexFunc(leaves, func(l decomposerLeaf) bool { return decomposerRouteMatchesSlug(rk, l.slug) }); idx >= 0 {
				leaves[idx].routes = decomposerAppendUnique(leaves[idx].routes, routeGroups[rk])
			} else {
				leaves = append(leaves, decomposerLeaf{slug: rk, routes: slices.Clone(routeGroups[rk]), estLines: 80})
			}
		}
	}
	return leaves
}

func decomposerPackChunks(key string, syms []model.SymbolInfo, routes []string) []decomposerLeaf {
	var out []decomposerLeaf
	var cur decomposerLeaf
	flush := func() {
		if len(cur.symbols) == 0 {
			return
		}
		if cur.estLines <= DefaultTargetLines {
			out, cur = append(out, cur), decomposerLeaf{}
			return
		}
		parts := (cur.estLines + DefaultTargetLines - 1) / DefaultTargetLines
		per := min(DefaultTargetLines, (cur.estLines+parts-1)/parts)
		for i := 0; i < parts; i++ {
			sl, el := cur.startLine, cur.endLine
			if sl > 0 && el >= sl {
				span := el - sl + 1
				sl, el = cur.startLine+(i*span)/parts, max(cur.startLine+(i*span)/parts, cur.startLine+((i+1)*span)/parts-1)
			}
			out = append(out, decomposerLeaf{symbols: slices.Clone(cur.symbols), estLines: per, startLine: sl, endLine: el})
		}
		cur = decomposerLeaf{}
	}
	for _, s := range syms {
		span := max(1, s.EndLine-s.StartLine+1)
		if len(cur.symbols) > 0 && cur.estLines+span > cohesionTargetLines {
			flush()
		}
		cur.symbols, cur.estLines = append(cur.symbols, s.Name), cur.estLines+span
		if s.StartLine > 0 {
			cur.startLine, cur.endLine = min(s.StartLine, cmp.Or(cur.startLine, s.StartLine)), max(cur.endLine, max(s.StartLine, s.EndLine))
		}
	}
	flush()
	for i := range out {
		if out[i].slug = key; len(out) > 1 {
			out[i].slug = fmt.Sprintf("%s_part%d", key, i+1)
		}
	}
	if len(out) > 0 && len(routes) > 0 {
		out[0].routes = slices.Clone(routes)
	}
	return out
}

func decomposerLeavesFromRoutes(lineCount int, routeGroups map[string][]string) []decomposerLeaf {
	keys := decomposerSortedKeys(routeGroups)
	estPer := max(1, (lineCount+len(keys)-1)/len(keys))
	var leaves []decomposerLeaf
	for _, k := range keys {
		parts := max(1, (estPer+DefaultTargetLines-1)/DefaultTargetLines)
		for i := 1; i <= parts; i++ {
			slug := k
			if parts > 1 {
				slug = fmt.Sprintf("%s_part%d", k, i)
			}
			leaves = append(leaves, decomposerLeaf{slug: slug, routes: slices.Clone(routeGroups[k]), estLines: min(DefaultTargetLines, max(1, estPer/parts))})
		}
	}
	return leaves
}

func decomposerGroupRoutes(analysis *model.FileAnalysis) map[string][]string {
	if analysis == nil || len(analysis.Routes) == 0 {
		return nil
	}
	groups := map[string][]string{}
	for _, r := range analysis.Routes {
		if fields := strings.Fields(r); len(fields) > 0 {
			seg := "root"
			for _, part := range strings.Split(fields[len(fields)-1], "/") {
				if low := strings.ToLower(strings.TrimSpace(part)); low != "" && low != "api" && !decomposerIsVersionSeg(low) && !strings.ContainsAny(low[:1], ":{*") {
					if s := decomposerSanitizeSlug(low); s != "" {
						seg = s
						break
					}
				}
			}
			groups[seg] = append(groups[seg], r)
		}
	}
	return groups
}
