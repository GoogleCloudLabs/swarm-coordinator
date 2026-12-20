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
	"crypto/tls"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/registry"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/server"
)

const (
	testClientID      = "test-client-id-0001"
	testClientSecret  = "test-client-secret-0001"
	testSessionSecret = "test-session-secret-0001"
	testToken         = "test-token-placeholder"
	testCode          = "test-oauth-code-0001"
	testCallbackURL   = "https://review.example.test/auth/callback"
)

func newTestMux(t *testing.T) *http.ServeMux {
	t.Helper()
	mux := http.NewServeMux()
	registry.MountRoutes(mux)
	return mux
}

func withSavedConfig(t *testing.T, cfg server.OAuthConfig) {
	t.Helper()
	prev := server.GetOAuthConfig()
	server.SetOAuthConfig(cfg)
	t.Cleanup(func() {
		server.SetOAuthConfig(prev)
	})
}

func findCookieByPrefix(cookies []*http.Cookie, substr string) *http.Cookie {
	for _, c := range cookies {
		if strings.Contains(strings.ToLower(c.Name), substr) {
			return c
		}
	}
	return nil
}

func performLogin(t *testing.T, mux http.Handler, https bool) (string, *http.Cookie, *httptest.ResponseRecorder) {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/auth/login", nil)
	if https {
		req.Header.Set("X-Forwarded-Proto", "https")
	}
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	loc, _ := url.Parse(rec.Header().Get("Location"))
	state := ""
	if loc != nil {
		state = loc.Query().Get("state")
	}
	stateCookie := findCookieByPrefix(rec.Result().Cookies(), "state")
	return state, stateCookie, rec
}

func TestLoadOAuthConfigFromEnv_DefaultsAndGHES(t *testing.T) {
	clearEnv := func(t *testing.T) {
		t.Helper()
		for _, k := range []string{
			"GITHUB_HOST",
			"GITHUB_API_BASE",
			"GITHUB_CLIENT_ID",
			"GITHUB_CLIENT_SECRET",
			"SESSION_SECRET",
			"GUIDED_REVIEW_MODE",
			"GUIDED_REVIEW_REPO",
			"OAUTH_CALLBACK_URL",
		} {
			t.Setenv(k, "")
		}
	}

	t.Run("github_com_defaults_auto_local", func(t *testing.T) {
		clearEnv(t)
		cfg := server.LoadOAuthConfigFromEnv()
		if cfg.GitHubHost != "https://github.com" {
			t.Fatalf("GitHubHost = %q, want %q", cfg.GitHubHost, "https://github.com")
		}
		if cfg.GitHubAPIBase != "https://api.github.com" {
			t.Fatalf("GitHubAPIBase = %q, want %q", cfg.GitHubAPIBase, "https://api.github.com")
		}
		if cfg.Mode != "local" {
			t.Fatalf("Mode = %q, want %q", cfg.Mode, "local")
		}
		if cfg.LocalRepoPath != "." {
			t.Fatalf("LocalRepoPath = %q, want %q", cfg.LocalRepoPath, ".")
		}
	})

	t.Run("github_com_auto_hosted_with_client_id", func(t *testing.T) {
		clearEnv(t)
		t.Setenv("GITHUB_CLIENT_ID", testClientID)
		t.Setenv("GITHUB_CLIENT_SECRET", testClientSecret)
		t.Setenv("SESSION_SECRET", testSessionSecret)
		cfg := server.LoadOAuthConfigFromEnv()
		if cfg.Mode != "hosted" {
			t.Fatalf("Mode = %q, want %q", cfg.Mode, "hosted")
		}
		if cfg.GitHubAPIBase != "https://api.github.com" {
			t.Fatalf("GitHubAPIBase = %q, want %q", cfg.GitHubAPIBase, "https://api.github.com")
		}
		if cfg.ClientID != testClientID || cfg.ClientSecret != testClientSecret || cfg.SessionSecret != testSessionSecret {
			t.Fatalf("credentials not loaded from env: got %+v", cfg)
		}
	})

	t.Run("explicit_hosted_without_client_id", func(t *testing.T) {
		clearEnv(t)
		t.Setenv("GUIDED_REVIEW_MODE", "hosted")
		cfg := server.LoadOAuthConfigFromEnv()
		if cfg.Mode != "hosted" {
			t.Fatalf("Mode = %q, want %q", cfg.Mode, "hosted")
		}
	})

	t.Run("explicit_local_overrides_client_id", func(t *testing.T) {
		clearEnv(t)
		t.Setenv("GITHUB_CLIENT_ID", testClientID)
		t.Setenv("GUIDED_REVIEW_MODE", "local")
		t.Setenv("GUIDED_REVIEW_REPO", "/tmp/demo-repo")
		cfg := server.LoadOAuthConfigFromEnv()
		if cfg.Mode != "local" {
			t.Fatalf("Mode = %q, want %q", cfg.Mode, "local")
		}
		if cfg.LocalRepoPath != "/tmp/demo-repo" {
			t.Fatalf("LocalRepoPath = %q, want %q", cfg.LocalRepoPath, "/tmp/demo-repo")
		}
	})

	t.Run("ghes_host_derives_api_v3_and_trims_slash", func(t *testing.T) {
		clearEnv(t)
		t.Setenv("GITHUB_HOST", "https://github.example.com/")
		t.Setenv("GITHUB_CLIENT_ID", testClientID)
		t.Setenv("OAUTH_CALLBACK_URL", testCallbackURL)
		cfg := server.LoadOAuthConfigFromEnv()
		if cfg.GitHubHost != "https://github.example.com" {
			t.Fatalf("GitHubHost = %q, want %q", cfg.GitHubHost, "https://github.example.com")
		}
		if cfg.GitHubAPIBase != "https://github.example.com/api/v3" {
			t.Fatalf("GitHubAPIBase = %q, want %q", cfg.GitHubAPIBase, "https://github.example.com/api/v3")
		}
		if cfg.CallbackURL != testCallbackURL {
			t.Fatalf("CallbackURL = %q, want %q", cfg.CallbackURL, testCallbackURL)
		}
	})

	t.Run("explicit_api_base_override", func(t *testing.T) {
		clearEnv(t)
		t.Setenv("GITHUB_HOST", "https://github.example.com")
		t.Setenv("GITHUB_API_BASE", "https://api.custom.test/v3/")
		cfg := server.LoadOAuthConfigFromEnv()
		if cfg.GitHubAPIBase != "https://api.custom.test/v3" {
			t.Fatalf("GitHubAPIBase = %q, want %q", cfg.GitHubAPIBase, "https://api.custom.test/v3")
		}
	})
}

