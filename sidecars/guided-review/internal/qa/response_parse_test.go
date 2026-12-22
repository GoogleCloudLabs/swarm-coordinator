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
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/qa"
)

// part is one generateContent candidate part.
type part struct {
	Text    string `json:"text"`
	Thought bool   `json:"thought,omitempty"`
}

// askWithCandidate replies to both Gemini API and Vertex AI with a single candidate and returns both parsed results.
func askWithCandidate(t *testing.T, finishReason string, parts ...part) (gem, vx model.QAResponse, gemErr, vxErr error) {
	t.Helper()
	cand := map[string]any{"content": map[string]any{"role": "model", "parts": parts}}
	if finishReason != "" {
		cand["finishReason"] = finishReason
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"candidates": []any{cand}})
	}))
	t.Cleanup(srv.Close)
	req := model.QARequest{Question: "What changed in handler.go?"}
	g := qa.NewGeminiResponder(qa.GeminiConfig{APIKey: "test-api-key", BaseURL: srv.URL})
	gem, gemErr = g.Ask(context.Background(), "prompt", req, sampleBundle())
	tp := qa.NewVertexTokenProvider(qa.VertexTokenConfig{EnvToken: func() string { return "test-token-placeholder" }})
	v := qa.NewVertexResponder(qa.VertexConfig{Project: "demo-proj", BaseURL: srv.URL, TokenProvider: tp})
	vx, vxErr = v.Ask(context.Background(), "prompt", req, sampleBundle())
	return gem, vx, gemErr, vxErr
}

// assertNoRawJSON fails when a UI-facing answer leaks JSON syntax.
func assertNoRawJSON(t *testing.T, label, answer string) {
	t.Helper()
	for _, bad := range []string{"{", `"answer"`, "```", `\"`, `\n`} {
		if strings.Contains(answer, bad) {
			t.Errorf("%s: answer leaks raw JSON %q: %q", label, bad, answer)
		}
	}
}

// AC3 (#255): parts marked "thought": true never reach the answer.
func TestExtractGeminiText_DropsThoughtParts(t *testing.T) {
	gem, vx, gemErr, vxErr := askWithCandidate(t, "STOP",
		part{Text: "Thinking: the user wants {\"answer\": draft} about handler.go", Thought: true},
		part{Text: `{"answer":"HandleCharge rejects empty keys.","citations":[{"path":"internal/charge/handler.go","start_line":10,"end_line":15}]}`},
	)
	if gemErr != nil || vxErr != nil {
		t.Fatalf("unexpected errors: gemini=%v vertex=%v", gemErr, vxErr)
	}
	for label, r := range map[string]model.QAResponse{"gemini": gem, "vertex": vx} {
		if r.Answer != "HandleCharge rejects empty keys." {
			t.Errorf("%s: answer=%q want only the non-thought JSON answer", label, r.Answer)
		}
		if len(r.Citations) != 1 || r.Citations[0].Path != "internal/charge/handler.go" {
			t.Errorf("%s: citations=%+v", label, r.Citations)
		}
	}

	_, _, gemErr, vxErr = askWithCandidate(t, "STOP", part{Text: "only reasoning", Thought: true})
	if gemErr == nil || vxErr == nil {
		t.Errorf("thought-only candidate must be an empty-response error: gemini=%v vertex=%v", gemErr, vxErr)
	}
}

