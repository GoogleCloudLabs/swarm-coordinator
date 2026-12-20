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

package providers_test

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/providers"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/registry"
)

func runGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	cmd.Env = append(os.Environ(),
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_TERMINAL_PROMPT=0",
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v in %s failed: %v\n%s", args, dir, err, string(out))
	}
	return strings.TrimSpace(string(out))
}

func writeRepoFile(t *testing.T, repo, relPath, content string) {
	t.Helper()
	full := filepath.Join(repo, filepath.FromSlash(relPath))
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", full, err)
	}
	if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
		t.Fatalf("write %s: %v", full, err)
	}
}

func commitAll(t *testing.T, repo, msg string) string {
	t.Helper()
	runGit(t, repo, "add", "-A")
	runGit(t, repo, "commit", "-m", msg)
	return runGit(t, repo, "rev-parse", "HEAD")
}

func initTestRepo(t *testing.T, defaultBranch string) string {
	t.Helper()
	dir := t.TempDir()
	runGit(t, dir, "init", "-b", defaultBranch)
	runGit(t, dir, "config", "user.name", "Test Reviewer")
	runGit(t, dir, "config", "user.email", "reviewer@example.test")
	writeRepoFile(t, dir, "README.md", "# Test Repo\n")
	writeRepoFile(t, dir, "internal/app/core.go", "// AGENT_UNIT: Core helper logic\npackage app\n\nfunc Hello() string { return \"hi\" }\n")
	writeRepoFile(t, dir, "docs/old.md", "obsolete notes\nline two\n")
	commitAll(t, dir, "initial commit")
	return dir
}

func findFile(t *testing.T, files []model.FileEntry, path string) model.FileEntry {
	t.Helper()
	for _, f := range files {
		if f.Path == path {
			return f
		}
	}
	t.Fatalf("file %q not found in bundle (%d files)", path, len(files))
	return model.FileEntry{}
}

func TestAC1_LocalProviderAutoRegistration(t *testing.T) {
	p, ok := registry.ProviderByName("local")
	if !ok || p == nil {
		t.Fatalf("expected 'local' provider to be auto-registered via init()")
	}
	if got := p.Name(); got != "local" {
		t.Fatalf("Name() = %q, want %q", got, "local")
	}
	if !slices.Contains(registry.Providers(), "local") {
		t.Fatalf("registry.Providers() = %v, expected to contain 'local'", registry.Providers())
	}
}

