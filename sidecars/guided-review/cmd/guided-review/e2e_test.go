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

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/providers"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/qa"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/server"
)

func TestDockerfileAndDeployGuideContract(t *testing.T) {
	root := filepath.Join("..", "..")

	t.Run("Dockerfile", func(t *testing.T) {
		dockerfileBytes, err := os.ReadFile(filepath.Join(root, "Dockerfile"))
		if err != nil {
			t.Fatalf("read Dockerfile: %v", err)
		}
		dockerfile := string(dockerfileBytes)
		requiredDockerSnippets := []string{
			"FROM node:20-alpine",
			"WORKDIR /src/frontend",
			"frontend/package*.json",
			"npm ci",
			"npm run build",
			"FROM golang:1.23-alpine",
			"WORKDIR /src",
			"CGO_ENABLED=0",
			"GOOS=linux",
			`-ldflags="-s -w"`,
			"-o /guided-review ./cmd/guided-review",
			"FROM alpine:3.21",
			"ca-certificates",
			"git",
			"adduser",
			"WORKDIR /app",
			"COPY --from=",
			"/app/guided-review",
			"/app/frontend/dist",
			"ENV PORT=8080",
			"EXPOSE 8080",
			`exec /app/guided-review -addr :${PORT:-8080}`,
		}
		for _, want := range requiredDockerSnippets {
			if !strings.Contains(dockerfile, want) {
				t.Errorf("Dockerfile missing required directive/snippet %q", want)
			}
		}
		foundNonRootUser := false
		for _, line := range strings.Split(dockerfile, "\n") {
			trimmed := strings.TrimSpace(line)
			if strings.HasPrefix(trimmed, "USER ") {
				user := strings.TrimSpace(strings.TrimPrefix(trimmed, "USER "))
				if user != "" && user != "root" && user != "0" {
					foundNonRootUser = true
				}
			}
		}
		if !foundNonRootUser {
			t.Errorf("Dockerfile must switch to a non-root USER in the runtime stage")
		}
	})

	t.Run("DeployGuide", func(t *testing.T) {
		guideBytes, err := os.ReadFile(filepath.Join(root, "docs", "deploy-cloud-run.md"))
		if err != nil {
			t.Fatalf("read docs/deploy-cloud-run.md: %v", err)
		}
		guide := string(guideBytes)
		requiredGuideSnippets := []string{
			"github.com",
			"github.example.com",
			"/auth/callback",
			"gcloud run deploy",
			"GITHUB_HOST",
			"GITHUB_API_BASE",
			"GITHUB_CLIENT_ID",
			"GITHUB_CLIENT_SECRET",
			"SESSION_SECRET",
			"OAUTH_CALLBACK_URL",
			"GEMINI_API_KEY",
			"GEMINI_MODEL",
			"GUIDED_REVIEW_MODE=hosted",
			"GUIDED_REVIEW_DIST_DIR",
			"GUIDED_REVIEW_MODE=local",
			"GUIDED_REVIEW_REPO=",
			"./guided-review -addr :8080",
			"go run ./cmd/guided-review",
		}
		for _, want := range requiredGuideSnippets {
			if !strings.Contains(guide, want) {
				t.Errorf("docs/deploy-cloud-run.md missing required section/snippet %q", want)
			}
		}
	})
}

