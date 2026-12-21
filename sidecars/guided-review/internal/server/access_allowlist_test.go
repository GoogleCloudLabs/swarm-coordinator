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
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/providers"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/qa"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/server"
)

// allowUser is one fake GitHub account reachable through an OAuth code.
type allowUser struct {
	token string
	login string
	orgs  []string
}

// allowGitHub is a fake GitHub host and API that counts every request it receives.
type allowGitHub struct {
	srv      *httptest.Server
	apiCalls atomic.Int64
	mu       sync.Mutex
	orgsAuth []string
}

func startAllowGitHub(t *testing.T, users map[string]allowUser) *allowGitHub {
	t.Helper()
	gh := &allowGitHub{}
	byToken := func(r *http.Request) (allowUser, bool) {
		for _, u := range users {
			if r.Header.Get("Authorization") == "Bearer "+u.token {
				return u, true
			}
		}
		return allowUser{}, false
	}
	gh.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gh.apiCalls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/login/oauth/access_token":
			_ = r.ParseForm()
			u, ok := users[r.FormValue("code")]
			if !ok {
				http.Error(w, `{"error":"bad_verification_code"}`, http.StatusBadRequest)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]string{"access_token": u.token, "token_type": "bearer"})
		case r.URL.Path == "/user":
			u, ok := byToken(r)
			if !ok {
				http.Error(w, `{"message":"Bad credentials"}`, http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]string{"login": u.login})
		case r.URL.Path == "/user/orgs":
			gh.mu.Lock()
			gh.orgsAuth = append(gh.orgsAuth, r.Header.Get("Authorization"))
			gh.mu.Unlock()
			u, ok := byToken(r)
			if !ok {
				http.Error(w, `{"message":"Bad credentials"}`, http.StatusUnauthorized)
				return
			}
			perPage, _ := strconv.Atoi(r.URL.Query().Get("per_page"))
			page, _ := strconv.Atoi(r.URL.Query().Get("page"))
			perPage, page = max(perPage, 30), max(page, 1) // GitHub defaults: 30 per page, page 1
			out := []map[string]string{}
			for i := (page - 1) * perPage; i < min(page*perPage, len(u.orgs)); i++ {
				out = append(out, map[string]string{"login": u.orgs[i]})
			}
			_ = json.NewEncoder(w).Encode(out)
		case strings.HasPrefix(r.URL.Path, "/repos/"):
			switch {
			case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/reviews"):
				_ = json.NewEncoder(w).Encode(map[string]any{"id": 1})
			case strings.HasSuffix(r.URL.Path, "/files"), strings.HasSuffix(r.URL.Path, "/comments"):
				_ = json.NewEncoder(w).Encode([]map[string]any{})
			case strings.Contains(r.URL.Path, "/pulls/"):
				_ = json.NewEncoder(w).Encode(map[string]any{
					"number": 1, "title": "Allowlist PR", "body": "",
					"base": map[string]string{"ref": "main"}, "head": map[string]string{"ref": "feat/x"},
				})
			default:
				w.WriteHeader(http.StatusNotFound)
				_ = json.NewEncoder(w).Encode(map[string]string{"message": "Not Found"})
			}
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(gh.srv.Close)
	return gh
}

func (gh *allowGitHub) orgsCallsWith(token string) int {
	gh.mu.Lock()
	defer gh.mu.Unlock()
	n := 0
	for _, a := range gh.orgsAuth {
		if a == "Bearer "+token {
			n++
		}
	}
	return n
}

var allowUsers = map[string]allowUser{
	"code-alice":   {token: "test-token-allow-alice", login: "alice"},
	"code-mallory": {token: "test-token-allow-mallory", login: "mallory"},
	"code-carol":   {token: "test-token-allow-carol", login: "carol", orgs: []string{"Octo-Org", "other-org"}},
	"code-dave":    {token: "test-token-allow-dave", login: "dave", orgs: []string{"unrelated-org"}},
	// erin's only allowlisted org sits past the first page of 100 memberships.
	"code-erin": {token: "test-token-allow-erin", login: "erin", orgs: append(fillerOrgs(100), "octo-org")},
	// Rate-limit tests use their own logins so buckets spent elsewhere cannot leak in.
	"code-rl-a":       {token: "test-token-allow-rl-a", login: "rl-alice"},
	"code-rl-b":       {token: "test-token-allow-rl-b", login: "rl-bob"},
	"code-rl-default": {token: "test-token-allow-rl-default", login: "rl-default"},
}