func TestAC2_RefValidationAndBaseHeadResolution(t *testing.T) {
	ctx := context.Background()
	p := &providers.LocalProvider{}

	t.Run("rejects unsafe refs", func(t *testing.T) {
		repo := initTestRepo(t, "main")
		badRefs := []string{
			"-n",
			"--exec=id",
			"main..--bad",
			"../main",
			"main/..",
			"a..b..c",
			"main...HEAD",
			"..HEAD",
			"main..",
			"feat\nmain",
			"feat\x00main",
			"feat branch",
		}
		for _, ref := range badRefs {
			_, err := p.GetBundle(ctx, "", repo, ref)
			if err == nil || !strings.Contains(strings.ToLower(err.Error()), "invalid ref") {
				t.Errorf("GetBundle(ref=%q) err = %v, want invalid ref error", ref, err)
			}
		}
	})

	t.Run("rejects non-git directory", func(t *testing.T) {
		nonGit := t.TempDir()
		_, err := p.GetBundle(ctx, "", nonGit, "HEAD")
		if err == nil || !strings.Contains(strings.ToLower(err.Error()), "git") {
			t.Fatalf("GetBundle on non-git dir err = %v, want git repository error", err)
		}
	})

	t.Run("explicit base..head range", func(t *testing.T) {
		repo := initTestRepo(t, "main")
		runGit(t, repo, "checkout", "-b", "feat/custom")
		writeRepoFile(t, repo, "internal/app/extra.go", "package app\n\nfunc Extra() int { return 1 }\n")
		commitAll(t, repo, "add extra")

		b, err := p.GetBundle(ctx, "", repo, "main..feat/custom")
		if err != nil {
			t.Fatalf("GetBundle(main..feat/custom) error: %v", err)
		}
		if b.BaseRef != "main" || b.HeadRef != "feat/custom" {
			t.Fatalf("refs = (%q, %q), want (main, feat/custom)", b.BaseRef, b.HeadRef)
		}
		findFile(t, b.Files, "internal/app/extra.go")
	})

	t.Run("defaults base to master when main is absent", func(t *testing.T) {
		repo := initTestRepo(t, "master")
		runGit(t, repo, "checkout", "-b", "feat/work")
		writeRepoFile(t, repo, "internal/app/work.go", "package app\n\nfunc Work() {}\n")
		commitAll(t, repo, "add work")

		b, err := p.GetBundle(ctx, "", repo, "feat/work")
		if err != nil {
			t.Fatalf("GetBundle(feat/work) error: %v", err)
		}
		if b.BaseRef != "master" || b.HeadRef != "feat/work" {
			t.Fatalf("refs = (%q, %q), want (master, feat/work)", b.BaseRef, b.HeadRef)
		}
		findFile(t, b.Files, "internal/app/work.go")
	})

	t.Run("defaults base to HEAD~1 when neither main nor master exists", func(t *testing.T) {
		repo := initTestRepo(t, "trunk")
		writeRepoFile(t, repo, "internal/app/second.go", "package app\n\nfunc Second() {}\n")
		commitAll(t, repo, "second commit")

		b, err := p.GetBundle(ctx, "", repo, "")
		if err != nil {
			t.Fatalf("GetBundle('') error: %v", err)
		}
		if b.HeadRef != "HEAD" {
			t.Fatalf("HeadRef = %q, want HEAD", b.HeadRef)
		}
		if !strings.HasSuffix(b.BaseRef, "~1") {
			t.Fatalf("BaseRef = %q, want *~1 fallback", b.BaseRef)
		}
		findFile(t, b.Files, "internal/app/second.go")
	})

	t.Run("defaults empty ref head to latest preview/wave-* branch", func(t *testing.T) {
		repo := initTestRepo(t, "main")
		runGit(t, repo, "checkout", "-b", "preview/wave-1")
		writeRepoFile(t, repo, "internal/app/w1.go", "package app\n\nfunc W1() {}\n")
		commitAll(t, repo, "wave 1")

		runGit(t, repo, "checkout", "main")
		runGit(t, repo, "checkout", "-b", "preview/wave-2")
		writeRepoFile(t, repo, "internal/app/w2.go", "package app\n\nfunc W2() {}\n")
		commitAll(t, repo, "wave 2")

		runGit(t, repo, "checkout", "main")
		b, err := p.GetBundle(ctx, "", repo, "")
		if err != nil {
			t.Fatalf("GetBundle('') error: %v", err)
		}
		if b.BaseRef != "main" || b.HeadRef != "preview/wave-2" {
			t.Fatalf("refs = (%q, %q), want (main, preview/wave-2)", b.BaseRef, b.HeadRef)
		}
		findFile(t, b.Files, "internal/app/w2.go")
	})
}

