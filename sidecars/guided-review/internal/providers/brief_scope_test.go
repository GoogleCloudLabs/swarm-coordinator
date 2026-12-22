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
	"fmt"
	"reflect"
	"strings"
	"testing"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/providers"
)

// #243 AC1: with no wave_brief.json, the local Executive Brief is one sentence from commit subjects.
func TestAC1_LocalSummaryIsOneSentenceFromCommitSubjects(t *testing.T) {
	ctx := context.Background()
	p := &providers.LocalProvider{}

	t.Run("single commit strips conventional prefix and ticket tag", func(t *testing.T) {
		repo := initTestRepo(t, "main")
		runGit(t, repo, "checkout", "-b", "feat/brief")
		writeRepoFile(t, repo, "internal/app/brief.go", "package app\n\nfunc Brief() string { return \"b\" }\n")
		commitAll(t, repo, "feat(guided-review): add one-sentence executive brief (#243)")

		b, err := p.GetBundle(ctx, "", repo, "feat/brief")
		if err != nil {
			t.Fatalf("GetBundle error: %v", err)
		}
		if want := "Add one-sentence executive brief."; b.Summary != want {
			t.Fatalf("Summary = %q, want %q", b.Summary, want)
		}
	})

	t.Run("multiple commits lead with the oldest subject", func(t *testing.T) {
		repo := initTestRepo(t, "main")
		runGit(t, repo, "checkout", "-b", "feat/scope")
		writeRepoFile(t, repo, "internal/app/scope.go", "package app\n\nfunc Scope() int { return 1 }\n")
		commitAll(t, repo, "[#7] scope local findings to the diff")
		writeRepoFile(t, repo, "internal/app/labels.go", "package app\n\nfunc Labels() int { return 2 }\n")
		commitAll(t, repo, "fix: tidy strip labels #7")

		b, err := p.GetBundle(ctx, "", repo, "feat/scope")
		if err != nil {
			t.Fatalf("GetBundle error: %v", err)
		}
		if want := "Scope local findings to the diff, plus 1 more change."; b.Summary != want {
			t.Fatalf("Summary = %q, want %q", b.Summary, want)
		}
		if strings.Contains(b.Summary, "file(s) changed") {
			t.Fatalf("Summary still repeats header counters: %q", b.Summary)
		}
	})

	t.Run("three commits with a duplicate subject count distinct changes in the plural", func(t *testing.T) {
		repo := initTestRepo(t, "main")
		runGit(t, repo, "checkout", "-b", "feat/plural")
		for i, subj := range []string{"feat: add plain labels (#5)", "chore: Add plain labels", "docs: describe labels", "test: cover labels"} {
			writeRepoFile(t, repo, "internal/app/f"+string(rune('a'+i))+".go", "package app\n")
			commitAll(t, repo, subj)
		}

		b, err := p.GetBundle(ctx, "", repo, "feat/plural")
		if err != nil {
			t.Fatalf("GetBundle error: %v", err)
		}
		if want := "Add plain labels, plus 2 more changes."; b.Summary != want {
			t.Fatalf("Summary = %q, want %q", b.Summary, want)
		}
	})

	t.Run("range with no commits names head and base without counters", func(t *testing.T) {
		repo := initTestRepo(t, "main")
		runGit(t, repo, "checkout", "-b", "feat/empty")

		b, err := p.GetBundle(ctx, "", repo, "feat/empty")
		if err != nil {
			t.Fatalf("GetBundle error: %v", err)
		}
		if want := "Reviewing changes on feat/empty against main."; b.Summary != want {
			t.Fatalf("Summary = %q, want %q", b.Summary, want)
		}
		if strings.Contains(b.Summary, "file(s) changed") {
			t.Fatalf("Summary still repeats header counters: %q", b.Summary)
		}
	})
}