func TestOAuthConfigAccessors_ConcurrentRaceSafe(t *testing.T) {
	cfgLocal := server.OAuthConfig{
		Mode:          "local",
		LocalRepoPath: "/tmp/repo-a",
	}
	cfgHosted := server.OAuthConfig{
		GitHubHost:    "https://github.example.com",
		ClientID:      testClientID,
		ClientSecret:  testClientSecret,
		SessionSecret: testSessionSecret,
		Mode:          "hosted",
		LocalRepoPath: "/tmp/repo-b",
	}
	withSavedConfig(t, cfgLocal)

	if !server.IsLocalMode() {
		t.Fatalf("IsLocalMode() = false, want true")
	}
	if got := server.LocalRepoPath(); got != "/tmp/repo-a" {
		t.Fatalf("LocalRepoPath() = %q, want %q", got, "/tmp/repo-a")
	}

	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(2)
		go func(n int) {
			defer wg.Done()
			for j := 0; j < 50; j++ {
				if (n+j)%2 == 0 {
					server.SetOAuthConfig(cfgLocal)
				} else {
					server.SetOAuthConfig(cfgHosted)
				}
			}
		}(i)
		go func() {
			defer wg.Done()
			for j := 0; j < 50; j++ {
				got := server.GetOAuthConfig()
				_ = server.IsLocalMode()
				_ = server.LocalRepoPath()
				if got.Mode != "local" && got.Mode != "hosted" {
					t.Errorf("unexpected Mode %q", got.Mode)
				}
			}
		}()
	}
	wg.Wait()

	server.SetOAuthConfig(cfgHosted)
	if server.IsLocalMode() {
		t.Fatalf("IsLocalMode() = true after switching to hosted, want false")
	}
	if got := server.LocalRepoPath(); got != "/tmp/repo-b" {
		t.Fatalf("LocalRepoPath() = %q, want %q", got, "/tmp/repo-b")
	}
}

func TestOAuthRoutes_AutoRegisteredAndMounted(t *testing.T) {
	withSavedConfig(t, server.OAuthConfig{Mode: "local", LocalRepoPath: "."})
	mux := newTestMux(t)

	req := httptest.NewRequest(http.MethodGet, "/api/me", nil)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/me status = %d, want 200", rec.Code)
	}
}