func TestAC3_DiffPatchesVirtualUnitsAndClassification(t *testing.T) {
	ctx := context.Background()
	repo := initTestRepo(t, "main")
	runGit(t, repo, "checkout", "-b", "preview/wave-1")

	writeRepoFile(t, repo, "internal/auth/guard.go", strings.Join([]string{
		"// AGENT_UNIT: auth-module | OAuth session guard",
		"package auth",
		"",
		"func CheckSession(id string) bool { return id != \"\" }",
		"",
	}, "\n"))
	writeRepoFile(t, repo, "internal/app/core.go", strings.Join([]string{
		"// AGENT_UNIT: Core helper logic",
		"package app",
		"",
		"func Hello() string { return \"hello world\" }",
		"func Bye() string { return \"bye\" }",
		"",
	}, "\n"))
	writeRepoFile(t, repo, "internal/app/core_test.go", strings.Join([]string{
		"package app",
		"",
		"import \"testing\"",
		"",
		"func TestHello(t *testing.T) { _ = Hello() }",
		"",
	}, "\n"))
	writeRepoFile(t, repo, "frontend/theme.css", ".card { color: #111; }\n.title { font-weight: 600; }\n")
	if err := os.Remove(filepath.Join(repo, "docs", "old.md")); err != nil {
		t.Fatalf("remove docs/old.md: %v", err)
	}
	commitAll(t, repo, "wave 1 changes")

	p := &providers.LocalProvider{}
	b, err := p.GetBundle(ctx, "", repo, "preview/wave-1")
	if err != nil {
		t.Fatalf("GetBundle error: %v", err)
	}
	if b.SchemaVersion != "1.0" {
		t.Errorf("SchemaVersion = %q, want 1.0", b.SchemaVersion)
	}
	if b.Source != "local" {
		t.Errorf("Source = %q, want local", b.Source)
	}
	if b.BaseRef != "main" || b.HeadRef != "preview/wave-1" {
		t.Errorf("refs = (%q, %q), want (main, preview/wave-1)", b.BaseRef, b.HeadRef)
	}
	if len(b.Files) != 5 {
		t.Fatalf("len(Files) = %d, want 5", len(b.Files))
	}

	guard := findFile(t, b.Files, "internal/auth/guard.go")
	if guard.Status != "added" || guard.Additions != 4 || guard.Deletions != 0 {
		t.Errorf("guard stats = (%s, +%d, -%d), want (added, +4, -0)", guard.Status, guard.Additions, guard.Deletions)
	}
	if guard.Tier != model.TierMustRead {
		t.Errorf("guard.Tier = %q, want %q", guard.Tier, model.TierMustRead)
	}
	if guard.VirtualUnit != "auth-module" || guard.AgentRole != "OAuth session guard" {
		t.Errorf("guard virtual unit = (%q, %q), want (auth-module, OAuth session guard)", guard.VirtualUnit, guard.AgentRole)
	}
	if !strings.Contains(guard.Patch, "@@") || !strings.Contains(guard.Patch, "+func CheckSession") {
		t.Errorf("guard.Patch missing expected unified hunk: %q", guard.Patch)
	}

	core := findFile(t, b.Files, "internal/app/core.go")
	if core.Status != "modified" || core.Additions != 2 || core.Deletions != 1 {
		t.Errorf("core stats = (%s, +%d, -%d), want (modified, +2, -1)", core.Status, core.Additions, core.Deletions)
	}
	if core.Tier != model.TierSkim {
		t.Errorf("core.Tier = %q, want %q", core.Tier, model.TierSkim)
	}
	if core.VirtualUnit != "internal/app" || core.AgentRole != "Core helper logic" {
		t.Errorf("core virtual unit = (%q, %q), want (internal/app, Core helper logic)", core.VirtualUnit, core.AgentRole)
	}

	testFile := findFile(t, b.Files, "internal/app/core_test.go")
	if testFile.Tier != model.TierTests {
		t.Errorf("core_test.go Tier = %q, want %q", testFile.Tier, model.TierTests)
	}

	cssFile := findFile(t, b.Files, "frontend/theme.css")
	if cssFile.Tier != model.TierStyles {
		t.Errorf("theme.css Tier = %q, want %q", cssFile.Tier, model.TierStyles)
	}

	deleted := findFile(t, b.Files, "docs/old.md")
	if deleted.Status != "deleted" || deleted.Deletions != 2 || deleted.VirtualUnit != "docs" {
		t.Errorf("deleted file = (%s, -%d, unit=%q), want (deleted, -2, unit=docs)", deleted.Status, deleted.Deletions, deleted.VirtualUnit)
	}

	wantBreakdown := model.LineBreakdown{
		ProdAdded:    6,
		ProdDeleted:  1,
		TestAdded:    5,
		StyleAdded:   2,
		OtherDeleted: 2,
	}
	if b.Breakdown != wantBreakdown {
		t.Errorf("Breakdown = %+v, want %+v", b.Breakdown, wantBreakdown)
	}
}

