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
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/providers"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/qa"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/registry"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/server"
)

type spyQAResponder struct {
	calls       atomic.Int32
	lastBundle  model.ReviewBundle
	lastReq     model.QARequest
	response    model.QAResponse
	responseErr error
}

func (s *spyQAResponder) Ask(_ context.Context, _ string, req model.QARequest, bundle model.ReviewBundle) (model.QAResponse, error) {
	s.calls.Add(1)
	s.lastReq = req
	s.lastBundle = bundle
	return s.response, s.responseErr
}

func mintSessionCookieForUser(t *testing.T, login, token string) *http.Cookie {
	t.Helper()
	fakeGH := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/login/oauth/access_token":
			_ = json.NewEncoder(w).Encode(map[string]any{"access_token": token, "token_type": "bearer"})
		case "/user":
			_ = json.NewEncoder(w).Encode(map[string]any{"login": login})
		default:
			http.NotFound(w, r)
		}
	}))
	defer fakeGH.Close()

	cfg := server.GetOAuthConfig()
	cfg.GitHubHost = fakeGH.URL
	cfg.GitHubAPIBase = fakeGH.URL
	server.SetOAuthConfig(cfg)

	mux := http.NewServeMux()
	registry.MountRoutes(mux)

	state, stateCookie, loginRec := performLogin(t, mux, true)
	if loginRec.Code != http.StatusFound || state == "" || stateCookie == nil {
		t.Fatalf("failed to initiate OAuth login: code=%d", loginRec.Code)
	}
	cbReq := httptest.NewRequest(http.MethodGet, "/auth/callback?code=test-oauth-code-0001&state="+state, nil)
	cbReq.Header.Set("X-Forwarded-Proto", "https")
	cbReq.AddCookie(stateCookie)
	cbRec := httptest.NewRecorder()
	mux.ServeHTTP(cbRec, cbReq)
	if cbRec.Code != http.StatusFound {
		t.Fatalf("OAuth callback failed: code=%d body=%q", cbRec.Code, cbRec.Body.String())
	}
	sessCookie := findCookieByPrefix(cbRec.Result().Cookies(), "session")
	if sessCookie == nil {
		t.Fatalf("session cookie not issued by callback")
	}
	return sessCookie
}

func TestQARoute_InputValidationAndDefaults(t *testing.T) {
	withSavedConfig(t, server.OAuthConfig{
		Mode:          "hosted",
		ClientID:      testClientID,
		ClientSecret:  testClientSecret,
		SessionSecret: testSessionSecret,
	})
	spy := &spyQAResponder{response: model.QAResponse{Answer: "ok"}}
	qa.SetDefaultResponder(spy)
	t.Cleanup(func() { qa.SetDefaultResponder(nil) })

	mux := newTestMux(t)

	// Malformed JSON -> 400
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/review/ask", strings.NewReader("{bad-json")))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("malformed JSON status=%d want 400", rec.Code)
	}

	// Empty question -> 400
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/review/ask", strings.NewReader(`{"repo":"acme/app","ref":"1","question":"  "}`)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("empty question status=%d want 400", rec.Code)
	}

	// Unknown provider -> 400
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/review/ask", strings.NewReader(`{"provider":"gitlab","repo":"acme/app","ref":"1","question":"hi"}`)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("unknown provider status=%d want 400", rec.Code)
	}

	// Omitted provider in hosted mode defaults to "github" and requires session -> 401
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/review/ask?repo=acme/app&ref=1", strings.NewReader(`{"question":"What changed?"}`)))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("default hosted provider without session status=%d want 401", rec.Code)
	}

	if spy.calls.Load() != 0 {
		t.Fatalf("expected 0 responder calls on rejected inputs, got %d", spy.calls.Load())
	}
}

