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
	"io/fs"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/fstest"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/providers"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/server"
)

const (
	reviewTokenAlice = "test-token-alice-0001"
	reviewTokenBob   = "test-token-bob-0002"
	reviewCodeAlice  = "test-code-alice-0001"
	reviewCodeBob    = "test-code-bob-0002"
)

func initTempGitRepo(t *testing.T, extraBranches ...string) string {
	t.Helper()
	dir := t.TempDir()
	runGit := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
		cmd.Env = append(os.Environ(),
			"GIT_TERMINAL_PROMPT=0",
			"GIT_CONFIG_NOSYSTEM=1",
			"GIT_CONFIG_GLOBAL=/dev/null",
			"GIT_AUTHOR_NAME=Test Reviewer",
			"GIT_AUTHOR_EMAIL=reviewer@example.test",
			"GIT_COMMITTER_NAME=Test Reviewer",
			"GIT_COMMITTER_EMAIL=reviewer@example.test",
		)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, out)
		}
	}

	runGit("init", "-b", "main")
	if err := os.WriteFile(filepath.Join(dir, "app.go"), []byte("package app\n\nfunc Hello() string { return \"hi\" }\n"), 0o644); err != nil {
		t.Fatalf("write base app.go: %v", err)
	}
	runGit("add", "app.go")
	runGit("commit", "-m", "initial commit")

	for _, br := range extraBranches {
		runGit("checkout", "-b", br, "main")
		content := fmt.Sprintf("package app\n\nfunc Hello() string { return %q }\n", br)
		if err := os.WriteFile(filepath.Join(dir, "app.go"), []byte(content), 0o644); err != nil {
			t.Fatalf("write branch app.go: %v", err)
		}
		runGit("add", "app.go")
		runGit("commit", "-m", "update for "+br+" (#6)")
	}
	runGit("checkout", "main")
	return dir
}

type mockReviewGitHubState struct {
	mu               sync.Mutex
	seenAuthHeaders  []string
	lastReviewBody   map[string]any
	prErrorStatus    int
	prErrorMessage   string
	subErrorStatus   int
	subErrorMessage  string
	oauthUsersByCode map[string]struct {
		token string
		login string
	}
}

