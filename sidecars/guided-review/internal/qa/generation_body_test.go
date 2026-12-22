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

package qa_test

import (
	"context"
	"testing"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/qa"
)

// AC1 (#255): defaults move off retired gemini-2.5-flash / us-central1.
func TestDefaults_GeminiHeliumOnGlobalVertex(t *testing.T) {
	if qa.DefaultGeminiModel != "gemini-helium" {
		t.Errorf("DefaultGeminiModel=%q want gemini-helium", qa.DefaultGeminiModel)
	}
	if qa.DefaultVertexLocation != "global" {
		t.Errorf("DefaultVertexLocation=%q want global", qa.DefaultVertexLocation)
	}
}

// thinkingCase describes the expected generationConfig.thinkingConfig for a model ID.
type thinkingCase struct {
	model  string
	level  string  // expected thinkingLevel ("" = must be absent)
	budget float64 // expected thinkingBudget (ignored when !hasBudget)
	hasBud bool
	omit   bool // thinkingConfig must be absent entirely
}

var thinkingCases = []thinkingCase{
	{model: "", level: "LOW"}, // default (gemini-helium)
	{model: "gemini-helium", level: "LOW"},
	{model: "gemini-4-pro", level: "LOW"},
	{model: "gemini-4-flash-lite", level: "LOW"},
	{model: "gemini-3-pro-preview", level: "LOW"},
	{model: "gemini-3.1-flash", level: "LOW"},
	{model: "gemini-2.5-flash", budget: 0, hasBud: true},
	{model: "gemini-2.5-flash-lite", budget: 0, hasBud: true},
	{model: "gemini-2.5-pro", budget: 512, hasBud: true},
	{model: "gemini-2.0-flash", omit: true},
	{model: "gemini-1.5-pro", omit: true},
}

func assertThinkingConfig(t *testing.T, label string, body map[string]any, tc thinkingCase) {
	t.Helper()
	gen, _ := body["generationConfig"].(map[string]any)
	if got, _ := gen["maxOutputTokens"].(float64); got != 2048 {
		t.Errorf("%s: maxOutputTokens=%v want 2048", label, gen["maxOutputTokens"])
	}
	cfg, present := gen["thinkingConfig"].(map[string]any)
	if tc.omit {
		if _, raw := gen["thinkingConfig"]; raw {
			t.Errorf("%s: thinkingConfig=%v want omitted", label, gen["thinkingConfig"])
		}
		return
	}
	if !present {
		t.Fatalf("%s: thinkingConfig missing in %v", label, gen)
	}
	if tc.level != "" {
		if cfg["thinkingLevel"] != tc.level {
			t.Errorf("%s: thinkingLevel=%v want %q", label, cfg["thinkingLevel"], tc.level)
		}
		if _, bad := cfg["thinkingBudget"]; bad {
			t.Errorf("%s: thinkingBudget must not be sent with thinkingLevel (HTTP 400): %v", label, cfg)
		}
	}
	if tc.hasBud {
		got, ok := cfg["thinkingBudget"].(float64)
		if !ok || got != tc.budget {
			t.Errorf("%s: thinkingBudget=%v want %v", label, cfg["thinkingBudget"], tc.budget)
		}
		if _, bad := cfg["thinkingLevel"]; bad {
			t.Errorf("%s: thinkingLevel must not be sent to 2.5 models: %v", label, cfg)
		}
	}
}

// AC2 (#255): thinkingConfig is routed by model family on both Gemini API and Vertex AI.
func TestBuildGenerateContentBody_ThinkingConfigByModelFamily(t *testing.T) {
	t.Setenv("GEMINI_MODEL", "")
	req := model.QARequest{Question: "What changed?"}
	for _, tc := range thinkingCases {
		var gemBody, vxBody map[string]any
		gemSrv := captureGenerateServer(t, &gemBody)
		gem := qa.NewGeminiResponder(qa.GeminiConfig{APIKey: "test-api-key", Model: tc.model, BaseURL: gemSrv.URL})
		if _, err := gem.Ask(context.Background(), "prompt", req, sampleBundle()); err != nil {
			t.Fatalf("gemini %q Ask error: %v", tc.model, err)
		}
		assertThinkingConfig(t, "gemini "+tc.model, gemBody, tc)

		vxSrv := captureGenerateServer(t, &vxBody)
		tp := qa.NewVertexTokenProvider(qa.VertexTokenConfig{EnvToken: func() string { return "test-token-placeholder" }})
		vx := qa.NewVertexResponder(qa.VertexConfig{Project: "demo-proj", Model: tc.model, BaseURL: vxSrv.URL, TokenProvider: tp})
		if _, err := vx.Ask(context.Background(), "prompt", req, sampleBundle()); err != nil {
			t.Fatalf("vertex %q Ask error: %v", tc.model, err)
		}
		assertThinkingConfig(t, "vertex "+tc.model, vxBody, tc)
	}
}

// AC2 (#255): GEMINI_MODEL env override to legacy 2.5 falls back to thinkingBudget.
func TestBuildGenerateContentBody_EnvOverrideToLegacyModel(t *testing.T) {
	t.Setenv("GEMINI_MODEL", "gemini-2.5-pro")
	var body map[string]any
	srv := captureGenerateServer(t, &body)
	gem := qa.NewGeminiResponder(qa.GeminiConfig{APIKey: "test-api-key", BaseURL: srv.URL})
	if _, err := gem.Ask(context.Background(), "prompt", model.QARequest{Question: "q"}, sampleBundle()); err != nil {
		t.Fatalf("Ask error: %v", err)
	}
	assertThinkingConfig(t, "env gemini-2.5-pro", body, thinkingCase{budget: 512, hasBud: true})
}