// rateLoginSeq gives rate-limit logins a fresh suffix per setup so buckets spent by an
// earlier run (go test -count=N) cannot leak into this one.
var rateLoginSeq atomic.Int64

func fillerOrgs(n int) []string {
	out := make([]string, n)
	for i := range out {
		out[i] = fmt.Sprintf("filler-org-%03d", i)
	}
	return out
}

// setupAllowEnv configures hosted mode against a fake GitHub and returns the mux.
func setupAllowEnv(t *testing.T, mutate func(*server.OAuthConfig)) (*http.ServeMux, *allowGitHub) {
	t.Helper()
	users := make(map[string]allowUser, len(allowUsers))
	suffix := fmt.Sprintf("-%d", rateLoginSeq.Add(1))
	for code, u := range allowUsers {
		if strings.HasPrefix(u.login, "rl-") {
			u.login += suffix
		}
		users[code] = u
	}
	gh := startAllowGitHub(t, users)
	cfg := server.OAuthConfig{
		GitHubHost: gh.srv.URL, GitHubAPIBase: gh.srv.URL, Mode: "hosted",
		ClientID: testClientID, ClientSecret: testClientSecret, SessionSecret: testSessionSecret,
	}
	if mutate != nil {
		mutate(&cfg)
	}
	withSavedConfig(t, cfg)
	providers.SetGitHubAPIBase(gh.srv.URL)
	t.Cleanup(func() { providers.SetGitHubAPIBase("") })
	spy := &spyQAResponder{response: model.QAResponse{Answer: "ok"}}
	qa.SetDefaultResponder(spy)
	t.Cleanup(func() { qa.SetDefaultResponder(nil) })
	return newTestMux(t), gh
}

func updateConfig(t *testing.T, mutate func(*server.OAuthConfig)) {
	t.Helper()
	cfg := server.GetOAuthConfig()
	mutate(&cfg)
	server.SetOAuthConfig(cfg)
}

// callback runs /auth/login then /auth/callback for code and returns the callback response.
func callback(t *testing.T, mux http.Handler, code string) *httptest.ResponseRecorder {
	t.Helper()
	state, stateCookie, loginRec := performLogin(t, mux, true)
	if loginRec.Code != http.StatusFound || state == "" || stateCookie == nil {
		t.Fatalf("login start failed: status=%d", loginRec.Code)
	}
	req := httptest.NewRequest(http.MethodGet, "/auth/callback?code="+url.QueryEscape(code)+"&state="+url.QueryEscape(state), nil)
	req.Header.Set("X-Forwarded-Proto", "https")
	req.AddCookie(stateCookie)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	return rec
}

func issuedSession(rec *httptest.ResponseRecorder) *http.Cookie {
	for _, c := range rec.Result().Cookies() {
		if strings.Contains(strings.ToLower(c.Name), "session") && c.Value != "" && c.MaxAge >= 0 {
			return c
		}
	}
	return nil
}

func mustLogin(t *testing.T, mux http.Handler, code string) *http.Cookie {
	t.Helper()
	rec := callback(t, mux, code)
	c := issuedSession(rec)
	if rec.Code != http.StatusFound || c == nil {
		t.Fatalf("login %s: status=%d body=%q, want 302 with session cookie", code, rec.Code, rec.Body.String())
	}
	return c
}

