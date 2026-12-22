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

import "testing"

// #243 AC2: with no embedded summary, the GitHub Executive Brief is one clean sentence.
func TestAC2_GitHubSummaryIsOneCleanSentence(t *testing.T) {
	cases := []struct{ name, title, body, want string }{
		{
			name:  "markdown body keeps only the first prose sentence",
			title: "feat(ui): Add thing (#12)",
			body: "## Summary\n\n<!-- template note -->\n```go\nfunc noisy() {}\n```\n\n" +
				"This PR adds a [guided review](https://example.test/x) **plain** `brief` sentence. It also does more.\n\nCloses #12\n",
			want: "This PR adds a guided review plain brief sentence.",
		},
		{
			name:  "Summary: template prefix is dropped",
			title: "Unused title",
			body:  "Summary: Adds one-sentence briefs to Guided Review. Second sentence here.\n\nCloses #243\n",
			want:  "Adds one-sentence briefs to Guided Review.",
		},
		{
			name:  "list markers and emphasis are stripped",
			title: "Unused title",
			body:  "# Big heading\n\n- **Scopes** local findings to the diff\n- second bullet\n",
			want:  "Scopes local findings to the diff.",
		},
		{
			name:  "quote marker and image are stripped",
			title: "Unused title",
			body:  "> ![screenshot](https://example.test/a.png) Shows the new strip!\n",
			want:  "Shows the new strip!",
		},
		{
			name:  "CRLF line endings from GitHub are handled",
			title: "Unused title",
			body:  "## Summary\r\n\r\nFixes the strip for CRLF bodies. More text.\r\n\r\nCloses #3\r\n",
			want:  "Fixes the strip for CRLF bodies.",
		},
		{
			name:  "empty body falls back to cleaned title",
			title: "feat(guided-review): add executive brief (#243)",
			body:  "",
			want:  "Add executive brief.",
		},
		{
			name:  "title fallback strips a balanced ticket list and trailing tag",
			title: "feat(guided-review): add batch fixes (#218, #219, #220) (#222)",
			want:  "Add batch fixes.",
		},
		{
			name:  "title fallback strips a balanced ticket range",
			title: "feat: add range work (#177–#190) (#191)",
			want:  "Add range work.",
		},
		{
			name:  "title fallback keeps prose parentheses that mention a ticket",
			title: "fix: tidy retry loop (see #123)",
			want:  "Tidy retry loop (see #123).",
		},
		{
			name:  "body with only headings, fences and Closes falls back to cleaned title",
			title: "fix: Repair strip",
			body:  "## Notes\n```\ncode only\n```\n\nCloses #9\n",
			want:  "Repair strip.",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			pr := ghPullRequest{Number: 12, Title: tc.title, Body: tc.body, Base: ghRef{Ref: "main"}, Head: ghRef{Ref: "feat/x"}}
			bundle := buildGitHubBundle("acme/demo", pr, nil, nil)
			if bundle.Summary != tc.want {
				t.Fatalf("Summary = %q, want %q", bundle.Summary, tc.want)
			}
		})
	}
}

// #243: a curated embedded summary still wins verbatim (coordinator decision at Gate 1).
func TestAC2_EmbeddedSummaryStaysVerbatim(t *testing.T) {
	pr := ghPullRequest{Number: 12, Title: "Title", Body: "## Body\n\nRaw body prose."}
	comment := ghIssueComment{Body: `<!-- guided-review-bundle: {"summary": "Curated wave summary. Second curated sentence."} -->`}
	bundle := buildGitHubBundle("acme/demo", pr, nil, []ghIssueComment{comment})
	if want := "Curated wave summary. Second curated sentence."; bundle.Summary != want {
		t.Fatalf("Summary = %q, want %q", bundle.Summary, want)
	}
}
