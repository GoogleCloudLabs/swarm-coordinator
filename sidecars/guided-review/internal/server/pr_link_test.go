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
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func repoRoot(t *testing.T) string {
	t.Helper()
	root, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatalf("resolve repo root: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "go.mod")); err != nil {
		t.Fatalf("expected go.mod at repo root %s: %v", root, err)
	}
	return root
}

func runPostPRLink(t *testing.T, extraEnv map[string]string, args ...string) (string, string, error) {
	t.Helper()
	script := filepath.Join(repoRoot(t), "scripts", "post_pr_link.sh")
	if _, err := os.Stat(script); err != nil {
		t.Fatalf("scripts/post_pr_link.sh missing: %v", err)
	}
	cmd := exec.Command(script, args...)
	env := []string{
		"PATH=" + os.Getenv("PATH"),
		"HOME=" + os.Getenv("HOME"),
	}
	for k, v := range extraEnv {
		env = append(env, k+"="+v)
	}
	cmd.Env = env
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	return stdout.String(), stderr.String(), err
}

func assertLineContains(t *testing.T, output, label string, tokens ...string) {
	t.Helper()
	for _, line := range strings.Split(output, "\n") {
		if strings.Contains(strings.ToLower(line), strings.ToLower(label)) {
			allMatch := true
			for _, tok := range tokens {
				if !strings.Contains(line, tok) {
					allMatch = false
					break
				}
			}
			if allMatch {
				return
			}
		}
	}
	t.Errorf("expected a line containing %q and %v\ngot:\n%s", label, tokens, output)
}

func writeTempJSON(t *testing.T, name string, payload any) string {
	t.Helper()
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal %s: %v", name, err)
	}
	p := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(p, raw, 0o600); err != nil {
		t.Fatalf("write %s: %v", name, err)
	}
	return p
}

// AC1: action.yml defines a composite GitHub Action with required/default inputs and safe env passing.
func TestPRLinkActionManifest(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join(repoRoot(t), "action.yml"))
	if err != nil {
		t.Fatalf("read action.yml: %v", err)
	}
	content := string(raw)

	requiredSubstrings := []string{
		"using:",
		"composite",
		"review_app_url:",
		"enabled:",
		"default: 'true'",
		"GUIDED_REVIEW_ENABLED:",
		"wave_brief_path:",
		".agents/coordinator/runtime/wave_brief.json",
		"github_token:",
		"${{ github.token }}",
		"shell: bash",
		"scripts/post_pr_link.sh",
		"REVIEW_APP_URL:",
		"WAVE_BRIEF_PATH:",
		"GITHUB_TOKEN:",
		"GITHUB_API_URL:",
		"GITHUB_REPOSITORY:",
		"PR_NUMBER:",
	}
	for _, want := range requiredSubstrings {
		if !strings.Contains(content, want) {
			t.Errorf("action.yml missing required token %q", want)
		}
	}

	// Verify untrusted inputs are passed via env:, not interpolated directly in a run: command.
	for _, line := range strings.Split(content, "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "run:") && strings.Contains(trimmed, "${{ inputs.") {
			t.Errorf("action.yml must not interpolate inputs directly in run line: %s", trimmed)
		}
	}
}

// AC2: --format-only on a traditional PR without wave_brief.json emits marker, normalized URL, breakdown, and no bundle block.
func TestPRLinkFormatOnlyTraditionalPR(t *testing.T) {
	files := []map[string]any{
		{"filename": "internal/auth/handler.go", "additions": 40, "deletions": 10},
		{"filename": "internal/auth/handler_test.go", "additions": 25, "deletions": 5},
		{"filename": "frontend/src/styles/app.css", "additions": 12, "deletions": 3},
		{"filename": "package-lock.json", "additions": 100, "deletions": 50},
		{"filename": "README.md", "additions": 8, "deletions": 2},
	}
	filesPath := writeTempJSON(t, "files.json", files)
	missingBrief := filepath.Join(t.TempDir(), "does-not-exist.json")

	stdout, stderr, err := runPostPRLink(t, map[string]string{
		"REVIEW_APP_URL":    "https://review.example.com/",
		"GITHUB_REPOSITORY": "acme/guided-pr-review",
		"PR_NUMBER":         "42",
		"WAVE_BRIEF_PATH":   missingBrief,
		"FILES_JSON_PATH":   filesPath,
	}, "--format-only")
	if err != nil {
		t.Fatalf("post_pr_link.sh --format-only failed: %v\nstderr: %s", err, stderr)
	}

	wantURL := "[Open Guided Review](https://review.example.com/review/acme/guided-pr-review/pull/42)"
	for _, want := range []string{"<!-- guided-pr-review-link -->", wantURL} {
		if !strings.Contains(stdout, want) {
			t.Errorf("expected output to contain %q\ngot:\n%s", want, stdout)
		}
	}
	assertLineContains(t, stdout, "Production", "+40", "-10")
	assertLineContains(t, stdout, "Tests", "+25", "-5")
	assertLineContains(t, stdout, "Styles", "+12", "-3")
	assertLineContains(t, stdout, "Other", "+108", "-52")
	if strings.Contains(stdout, "<!-- guided-review-bundle:") {
		t.Errorf("expected no guided-review-bundle block when wave_brief.json is absent\ngot:\n%s", stdout)
	}
}