func TestQARoute_HostedModeRejectsLocalProvider(t *testing.T) {
	withSavedConfig(t, server.OAuthConfig{
		Mode:          "hosted",
		ClientID:      testClientID,
		ClientSecret:  testClientSecret,
		SessionSecret: testSessionSecret,
	})
	spy := &spyQAResponder{response: model.QAResponse{Answer: "should not run"}}
	qa.SetDefaultResponder(spy)
	t.Cleanup(func() { qa.SetDefaultResponder(nil) })

	mux := newTestMux(t)
	cases := []struct {
		name string
		url  string
		body string
	}{
		{"body_local", "/api/review/ask", `{"provider":"local","repo":".","ref":"HEAD","question":"leak local files?"}`},
		{"query_local", "/api/review/ask?provider=local&repo=.&ref=HEAD", `{"question":"leak local files?"}`},
		{"uppercase_local", "/api/review/ask", `{"provider":"LOCAL","repo":".","ref":"HEAD","question":"leak local files?"}`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, tc.url, strings.NewReader(tc.body))
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)
			if rec.Code != http.StatusForbidden {
				t.Fatalf("%s status=%d want 403; body=%q", tc.name, rec.Code, rec.Body.String())
			}
		})
	}
	if spy.calls.Load() != 0 {
		t.Fatalf("responder invoked %d times when local provider blocked in hosted mode", spy.calls.Load())
	}
}

func TestQARoute_GitHubRequiresValidSessionCookie(t *testing.T) {
	var ghHits atomic.Int32
	fakeGH := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ghHits.Add(1)
		http.NotFound(w, r)
	}))
	defer fakeGH.Close()

	providers.SetGitHubAPIBase(fakeGH.URL)
	t.Cleanup(func() { providers.SetGitHubAPIBase("") })

	withSavedConfig(t, server.OAuthConfig{
		Mode:          "hosted",
		ClientID:      testClientID,
		ClientSecret:  testClientSecret,
		SessionSecret: testSessionSecret,
	})
	spy := &spyQAResponder{response: model.QAResponse{Answer: "blocked"}}
	qa.SetDefaultResponder(spy)
	t.Cleanup(func() { qa.SetDefaultResponder(nil) })

	mux := newTestMux(t)

	// Missing cookie must return 401 and never hit GitHub or Responder.
	missingReq := httptest.NewRequest(http.MethodPost, "/api/review/ask", strings.NewReader(`{"provider":"github","repo":"acme/secret","ref":"7","question":"Explain diff"}`))
	missingRec := httptest.NewRecorder()
	mux.ServeHTTP(missingRec, missingReq)
	if missingRec.Code != http.StatusUnauthorized {
		t.Fatalf("missing session status=%d want 401", missingRec.Code)
	}

	// Tampered cookie must also return 401 and never hit GitHub or Responder.
	req := httptest.NewRequest(http.MethodPost, "/api/review/ask", strings.NewReader(`{"provider":"github","repo":"acme/secret","ref":"7","question":"Explain diff"}`))
	req.AddCookie(&http.Cookie{Name: "guided_review_session", Value: "tampered-invalid-cookie"})
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("tampered session status=%d want 401", rec.Code)
	}
	if ghHits.Load() != 0 || spy.calls.Load() != 0 {
		t.Fatalf("expected 0 GitHub and 0 Responder calls, got gh=%d responder=%d", ghHits.Load(), spy.calls.Load())
	}
}

