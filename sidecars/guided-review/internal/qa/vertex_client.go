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

// AGENT_UNIT: Vertex AI generateContent HTTP client using pure Go stdlib with Bearer token auth and redaction.
package qa

import (
	"bytes"
	"cmp"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
)

// DefaultVertexLocation is the default Vertex AI location; "global" serves gemini-helium without a region pick.
const DefaultVertexLocation = "global"

// VertexConfig configures VertexResponder.
type VertexConfig struct {
	Project       string
	Location      string
	Model         string
	BaseURL       string
	HTTPClient    *http.Client
	TokenProvider *VertexTokenProvider
}

// VertexResponder calls the Vertex AI generateContent REST API using pure Go net/http.
type VertexResponder struct {
	project    string
	location   string
	model      string
	baseURL    string
	httpClient *http.Client
	tokens     *VertexTokenProvider
}

// NewVertexResponder constructs a VertexResponder from cfg with env fallbacks.
func NewVertexResponder(cfg VertexConfig) *VertexResponder {
	project := cmp.Or(strings.TrimSpace(cfg.Project), strings.TrimSpace(os.Getenv("GOOGLE_CLOUD_PROJECT")))
	loc := cmp.Or(strings.TrimSpace(cfg.Location), strings.TrimSpace(os.Getenv("GOOGLE_CLOUD_LOCATION")), DefaultVertexLocation)
	m := cmp.Or(strings.TrimSpace(cfg.Model), strings.TrimSpace(os.Getenv("GEMINI_MODEL")), DefaultGeminiModel)
	base := strings.TrimRight(cmp.Or(strings.TrimSpace(cfg.BaseURL), strings.TrimSpace(os.Getenv("VERTEX_API_BASE"))), "/")
	tokens := cfg.TokenProvider
	if tokens == nil {
		tokens = NewVertexTokenProvider(VertexTokenConfig{})
	}
	return &VertexResponder{
		project:    project,
		location:   loc,
		model:      m,
		baseURL:    base,
		httpClient: cmp.Or(cfg.HTTPClient, defaultGeminiHTTPClient),
		tokens:     tokens,
	}
}

// EndpointURL returns the Vertex AI generateContent URL for this responder.
func (v *VertexResponder) EndpointURL() string {
	path := fmt.Sprintf(
		"/v1/projects/%s/locations/%s/publishers/google/models/%s:generateContent",
		url.PathEscape(v.project),
		url.PathEscape(v.location),
		url.PathEscape(v.model),
	)
	if v.baseURL != "" {
		return v.baseURL + path
	}
	if strings.EqualFold(v.location, "global") {
		return "https://aiplatform.googleapis.com" + path
	}
	return fmt.Sprintf("https://%s-aiplatform.googleapis.com%s", v.location, path)
}

// Ask sends prompt to Vertex AI generateContent and parses a structured QAResponse.
func (v *VertexResponder) Ask(ctx context.Context, prompt string, _ model.QARequest, bundle model.ReviewBundle) (model.QAResponse, error) {
	if v == nil || v.project == "" {
		return model.QAResponse{}, errors.New("vertex ai project is not configured")
	}
	bodyBytes, err := buildGenerateContentBody(prompt, v.model)
	if err != nil {
		return model.QAResponse{}, err
	}
	endpoint := v.EndpointURL()
	for attempt := range 2 {
		tok, err := v.tokens.Token(ctx)
		if err != nil {
			return model.QAResponse{}, err
		}
		raw, status, err := v.doRequest(ctx, endpoint, bodyBytes, tok)
		if err != nil {
			return model.QAResponse{}, redactErr(err, tok)
		}
		if status == http.StatusUnauthorized && attempt == 0 {
			v.tokens.Invalidate()
			continue
		}
		if status < 200 || status >= 300 {
			cleaned := truncateUTF8(strings.ReplaceAll(strings.TrimSpace(string(raw)), tok, "[redacted]"), 256)
			return model.QAResponse{}, fmt.Errorf("vertex http %d: %s", status, cleaned)
		}
		text, finish, err := extractGeminiText(raw)
		if err != nil {
			return model.QAResponse{}, err
		}
		return parseModelOutput(text, finish, bundle), nil
	}
	return model.QAResponse{}, errors.New("vertex ai request failed after token refresh")
}

func (v *VertexResponder) doRequest(ctx context.Context, endpoint string, bodyBytes []byte, tok string) ([]byte, int, error) {
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(bodyBytes))
	if err != nil {
		return nil, 0, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Authorization", "Bearer "+tok)
	resp, err := v.httpClient.Do(httpReq)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxGeminiBodyBytes))
	if err != nil {
		return nil, resp.StatusCode, err
	}
	return raw, resp.StatusCode, nil
}