func startMockReviewGitHub(t *testing.T, st *mockReviewGitHubState) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/login/oauth/access_token":
			if err := r.ParseForm(); err != nil {
				http.Error(w, "bad form", http.StatusBadRequest)
				return
			}
			u, ok := st.oauthUsersByCode[r.FormValue("code")]
			if !ok {
				http.Error(w, "bad code", http.StatusBadRequest)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]string{"access_token": u.token, "token_type": "bearer"})
			return
		case "/user":
			auth := r.Header.Get("Authorization")
			for _, u := range st.oauthUsersByCode {
				if auth == "Bearer "+u.token {
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode(map[string]string{"login": u.login})
					return
				}
			}
			http.Error(w, `{"message":"bad credentials"}`, http.StatusUnauthorized)
			return
		}

		auth := r.Header.Get("Authorization")
		st.mu.Lock()
		st.seenAuthHeaders = append(st.seenAuthHeaders, auth)
		prErrStatus, prErrMsg := st.prErrorStatus, st.prErrorMessage
		subErrStatus, subErrMsg := st.subErrorStatus, st.subErrorMessage
		st.mu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/repos/acme/private-repo/pulls/42":
			if prErrStatus > 0 {
				w.WriteHeader(prErrStatus)
				_ = json.NewEncoder(w).Encode(map[string]string{"message": prErrMsg})
				return
			}
			if auth != "Bearer "+reviewTokenAlice {
				w.WriteHeader(http.StatusNotFound)
				_ = json.NewEncoder(w).Encode(map[string]string{"message": "Not Found"})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"number": 42,
				"title":  "Alice Private PR",
				"body":   "Private changes",
				"base":   map[string]string{"ref": "main"},
				"head":   map[string]string{"ref": "feat/private"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/repos/acme/private-repo/pulls/42/files":
			if auth != "Bearer "+reviewTokenAlice {
				w.WriteHeader(http.StatusNotFound)
				_ = json.NewEncoder(w).Encode(map[string]string{"message": "Not Found"})
				return
			}
			_ = json.NewEncoder(w).Encode([]map[string]any{
				{"filename": "internal/auth.go", "status": "modified", "additions": 4, "deletions": 1, "patch": "@@ -1,2 +1,5 @@\n package internal"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/repos/acme/private-repo/issues/42/comments":
			_ = json.NewEncoder(w).Encode([]map[string]any{})
		case r.Method == http.MethodGet && r.URL.Path == "/repos/acme/bob-repo/pulls/7":
			if auth != "Bearer "+reviewTokenBob {
				w.WriteHeader(http.StatusForbidden)
				_ = json.NewEncoder(w).Encode(map[string]string{"message": "Forbidden"})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"number": 7,
				"title":  "Bob Public PR",
				"body":   "Bob changes",
				"base":   map[string]string{"ref": "main"},
				"head":   map[string]string{"ref": "feat/bob"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/repos/acme/bob-repo/pulls/7/files":
			_ = json.NewEncoder(w).Encode([]map[string]any{})
		case r.Method == http.MethodGet && r.URL.Path == "/repos/acme/bob-repo/issues/7/comments":
			_ = json.NewEncoder(w).Encode([]map[string]any{})
		case r.Method == http.MethodPost && r.URL.Path == "/repos/acme/private-repo/pulls/42/reviews":
			if subErrStatus > 0 {
				w.WriteHeader(subErrStatus)
				_ = json.NewEncoder(w).Encode(map[string]string{"message": subErrMsg})
				return
			}
			if auth != "Bearer "+reviewTokenAlice {
				w.WriteHeader(http.StatusForbidden)
				_ = json.NewEncoder(w).Encode(map[string]string{"message": "Forbidden"})
				return
			}
			var payload map[string]any
			if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			st.mu.Lock()
			st.lastReviewBody = payload
			st.mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"id": 1001})
		default:
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(map[string]string{"message": "Not Found"})
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

func setupHostedReviewEnv(t *testing.T, st *mockReviewGitHubState) (*http.ServeMux, *http.Cookie, *http.Cookie) {
	t.Helper()
	st.oauthUsersByCode = map[string]struct {
		token string
		login string
	}{
		reviewCodeAlice: {token: reviewTokenAlice, login: "alice"},
		reviewCodeBob:   {token: reviewTokenBob, login: "bob"},
	}
	srv := startMockReviewGitHub(t, st)
	withSavedConfig(t, server.OAuthConfig{
		GitHubHost:    srv.URL,
		GitHubAPIBase: srv.URL,
		ClientID:      testClientID,
		ClientSecret:  testClientSecret,
		SessionSecret: testSessionSecret,
		Mode:          "hosted",
	})
	providers.SetGitHubAPIBase(srv.URL)
	t.Cleanup(func() { providers.SetGitHubAPIBase("") })

	mux := newTestMux(t)
	aliceCookie := completeLoginFlow(t, mux, reviewCodeAlice, true)
	bobCookie := completeLoginFlow(t, mux, reviewCodeBob, true)
	return mux, aliceCookie, bobCookie
}

func withSavedDistDir(t *testing.T, dir string) {
	t.Helper()
	server.SetDistDir(dir)
	t.Cleanup(func() { server.SetDistDir("") })
}

func createTestDistDir(t *testing.T, indexHTML, appJS string) string {
	t.Helper()
	root := t.TempDir()
	distDir := filepath.Join(root, "dist")
	if err := os.MkdirAll(filepath.Join(distDir, "assets"), 0o755); err != nil {
		t.Fatalf("mkdir dist: %v", err)
	}
	if err := os.WriteFile(filepath.Join(distDir, "index.html"), []byte(indexHTML), 0o644); err != nil {
		t.Fatalf("write index.html: %v", err)
	}
	if err := os.WriteFile(filepath.Join(distDir, "assets", "app.js"), []byte(appJS), 0o644); err != nil {
		t.Fatalf("write app.js: %v", err)
	}
	return distDir
}

func assertNoStoreJSON(t *testing.T, rec *httptest.ResponseRecorder) {
	t.Helper()
	if ct := rec.Header().Get("Content-Type"); !strings.Contains(ct, "application/json") {
		t.Errorf("Content-Type = %q, want application/json", ct)
	}
	if cc := rec.Header().Get("Cache-Control"); !strings.Contains(cc, "no-store") {
		t.Errorf("Cache-Control = %q, want no-store", cc)
	}
}

// AC1: Review API routes and static SPA server auto-register via registry.RegisterRoute.
func TestReviewRoutes_AutoRegisteredAndMounted(t *testing.T) {
	repoDir := initTempGitRepo(t, "preview/wave-1")
	distDir := createTestDistDir(t, "<!doctype html><html><body>SPA Root</body></html>", "console.log('ok');")
	withSavedDistDir(t, distDir)
	withSavedConfig(t, server.OAuthConfig{Mode: "local", LocalRepoPath: repoDir})

	mux := newTestMux(t)

	for _, tc := range []struct {
		name       string
		method     string
		target     string
		body       string
		wantStatus int
	}{
		{"review_route", http.MethodGet, "/api/review", "", http.StatusOK},
		{"heads_route", http.MethodGet, "/api/heads", "", http.StatusOK},
		{"submit_route", http.MethodPost, "/api/review/submit", `{"action":"comment","summary":"ping"}`, http.StatusOK},
		{"spa_root", http.MethodGet, "/", "", http.StatusOK},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(tc.method, tc.target, strings.NewReader(tc.body))
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)
			if rec.Code != tc.wantStatus {
				t.Fatalf("%s %s status = %d, want %d; body=%q", tc.method, tc.target, rec.Code, tc.wantStatus, rec.Body.String())
			}
		})
	}
}

// AC2: GET /api/review defaults to local provider and LocalRepoPath in Local mode.
func TestGetReview_LocalModeAndDefaults(t *testing.T) {
	repoDir := initTempGitRepo(t, "preview/wave-2")
	withSavedConfig(t, server.OAuthConfig{Mode: "local", LocalRepoPath: repoDir})
	mux := newTestMux(t)

	t.Run("defaults_provider_and_repo", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/api/review", nil)
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200; body=%q", rec.Code, rec.Body.String())
		}
		assertNoStoreJSON(t, rec)

		var bundle model.ReviewBundle
		if err := json.Unmarshal(rec.Body.Bytes(), &bundle); err != nil {
			t.Fatalf("decode ReviewBundle: %v", err)
		}
		if bundle.Source != "local" {
			t.Errorf("bundle.Source = %q, want %q", bundle.Source, "local")
		}
		if bundle.HeadRef != "preview/wave-2" {
			t.Errorf("bundle.HeadRef = %q, want %q", bundle.HeadRef, "preview/wave-2")
		}
		if len(bundle.Files) != 1 || bundle.Files[0].Path != "app.go" {
			t.Errorf("bundle.Files = %+v, want single app.go entry", bundle.Files)
		}
	})

	t.Run("explicit_local_ref_range", func(t *testing.T) {
		target := "/api/review?provider=local&ref=" + url.QueryEscape("main..preview/wave-2")
		req := httptest.NewRequest(http.MethodGet, target, nil)
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200; body=%q", rec.Code, rec.Body.String())
		}
		var bundle model.ReviewBundle
		if err := json.Unmarshal(rec.Body.Bytes(), &bundle); err != nil {
			t.Fatalf("decode ReviewBundle: %v", err)
		}
		if bundle.BaseRef != "main" || bundle.HeadRef != "preview/wave-2" {
			t.Errorf("refs = %q..%q, want main..preview/wave-2", bundle.BaseRef, bundle.HeadRef)
		}
	})
}

