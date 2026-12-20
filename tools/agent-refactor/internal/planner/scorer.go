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

// AGENT_UNIT: Deterministic 0-100 Agent-Readiness repository scorer and summary metrics aggregator.
package planner

import (
	"cmp"
	"math"
	"slices"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
)

const (
	scorerBaseScore      = 90.0
	scorerOverTargetMax  = 30.0
	scorerOverSevereMax  = 25.0
	scorerMonolithMax    = 25.0
	scorerChurnMax       = 20.0
	scorerAutoRegMax     = 10.0
	scorerAutoRegFullPct = 0.30
	scorerSevereMinLines = 500
	scorerChurnRefCount  = 20.0
)

type scorerStats struct {
	totalProdFiles, totalProdLines, maxProdLines int
	filesOver150, filesOver500                   int
	locOverTarget, locOverSevere                 int
	totalCommits, oversizedCommits, autoRegFiles int
	prodLineCounts                               []int
}

// ScoreRepository computes a deterministic 0-100 ReadinessReport from scanned file metrics.
func ScoreRepository(repoRoot string, files []model.FileMetrics, targetLines int) model.ReadinessReport {
	if targetLines <= 0 {
		targetLines = DefaultTargetLines
	}
	severeLines := max(scorerSevereMinLines, targetLines*3)

	var stats scorerStats
	for _, f := range files {
		if f.IsTest {
			continue
		}
		lines := max(0, f.LineCount)
		commits := max(0, f.CommitsInWindow)
		stats.totalProdFiles++
		stats.totalProdLines += lines
		stats.prodLineCounts = append(stats.prodLineCounts, lines)
		stats.maxProdLines = max(stats.maxProdLines, lines)
		if lines > DefaultTargetLines {
			stats.filesOver150++
		}
		if lines > scorerSevereMinLines {
			stats.filesOver500++
		}
		if lines > targetLines {
			stats.locOverTarget += lines
			stats.oversizedCommits += commits
		}
		if lines > severeLines {
			stats.locOverSevere += lines
		}
		stats.totalCommits += commits
		if f.Analysis != nil && f.Analysis.HasAutoRegister {
			stats.autoRegFiles++
		}
	}

	report := model.ReadinessReport{
		RepoRoot:        repoRoot,
		Score:           scorerComputeScore(stats, targetLines),
		TotalProdFiles:  stats.totalProdFiles,
		TotalProdLines:  stats.totalProdLines,
		MedianProdLines: scorerMedianLines(stats.prodLineCounts),
		MaxProdLines:    stats.maxProdLines,
		FilesOver150:    stats.filesOver150,
		FilesOver500:    stats.filesOver500,
		Hotspots:        RankHotspots(files, targetLines),
		Files:           scorerCloneSortedFiles(files),
	}
	return report
}

func scorerCloneSortedFiles(files []model.FileMetrics) []model.FileMetrics {
	if len(files) == 0 {
		return nil
	}
	out := slices.Clone(files)
	slices.SortFunc(out, func(a, b model.FileMetrics) int {
		if c := strings.Compare(a.RelPath, b.RelPath); c != 0 {
			return c
		}
		if c := cmp.Compare(a.LineCount, b.LineCount); c != 0 {
			return c
		}
		if a.IsTest == b.IsTest {
			return 0
		}
		if a.IsTest {
			return 1
		}
		return -1
	})
	return out
}

func scorerComputeScore(st scorerStats, targetLines int) int {
	if st.totalProdFiles == 0 || st.totalProdLines == 0 {
		return int(math.Round(scorerBaseScore))
	}

	pOverTarget := scorerOverTargetMax * float64(st.locOverTarget) / float64(st.totalProdLines)
	pOverSevere := scorerOverSevereMax * float64(st.locOverSevere) / float64(st.totalProdLines)

	pMonolith := 0.0
	if st.maxProdLines > targetLines {
		excessRatio := float64(st.maxProdLines-targetLines) / float64(targetLines)
		pMonolith = scorerMonolithMax * (1.0 - math.Exp(-excessRatio/6.0))
	}

	pChurn := 0.0
	if st.oversizedCommits > 0 && st.totalCommits > 0 {
		churnShare := float64(st.oversizedCommits) / float64(st.totalCommits)
		churnIntensity := math.Min(1.0, math.Log1p(float64(st.oversizedCommits))/math.Log1p(scorerChurnRefCount))
		pChurn = scorerChurnMax * churnShare * churnIntensity
	}

	autoShare := float64(st.autoRegFiles) / float64(st.totalProdFiles)
	autoBonus := math.Min(scorerAutoRegMax, scorerAutoRegMax*(autoShare/scorerAutoRegFullPct))

	raw := scorerBaseScore - pOverTarget - pOverSevere - pMonolith - pChurn + autoBonus
	return max(0, min(100, int(math.Round(raw))))
}

func scorerMedianLines(counts []int) float64 {
	n := len(counts)
	if n == 0 {
		return 0
	}
	slices.Sort(counts)
	mid := n / 2
	if n%2 == 1 {
		return float64(counts[mid])
	}
	return float64(counts[mid-1]+counts[mid]) / 2.0
}
