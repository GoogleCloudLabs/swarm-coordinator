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

// AGENT_UNIT: Pluggable Responder interface, Gemini generateContent HTTP client, offline fallback, and thread-safe Ask entrypoint.
package qa

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
)

const (
	DefaultGeminiModel   = "gemini-2.5-flash"
	DefaultGeminiAPIBase = "https://generativelanguage.googleapis.com"
	maxGeminiBodyBytes   = 2 << 20
)

var (
	defaultGeminiHTTPClient = &http.Client{Timeout: 30 * time.Second}
	responderMu             sync.RWMutex
	defaultResponder        Responder
)

type (
	// Responder answers a grounded review question given a bounded prompt and bundle context.
	Responder interface {
		Ask(ctx context.Context, prompt string, req model.QARequest, bundle model.ReviewBundle) (model.QAResponse, error)
	}
	// GeminiConfig configures GeminiResponder.
	GeminiConfig struct {
		APIKey, Model, BaseURL string
		HTTPClient             *http.Client
	}
	// GeminiResponder calls the Gemini generateContent REST API using pure Go net/http.
	GeminiResponder struct {
		apiKey, model, baseURL string
		httpClient             *http.Client
	}
)

// NewGeminiResponder constructs a GeminiResponder from cfg with env fallbacks.
func NewGeminiResponder(cfg GeminiConfig) *GeminiResponder {
	m := cmp.Or(strings.TrimSpace(cfg.Model), strings.TrimSpace(os.Getenv("GEMINI_MODEL")), DefaultGeminiModel)
	base := strings.TrimRight(cmp.Or(strings.TrimSpace(cfg.BaseURL), strings.TrimSpace(os.Getenv("GEMINI_API_BASE")), DefaultGeminiAPIBase), "/")
	return &GeminiResponder{apiKey: strings.TrimSpace(cfg.APIKey), model: m, baseURL: base, httpClient: cmp.Or(cfg.HTTPClient, defaultGeminiHTTPClient)}
}

// Ask sends prompt to Gemini generateContent and parses a structured QAResponse.
func (g *GeminiResponder) Ask(ctx context.Context, prompt string, _ model.QARequest, bundle model.ReviewBundle) (model.QAResponse, error) {
	if g == nil || g.apiKey == "" {
		return model.QAResponse{}, errors.New("gemini api key is not configured")
	}
	bodyBytes, err := json.Marshal(map[string]any{"contents": []map[string]any{{"role": "user", "parts": []map[string]string{{"text": prompt}}}}, "generationConfig": map[string]any{"responseMimeType": "application/json"}})
	if err != nil {
		return model.QAResponse{}, err
	}
	endpoint := fmt.Sprintf("%s/v1beta/models/%s:generateContent", g.baseURL, url.PathEscape(g.model))
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(bodyBytes))
	if err != nil {
		return model.QAResponse{}, redactErr(err, g.apiKey)
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("x-goog-api-key", g.apiKey)
	resp, err := g.httpClient.Do(httpReq)
	if err != nil {
		return model.QAResponse{}, redactErr(err, g.apiKey)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxGeminiBodyBytes))
	if err != nil {
		return model.QAResponse{}, redactErr(err, g.apiKey)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return model.QAResponse{}, fmt.Errorf("gemini http %d: %s", resp.StatusCode, truncateUTF8(strings.ReplaceAll(strings.TrimSpace(string(raw)), g.apiKey, "[redacted]"), 256))
	}
	text, err := extractGeminiText(raw)
	if err != nil {
		return model.QAResponse{}, err
	}
	return ParseStructuredResponse(text, bundle), nil
}

// SetDefaultResponder installs a thread-safe Responder override; nil restores env-based selection.
func SetDefaultResponder(r Responder) { responderMu.Lock(); defaultResponder = r; responderMu.Unlock() }

// DefaultResponder returns the active Responder (override, GeminiResponder, or OfflineResponder).
func DefaultResponder() Responder {
	responderMu.RLock()
	r := defaultResponder
	responderMu.RUnlock()
	if r != nil {
		return r
	}
	if key := strings.TrimSpace(os.Getenv("GEMINI_API_KEY")); key != "" {
		return NewGeminiResponder(GeminiConfig{APIKey: key})
	}
	return OfflineResponder{}
}

// Ask validates req, builds a bounded prompt, and invokes DefaultResponder.
func Ask(ctx context.Context, bundle model.ReviewBundle, req model.QARequest) (model.QAResponse, error) {
	if strings.TrimSpace(req.Question) == "" {
		return model.QAResponse{}, errors.New("question is required")
	}
	return DefaultResponder().Ask(ctx, BuildPrompt(bundle, req), req, bundle)
}

func redactErr(err error, s string) error {
	return errors.New(strings.ReplaceAll(err.Error(), s, "[redacted]"))
}
