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

// AGENT_UNIT: Responder interface, ASK_AGENT_ENABLED kill switch, thread-safe env-based selection (Vertex AI, Gemini API, offline), and Ask entrypoint.
package qa

import (
	"context"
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
	// ModeDisabled reports that ASK_AGENT_ENABLED turned Ask Agent off.
	ModeDisabled = "disabled"
)

// ErrAskAgentDisabled is returned by Ask when ASK_AGENT_ENABLED turns Ask Agent off.
var ErrAskAgentDisabled = errors.New("ask agent is disabled")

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

// AskAgentEnabled reports whether ASK_AGENT_ENABLED leaves Ask Agent on (default on; false/0/no/off turn it off).
func AskAgentEnabled() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv("ASK_AGENT_ENABLED"))) {
	case "false", "0", "no", "off":
		return false
	}
	return true
}

// ActiveMode reports the active Q&A mode: "disabled", "vertex", "gemini", or "offline".
func ActiveMode() string {
	if !AskAgentEnabled() {
		return ModeDisabled
	}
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

// Ask refuses when Ask Agent is disabled, validates req, builds a bounded prompt, and invokes DefaultResponder.
func Ask(ctx context.Context, bundle model.ReviewBundle, req model.QARequest) (model.QAResponse, error) {
	if !AskAgentEnabled() {
		return model.QAResponse{}, ErrAskAgentDisabled
	}
	if strings.TrimSpace(req.Question) == "" {
		return model.QAResponse{}, errors.New("question is required")
	}
	return DefaultResponder().Ask(ctx, BuildPrompt(bundle, req), req, bundle)
}

func useVertexAI() bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv("GOOGLE_GENAI_USE_VERTEXAI")))
	return v == "true" || v == "1"
}

func redactErr(err error, secret string) error {
	if err == nil || secret == "" {
		return err
	}
	return errors.New(strings.ReplaceAll(err.Error(), secret, "[redacted]"))
}