// AC3: --format-only with valid wave_brief.json embeds compact single-line JSON and escapes "-->".
func TestPRLinkFormatOnlyWithWaveBrief(t *testing.T) {
	brief := map[string]any{
		"schema_version": "1.0",
		"summary":        "Fix parser a --> b edge case",
		"focus_guide":    []string{"Check auth"},
		"tickets":        []string{"9"},
	}
	briefPath := writeTempJSON(t, "wave_brief.json", brief)
	filesPath := writeTempJSON(t, "files.json", []map[string]any{
		{"filename": "internal/app/run.go", "additions": 10, "deletions": 2},
	})

	stdout, stderr, err := runPostPRLink(t, map[string]string{
		"REVIEW_APP_URL":    "https://review.example.com",
		"GITHUB_REPOSITORY": "acme/guided-pr-review",
		"PR_NUMBER":         "9",
		"WAVE_BRIEF_PATH":   briefPath,
		"FILES_JSON_PATH":   filesPath,
	}, "--format-only")
	if err != nil {
		t.Fatalf("post_pr_link.sh --format-only failed: %v\nstderr: %s", err, stderr)
	}

	const prefix = "<!-- guided-review-bundle: "
	const suffix = " -->"
	var bundleLine string
	for _, line := range strings.Split(stdout, "\n") {
		if strings.HasPrefix(line, prefix) && strings.HasSuffix(line, suffix) {
			bundleLine = line
			break
		}
	}
	if bundleLine == "" {
		t.Fatalf("expected single-line %q...%q block in output:\n%s", prefix, suffix, stdout)
	}

	payload := strings.TrimSuffix(strings.TrimPrefix(bundleLine, prefix), suffix)
	if strings.Contains(payload, "-->") {
		t.Fatalf("bundle JSON payload must escape literal '-->' to keep HTML comment valid: %s", payload)
	}

	var decoded struct {
		SchemaVersion string   `json:"schema_version"`
		Summary       string   `json:"summary"`
		FocusGuide    []string `json:"focus_guide"`
		Tickets       []string `json:"tickets"`
	}
	if err := json.Unmarshal([]byte(payload), &decoded); err != nil {
		t.Fatalf("unmarshal embedded guided-review-bundle JSON: %v (payload=%s)", err, payload)
	}
	if decoded.SchemaVersion != "1.0" || decoded.Summary != "Fix parser a --> b edge case" {
		t.Errorf("unexpected decoded bundle: %+v", decoded)
	}
	if len(decoded.FocusGuide) != 1 || decoded.FocusGuide[0] != "Check auth" {
		t.Errorf("unexpected focus_guide: %+v", decoded.FocusGuide)
	}
	if len(decoded.Tickets) != 1 || decoded.Tickets[0] != "9" {
		t.Errorf("unexpected tickets: %+v", decoded.Tickets)
	}
}