func TestOAuthLogin_RedirectCSRFAndSecureFlag(t *testing.T) {
	mux := newTestMux(t)

	t.Run("hosted_http_sets_state_cookie_and_redirects", func(t *testing.T) {
		withSavedConfig(t, server.OAuthConfig{
			GitHubHost:    "https://github.example.com",
			ClientID:      testClientID,
			ClientSecret:  testClientSecret,
			SessionSecret: testSessionSecret,
			Mode:          "hosted",
			CallbackURL:   testCallbackURL,
		})

		state1, cookie1, rec1 := performLogin(t, mux, false)
		if rec1.Code != http.StatusFound {
			t.Fatalf("status = %d, want 302", rec1.Code)
		}
		loc, err := url.Parse(rec1.Header().Get("Location"))
		if err != nil {
			t.Fatalf("invalid Location header: %v", err)
		}
		if loc.Scheme+"://"+loc.Host+loc.Path != "https://github.example.com/login/oauth/authorize" {
			t.Fatalf("authorize URL = %q, want https://github.example.com/login/oauth/authorize", loc.String())
		}
		if loc.Query().Get("client_id") != testClientID {
			t.Fatalf("client_id = %q, want %q", loc.Query().Get("client_id"), testClientID)
		}
		if loc.Query().Get("redirect_uri") != testCallbackURL {
			t.Fatalf("redirect_uri = %q, want %q", loc.Query().Get("redirect_uri"), testCallbackURL)
		}
		if state1 == "" {
			t.Fatalf("expected non-empty state query param")
		}
		if cookie1 == nil {
			t.Fatalf("expected CSRF state cookie")
		}
		if !cookie1.HttpOnly {
			t.Fatalf("state cookie HttpOnly = false, want true")
		}
		if cookie1.SameSite != http.SameSiteLaxMode {
			t.Fatalf("state cookie SameSite = %v, want SameSiteLaxMode", cookie1.SameSite)
		}
		if cookie1.Secure {
			t.Fatalf("state cookie Secure = true on plain HTTP, want false")
		}

		state2, _, _ := performLogin(t, mux, false)
		if state2 == "" || state2 == state1 {
			t.Fatalf("expected distinct random state per login; got %q and %q", state1, state2)
		}
	})

	t.Run("hosted_xfp_https_sets_secure_cookie", func(t *testing.T) {
		withSavedConfig(t, server.OAuthConfig{
			GitHubHost:    "https://github.com",
			ClientID:      testClientID,
			ClientSecret:  testClientSecret,
			SessionSecret: testSessionSecret,
			Mode:          "hosted",
		})
		_, cookie, rec := performLogin(t, mux, true)
		if rec.Code != http.StatusFound {
			t.Fatalf("status = %d, want 302", rec.Code)
		}
		if cookie == nil || !cookie.Secure {
			t.Fatalf("expected Secure=true state cookie with X-Forwarded-Proto: https, got %+v", cookie)
		}
	})

	t.Run("hosted_tls_sets_secure_cookie", func(t *testing.T) {
		withSavedConfig(t, server.OAuthConfig{
			GitHubHost:    "https://github.com",
			ClientID:      testClientID,
			ClientSecret:  testClientSecret,
			SessionSecret: testSessionSecret,
			Mode:          "hosted",
		})
		req := httptest.NewRequest(http.MethodGet, "https://review.example.test/auth/login", nil)
		req.TLS = &tls.ConnectionState{}
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusFound {
			t.Fatalf("status = %d, want 302", rec.Code)
		}
		cookie := findCookieByPrefix(rec.Result().Cookies(), "state")
		if cookie == nil || !cookie.Secure {
			t.Fatalf("expected Secure=true state cookie on TLS request, got %+v", cookie)
		}
	})

	t.Run("hosted_incomplete_config_fails_closed", func(t *testing.T) {
		withSavedConfig(t, server.OAuthConfig{
			Mode: "hosted",
		})
		_, _, rec := performLogin(t, mux, false)
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("status = %d, want 503", rec.Code)
		}
		if rec.Header().Get("Location") != "" {
			t.Fatalf("unexpected redirect on misconfigured hosted login: %q", rec.Header().Get("Location"))
		}
	})

	t.Run("local_mode_redirects_home", func(t *testing.T) {
		withSavedConfig(t, server.OAuthConfig{
			Mode: "local",
		})
		_, cookie, rec := performLogin(t, mux, false)
		if rec.Code != http.StatusFound || rec.Header().Get("Location") != "/" {
			t.Fatalf("local login got status=%d location=%q, want 302 /", rec.Code, rec.Header().Get("Location"))
		}
		if cookie != nil {
			t.Fatalf("local mode should not set OAuth state cookie")
		}
	})
}

func TestOAuthCallback_CSRFValidation(t *testing.T) {
	var upstreamHits atomic.Int32
	mockGH := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer mockGH.Close()

	withSavedConfig(t, server.OAuthConfig{
		GitHubHost:    mockGH.URL,
		ClientID:      testClientID,
		ClientSecret:  testClientSecret,
		SessionSecret: testSessionSecret,
		Mode:          "hosted",
	})
	mux := newTestMux(t)

	validState, validCookie, loginRec := performLogin(t, mux, false)
	if loginRec.Code != http.StatusFound || validState == "" || validCookie == nil {
		t.Fatalf("login setup failed: status=%d state=%q cookie=%v", loginRec.Code, validState, validCookie)
	}

	t.Run("missing_state_cookie", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/auth/callback?code="+testCode+"&state="+url.QueryEscape(validState), nil)
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("status = %d, want 403", rec.Code)
		}
		if findCookieByPrefix(rec.Result().Cookies(), "session") != nil {
			t.Fatalf("must not issue session cookie on CSRF failure")
		}
	})

	t.Run("mismatched_state_query", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/auth/callback?code="+testCode+"&state=wrong-state-0001", nil)
		req.AddCookie(validCookie)
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("status = %d, want 403", rec.Code)
		}
		if findCookieByPrefix(rec.Result().Cookies(), "session") != nil {
			t.Fatalf("must not issue session cookie on state mismatch")
		}
		if cleared := findCookieByPrefix(rec.Result().Cookies(), "state"); cleared == nil || cleared.MaxAge >= 0 {
			t.Fatalf("expected state cookie to be cleared on state mismatch, got %+v", cleared)
		}
	})

	t.Run("tampered_state_cookie", func(t *testing.T) {
		tampered := *validCookie
		if len(tampered.Value) > 2 {
			tampered.Value = tampered.Value[:len(tampered.Value)-1] + "X"
			if tampered.Value == validCookie.Value {
				tampered.Value = tampered.Value[:len(tampered.Value)-1] + "Y"
			}
		}
		req := httptest.NewRequest(http.MethodGet, "/auth/callback?code="+testCode+"&state="+url.QueryEscape(validState), nil)
		req.AddCookie(&tampered)
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("status = %d, want 403", rec.Code)
		}
	})

	t.Run("missing_code_param", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/auth/callback?state="+url.QueryEscape(validState), nil)
		req.AddCookie(validCookie)
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("status = %d, want 400", rec.Code)
		}
	})

	if hits := upstreamHits.Load(); hits != 0 {
		t.Fatalf("upstream GitHub was called %d times on invalid callbacks, want 0", hits)
	}
}