func TestAC4_WaveBriefAndTransitionsEnrichment(t *testing.T) {
	ctx := context.Background()
	repo := initTestRepo(t, "main")
	runGit(t, repo, "checkout", "-b", "preview/wave-1")
	writeRepoFile(t, repo, "internal/app/feature.go", "// AGENT_UNIT: Feature unit\npackage app\n\nfunc Feature() int { return 42 }\n")
	headSHA := commitAll(t, repo, "[#2] add feature")

	transitions := strings.Join([]string{
		`{"seq":1,"ts":"2026-01-01T00:00:01Z","issue":2,"event":"ADV_CHANGES_NEEDED","origin":"CODE_BUG","reason":"Old bug before reopen"}`,
		`{"seq":2,"ts":"2026-01-01T00:00:02Z","issue":2,"event":"REOPENED","origin":"","reason":"reset"}`,
		`{"seq":3,"ts":"2026-01-01T00:00:03Z","issue":2,"event":"ADV_CHANGES_NEEDED","origin":"CODE_BUG","file":"internal/app/feature.go","reason":"Missing bounds check in internal/app/feature.go"}`,
		`{"seq":4,"ts":"2026-01-01T00:00:04Z","issue":2,"event":"ADV_CHANGES_NEEDED","origin":"CODE_BUG","file":"internal/app/feature.go","reason":"Missing bounds check in internal/app/feature.go!"}`,
		`{"seq":5,"ts":"2026-01-01T00:00:05Z","issue":2,"event":"ADV_REVIEW_CLEAN","origin":"","reason":""}`,
	}, "\n") + "\n"
	writeRepoFile(t, repo, ".agents/coordinator/runtime/transitions.jsonl", transitions)

	p := &providers.LocalProvider{}

	t.Run("matching head_sha applies wave_brief and deduplicates transitions", func(t *testing.T) {
		brief := map[string]any{
			"head_sha":                headSHA,
			"wave":                    1,
			"title":                   "Wave 1: Local Provider",
			"executive_summary":       "Adds local git bundle provider with file-locked ledger.",
			"human_judgment_callouts": []string{"Verify ref validation rejects flag injection."},
			"preview_walkthrough":     []string{"Check internal/app/feature.go bounds check."},
			"file_summaries": map[string]any{
				"internal/app/feature.go": map[string]any{
					"summary":   "Implements feature",
					"ticket_id": "#2",
				},
			},
		}
		raw, err := json.Marshal(brief)
		if err != nil {
			t.Fatalf("marshal brief: %v", err)
		}
		writeRepoFile(t, repo, ".agents/coordinator/runtime/wave_brief.json", string(raw))

		b, err := p.GetBundle(ctx, "", repo, "preview/wave-1")
		if err != nil {
			t.Fatalf("GetBundle error: %v", err)
		}
		if b.Title != "Wave 1: Local Provider" {
			t.Errorf("Title = %q, want Wave 1: Local Provider", b.Title)
		}
		if b.Summary != "Adds local git bundle provider with file-locked ledger." {
			t.Errorf("Summary = %q, want brief summary", b.Summary)
		}
		if len(b.FocusGuide) != 2 || b.FocusGuide[0] != "Verify ref validation rejects flag injection." {
			t.Errorf("FocusGuide = %#v, want 2 items from wave_brief", b.FocusGuide)
		}
		feat := findFile(t, b.Files, "internal/app/feature.go")
		if feat.TicketID != "#2" {
			t.Errorf("feature.go TicketID = %q, want #2", feat.TicketID)
		}
		if len(b.Findings) != 1 {
			t.Fatalf("len(Findings) = %d (%+v), want 1 deduplicated post-REOPENED finding", len(b.Findings), b.Findings)
		}
		f := b.Findings[0]
		if f.TicketID != "#2" || f.File != "internal/app/feature.go" || !f.Resolved {
			t.Errorf("finding = %+v, want ticket #2, file internal/app/feature.go, resolved=true", f)
		}
	})

	t.Run("empty head_sha in wave_brief is accepted", func(t *testing.T) {
		brief := `{"head_sha":"","executive_summary":"Empty SHA brief summary","human_judgment_callouts":["Step A"]}`
		writeRepoFile(t, repo, ".agents/coordinator/runtime/wave_brief.json", brief)

		b, err := p.GetBundle(ctx, "", repo, "preview/wave-1")
		if err != nil {
			t.Fatalf("GetBundle error: %v", err)
		}
		if b.Summary != "Empty SHA brief summary" {
			t.Errorf("Summary = %q, want Empty SHA brief summary", b.Summary)
		}
	})

	t.Run("stale mismatched head_sha ignores wave_brief and synthesizes fallback", func(t *testing.T) {
		brief := `{"head_sha":"0000000000000001","executive_summary":"STALE SUMMARY SHOULD NOT APPEAR","human_judgment_callouts":["Stale step"]}`
		writeRepoFile(t, repo, ".agents/coordinator/runtime/wave_brief.json", brief)

		b, err := p.GetBundle(ctx, "", repo, "preview/wave-1")
		if err != nil {
			t.Fatalf("GetBundle error: %v", err)
		}
		if b.Summary == "STALE SUMMARY SHOULD NOT APPEAR" || b.Summary == "" {
			t.Errorf("Summary = %q, expected synthesized fallback instead of stale brief", b.Summary)
		}
		if len(b.FocusGuide) != 4 {
			t.Errorf("len(FocusGuide) = %d (%#v), want 4 synthesized steps when brief is stale", len(b.FocusGuide), b.FocusGuide)
		}
	})
}

