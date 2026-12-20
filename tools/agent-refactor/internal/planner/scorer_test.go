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

package planner

import (
	"math"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
)

func TestRankHotspotsFilteringAndROI(t *testing.T) {
	files := []model.FileMetrics{
		{RelPath: "pkg/small.go", Language: "go", LineCount: 150, CommitsInWindow: 20, ImportFanIn: 10},
		{RelPath: "pkg/huge_test.go", Language: "go", LineCount: 2500, IsTest: true, CommitsInWindow: 40, ImportFanIn: 15},
		{RelPath: "pkg/edge.go", Language: "go", LineCount: 151, CommitsInWindow: 0, ImportFanIn: 0},
		{RelPath: "pkg/medium.go", Language: "go", LineCount: 400, CommitsInWindow: 5, ImportFanIn: 3},
	}

	got := RankHotspots(files, 0)
	if len(got) != 2 {
		t.Fatalf("RankHotspots(default target) returned %d items, want 2: %+v", len(got), got)
	}
	if got[0].RelPath != "pkg/medium.go" || got[1].RelPath != "pkg/edge.go" {
		t.Fatalf("unexpected hotspot order: %+v", got)
	}
	if got[0].LineCount != 400 || got[0].CommitsInWindow != 5 || got[0].ImportFanIn != 3 {
		t.Fatalf("unexpected HotspotRank fields: %+v", got[0])
	}
	if got[1].ROIScore <= 0 || math.IsNaN(got[1].ROIScore) || math.IsInf(got[1].ROIScore, 0) {
		t.Fatalf("zero-churn oversized file must have finite positive ROIScore, got %v", got[1].ROIScore)
	}

	// Custom targetLines=100 should include a 120L file and exclude 100L.
	custom := RankHotspots([]model.FileMetrics{
		{RelPath: "a.go", LineCount: 100},
		{RelPath: "b.go", LineCount: 120},
	}, 100)
	if len(custom) != 1 || custom[0].RelPath != "b.go" {
		t.Fatalf("RankHotspots(target=100) = %+v, want only b.go", custom)
	}

	// Verify ROI strictly increases with each individual factor.
	base := model.FileMetrics{RelPath: "base.go", LineCount: 300, CommitsInWindow: 0, ImportFanIn: 0}
	moreLines := base
	moreLines.LineCount = 600
	moreCommits := base
	moreCommits.CommitsInWindow = 10
	moreFanIn := base
	moreFanIn.ImportFanIn = 6
	moreCochange := base
	moreCochange.CochangePartners = []string{"x.go", "y.go", "z.go"}

	roiOf := func(f model.FileMetrics) float64 {
		res := RankHotspots([]model.FileMetrics{f}, DefaultTargetLines)
		if len(res) != 1 {
			t.Fatalf("expected 1 hotspot for %s, got %d", f.RelPath, len(res))
		}
		return res[0].ROIScore
	}

	baseROI := roiOf(base)
	if baseROI <= 0 {
		t.Fatalf("baseROI = %v, want > 0", baseROI)
	}
	if gotROI := roiOf(moreLines); gotROI <= baseROI {
		t.Errorf("moreLines ROI (%v) should be > baseROI (%v)", gotROI, baseROI)
	}
	if gotROI := roiOf(moreCommits); gotROI <= baseROI {
		t.Errorf("moreCommits ROI (%v) should be > baseROI (%v)", gotROI, baseROI)
	}
	if gotROI := roiOf(moreFanIn); gotROI <= baseROI {
		t.Errorf("moreFanIn ROI (%v) should be > baseROI (%v)", gotROI, baseROI)
	}
	if gotROI := roiOf(moreCochange); gotROI <= baseROI {
		t.Errorf("moreCochange ROI (%v) should be > baseROI (%v)", gotROI, baseROI)
	}
}