func startMockGitHub(t *testing.T, expectedCode, token, login string) (*httptest.Server, *httptest.Server) {
	t.Helper()
	var tokenServer *httptest.Server
	var apiServer *httptest.Server

	userHandler := func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+token {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{"login": login})
	}

	tokenServer = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/login/oauth/access_token":
			if r.Method != http.MethodPost {
				http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
				return
			}
			if !strings.Contains(r.Header.Get("Accept"), "application/json") {
				http.Error(w, "missing json accept header", http.StatusBadRequest)
				return
			}
			if err := r.ParseForm(); err != nil {
				http.Error(w, "bad form", http.StatusBadRequest)
				return
			}
			if r.FormValue("client_id") != testClientID || r.FormValue("client_secret") != testClientSecret || r.FormValue("code") != expectedCode {
				http.Error(w, "invalid oauth credentials or code", http.StatusBadRequest)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]string{
				"access_token": token,
				"token_type":   "bearer",
			})
		case "/api/v3/user":
			userHandler(w, r)
		default:
			http.NotFound(w, r)
		}
	}))

	apiServer = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/user" {
			userHandler(w, r)
			return
		}
		http.NotFound(w, r)
	}))

	t.Cleanup(func() {
		tokenServer.Close()
		apiServer.Close()
	})
	return tokenServer, apiServer
}

func completeLoginFlow(t *testing.T, mux http.Handler, code string, https bool) *http.Cookie {
	t.Helper()
	state, stateCookie, loginRec := performLogin(t, mux, https)
	if loginRec.Code != http.StatusFound || state == "" || stateCookie == nil {
		t.Fatalf("login failed: status=%d state=%q cookie=%v", loginRec.Code, state, stateCookie)
	}
	cbReq := httptest.NewRequest(http.MethodGet, "/auth/callback?code="+url.QueryEscape(code)+"&state="+url.QueryEscape(state), nil)
	cbReq.AddCookie(stateCookie)
	if https {
		cbReq.Header.Set("X-Forwarded-Proto", "https")
	}
	cbRec := httptest.NewRecorder()
	mux.ServeHTTP(cbRec, cbReq)
	if cbRec.Code != http.StatusFound || cbRec.Header().Get("Location") != "/" {
		t.Fatalf("callback got status=%d location=%q body=%q, want 302 /", cbRec.Code, cbRec.Header().Get("Location"), cbRec.Body.String())
	}
	clearedState := findCookieByPrefix(cbRec.Result().Cookies(), "state")
	if clearedState == nil || clearedState.MaxAge >= 0 {
		t.Fatalf("expected state cookie to be cleared on callback, got %+v", clearedState)
	}
	sessCookie := findCookieByPrefix(cbRec.Result().Cookies(), "session")
	if sessCookie == nil || sessCookie.Value == "" {
		t.Fatalf("expected non-empty session cookie from callback")
	}
	return sessCookie
}

func TestOAuthCallback_EndToEndRoundTrip_GHESAndGitHub(t *testing.T) {
	mux := newTestMux(t)

	t.Run("ghes_auto_api_v3_and_encrypted_cookie", func(t *testing.T) {
		ghesSrv, _ := startMockGitHub(t, testCode, testToken, "octocat-ghes")
		withSavedConfig(t, server.OAuthConfig{
			GitHubHost:    ghesSrv.URL,
			ClientID:      testClientID,
			ClientSecret:  testClientSecret,
			SessionSecret: testSessionSecret,
			Mode:          "hosted",
		})

		sessCookie := completeLoginFlow(t, mux, testCode, true)
		if !sessCookie.HttpOnly || sessCookie.SameSite != http.SameSiteLaxMode || !sessCookie.Secure {
			t.Fatalf("session cookie flags = %+v, want HttpOnly+SameSiteLax+Secure", sessCookie)
		}
		if strings.Contains(sessCookie.Value, testToken) || strings.Contains(sessCookie.Value, "octocat-ghes") {
			t.Fatalf("session cookie leaked plaintext data: %q", sessCookie.Value)
		}

		reqWithCookie := httptest.NewRequest(http.MethodGet, "/api/me", nil)
		reqWithCookie.AddCookie(sessCookie)
		sess, ok := server.ReadSessionFromRequest(reqWithCookie)
		if !ok {
			t.Fatalf("ReadSessionFromRequest() ok = false, want true")
		}
		if sess.Token != testToken || sess.Login != "octocat-ghes" {
			t.Fatalf("ReadSessionFromRequest() = %+v, want token=%q login=%q", sess, testToken, "octocat-ghes")
		}

		meRec := httptest.NewRecorder()
		mux.ServeHTTP(meRec, reqWithCookie)
		if meRec.Code != http.StatusOK {
			t.Fatalf("GET /api/me status = %d, want 200", meRec.Code)
		}
		if !strings.Contains(strings.ToLower(meRec.Header().Get("Cache-Control")), "no-store") {
			t.Fatalf("GET /api/me Cache-Control = %q, want no-store", meRec.Header().Get("Cache-Control"))
		}
		rawBody := meRec.Body.String()
		if strings.Contains(rawBody, testToken) || strings.Contains(rawBody, testSessionSecret) {
			t.Fatalf("GET /api/me leaked token or secret in body: %q", rawBody)
		}
		var body struct {
			Authenticated bool   `json:"authenticated"`
			Login         string `json:"login"`
			Mode          string `json:"mode"`
		}
		if err := json.Unmarshal(meRec.Body.Bytes(), &body); err != nil {
			t.Fatalf("invalid /api/me JSON: %v", err)
		}
		if !body.Authenticated || body.Login != "octocat-ghes" || body.Mode != "hosted" {
			t.Fatalf("/api/me = %+v, want authenticated=true login=octocat-ghes mode=hosted", body)
		}
	})

	t.Run("separate_github_api_base", func(t *testing.T) {
		hostSrv, apiSrv := startMockGitHub(t, testCode, testToken, "octocat-com")
		withSavedConfig(t, server.OAuthConfig{
			GitHubHost:    hostSrv.URL,
			GitHubAPIBase: apiSrv.URL,
			ClientID:      testClientID,
			ClientSecret:  testClientSecret,
			SessionSecret: testSessionSecret,
			Mode:          "hosted",
		})

		sessCookie := completeLoginFlow(t, mux, testCode, false)
		req := httptest.NewRequest(http.MethodGet, "/api/me", nil)
		req.AddCookie(sessCookie)
		sess, ok := server.ReadSessionFromRequest(req)
		if !ok || sess.Token != testToken || sess.Login != "octocat-com" {
			t.Fatalf("ReadSessionFromRequest() = (%+v, %v), want token=%q login=octocat-com", sess, ok, testToken)
		}
	})
}

