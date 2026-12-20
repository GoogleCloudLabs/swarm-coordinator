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

// AGENT_UNIT: Domain cohesion clustering, symbol stem extraction, and max-leaves cap packing.
package planner

import (
	"cmp"
	"slices"
	"strings"
	"unicode"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
)

const (
	cohesionTargetLines = 140
	cohesionVerbs       = " add build calc check compute create delete do emit fetch find format from get handle has init is list load log make new on parse process read remove render run save send set to update validate write "
)

func decomposerSymbolDomainKey(sym model.SymbolInfo, routeKeys []string) string {
	if key := decomposerSanitizeSlug(sym.ClusterHint); key != "" {
		return key
	}
	lowName := strings.ToLower(sym.Name)
	for _, rk := range routeKeys {
		if strings.Contains(lowName, rk) {
			return rk
		}
	}
	tokens := decomposerSplitTokens(sym.Name)
	if len(tokens) > 1 && strings.Contains(cohesionVerbs, " "+tokens[0]+" ") {
		tokens = tokens[1:]
	}
	stem := ""
	if len(tokens) > 0 {
		stem = decomposerSanitizeSlug(tokens[0])
	}
	return cmp.Or(stem, decomposerSanitizeSlug(sym.Kind), "core")
}

func decomposerSplitTokens(name string) []string {
	runes, start, tokens := []rune(strings.TrimSpace(name)), -1, []string(nil)
	for i, r := range runes {
		if !unicode.IsLetter(r) && !unicode.IsDigit(r) {
			if start >= 0 {
				tokens, start = append(tokens, strings.ToLower(string(runes[start:i]))), -1
			}
		} else if start < 0 {
			start = i
		} else if prev := runes[i-1]; unicode.IsUpper(r) && (unicode.IsLower(prev) || unicode.IsDigit(prev) || (unicode.IsUpper(prev) && i+1 < len(runes) && unicode.IsLower(runes[i+1]))) {
			tokens, start = append(tokens, strings.ToLower(string(runes[start:i]))), i
		}
	}
	if start >= 0 {
		tokens = append(tokens, strings.ToLower(string(runes[start:])))
	}
	return tokens
}

func decomposerPrefixStem(slug string) string {
	stem, _, _ := strings.Cut(decomposerSanitizeSlug(slug), "_")
	return stem
}

func decomposerRouteMatchesSlug(routeKey, slug string) bool {
	rk, sk := decomposerSanitizeSlug(routeKey), decomposerSanitizeSlug(slug)
	singular := strings.TrimSuffix(rk, "s")
	return rk != "" && sk != "" && (rk == sk || strings.HasPrefix(sk, rk) || (len(singular) >= 3 && strings.HasPrefix(sk, singular)))
}

func decomposerCoalesceAndCap(leaves []decomposerLeaf, maxLeaves int, coalesceUnderTarget bool) []decomposerLeaf {
	if maxLeaves <= 0 {
		maxLeaves = DefaultMaxLeavesPerHotspot
	}
	out := slices.Clone(leaves)
	slices.SortFunc(out, decomposerCompareLeaves)
	for i, j, stem := decomposerFindMergePair(out, true); coalesceUnderTarget && i >= 0; i, j, stem = decomposerFindMergePair(out, true) {
		out[i], out = decomposerMergeLeaves(out[i], out[j], stem), slices.Delete(out, j, j+1)
	}
	for len(out) > maxLeaves {
		if i, j, stem := decomposerFindMergePair(out, false); i >= 0 {
			out[i], out = decomposerMergeLeaves(out[i], out[j], stem), slices.Delete(out, j, j+1)
			continue
		}
		slices.SortFunc(out, decomposerCompareLeaves)
		best, bestCost := 0, out[0].estLines+out[1].estLines
		for i := 1; i+1 < len(out); i++ {
			if cost := out[i].estLines + out[i+1].estLines; cost < bestCost {
				best, bestCost = i, cost
			}
		}
		out[best], out = decomposerMergeLeaves(out[best], out[best+1], ""), slices.Delete(out, best+1, best+2)
	}
	slices.SortFunc(out, decomposerCompareLeaves)
	return out
}

func decomposerFindMergePair(leaves []decomposerLeaf, underTarget bool) (int, int, string) {
	stems := make([]string, len(leaves))
	for i, l := range leaves {
		stems[i] = decomposerPrefixStem(l.slug)
	}
	bestI, bestJ, bestCost, bestStem := -1, -1, 0, ""
	for i := range leaves {
		for j := i + 1; j < len(leaves); j++ {
			if stems[i] != "" && stems[j] == stems[i] {
				if cost := leaves[i].estLines + leaves[j].estLines; (!underTarget || cost <= cohesionTargetLines) && (bestI < 0 || cost < bestCost || (cost == bestCost && stems[i] < bestStem)) {
					bestI, bestJ, bestCost, bestStem = i, j, cost, stems[i]
				}
			}
		}
	}
	return bestI, bestJ, bestStem
}

func decomposerCompareLeaves(a, b decomposerLeaf) int {
	return cmp.Or(cmp.Compare(a.startLine, b.startLine), cmp.Compare(a.endLine, b.endLine), strings.Compare(a.slug, b.slug))
}

func decomposerMergeLeaves(a, b decomposerLeaf, baseSlug string) decomposerLeaf {
	if decomposerCompareLeaves(a, b) > 0 {
		a, b = b, a
	}
	slug := baseSlug
	if slug == "" {
		sa, sb := decomposerPrefixStem(a.slug), decomposerPrefixStem(b.slug)
		if slug = cmp.Or(a.slug, sb, "core"); sa != "" && sa == sb {
			slug = sa
		} else if sa != "" && sb != "" && !strings.Contains(a.slug, "_") && len(sa)+1+len(sb) <= 32 {
			slug = sa + "_" + sb
		}
	}
	start := min(a.startLine, b.startLine)
	if a.startLine == 0 || b.startLine == 0 {
		start = max(a.startLine, b.startLine)
	}
	return decomposerLeaf{slug: slug, symbols: decomposerAppendUnique(a.symbols, b.symbols), routes: decomposerAppendUnique(a.routes, b.routes), estLines: a.estLines + b.estLines, startLine: start, endLine: max(a.endLine, b.endLine)}
}

func decomposerAppendUnique(base, extra []string) []string {
	seen, out := make(map[string]bool, len(base)+len(extra)), make([]string, 0, len(base)+len(extra))
	for _, list := range [2][]string{base, extra} {
		for _, s := range list {
			if !seen[s] {
				seen[s], out = true, append(out, s)
			}
		}
	}
	return out
}