func TestRankHotspotsReasons(t *testing.T) {
	monolith := model.FileMetrics{
		RelPath:          "cmd/server.go",
		Language:         "go",
		LineCount:        1805,
		CommitsInWindow:  14,
		ImportFanIn:      9,
		CochangePartners: []string{"a.go", "b.go", "c.go"},
	}
	got := RankHotspots([]model.FileMetrics{monolith}, DefaultTargetLines)
	if len(got) != 1 {
		t.Fatalf("expected 1 hotspot, got %d", len(got))
	}
	reasons := got[0].Reasons
	wantSubstrings := []string{
		"1,805 lines (12x over 150L target)",
		"modified in 14 recent commits",
		"imported by 9 files",
		"co-changed with 3 other files",
	}
	for _, want := range wantSubstrings {
		found := false
		for _, r := range reasons {
			if strings.Contains(r, want) {
				found = true
				break
			}
		}
		if !found {
			t.Errorf("reasons %q missing expected phrase %q", reasons, want)
		}
	}

	// Singular grammar checks.
	singular := model.FileMetrics{
		RelPath:          "pkg/one.go",
		LineCount:        225,
		CommitsInWindow:  1,
		ImportFanIn:      1,
		CochangePartners: []string{"other.go"},
	}
	gotSing := RankHotspots([]model.FileMetrics{singular}, DefaultTargetLines)
	if len(gotSing) != 1 {
		t.Fatalf("expected 1 hotspot for singular, got %d", len(gotSing))
	}
	wantSingular := []string{
		"225 lines (1.5x over 150L target)",
		"modified in 1 recent commit",
		"imported by 1 file",
		"co-changed with 1 other file",
	}
	for i, want := range wantSingular {
		if i >= len(gotSing[0].Reasons) || !strings.Contains(gotSing[0].Reasons[i], want) {
			t.Errorf("singular reasons[%d] = %q, want substring %q (all: %q)", i, safeIdx(gotSing[0].Reasons, i), want, gotSing[0].Reasons)
		}
	}

	// Zero churn/fan-in/co-change omits those reasons cleanly.
	quiet := model.FileMetrics{RelPath: "pkg/quiet.go", LineCount: 300}
	gotQuiet := RankHotspots([]model.FileMetrics{quiet}, DefaultTargetLines)
	if len(gotQuiet) != 1 {
		t.Fatalf("expected 1 hotspot for quiet, got %d", len(gotQuiet))
	}
	if len(gotQuiet[0].Reasons) != 1 || gotQuiet[0].Reasons[0] != "300 lines (2x over 150L target)" {
		t.Errorf("quiet reasons = %q, want [\"300 lines (2x over 150L target)\"]", gotQuiet[0].Reasons)
	}

	// Barely over target (151L) should not display misleading "1.0x".
	barely := model.FileMetrics{RelPath: "pkg/barely.go", LineCount: 151}
	gotBarely := RankHotspots([]model.FileMetrics{barely}, DefaultTargetLines)
	if len(gotBarely) != 1 || len(gotBarely[0].Reasons) == 0 {
		t.Fatalf("expected 1 hotspot with reason for barely, got %+v", gotBarely)
	}
	if strings.Contains(gotBarely[0].Reasons[0], "1.0x") || !strings.Contains(gotBarely[0].Reasons[0], "151 lines") {
		t.Errorf("unexpected barely-over-target reason: %q", gotBarely[0].Reasons[0])
	}
}

func TestRankHotspotsDeterministicOrdering(t *testing.T) {
	tiedA := model.FileMetrics{RelPath: "a/alpha.go", LineCount: 450, CommitsInWindow: 6, ImportFanIn: 2}
	tiedB := model.FileMetrics{RelPath: "bb/beta.go", LineCount: 450, CommitsInWindow: 6, ImportFanIn: 2}
	tiedC := model.FileMetrics{RelPath: "c/gamma.go", LineCount: 450, CommitsInWindow: 6, ImportFanIn: 2}
	top := model.FileMetrics{RelPath: "z/monolith.go", LineCount: 1200, CommitsInWindow: 15, ImportFanIn: 8}
	low := model.FileMetrics{RelPath: "a/small_over.go", LineCount: 200, CommitsInWindow: 1}

	perm1 := []model.FileMetrics{tiedC, low, top, tiedA, tiedB}
	perm2 := []model.FileMetrics{tiedB, tiedA, tiedC, top, low}
	perm3 := []model.FileMetrics{low, tiedB, top, tiedC, tiedA}

	r1 := RankHotspots(perm1, DefaultTargetLines)
	r2 := RankHotspots(perm2, DefaultTargetLines)
	r3 := RankHotspots(perm3, DefaultTargetLines)

	wantPaths := []string{"z/monolith.go", "a/alpha.go", "bb/beta.go", "c/gamma.go", "a/small_over.go"}
	if len(r1) != len(wantPaths) {
		t.Fatalf("len(r1) = %d, want %d", len(r1), len(wantPaths))
	}
	for i, want := range wantPaths {
		if r1[i].RelPath != want {
			t.Errorf("r1[%d].RelPath = %q, want %q", i, r1[i].RelPath, want)
		}
	}
	if !reflect.DeepEqual(r1, r2) || !reflect.DeepEqual(r1, r3) {
		t.Errorf("RankHotspots is not permutation-invariant:\nr1=%+v\nr2=%+v\nr3=%+v", r1, r2, r3)
	}
}

