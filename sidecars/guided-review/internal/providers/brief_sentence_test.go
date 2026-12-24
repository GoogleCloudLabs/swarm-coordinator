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

type briefSummaryCase struct {
	name  string
	title string
	body  string
	want  string
}

func runBriefSummaryCases(t *testing.T, cases []briefSummaryCase) {
	t.Helper()
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			pr := ghPullRequest{
				Number: 269,
				Title:  tc.title,
				Body:   tc.body,
				Base:   ghRef{Ref: "main"},
				Head:   ghRef{Ref: "feat/retry"},
			}
			bundle := buildGitHubBundle("acme/demo", pr, nil, nil)
			if bundle.Summary != tc.want {
				t.Fatalf("Summary = %q, want %q", bundle.Summary, tc.want)
			}
		})
	}
}

// #269 AC1: standalone Summary:/TL;DR: labels skip blank lines to the next paragraph while inline labels still work.
func TestIssue269_AC1_SummaryLabelParagraph(t *testing.T) {
	runBriefSummaryCases(t, []briefSummaryCase{
		{
			name:  "standalone Summary: skips blank line to next paragraph",
			title: "feat: fallback title",
			body:  "Summary:\n\nAdd retry handling.",
			want:  "Add retry handling.",
		},
		{
			name:  "standalone Summary: with trailing spaces and multiple blank lines",
			title: "feat: fallback title",
			body:  "Summary:   \n\n\nAdd retry handling. Second sentence ignored.",
			want:  "Add retry handling.",
		},
		{
			name:  "standalone TL;DR: skips blank line to next paragraph",
			title: "feat: fallback title",
			body:  "TL;DR:\n\nAdd retry handling.",
			want:  "Add retry handling.",
		},
		{
			name:  "standalone lowercase tl;dr: skips blank line to next paragraph",
			title: "feat: fallback title",
			body:  "tl;dr:\n\nRetry transient failures.",
			want:  "Retry transient failures.",
		},
		{
			name:  "bold standalone Summary: skips blank line to next paragraph",
			title: "feat: fallback title",
			body:  "**Summary:**\n\nAdd retry handling.",
			want:  "Add retry handling.",
		},
		{
			name:  "inline Summary: on the same line still works",
			title: "feat: fallback title",
			body:  "Summary: Add retry handling. More details.",
			want:  "Add retry handling.",
		},
		{
			name:  "inline TL;DR: on the same line still works",
			title: "feat: fallback title",
			body:  "TL;DR: Add retry handling. More details.",
			want:  "Add retry handling.",
		},
	})
}

// #269 AC2: keep issue-number prose and skip 1-6 hash ATX headings followed by whitespace or EOL.
func TestIssue269_AC2_HashHeadingsAndIssueNumbers(t *testing.T) {
	runBriefSummaryCases(t, []briefSummaryCase{
		{
			name:  "sentence starting with issue number is kept",
			title: "feat: fallback title",
			body:  "#12 fixes the retry loop.",
			want:  "#12 fixes the retry loop.",
		},
		{
			name:  "issue number paragraph after standalone Summary: is kept",
			title: "feat: fallback title",
			body:  "Summary:\n\n#12 fixes the retry loop.",
			want:  "#12 fixes the retry loop.",
		},
		{
			name:  "seven hashes is not a Markdown heading and is kept",
			title: "feat: fallback title",
			body:  "####### Not a heading.",
			want:  "####### Not a heading.",
		},
		{
			name:  "one to six hash headings with whitespace are skipped",
			title: "feat: fallback title",
			body:  "# Level 1\n## Level 2\n###### Level 6\n\nKeep this prose.",
			want:  "Keep this prose.",
		},
		{
			name:  "bare one to six hash lines at end of line are skipped",
			title: "feat: fallback title",
			body:  "#\n###\n######\n\nKeep this prose.",
			want:  "Keep this prose.",
		},
		{
			name:  "six-hash heading followed by tab is skipped",
			title: "feat: fallback title",
			body:  "######\tTabbed heading\n\nKeep this prose.",
			want:  "Keep this prose.",
		},
	})
}

// #269 AC3: replace trailing colon with a period while leaving ., ?, and ! intact.
func TestIssue269_AC3_TrailingColonAndPunctuation(t *testing.T) {
	runBriefSummaryCases(t, []briefSummaryCase{
		{
			name:  "trailing colon turns into a single period",
			title: "feat: fallback title",
			body:  "Updates retry handling:",
			want:  "Updates retry handling.",
		},
		{
			name:  "trailing colon before blank line and bullet list turns into a period",
			title: "feat: fallback title",
			body:  "Updates retry handling:\n\n- Retry on timeout\n- Cap attempts",
			want:  "Updates retry handling.",
		},
		{
			name:  "trailing colon with spaces turns into a single period",
			title: "feat: fallback title",
			body:  "Updates retry handling :   ",
			want:  "Updates retry handling.",
		},
		{
			name:  "mid-sentence colon is kept intact",
			title: "feat: fallback title",
			body:  "Updates retry handling: adds backoff.",
			want:  "Updates retry handling: adds backoff.",
		},
		{
			name:  "sentence ending in period is left alone",
			title: "feat: fallback title",
			body:  "Updates retry handling.",
			want:  "Updates retry handling.",
		},
		{
			name:  "sentence ending in question mark is left alone",
			title: "feat: fallback title",
			body:  "Why update retry handling?",
			want:  "Why update retry handling?",
		},
		{
			name:  "sentence ending in exclamation point is left alone",
			title: "feat: fallback title",
			body:  "Updates retry handling!",
			want:  "Updates retry handling!",
		},
	})
}

// #269 AC4: fall back to cleaned PR title when no prose sentence remains.
func TestIssue269_AC4_TitleFallbackAfterLabelsAndHeadings(t *testing.T) {
	runBriefSummaryCases(t, []briefSummaryCase{
		{
			name:  "colon-only body falls back to cleaned title",
			title: "fix(retry): keep summary fallback (#269)",
			body:  ":",
			want:  "Keep summary fallback.",
		},
		{
			name:  "standalone Summary: followed by colon-only line falls back to cleaned title",
			title: "fix(retry): keep summary fallback (#269)",
			body:  "Summary:\n\n:",
			want:  "Keep summary fallback.",
		},
		{
			name:  "standalone Summary: with no following paragraph falls back to cleaned title",
			title: "fix(retry): keep summary fallback (#269)",
			body:  "Summary:\n\nCloses #269",
			want:  "Keep summary fallback.",
		},
		{
			name:  "standalone TL;DR: with only headings falls back to cleaned title",
			title: "fix(retry): keep summary fallback (#269)",
			body:  "TL;DR:\n\n## Details\n###\n",
			want:  "Keep summary fallback.",
		},
	})
}