// AC3 (#255): MAX_TOKENS mid-JSON salvages the decoded answer with a cutoff note instead of raw JSON.
func TestAsk_MaxTokensTruncatedJSONSalvagesAnswer(t *testing.T) {
	truncated := "{ \"answer\": \"The `handler.go` change in internal/charge/handler.go:11-13 adds a \\\"key\\\" check\\nand a new `diff"
	gem, vx, gemErr, vxErr := askWithCandidate(t, "MAX_TOKENS", part{Text: truncated})
	if gemErr != nil || vxErr != nil {
		t.Fatalf("salvageable truncation must not error: gemini=%v vertex=%v", gemErr, vxErr)
	}
	for label, r := range map[string]model.QAResponse{"gemini": gem, "vertex": vx} {
		assertNoRawJSON(t, label, r.Answer)
		if !strings.Contains(r.Answer, "The `handler.go` change in internal/charge/handler.go:11-13 adds a \"key\" check") {
			t.Errorf("%s: answer=%q missing salvaged, decoded prose", label, r.Answer)
		}
		if !strings.Contains(strings.ToLower(r.Answer), "narrower question") {
			t.Errorf("%s: answer=%q missing cutoff note", label, r.Answer)
		}
		if len(r.Citations) != 1 || r.Citations[0] != (model.QACitation{Path: "internal/charge/handler.go", StartLine: 11, EndLine: 13}) {
			t.Errorf("%s: citations=%+v want inline citation from salvaged text", label, r.Citations)
		}
	}
}

// AC3 (#255): MAX_TOKENS before any answer text yields a clean narrower-question message, not raw JSON.
func TestAsk_MaxTokensWithNothingSalvageable(t *testing.T) {
	for _, raw := range []string{`{"answ`, `{ "answer": "`, "```json\n{\"citations\": [{\"path\": \"internal/ch"} {
		gem, vx, gemErr, vxErr := askWithCandidate(t, "MAX_TOKENS", part{Text: raw})
		if gemErr != nil || vxErr != nil {
			t.Fatalf("%q: want clean user message, got errors gemini=%v vertex=%v", raw, gemErr, vxErr)
		}
		for label, r := range map[string]model.QAResponse{"gemini": gem, "vertex": vx} {
			assertNoRawJSON(t, label+" "+raw, r.Answer)
			if !strings.Contains(strings.ToLower(r.Answer), "narrower question") {
				t.Errorf("%s %q: answer=%q want narrower-question message", label, raw, r.Answer)
			}
		}
	}
}

// AC3 (#255): truncated JSON never leaks syntax even without a finishReason.
func TestParseStructuredResponse_TruncatedJSONWithoutFinishReason(t *testing.T) {
	bundle := sampleBundle()
	cases := map[string]string{
		`{"answer": "Partial answer with a \"quoted\" word and \u00e9`: `Partial answer with a "quoted" word and é`,
		`{"answer":"Cut mid escape \u00`:                               "Cut mid escape",
		`{"answer":"Trailing backslash \`:                              "Trailing backslash",
		"```json\n{\"answer\": \"Fenced partial":                       "Fenced partial",
		`{"draft_comment":"x","answer":"Answer after other keys`:       "Answer after other keys",
	}
	for raw, want := range cases {
		r := qa.ParseStructuredResponse(raw, bundle)
		assertNoRawJSON(t, raw, r.Answer)
		if !strings.Contains(r.Answer, want) {
			t.Errorf("%q: answer=%q want it to contain %q", raw, r.Answer, want)
		}
	}
}

// AC3 (#255): plain prose still parses normally, including when the model hit MAX_TOKENS.
func TestAsk_PlainTextFallbackSurvivesMaxTokens(t *testing.T) {
	const prose = "The map grows forever at internal/charge/store.go:20-25."
	gem, vx, gemErr, vxErr := askWithCandidate(t, "MAX_TOKENS", part{Text: prose})
	if gemErr != nil || vxErr != nil {
		t.Fatalf("unexpected errors: gemini=%v vertex=%v", gemErr, vxErr)
	}
	for label, r := range map[string]model.QAResponse{"gemini": gem, "vertex": vx} {
		if !strings.HasPrefix(r.Answer, prose) {
			t.Errorf("%s: answer=%q want prose preserved", label, r.Answer)
		}
		if len(r.Citations) != 1 || r.Citations[0] != (model.QACitation{Path: "internal/charge/store.go", StartLine: 20, EndLine: 25}) {
			t.Errorf("%s: citations=%+v", label, r.Citations)
		}
	}
	gem, _, _, _ = askWithCandidate(t, "STOP", part{Text: prose})
	if gem.Answer != prose {
		t.Errorf("STOP plain answer=%q want exactly %q", gem.Answer, prose)
	}
}