func TestAC5_CodeBugOnlyHotspotPromotion(t *testing.T) {
	ctx := context.Background()
	repo := initTestRepo(t, "main")
	runGit(t, repo, "checkout", "-b", "preview/wave-1")

	writeRepoFile(t, repo, "internal/worker/alpha.go", "package worker\n\nfunc Alpha() int { return 1 }\n")
	writeRepoFile(t, repo, "internal/worker/beta.go", "package worker\n\nfunc Beta() int { return 2 }\n")
	writeRepoFile(t, repo, "internal/worker/gamma.go", "package worker\n\nfunc Gamma() int { return 3 }\n")
	commitAll(t, repo, "add alpha, beta, and gamma")

	transitions := strings.Join([]string{
		`{"seq":1,"ts":"2026-01-01T00:00:01Z","issue":10,"event":"ADV_CHANGES_NEEDED","origin":"CODE_BUG","file":"internal/worker/alpha.go","reason":"Nil dereference in internal/worker/alpha.go"}`,
		`{"seq":2,"ts":"2026-01-01T00:00:02Z","issue":11,"event":"TESTS_CHANGES_NEEDED","origin":"WEAK_TESTS","file":"internal/worker/beta.go","reason":"Missing edge test for internal/worker/beta.go"}`,
		`{"seq":3,"ts":"2026-01-01T00:00:03Z","issue":11,"event":"ADV_CHANGES_NEEDED","origin":"WEAK_TESTS","reason":"Assert concrete return value in internal/worker/beta.go"}`,
		`{"seq":4,"ts":"2026-01-01T00:00:04Z","issue":12,"event":"ADV_CHANGES_NEEDED","origin":"CODE_BUG","reason":"Off-by-one loop in internal/worker/gamma.go"}`,
	}, "\n") + "\n"
	writeRepoFile(t, repo, ".agents/coordinator/runtime/transitions.jsonl", transitions)

	p := &providers.LocalProvider{}
	b, err := p.GetBundle(ctx, "", repo, "preview/wave-1")
	if err != nil {
		t.Fatalf("GetBundle error: %v", err)
	}

	alpha := findFile(t, b.Files, "internal/worker/alpha.go")
	if alpha.Tier != model.TierMustRead {
		t.Errorf("alpha.go Tier = %q, want %q (CODE_BUG hotspot)", alpha.Tier, model.TierMustRead)
	}
	if len(alpha.Reasons) == 0 {
		t.Errorf("alpha.go Reasons empty, expected hotspot reason")
	}

	gamma := findFile(t, b.Files, "internal/worker/gamma.go")
	if gamma.Tier != model.TierMustRead {
		t.Errorf("gamma.go Tier = %q, want %q (CODE_BUG hotspot matched from reason)", gamma.Tier, model.TierMustRead)
	}

	beta := findFile(t, b.Files, "internal/worker/beta.go")
	if beta.Tier != model.TierSkim {
		t.Errorf("beta.go Tier = %q, want %q (WEAK_TESTS must NEVER promote to must_read)", beta.Tier, model.TierSkim)
	}
}

