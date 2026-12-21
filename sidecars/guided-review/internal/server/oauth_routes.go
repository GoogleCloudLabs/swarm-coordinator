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

// AGENT_UNIT: Auto-registered GitHub OAuth HTTP handlers for login, callback, logout, and /api/me.
package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/registry"
)

var oauthHTTPClient = &http.Client{Timeout: 10 * time.Second}

func init() {
	registry.RegisterRoute("oauth", func(mux *http.ServeMux) {
		mux.HandleFunc("GET /auth/login", handleOAuthLogin)
		mux.HandleFunc("GET /auth/callback", handleOAuthCallback)
		mux.HandleFunc("POST /auth/logout", handleOAuthLogout)
		mux.HandleFunc("GET /api/me", handleAPIMe)
	})
}

func requireHostedOAuth(w http.ResponseWriter, r *http.Request) (OAuthConfig, bool) {
	cfg := GetOAuthConfig()
	if cfg.Mode == modeLocal {
		http.Redirect(w, r, "/", http.StatusFound)
		return OAuthConfig{}, false
	}
	if !cfg.isHostedConfigured() {
		http.Error(w, "oauth not configured", http.StatusServiceUnavailable)
		return OAuthConfig{}, false
	}
	return cfg, true
}

func handleOAuthLogin(w http.ResponseWriter, r *http.Request) {
	cfg, ok := requireHostedOAuth(w, r)
	if !ok {
		return
	}
	state, signedState, err := generateOAuthState(cfg.SessionSecret, r.URL.Query().Get("next"))
	if err != nil {
		http.Error(w, "failed to initialize login state", http.StatusInternalServerError)
		return
	}
	setOAuthCookie(w, stateCookieName, signedState, stateCookieMaxAge, isSecureRequest(r))
	http.Redirect(w, r, cfg.authorizeURL(state), http.StatusFound)
}

func handleOAuthCallback(w http.ResponseWriter, r *http.Request) {
	secure := isSecureRequest(r)
	setOAuthCookie(w, stateCookieName, "", -1, secure)
	cfg, ok := requireHostedOAuth(w, r)
	if !ok {
		return
	}
	nextPath, ok := verifyCallbackState(cfg.SessionSecret, r)
	if !ok {
		http.Error(w, "invalid oauth state", http.StatusForbidden)
		return
	}
	code := strings.TrimSpace(r.URL.Query().Get("code"))
	if code == "" {
		http.Error(w, "missing oauth code", http.StatusBadRequest)
		return
	}
	sess, err := exchangeAndLookupUser(r.Context(), cfg, code)
	if err != nil {
		http.Error(w, "oauth upstream exchange failed", http.StatusBadGateway)
		return
	}
	sess, allowed := enforceLoginAllowlist(r.Context(), cfg, sess)
	if !allowed {
		http.Error(w, "this GitHub account is not allowed on this server", http.StatusForbidden)
		return
	}
	sealed, err := encryptSession(cfg.SessionSecret, sess)
	if err != nil {
		http.Error(w, "session encryption failed", http.StatusInternalServerError)
		return
	}
	setOAuthCookie(w, sessionCookieName, sealed, sessionMaxAge, secure)
	http.Redirect(w, r, nextPath, http.StatusFound)
}

func handleOAuthLogout(w http.ResponseWriter, r *http.Request) {
	secure := isSecureRequest(r)
	setOAuthCookie(w, sessionCookieName, "", -1, secure)
	setOAuthCookie(w, stateCookieName, "", -1, secure)
	writeMeJSON(w, false, "", GetOAuthConfig().Mode)
}

func handleAPIMe(w http.ResponseWriter, r *http.Request) {
	if IsLocalMode() {
		writeMeJSON(w, true, "local", modeLocal)
		return
	}
	if sess, ok := readAllowedSession(r); ok {
		writeMeJSON(w, true, sess.Login, modeHosted)
		return
	}
	writeMeJSON(w, false, "", modeHosted)
}

func exchangeAndLookupUser(ctx context.Context, cfg OAuthConfig, code string) (SessionData, error) {
	tokHdrs := map[string]string{"Accept": "application/json", "Content-Type": "application/x-www-form-urlencoded"}
	tok, err := doGitHubJSON(ctx, http.MethodPost, cfg.GitHubHost+"/login/oauth/access_token", strings.NewReader(cfg.tokenForm(code)), tokHdrs)
	errStr, _ := tok["error"].(string)
	accessToken, _ := tok["access_token"].(string)
	if err != nil || errStr != "" || accessToken == "" {
		return SessionData{}, errors.New("token exchange failed")
	}
	userHdrs := map[string]string{"Authorization": "Bearer " + accessToken, "Accept": "application/vnd.github+json", "User-Agent": "guided-pr-review"}
	user, err := doGitHubJSON(ctx, http.MethodGet, cfg.GitHubAPIBase+"/user", nil, userHdrs)
	login, _ := user["login"].(string)
	if err != nil || strings.TrimSpace(login) == "" {
		return SessionData{}, errors.New("user lookup failed")
	}
	sess := SessionData{Token: accessToken, Login: login}
	return sess, nil
}

func doGitHubJSON(ctx context.Context, method, endpoint string, body io.Reader, hdrs map[string]string) (map[string]any, error) {
	req, err := http.NewRequestWithContext(ctx, method, endpoint, body)
	if err != nil {
		return nil, err
	}
	for k, v := range hdrs {
		req.Header.Set(k, v)
	}
	resp, err := oauthHTTPClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, errors.New("unexpected upstream status")
	}
	out := map[string]any{}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&out); err != nil {
		return nil, err
	}
	return out, nil
}

func writeMeJSON(w http.ResponseWriter, authenticated bool, login, mode string) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(map[string]any{"authenticated": authenticated, "login": login, "mode": mode})
}