func TestE2ELocalModeFullStack(t *testing.T) {
	origCfg := server.GetOAuthConfig()
	t.Cleanup(func() {
		server.SetOAuthConfig(origCfg)
		server.SetDistDir("")
		qa.SetDefaultResponder(nil)
	})

	repoDir, waveHeadSHA := initLocalE2ERepo(t)
	distDir := t.TempDir()
	writeFileOrFail(t, filepath.Join(distDir, "index.html"), "<!doctype html><html><body><!-- guided-review-spa-index --></body></html>")
	writeFileOrFail(t, filepath.Join(distDir, "assets", "app.js"), "console.log('guided-review-bundle');\n")

	server.SetOAuthConfig(server.OAuthConfig{
		Mode:          "local",
		LocalRepoPath: repoDir,
	})
	server.SetDistDir(distDir)
	qa.SetDefaultResponder(qa.OfflineResponder{})

	appSrv := httptest.NewServer(buildMux())
	t.Cleanup(appSrv.Close)

	// 1. /api/health & /api/me
	var health map[string]string
	mustGetJSON(t, appSrv.Client(), appSrv.URL+"/api/health", http.StatusOK, &health)
	if health["status"] != "ok" {
		t.Fatalf("health status = %q, want ok", health["status"])
	}

	var me struct {
		Authenticated bool   `json:"authenticated"`
		Login         string `json:"login"`
		Mode          string `json:"mode"`
	}
	mustGetJSON(t, appSrv.Client(), appSrv.URL+"/api/me", http.StatusOK, &me)
	if !me.Authenticated || me.Login != "local" || me.Mode != "local" {
		t.Fatalf("/api/me = %+v, want authenticated local mode", me)
	}

	// 2. /api/heads prioritizes preview/wave-* branches first
	var headsResp struct {
		Heads       []string `json:"heads"`
		DefaultBase string   `json:"default_base"`
	}
	mustGetJSON(t, appSrv.Client(), appSrv.URL+"/api/heads", http.StatusOK, &headsResp)
	if len(headsResp.Heads) < 3 || headsResp.Heads[0] != "preview/wave-1" {
		t.Fatalf("/api/heads = %+v, want preview/wave-1 first", headsResp.Heads)
	}

	// 3. Traditional branch diff (main..feat/traditional)
	var tradBundle model.ReviewBundle
	mustGetJSON(t, appSrv.Client(), appSrv.URL+"/api/review?provider=local&ref=main..feat/traditional", http.StatusOK, &tradBundle)
	if tradBundle.Source != "local" || tradBundle.BaseRef != "main" || tradBundle.HeadRef != "feat/traditional" {
		t.Fatalf("traditional bundle header = %+v", tradBundle)
	}
	tradFiles := indexFilesByPath(tradBundle.Files)
	assertTier(t, tradFiles, "internal/auth/guard.go", model.TierMustRead)
	if len(tradFiles["internal/auth/guard.go"].Reasons) == 0 {
		t.Errorf("expected must_read reasons for internal/auth/guard.go")
	}
	assertTier(t, tradFiles, "internal/core/calc.go", model.TierSkim)
	if tradFiles["internal/core/calc.go"].VirtualUnit != "internal/core" {
		t.Errorf("calc.go virtual_unit = %q, want internal/core", tradFiles["internal/core/calc.go"].VirtualUnit)
	}
	assertTier(t, tradFiles, "internal/core/calc_test.go", model.TierTests)
	assertTier(t, tradFiles, "frontend/src/theme.css", model.TierStyles)
	if tradBundle.Breakdown.ProdAdded <= 0 || tradBundle.Breakdown.TestAdded <= 0 || tradBundle.Breakdown.StyleAdded <= 0 {
		t.Errorf("expected positive prod/test/style additions, got %+v", tradBundle.Breakdown)
	}

	// 4. Wave branch diff with AGENT_UNIT: headers + wave_brief.json (main..preview/wave-1)
	var waveBundle model.ReviewBundle
	mustGetJSON(t, appSrv.Client(), appSrv.URL+"/api/review?provider=local&ref=main..preview/wave-1", http.StatusOK, &waveBundle)
	if waveBundle.Title != "Wave 1 Guided Verification" {
		t.Errorf("wave title = %q, want Wave 1 Guided Verification", waveBundle.Title)
	}
	if !strings.Contains(waveBundle.Summary, "Auth policy and billing ledger") {
		t.Errorf("wave summary = %q, want brief executive_summary", waveBundle.Summary)
	}
	if len(waveBundle.FocusGuide) != 2 {
		t.Errorf("wave focus_guide len = %d, want 2", len(waveBundle.FocusGuide))
	}
	waveFiles := indexFilesByPath(waveBundle.Files)
	assertTier(t, waveFiles, "internal/auth/policy.go", model.TierMustRead)
	if got := waveFiles["internal/auth/policy.go"]; got.VirtualUnit != "auth-core" || got.AgentRole != "Enforces per-user session checks" || got.TicketID != "#10" {
		t.Errorf("policy.go metadata = %+v, want virtual_unit=auth-core agent_role and ticket #10", got)
	}
	assertTier(t, waveFiles, "internal/billing/ledger.go", model.TierSkim)
	if got := waveFiles["internal/billing/ledger.go"]; got.VirtualUnit != "billing-ledger" || got.AgentRole != "Tracks wave settlement totals" {
		t.Errorf("ledger.go metadata = %+v, want virtual_unit=billing-ledger and agent_role", got)
	}
	assertTier(t, waveFiles, "internal/billing/ledger_test.go", model.TierTests)
	assertTier(t, waveFiles, "frontend/src/styles/panel.css", model.TierStyles)
	if waveBundle.Breakdown.ProdAdded <= 0 || waveBundle.Breakdown.TestAdded <= 0 || waveBundle.Breakdown.StyleAdded <= 0 {
		t.Errorf("wave breakdown missing counts: %+v", waveBundle.Breakdown)
	}

	// 5. POST /api/review/ask returns grounded citations + draft comment
	askPayload := map[string]any{
		"provider":   "local",
		"ref":        "main..preview/wave-1",
		"focus_path": "internal/auth/policy.go",
		"question":   "Does ValidateSession reject empty tokens?",
	}
	var qaResp model.QAResponse
	mustPostJSON(t, appSrv.Client(), appSrv.URL+"/api/review/ask", askPayload, http.StatusOK, &qaResp)
	if strings.TrimSpace(qaResp.Answer) == "" || strings.TrimSpace(qaResp.DraftComment) == "" {
		t.Fatalf("expected non-empty Q&A answer and draft_comment, got %+v", qaResp)
	}
	if len(qaResp.Citations) == 0 || qaResp.Citations[0].Path != "internal/auth/policy.go" || qaResp.Citations[0].StartLine < 1 {
		t.Fatalf("expected grounded citation on internal/auth/policy.go, got %+v", qaResp.Citations)
	}

	// 6. POST /api/review/submit writes decision + inline comment to wave_reviews.jsonl
	submitPayload := map[string]any{
		"provider": "local",
		"ref":      "main..preview/wave-1",
		"action":   "request_changes",
		"summary":  "Tighten empty-token guard",
		"comments": []map[string]any{
			{
				"path": "internal/auth/policy.go",
				"line": 6,
				"body": "Trim whitespace before checking empty token.",
			},
		},
	}
	var submitResp map[string]bool
	mustPostJSON(t, appSrv.Client(), appSrv.URL+"/api/review/submit", submitPayload, http.StatusOK, &submitResp)
	if !submitResp["ok"] {
		t.Fatalf("submit response = %+v, want ok=true", submitResp)
	}
	ledgerPath := filepath.Join(repoDir, ".agents", "coordinator", "runtime", "wave_reviews.jsonl")
	ledgerRaw, err := os.ReadFile(ledgerPath)
	if err != nil {
		t.Fatalf("read wave_reviews.jsonl: %v", err)
	}
	lines := nonEmptyLines(string(ledgerRaw))
	if len(lines) != 2 {
		t.Fatalf("wave_reviews.jsonl lines = %d, want 2:\n%s", len(lines), string(ledgerRaw))
	}
	var row1, row2 map[string]any
	if err := json.Unmarshal([]byte(lines[0]), &row1); err != nil {
		t.Fatalf("unmarshal row1: %v", err)
	}
	if err := json.Unmarshal([]byte(lines[1]), &row2); err != nil {
		t.Fatalf("unmarshal row2: %v", err)
	}
	if row1["seq"] != float64(1) || row1["wave"] != float64(1) || row1["action"] != "comment" || row1["comment_kind"] != "fix" || row1["file"] != "internal/auth/policy.go" || row1["line"] != float64(6) || row1["head_sha"] != waveHeadSHA || row1["blocking"] != true {
		t.Errorf("unexpected ledger row1: %+v", row1)
	}
	if row2["seq"] != float64(2) || row2["wave"] != float64(1) || row2["action"] != "request_fixes" || row2["summary"] != "Tighten empty-token guard" || row2["head_sha"] != waveHeadSHA {
		t.Errorf("unexpected ledger row2: %+v", row2)
	}

	// 7. Static SPA serving, asset delivery, /local/... fallback, and /api 404
	if body := mustGetText(t, appSrv.Client(), appSrv.URL+"/", http.StatusOK); !strings.Contains(body, "guided-review-spa-index") {
		t.Errorf("GET / did not serve index.html: %q", body)
	}
	if body := mustGetText(t, appSrv.Client(), appSrv.URL+"/assets/app.js", http.StatusOK); !strings.Contains(body, "guided-review-bundle") {
		t.Errorf("GET /assets/app.js did not serve asset: %q", body)
	}
	if body := mustGetText(t, appSrv.Client(), appSrv.URL+"/local/preview/wave-1", http.StatusOK); !strings.Contains(body, "guided-review-spa-index") {
		t.Errorf("GET /local/preview/wave-1 did not fall back to index.html: %q", body)
	}
	var notFoundErr map[string]string
	mustGetJSON(t, appSrv.Client(), appSrv.URL+"/api/does-not-exist", http.StatusNotFound, &notFoundErr)
	if notFoundErr["error"] == "" {
		t.Errorf("expected JSON error body for unknown /api path")
	}
}