func TestScoreRepositoryMetricsAndImmutability(t *testing.T) {
	input := []model.FileMetrics{
		{RelPath: "z/monolith.go", Language: "go", LineCount: 600, CommitsInWindow: 10},
		{RelPath: "a/tiny.go", Language: "go", LineCount: 60, CommitsInWindow: 1},
		{RelPath: "m/mid.go", Language: "go", LineCount: 150, CommitsInWindow: 2},
		{RelPath: "bb/small.go", Language: "go", LineCount: 120, CommitsInWindow: 1},
		{RelPath: "d/over.go", Language: "go", LineCount: 200, CommitsInWindow: 3},
		{RelPath: "t/big_test.go", Language: "go", LineCount: 1500, IsTest: true, CommitsInWindow: 50},
		{RelPath: "t/other_test.go", Language: "go", LineCount: 800, IsTest: true, CommitsInWindow: 25},
	}
	origOrder := make([]string, len(input))
	for i, f := range input {
		origOrder[i] = f.RelPath
	}

	rep := ScoreRepository("/repo/odd", input, DefaultTargetLines)
	if rep.RepoRoot != "/repo/odd" {
		t.Errorf("RepoRoot = %q, want /repo/odd", rep.RepoRoot)
	}
	if rep.TotalProdFiles != 5 {
		t.Errorf("TotalProdFiles = %d, want 5", rep.TotalProdFiles)
	}
	if rep.TotalProdLines != 1130 {
		t.Errorf("TotalProdLines = %d, want 1130", rep.TotalProdLines)
	}
	if rep.MedianProdLines != 150.0 {
		t.Errorf("MedianProdLines = %v, want 150.0", rep.MedianProdLines)
	}
	if rep.MaxProdLines != 600 {
		t.Errorf("MaxProdLines = %d, want 600", rep.MaxProdLines)
	}
	if rep.FilesOver150 != 2 {
		t.Errorf("FilesOver150 = %d, want 2", rep.FilesOver150)
	}
	if rep.FilesOver500 != 1 {
		t.Errorf("FilesOver500 = %d, want 1", rep.FilesOver500)
	}
	if len(rep.Hotspots) != 2 {
		t.Errorf("len(Hotspots) = %d, want 2", len(rep.Hotspots))
	}
	if len(rep.Files) != len(input) {
		t.Fatalf("len(rep.Files) = %d, want %d", len(rep.Files), len(input))
	}

	// Verify caller input was not reordered or aliased.
	for i, want := range origOrder {
		if input[i].RelPath != want {
			t.Errorf("input[%d].RelPath mutated to %q, want %q", i, input[i].RelPath, want)
		}
	}
	rep.Files[0].RelPath = "mutated.go"
	if slices.ContainsFunc(input, func(f model.FileMetrics) bool { return f.RelPath == "mutated.go" }) {
		t.Errorf("mutating rep.Files mutated caller input slice")
	}

	// Even number of production files median check: [80, 110, 140, 210] -> 125.0.
	evenFiles := []model.FileMetrics{
		{RelPath: "c.go", LineCount: 140},
		{RelPath: "a.go", LineCount: 80},
		{RelPath: "d.go", LineCount: 210},
		{RelPath: "b.go", LineCount: 110},
	}
	evenRep := ScoreRepository("/repo/even", evenFiles, DefaultTargetLines)
	if evenRep.MedianProdLines != 125.0 {
		t.Errorf("even MedianProdLines = %v, want 125.0", evenRep.MedianProdLines)
	}
}