func TestOAuthCallback_UpstreamFailuresFailClosed(t *testing.T) {
	mux := newTestMux(t)

	cases := []struct {
		name    string
		handler http.HandlerFunc
	}{
		{
			name: "token_endpoint_500",
			handler: func(w http.ResponseWriter, r *http.Request) {
				http.Error(w, "upstream failure", http.StatusInternalServerError)
			},
		},
		{
			name: "token_endpoint_oauth_error",
			handler: func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]string{"error": "bad_verification_code"})
			},
		},
		{
			name: "user_endpoint_401",
			handler: func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/login/oauth/access_token" {
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode(map[string]string{"access_token": testToken})
					return
				}
				http.Error(w, "bad token "+testToken, http.StatusUnauthorized)
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(tc.handler)
			defer srv.Close()

			withSavedConfig(t, server.OAuthConfig{
				GitHubHost:    srv.URL,
				ClientID:      testClientID,
				ClientSecret:  testClientSecret,
				SessionSecret: testSessionSecret,
				Mode:          "hosted",
			})

			state, stateCookie, loginRec := performLogin(t, mux, false)
			if loginRec.Code != http.StatusFound || state == "" || stateCookie == nil {
				t.Fatalf("login setup failed: status=%d", loginRec.Code)
			}
			req := httptest.NewRequest(http.MethodGet, "/auth/callback?code="+testCode+"&state="+url.QueryEscape(state), nil)
			req.AddCookie(stateCookie)
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)

			if rec.Code != http.StatusBadGateway {
				t.Fatalf("status = %d, want 502", rec.Code)
			}
			if findCookieByPrefix(rec.Result().Cookies(), "session") != nil {
				t.Fatalf("must not set session cookie on upstream error")
			}
			if strings.Contains(rec.Body.String(), testToken) || strings.Contains(rec.Body.String(), testClientSecret) {
				t.Fatalf("error body leaked sensitive credential: %q", rec.Body.String())
			}
		})
	}
}

func TestReadSessionFromRequest_FailClosedOnTamperAndWrongKey(t *testing.T) {
	mux := newTestMux(t)
	ghesSrv, _ := startMockGitHub(t, testCode, testToken, "octocat-sec")
	baseCfg := server.OAuthConfig{
		GitHubHost:    ghesSrv.URL,
		ClientID:      testClientID,
		ClientSecret:  testClientSecret,
		SessionSecret: testSessionSecret,
		Mode:          "hosted",
	}
	withSavedConfig(t, baseCfg)

	validCookie := completeLoginFlow(t, mux, testCode, false)

	t.Run("missing_cookie", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/api/me", nil)
		if sess, ok := server.ReadSessionFromRequest(req); ok || sess.Token != "" {
			t.Fatalf("expected (empty, false), got (%+v, %v)", sess, ok)
		}
	})

	t.Run("tampered_cookie", func(t *testing.T) {
		tampered := *validCookie
		mid := len(tampered.Value) / 2
		rep := "A"
		if tampered.Value[mid:mid+1] == "A" {
			rep = "B"
		}
		tampered.Value = tampered.Value[:mid] + rep + tampered.Value[mid+1:]
		req := httptest.NewRequest(http.MethodGet, "/api/me", nil)
		req.AddCookie(&tampered)
		if sess, ok := server.ReadSessionFromRequest(req); ok || sess.Token != "" {
			t.Fatalf("tampered cookie must fail closed, got (%+v, %v)", sess, ok)
		}
	})

	t.Run("truncated_cookie", func(t *testing.T) {
		short := *validCookie
		short.Value = "abc"
		req := httptest.NewRequest(http.MethodGet, "/api/me", nil)
		req.AddCookie(&short)
		if sess, ok := server.ReadSessionFromRequest(req); ok || sess.Token != "" {
			t.Fatalf("truncated cookie must fail closed, got (%+v, %v)", sess, ok)
		}
	})

	t.Run("wrong_session_secret", func(t *testing.T) {
		wrongCfg := baseCfg
		wrongCfg.SessionSecret = "different-session-secret-0002"
		server.SetOAuthConfig(wrongCfg)
		defer server.SetOAuthConfig(baseCfg)

		req := httptest.NewRequest(http.MethodGet, "/api/me", nil)
		req.AddCookie(validCookie)
		if sess, ok := server.ReadSessionFromRequest(req); ok || sess.Token != "" {
			t.Fatalf("wrong key must fail closed, got (%+v, %v)", sess, ok)
		}
	})

	t.Run("empty_session_secret", func(t *testing.T) {
		emptyCfg := baseCfg
		emptyCfg.SessionSecret = ""
		server.SetOAuthConfig(emptyCfg)
		defer server.SetOAuthConfig(baseCfg)

		req := httptest.NewRequest(http.MethodGet, "/api/me", nil)
		req.AddCookie(validCookie)
		if sess, ok := server.ReadSessionFromRequest(req); ok || sess.Token != "" {
			t.Fatalf("empty secret must fail closed, got (%+v, %v)", sess, ok)
		}
	})
}