// hit sends one request to a guarded route for repo and returns the status code.
func hit(t *testing.T, mux http.Handler, route, repo string, cookie *http.Cookie) int {
	t.Helper()
	var req *http.Request
	switch route {
	case "review":
		req = httptest.NewRequest(http.MethodGet, "/api/review?provider=github&repo="+url.QueryEscape(repo)+"&ref=1", nil)
	case "submit":
		body, _ := json.Marshal(map[string]any{"provider": "github", "repo": repo, "ref": "1", "action": "comment", "summary": "note"})
		req = httptest.NewRequest(http.MethodPost, "/api/review/submit", strings.NewReader(string(body)))
	case "ask":
		body, _ := json.Marshal(map[string]any{"provider": "github", "repo": repo, "ref": "1", "question": "What changed?"})
		req = httptest.NewRequest(http.MethodPost, "/api/review/ask", strings.NewReader(string(body)))
	default:
		t.Fatalf("unknown route %q", route)
	}
	if cookie != nil {
		req.AddCookie(cookie)
	}
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	return rec.Code
}

func meResponse(t *testing.T, mux http.Handler, cookie *http.Cookie) (bool, string) {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/api/me", nil)
	req.AddCookie(cookie)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	var me map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &me); err != nil || rec.Code != http.StatusOK {
		t.Fatalf("/api/me status=%d body=%q err=%v, want 200 JSON", rec.Code, rec.Body.String(), err)
	}
	authed, ok := me["authenticated"].(bool)
	if !ok {
		t.Fatalf("/api/me body %q lacks an explicit boolean authenticated field", rec.Body.String())
	}
	login, _ := me["login"].(string)
	return authed, login
}

var guardedRoutes = []string{"review", "submit", "ask"}

// AC1: allowlist and rate-limit settings load from env through one normalizer.
func TestAccessConfig_LoadFromEnvAndNormalize(t *testing.T) {
	t.Setenv("ALLOWED_GITHUB_USERS", " Alice , ,bob ")
	t.Setenv("ALLOWED_GITHUB_ORGS", " Octo-Org ,")
	t.Setenv("ALLOWED_REPOS", "acme/widget, Octo-Org/* ,")
	t.Setenv("QA_RATE_LIMIT_PER_MIN", " 7 ")
	cfg := server.LoadOAuthConfigFromEnv()
	if !slices.Equal(cfg.AllowedGitHubUsers, []string{"alice", "bob"}) {
		t.Fatalf("AllowedGitHubUsers = %q, want [alice bob]", cfg.AllowedGitHubUsers)
	}
	if !slices.Equal(cfg.AllowedGitHubOrgs, []string{"octo-org"}) {
		t.Fatalf("AllowedGitHubOrgs = %q, want [octo-org]", cfg.AllowedGitHubOrgs)
	}
	if !slices.Equal(cfg.AllowedRepos, []string{"acme/widget", "octo-org/*"}) {
		t.Fatalf("AllowedRepos = %q, want [acme/widget octo-org/*]", cfg.AllowedRepos)
	}
	if cfg.QARateLimitPerMin != 7 {
		t.Fatalf("QARateLimitPerMin = %d, want 7", cfg.QARateLimitPerMin)
	}

	t.Setenv("ALLOWED_GITHUB_USERS", " , ")
	t.Setenv("ALLOWED_GITHUB_ORGS", "")
	t.Setenv("ALLOWED_REPOS", ",,")
	for _, raw := range []string{"", "   ", "abc", "0", "-3", "2.5"} {
		t.Setenv("QA_RATE_LIMIT_PER_MIN", raw)
		cfg = server.LoadOAuthConfigFromEnv()
		if cfg.QARateLimitPerMin != 20 {
			t.Fatalf("QA_RATE_LIMIT_PER_MIN=%q -> %d, want default 20", raw, cfg.QARateLimitPerMin)
		}
		if len(cfg.AllowedGitHubUsers)+len(cfg.AllowedGitHubOrgs)+len(cfg.AllowedRepos) != 0 {
			t.Fatalf("blank allowlists should be unset, got users=%q orgs=%q repos=%q", cfg.AllowedGitHubUsers, cfg.AllowedGitHubOrgs, cfg.AllowedRepos)
		}
	}

	withSavedConfig(t, server.OAuthConfig{AllowedGitHubUsers: []string{" ALICE ", ""}, QARateLimitPerMin: -1})
	got := server.GetOAuthConfig()
	if !slices.Equal(got.AllowedGitHubUsers, []string{"alice"}) || got.QARateLimitPerMin != 20 {
		t.Fatalf("SetOAuthConfig normalization: users=%q limit=%d, want [alice] and 20", got.AllowedGitHubUsers, got.QARateLimitPerMin)
	}
}