func TestQARoute_GitHubPermissionGatePropagatesStatusAndBlocksResponder(t *testing.T) {
	const (
		aliceToken = "test-token-alice-0001"
		bobToken   = "test-token-bob-0002"
		carolToken = "test-token-carol-0003"
		daveToken  = "test-token-dave-0004"
		eveToken   = "test-token-eve-0005"
	)

	fakeGH := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/json")
		switch auth {
		case "Bearer " + bobToken:
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(map[string]any{"message": "Not Found"})
		case "Bearer " + carolToken:
			w.WriteHeader(http.StatusForbidden)
			_ = json.NewEncoder(w).Encode(map[string]any{"message": "Resource not accessible"})
		case "Bearer " + daveToken:
			w.WriteHeader(http.StatusUnauthorized)
			_ = json.NewEncoder(w).Encode(map[string]any{"message": "Bad credentials"})
		case "Bearer " + eveToken:
			w.WriteHeader(http.StatusInternalServerError)
			_ = json.NewEncoder(w).Encode(map[string]any{"message": "Upstream outage"})
		case "Bearer " + aliceToken:
			switch r.URL.Path {
			case "/repos/acme/private/pulls/12":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"number": 12,
					"title":  "Fix auth guard",
					"body":   "Tightens token verification.",
					"base":   map[string]any{"ref": "main"},
					"head":   map[string]any{"ref": "fix/auth"},
				})
			case "/repos/acme/private/pulls/12/files":
				_ = json.NewEncoder(w).Encode([]map[string]any{
					{
						"filename":  "internal/auth/guard.go",
						"status":    "modified",
						"additions": 3,
						"deletions": 1,
						"patch":     "@@ -5,3 +5,5 @@\n+if token == \"\" { return errDenied }",
					},
				})
			case "/repos/acme/private/issues/12/comments":
				_ = json.NewEncoder(w).Encode([]map[string]any{})
			default:
				http.NotFound(w, r)
			}
		default:
			w.WriteHeader(http.StatusUnauthorized)
		}
	}))
	defer fakeGH.Close()

	providers.SetGitHubAPIBase(fakeGH.URL)
	t.Cleanup(func() { providers.SetGitHubAPIBase("") })

	withSavedConfig(t, server.OAuthConfig{
		Mode:          "hosted",
		ClientID:      testClientID,
		ClientSecret:  testClientSecret,
		SessionSecret: testSessionSecret,
	})

	aliceCookie := mintSessionCookieForUser(t, "alice", aliceToken)
	bobCookie := mintSessionCookieForUser(t, "bob", bobToken)
	carolCookie := mintSessionCookieForUser(t, "carol", carolToken)
	daveCookie := mintSessionCookieForUser(t, "dave", daveToken)
	eveCookie := mintSessionCookieForUser(t, "eve", eveToken)

	spy := &spyQAResponder{
		response: model.QAResponse{
			Answer:       "Guard rejects empty tokens.",
			Citations:    []model.QACitation{{Path: "internal/auth/guard.go", StartLine: 5, EndLine: 9}},
			DraftComment: "Looks good.",
		},
	}
	qa.SetDefaultResponder(spy)
	t.Cleanup(func() { qa.SetDefaultResponder(nil) })

	mux := newTestMux(t)

	// Denied users (Bob 404, Carol 403, Dave 401, Eve upstream 500 -> 502) must NEVER invoke Responder.
	for _, tc := range []struct {
		name   string
		cookie *http.Cookie
		want   int
	}{
		{"bob_404", bobCookie, http.StatusNotFound},
		{"carol_403", carolCookie, http.StatusForbidden},
		{"dave_401", daveCookie, http.StatusUnauthorized},
		{"eve_upstream_500_to_502", eveCookie, http.StatusBadGateway},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, "/api/review/ask", strings.NewReader(`{"provider":"github","repo":"acme/private","ref":"12","question":"What changed?"}`))
			req.AddCookie(tc.cookie)
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)
			if rec.Code != tc.want {
				t.Fatalf("%s status=%d want %d; body=%q", tc.name, rec.Code, tc.want, rec.Body.String())
			}
		})
	}
	if spy.calls.Load() != 0 {
		t.Fatalf("Responder was invoked %d times for denied users", spy.calls.Load())
	}

	// Authorized Alice receives 200 JSON with Cache-Control: no-store.
	req := httptest.NewRequest(http.MethodPost, "/api/review/ask?repo=acme/private&ref=12", strings.NewReader(`{"question":"What changed?","focus_path":"internal/auth/guard.go","selection":"if token == \"\""}`))
	req.AddCookie(aliceCookie)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("alice ask status=%d want 200; body=%q", rec.Code, rec.Body.String())
	}
	if !strings.Contains(strings.ToLower(rec.Header().Get("Cache-Control")), "no-store") {
		t.Errorf("expected Cache-Control: no-store, got %q", rec.Header().Get("Cache-Control"))
	}
	var resp model.QAResponse
	if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if resp.Answer != "Guard rejects empty tokens." || len(resp.Citations) != 1 || resp.DraftComment != "Looks good." {
		t.Fatalf("unexpected response: %+v", resp)
	}
	if spy.calls.Load() != 1 || spy.lastBundle.Repo != "acme/private" || spy.lastReq.FocusPath != "internal/auth/guard.go" || spy.lastReq.Question != "What changed?" || spy.lastReq.Selection != `if token == ""` {
		t.Fatalf("unexpected spy state: calls=%d repo=%q req=%+v", spy.calls.Load(), spy.lastBundle.Repo, spy.lastReq)
	}

	// Cross-user isolation: Bob asking about the exact same private PR AFTER Alice succeeds must still get 404 and NOT invoke Responder.
	bobAfterReq := httptest.NewRequest(http.MethodPost, "/api/review/ask", strings.NewReader(`{"provider":"github","repo":"acme/private","ref":"12","question":"What changed?"}`))
	bobAfterReq.AddCookie(bobCookie)
	bobAfterRec := httptest.NewRecorder()
	mux.ServeHTTP(bobAfterRec, bobAfterReq)
	if bobAfterRec.Code != http.StatusNotFound {
		t.Fatalf("post-alice bob status=%d want 404; body=%q", bobAfterRec.Code, bobAfterRec.Body.String())
	}
	if spy.calls.Load() != 1 {
		t.Fatalf("Responder calls=%d want 1 after denied post-alice bob request", spy.calls.Load())
	}
}