func TestAC6_DeterministicFallbackWithoutWaveBrief(t *testing.T) {
	ctx := context.Background()
	repo := initTestRepo(t, "main")
	runGit(t, repo, "checkout", "-b", "feat/plain-branch")
	writeRepoFile(t, repo, "internal/app/plain.go", "package app\n\nfunc Plain() string { return \"ok\" }\n")
	commitAll(t, repo, "plain change")

	p := &providers.LocalProvider{}
	b1, err := p.GetBundle(ctx, "", repo, "feat/plain-branch")
	if err != nil {
		t.Fatalf("first GetBundle error: %v", err)
	}
	b2, err := p.GetBundle(ctx, "", repo, "feat/plain-branch")
	if err != nil {
		t.Fatalf("second GetBundle error: %v", err)
	}
	if strings.TrimSpace(b1.Title) == "" {
		t.Errorf("Title is empty")
	}
	if strings.TrimSpace(b1.Summary) == "" {
		t.Errorf("Summary is empty")
	}
	if len(b1.FocusGuide) != 4 {
		t.Fatalf("len(FocusGuide) = %d, want 4", len(b1.FocusGuide))
	}
	for i, step := range b1.FocusGuide {
		if strings.TrimSpace(step) == "" {
			t.Errorf("FocusGuide[%d] is empty", i)
		}
	}
	if !reflect.DeepEqual(b1, b2) {
		t.Errorf("fallback bundle is not deterministic across repeated calls")
	}
}

func TestAC7_ListLocalHeadsOrdering(t *testing.T) {
	ctx := context.Background()
	repo := initTestRepo(t, "main")
	for _, br := range []string{"feat/alpha", "preview/wave-1", "bugfix/zeta", "preview/wave-10", "preview/wave-2"} {
		runGit(t, repo, "branch", br)
	}

	heads, err := providers.ListLocalHeads(ctx, repo)
	if err != nil {
		t.Fatalf("ListLocalHeads error: %v", err)
	}
	want := []string{
		"preview/wave-10",
		"preview/wave-2",
		"preview/wave-1",
		"bugfix/zeta",
		"feat/alpha",
		"main",
	}
	if !reflect.DeepEqual(heads, want) {
		t.Fatalf("ListLocalHeads() = %v, want %v", heads, want)
	}

	if _, err := providers.ListLocalHeads(ctx, t.TempDir()); err == nil || !strings.Contains(strings.ToLower(err.Error()), "git") {
		t.Fatalf("ListLocalHeads on non-git dir err = %v, want git repository error", err)
	}
}

