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

// AGENT_UNIT: ROI hotspot ranker for oversized production files with plain-English refactoring reasons.
package planner

import (
	"cmp"
	"fmt"
	"math"
	"slices"
	"strconv"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
)

// DefaultTargetLines is the default maximum line count per production file.
const DefaultTargetLines = 150

// RankHotspots ranks production files exceeding targetLines by refactoring ROI.
func RankHotspots(files []model.FileMetrics, targetLines int) []model.HotspotRank {
	if targetLines <= 0 {
		targetLines = DefaultTargetLines
	}

	var ranked []model.HotspotRank
	for _, f := range files {
		if f.IsTest || f.LineCount <= targetLines {
			continue
		}
		commits := max(0, f.CommitsInWindow)
		fanIn := max(0, f.ImportFanIn)
		cochanges := len(f.CochangePartners)
		roi := hotspotComputeROI(f.LineCount, targetLines, commits, fanIn, cochanges)
		entry := model.HotspotRank{
			RelPath:         f.RelPath,
			LineCount:       f.LineCount,
			CommitsInWindow: commits,
			ImportFanIn:     fanIn,
			ROIScore:        roi,
			Reasons:         hotspotBuildReasons(f.LineCount, targetLines, commits, fanIn, cochanges),
		}
		ranked = append(ranked, entry)
	}

	slices.SortFunc(ranked, func(a, b model.HotspotRank) int {
		if c := cmp.Compare(b.ROIScore, a.ROIScore); c != 0 {
			return c
		}
		if c := cmp.Compare(b.LineCount, a.LineCount); c != 0 {
			return c
		}
		if c := cmp.Compare(b.CommitsInWindow, a.CommitsInWindow); c != 0 {
			return c
		}
		if c := cmp.Compare(b.ImportFanIn, a.ImportFanIn); c != 0 {
			return c
		}
		return strings.Compare(a.RelPath, b.RelPath)
	})
	return ranked
}

func hotspotComputeROI(lineCount, targetLines, commits, fanIn, cochanges int) float64 {
	excess := float64(lineCount-targetLines) / float64(targetLines)
	churnMult := 1.0 + math.Log1p(float64(commits))
	couplingMult := 1.0 + 0.15*float64(fanIn) + 0.10*float64(cochanges)
	raw := excess * 10.0 * churnMult * couplingMult
	return math.Round(raw*10000) / 10000
}

func hotspotBuildReasons(lineCount, targetLines, commits, fanIn, cochanges int) []string {
	reasons := make([]string, 0, 4)
	ratio := float64(lineCount) / float64(targetLines)
	linesText := hotspotFormatInt(lineCount)
	targetText := hotspotFormatInt(targetLines)
	switch {
	case ratio >= 2.0:
		reasons = append(reasons, fmt.Sprintf("%s lines (%dx over %sL target)", linesText, int(math.Round(ratio)), targetText))
	case ratio >= 1.05:
		reasons = append(reasons, fmt.Sprintf("%s lines (%.1fx over %sL target)", linesText, ratio, targetText))
	default:
		reasons = append(reasons, fmt.Sprintf("%s lines (over %sL target)", linesText, targetText))
	}

	if commits == 1 {
		reasons = append(reasons, "modified in 1 recent commit")
	} else if commits > 1 {
		reasons = append(reasons, fmt.Sprintf("modified in %s recent commits", hotspotFormatInt(commits)))
	}

	if fanIn == 1 {
		reasons = append(reasons, "imported by 1 file")
	} else if fanIn > 1 {
		reasons = append(reasons, fmt.Sprintf("imported by %s files", hotspotFormatInt(fanIn)))
	}

	if cochanges == 1 {
		reasons = append(reasons, "frequently co-changed with 1 other file")
	} else if cochanges > 1 {
		reasons = append(reasons, fmt.Sprintf("frequently co-changed with %s other files", hotspotFormatInt(cochanges)))
	}
	return reasons
}

func hotspotFormatInt(n int) string {
	neg := n < 0
	s := strconv.Itoa(n)
	if neg {
		s = s[1:]
	}
	if len(s) <= 3 {
		if neg {
			return "-" + s
		}
		return s
	}
	var b strings.Builder
	if neg {
		b.WriteByte('-')
	}
	rem := len(s) % 3
	if rem > 0 {
		b.WriteString(s[:rem])
	}
	for i := rem; i < len(s); i += 3 {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(s[i : i+3])
	}
	return b.String()
}