func TestScoreRepositoryCalibration(t *testing.T) {
	optimizedNoAuto := []model.FileMetrics{
		{RelPath: "cmd/main.go", LineCount: 45, CommitsInWindow: 2},
		{RelPath: "internal/a.go", LineCount: 110, CommitsInWindow: 5},
		{RelPath: "internal/b.go", LineCount: 140, CommitsInWindow: 4},
		{RelPath: "internal/c.go", LineCount: 95, CommitsInWindow: 3},
		{RelPath: "internal/d.go", LineCount: 150, CommitsInWindow: 6},
	}
	repNoAuto := ScoreRepository("/repo/opt", optimizedNoAuto, DefaultTargetLines)
	if repNoAuto.Score < 85 || repNoAuto.Score > 100 {
		t.Errorf("agent-optimized repo (no auto-register) Score = %d, want in [85, 100]", repNoAuto.Score)
	}

	optimizedWithAuto := slices.Clone(optimizedNoAuto)
	optimizedWithAuto[1].Analysis = &model.FileAnalysis{HasAutoRegister: true}
	optimizedWithAuto[2].Analysis = &model.FileAnalysis{HasAutoRegister: true}
	repWithAuto := ScoreRepository("/repo/opt", optimizedWithAuto, DefaultTargetLines)
	if repWithAuto.Score <= repNoAuto.Score || repWithAuto.Score > 100 {
		t.Errorf("auto-register repo Score = %d, want > %d and <= 100", repWithAuto.Score, repNoAuto.Score)
	}

	monolithRepo := []model.FileMetrics{
		{RelPath: "internal/a.go", LineCount: 100, CommitsInWindow: 1},
		{RelPath: "internal/b.go", LineCount: 90, CommitsInWindow: 1},
		{RelPath: "internal/c.go", LineCount: 120, CommitsInWindow: 2},
		{RelPath: "internal/god_service.go", LineCount: 1805, CommitsInWindow: 24, ImportFanIn: 11},
		{RelPath: "internal/legacy_engine.go", LineCount: 1550, CommitsInWindow: 18, ImportFanIn: 7},
	}
	repMono := ScoreRepository("/repo/mono", monolithRepo, DefaultTargetLines)
	if repMono.Score < 0 || repMono.Score >= 50 {
		t.Errorf("monolithic high-churn repo Score = %d, want in [0, 49]", repMono.Score)
	}

	// Single 1,500+ line high-churn monolith alongside 10 small files must still score < 50.
	singleMono := []model.FileMetrics{
		{RelPath: "pkg/monolith.go", LineCount: 1600, CommitsInWindow: 20, ImportFanIn: 8},
	}
	for i := 0; i < 10; i++ {
		singleMono = append(singleMono, model.FileMetrics{
			RelPath:         "pkg/small_" + string(rune('a'+i)) + ".go",
			LineCount:       100,
			CommitsInWindow: 1,
		})
	}
	repSingleMono := ScoreRepository("/repo/single-mono", singleMono, DefaultTargetLines)
	if repSingleMono.Score < 0 || repSingleMono.Score >= 50 {
		t.Errorf("single 1,600L high-churn monolith Score = %d, want in [0, 49]", repSingleMono.Score)
	}

	// Extreme monolith clamps at >= 0.
	extreme := []model.FileMetrics{
		{RelPath: "huge.go", LineCount: 12000, CommitsInWindow: 400, ImportFanIn: 50},
	}
	repExtreme := ScoreRepository("/repo/extreme", extreme, DefaultTargetLines)
	if repExtreme.Score < 0 || repExtreme.Score > 100 {
		t.Errorf("extreme repo Score = %d, want clamped in [0, 100]", repExtreme.Score)
	}

	// Permutation invariance of full report.
	reversed := slices.Clone(monolithRepo)
	slices.Reverse(reversed)
	repMonoRev := ScoreRepository("/repo/mono", reversed, DefaultTargetLines)
	if !reflect.DeepEqual(repMono, repMonoRev) {
		t.Errorf("ScoreRepository not permutation-invariant:\nforward=%+v\nreverse=%+v", repMono, repMonoRev)
	}
}