// AC2: OAuth callback refuses logins outside the user/org allowlists and never issues a session.
func TestAccessAllowlist_LoginGate(t *testing.T) {
	t.Run("users_only", func(t *testing.T) {
		mux, gh := setupAllowEnv(t, func(c *server.OAuthConfig) { c.AllowedGitHubUsers = []string{"ALICE"} })
		mustLogin(t, mux, "code-alice")
		rec := callback(t, mux, "code-mallory")
		if rec.Code != http.StatusForbidden || issuedSession(rec) != nil {
			t.Fatalf("mallory callback status=%d session issued=%v, want 403 and no session", rec.Code, issuedSession(rec) != nil)
		}
		if gh.orgsCallsWith("test-token-allow-mallory") != 0 {
			t.Fatalf("org lookup must not run when no org allowlist is configured")
		}
		_, _, loginRec := performLogin(t, mux, true)
		if scope := loginScope(t, loginRec); strings.Contains(scope, "read:org") {
			t.Fatalf("authorize scope %q must not request read:org without ALLOWED_GITHUB_ORGS", scope)
		}
	})
	t.Run("orgs_only", func(t *testing.T) {
		mux, gh := setupAllowEnv(t, func(c *server.OAuthConfig) { c.AllowedGitHubOrgs = []string{"octo-org"} })
		_, _, loginRec := performLogin(t, mux, true)
		if scope := loginScope(t, loginRec); !strings.Contains(scope, "read:org") {
			t.Fatalf("authorize scope %q must request read:org when ALLOWED_GITHUB_ORGS is set", scope)
		}
		mustLogin(t, mux, "code-carol")
		if gh.orgsCallsWith("test-token-allow-carol") == 0 {
			t.Fatalf("org membership must be fetched with the user's own token")
		}
		rec := callback(t, mux, "code-dave")
		if rec.Code != http.StatusForbidden || issuedSession(rec) != nil {
			t.Fatalf("dave (wrong org) status=%d, want 403 and no session", rec.Code)
		}
		rec = callback(t, mux, "code-alice")
		if rec.Code != http.StatusForbidden || issuedSession(rec) != nil {
			t.Fatalf("alice (no orgs) status=%d, want 403 and no session", rec.Code)
		}
	})
	t.Run("org_on_second_page", func(t *testing.T) {
		mux, gh := setupAllowEnv(t, func(c *server.OAuthConfig) { c.AllowedGitHubOrgs = []string{"octo-org"} })
		erin := mustLogin(t, mux, "code-erin")
		if n := gh.orgsCallsWith("test-token-allow-erin"); n < 2 {
			t.Fatalf("org lookup made %d requests, want at least 2 pages", n)
		}
		if code := hit(t, mux, "review", "acme/widget", erin); code != http.StatusOK {
			t.Fatalf("erin (matching org on page 2) review status=%d, want 200", code)
		}
	})
	t.Run("users_or_orgs_union", func(t *testing.T) {
		mux, _ := setupAllowEnv(t, func(c *server.OAuthConfig) {
			c.AllowedGitHubUsers = []string{"alice"}
			c.AllowedGitHubOrgs = []string{"octo-org"}
		})
		mustLogin(t, mux, "code-alice")
		mustLogin(t, mux, "code-carol")
		if rec := callback(t, mux, "code-dave"); rec.Code != http.StatusForbidden || issuedSession(rec) != nil {
			t.Fatalf("dave status=%d, want 403 and no session", rec.Code)
		}
	})
}

func loginScope(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	loc, err := url.Parse(rec.Header().Get("Location"))
	if err != nil {
		t.Fatalf("bad authorize Location: %v", err)
	}
	return loc.Query().Get("scope")
}