type ledgerEntry struct {
	Seq         int    `json:"seq"`
	TS          string `json:"ts"`
	Wave        int    `json:"wave"`
	Action      string `json:"action"`
	HeadRef     string `json:"head_ref"`
	HeadSHA     string `json:"head_sha"`
	Reviewer    string `json:"reviewer"`
	Summary     string `json:"summary"`
	CommentKind string `json:"comment_kind"`
	File        string `json:"file"`
	Line        int    `json:"line"`
	Side        string `json:"side"`
	Body        string `json:"body"`
	Blocking    *bool  `json:"blocking"`
}

func readLedgerRows(t *testing.T, repo string) []ledgerEntry {
	t.Helper()
	p := filepath.Join(repo, ".agents", "coordinator", "runtime", "wave_reviews.jsonl")
	raw, err := os.ReadFile(p)
	if err != nil {
		t.Fatalf("read wave_reviews.jsonl: %v", err)
	}
	lines := strings.Split(strings.TrimRight(string(raw), "\n"), "\n")
	out := make([]ledgerEntry, 0, len(lines))
	for i, line := range lines {
		var row ledgerEntry
		if err := json.Unmarshal([]byte(line), &row); err != nil {
			t.Fatalf("line %d invalid JSON %q: %v", i+1, line, err)
		}
		out = append(out, row)
	}
	return out
}