// AC3: GET /api/review in Hosted mode rejects local provider (403), requires session (401), and isolates per-user tokens.
func TestGetReview_HostedSecurityAndTokenIsolation(t *testing.T) {
	st := &mockReviewGitHubState{}
	mux, aliceCookie, bobCookie := setupHostedReviewEnv(t, st)
	localRepo := initTempGitRepo(t, "preview/wave-1")

	t.Run("rejects_local_provider_in_hosted_mode", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/api/review?provider=local&repo="+url.QueryEscape(localRepo), nil)
		req.AddCookie(aliceCookie)
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("status = %d, want 403; body=%q", rec.Code, rec.Body.String())
		}
		assertNoStoreJSON(t, rec)
	})

	t.Run("rejects_missing_and_tampered_session", func(t *testing.T) {
		for _, tc := range []struct {
			name   string
			cookie *http.Cookie
		}{
			{"missing_cookie", nil},
			{"tampered_cookie", &http.Cookie{Name: "guided_review_session", Value: "tampered-value-0001"}},
		} {
			t.Run(tc.name, func(t *testing.T) {
				req := httptest.NewRequest(http.MethodGet, "/api/review?repo=acme/private-repo&ref=42", nil)
				if tc.cookie != nil {
					req.AddCookie(tc.cookie)
				}
				rec := httptest.NewRecorder()
				mux.ServeHTTP(rec, req)
				if rec.Code != http.StatusUnauthorized {
					t.Fatalf("status = %d, want 401; body=%q", rec.Code, rec.Body.String())
				}
				assertNoStoreJSON(t, rec)
			})
		}
	})

	t.Run("per_user_token_isolation_zero_cross_user_leakage", func(t *testing.T) {
		reqAlice := httptest.NewRequest(http.MethodGet, "/api/review?repo=acme/private-repo&ref=42", nil)
		reqAlice.AddCookie(aliceCookie)
		recAlice := httptest.NewRecorder()
		mux.ServeHTTP(recAlice, reqAlice)
		if recAlice.Code != http.StatusOK {
			t.Fatalf("alice status = %d, want 200; body=%q", recAlice.Code, recAlice.Body.String())
		}
		assertNoStoreJSON(t, recAlice)

		var aliceBundle model.ReviewBundle
		if err := json.Unmarshal(recAlice.Body.Bytes(), &aliceBundle); err != nil {
			t.Fatalf("decode alice bundle: %v", err)
		}
		if aliceBundle.Source != "github" || aliceBundle.PRNumber != 42 || aliceBundle.Title != "Alice Private PR" {
			t.Fatalf("unexpected alice bundle: %+v", aliceBundle)
		}

		// Bob requesting the exact same private PR MUST get 404 (not Alice's cached bundle).
		reqBobPrivate := httptest.NewRequest(http.MethodGet, "/api/review?repo=acme/private-repo&ref=42", nil)
		reqBobPrivate.AddCookie(bobCookie)
		recBobPrivate := httptest.NewRecorder()
		mux.ServeHTTP(recBobPrivate, reqBobPrivate)
		if recBobPrivate.Code != http.StatusNotFound {
			t.Fatalf("bob on private PR status = %d, want 404; body=%q", recBobPrivate.Code, recBobPrivate.Body.String())
		}
		assertNoStoreJSON(t, recBobPrivate)

		// Bob requesting his own repo succeeds with Bob's own token.
		reqBobOwn := httptest.NewRequest(http.MethodGet, "/api/review?repo=acme/bob-repo&ref=7", nil)
		reqBobOwn.AddCookie(bobCookie)
		recBobOwn := httptest.NewRecorder()
		mux.ServeHTTP(recBobOwn, reqBobOwn)
		if recBobOwn.Code != http.StatusOK {
			t.Fatalf("bob own PR status = %d, want 200; body=%q", recBobOwn.Code, recBobOwn.Body.String())
		}
		var bobBundle model.ReviewBundle
		if err := json.Unmarshal(recBobOwn.Body.Bytes(), &bobBundle); err != nil {
			t.Fatalf("decode bob bundle: %v", err)
		}
		if bobBundle.Title != "Bob Public PR" || bobBundle.PRNumber != 7 {
			t.Fatalf("unexpected bob bundle: %+v", bobBundle)
		}

		st.mu.Lock()
		headers := slices.Clone(st.seenAuthHeaders)
		st.mu.Unlock()
		if !slices.Contains(headers, "Bearer "+reviewTokenAlice) || !slices.Contains(headers, "Bearer "+reviewTokenBob) {
			t.Fatalf("upstream auth headers = %v, want both Alice and Bob bearer tokens", headers)
		}
	})
}