// #243 AC3: transitions.jsonl findings are limited to tickets and files on the current diff.
func TestAC3_TransitionsScopedToDiffTicketsAndFiles(t *testing.T) {
	ctx := context.Background()
	repo := initTestRepo(t, "main")
	runGit(t, repo, "checkout", "-b", "feat/scoped")
	writeRepoFile(t, repo, "internal/worker/alpha.go", "package worker\n\nfunc Alpha() int { return 1 }\n")
	writeRepoFile(t, repo, "internal/worker/beta.go", "package worker\n\nfunc Beta() int { return 2 }\n")
	writeRepoFile(t, repo, "README.md", "# Test Repo\n\nRoot docs.\n")
	commitAll(t, repo, "[#7] add alpha and beta")

	transitions := strings.Join([]string{
		`{"seq":1,"issue":99,"event":"ADV_CHANGES_NEEDED","origin":"CODE_BUG","file":"scripts/legacy.py","reason":"Old crash in scripts/legacy.py"}`,
		`{"seq":1,"issue":99,"event":"TESTS_CHANGES_NEEDED","origin":"WEAK_TESTS","reason":"Assert concrete totals"}`,
		`{"seq":2,"issue":7,"event":"ADV_CHANGES_NEEDED","origin":"WEAK_TESTS","reason":"Assert concrete totals"}`,
		`{"seq":3,"issue":97,"event":"BOUNCE","origin":"CODE_BUG","reason":"Unrelated historical crash"}`,
		`{"seq":4,"issue":98,"event":"ADV_CHANGES_NEEDED","origin":"CODE_BUG","file":"internal/worker/alpha.go","reason":"Nil dereference in Alpha"}`,
		`{"seq":5,"issue":95,"event":"TESTS_CHANGES_NEEDED","origin":"WEAK_TESTS","reason":"Missing edge test for internal/worker/beta.go"}`,
		// B2: explicit off-diff file wins over an in-diff path in the reason; in-diff ticket with off-diff file never promotes ticket files.
		`{"seq":7,"issue":94,"event":"ADV_CHANGES_NEEDED","origin":"CODE_BUG","file":"scripts/legacy.py","reason":"Copied from internal/worker/beta.go into scripts/legacy.py"}`,
		`{"seq":8,"issue":7,"event":"ADV_CHANGES_NEEDED","origin":"CODE_BUG","file":"cmd/legacy/main.go","reason":"Retry loop is flaky"}`,
		// B3: a nested path that merely ends with a changed path (README.md) is not a match; :line and backticks still are.
		`{"seq":9,"issue":93,"event":"ADV_CHANGES_NEEDED","origin":"CODE_BUG","reason":"Docs drift in sidecars/guided-review/README.md."}`,
		`{"seq":10,"issue":92,"event":"TESTS_CHANGES_NEEDED","origin":"WEAK_TESTS","reason":"Check ` + "`internal/worker/alpha.go:12`" + ` guard."}`,
		`{"seq":6,"issue":99,"event":"MERGED"}`,
	}, "\n") + "\n"
	writeRepoFile(t, repo, ".agents/coordinator/runtime/transitions.jsonl", transitions)

	b, err := (&providers.LocalProvider{}).GetBundle(ctx, "", repo, "feat/scoped")
	if err != nil {
		t.Fatalf("GetBundle error: %v", err)
	}
	var got []string
	for _, f := range b.Findings {
		got = append(got, fmt.Sprintf("%s|%s|resolved=%t", f.TicketID, f.Detail, f.Resolved))
	}
	want := []string{
		"#7|Assert concrete totals|resolved=false",
		"#7|Retry loop is flaky|resolved=false",
		"#98|Nil dereference in Alpha|resolved=false",
		"#95|Missing edge test for internal/worker/beta.go|resolved=false",
		"#92|Check `internal/worker/alpha.go:12` guard.|resolved=false",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("Findings = %v, want only diff-scoped %v", got, want)
	}
	if alpha := findFile(t, b.Files, "internal/worker/alpha.go"); alpha.Tier != model.TierMustRead {
		t.Errorf("alpha.go Tier = %q, want %q (in-scope CODE_BUG hotspot)", alpha.Tier, model.TierMustRead)
	}
	if beta := findFile(t, b.Files, "internal/worker/beta.go"); beta.Tier != model.TierSkim {
		t.Errorf("beta.go Tier = %q, want %q (WEAK_TESTS and off-diff CODE_BUG files never promote)", beta.Tier, model.TierSkim)
	}
	if readme := findFile(t, b.Files, "README.md"); readme.Tier == model.TierMustRead {
		t.Errorf("README.md promoted to must_read by a nested-path CODE_BUG reason")
	}
}