func TestAC8_SubmitDecisionLockedJSONLLedger(t *testing.T) {
	ctx := context.Background()
	p := &providers.LocalProvider{}

	t.Run("writes approve decision and comment rows without leaking token", func(t *testing.T) {
		repo := initTestRepo(t, "main")
		runGit(t, repo, "checkout", "-b", "preview/wave-1")
		writeRepoFile(t, repo, "internal/app/a.go", "package app\n\nfunc A() {}\n")
		headSHA := commitAll(t, repo, "wave 1")

		err := p.SubmitDecision(ctx, "test-token-placeholder", repo, "preview/wave-1", model.ReviewDecision{
			Action:  "approve",
			Summary: "Looks clean",
			Comments: []model.ReviewComment{
				{Path: "internal/app/a.go", Line: 3, Side: "RIGHT", Body: "Nice helper"},
				{Path: "internal/app/a.go", Line: 2, Side: "LEFT", Body: "Deleted line note"},
				{Path: "internal/app/a.go", Line: 0, Side: "LEFT", Body: "General file note"},
			},
		})
		if err != nil {
			t.Fatalf("SubmitDecision error: %v", err)
		}

		rawBytes, err := os.ReadFile(filepath.Join(repo, ".agents", "coordinator", "runtime", "wave_reviews.jsonl"))
		if err != nil {
			t.Fatalf("read ledger: %v", err)
		}
		if strings.Contains(string(rawBytes), "test-token-placeholder") {
			t.Fatalf("ledger leaked caller token")
		}

		rows := readLedgerRows(t, repo)
		if len(rows) != 4 {
			t.Fatalf("len(rows) = %d, want 4", len(rows))
		}
		if rows[0].Seq != 1 || rows[0].Action != "comment" || rows[0].File != "internal/app/a.go" || rows[0].Line != 3 || rows[0].Side != "RIGHT" || rows[0].Body != "Nice helper" {
			t.Errorf("comment row[0] = %+v", rows[0])
		}
		if rows[1].Seq != 2 || rows[1].Action != "comment" || rows[1].Line != 2 || rows[1].Side != "LEFT" || rows[1].Body != "Deleted line note" {
			t.Errorf("comment row[1] = %+v", rows[1])
		}
		if rows[2].Seq != 3 || rows[2].Action != "comment" || rows[2].Line != 0 || rows[2].Side != "" || rows[2].Body != "General file note" {
			t.Errorf("comment row[2] = %+v", rows[2])
		}
		if rows[3].Seq != 4 || rows[3].Action != "approve" || rows[3].Wave != 1 || rows[3].HeadRef != "preview/wave-1" || rows[3].HeadSHA != headSHA || rows[3].Reviewer != "Test Reviewer" || rows[3].Summary != "Looks clean" {
			t.Errorf("decision row = %+v", rows[3])
		}
		if _, err := time.Parse(time.RFC3339, rows[3].TS); err != nil {
			t.Errorf("invalid RFC3339 ts %q: %v", rows[3].TS, err)
		}
	})

	t.Run("normalizes request_changes to request_fixes and rejects invalid input", func(t *testing.T) {
		repo := initTestRepo(t, "main")
		runGit(t, repo, "checkout", "-b", "preview/wave-3")
		writeRepoFile(t, repo, "internal/app/b.go", "package app\n\nfunc B() {}\n")
		commitAll(t, repo, "wave 3")

		if err := p.SubmitDecision(ctx, "", repo, "preview/wave-3", model.ReviewDecision{Action: "ship_it"}); err == nil || !strings.Contains(strings.ToLower(err.Error()), "action") {
			t.Fatalf("invalid action err = %v, want action validation error", err)
		}
		if err := p.SubmitDecision(ctx, "", repo, "--bad-ref", model.ReviewDecision{Action: "approve"}); err == nil || !strings.Contains(strings.ToLower(err.Error()), "invalid ref") {
			t.Fatalf("invalid ref err = %v, want invalid ref error", err)
		}
		if _, err := os.Stat(filepath.Join(repo, ".agents", "coordinator", "runtime", "wave_reviews.jsonl")); !os.IsNotExist(err) {
			t.Fatalf("expected ledger not to exist after rejected submissions, stat err = %v", err)
		}

		err := p.SubmitDecision(ctx, "", repo, "preview/wave-3", model.ReviewDecision{
			Action:  "request_changes",
			Summary: "Fix lock ordering",
			Comments: []model.ReviewComment{
				{Path: "internal/app/b.go", Line: 2, Body: "Acquire lock first"},
			},
		})
		if err != nil {
			t.Fatalf("SubmitDecision request_changes error: %v", err)
		}
		rows := readLedgerRows(t, repo)
		if len(rows) != 2 {
			t.Fatalf("len(rows) = %d, want 2", len(rows))
		}
		if rows[0].CommentKind != "fix" || rows[0].Blocking == nil || !*rows[0].Blocking {
			t.Errorf("comment row = %+v, want kind=fix blocking=true", rows[0])
		}
		if rows[1].Action != "request_fixes" || rows[1].Wave != 3 || rows[1].Summary != "Fix lock ordering" {
			t.Errorf("decision row = %+v, want action=request_fixes wave=3", rows[1])
		}
	})

	t.Run("concurrent writes preserve monotonic seq and recover from torn last line", func(t *testing.T) {
		repo := initTestRepo(t, "main")
		runGit(t, repo, "checkout", "-b", "preview/wave-2")
		writeRepoFile(t, repo, "internal/app/c.go", "package app\n\nfunc C() {}\n")
		commitAll(t, repo, "wave 2")

		// Pre-seed without trailing newline to verify torn-line safety.
		seed := `{"seq":1,"ts":"2026-01-01T00:00:00Z","wave":2,"action":"comment","head_ref":"preview/wave-2","head_sha":"0000000000000001"}`
		writeRepoFile(t, repo, ".agents/coordinator/runtime/wave_reviews.jsonl", seed)

		const workers = 8
		var wg sync.WaitGroup
		errs := make(chan error, workers)
		for i := 0; i < workers; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				errs <- p.SubmitDecision(ctx, "", repo, "preview/wave-2", model.ReviewDecision{
					Action:  "approve",
					Summary: "Concurrent ok",
				})
			}()
		}
		wg.Wait()
		close(errs)
		for err := range errs {
			if err != nil {
				t.Fatalf("concurrent SubmitDecision error: %v", err)
			}
		}

		rows := readLedgerRows(t, repo)
		if len(rows) != workers+1 {
			t.Fatalf("len(rows) = %d, want %d", len(rows), workers+1)
		}
		for i, row := range rows {
			if row.Seq != i+1 {
				t.Errorf("row[%d].Seq = %d, want %d", i, row.Seq, i+1)
			}
		}
	})
}