// AC4: GET /api/review rejects unknown providers (400) and propagates provider HTTP status codes without leaking tokens.
func TestGetReview_ErrorPropagationAndUnknownProvider(t *testing.T) {
	st := &mockReviewGitHubState{}
	mux, aliceCookie, _ := setupHostedReviewEnv(t, st)

	t.Run("unknown_provider_returns_400", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/api/review?provider=bitbucket&repo=acme/private-repo&ref=42", nil)
		req.AddCookie(aliceCookie)
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("status = %d, want 400; body=%q", rec.Code, rec.Body.String())
		}
		assertNoStoreJSON(t, rec)
	})

	for _, status := range []int{http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusUnprocessableEntity} {
		t.Run(fmt.Sprintf("propagates_%d", status), func(t *testing.T) {
			st.mu.Lock()
			st.prErrorStatus = status
			st.prErrorMessage = "upstream rejected token " + reviewTokenAlice
			st.mu.Unlock()
			t.Cleanup(func() {
				st.mu.Lock()
				st.prErrorStatus = 0
				st.prErrorMessage = ""
				st.mu.Unlock()
			})

			req := httptest.NewRequest(http.MethodGet, "/api/review?repo=acme/private-repo&ref=42", nil)
			req.AddCookie(aliceCookie)
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)
			if rec.Code != status {
				t.Fatalf("status = %d, want %d; body=%q", rec.Code, status, rec.Body.String())
			}
			assertNoStoreJSON(t, rec)
			var errResp map[string]string
			if err := json.Unmarshal(rec.Body.Bytes(), &errResp); err != nil || strings.TrimSpace(errResp["error"]) == "" {
				t.Fatalf("expected non-empty JSON error payload, got %q", rec.Body.String())
			}
			if strings.Contains(rec.Body.String(), reviewTokenAlice) {
				t.Fatalf("response body leaked OAuth token: %q", rec.Body.String())
			}
		})
	}
}

// AC5: POST /api/review/submit validates JSON/action, supports query fallback, and writes local review decisions.
func TestSubmitReview_LocalValidationAndQueryFallback(t *testing.T) {
	repoDir := initTempGitRepo(t, "preview/wave-2")
	withSavedConfig(t, server.OAuthConfig{Mode: "local", LocalRepoPath: repoDir})
	mux := newTestMux(t)

	t.Run("invalid_json_returns_400", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, "/api/review/submit", strings.NewReader("{not-json"))
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("status = %d, want 400; body=%q", rec.Code, rec.Body.String())
		}
		assertNoStoreJSON(t, rec)
	})

	for _, badAction := range []string{"", "merge", "ship_it"} {
		t.Run("invalid_action_"+badAction, func(t *testing.T) {
			body, _ := json.Marshal(map[string]any{"action": badAction, "summary": "nope"})
			req := httptest.NewRequest(http.MethodPost, "/api/review/submit", bytes.NewReader(body))
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("action %q status = %d, want 400; body=%q", badAction, rec.Code, rec.Body.String())
			}
			assertNoStoreJSON(t, rec)
		})
	}

	t.Run("query_fallback_and_all_valid_actions_write_ledger", func(t *testing.T) {
		for _, action := range []string{"approve", "request_changes", "comment", "request_fixes"} {
			payload := map[string]any{
				"action":  action,
				"summary": "summary for " + action,
				"comments": []model.ReviewComment{
					{Path: "app.go", Line: 3, Body: "note for " + action},
				},
			}
			raw, _ := json.Marshal(payload)
			req := httptest.NewRequest(http.MethodPost, "/api/review/submit?ref="+url.QueryEscape("preview/wave-2"), bytes.NewReader(raw))
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK {
				t.Fatalf("action %q status = %d, want 200; body=%q", action, rec.Code, rec.Body.String())
			}
			assertNoStoreJSON(t, rec)
			var resp map[string]bool
			if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil || !resp["ok"] {
				t.Fatalf("action %q body = %q, want {\"ok\":true}", action, rec.Body.String())
			}
		}

		ledgerPath := filepath.Join(repoDir, ".agents", "coordinator", "runtime", "wave_reviews.jsonl")
		data, err := os.ReadFile(ledgerPath)
		if err != nil {
			t.Fatalf("expected ledger at %s: %v", ledgerPath, err)
		}
		if !strings.Contains(string(data), "summary for request_fixes") || !strings.Contains(string(data), "note for approve") {
			t.Fatalf("ledger missing submitted entries:\n%s", string(data))
		}
	})
}

