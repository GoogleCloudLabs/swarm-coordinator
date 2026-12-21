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

// AGENT_UNIT: OAuth environment config, mode detection, and thread-safe accessors.
package server

import (
	"net/url"
	"os"
	"strings"
	"sync"
)

const (
	defaultGitHubHost    = "https://github.com"
	defaultGitHubAPIBase = "https://api.github.com"
	defaultLocalRepoPath = "."
	modeLocal            = "local"
	modeHosted           = "hosted"
)

// OAuthConfig holds hosted GitHub OAuth and local-mode configuration.
type OAuthConfig struct {
	GitHubHost    string
	GitHubAPIBase string
	ClientID      string
	ClientSecret  string
	SessionSecret string
	Mode          string
	LocalRepoPath string
	CallbackURL   string
	// Hosted-mode access allowlists (empty means unrestricted) and /api/review/ask rate limit.
	AllowedGitHubUsers []string
	AllowedGitHubOrgs  []string
	AllowedRepos       []string
	QARateLimitPerMin  int
}

var (
	oauthCfgMu sync.RWMutex
	oauthCfg   OAuthConfig
)

func init() {
	SetOAuthConfig(LoadOAuthConfigFromEnv())
}

// LoadOAuthConfigFromEnv reads OAuthConfig from process environment variables.
func LoadOAuthConfigFromEnv() OAuthConfig {
	cfg := OAuthConfig{
		GitHubHost:    os.Getenv("GITHUB_HOST"),
		GitHubAPIBase: os.Getenv("GITHUB_API_BASE"),
		ClientID:      os.Getenv("GITHUB_CLIENT_ID"),
		ClientSecret:  os.Getenv("GITHUB_CLIENT_SECRET"),
		SessionSecret: os.Getenv("SESSION_SECRET"),
		Mode:          os.Getenv("GUIDED_REVIEW_MODE"),
		LocalRepoPath: os.Getenv("GUIDED_REVIEW_REPO"),
		CallbackURL:   os.Getenv("OAUTH_CALLBACK_URL"),

		AllowedGitHubUsers: parseAccessList(os.Getenv("ALLOWED_GITHUB_USERS")),
		AllowedGitHubOrgs:  parseAccessList(os.Getenv("ALLOWED_GITHUB_ORGS")),
		AllowedRepos:       parseAccessList(os.Getenv("ALLOWED_REPOS")),
		QARateLimitPerMin:  parseQARateLimit(os.Getenv("QA_RATE_LIMIT_PER_MIN")),
	}
	return normalizeOAuthConfig(cfg)
}

func normalizeOAuthConfig(cfg OAuthConfig) OAuthConfig {
	cfg.GitHubHost = strings.TrimRight(strings.TrimSpace(cfg.GitHubHost), "/")
	if cfg.GitHubHost == "" {
		cfg.GitHubHost = defaultGitHubHost
	}

	cfg.GitHubAPIBase = strings.TrimRight(strings.TrimSpace(cfg.GitHubAPIBase), "/")
	if cfg.GitHubAPIBase == "" {
		if isPublicGitHubHost(cfg.GitHubHost) {
			cfg.GitHubAPIBase = defaultGitHubAPIBase
		} else {
			cfg.GitHubAPIBase = cfg.GitHubHost + "/api/v3"
		}
	}

	cfg.ClientID = strings.TrimSpace(cfg.ClientID)
	cfg.ClientSecret = strings.TrimSpace(cfg.ClientSecret)
	cfg.SessionSecret = strings.TrimSpace(cfg.SessionSecret)
	cfg.CallbackURL = strings.TrimSpace(cfg.CallbackURL)

	mode := strings.ToLower(strings.TrimSpace(cfg.Mode))
	switch mode {
	case modeLocal, modeHosted:
		cfg.Mode = mode
	default:
		if cfg.ClientID == "" {
			cfg.Mode = modeLocal
		} else {
			cfg.Mode = modeHosted
		}
	}

	cfg.LocalRepoPath = strings.TrimSpace(cfg.LocalRepoPath)
	if cfg.LocalRepoPath == "" {
		cfg.LocalRepoPath = defaultLocalRepoPath
	}
	return normalizeAccessConfig(cfg)
}

func isPublicGitHubHost(host string) bool {
	lower := strings.ToLower(host)
	return lower == "https://github.com" || lower == "http://github.com" || lower == "github.com"
}

// SetOAuthConfig stores the active OAuth configuration safely across goroutines.
func SetOAuthConfig(cfg OAuthConfig) {
	normalized := normalizeOAuthConfig(cfg)
	oauthCfgMu.Lock()
	oauthCfg = normalized
	oauthCfgMu.Unlock()
}

// GetOAuthConfig returns the active OAuth configuration safely across goroutines.
func GetOAuthConfig() OAuthConfig {
	oauthCfgMu.RLock()
	cfg := oauthCfg
	oauthCfgMu.RUnlock()
	return cfg
}

// IsLocalMode reports whether the server is running in local Git mode.
func IsLocalMode() bool {
	return GetOAuthConfig().Mode == modeLocal
}

// LocalRepoPath returns the configured local repository path.
func LocalRepoPath() string {
	return GetOAuthConfig().LocalRepoPath
}

func (c OAuthConfig) isHostedConfigured() bool {
	return c.ClientID != "" && c.ClientSecret != "" && c.SessionSecret != ""
}

func (c OAuthConfig) authorizeURL(state string) string {
	scope := "repo read:user"
	if len(c.AllowedGitHubOrgs) > 0 {
		scope += " read:org"
	}
	params := url.Values{"client_id": {c.ClientID}, "state": {state}, "scope": {scope}}
	if c.CallbackURL != "" {
		params.Set("redirect_uri", c.CallbackURL)
	}
	return c.GitHubHost + "/login/oauth/authorize?" + params.Encode()
}

func (c OAuthConfig) tokenForm(code string) string {
	form := url.Values{"client_id": {c.ClientID}, "client_secret": {c.ClientSecret}, "code": {code}}
	if c.CallbackURL != "" {
		form.Set("redirect_uri", c.CallbackURL)
	}
	return form.Encode()
}
