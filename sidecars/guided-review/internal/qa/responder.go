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

// AGENT_UNIT: Responder interface, thread-safe env-based selection (Vertex AI, Gemini API, offline), and Ask entrypoint.
package qa

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"sync"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
)

const (
	ModeGemini  = "gemini"
	ModeVertex  = "vertex"
	ModeOffline = "offline"
)

var (
	responderMu      sync.RWMutex
	defaultResponder Responder
)

// Responder answers a grounded review question given a bounded prompt and bundle context.
type Responder interface {
	Ask(ctx context.Context, prompt string, req model.QARequest, bundle model.ReviewBundle) (model.QAResponse, error)
}

// SetDefaultResponder installs a thread-safe Responder override; nil restores env-based selection.
func SetDefaultResponder(r Responder) {
	responderMu.Lock()
	defaultResponder = r
	responderMu.Unlock()
}

// DefaultResponder returns the active Responder (override, VertexResponder, GeminiResponder, or OfflineResponder).
func DefaultResponder() Responder {
	responderMu.RLock()
	r := defaultResponder
	responderMu.RUnlock()
	if r != nil {
		return r
	}
	if useVertexAI() {
		if project := strings.TrimSpace(os.Getenv("GOOGLE_CLOUD_PROJECT")); project != "" {
			return NewVertexResponder(VertexConfig{Project: project})
		}
	}
	if key := strings.TrimSpace(os.Getenv("GEMINI_API_KEY")); key != "" {
		return NewGeminiResponder(GeminiConfig{APIKey: key})
	}
	return OfflineResponder{}
}

// ActiveMode reports the active Q&A responder mode: "vertex", "gemini", or "offline".
func ActiveMode() string {
	switch DefaultResponder().(type) {
	case *VertexResponder:
		return ModeVertex
	case *GeminiResponder:
		return ModeGemini
	case OfflineResponder, *OfflineResponder:
		return ModeOffline
	default:
		return ModeGemini
	}
}

// Ask validates req, builds a bounded prompt, and invokes DefaultResponder.
func Ask(ctx context.Context, bundle model.ReviewBundle, req model.QARequest) (model.QAResponse, error) {
	if strings.TrimSpace(req.Question) == "" {
		return model.QAResponse{}, errors.New("question is required")
	}
	return DefaultResponder().Ask(ctx, BuildPrompt(bundle, req), req, bundle)
}

func useVertexAI() bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv("GOOGLE_GENAI_USE_VERTEXAI")))
	return v == "true" || v == "1"
}

func buildGenerateContentBody(prompt string) ([]byte, error) {
	payload := map[string]any{
		"contents":         []map[string]any{{"role": "user", "parts": []map[string]string{{"text": prompt}}}},
		"generationConfig": map[string]any{"responseMimeType": "application/json"},
	}
	return json.Marshal(payload)
}

func redactErr(err error, secret string) error {
	if err == nil || secret == "" {
		return err
	}
	return errors.New(strings.ReplaceAll(err.Error(), secret, "[redacted]"))
}