// AC6: POST /api/review/submit enforces hosted mode isolation (403/401), passes user token, and propagates provider errors.
func TestSubmitReview_HostedSecurityAndErrorPropagation(t *testing.T) {
	st := &mockReviewGitHubState{}
	mux, aliceCookie, _ := setupHostedReviewEnv(t, st)

	t.Run("rejects_local_provider_in_hosted_mode", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, "/api/review/submit", strings.NewReader(`{"provider":"local","action":"approve","summary":"ok"}`))
		req.AddCookie(aliceCookie)
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("status = %d, want 403; body=%q", rec.Code, rec.Body.String())
		}
		assertNoStoreJSON(t, rec)
	})

	t.Run("rejects_missing_session_cookie", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, "/api/review/submit", strings.NewReader(`{"repo":"acme/private-repo","ref":"42","action":"approve","summary":"ok"}`))
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("status = %d, want 401; body=%q", rec.Code, rec.Body.String())
		}
		assertNoStoreJSON(t, rec)
	})

	t.Run("submits_with_caller_token_and_query_fallback", func(t *testing.T) {
		body := `{"action":"approve","summary":"Looks good","comments":[{"path":"internal/auth.go","line":4,"body":"nice"}]}`
		req := httptest.NewRequest(http.MethodPost, "/api/review/submit?provider=github&repo=acme/private-repo&ref=42", strings.NewReader(body))
		req.AddCookie(aliceCookie)
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200; body=%q", rec.Code, rec.Body.String())
		}
		assertNoStoreJSON(t, rec)

		var resp map[string]bool
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil || !resp["ok"] {
			t.Fatalf("body = %q, want {\"ok\":true}", rec.Body.String())
		}
		st.mu.Lock()
		gotBody := st.lastReviewBody
		st.mu.Unlock()
		if gotBody["event"] != "APPROVE" || gotBody["body"] != "Looks good" {
			t.Fatalf("unexpected GitHub review payload: %+v", gotBody)
		}
		comments, _ := gotBody["comments"].([]any)
		if len(comments) != 1 {
			t.Fatalf("expected 1 inline comment forwarded to GitHub, got %+v", gotBody["comments"])
		}
		firstComment, _ := comments[0].(map[string]any)
		if firstComment["path"] != "internal/auth.go" || firstComment["body"] != "nice" {
			t.Fatalf("unexpected forwarded inline comment: %+v", firstComment)
		}
	})

	for _, status := range []int{http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusUnprocessableEntity} {
		t.Run(fmt.Sprintf("propagates_%d", status), func(t *testing.T) {
			st.mu.Lock()
			st.subErrorStatus = status
			st.subErrorMessage = "cannot submit with " + reviewTokenAlice
			st.mu.Unlock()
			t.Cleanup(func() {
				st.mu.Lock()
				st.subErrorStatus = 0
				st.subErrorMessage = ""
				st.mu.Unlock()
			})

			req := httptest.NewRequest(http.MethodPost, "/api/review/submit", strings.NewReader(`{"repo":"acme/private-repo","ref":"42","action":"comment","summary":"hi"}`))
			req.AddCookie(aliceCookie)
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)
			if rec.Code != status {
				t.Fatalf("status = %d, want %d; body=%q", rec.Code, status, rec.Body.String())
			}
			assertNoStoreJSON(t, rec)
			if strings.Contains(rec.Body.String(), reviewTokenAlice) {
				t.Fatalf("submit error leaked OAuth token: %q", rec.Body.String())
			}
		})
	}
}

