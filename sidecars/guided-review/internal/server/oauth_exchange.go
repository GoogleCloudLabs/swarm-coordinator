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

// AGENT_UNIT: GitHub OAuth code exchange and authenticated user lookup helpers.
package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
)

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