// AC4: Malformed wave_brief.json warns to stderr and still produces a valid PR link comment without bundle block.
func TestPRLinkFormatOnlyMalformedWaveBrief(t *testing.T) {
	badBrief := filepath.Join(t.TempDir(), "wave_brief.json")
	if err := os.WriteFile(badBrief, []byte("{not valid json"), 0o600); err != nil {
		t.Fatalf("write bad brief: %v", err)
	}
	filesPath := writeTempJSON(t, "files.json", []map[string]any{})

	stdout, stderr, err := runPostPRLink(t, map[string]string{
		"REVIEW_APP_URL":    "https://review.example.com",
		"GITHUB_REPOSITORY": "acme/guided-pr-review",
		"PR_NUMBER":         "12",
		"WAVE_BRIEF_PATH":   badBrief,
		"FILES_JSON_PATH":   filesPath,
	}, "--format-only")
	if err != nil {
		t.Fatalf("expected graceful exit 0 for malformed wave_brief.json, got %v\nstderr: %s", err, stderr)
	}
	if strings.TrimSpace(stderr) == "" {
		t.Errorf("expected warning on stderr for malformed wave_brief.json")
	}
	if !strings.Contains(stdout, "<!-- guided-pr-review-link -->") {
		t.Errorf("expected link marker in stdout:\n%s", stdout)
	}
	if !strings.Contains(stdout, "[Open Guided Review](https://review.example.com/review/acme/guided-pr-review/pull/12)") {
		t.Errorf("expected review link in stdout:\n%s", stdout)
	}
	if strings.Contains(stdout, "<!-- guided-review-bundle:") {
		t.Errorf("malformed wave_brief.json must not emit guided-review-bundle marker:\n%s", stdout)
	}
}

// AC5: Creates a single PR comment on both github.com and GHES (/api/v3) API bases using Bearer auth.
func TestPRLinkCreateCommentGitHubAndGHES(t *testing.T) {
	cases := []struct {
		name   string
		prefix string
	}{
		{name: "github.com", prefix: ""},
		{name: "ghes", prefix: "/api/v3"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var (
				mu          sync.Mutex
				postCount   int
				patchCount  int
				postedBody  string
				seenAuthErr string
			)

			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				mu.Lock()
				defer mu.Unlock()

				if r.Header.Get("Authorization") != "Bearer test-token-placeholder" {
					seenAuthErr = fmt.Sprintf("bad auth header on %s %s: %q", r.Method, r.URL.Path, r.Header.Get("Authorization"))
				}

				filesPath := tc.prefix + "/repos/acme/widgets/pulls/17/files"
				commentsPath := tc.prefix + "/repos/acme/widgets/issues/17/comments"
				switch {
				case r.Method == http.MethodGet && r.URL.Path == filesPath:
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode([]map[string]any{
						{"filename": "internal/api/routes.go", "additions": 30, "deletions": 4},
						{"filename": "internal/api/routes_test.go", "additions": 15, "deletions": 2},
						{"filename": "frontend/src/theme.css", "additions": 6, "deletions": 1},
					})
				case r.Method == http.MethodGet && r.URL.Path == commentsPath:
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode([]map[string]any{
						{"id": 101, "body": "Human review note"},
					})
				case r.Method == http.MethodPost && r.URL.Path == commentsPath:
					postCount++
					var req struct {
						Body string `json:"body"`
					}
					if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
						http.Error(w, err.Error(), http.StatusBadRequest)
						return
					}
					postedBody = req.Body
					w.WriteHeader(http.StatusCreated)
					_, _ = w.Write([]byte(`{"id": 500}`))
				case r.Method == http.MethodPatch:
					patchCount++
					w.WriteHeader(http.StatusOK)
				default:
					http.NotFound(w, r)
				}
			}))
			defer srv.Close()

			briefPath := writeTempJSON(t, "wave_brief.json", map[string]any{"wave": 1})
			_, stderr, err := runPostPRLink(t, map[string]string{
				"REVIEW_APP_URL":    "https://review.corp.example",
				"GITHUB_REPOSITORY": "acme/widgets",
				"PR_NUMBER":         "17",
				"GITHUB_API_URL":    srv.URL + tc.prefix,
				"GITHUB_TOKEN":      "test-token-placeholder",
				"WAVE_BRIEF_PATH":   briefPath,
			})
			if err != nil {
				t.Fatalf("post_pr_link.sh failed: %v\nstderr: %s", err, stderr)
			}

			mu.Lock()
			defer mu.Unlock()
			if seenAuthErr != "" {
				t.Error(seenAuthErr)
			}
			if postCount != 1 || patchCount != 0 {
				t.Fatalf("expected 1 POST and 0 PATCH, got post=%d patch=%d", postCount, patchCount)
			}
			for _, want := range []string{
				"<!-- guided-pr-review-link -->",
				"[Open Guided Review](https://review.corp.example/review/acme/widgets/pull/17)",
				`<!-- guided-review-bundle: {"wave":1} -->`,
			} {
				if !strings.Contains(postedBody, want) {
					t.Errorf("posted comment missing %q\nbody:\n%s", want, postedBody)
				}
			}
			assertLineContains(t, postedBody, "Production", "+30", "-4")
			assertLineContains(t, postedBody, "Tests", "+15", "-2")
			assertLineContains(t, postedBody, "Styles", "+6", "-1")
		})
	}
}

