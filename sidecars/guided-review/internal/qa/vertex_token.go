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

// AGENT_UNIT: Pure-stdlib Vertex AI Bearer token resolution and in-memory caching for hosted and local modes.
package qa

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"
)

const (
	defaultMetadataTokenURL = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token"
	tokenRefreshMargin      = 60 * time.Second
	defaultGcloudTokenTTL   = 50 * time.Minute
	maxMetadataBodyBytes    = 64 << 10
)

var defaultMetadataHTTPClient = &http.Client{Timeout: 5 * time.Second}

// VertexTokenConfig configures injectable token sources for VertexTokenProvider.
type VertexTokenConfig struct {
	EnvToken    func() string
	MetadataURL string
	HTTPClient  *http.Client
	RunGcloud   func(ctx context.Context, args ...string) ([]byte, error)
	IsHosted    func() bool
	Now         func() time.Time
}

// VertexTokenProvider resolves and caches Vertex AI OAuth2 Bearer tokens without external dependencies.
type VertexTokenProvider struct {
	cfg       VertexTokenConfig
	mu        sync.Mutex
	cached    string
	expiresAt time.Time
}

// NewVertexTokenProvider constructs a VertexTokenProvider with stdlib defaults for unset hooks.
func NewVertexTokenProvider(cfg VertexTokenConfig) *VertexTokenProvider {
	cfg.MetadataURL = cmp.Or(strings.TrimSpace(cfg.MetadataURL), defaultMetadataTokenURL)
	cfg.HTTPClient = cmp.Or(cfg.HTTPClient, defaultMetadataHTTPClient)
	if cfg.EnvToken == nil {
		cfg.EnvToken = func() string { return os.Getenv("GOOGLE_OAUTH_ACCESS_TOKEN") }
	}
	if cfg.RunGcloud == nil {
		cfg.RunGcloud = func(ctx context.Context, args ...string) ([]byte, error) {
			return exec.CommandContext(ctx, "gcloud", args...).Output()
		}
	}
	if cfg.IsHosted == nil {
		cfg.IsHosted = defaultIsHostedMode
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	return &VertexTokenProvider{cfg: cfg}
}

// Token returns a valid Bearer token, using the in-memory cache when within its lifetime margin.
func (p *VertexTokenProvider) Token(ctx context.Context) (string, error) {
	if tok := strings.TrimSpace(p.cfg.EnvToken()); tok != "" {
		return tok, nil
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.cached != "" && p.cfg.Now().Add(tokenRefreshMargin).Before(p.expiresAt) {
		return p.cached, nil
	}
	tok, ttl, err := p.fetchToken(ctx)
	if err != nil {
		return "", err
	}
	p.cached, p.expiresAt = tok, p.cfg.Now().Add(ttl)
	return tok, nil
}

// Invalidate clears any cached token so the next Token call fetches a fresh credential.
func (p *VertexTokenProvider) Invalidate() {
	p.mu.Lock()
	p.cached, p.expiresAt = "", time.Time{}
	p.mu.Unlock()
}

func (p *VertexTokenProvider) fetchToken(ctx context.Context) (string, time.Duration, error) {
	if !p.cfg.IsHosted() {
		for _, args := range [][]string{{"auth", "application-default", "print-access-token"}, {"auth", "print-access-token"}} {
			if out, err := p.cfg.RunGcloud(ctx, args...); err == nil {
				if tok := strings.TrimSpace(string(out)); tok != "" {
					return tok, defaultGcloudTokenTTL, nil
				}
			}
		}
	}
	return p.fetchMetadataToken(ctx)
}

func (p *VertexTokenProvider) fetchMetadataToken(ctx context.Context) (string, time.Duration, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, p.cfg.MetadataURL, nil)
	if err != nil {
		return "", 0, fmt.Errorf("vertex metadata request: %w", err)
	}
	req.Header.Set("Metadata-Flavor", "Google")
	resp, err := p.cfg.HTTPClient.Do(req)
	if err != nil {
		return "", 0, fmt.Errorf("vertex metadata fetch failed: %w", err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxMetadataBodyBytes))
	if err != nil || resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", 0, fmt.Errorf("vertex metadata http %d", resp.StatusCode)
	}
	var d struct {
		AccessToken string `json:"access_token"`
		ExpiresIn   int64  `json:"expires_in"`
	}
	if err := json.Unmarshal(raw, &d); err != nil || strings.TrimSpace(d.AccessToken) == "" {
		return "", 0, errors.New("vertex metadata returned invalid token payload")
	}
	ttl := cmp.Or(time.Duration(max(d.ExpiresIn, 0))*time.Second, defaultGcloudTokenTTL)
	return strings.TrimSpace(d.AccessToken), ttl, nil
}

func defaultIsHostedMode() bool {
	m := strings.ToLower(strings.TrimSpace(os.Getenv("GUIDED_REVIEW_MODE")))
	return m == "hosted" || (m != "local" && strings.TrimSpace(os.Getenv("GITHUB_CLIENT_ID")) != "")
}
