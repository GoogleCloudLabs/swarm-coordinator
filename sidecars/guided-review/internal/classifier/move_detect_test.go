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

package classifier

import (
	"testing"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
)

func TestDetectMovedBlocksExactMove(t *testing.T) {
	files := []model.FileEntry{
		{
			Path: "pkg/old.go",
			Patch: "@@ -10,7 +10,1 @@\n" +
				" package pkg\n" +
				"-func helper(x int) int {\n" +
				"-	if x < 0 {\n" +
				"-		return -x\n" +
				"-	}\n" +
				"-	return x * 2\n" +
				"-}",
		},
		{
			Path: "pkg/new.go",
			Patch: "@@ -0,0 +1,8 @@\n" +
				"+package pkg\n" +
				"+\n" +
				"+func helper(x int) int {\n" +
				"+	if x < 0 {\n" +
				"+		return -x\n" +
				"+	}\n" +
				"+	return x * 2\n" +
				"+}",
		},
	}

	DetectMovedBlocks(files)
	if len(files[0].MovedBlocks) != 0 {
		t.Fatalf("expected 0 moved blocks on source file, got %+v", files[0].MovedBlocks)
	}
	if len(files[1].MovedBlocks) != 1 {
		t.Fatalf("expected 1 moved block on dest file, got %+v", files[1].MovedBlocks)
	}
	got := files[1].MovedBlocks[0]
	want := model.MovedBlock{
		StartLine:       3,
		EndLine:         8,
		SourcePath:      "pkg/old.go",
		SourceStartLine: 11,
		SourceEndLine:   16,
		Exact:           true,
	}
	if got != want {
		t.Fatalf("got %+v, want %+v", got, want)
	}
}

func TestDetectMovedBlocksModifiedInsideLeavesChangedLineVisible(t *testing.T) {
	files := []model.FileEntry{
		{
			Path: "pkg/monolith.go",
			Patch: "@@ -20,11 +20,0 @@\n" +
				"-line1()\n" +
				"-line2()\n" +
				"-line3()\n" +
				"-line4()\n" +
				"-line5()\n" +
				"-oldBehavior()\n" +
				"-line6()\n" +
				"-line7()\n" +
				"-line8()\n" +
				"-line9()\n" +
				"-line10()",
		},
		{
			Path: "pkg/split.go",
			Patch: "@@ -0,0 +1,11 @@\n" +
				"+line1()\n" +
				"+line2()\n" +
				"+line3()\n" +
				"+line4()\n" +
				"+line5()\n" +
				"+newBehavior()\n" +
				"+line6()\n" +
				"+line7()\n" +
				"+line8()\n" +
				"+line9()\n" +
				"+line10()",
		},
	}

	DetectMovedBlocks(files)
	blocks := files[1].MovedBlocks
	if len(blocks) != 2 {
		t.Fatalf("expected 2 moved blocks around modified line 6, got %+v", blocks)
	}
	if blocks[0].StartLine != 1 || blocks[0].EndLine != 5 {
		t.Fatalf("first block = %+v, want lines 1..5", blocks[0])
	}
	if blocks[1].StartLine != 7 || blocks[1].EndLine != 11 {
		t.Fatalf("second block = %+v, want lines 7..11", blocks[1])
	}
}

func TestDetectMovedBlocksWhitespaceNormalizedAndThreshold(t *testing.T) {
	files := []model.FileEntry{
		{
			Path: "pkg/src.go",
			Patch: "@@ -1,9 +1,0 @@\n" +
				"-  a := 1\n" +
				"-  b := 2\n" +
				"-  c := 3\n" +
				"-  d := 4\n" +
				"-  e := 5\n" +
				"-short1()\n" +
				"-short2()\n" +
				"-short3()\n" +
				"-short4()",
		},
		{
			Path: "pkg/dst.go",
			Patch: "@@ -0,0 +1,5 @@\n" +
				"+\ta := 1\n" +
				"+\tb := 2\n" +
				"+\tc := 3\n" +
				"+\td := 4\n" +
				"+\te := 5",
		},
		{
			Path: "pkg/too_short.go",
			Patch: "@@ -0,0 +1,4 @@\n" +
				"+short1()\n" +
				"+short2()\n" +
				"+short3()\n" +
				"+short4()",
		},
	}

	DetectMovedBlocks(files)
	if len(files[1].MovedBlocks) != 1 {
		t.Fatalf("expected 1 re-indented moved block, got %+v", files[1].MovedBlocks)
	}
	if files[1].MovedBlocks[0].Exact {
		t.Fatalf("expected Exact=false for re-indented move, got true")
	}
	if len(files[2].MovedBlocks) != 0 {
		t.Fatalf("expected 0 moved blocks below 5-line threshold, got %+v", files[2].MovedBlocks)
	}
}

func TestDetectMovedBlocksIgnoresSameFile(t *testing.T) {
	files := []model.FileEntry{
		{
			Path: "pkg/same.go",
			Patch: "@@ -1,5 +1,0 @@\n" +
				"-a := 1\n" +
				"-b := 2\n" +
				"-c := 3\n" +
				"-d := 4\n" +
				"-e := 5\n" +
				"@@ -20,0 +15,5 @@\n" +
				"+a := 1\n" +
				"+b := 2\n" +
				"+c := 3\n" +
				"+d := 4\n" +
				"+e := 5",
		},
		{
			Path:  "pkg/other.go",
			Patch: "@@ -1,1 +1,2 @@\n package pkg\n+const X = 1",
		},
	}
	DetectMovedBlocks(files)
	if len(files[0].MovedBlocks) != 0 {
		t.Fatalf("expected same-file move to be ignored, got %+v", files[0].MovedBlocks)
	}
}