type countingResponder struct {
	calls atomic.Int64
	inner qa.Responder
}

func (c *countingResponder) Ask(ctx context.Context, prompt string, req model.QARequest, bundle model.ReviewBundle) (model.QAResponse, error) {
	c.calls.Add(1)
	return c.inner.Ask(ctx, prompt, req, bundle)
}

func TestE2EHostedModeOAuthAndIsolation(t *testing.T) {
	origCfg := server.GetOAuthConfig()
	t.Cleanup(func() {
		server.SetOAuthConfig(origCfg)
		providers.SetGitHubAPIBase("")
		qa.SetDefaultResponder(nil)
	})

	const (
		userAToken    = "test-token-user-a-placeholder"
		userBToken    = "test-token-user-b-placeholder"
		sessionSecret = "test-session-secret-placeholder"
	)

	var (
		mu              sync.Mutex
		prAuthHeaders   []string
		submittedReview map[string]any
		submittedAuth   string
	)

	ghMock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/login/oauth/access_token":
			_ = r.ParseForm()
			code := r.FormValue("code")
			w.Header().Set("Content-Type", "application/json")
			switch code {
			case "code-user-a":
				_ = json.NewEncoder(w).Encode(map[string]string{"access_token": userAToken})
			case "code-user-b":
				_ = json.NewEncoder(w).Encode(map[string]string{"access_token": userBToken})
			default:
				_ = json.NewEncoder(w).Encode(map[string]string{"error": "bad_verification_code"})
			}
		case r.Method == http.MethodGet && r.URL.Path == "/api/v3/user":
			w.Header().Set("Content-Type", "application/json")
			switch r.Header.Get("Authorization") {
			case "Bearer " + userAToken:
				_ = json.NewEncoder(w).Encode(map[string]string{"login": "alice"})
			case "Bearer " + userBToken:
				_ = json.NewEncoder(w).Encode(map[string]string{"login": "bob"})
			default:
				w.WriteHeader(http.StatusUnauthorized)
				_ = json.NewEncoder(w).Encode(map[string]string{"message": "Bad credentials"})
			}
		case r.Method == http.MethodGet && r.URL.Path == "/api/v3/repos/acme/private-repo/pulls/7":
			auth := r.Header.Get("Authorization")
			mu.Lock()
			prAuthHeaders = append(prAuthHeaders, auth)
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			if auth != "Bearer "+userAToken {
				w.WriteHeader(http.StatusNotFound)
				_ = json.NewEncoder(w).Encode(map[string]string{"message": "Not Found"})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"number": 7,
				"title":  "Harden private OAuth session store",
				"body":   "Ensures strict per-user token separation.",
				"base":   map[string]string{"ref": "main"},
				"head":   map[string]string{"ref": "feat/private-auth"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v3/repos/acme/private-repo/pulls/7/files":
			w.Header().Set("Content-Type", "application/json")
			if r.Header.Get("Authorization") != "Bearer "+userAToken {
				w.WriteHeader(http.StatusNotFound)
				_ = json.NewEncoder(w).Encode(map[string]string{"message": "Not Found"})
				return
			}
			_ = json.NewEncoder(w).Encode([]map[string]any{
				{
					"filename":  "internal/auth/session.go",
					"status":    "modified",
					"additions": 6,
					"deletions": 1,
					"patch":     "@@ -1,2 +1,7 @@\n+// AGENT_UNIT: auth-session | Encrypts per-user OAuth cookies\n package auth\n+func Validate(tok string) bool { return tok != \"\" }\n",
				},
				{
					"filename":  "internal/auth/session_test.go",
					"status":    "added",
					"additions": 10,
					"deletions": 0,
					"patch":     "@@ -0,0 +1,10 @@\n+package auth\n",
				},
				{
					"filename":  "frontend/src/app.css",
					"status":    "modified",
					"additions": 4,
					"deletions": 0,
					"patch":     "@@ -1,2 +1,6 @@\n+.badge { color: green; }\n",
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v3/repos/acme/private-repo/issues/7/comments":
			w.Header().Set("Content-Type", "application/json")
			if r.Header.Get("Authorization") != "Bearer "+userAToken {
				w.WriteHeader(http.StatusNotFound)
				_ = json.NewEncoder(w).Encode(map[string]string{"message": "Not Found"})
				return
			}
			_ = json.NewEncoder(w).Encode([]map[string]string{
				{
					"body": `<!-- guided-review-bundle: {"summary":"Embedded private wave brief","focus_guide":["Verify session encryption first."]} -->`,
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v3/repos/acme/private-repo/pulls/7/reviews":
			w.Header().Set("Content-Type", "application/json")
			auth := r.Header.Get("Authorization")
			if auth != "Bearer "+userAToken {
				w.WriteHeader(http.StatusForbidden)
				_ = json.NewEncoder(w).Encode(map[string]string{"message": "Resource not accessible"})
				return
			}
			var body map[string]any
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			mu.Lock()
			submittedReview = body
			submittedAuth = auth
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]int{"id": 99})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(ghMock.Close)

	counter := &countingResponder{inner: qa.OfflineResponder{}}
	qa.SetDefaultResponder(counter)
	server.SetOAuthConfig(server.OAuthConfig{
		GitHubHost:    ghMock.URL,
		GitHubAPIBase: ghMock.URL + "/api/v3",
		ClientID:      "test-client-id",
		ClientSecret:  "test-client-secret",
		SessionSecret: sessionSecret,
		Mode:          "hosted",
	})
	providers.SetGitHubAPIBase(ghMock.URL + "/api/v3")

	appSrv := httptest.NewServer(buildMux())
	t.Cleanup(appSrv.Close)

	// 1. Unauthenticated requests rejected with 401; /api/me reports unauthenticated hosted mode.
	anonClient := appSrv.Client()
	var anonMe struct {
		Authenticated bool   `json:"authenticated"`
		Mode          string `json:"mode"`
	}
	mustGetJSON(t, anonClient, appSrv.URL+"/api/me", http.StatusOK, &anonMe)
	if anonMe.Authenticated || anonMe.Mode != "hosted" {
		t.Fatalf("unauthenticated /api/me = %+v, want authenticated=false mode=hosted", anonMe)
	}
	mustGetJSON(t, anonClient, appSrv.URL+"/api/review?provider=github&repo=acme/private-repo&ref=7", http.StatusUnauthorized, nil)
	mustPostJSON(t, anonClient, appSrv.URL+"/api/review/ask", map[string]any{
		"provider": "github", "repo": "acme/private-repo", "ref": "7", "question": "What changed?",
	}, http.StatusUnauthorized, nil)
	mustPostJSON(t, anonClient, appSrv.URL+"/api/review/submit", map[string]any{
		"provider": "github", "repo": "acme/private-repo", "ref": "7", "action": "approve", "summary": "ok",
	}, http.StatusUnauthorized, nil)

	// 2. Hosted mode strictly forbids provider=local and /api/heads (403).
	mustGetJSON(t, anonClient, appSrv.URL+"/api/heads", http.StatusForbidden, nil)
	mustGetJSON(t, anonClient, appSrv.URL+"/api/review?provider=local&ref=main..HEAD", http.StatusForbidden, nil)
	mustPostJSON(t, anonClient, appSrv.URL+"/api/review/ask", map[string]any{
		"provider": "local", "ref": "main..HEAD", "question": "Local leak?",
	}, http.StatusForbidden, nil)
	mustPostJSON(t, anonClient, appSrv.URL+"/api/review/submit", map[string]any{
		"provider": "local", "ref": "main..HEAD", "action": "comment", "summary": "nope",
	}, http.StatusForbidden, nil)
	if counter.calls.Load() != 0 {
		t.Fatalf("Q&A responder called %d times for unauthorized/local requests, want 0", counter.calls.Load())
	}

	// 3. OAuth login flow for User A (alice) and User B (bob).
	userAClient := loginHostedUser(t, appSrv.URL, ghMock.URL, "code-user-a", userAToken)
	userBClient := loginHostedUser(t, appSrv.URL, ghMock.URL, "code-user-b", userBToken)

	var meA, meB struct {
		Authenticated bool   `json:"authenticated"`
		Login         string `json:"login"`
		Mode          string `json:"mode"`
	}
	mustGetJSON(t, userAClient, appSrv.URL+"/api/me", http.StatusOK, &meA)
	mustGetJSON(t, userBClient, appSrv.URL+"/api/me", http.StatusOK, &meB)
	if !meA.Authenticated || meA.Login != "alice" || meA.Mode != "hosted" {
		t.Fatalf("User A /api/me = %+v", meA)
	}
	if !meB.Authenticated || meB.Login != "bob" || meB.Mode != "hosted" {
		t.Fatalf("User B /api/me = %+v", meB)
	}

	// 4. User A reads private PR (200) + asks grounded question (200).
	var bundleA model.ReviewBundle
	mustGetJSON(t, userAClient, appSrv.URL+"/api/review?provider=github&repo=acme/private-repo&ref=7", http.StatusOK, &bundleA)
	if bundleA.Source != "github" || bundleA.PRNumber != 7 || bundleA.Summary != "Embedded private wave brief" {
		t.Fatalf("unexpected User A bundle: %+v", bundleA)
	}
	filesA := indexFilesByPath(bundleA.Files)
	assertTier(t, filesA, "internal/auth/session.go", model.TierMustRead)
	assertTier(t, filesA, "internal/auth/session_test.go", model.TierTests)
	assertTier(t, filesA, "frontend/src/app.css", model.TierStyles)

	var qaA model.QAResponse
	mustPostJSON(t, userAClient, appSrv.URL+"/api/review/ask", map[string]any{
		"provider": "github", "repo": "acme/private-repo", "ref": "7",
		"focus_path": "internal/auth/session.go",
		"question":   "How is the cookie validated?",
	}, http.StatusOK, &qaA)
	if len(qaA.Citations) == 0 || qaA.Citations[0].Path != "internal/auth/session.go" {
		t.Fatalf("expected citation in internal/auth/session.go, got %+v", qaA.Citations)
	}
	if counter.calls.Load() != 1 {
		t.Fatalf("Q&A responder calls after User A = %d, want 1", counter.calls.Load())
	}

	// 5. Strict per-user isolation: User B gets 404 on /api/review AND /api/review/ask (zero caching, zero Q&A call).
	var errReviewB map[string]string
	mustGetJSON(t, userBClient, appSrv.URL+"/api/review?provider=github&repo=acme/private-repo&ref=7", http.StatusNotFound, &errReviewB)
	if strings.Contains(errReviewB["error"], userBToken) || strings.Contains(errReviewB["error"], userAToken) {
		t.Fatalf("error leaked OAuth token: %q", errReviewB["error"])
	}

	var errQAB map[string]string
	mustPostJSON(t, userBClient, appSrv.URL+"/api/review/ask", map[string]any{
		"provider": "github", "repo": "acme/private-repo", "ref": "7", "question": "Leak secret diff?",
	}, http.StatusNotFound, &errQAB)
	if counter.calls.Load() != 1 {
		t.Fatalf("Q&A responder was invoked on User B denied PR (calls=%d, want 1)", counter.calls.Load())
	}
	if strings.Contains(errQAB["error"], userBToken) || strings.Contains(errQAB["error"], userAToken) {
		t.Fatalf("Q&A error leaked OAuth token: %q", errQAB["error"])
	}

	// User B cannot submit review either.
	mustPostJSON(t, userBClient, appSrv.URL+"/api/review/submit", map[string]any{
		"provider": "github", "repo": "acme/private-repo", "ref": "7", "action": "approve", "summary": "unauthorized",
	}, http.StatusForbidden, nil)
	mu.Lock()
	if submittedReview != nil {
		mu.Unlock()
		t.Fatalf("expected no accepted review after User B forbidden submit, got %+v", submittedReview)
	}
	mu.Unlock()

	mu.Lock()
	seenAuth := append([]string(nil), prAuthHeaders...)
	mu.Unlock()
	if len(seenAuth) < 4 {
		t.Fatalf("expected per-request upstream PR checks without caching, got %v", seenAuth)
	}
	sawUserA, sawUserB := false, false
	for _, h := range seenAuth {
		if h == "Bearer "+userAToken {
			sawUserA = true
		}
		if h == "Bearer "+userBToken {
			sawUserB = true
		}
	}
	if !sawUserA || !sawUserB {
		t.Fatalf("expected distinct per-user Bearer tokens upstream, got %v", seenAuth)
	}

	// 6. User A submits native GitHub review with inline comment under User A's Bearer token.
	var okSubmit map[string]bool
	mustPostJSON(t, userAClient, appSrv.URL+"/api/review/submit", map[string]any{
		"provider": "github",
		"repo":     "acme/private-repo",
		"ref":      "7",
		"action":   "approve",
		"summary":  "Looks secure and well-scoped.",
		"comments": []map[string]any{
			{"path": "internal/auth/session.go", "line": 3, "body": "Clean non-empty token check."},
		},
	}, http.StatusOK, &okSubmit)
	if !okSubmit["ok"] {
		t.Fatalf("expected ok=true on User A submit, got %+v", okSubmit)
	}

	mu.Lock()
	gotAuth := submittedAuth
	gotReview := submittedReview
	mu.Unlock()
	if gotAuth != "Bearer "+userAToken {
		t.Fatalf("review submitted with auth %q, want Bearer %s", gotAuth, userAToken)
	}
	if gotReview["event"] != "APPROVE" || gotReview["body"] != "Looks secure and well-scoped." {
		t.Fatalf("unexpected GitHub review payload: %+v", gotReview)
	}
	rawComments, _ := gotReview["comments"].([]any)
	if len(rawComments) != 1 {
		t.Fatalf("expected 1 inline review comment, got %+v", gotReview["comments"])
	}
	firstComment, _ := rawComments[0].(map[string]any)
	if firstComment["path"] != "internal/auth/session.go" || firstComment["line"] != float64(3) || firstComment["body"] != "Clean non-empty token check." {
		t.Fatalf("unexpected inline comment payload: %+v", firstComment)
	}

	// 7. Logout clears session cookie so subsequent review request returns 401.
	mustPostJSON(t, userAClient, appSrv.URL+"/auth/logout", map[string]any{}, http.StatusOK, nil)
	mustGetJSON(t, userAClient, appSrv.URL+"/api/review?provider=github&repo=acme/private-repo&ref=7", http.StatusUnauthorized, nil)
}

func loginHostedUser(t *testing.T, appURL, ghHostURL, oauthCode, rawToken string) *http.Client {
	t.Helper()
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatalf("new cookiejar: %v", err)
	}
	client := &http.Client{
		Jar: jar,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}

	loginResp, err := client.Get(appURL + "/auth/login")
	if err != nil {
		t.Fatalf("GET /auth/login: %v", err)
	}
	_ = loginResp.Body.Close()
	if loginResp.StatusCode != http.StatusFound {
		t.Fatalf("GET /auth/login status = %d, want 302", loginResp.StatusCode)
	}
	loc, err := url.Parse(loginResp.Header.Get("Location"))
	if err != nil {
		t.Fatalf("parse redirect Location: %v", err)
	}
	if !strings.HasPrefix(loc.String(), ghHostURL+"/login/oauth/authorize") {
		t.Fatalf("login redirect = %q, want prefix %q", loc.String(), ghHostURL+"/login/oauth/authorize")
	}
	state := loc.Query().Get("state")
	if state == "" {
		t.Fatalf("missing state param in redirect %q", loc.String())
	}

	cbURL := appURL + "/auth/callback?code=" + url.QueryEscape(oauthCode) + "&state=" + url.QueryEscape(state)
	cbResp, err := client.Get(cbURL)
	if err != nil {
		t.Fatalf("GET /auth/callback: %v", err)
	}
	_ = cbResp.Body.Close()
	if cbResp.StatusCode != http.StatusFound {
		t.Fatalf("GET /auth/callback status = %d, want 302", cbResp.StatusCode)
	}

	parsedAppURL, err := url.Parse(appURL)
	if err != nil {
		t.Fatalf("parse appURL: %v", err)
	}
	var sessionCookie *http.Cookie
	for _, c := range jar.Cookies(parsedAppURL) {
		if c.Name == "guided_review_session" {
			sessionCookie = c
		}
	}
	if sessionCookie == nil || sessionCookie.Value == "" {
		t.Fatalf("missing guided_review_session cookie after callback")
	}
	if strings.Contains(sessionCookie.Value, rawToken) {
		t.Fatalf("session cookie must be encrypted and not contain plaintext OAuth token")
	}
	return client
}

func initLocalE2ERepo(t *testing.T) (string, string) {
	t.Helper()
	repo := t.TempDir()
	runGit(t, repo, "init", "-b", "main")
	runGit(t, repo, "config", "user.name", "E2E Reviewer")
	runGit(t, repo, "config", "user.email", "e2e@example.com")

	writeFileOrFail(t, filepath.Join(repo, "README.md"), "# E2E Repo\n")
	writeFileOrFail(t, filepath.Join(repo, "internal", "auth", "guard.go"), "package auth\n\nfunc Allow(v string) bool { return v != \"\" }\n")
	writeFileOrFail(t, filepath.Join(repo, "internal", "core", "calc.go"), "package core\n\nfunc Add(a, b int) int { return a + b }\n")
	writeFileOrFail(t, filepath.Join(repo, "internal", "core", "calc_test.go"), "package core\n\nimport \"testing\"\n\nfunc TestAdd(t *testing.T) {}\n")
	writeFileOrFail(t, filepath.Join(repo, "frontend", "src", "theme.css"), ".root { color: black; }\n")
	runGit(t, repo, "add", ".")
	runGit(t, repo, "commit", "-m", "Initial commit")

	// Traditional feature branch
	runGit(t, repo, "checkout", "-b", "feat/traditional")
	writeFileOrFail(t, filepath.Join(repo, "internal", "auth", "guard.go"), "package auth\n\nimport \"strings\"\n\nfunc Allow(v string) bool { return strings.TrimSpace(v) != \"\" }\n")
	writeFileOrFail(t, filepath.Join(repo, "internal", "core", "calc.go"), "package core\n\nfunc Add(a, b int) int { return a + b }\nfunc Sub(a, b int) int { return a - b }\n")
	writeFileOrFail(t, filepath.Join(repo, "internal", "core", "calc_test.go"), "package core\n\nimport \"testing\"\n\nfunc TestAdd(t *testing.T) {}\nfunc TestSub(t *testing.T) {}\n")
	writeFileOrFail(t, filepath.Join(repo, "frontend", "src", "theme.css"), ".root { color: black; }\n.focus { font-weight: 600; }\n")
	runGit(t, repo, "add", ".")
	runGit(t, repo, "commit", "-m", "Harden guard and add Sub (#42)")

	// Wave preview branch with AGENT_UNIT headers + wave_brief.json
	runGit(t, repo, "checkout", "main")
	runGit(t, repo, "checkout", "-b", "preview/wave-1")
	writeFileOrFail(t, filepath.Join(repo, "internal", "auth", "policy.go"),
		"// AGENT_UNIT: auth-core | Enforces per-user session checks\npackage auth\n\nfunc ValidateSession(tok string) bool {\n\treturn tok != \"\"\n}\n")
	writeFileOrFail(t, filepath.Join(repo, "internal", "billing", "ledger.go"),
		"// AGENT_UNIT: billing-ledger | Tracks wave settlement totals\npackage billing\n\nfunc Total(items []int) int {\n\tsum := 0\n\tfor _, v := range items {\n\t\tsum += v\n\t}\n\treturn sum\n}\n")
	writeFileOrFail(t, filepath.Join(repo, "internal", "billing", "ledger_test.go"),
		"package billing\n\nimport \"testing\"\n\nfunc TestTotal(t *testing.T) {}\n")
	writeFileOrFail(t, filepath.Join(repo, "frontend", "src", "styles", "panel.css"),
		".panel { padding: 12px; }\n")
	runGit(t, repo, "add", ".")
	runGit(t, repo, "commit", "-m", "Add wave 1 policy and billing ledger (#10)")

	waveHeadSHA := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))
	brief := map[string]any{
		"head_sha":          waveHeadSHA,
		"wave":              1,
		"title":             "Wave 1 Guided Verification",
		"executive_summary": "Auth policy and billing ledger changes ready for guided review.",
		"focus_guide": []string{
			"Inspect internal/auth/policy.go first for empty-token handling.",
			"Skim internal/billing/ledger.go aggregation loop.",
		},
		"file_summaries": map[string]any{
			"internal/auth/policy.go": map[string]string{"ticket_id": "#10"},
		},
	}
	briefBytes, err := json.MarshalIndent(brief, "", "  ")
	if err != nil {
		t.Fatalf("marshal wave_brief.json: %v", err)
	}
	writeFileOrFail(t, filepath.Join(repo, ".agents", "coordinator", "runtime", "wave_brief.json"), string(briefBytes)+"\n")
	return repo, waveHeadSHA
}

func runGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
	}
	return string(out)
}

func writeFileOrFail(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", path, err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

func mustGetJSON(t *testing.T, client *http.Client, targetURL string, wantStatus int, out any) {
	t.Helper()
	resp, err := client.Get(targetURL)
	if err != nil {
		t.Fatalf("GET %s: %v", targetURL, err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read GET %s body: %v", targetURL, err)
	}
	if resp.StatusCode != wantStatus {
		t.Fatalf("GET %s status = %d, want %d; body=%s", targetURL, resp.StatusCode, wantStatus, string(body))
	}
	if out != nil {
		if err := json.Unmarshal(body, out); err != nil {
			t.Fatalf("decode GET %s JSON: %v; body=%s", targetURL, err, string(body))
		}
	}
}

func mustGetText(t *testing.T, client *http.Client, targetURL string, wantStatus int) string {
	t.Helper()
	resp, err := client.Get(targetURL)
	if err != nil {
		t.Fatalf("GET %s: %v", targetURL, err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read GET %s body: %v", targetURL, err)
	}
	if resp.StatusCode != wantStatus {
		t.Fatalf("GET %s status = %d, want %d; body=%s", targetURL, resp.StatusCode, wantStatus, string(body))
	}
	return string(body)
}

func mustPostJSON(t *testing.T, client *http.Client, targetURL string, payload any, wantStatus int, out any) {
	t.Helper()
	encoded, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal POST %s payload: %v", targetURL, err)
	}
	resp, err := client.Post(targetURL, "application/json", bytes.NewReader(encoded))
	if err != nil {
		t.Fatalf("POST %s: %v", targetURL, err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read POST %s body: %v", targetURL, err)
	}
	if resp.StatusCode != wantStatus {
		t.Fatalf("POST %s status = %d, want %d; body=%s", targetURL, resp.StatusCode, wantStatus, string(body))
	}
	if out != nil {
		if err := json.Unmarshal(body, out); err != nil {
			t.Fatalf("decode POST %s JSON: %v; body=%s", targetURL, err, string(body))
		}
	}
}

func indexFilesByPath(files []model.FileEntry) map[string]model.FileEntry {
	byPath := make(map[string]model.FileEntry, len(files))
	for _, f := range files {
		byPath[f.Path] = f
	}
	return byPath
}

func assertTier(t *testing.T, files map[string]model.FileEntry, path string, want model.RiskTier) {
	t.Helper()
	entry, ok := files[path]
	if !ok {
		t.Fatalf("expected file %q in bundle, got keys %v", path, mapKeys(files))
	}
	if entry.Tier != want {
		t.Errorf("file %q tier = %q, want %q", path, entry.Tier, want)
	}
}

func mapKeys(m map[string]model.FileEntry) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	return keys
}

func nonEmptyLines(raw string) []string {
	var out []string
	for _, line := range strings.Split(raw, "\n") {
		if s := strings.TrimSpace(line); s != "" {
			out = append(out, s)
		}
	}
	return out
}
