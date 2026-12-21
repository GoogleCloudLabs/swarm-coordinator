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

// AGENT_UNIT: Login-time and per-request hosted access checks against the user/org/repo allowlists.
package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
)

// enforceLoginAllowlist seals the caller's allowed org memberships into sess and
// reports whether the account may sign in. Org lookup uses the caller's own token.
func enforceLoginAllowlist(ctx context.Context, cfg OAuthConfig, sess SessionData) (SessionData, bool) {
	sess.Orgs = nil
	if len(cfg.AllowedGitHubOrgs) > 0 {
		if orgs, err := fetchUserOrgs(ctx, cfg, sess.Token); err == nil {
			sess.Orgs = matchedOrgs(cfg.AllowedGitHubOrgs, orgs)
		}
	}
	return sess, cfg.userAllowed(sess)
}

// orgPageSize and maxOrgPages bound the /user/orgs walk (up to 1,000 memberships).
const (
	orgPageSize = 100
	maxOrgPages = 10
)

// fetchUserOrgs lists the caller's org logins page by page from the configured API base.
func fetchUserOrgs(ctx context.Context, cfg OAuthConfig, token string) ([]string, error) {
	var orgs []string
	for page := 1; page <= maxOrgPages; page++ {
		batch, err := fetchUserOrgsPage(ctx, cfg, token, page)
		if err != nil {
			return nil, err
		}
		orgs = append(orgs, batch...)
		if len(batch) < orgPageSize {
			break
		}
	}
	return orgs, nil
}

func fetchUserOrgsPage(ctx context.Context, cfg OAuthConfig, token string, page int) ([]string, error) {
	endpoint := fmt.Sprintf("%s/user/orgs?per_page=%d&page=%d", cfg.GitHubAPIBase, orgPageSize, page)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "guided-pr-review")
	resp, err := oauthHTTPClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, errors.New("org lookup failed")
	}
	var rows []struct {
		Login string `json:"login"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&rows); err != nil {
		return nil, err
	}
	orgs := make([]string, 0, len(rows))
	for _, row := range rows {
		orgs = append(orgs, row.Login)
	}
	return orgs, nil
}

// readAllowedSession returns the request's session only when it still passes the user/org allowlists.
func readAllowedSession(r *http.Request) (SessionData, bool) {
	sess, ok := ReadSessionFromRequest(r)
	if !ok || !GetOAuthConfig().userAllowed(sess) {
		return SessionData{}, false
	}
	return sess, true
}

// requireAllowedSession enforces 401 for a missing session and 403 for a user or repo
// outside the allowlists, writing the error through writeErr.
func requireAllowedSession(w http.ResponseWriter, r *http.Request, repo string, writeErr func(http.ResponseWriter, int, string)) (SessionData, bool) {
	sess, ok := ReadSessionFromRequest(r)
	if !ok || strings.TrimSpace(sess.Token) == "" {
		writeErr(w, http.StatusUnauthorized, "authentication required")
		return SessionData{}, false
	}
	cfg := GetOAuthConfig()
	if !cfg.userAllowed(sess) {
		writeErr(w, http.StatusForbidden, "this GitHub account is not allowed on this server")
		return SessionData{}, false
	}
	if !cfg.repoAllowed(repo) {
		writeErr(w, http.StatusForbidden, "this repository is not allowed on this server")
		return SessionData{}, false
	}
	return sess, true
}
