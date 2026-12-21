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

// AGENT_UNIT: Unified diff deletion/addition run extractor and rolling window hasher for move detection.
package classifier

import (
	"hash/fnv"
	"regexp"
	"strconv"
	"strings"
)

const minMovedNonBlankLines = 5

var moveHunkRe = regexp.MustCompile(`^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@`)

type diffLine struct {
	num  int
	raw  string
	norm string
}

type lineRun struct {
	fileIdx int
	path    string
	lines   []diffLine
}

type delAnchor struct {
	runIdx  int
	lineIdx int
}

func extractPatchRuns(fileIdx int, path, patch string) (dels []lineRun, adds []lineRun) {
	if patch == "" {
		return nil, nil
	}
	var curDel, curAdd []diffLine
	flushDel := func() {
		if len(curDel) > 0 {
			dels = append(dels, lineRun{fileIdx: fileIdx, path: path, lines: curDel})
			curDel = nil
		}
	}
	flushAdd := func() {
		if len(curAdd) > 0 {
			adds = append(adds, lineRun{fileIdx: fileIdx, path: path, lines: curAdd})
			curAdd = nil
		}
	}
	oldNum, newNum, inHunk := 0, 0, false
	for _, line := range strings.Split(patch, "\n") {
		if m := moveHunkRe.FindStringSubmatch(line); len(m) == 3 {
			flushDel()
			flushAdd()
			oldNum, _ = strconv.Atoi(m[1])
			newNum, _ = strconv.Atoi(m[2])
			inHunk = true
			continue
		}
		if !inHunk {
			continue
		}
		switch {
		case strings.HasPrefix(line, "-") && !strings.HasPrefix(line, "--- "):
			flushAdd()
			raw := line[1:]
			curDel = append(curDel, diffLine{num: oldNum, raw: raw, norm: strings.TrimSpace(raw)})
			oldNum++
		case strings.HasPrefix(line, "+") && !strings.HasPrefix(line, "+++ "):
			flushDel()
			raw := line[1:]
			curAdd = append(curAdd, diffLine{num: newNum, raw: raw, norm: strings.TrimSpace(raw)})
			newNum++
		case strings.HasPrefix(line, " "):
			flushDel()
			flushAdd()
			oldNum++
			newNum++
		}
	}
	flushDel()
	flushAdd()
	return dels, adds
}

func indexDeletedRuns(delRuns []lineRun) map[uint64][]delAnchor {
	idx := map[uint64][]delAnchor{}
	for rIdx, run := range delRuns {
		for lIdx := range run.lines {
			if run.lines[lIdx].norm == "" {
				continue
			}
			if h, ok := windowHash(run.lines, lIdx); ok {
				idx[h] = append(idx[h], delAnchor{runIdx: rIdx, lineIdx: lIdx})
			}
		}
	}
	return idx
}

func windowHash(lines []diffLine, start int) (uint64, bool) {
	h := fnv.New64a()
	seen := 0
	for i := start; i < len(lines) && seen < minMovedNonBlankLines; i++ {
		if lines[i].norm == "" {
			continue
		}
		_, _ = h.Write([]byte(lines[i].norm))
		_, _ = h.Write([]byte{0})
		seen++
	}
	return h.Sum64(), seen == minMovedNonBlankLines
}