// AC6: Finds existing marker comment across paginated Link headers and PATCHes it in place with zero POSTs.
func TestPRLinkIdempotentUpdatePaginated(t *testing.T) {
	var (
		mu          sync.Mutex
		postCount   int
		patchCount  int
		patchedPath string
		patchedBody string
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()

		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/repos/acme/widgets/pulls/23/files":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode([]map[string]any{
				{"filename": "cmd/app/main.go", "additions": 11, "deletions": 3},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/repos/acme/widgets/issues/23/comments":
			w.Header().Set("Content-Type", "application/json")
			if r.URL.Query().Get("page") == "2" {
				_ = json.NewEncoder(w).Encode([]map[string]any{
					{"id": 202, "body": "<!-- guided-pr-review-link -->\nPrevious review link"},
				})
				return
			}
			nextURL := fmt.Sprintf("<http://%s/repos/acme/widgets/issues/23/comments?page=2>; rel=\"next\"", r.Host)
			w.Header().Set("Link", nextURL)
			_ = json.NewEncoder(w).Encode([]map[string]any{
				{"id": 201, "body": "Unrelated comment on page 1"},
			})
		case r.Method == http.MethodPatch && r.URL.Path == "/repos/acme/widgets/issues/comments/202":
			patchCount++
			patchedPath = r.URL.Path
			var req struct {
				Body string `json:"body"`
			}
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			patchedBody = req.Body
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"id": 202}`))
		case r.Method == http.MethodPost:
			postCount++
			w.WriteHeader(http.StatusCreated)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	_, stderr, err := runPostPRLink(t, map[string]string{
		"REVIEW_APP_URL":    "https://review.example.com",
		"GITHUB_REPOSITORY": "acme/widgets",
		"PR_NUMBER":         "23",
		"GITHUB_API_URL":    srv.URL,
		"GITHUB_TOKEN":      "test-token-placeholder",
		"WAVE_BRIEF_PATH":   filepath.Join(t.TempDir(), "missing.json"),
	})
	if err != nil {
		t.Fatalf("post_pr_link.sh failed: %v\nstderr: %s", err, stderr)
	}

	mu.Lock()
	defer mu.Unlock()
	if patchCount != 1 || postCount != 0 {
		t.Fatalf("expected 1 PATCH and 0 POST, got patch=%d post=%d", patchCount, postCount)
	}
	if patchedPath != "/repos/acme/widgets/issues/comments/202" {
		t.Errorf("unexpected PATCH path: %s", patchedPath)
	}
	for _, want := range []string{
		"<!-- guided-pr-review-link -->",
		"[Open Guided Review](https://review.example.com/review/acme/widgets/pull/23)",
		"+11", "-3",
	} {
		if !strings.Contains(patchedBody, want) {
			t.Errorf("patched comment missing %q\nbody:\n%s", want, patchedBody)
		}
	}
}

// AC7: Missing required inputs (and a malformed non-empty REVIEW_APP_URL) fail non-zero; API errors never leak GITHUB_TOKEN.
// An empty REVIEW_APP_URL is a clean skip since #245 (see TestPRLinkSkipsWhenDisabledOrURLEmpty).
func TestPRLinkValidationAndTokenRedaction(t *testing.T) {
	missingCases := []struct {
		name    string
		env     map[string]string
		args    []string
		wantErr string
	}{
		{
			name:    "malformed non-empty review app url",
			env:     map[string]string{"REVIEW_APP_URL": "review.example.com", "GITHUB_REPOSITORY": "acme/r", "PR_NUMBER": "1"},
			args:    []string{"--format-only"},
			wantErr: "REVIEW_APP_URL",
		},
		{
			name:    "missing repository",
			env:     map[string]string{"REVIEW_APP_URL": "https://r.example", "PR_NUMBER": "1"},
			args:    []string{"--format-only"},
			wantErr: "GITHUB_REPOSITORY",
		},
		{
			name:    "missing pr number",
			env:     map[string]string{"REVIEW_APP_URL": "https://r.example", "GITHUB_REPOSITORY": "acme/r"},
			args:    []string{"--format-only"},
			wantErr: "PR_NUMBER",
		},
		{
			name:    "missing token in post mode",
			env:     map[string]string{"REVIEW_APP_URL": "https://r.example", "GITHUB_REPOSITORY": "acme/r", "PR_NUMBER": "1"},
			wantErr: "GITHUB_TOKEN",
		},
	}

	for _, tc := range missingCases {
		t.Run(tc.name, func(t *testing.T) {
			_, stderr, err := runPostPRLink(t, tc.env, tc.args...)
			if err == nil {
				t.Fatalf("expected non-zero exit for %s", tc.name)
			}
			if !strings.Contains(stderr, tc.wantErr) {
				t.Errorf("expected stderr to mention %q, got: %s", tc.wantErr, stderr)
			}
		})
	}

	t.Run("api error redacts token", func(t *testing.T) {
		const fakeToken = "test-secret-placeholder-value"
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"message":"Bad credentials"}`))
		}))
		defer srv.Close()

		stdout, stderr, err := runPostPRLink(t, map[string]string{
			"REVIEW_APP_URL":    "https://review.example.com",
			"GITHUB_REPOSITORY": "acme/widgets",
			"PR_NUMBER":         "7",
			"GITHUB_API_URL":    srv.URL,
			"GITHUB_TOKEN":      fakeToken,
		})
		if err == nil {
			t.Fatalf("expected non-zero exit on 401 API error")
		}
		if !strings.Contains(stderr, "401") {
			t.Errorf("expected HTTP status 401 in stderr, got: %s", stderr)
		}
		if strings.Contains(stdout, fakeToken) || strings.Contains(stderr, fakeToken) {
			t.Fatalf("GITHUB_TOKEN leaked in script output!\nstdout: %s\nstderr: %s", stdout, stderr)
		}
	})
}