// AC7: GET /api/heads returns local wave/branch heads in Local mode and 403 in Hosted mode.
func TestGetHeads_LocalAndHostedMode(t *testing.T) {
	t.Run("hosted_mode_returns_403", func(t *testing.T) {
		st := &mockReviewGitHubState{}
		mux, aliceCookie, _ := setupHostedReviewEnv(t, st)

		req := httptest.NewRequest(http.MethodGet, "/api/heads", nil)
		req.AddCookie(aliceCookie)
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("status = %d, want 403; body=%q", rec.Code, rec.Body.String())
		}
		assertNoStoreJSON(t, rec)
	})

	t.Run("local_mode_defaults_repo_and_lists_wave_heads_first", func(t *testing.T) {
		repoDir := initTempGitRepo(t, "feat/demo", "preview/wave-2")
		withSavedConfig(t, server.OAuthConfig{Mode: "local", LocalRepoPath: repoDir})
		mux := newTestMux(t)

		req := httptest.NewRequest(http.MethodGet, "/api/heads", nil)
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200; body=%q", rec.Code, rec.Body.String())
		}
		assertNoStoreJSON(t, rec)

		var payload struct {
			Heads       []string `json:"heads"`
			DefaultBase string   `json:"default_base"`
			Repo        string   `json:"repo"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
			t.Fatalf("decode heads response: %v", err)
		}
		if payload.DefaultBase != "main" {
			t.Errorf("default_base = %q, want %q", payload.DefaultBase, "main")
		}
		if payload.Repo != repoDir {
			t.Errorf("repo = %q, want %q", payload.Repo, repoDir)
		}
		wantHeads := []string{"preview/wave-2", "feat/demo", "main"}
		if !slices.Equal(payload.Heads, wantHeads) {
			t.Errorf("heads = %v, want %v", payload.Heads, wantHeads)
		}
	})

	t.Run("local_mode_explicit_repo_query_param", func(t *testing.T) {
		defaultRepo := initTempGitRepo(t, "preview/wave-1")
		otherRepo := initTempGitRepo(t, "preview/wave-9")
		withSavedConfig(t, server.OAuthConfig{Mode: "local", LocalRepoPath: defaultRepo})
		mux := newTestMux(t)

		req := httptest.NewRequest(http.MethodGet, "/api/heads?repo="+url.QueryEscape(otherRepo), nil)
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200; body=%q", rec.Code, rec.Body.String())
		}
		var payload struct {
			Heads []string `json:"heads"`
			Repo  string   `json:"repo"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
			t.Fatalf("decode heads response: %v", err)
		}
		if payload.Repo != otherRepo || !slices.Contains(payload.Heads, "preview/wave-9") {
			t.Fatalf("unexpected heads payload: %+v", payload)
		}
	})
}

// AC8: static_spa serves assets from SetDistDir override or GUIDED_REVIEW_DIST_DIR and is race-safe.
func TestStaticSPA_DistResolutionAndConcurrentSetDistDir(t *testing.T) {
	distA := createTestDistDir(t, "<html>dist-A</html>", "window.__DIST='A';")
	distB := createTestDistDir(t, "<html>dist-B</html>", "window.__DIST='B';")
	mux := newTestMux(t)

	t.Run("serves_static_asset_from_SetDistDir", func(t *testing.T) {
		withSavedDistDir(t, distA)
		req := httptest.NewRequest(http.MethodGet, "/assets/app.js", nil)
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200", rec.Code)
		}
		if !strings.Contains(rec.Body.String(), "window.__DIST='A';") {
			t.Fatalf("body = %q, want distA app.js", rec.Body.String())
		}
	})

	t.Run("falls_back_to_GUIDED_REVIEW_DIST_DIR_env", func(t *testing.T) {
		withSavedDistDir(t, "")
		t.Setenv("GUIDED_REVIEW_DIST_DIR", distB)
		req := httptest.NewRequest(http.MethodGet, "/assets/app.js", nil)
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200", rec.Code)
		}
		if !strings.Contains(rec.Body.String(), "window.__DIST='B';") {
			t.Fatalf("body = %q, want distB app.js", rec.Body.String())
		}
	})

	t.Run("concurrent_SetDistDir_and_requests_race_safe", func(t *testing.T) {
		withSavedDistDir(t, distA)
		var wg sync.WaitGroup
		for i := 0; i < 8; i++ {
			wg.Add(2)
			dir := distA
			if i%2 == 1 {
				dir = distB
			}
			go func(d string) {
				defer wg.Done()
				for j := 0; j < 20; j++ {
					server.SetDistDir(d)
				}
			}(dir)
			go func() {
				defer wg.Done()
				for j := 0; j < 20; j++ {
					req := httptest.NewRequest(http.MethodGet, "/assets/app.js", nil)
					rec := httptest.NewRecorder()
					mux.ServeHTTP(rec, req)
					if rec.Code != http.StatusOK {
						t.Errorf("concurrent GET /assets/app.js status = %d, want 200", rec.Code)
						return
					}
				}
			}()
		}
		wg.Wait()
	})
}

// AC9: SPA fallback serves index.html for client routes and returns 404 JSON for unknown /api/ and /auth/ paths.
func TestStaticSPA_FallbackAndReservedPrefixes(t *testing.T) {
	const wantIndex = "<!doctype html><html><body>Guided Review SPA</body></html>"
	distDir := createTestDistDir(t, wantIndex, "console.log(1);")
	withSavedDistDir(t, distDir)
	mux := newTestMux(t)

	for _, path := range []string{
		"/",
		"/review/acme/private-repo/42",
		"/review/acme/private-repo/pull/42",
		"/review/acme/my.dotted.repo/99",
		"/acme/private-repo/pull/42",
		"/acme/my.dotted.repo/pull/99/",
		"/local/preview/wave-2",
	} {
		t.Run("spa_fallback_"+path, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, path, nil)
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK {
				t.Fatalf("GET %s status = %d, want 200; body=%q", path, rec.Code, rec.Body.String())
			}
			if !strings.Contains(rec.Body.String(), "Guided Review SPA") {
				t.Fatalf("GET %s body = %q, want index.html", path, rec.Body.String())
			}
		})
	}

	for _, path := range []string{
		"/api/does-not-exist",
		"/api",
		"/api/repo/pull/42",
		"/auth/does-not-exist",
		"/auth",
		"/auth/repo/pull/42",
	} {
		t.Run("reserved_not_found_"+path, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, path, nil)
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)
			if rec.Code != http.StatusNotFound {
				t.Fatalf("GET %s status = %d, want 404; body=%q", path, rec.Code, rec.Body.String())
			}
			assertNoStoreJSON(t, rec)
			var payload map[string]string
			if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
				t.Fatalf("GET %s invalid JSON %q: %v", path, rec.Body.String(), err)
			}
			if payload["error"] != "not found" {
				t.Errorf("GET %s error = %q, want %q", path, payload["error"], "not found")
			}
		})
	}
}

