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

// AGENT_UNIT: Cross-file moved code block matcher over unified diff hunks using pure Go stdlib.
package classifier

import "github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"

// DetectMovedBlocks scans deleted and added hunks across files in the same bundle
// and attaches MovedBlocks metadata to destination files for blocks of 5+ non-blank lines.
func DetectMovedBlocks(files []model.FileEntry) {
	if len(files) < 2 {
		return
	}
	var delRuns, addRuns []lineRun
	for i := range files {
		files[i].MovedBlocks = nil
		dels, adds := extractPatchRuns(i, files[i].Path, files[i].Patch)
		delRuns = append(delRuns, dels...)
		addRuns = append(addRuns, adds...)
	}
	if len(delRuns) == 0 || len(addRuns) == 0 {
		return
	}
	index := indexDeletedRuns(delRuns)
	for _, addRun := range addRuns {
		blocks := matchAddedRun(addRun, delRuns, index)
		if len(blocks) > 0 {
			files[addRun.fileIdx].MovedBlocks = append(files[addRun.fileIdx].MovedBlocks, blocks...)
		}
	}
}

func matchAddedRun(addRun lineRun, delRuns []lineRun, idx map[uint64][]delAnchor) []model.MovedBlock {
	var out []model.MovedBlock
	for i := 0; i < len(addRun.lines); {
		if addRun.lines[i].norm == "" {
			i++
			continue
		}
		h, ok := windowHash(addRun.lines, i)
		if !ok {
			break
		}
		best, span := bestMoveMatch(addRun, i, delRuns, idx[h])
		if span == 0 {
			i++
			continue
		}
		out = append(out, best)
		i += span
	}
	return out
}

func bestMoveMatch(addRun lineRun, addStart int, delRuns []lineRun, cands []delAnchor) (model.MovedBlock, int) {
	var best model.MovedBlock
	bestNB, bestSpan := 0, 0
	for _, c := range cands {
		delRun := delRuns[c.runIdx]
		if delRun.fileIdx == addRun.fileIdx {
			continue
		}
		nb, span, exact := extendMatch(addRun.lines[addStart:], delRun.lines[c.lineIdx:])
		if nb < minMovedNonBlankLines {
			continue
		}
		cand := model.MovedBlock{
			StartLine:       addRun.lines[addStart].num,
			EndLine:         addRun.lines[addStart+span-1].num,
			SourcePath:      delRun.path,
			SourceStartLine: delRun.lines[c.lineIdx].num,
			SourceEndLine:   delRun.lines[c.lineIdx+span-1].num,
			Exact:           exact,
		}
		if betterMatch(nb, cand, bestNB, best) {
			best, bestNB, bestSpan = cand, nb, span
		}
	}
	return best, bestSpan
}

func extendMatch(addLines, delLines []diffLine) (nonBlank int, span int, exact bool) {
	limit := min(len(addLines), len(delLines))
	lastNB, nb := 0, 0
	for k := 0; k < limit; k++ {
		if addLines[k].norm != delLines[k].norm {
			break
		}
		if addLines[k].norm != "" {
			nb++
			lastNB = k + 1
		}
	}
	exact = true
	for k := 0; k < lastNB; k++ {
		if addLines[k].raw != delLines[k].raw {
			exact = false
			break
		}
	}
	return nb, lastNB, exact
}

func betterMatch(nb int, cand model.MovedBlock, bestNB int, best model.MovedBlock) bool {
	if nb != bestNB {
		return nb > bestNB
	}
	if cand.Exact != best.Exact {
		return cand.Exact
	}
	if cand.SourcePath != best.SourcePath {
		return cand.SourcePath < best.SourcePath
	}
	return cand.SourceStartLine < best.SourceStartLine
}
