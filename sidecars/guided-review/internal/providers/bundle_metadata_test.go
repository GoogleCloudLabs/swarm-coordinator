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

package providers

import (
	"testing"
)

func TestBuildGitHubBundleExtractsTicketsInvariantsAndMoves(t *testing.T) {
	pr := ghPullRequest{
		Number: 42,
		Title:  "Refactor and gate checks",
		Base:   ghRef{Ref: "main"},
		Head:   ghRef{Ref: "feat/refactor"},
	}
	files := []ghPullFile{
		{
			Filename:  "pkg/old.go",
			Status:    "modified",
			Deletions: 5,
			Patch: "@@ -10,5 +10,0 @@\n" +
				"-func moved() {\n" +
				"-	a := 1\n" +
				"-	b := 2\n" +
				"-	c := a + b\n" +
				"-}",
		},
		{
			Filename:  "pkg/new.go",
			Status:    "added",
			Additions: 5,
			Patch: "@@ -0,0 +1,5 @@\n" +
				"+func moved() {\n" +
				"+	a := 1\n" +
				"+	b := 2\n" +
				"+	c := a + b\n" +
				"+}",
		},
	}
	commentBody := `<!-- guided-review-bundle: {
		"tickets": {
			"223": { "title": "Move detection", "files": ["pkg/old.go", "pkg/new.go"] }
		},
		"invariants": {
			"gate_verdict": "pass",
			"signals": [
				{ "id": "line_cap", "label": "150-line cap", "status": "pass", "detail": "All files <= 150 lines" },
				{ "id": "adv_review", "label": "Adversarial review", "status": "warn", "detail": "1 risky finding" }
			]
		},
		"findings": [
			{ "severity": "critical", "title": "Nil check", "detail": "Check err", "file": "pkg/new.go", "line": 3, "resolved": false }
		]
	} -->`

	bundle := buildGitHubBundle("acme/demo", pr, files, []ghIssueComment{{Body: commentBody}})
	if bundle.Invariants == nil || bundle.Invariants.GateVerdict != "pass" || len(bundle.Invariants.Signals) != 2 {
		t.Fatalf("unexpected invariants: %+v", bundle.Invariants)
	}
	tm, ok := bundle.Tickets["223"]
	if !ok || tm.Title != "Move detection" || tm.URL != "https://github.com/acme/demo/issues/223" {
		t.Fatalf("unexpected ticket meta: %+v", bundle.Tickets)
	}
	if len(bundle.Files[1].MovedBlocks) != 1 || bundle.Files[1].MovedBlocks[0].SourcePath != "pkg/old.go" {
		t.Fatalf("expected moved block from pkg/old.go, got %+v", bundle.Files[1].MovedBlocks)
	}
	if len(bundle.Findings) != 1 || bundle.Findings[0].Line != 3 {
		t.Fatalf("expected finding with line 3, got %+v", bundle.Findings)
	}
}

func TestParseInvariantsDegradesCleanlyWhenEmpty(t *testing.T) {
	if got := parseInvariants(nil, ""); got != nil {
		t.Fatalf("expected nil invariants when empty, got %+v", got)
	}
	if got := parseInvariants([]byte(`{"signals":[]}`), ""); got != nil {
		t.Fatalf("expected nil invariants when signals empty, got %+v", got)
	}
}