func TestOAuthLogout_ClearsSession(t *testing.T) {
	mux := newTestMux(t)
	ghesSrv, _ := startMockGitHub(t, testCode, testToken, "octocat-logout")
	withSavedConfig(t, server.OAuthConfig{
		GitHubHost:    ghesSrv.URL,
		ClientID:      testClientID,
		ClientSecret:  testClientSecret,
		SessionSecret: testSessionSecret,
		Mode:          "hosted",
	})

	sessCookie := completeLoginFlow(t, mux, testCode, true)

	logoutReq := httptest.NewRequest(http.MethodPost, "/auth/logout", nil)
	logoutReq.Header.Set("X-Forwarded-Proto", "https")
	logoutReq.AddCookie(sessCookie)
	logoutRec := httptest.NewRecorder()
	mux.ServeHTTP(logoutRec, logoutReq)

	if logoutRec.Code != http.StatusOK {
		t.Fatalf("POST /auth/logout status = %d, want 200", logoutRec.Code)
	}
	cleared := findCookieByPrefix(logoutRec.Result().Cookies(), "session")
	if cleared == nil {
		t.Fatalf("expected cleared session cookie in logout response")
	}
	if cleared.MaxAge >= 0 || !cleared.HttpOnly || cleared.SameSite != http.SameSiteLaxMode || !cleared.Secure {
		t.Fatalf("cleared session cookie = %+v, want MaxAge<0 HttpOnly SameSiteLax Secure", cleared)
	}

	meReq := httptest.NewRequest(http.MethodGet, "/api/me", nil)
	meReq.AddCookie(cleared)
	meRec := httptest.NewRecorder()
	mux.ServeHTTP(meRec, meReq)
	var body struct {
		Authenticated bool   `json:"authenticated"`
		Login         string `json:"login"`
		Mode          string `json:"mode"`
	}
	if err := json.Unmarshal(meRec.Body.Bytes(), &body); err != nil {
		t.Fatalf("invalid /api/me JSON: %v", err)
	}
	if body.Authenticated || body.Login != "" || body.Mode != "hosted" {
		t.Fatalf("/api/me after logout = %+v, want authenticated=false login='' mode=hosted", body)
	}
}