func initQATempGitRepo(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	run := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=Tester",
			"GIT_AUTHOR_EMAIL=tester@example.test",
			"GIT_COMMITTER_NAME=Tester",
			"GIT_COMMITTER_EMAIL=tester@example.test",
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
		}
	}
	run("init", "-b", "main")
	if err := os.WriteFile(filepath.Join(dir, "app.go"), []byte("package app\n\nfunc Hello() string { return \"hi\" }\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	run("add", "app.go")
	run("commit", "-m", "initial commit")
	run("checkout", "-b", "feat/greeting")
	if err := os.WriteFile(filepath.Join(dir, "app.go"), []byte("package app\n\nfunc Hello() string { return \"hello world\" }\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	run("add", "app.go")
	run("commit", "-m", "update greeting")
	return dir
}

func TestQARoute_LocalModeEndToEndWithOfflineFallback(t *testing.T) {
	t.Setenv("GEMINI_API_KEY", "")
	repoDir := initQATempGitRepo(t)

	withSavedConfig(t, server.OAuthConfig{
		Mode:          "local",
		LocalRepoPath: repoDir,
	})
	qa.SetDefaultResponder(nil)
	t.Cleanup(func() { qa.SetDefaultResponder(nil) })

	mux := newTestMux(t)
	payload := map[string]string{
		"ref":        "main..HEAD",
		"question":   "What changed in app.go?",
		"focus_path": "app.go",
	}
	raw, _ := json.Marshal(payload)
	req := httptest.NewRequest(http.MethodPost, "/api/review/ask", bytes.NewReader(raw))
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("local mode ask status=%d want 200; body=%q", rec.Code, rec.Body.String())
	}
	if !strings.Contains(strings.ToLower(rec.Header().Get("Cache-Control")), "no-store") {
		t.Errorf("expected Cache-Control: no-store, got %q", rec.Header().Get("Cache-Control"))
	}
	var resp model.QAResponse
	if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
		t.Fatalf("decode local ask response: %v", err)
	}
	if resp.Answer == "" || len(resp.Citations) == 0 || resp.Citations[0].Path != "app.go" {
		t.Fatalf("expected grounded local offline response citing app.go, got %+v", resp)
	}

	// Invalid local ref returns 400 and never invokes Responder.
	spy := &spyQAResponder{response: model.QAResponse{Answer: "should not run"}}
	qa.SetDefaultResponder(spy)
	badRefReq := httptest.NewRequest(http.MethodPost, "/api/review/ask", strings.NewReader(`{"ref":"-bad-ref","question":"What changed?"}`))
	badRefRec := httptest.NewRecorder()
	mux.ServeHTTP(badRefRec, badRefReq)
	if badRefRec.Code != http.StatusBadRequest {
		t.Fatalf("invalid local ref status=%d want 400; body=%q", badRefRec.Code, badRefRec.Body.String())
	}
	if spy.calls.Load() != 0 {
		t.Fatalf("Responder invoked %d times on invalid local ref", spy.calls.Load())
	}
}