// AC10: static_spa prevents path traversal and symlink escape outside distDir.
func TestStaticSPA_PathTraversalPrevention(t *testing.T) {
	const secretMarker = "TOP-SECRET-OUTSIDE-DIST-0001"
	distDir := createTestDistDir(t, "<html>SPA</html>", "console.log('ok');")
	parentSecret := filepath.Join(filepath.Dir(distDir), "secret.txt")
	if err := os.WriteFile(parentSecret, []byte(secretMarker), 0o600); err != nil {
		t.Fatalf("write parent secret: %v", err)
	}
	symlinkPath := filepath.Join(distDir, "assets", "escape.txt")
	if err := os.Symlink(parentSecret, symlinkPath); err != nil {
		t.Fatalf("create escape symlink: %v", err)
	}

	withSavedDistDir(t, distDir)
	mux := newTestMux(t)

	// Baseline sanity check: legitimate asset inside distDir MUST be served (prevents vacuous pass).
	baseReq := httptest.NewRequest(http.MethodGet, "/assets/app.js", nil)
	baseRec := httptest.NewRecorder()
	mux.ServeHTTP(baseRec, baseReq)
	if baseRec.Code != http.StatusOK || !strings.Contains(baseRec.Body.String(), "console.log('ok');") {
		t.Fatalf("baseline GET /assets/app.js status=%d body=%q, want 200 with app.js", baseRec.Code, baseRec.Body.String())
	}

	for _, rawTarget := range []string{
		"/../secret.txt",
		"/%2e%2e/secret.txt",
		"/assets/..%2f..%2fsecret.txt",
		"/..%5csecret.txt",
		"/assets/escape.txt",
	} {
		t.Run("traversal_"+rawTarget, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, rawTarget, nil)
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)
			if strings.Contains(rec.Body.String(), secretMarker) {
				t.Fatalf("GET %s leaked file outside distDir: %q", rawTarget, rec.Body.String())
			}
			if rec.Code == http.StatusOK {
				t.Fatalf("GET %s returned 200 OK (want non-200 rejection); body=%q", rawTarget, rec.Body.String())
			}
		})
	}
}

func withSavedEmbeddedFS(t *testing.T, fsys fs.FS) {
	t.Helper()
	server.SetEmbeddedDistFS(fsys)
	t.Cleanup(func() { server.SetEmbeddedDistFS(nil) })
}