func TestScoreRepositoryMonotonicity(t *testing.T) {
	makeBase := func(targetFileLines, targetFileCommits int) []model.FileMetrics {
		return []model.FileMetrics{
			{RelPath: "a.go", LineCount: 100, CommitsInWindow: 2},
			{RelPath: "b.go", LineCount: 100, CommitsInWindow: 2},
			{RelPath: "c.go", LineCount: 100, CommitsInWindow: 2},
			{RelPath: "d.go", LineCount: 100, CommitsInWindow: 2},
			{RelPath: "target.go", LineCount: targetFileLines, CommitsInWindow: targetFileCommits},
		}
	}

	t.Run("increasing_over150_loc_share", func(t *testing.T) {
		s120 := ScoreRepository("/r", makeBase(120, 2), DefaultTargetLines).Score
		s250 := ScoreRepository("/r", makeBase(250, 2), DefaultTargetLines).Score
		s450 := ScoreRepository("/r", makeBase(450, 2), DefaultTargetLines).Score
		if !(s120 > s250 && s250 >= s450 && s120 > s450) {
			t.Errorf("expected monotonic decrease with >150L growth: s120=%d, s250=%d, s450=%d", s120, s250, s450)
		}
	})

	t.Run("increasing_over500_and_monolith_size", func(t *testing.T) {
		s480 := ScoreRepository("/r", makeBase(480, 2), DefaultTargetLines).Score
		s650 := ScoreRepository("/r", makeBase(650, 2), DefaultTargetLines).Score
		s1200 := ScoreRepository("/r", makeBase(1200, 2), DefaultTargetLines).Score
		s2400 := ScoreRepository("/r", makeBase(2400, 2), DefaultTargetLines).Score
		if !(s480 > s650 && s650 > s1200 && s1200 > s2400) {
			t.Errorf("expected strict decrease across >500L monolith growth: s480=%d, s650=%d, s1200=%d, s2400=%d", s480, s650, s1200, s2400)
		}
	})

	t.Run("increasing_oversized_churn", func(t *testing.T) {
		s0 := ScoreRepository("/r", makeBase(600, 0), DefaultTargetLines).Score
		s5 := ScoreRepository("/r", makeBase(600, 5), DefaultTargetLines).Score
		s25 := ScoreRepository("/r", makeBase(600, 25), DefaultTargetLines).Score
		if !(s0 > s5 && s5 > s25) {
			t.Errorf("expected strict decrease with oversized churn: s0=%d, s5=%d, s25=%d", s0, s5, s25)
		}
	})

	t.Run("increasing_auto_register_adoption", func(t *testing.T) {
		build := func(autoCount int) []model.FileMetrics {
			out := make([]model.FileMetrics, 8)
			for i := range out {
				out[i] = model.FileMetrics{
					RelPath:   "p" + string(rune('a'+i)) + ".go",
					LineCount: 100,
				}
				if i < autoCount {
					out[i].Analysis = &model.FileAnalysis{HasAutoRegister: true}
				}
			}
			return out
		}
		s0 := ScoreRepository("/r", build(0), DefaultTargetLines).Score
		s1 := ScoreRepository("/r", build(1), DefaultTargetLines).Score
		s3 := ScoreRepository("/r", build(3), DefaultTargetLines).Score
		if !(s0 < s1 && s1 < s3) {
			t.Errorf("expected strict increase with auto-register adoption: s0=%d, s1=%d, s3=%d", s0, s1, s3)
		}
	})

	t.Run("test_files_do_not_affect_score", func(t *testing.T) {
		base := makeBase(300, 4)
		withTests := append(slices.Clone(base),
			model.FileMetrics{RelPath: "huge_test.go", LineCount: 3000, IsTest: true, CommitsInWindow: 100},
		)
		sBase := ScoreRepository("/r", base, DefaultTargetLines).Score
		sWithTests := ScoreRepository("/r", withTests, DefaultTargetLines).Score
		if sBase != sWithTests || sBase == 0 {
			t.Errorf("test files affected score or returned zero: base=%d, withTests=%d", sBase, sWithTests)
		}
	})
}

