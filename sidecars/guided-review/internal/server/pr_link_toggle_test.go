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

package server_test

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync/atomic"
	"testing"
)

// AC7 (#245): enabled=false or an empty review_app_url exits 0 with a skip log line and zero GitHub API calls.
func TestPRLinkSkipsWhenDisabledOrURLEmpty(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`[]`))
	}))
	defer srv.Close()
	base := map[string]string{
		"GITHUB_REPOSITORY": "acme/widgets", "PR_NUMBER": "7",
		"GITHUB_API_URL": srv.URL, "GITHUB_TOKEN": "test-token-placeholder",
	}
	with := func(extra map[string]string) map[string]string {
		env := map[string]string{}
		for k, v := range base {
			env[k] = v
		}
		for k, v := range extra {
			env[k] = v
		}
		return env
	}

	cases := []struct {
		name string
		env  map[string]string
		args []string
	}{
		{"enabled=false", with(map[string]string{"GUIDED_REVIEW_ENABLED": "false", "REVIEW_APP_URL": "https://review.example.com"}), nil},
		{"enabled=0", with(map[string]string{"GUIDED_REVIEW_ENABLED": "0", "REVIEW_APP_URL": "https://review.example.com"}), nil},
		{"enabled=Off", with(map[string]string{"GUIDED_REVIEW_ENABLED": " Off ", "REVIEW_APP_URL": "https://review.example.com"}), nil},
		{"enabled=no without token or repo", map[string]string{"GUIDED_REVIEW_ENABLED": "no", "REVIEW_APP_URL": "https://review.example.com"}, nil},
		{"enabled=false with malformed url", with(map[string]string{"GUIDED_REVIEW_ENABLED": "FALSE", "REVIEW_APP_URL": "not-a-url"}), nil},
		{"empty url", with(map[string]string{"REVIEW_APP_URL": ""}), nil},
		{"blank url", with(map[string]string{"GUIDED_REVIEW_ENABLED": "true", "REVIEW_APP_URL": "   "}), nil},
		{"unset url without token", map[string]string{}, nil},
		{"empty url format-only", with(map[string]string{"REVIEW_APP_URL": ""}), []string{"--format-only"}},
		{"empty url flag", with(map[string]string{"REVIEW_APP_URL": "https://review.example.com"}), []string{"--review-app-url", ""}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			before := hits.Load()
			stdout, stderr, err := runPostPRLink(t, tc.env, tc.args...)
			if err != nil {
				t.Fatalf("expected exit 0, got %v\nstderr: %s", err, stderr)
			}
			if strings.TrimSpace(stdout) != "" {
				t.Errorf("skip must not emit a comment body on stdout, got: %q", stdout)
			}
			if !strings.Contains(strings.ToLower(stderr), "skipped") {
				t.Errorf("expected a 'skipped' log line on stderr, got: %q", stderr)
			}
			if got := hits.Load() - before; got != 0 {
				t.Errorf("skip made %d GitHub API calls, want 0", got)
			}
		})
	}

	// A malformed non-empty URL with enabled=true still fails non-zero.
	_, stderr, err := runPostPRLink(t, with(map[string]string{"GUIDED_REVIEW_ENABLED": "true", "REVIEW_APP_URL": "ftp://review.example.com"}))
	if err == nil || !strings.Contains(stderr, "REVIEW_APP_URL") {
		t.Fatalf("malformed URL must exit non-zero mentioning REVIEW_APP_URL; err=%v stderr=%q", err, stderr)
	}
}

// AC7/AC9 (#245): action.yml makes review_app_url optional, adds `enabled`, and docs cover the toggles and caps.
func TestPRLinkToggleManifestAndDocs(t *testing.T) {
	root := repoRoot(t)
	raw, err := os.ReadFile(filepath.Join(root, "action.yml"))
	if err != nil {
		t.Fatalf("read action.yml: %v", err)
	}
	manifest := string(raw)
	if strings.Contains(manifest, "required: true") {
		t.Errorf("action.yml must not mark any input required: true")
	}
	if !regexp.MustCompile(`(?s)review_app_url:\s*\n\s+description:[^\n]*\n\s+required: false`).MatchString(manifest) {
		t.Errorf("review_app_url must declare required: false")
	}
	if !regexp.MustCompile(`(?s)enabled:\s*\n\s+description:[^\n]*\n\s+required: false\s*\n\s+default: 'true'`).MatchString(manifest) {
		t.Errorf("enabled input must be optional with default 'true'")
	}
	if !strings.Contains(manifest, "GUIDED_REVIEW_ENABLED: ${{ inputs.enabled }}") {
		t.Errorf("enabled input must reach the script via env GUIDED_REVIEW_ENABLED")
	}

	docs := map[string][]string{
		"github-action.md":    {"enabled:", "GUIDED_REVIEW_ENABLED", "review_app_url", "skipped"},
		"deploy-cloud-run.md": {"ASK_AGENT_ENABLED", "disabled", "403", "2,000", "2,048", "systemInstruction", "<user_question>", "<pr_diff>"},
	}
	for name, tokens := range docs {
		body, err := os.ReadFile(filepath.Join(root, "docs", name))
		if err != nil {
			t.Fatalf("read docs/%s: %v", name, err)
		}
		for _, tok := range tokens {
			if !strings.Contains(string(body), tok) {
				t.Errorf("docs/%s missing %q", name, tok)
			}
		}
	}
}