// AC3: sessions minted before an allowlist was tightened are refused on every guarded route.
func TestAccessAllowlist_SessionGateOnRoutes(t *testing.T) {
	mux, gh := setupAllowEnv(t, nil)
	alice := mustLogin(t, mux, "code-alice")
	mallory := mustLogin(t, mux, "code-mallory")
	for _, route := range guardedRoutes {
		if code := hit(t, mux, route, "acme/widget", mallory); code != http.StatusOK {
			t.Fatalf("no allowlist: mallory %s status=%d, want 200", route, code)
		}
	}

	updateConfig(t, func(c *server.OAuthConfig) { c.AllowedGitHubUsers = []string{"alice"} })
	before := gh.apiCalls.Load()
	for _, route := range guardedRoutes {
		if code := hit(t, mux, route, "acme/widget", mallory); code != http.StatusForbidden {
			t.Fatalf("mallory %s status=%d, want 403", route, code)
		}
	}
	if gh.apiCalls.Load() != before {
		t.Fatalf("refused sessions reached GitHub %d times", gh.apiCalls.Load()-before)
	}
	if ok, login := meResponse(t, mux, mallory); ok || login != "" {
		t.Fatalf("/api/me for disallowed session = (%v, %q), want unauthenticated", ok, login)
	}
	for _, route := range guardedRoutes {
		if code := hit(t, mux, route, "acme/widget", alice); code != http.StatusOK {
			t.Fatalf("alice %s status=%d, want 200", route, code)
		}
	}
	if ok, login := meResponse(t, mux, alice); !ok || login != "alice" {
		t.Fatalf("/api/me for alice = (%v, %q), want (true, alice)", ok, login)
	}
}

// AC3: org membership is sealed at login and re-checked against the current org allowlist.
func TestAccessAllowlist_OrgSnapshotRecheckedPerRequest(t *testing.T) {
	mux, _ := setupAllowEnv(t, func(c *server.OAuthConfig) { c.AllowedGitHubOrgs = []string{"octo-org"} })
	carol := mustLogin(t, mux, "code-carol")
	if code := hit(t, mux, "review", "acme/widget", carol); code != http.StatusOK {
		t.Fatalf("carol in octo-org status=%d, want 200", code)
	}
	updateConfig(t, func(c *server.OAuthConfig) { c.AllowedGitHubOrgs = []string{"unrelated-org"} })
	if code := hit(t, mux, "review", "acme/widget", carol); code != http.StatusForbidden {
		t.Fatalf("carol after org allowlist change status=%d, want 403", code)
	}
}

// AC4: ALLOWED_REPOS supports owner/repo and owner/* and refuses everything else before GitHub is called.
func TestAccessAllowlist_RepoGate(t *testing.T) {
	mux, gh := setupAllowEnv(t, func(c *server.OAuthConfig) { c.AllowedRepos = []string{"acme/widget", "Octo-Org/*"} })
	alice := mustLogin(t, mux, "code-alice")
	for _, repo := range []string{"acme/widget", "ACME/Widget", "octo-org/anything", "OCTO-org/Mixed-Case"} {
		for _, route := range guardedRoutes {
			if code := hit(t, mux, route, repo, alice); code != http.StatusOK {
				t.Fatalf("%s %q status=%d, want 200", route, repo, code)
			}
		}
	}
	for _, repo := range []string{"acme/other", "acme-evil/widget", "octo-org-evil/x", "acme/widget-evil", "acme", "", "octo-org/"} {
		before := gh.apiCalls.Load()
		for _, route := range guardedRoutes {
			if code := hit(t, mux, route, repo, alice); code != http.StatusForbidden {
				t.Fatalf("%s %q status=%d, want 403", route, repo, code)
			}
		}
		if gh.apiCalls.Load() != before {
			t.Fatalf("repo %q refused but GitHub was called %d times", repo, gh.apiCalls.Load()-before)
		}
	}

	updateConfig(t, func(c *server.OAuthConfig) { c.AllowedRepos = []string{"not-a-pattern"} })
	before := gh.apiCalls.Load()
	for _, route := range guardedRoutes {
		if code := hit(t, mux, route, "acme/widget", alice); code != http.StatusForbidden {
			t.Fatalf("malformed allowlist entry must fail closed: %s status=%d, want 403", route, code)
		}
	}
	if gh.apiCalls.Load() != before {
		t.Fatalf("malformed allowlist refusals reached GitHub %d times", gh.apiCalls.Load()-before)
	}
}