// AC8: Script is executable, <=150 lines, has required headers; docs cover github.com and GHES setup.
func TestPRLinkScriptInvariantsAndDocs(t *testing.T) {
	root := repoRoot(t)

	scriptPath := filepath.Join(root, "scripts", "post_pr_link.sh")
	info, err := os.Stat(scriptPath)
	if err != nil {
		t.Fatalf("stat scripts/post_pr_link.sh: %v", err)
	}
	if info.Mode().Perm()&0o111 == 0 {
		t.Errorf("scripts/post_pr_link.sh must be executable, mode=%o", info.Mode().Perm())
	}

	scriptRaw, err := os.ReadFile(scriptPath)
	if err != nil {
		t.Fatalf("read scripts/post_pr_link.sh: %v", err)
	}
	lines := strings.Split(strings.TrimSuffix(string(scriptRaw), "\n"), "\n")
	if len(lines) < 2 {
		t.Fatalf("scripts/post_pr_link.sh too short (%d lines)", len(lines))
	}
	if lines[0] != "#!/usr/bin/env bash" {
		t.Errorf("line 1 must be '#!/usr/bin/env bash', got %q", lines[0])
	}
	if !strings.HasPrefix(lines[1], "# AGENT_UNIT: ") {
		t.Errorf("line 2 must start with '# AGENT_UNIT: ', got %q", lines[1])
	}
	if len(lines) > 150 {
		t.Errorf("scripts/post_pr_link.sh has %d lines (max 150)", len(lines))
	}

	docRaw, err := os.ReadFile(filepath.Join(root, "docs", "github-action.md"))
	if err != nil {
		t.Fatalf("read docs/github-action.md: %v", err)
	}
	doc := string(docRaw)
	for _, want := range []string{
		"github.com",
		"github.example.com",
		"review_app_url",
		"wave_brief_path",
		"github_token",
		"enabled",
		"pull-requests: write",
		"<!-- guided-pr-review-link -->",
	} {
		if !strings.Contains(doc, want) {
			t.Errorf("docs/github-action.md missing required section/token %q", want)
		}
	}
}