func TestScoreRepositoryEdgeCases(t *testing.T) {
	t.Run("empty_and_nil_input", func(t *testing.T) {
		for _, files := range [][]model.FileMetrics{nil, {}} {
			rep := ScoreRepository("/empty", files, 0)
			if rep.RepoRoot != "/empty" {
				t.Errorf("RepoRoot = %q, want /empty", rep.RepoRoot)
			}
			if rep.TotalProdFiles != 0 || rep.TotalProdLines != 0 || rep.MedianProdLines != 0 || rep.MaxProdLines != 0 {
				t.Errorf("expected zero prod stats on empty repo, got %+v", rep)
			}
			if len(rep.Hotspots) != 0 {
				t.Errorf("expected no hotspots on empty repo, got %+v", rep.Hotspots)
			}
			if rep.Score < 85 || rep.Score > 100 {
				t.Errorf("empty repo Score = %d, want in [85, 100]", rep.Score)
			}
		}
	})

	t.Run("test_only_repo", func(t *testing.T) {
		files := []model.FileMetrics{
			{RelPath: "a_test.go", LineCount: 900, IsTest: true, CommitsInWindow: 12},
			{RelPath: "b_test.go", LineCount: 200, IsTest: true, CommitsInWindow: 3},
		}
		rep := ScoreRepository("/tests-only", files, DefaultTargetLines)
		if rep.TotalProdFiles != 0 || rep.TotalProdLines != 0 || len(rep.Hotspots) != 0 {
			t.Errorf("test-only repo should have zero prod stats/hotspots: %+v", rep)
		}
		if len(rep.Files) != 2 {
			t.Errorf("len(rep.Files) = %d, want 2", len(rep.Files))
		}
		if rep.Score < 85 || rep.Score > 100 {
			t.Errorf("test-only repo Score = %d, want in [85, 100]", rep.Score)
		}
	})

	t.Run("zero_line_prod_files", func(t *testing.T) {
		files := []model.FileMetrics{
			{RelPath: "a.go", LineCount: 0},
			{RelPath: "b.go", LineCount: 0},
		}
		rep := ScoreRepository("/zero-loc", files, DefaultTargetLines)
		if rep.TotalProdFiles != 2 || rep.TotalProdLines != 0 || rep.MedianProdLines != 0 {
			t.Errorf("unexpected zero-line stats: %+v", rep)
		}
		if rep.Score < 85 || rep.Score > 100 {
			t.Errorf("zero-line repo Score = %d, want in [85, 100]", rep.Score)
		}
	})

	t.Run("zero_commit_monolith", func(t *testing.T) {
		files := []model.FileMetrics{
			{RelPath: "small.go", LineCount: 80, CommitsInWindow: 0},
			{RelPath: "monolith.go", LineCount: 1800, CommitsInWindow: 0},
		}
		rep := ScoreRepository("/non-git", files, DefaultTargetLines)
		if rep.Score < 0 || rep.Score >= 50 {
			t.Errorf("zero-commit 1,800L monolith Score = %d, want in [0, 49]", rep.Score)
		}
		if len(rep.Hotspots) != 1 || rep.Hotspots[0].ROIScore <= 0 {
			t.Fatalf("expected 1 positive-ROI hotspot, got %+v", rep.Hotspots)
		}
		for _, r := range rep.Hotspots[0].Reasons {
			if strings.Contains(r, "commit") {
				t.Errorf("zero-commit hotspot should not include commit reason: %q", r)
			}
		}
	})

	t.Run("non_positive_target_defaults_to_150", func(t *testing.T) {
		files := []model.FileMetrics{
			{RelPath: "ok.go", LineCount: 150},
			{RelPath: "over.go", LineCount: 180, CommitsInWindow: 2},
		}
		r150 := ScoreRepository("/def", files, 150)
		r0 := ScoreRepository("/def", files, 0)
		rNeg := ScoreRepository("/def", files, -50)
		if len(r150.Hotspots) != 1 || r150.Hotspots[0].RelPath != "over.go" {
			t.Fatalf("expected over.go hotspot at target=150, got %+v", r150.Hotspots)
		}
		if !reflect.DeepEqual(r150, r0) || !reflect.DeepEqual(r150, rNeg) {
			t.Errorf("non-positive targetLines did not match default 150:\nr150=%+v\nr0=%+v\nrNeg=%+v", r150, r0, rNeg)
		}
	})
}

func TestPlannerConcurrentSafety(t *testing.T) {
	shared := []model.FileMetrics{
		{RelPath: "pkg/big.go", LineCount: 900, CommitsInWindow: 12, ImportFanIn: 4, CochangePartners: []string{"pkg/a.go"}},
		{RelPath: "pkg/a.go", LineCount: 120, CommitsInWindow: 3, Analysis: &model.FileAnalysis{HasAutoRegister: true}},
		{RelPath: "pkg/b.go", LineCount: 80, CommitsInWindow: 1},
	}
	want := ScoreRepository("/concurrent", shared, DefaultTargetLines)
	if want.TotalProdFiles != 3 || len(want.Hotspots) != 1 {
		t.Fatalf("baseline concurrent report invalid: %+v", want)
	}

	var wg sync.WaitGroup
	errs := make(chan string, 16)
	for g := 0; g < 16; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			got := ScoreRepository("/concurrent", shared, DefaultTargetLines)
			if !reflect.DeepEqual(got, want) {
				errs <- "concurrent ScoreRepository diverged from baseline"
			}
			hs := RankHotspots(shared, DefaultTargetLines)
			if !reflect.DeepEqual(hs, want.Hotspots) {
				errs <- "concurrent RankHotspots diverged from baseline"
			}
		}()
	}
	wg.Wait()
	close(errs)
	for msg := range errs {
		t.Error(msg)
	}
}

func safeIdx(ss []string, i int) string {
	if i < 0 || i >= len(ss) {
		return "<out-of-bounds>"
	}
	return ss[i]
}