func TestStaticSPA_EmbeddedFallbackAndPriority(t *testing.T) {
	embeddedFS := fstest.MapFS{
		"index.html":     &fstest.MapFile{Data: []byte("<!doctype html><html><body>Embedded SPA Index</body></html>")},
		"assets/app.js":  &fstest.MapFile{Data: []byte("window.__DIST='EMBEDDED';")},
		"assets/app.css": &fstest.MapFile{Data: []byte("body { color: #111; }")},
	}
	mux := newTestMux(t)

	t.Run("embedded_fallback_outside_repo_root", func(t *testing.T) {
		origWD, err := os.Getwd()
		if err != nil {
			t.Fatalf("getwd: %v", err)
		}
		t.Cleanup(func() { _ = os.Chdir(origWD) })
		if err := os.Chdir(t.TempDir()); err != nil {
			t.Fatalf("chdir temp dir: %v", err)
		}

		withSavedDistDir(t, "")
		t.Setenv("GUIDED_REVIEW_DIST_DIR", "")
		withSavedEmbeddedFS(t, embeddedFS)

		for _, tc := range []struct {
			path     string
			wantBody string
		}{
			{path: "/", wantBody: "Embedded SPA Index"},
			{path: "/assets/app.js", wantBody: "window.__DIST='EMBEDDED';"},
			{path: "/local/preview/wave-1", wantBody: "Embedded SPA Index"},
			{path: "/review/acme/repo/12", wantBody: "Embedded SPA Index"},
			{path: "/acme/repo/pull/12", wantBody: "Embedded SPA Index"},
		} {
			req := httptest.NewRequest(http.MethodGet, tc.path, nil)
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK {
				t.Fatalf("GET %s status = %d, want 200; body=%q", tc.path, rec.Code, rec.Body.String())
			}
			if !strings.Contains(rec.Body.String(), tc.wantBody) {
				t.Fatalf("GET %s body = %q, want %q", tc.path, rec.Body.String(), tc.wantBody)
			}
			if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
				t.Errorf("GET %s X-Content-Type-Options = %q, want nosniff", tc.path, got)
			}
		}

		// Reserved prefixes still return 404 JSON even with embedded fallback active.
		for _, reserved := range []string{"/api/unknown", "/auth/unknown"} {
			req := httptest.NewRequest(http.MethodGet, reserved, nil)
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)
			if rec.Code != http.StatusNotFound {
				t.Fatalf("GET %s status = %d, want 404", reserved, rec.Code)
			}
			assertNoStoreJSON(t, rec)
		}

		// Path traversal is still rejected before hitting embedded FS.
		for _, tc := range []struct {
			rawTarget  string
			wantStatus int
		}{
			{rawTarget: "/../index.html", wantStatus: 0}, // ServeMux redirects non-clean path with 307
			{rawTarget: "/%2e%2e/assets/app.js", wantStatus: http.StatusNotFound},
			{rawTarget: "/..%5cindex.html", wantStatus: http.StatusNotFound},
		} {
			req := httptest.NewRequest(http.MethodGet, tc.rawTarget, nil)
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)
			if rec.Code == http.StatusOK {
				t.Fatalf("GET %s returned 200 OK, want non-200 rejection; body=%q", tc.rawTarget, rec.Body.String())
			}
			if tc.wantStatus != 0 && rec.Code != tc.wantStatus {
				t.Fatalf("GET %s status = %d, want %d", tc.rawTarget, rec.Code, tc.wantStatus)
			}
		}
	})

	t.Run("disk_priority_beats_embedded_fs", func(t *testing.T) {
		distSet := createTestDistDir(t, "<html>SetDistDir</html>", "window.__DIST='SET';")
		distEnv := createTestDistDir(t, "<html>EnvDistDir</html>", "window.__DIST='ENV';")
		cwdRoot := t.TempDir()
		cwdDist := filepath.Join(cwdRoot, "frontend", "dist")
		if err := os.MkdirAll(filepath.Join(cwdDist, "assets"), 0o755); err != nil {
			t.Fatalf("mkdir cwd dist: %v", err)
		}
		if err := os.WriteFile(filepath.Join(cwdDist, "index.html"), []byte("<html>CwdDistDir</html>"), 0o644); err != nil {
			t.Fatalf("write cwd index.html: %v", err)
		}

		origWD, err := os.Getwd()
		if err != nil {
			t.Fatalf("getwd: %v", err)
		}
		t.Cleanup(func() { _ = os.Chdir(origWD) })
		if err := os.Chdir(cwdRoot); err != nil {
			t.Fatalf("chdir cwdRoot: %v", err)
		}

		withSavedEmbeddedFS(t, embeddedFS)

		// 1. SetDistDir takes highest priority.
		withSavedDistDir(t, distSet)
		t.Setenv("GUIDED_REVIEW_DIST_DIR", distEnv)
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "SetDistDir") {
			t.Fatalf("SetDistDir priority failed: status=%d body=%q", rec.Code, rec.Body.String())
		}
		if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
			t.Errorf("X-Content-Type-Options = %q, want nosniff", got)
		}

		// 2. GUIDED_REVIEW_DIST_DIR beats cwd frontend/dist and embedded.
		server.SetDistDir("")
		rec = httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "EnvDistDir") {
			t.Fatalf("GUIDED_REVIEW_DIST_DIR priority failed: status=%d body=%q", rec.Code, rec.Body.String())
		}

		// 3. On-disk frontend/dist beats embedded when it has index.html.
		t.Setenv("GUIDED_REVIEW_DIST_DIR", "")
		rec = httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "CwdDistDir") {
			t.Fatalf("cwd frontend/dist priority failed: status=%d body=%q", rec.Code, rec.Body.String())
		}
	})

	t.Run("disk_without_index_falls_back_to_embedded_and_empty_embed_returns_404", func(t *testing.T) {
		placeholderDir := t.TempDir()
		if err := os.WriteFile(filepath.Join(placeholderDir, ".gitkeep"), nil, 0o644); err != nil {
			t.Fatalf("write .gitkeep: %v", err)
		}
		withSavedDistDir(t, placeholderDir)
		withSavedEmbeddedFS(t, embeddedFS)

		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "Embedded SPA Index") {
			t.Fatalf("placeholder disk fallback failed: status=%d body=%q", rec.Code, rec.Body.String())
		}

		// When embedded FS also only has .gitkeep (no index.html), return 404 cleanly.
		server.SetEmbeddedDistFS(fstest.MapFS{".gitkeep": &fstest.MapFile{}})
		rec404 := httptest.NewRecorder()
		mux.ServeHTTP(rec404, httptest.NewRequest(http.MethodGet, "/", nil))
		if rec404.Code != http.StatusNotFound {
			t.Fatalf("empty embedded FS status = %d, want 404; body=%q", rec404.Code, rec404.Body.String())
		}
	})
}