func TestAPIMe_LocalAndUnauthenticatedHosted(t *testing.T) {
	mux := newTestMux(t)

	t.Run("local_mode", func(t *testing.T) {
		withSavedConfig(t, server.OAuthConfig{
			Mode:          "local",
			LocalRepoPath: "/tmp/local-repo",
		})
		req := httptest.NewRequest(http.MethodGet, "/api/me", nil)
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200", rec.Code)
		}
		var body struct {
			Authenticated bool   `json:"authenticated"`
			Login         string `json:"login"`
			Mode          string `json:"mode"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatalf("invalid JSON: %v", err)
		}
		if !body.Authenticated || body.Login != "local" || body.Mode != "local" {
			t.Fatalf("/api/me in local mode = %+v, want authenticated=true login=local mode=local", body)
		}
	})

	t.Run("hosted_unauthenticated", func(t *testing.T) {
		withSavedConfig(t, server.OAuthConfig{
			ClientID:      testClientID,
			ClientSecret:  testClientSecret,
			SessionSecret: testSessionSecret,
			Mode:          "hosted",
		})
		req := httptest.NewRequest(http.MethodGet, "/api/me", nil)
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200", rec.Code)
		}
		var body struct {
			Authenticated bool   `json:"authenticated"`
			Login         string `json:"login"`
			Mode          string `json:"mode"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatalf("invalid JSON: %v", err)
		}
		if body.Authenticated || body.Login != "" || body.Mode != "hosted" {
			t.Fatalf("/api/me unauthenticated = %+v, want authenticated=false login='' mode=hosted", body)
		}
	})

	t.Run("hosted_tampered_cookie", func(t *testing.T) {
		withSavedConfig(t, server.OAuthConfig{
			ClientID:      testClientID,
			ClientSecret:  testClientSecret,
			SessionSecret: testSessionSecret,
			Mode:          "hosted",
		})
		req := httptest.NewRequest(http.MethodGet, "/api/me", nil)
		req.AddCookie(&http.Cookie{Name: "guided_review_session", Value: "tampered-invalid-payload-0001"})
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200", rec.Code)
		}
		var body struct {
			Authenticated bool   `json:"authenticated"`
			Login         string `json:"login"`
			Mode          string `json:"mode"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatalf("invalid JSON: %v", err)
		}
		if body.Authenticated || body.Login != "" || body.Mode != "hosted" {
			t.Fatalf("/api/me with tampered cookie = %+v, want authenticated=false login='' mode=hosted", body)
		}
	})
}

func TestSessionTokenIsolation_DistinctUsersAndUniqueNonces(t *testing.T) {
	mux := newTestMux(t)
	aliceSrv, _ := startMockGitHub(t, "code-alice-0001", "test-token-alice-0001", "alice-user")
	withSavedConfig(t, server.OAuthConfig{
		GitHubHost:    aliceSrv.URL,
		ClientID:      testClientID,
		ClientSecret:  testClientSecret,
		SessionSecret: testSessionSecret,
		Mode:          "hosted",
	})
	aliceCookie1 := completeLoginFlow(t, mux, "code-alice-0001", false)
	aliceCookie2 := completeLoginFlow(t, mux, "code-alice-0001", false)
	if aliceCookie1.Value == aliceCookie2.Value {
		t.Fatalf("identical session ciphertexts across logins; AES-GCM nonce must be unique")
	}

	bobSrv, _ := startMockGitHub(t, "code-bob-0002", "test-token-bob-0002", "bob-user")
	server.SetOAuthConfig(server.OAuthConfig{
		GitHubHost:    bobSrv.URL,
		ClientID:      testClientID,
		ClientSecret:  testClientSecret,
		SessionSecret: testSessionSecret,
		Mode:          "hosted",
	})
	bobCookie := completeLoginFlow(t, mux, "code-bob-0002", false)

	reqA := httptest.NewRequest(http.MethodGet, "/api/me", nil)
	reqA.AddCookie(aliceCookie1)
	sessA, okA := server.ReadSessionFromRequest(reqA)
	reqB := httptest.NewRequest(http.MethodGet, "/api/me", nil)
	reqB.AddCookie(bobCookie)
	sessB, okB := server.ReadSessionFromRequest(reqB)

	if !okA || sessA.Login != "alice-user" || sessA.Token != "test-token-alice-0001" {
		t.Fatalf("alice session = (%+v, %v), want alice-user / test-token-alice-0001", sessA, okA)
	}
	if !okB || sessB.Login != "bob-user" || sessB.Token != "test-token-bob-0002" {
		t.Fatalf("bob session = (%+v, %v), want bob-user / test-token-bob-0002", sessB, okB)
	}
}

func TestSanitizeOAuthNext(t *testing.T) {
	cases := []struct {
		name string
		raw  string
		want string
	}{
		{name: "empty", raw: "", want: "/"},
		{name: "root", raw: "/", want: "/"},
		{name: "review_pull", raw: "/review/acme/widget/pull/42", want: "/review/acme/widget/pull/42"},
		{name: "review_pr", raw: "/review/acme/widget/pr/13", want: "/review/acme/widget/pr/13"},
		{name: "review_with_query_and_hash", raw: "/review/acme/widget/pull/42?view=risk#file-2", want: "/review/acme/widget/pull/42?view=risk#file-2"},
		{name: "local_route", raw: "/local/preview/wave-1", want: "/local/preview/wave-1"},
		{name: "root_query", raw: "/?provider=github&repo=acme/widget&ref=42", want: "/?provider=github&repo=acme/widget&ref=42"},
		{name: "https_external", raw: "https://evil.example/review/acme/widget/pull/1", want: "/"},
		{name: "http_external", raw: "http://evil.example", want: "/"},
		{name: "protocol_relative", raw: "//evil.example/review/acme/widget/pull/1", want: "/"},
		{name: "triple_slash", raw: "///evil.example", want: "/"},
		{name: "slash_backslash", raw: `/\evil.example`, want: "/"},
		{name: "backslash_slash", raw: `\/evil.example`, want: "/"},
		{name: "leading_backslash", raw: `\evil.example`, want: "/"},
		{name: "javascript_scheme", raw: "javascript:alert(1)", want: "/"},
		{name: "relative_no_leading_slash", raw: "review/acme/widget/pull/42", want: "/"},
		{name: "crlf_header_injection", raw: "/review/acme\r\nLocation: https://evil.example", want: "/"},
		{name: "lf_control_char", raw: "/review/acme\nfoo", want: "/"},
		{name: "nul_control_char", raw: "/review/acme\x00foo", want: "/"},
		{name: "tab_control_char", raw: "/review/acme\tfoo", want: "/"},
		{name: "encoded_double_slash", raw: "/%2f/evil.example", want: "/"},
		{name: "encoded_backslash", raw: "/%5cevil.example", want: "/"},
		{name: "encoded_crlf_path", raw: "/%0d%0aSet-Cookie:a=b", want: "/"},
		{name: "auth_exact", raw: "/auth", want: "/"},
		{name: "auth_slash", raw: "/auth/", want: "/"},
		{name: "auth_login", raw: "/auth/login", want: "/"},
		{name: "auth_callback", raw: "/auth/callback?code=1", want: "/"},
		{name: "auth_logout", raw: "/auth/logout", want: "/"},
		{name: "auth_uppercase", raw: "/AUTH/login", want: "/"},
		{name: "auth_dotdot_traversal", raw: "/review/../auth/login", want: "/"},
		{name: "author_prefix_allowed", raw: "/author/alice", want: "/author/alice"},
		{name: "oversized_next", raw: "/" + strings.Repeat("a", 3000), want: "/"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := server.SanitizeOAuthNext(tc.raw); got != tc.want {
				t.Fatalf("SanitizeOAuthNext(%q) = %q, want %q", tc.raw, got, tc.want)
			}
		})
	}
}

func performLoginWithNext(t *testing.T, mux http.Handler, nextParam string) (string, *http.Cookie, *httptest.ResponseRecorder) {
	t.Helper()
	target := "/auth/login"
	if nextParam != "" {
		target += "?next=" + url.QueryEscape(nextParam)
	}
	req := httptest.NewRequest(http.MethodGet, target, nil)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	loc, _ := url.Parse(rec.Header().Get("Location"))
	state := ""
	if loc != nil {
		state = loc.Query().Get("state")
	}
	stateCookie := findCookieByPrefix(rec.Result().Cookies(), "state")
	return state, stateCookie, rec
}

func TestOAuthNextRedirect_PreservesDeepLinkAndBlocksOpenRedirects(t *testing.T) {
	mux := newTestMux(t)
	ghesSrv, _ := startMockGitHub(t, testCode, testToken, "octocat-next")
	withSavedConfig(t, server.OAuthConfig{
		GitHubHost:    ghesSrv.URL,
		ClientID:      testClientID,
		ClientSecret:  testClientSecret,
		SessionSecret: testSessionSecret,
		Mode:          "hosted",
	})

	t.Run("preserves_review_deep_link_with_query_and_hash", func(t *testing.T) {
		wantNext := "/review/acme/widget/pull/42?view=risk#file-auth"
		state, stateCookie, loginRec := performLoginWithNext(t, mux, wantNext)
		if loginRec.Code != http.StatusFound || state == "" || stateCookie == nil {
			t.Fatalf("login failed: status=%d state=%q cookie=%v", loginRec.Code, state, stateCookie)
		}

		cbReq := httptest.NewRequest(http.MethodGet, "/auth/callback?code="+testCode+"&state="+url.QueryEscape(state), nil)
		cbReq.AddCookie(stateCookie)
		cbRec := httptest.NewRecorder()
		mux.ServeHTTP(cbRec, cbReq)

		if cbRec.Code != http.StatusFound || cbRec.Header().Get("Location") != wantNext {
			t.Fatalf("callback got status=%d location=%q, want 302 %q", cbRec.Code, cbRec.Header().Get("Location"), wantNext)
		}
		if findCookieByPrefix(cbRec.Result().Cookies(), "session") == nil {
			t.Fatalf("expected session cookie on deep-link callback")
		}
	})

	t.Run("preserves_pr_route", func(t *testing.T) {
		wantNext := "/review/acme/widget/pr/13"
		state, stateCookie, _ := performLoginWithNext(t, mux, wantNext)
		cbReq := httptest.NewRequest(http.MethodGet, "/auth/callback?code="+testCode+"&state="+url.QueryEscape(state), nil)
		cbReq.AddCookie(stateCookie)
		cbRec := httptest.NewRecorder()
		mux.ServeHTTP(cbRec, cbReq)
		if cbRec.Code != http.StatusFound || cbRec.Header().Get("Location") != wantNext {
			t.Fatalf("callback got status=%d location=%q, want 302 %q", cbRec.Code, cbRec.Header().Get("Location"), wantNext)
		}
	})

	t.Run("unsafe_next_values_fall_back_to_root", func(t *testing.T) {
		unsafeTargets := []string{
			"https://evil.example/review/acme/widget/pull/1",
			"//evil.example/phish",
			`/\evil.example`,
			"/auth/login",
			"/review/acme\r\nLocation: https://evil.example",
		}
		for _, badNext := range unsafeTargets {
			state, stateCookie, loginRec := performLoginWithNext(t, mux, badNext)
			if loginRec.Code != http.StatusFound || state == "" || stateCookie == nil {
				t.Fatalf("login(%q) failed: status=%d", badNext, loginRec.Code)
			}
			cbReq := httptest.NewRequest(http.MethodGet, "/auth/callback?code="+testCode+"&state="+url.QueryEscape(state), nil)
			cbReq.AddCookie(stateCookie)
			cbRec := httptest.NewRecorder()
			mux.ServeHTTP(cbRec, cbReq)
			if cbRec.Code != http.StatusFound || cbRec.Header().Get("Location") != "/" {
				t.Fatalf("callback for bad next %q got status=%d location=%q, want 302 /", badNext, cbRec.Code, cbRec.Header().Get("Location"))
			}
		}
	})

	t.Run("tampered_next_in_signed_state_cookie_returns_403", func(t *testing.T) {
		state, stateCookie, _ := performLoginWithNext(t, mux, "/review/acme/widget/pull/42")
		parts := strings.Split(stateCookie.Value, ".")
		if len(parts) != 3 {
			t.Fatalf("expected 3-part state cookie, got %d parts", len(parts))
		}
		tampered := *stateCookie
		tampered.Value = parts[0] + ".L3Jldmlldy9ldmlsL3JlcG8vcHVsbC85OQ." + parts[2]

		cbReq := httptest.NewRequest(http.MethodGet, "/auth/callback?code="+testCode+"&state="+url.QueryEscape(state), nil)
		cbReq.AddCookie(&tampered)
		cbRec := httptest.NewRecorder()
		mux.ServeHTTP(cbRec, cbReq)
		if cbRec.Code != http.StatusForbidden {
			t.Fatalf("tampered next status = %d, want 403", cbRec.Code)
		}
		if findCookieByPrefix(cbRec.Result().Cookies(), "session") != nil {
			t.Fatalf("must not issue session cookie when signed next is tampered")
		}
	})

	t.Run("legacy_two_part_state_cookie_returns_403", func(t *testing.T) {
		state, stateCookie, _ := performLoginWithNext(t, mux, "/review/acme/widget/pull/42")
		parts := strings.Split(stateCookie.Value, ".")
		legacy := *stateCookie
		legacy.Value = parts[0] + "." + parts[2]

		cbReq := httptest.NewRequest(http.MethodGet, "/auth/callback?code="+testCode+"&state="+url.QueryEscape(state), nil)
		cbReq.AddCookie(&legacy)
		cbRec := httptest.NewRecorder()
		mux.ServeHTTP(cbRec, cbReq)
		if cbRec.Code != http.StatusForbidden {
			t.Fatalf("legacy state cookie status = %d, want 403", cbRec.Code)
		}
	})
}
