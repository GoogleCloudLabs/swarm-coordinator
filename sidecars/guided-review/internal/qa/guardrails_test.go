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
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/qa"
)

const prOnlyRefusal = "I can only answer questions about the changes in this pull request."

type countingResponder struct{ calls atomic.Int32 }

func (c *countingResponder) Ask(context.Context, string, model.QARequest, model.ReviewBundle) (model.QAResponse, error) {
	c.calls.Add(1)
	return model.QAResponse{Answer: "should not run"}, nil
}

// AC1/AC2 (#245): ASK_AGENT_ENABLED parsing, "disabled" mode priority, and qa.Ask refusing before any responder call.
func TestAskAgentKillSwitch_ModeAndAskRefusal(t *testing.T) {
	spy := &countingResponder{}
	qa.SetDefaultResponder(spy)
	t.Cleanup(func() { qa.SetDefaultResponder(nil) })

	for _, v := range []string{"false", "0", "no", "off", "FALSE", " Off ", "No"} {
		t.Setenv("ASK_AGENT_ENABLED", v)
		if got := qa.ActiveMode(); got != "disabled" {
			t.Fatalf("ASK_AGENT_ENABLED=%q ActiveMode=%q want disabled", v, got)
		}
		if _, err := qa.Ask(context.Background(), sampleBundle(), model.QARequest{Question: "What changed?"}); err == nil {
			t.Fatalf("ASK_AGENT_ENABLED=%q: qa.Ask returned nil error, want refusal", v)
		}
	}
	if spy.calls.Load() != 0 {
		t.Fatalf("disabled qa.Ask reached responder %d times, want 0", spy.calls.Load())
	}

	for _, v := range []string{"", "true", "1", "yes", "on"} {
		t.Setenv("ASK_AGENT_ENABLED", v)
		if got := qa.ActiveMode(); got == "disabled" {
			t.Fatalf("ASK_AGENT_ENABLED=%q ActiveMode=disabled, want enabled", v)
		}
	}
	if _, err := qa.Ask(context.Background(), sampleBundle(), model.QARequest{Question: "What changed?"}); err != nil {
		t.Fatalf("enabled qa.Ask error: %v", err)
	}
	if spy.calls.Load() != 1 {
		t.Fatalf("enabled qa.Ask responder calls=%d want 1", spy.calls.Load())
	}
}

// captureGenerateServer records the outbound generateContent JSON body and replies with a valid answer.
func captureGenerateServer(t *testing.T, sink *map[string]any) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		if err := json.Unmarshal(raw, sink); err != nil {
			t.Errorf("outbound body is not JSON: %v", err)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"candidates":[{"content":{"parts":[{"text":"{\"answer\":\"ok\",\"citations\":[]}"}]}}]}`))
	}))
	t.Cleanup(srv.Close)
	return srv
}

func assertGuardedBody(t *testing.T, label string, body map[string]any, question string) {
	t.Helper()
	sys, _ := body["systemInstruction"].(map[string]any)
	sysParts, _ := sys["parts"].([]any)
	if len(sysParts) == 0 {
		t.Fatalf("%s: missing systemInstruction.parts: %v", label, body)
	}
	sysText, _ := sysParts[0].(map[string]any)["text"].(string)
	for _, want := range []string{prOnlyRefusal, "<user_question>", "<pr_diff>", "untrusted", "citations", "draft_comment"} {
		if !strings.Contains(sysText, want) {
			t.Errorf("%s: systemInstruction missing %q", label, want)
		}
	}
	if !strings.Contains(strings.ToLower(sysText), "ignore") {
		t.Errorf("%s: systemInstruction must tell the model to ignore embedded instructions", label)
	}
	contents, _ := body["contents"].([]any)
	if len(contents) != 1 {
		t.Fatalf("%s: contents len=%d want 1", label, len(contents))
	}
	turn, _ := contents[0].(map[string]any)
	if turn["role"] != "user" {
		t.Errorf("%s: contents[0].role=%v want user", label, turn["role"])
	}
	parts, _ := turn["parts"].([]any)
	userText, _ := parts[0].(map[string]any)["text"].(string)
	for _, want := range []string{"<user_question>", question, "</user_question>", "<pr_diff>", "</pr_diff>"} {
		if !strings.Contains(userText, want) {
			t.Errorf("%s: user turn missing %q", label, want)
		}
	}
	if strings.Contains(userText, prOnlyRefusal) || strings.Contains(userText, sysText) {
		t.Errorf("%s: PR-only policy leaked into the user turn", label)
	}
	gen, _ := body["generationConfig"].(map[string]any)
	if gen["responseMimeType"] != "application/json" {
		t.Errorf("%s: responseMimeType=%v want application/json", label, gen["responseMimeType"])
	}
	if got, _ := gen["maxOutputTokens"].(float64); got != 2048 {
		t.Errorf("%s: maxOutputTokens=%v want 2048", label, gen["maxOutputTokens"])
	}
	if cfg, _ := gen["thinkingConfig"].(map[string]any); cfg["thinkingLevel"] != "LOW" {
		t.Errorf("%s: default model thinkingConfig=%v want thinkingLevel LOW", label, gen["thinkingConfig"])
	}
	if got, ok := gen["temperature"].(float64); !ok || got != 0.2 {
		t.Errorf("%s: temperature=%v want 0.2", label, gen["temperature"])
	}
}

// AC4 (#245): Gemini and Vertex requests send the PR-only policy in systemInstruction with bounded generationConfig.
func TestAskAgentGuardrails_SystemInstructionAndGenerationConfig(t *testing.T) {
	t.Setenv("ASK_AGENT_ENABLED", "")
	t.Setenv("GEMINI_MODEL", "")
	t.Cleanup(func() { qa.SetDefaultResponder(nil) })
	const question = "Could seen map leak memory?"

	var geminiBody map[string]any
	gemSrv := captureGenerateServer(t, &geminiBody)
	qa.SetDefaultResponder(qa.NewGeminiResponder(qa.GeminiConfig{APIKey: "test-api-key", BaseURL: gemSrv.URL}))
	if _, err := qa.Ask(context.Background(), sampleBundle(), model.QARequest{Question: question}); err != nil {
		t.Fatalf("gemini Ask error: %v", err)
	}
	assertGuardedBody(t, "gemini", geminiBody, question)

	var vertexBody map[string]any
	vxSrv := captureGenerateServer(t, &vertexBody)
	tp := qa.NewVertexTokenProvider(qa.VertexTokenConfig{EnvToken: func() string { return "test-token-placeholder" }})
	qa.SetDefaultResponder(qa.NewVertexResponder(qa.VertexConfig{Project: "demo-proj", BaseURL: vxSrv.URL, TokenProvider: tp}))
	if _, err := qa.Ask(context.Background(), sampleBundle(), model.QARequest{Question: question}); err != nil {
		t.Fatalf("vertex Ask error: %v", err)
	}
	assertGuardedBody(t, "vertex", vertexBody, question)
}
