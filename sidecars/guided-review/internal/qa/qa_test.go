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
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
	_ "github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/providers"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/qa"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/registry"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/server"
)

func sampleBundle() model.ReviewBundle {
	return model.ReviewBundle{
		SchemaVersion: "1.0",
		Source:        "github",
		Repo:          "acme/payments",
		PRNumber:      42,
		BaseRef:       "main",
		HeadRef:       "feat/idempotency",
		Title:         "Enforce idempotency keys on charge endpoint",
		Summary:       "Adds idempotency key validation and dedup storage for charge requests.",
		FocusGuide:    []string{"Verify lock scope in internal/charge/handler.go"},
		Files: []model.FileEntry{
			{
				Path:   "styles/checkout.css",
				Status: "modified",
				Tier:   model.TierStyles,
				Patch:  "@@ -1,3 +1,4 @@\n .btn { color: red; }\n+.btn-disabled { opacity: 0.5; }",
			},
			{
				Path:   "internal/charge/handler.go",
				Status: "modified",
				Tier:   model.TierMustRead,
				Patch:  "@@ -10,6 +10,12 @@ func HandleCharge(req Request) error {\n+\tif req.IdempotencyKey == \"\" {\n+\t\treturn ErrMissingKey\n+\t}\n \treturn process(req)\n }",
			},
			{
				Path:   "internal/charge/store.go",
				Status: "modified",
				Tier:   model.TierSkim,
				Patch:  "@@ -20,4 +20,9 @@ func SaveKey(k string) error {\n+\tmu.Lock()\n+\tdefer mu.Unlock()\n+\tseen[k] = true\n \treturn nil\n }",
			},
		},
		Findings: []model.ReviewFinding{
			{
				Severity: "warning",
				Title:    "Unbounded map growth",
				Detail:   "seen map never evicts old idempotency keys",
				File:     "internal/charge/store.go",
			},
		},
	}
}

func TestBuildPrompt_IncludesSummaryFocusSelectionAndInstructions(t *testing.T) {
	bundle := sampleBundle()
	req := model.QARequest{
		Question:  "Could seen map leak memory?",
		FocusPath: "internal/charge/store.go",
		Selection: "seen[k] = true",
	}

	prompt := qa.BuildPrompt(bundle, req)
	if len(prompt) == 0 {
		t.Fatalf("BuildPrompt returned empty string")
	}
	if len(prompt) > qa.DefaultMaxPromptBytes {
		t.Fatalf("prompt length %d exceeds DefaultMaxPromptBytes (%d)", len(prompt), qa.DefaultMaxPromptBytes)
	}
	for _, want := range []string{
		"Adds idempotency key validation",
		"Could seen map leak memory?",
		"internal/charge/store.go",
		"seen[k] = true",
		"path:start-end",
		"draft_comment",
	} {
		if !strings.Contains(prompt, want) {
			t.Errorf("prompt missing expected content %q", want)
		}
	}
}

func TestBuildPrompt_PrioritizesFocusPathThenMustReadAndBoundsSize(t *testing.T) {
	hugePatch := "@@ -1,2 +1,100 @@\n" + strings.Repeat("+line of diff content here\n", 1500)
	bundle := model.ReviewBundle{
		Repo:    "acme/huge",
		Title:   "Large PR",
		Summary: strings.Repeat("Summary text. ", 200),
		Files: []model.FileEntry{
			{Path: "styles/a.css", Tier: model.TierStyles, Patch: "@@ -1,2 +1,100 @@\n+stylesPatchSentinel := true\n" + hugePatch},
			{Path: "internal/core/must.go", Tier: model.TierMustRead, Patch: "@@ -1,2 +1,5 @@\n+mustReadSentinel := true\n"},
			{Path: "internal/focus/target.go", Tier: model.TierSkim, Patch: "@@ -5,2 +5,6 @@\n+focusPatchUniqueSentinel := true\n"},
			{Path: "internal/other/huge.go", Tier: model.TierSkim, Patch: hugePatch},
		},
	}
	req := model.QARequest{
		Question:  "What does this target handler do?",
		FocusPath: "internal/focus/target.go",
		Selection: "selectedSnippetOnly := 123",
	}

	prompt := qa.BuildPrompt(bundle, req)
	if len(prompt) > qa.DefaultMaxPromptBytes {
		t.Fatalf("BuildPrompt exceeded %d bytes: got %d", qa.DefaultMaxPromptBytes, len(prompt))
	}

	focusIdx := strings.Index(prompt, "internal/focus/target.go")
	mustIdx := strings.Index(prompt, "internal/core/must.go")
	if focusIdx < 0 || mustIdx < 0 {
		t.Fatalf("expected both focus and must_read files in prompt; focusIdx=%d mustIdx=%d", focusIdx, mustIdx)
	}
	// Focus file patch sentinel (absent from req.Selection/req.Question) must precede must_read patch sentinel.
	focusPatchIdx := strings.Index(prompt, "focusPatchUniqueSentinel := true")
	mustPatchIdx := strings.Index(prompt, "mustReadSentinel := true")
	if focusPatchIdx < 0 || mustPatchIdx < 0 || focusPatchIdx >= mustPatchIdx {
		t.Fatalf("expected focus patch before must_read patch; focusPatchIdx=%d mustPatchIdx=%d", focusPatchIdx, mustPatchIdx)
	}
	if stylesPatchIdx := strings.Index(prompt, "stylesPatchSentinel := true"); stylesPatchIdx >= 0 && mustPatchIdx >= stylesPatchIdx {
		t.Fatalf("expected must_read patch before styles patch; mustPatchIdx=%d stylesPatchIdx=%d", mustPatchIdx, stylesPatchIdx)
	}

	const smallLimit = 1200
	smallPrompt := qa.BuildPromptWithLimit(bundle, req, smallLimit)
	if len(smallPrompt) == 0 || len(smallPrompt) > smallLimit {
		t.Fatalf("BuildPromptWithLimit(%d) returned len=%d", smallLimit, len(smallPrompt))
	}
	if !strings.Contains(smallPrompt, "What does this target handler do?") {
		t.Errorf("bounded prompt dropped user question")
	}
}

func TestParseCitations_RangesSingleLinesDedupAndBundleFilter(t *testing.T) {
	bundle := sampleBundle()
	text := "Check internal/charge/handler.go:10-16 and internal/charge/store.go:22. " +
		"Also internal/charge/handler.go:10-16 again, plus nonexistent/file.go:1-5."

	got := qa.ParseCitations(text, bundle)
	want := []model.QACitation{
		{Path: "internal/charge/handler.go", StartLine: 10, EndLine: 16},
		{Path: "internal/charge/store.go", StartLine: 22, EndLine: 22},
	}
	if len(got) != len(want) {
		t.Fatalf("ParseCitations len=%d want %d; got=%+v", len(got), len(want), got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("citation[%d]=%+v want %+v", i, got[i], want[i])
		}
	}

	// Empty bundle.Files must retain valid parsed citations instead of filtering them out.
	unfiltered := qa.ParseCitations("See any/file.go:3-5 for details.", model.ReviewBundle{})
	wantUnfiltered := []model.QACitation{{Path: "any/file.go", StartLine: 3, EndLine: 5}}
	if len(unfiltered) != 1 || unfiltered[0] != wantUnfiltered[0] {
		t.Fatalf("empty-bundle ParseCitations=%+v want %+v", unfiltered, wantUnfiltered)
	}
}

func TestParseStructuredResponse_JSONFencedAndPlainTextFallback(t *testing.T) {
	bundle := sampleBundle()

	fenced := "```json\n" + `{
  "answer": "Validation rejects empty keys in internal/charge/handler.go:11-13.",
  "citations": [
    {"path": "internal/charge/handler.go", "start_line": 11, "end_line": 13},
    {"path": "hallucinated/path.go", "start_line": 1, "end_line": 2}
  ],
  "draft_comment": "Please add a unit test covering empty idempotency keys."
}` + "\n```"

	resp := qa.ParseStructuredResponse(fenced, bundle)
	if !strings.Contains(resp.Answer, "Validation rejects empty keys") {
		t.Errorf("unexpected answer: %q", resp.Answer)
	}
	if resp.DraftComment != "Please add a unit test covering empty idempotency keys." {
		t.Errorf("unexpected draft_comment: %q", resp.DraftComment)
	}
	if len(resp.Citations) != 1 || resp.Citations[0] != (model.QACitation{Path: "internal/charge/handler.go", StartLine: 11, EndLine: 13}) {
		t.Errorf("expected filtered citation list, got %+v", resp.Citations)
	}

	plain := "The map grows forever at internal/charge/store.go:20-25."
	plainResp := qa.ParseStructuredResponse(plain, bundle)
	if plainResp.Answer != plain {
		t.Errorf("plain answer=%q want %q", plainResp.Answer, plain)
	}
	if len(plainResp.Citations) != 1 || plainResp.Citations[0] != (model.QACitation{Path: "internal/charge/store.go", StartLine: 20, EndLine: 25}) {
		t.Errorf("plain citations=%+v", plainResp.Citations)
	}
}

func TestGeminiResponder_MockHTTPHeaderAndStructuredDecode(t *testing.T) {
	t.Setenv("GEMINI_MODEL", "")
	const apiKey = "test-gemini-key-0001"
	var gotMethod, gotPath, gotQuery, gotHeaderKey, gotBody string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotMethod = r.Method
		gotPath = r.URL.Path
		gotQuery = r.URL.RawQuery
		gotHeaderKey = r.Header.Get("x-goog-api-key")
		var buf bytes.Buffer
		_, _ = buf.ReadFrom(r.Body)
		gotBody = buf.String()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"candidates": []map[string]any{
				{
					"content": map[string]any{
						"parts": []map[string]any{
							{
								"text": `{"answer":"HandleCharge enforces non-empty idempotency keys.","citations":[{"path":"internal/charge/handler.go","start_line":10,"end_line":15}],"draft_comment":"Consider bounding key length as well."}`,
							},
						},
					},
				},
			},
		})
	}))
	defer srv.Close()

	respClient := qa.NewGeminiResponder(qa.GeminiConfig{
		APIKey:  apiKey,
		BaseURL: srv.URL,
	})
	bundle := sampleBundle()
	req := model.QARequest{Question: "Does HandleCharge check empty keys?", FocusPath: "internal/charge/handler.go"}

	got, err := respClient.Ask(context.Background(), qa.BuildPrompt(bundle, req), req, bundle)
	if err != nil {
		t.Fatalf("GeminiResponder.Ask error: %v", err)
	}
	if gotMethod != http.MethodPost {
		t.Errorf("request method=%q want POST", gotMethod)
	}
	const wantPath = "/v1beta/models/gemini-2.5-flash:generateContent"
	if gotPath != wantPath {
		t.Errorf("request path=%q want %q", gotPath, wantPath)
	}
	if !strings.Contains(gotBody, "Does HandleCharge check empty keys?") {
		t.Errorf("request body missing prompt/question text: %q", gotBody)
	}
	if strings.Contains(gotQuery, apiKey) {
		t.Errorf("API key must NOT be sent in URL query: %q", gotQuery)
	}
	if gotHeaderKey != apiKey {
		t.Errorf("x-goog-api-key header=%q want %q", gotHeaderKey, apiKey)
	}
	if got.Answer != "HandleCharge enforces non-empty idempotency keys." {
		t.Errorf("answer=%q", got.Answer)
	}
	if len(got.Citations) != 1 || got.Citations[0].Path != "internal/charge/handler.go" || got.Citations[0].StartLine != 10 || got.Citations[0].EndLine != 15 {
		t.Errorf("citations=%+v", got.Citations)
	}
	if got.DraftComment != "Consider bounding key length as well." {
		t.Errorf("draft_comment=%q", got.DraftComment)
	}

	// GEMINI_MODEL env var must be respected when GeminiConfig.Model is empty.
	t.Setenv("GEMINI_MODEL", "gemini-2.5-pro")
	envClient := qa.NewGeminiResponder(qa.GeminiConfig{APIKey: apiKey, BaseURL: srv.URL})
	if _, err := envClient.Ask(context.Background(), "env-model-prompt", req, bundle); err != nil {
		t.Fatalf("env GEMINI_MODEL Ask error: %v", err)
	}
	if gotPath != "/v1beta/models/gemini-2.5-pro:generateContent" {
		t.Errorf("env GEMINI_MODEL path=%q want /v1beta/models/gemini-2.5-pro:generateContent", gotPath)
	}
}

func TestGeminiResponder_RedactsAPIKeyOnHTTPError(t *testing.T) {
	const apiKey = "test-gemini-secret-9999"
	var hits atomic.Int32
	var gotPath string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		gotPath = r.URL.Path
		http.Error(w, "invalid api key: "+apiKey, http.StatusUnauthorized)
	}))
	defer srv.Close()

	respClient := qa.NewGeminiResponder(qa.GeminiConfig{
		APIKey:  apiKey,
		Model:   "gemini-2.5-pro",
		BaseURL: srv.URL,
	})
	_, err := respClient.Ask(context.Background(), "prompt", model.QARequest{Question: "hi"}, sampleBundle())
	if hits.Load() != 1 {
		t.Fatalf("expected 1 HTTP call to mock Gemini server, got %d", hits.Load())
	}
	if gotPath != "/v1beta/models/gemini-2.5-pro:generateContent" {
		t.Errorf("explicit GeminiConfig.Model path=%q want /v1beta/models/gemini-2.5-pro:generateContent", gotPath)
	}
	if err == nil {
		t.Fatalf("expected error on 401 response")
	}
	if !strings.Contains(err.Error(), "401") {
		t.Errorf("expected HTTP status 401 in error, got %v", err)
	}
	if strings.Contains(err.Error(), apiKey) {
		t.Fatalf("error leaked API key: %v", err)
	}
}

func TestOfflineResponder_DeterministicGroundedResponse(t *testing.T) {
	bundle := sampleBundle()
	req := model.QARequest{
		Question:  "What changed in store.go?",
		FocusPath: "internal/charge/store.go",
	}

	r := qa.OfflineResponder{}
	first, err := r.Ask(context.Background(), qa.BuildPrompt(bundle, req), req, bundle)
	if err != nil {
		t.Fatalf("OfflineResponder.Ask error: %v", err)
	}
	second, err := r.Ask(context.Background(), qa.BuildPrompt(bundle, req), req, bundle)
	if err != nil {
		t.Fatalf("OfflineResponder.Ask second call error: %v", err)
	}
	if first.Answer == "" || first.Answer != second.Answer {
		t.Fatalf("expected non-empty deterministic answer; first=%q second=%q", first.Answer, second.Answer)
	}
	if !strings.Contains(first.Answer, "internal/charge/store.go") {
		t.Errorf("offline answer should reference focused path; got %q", first.Answer)
	}
	if len(first.Citations) == 0 || first.Citations[0].Path != "internal/charge/store.go" || first.Citations[0].StartLine != 20 {
		t.Errorf("expected patch-derived citation for internal/charge/store.go starting at line 20, got %+v", first.Citations)
	}
	if first.DraftComment == "" {
		t.Errorf("expected non-empty draft_comment from offline responder")
	}
}

type stubResponder struct {
	calls atomic.Int32
	resp  model.QAResponse
}

func (s *stubResponder) Ask(_ context.Context, _ string, _ model.QARequest, _ model.ReviewBundle) (model.QAResponse, error) {
	s.calls.Add(1)
	return s.resp, nil
}

func TestAsk_DefaultResponderEnvAndConcurrentRace(t *testing.T) {
	t.Setenv("GEMINI_API_KEY", "")
	qa.SetDefaultResponder(nil)
	t.Cleanup(func() { qa.SetDefaultResponder(nil) })

	if _, ok := qa.DefaultResponder().(qa.OfflineResponder); !ok {
		t.Fatalf("expected OfflineResponder when GEMINI_API_KEY is empty, got %T", qa.DefaultResponder())
	}

	bundle := sampleBundle()
	if _, err := qa.Ask(context.Background(), bundle, model.QARequest{Question: "   "}); err == nil {
		t.Fatalf("expected error for blank question")
	}

	// Offline Ask must succeed with grounded answer when GEMINI_API_KEY is empty.
	offlineResp, err := qa.Ask(context.Background(), bundle, model.QARequest{Question: "What changed?", FocusPath: "internal/charge/handler.go"})
	if err != nil {
		t.Fatalf("offline qa.Ask error: %v", err)
	}
	if offlineResp.Answer == "" {
		t.Fatalf("expected non-empty offline answer")
	}

	// Custom override via SetDefaultResponder must be invoked by qa.Ask.
	stub := &stubResponder{resp: model.QAResponse{Answer: "stubbed-answer"}}
	qa.SetDefaultResponder(stub)
	got, err := qa.Ask(context.Background(), bundle, model.QARequest{Question: "Is this safe?"})
	if err != nil {
		t.Fatalf("stubbed qa.Ask error: %v", err)
	}
	if got.Answer != "stubbed-answer" || stub.calls.Load() != 1 {
		t.Fatalf("expected stubbed responder call; got=%+v calls=%d", got, stub.calls.Load())
	}

	// Setting GEMINI_API_KEY selects *qa.GeminiResponder when no override is active.
	qa.SetDefaultResponder(nil)
	t.Setenv("GEMINI_API_KEY", "test-gemini-key-0002")
	if _, ok := qa.DefaultResponder().(*qa.GeminiResponder); !ok {
		t.Fatalf("expected *qa.GeminiResponder when GEMINI_API_KEY is set, got %T", qa.DefaultResponder())
	}
	t.Setenv("GEMINI_API_KEY", "")

	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			if i%2 == 0 {
				qa.SetDefaultResponder(stub)
			} else {
				qa.SetDefaultResponder(nil)
			}
			resp, askErr := qa.Ask(context.Background(), bundle, model.QARequest{Question: "Is this safe?"})
			if askErr != nil || resp.Answer == "" {
				t.Errorf("concurrent qa.Ask failed: resp=%+v err=%v", resp, askErr)
			}
		}(i)
	}
	wg.Wait()
}

func TestAskRoute_PermissionGateRejectsUnauthorizedBeforeResponder(t *testing.T) {
	prevCfg := server.GetOAuthConfig()
	server.SetOAuthConfig(server.OAuthConfig{
		Mode:          "hosted",
		ClientID:      "test-client-id-0001",
		ClientSecret:  "test-client-secret-0001",
		SessionSecret: "test-session-secret-0001",
	})
	t.Cleanup(func() {
		server.SetOAuthConfig(prevCfg)
		qa.SetDefaultResponder(nil)
	})

	spy := &stubResponder{resp: model.QAResponse{Answer: "should never be returned"}}
	qa.SetDefaultResponder(spy)

	mux := http.NewServeMux()
	registry.MountRoutes(mux)

	// 1. Unauthenticated caller asking about a private GitHub PR -> 401, Responder never invoked.
	body := bytes.NewBufferString(`{"provider":"github","repo":"acme/private-repo","ref":"99","question":"Summarize secrets?"}`)
	req := httptest.NewRequest(http.MethodPost, "/api/review/ask", body)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated github ask status=%d want 401; body=%q", rec.Code, rec.Body.String())
	}

	// 2. Hosted mode caller attempting provider="local" -> 403, Responder never invoked.
	localBody := bytes.NewBufferString(`{"provider":"local","repo":".","ref":"HEAD","question":"Read local repo?"}`)
	localReq := httptest.NewRequest(http.MethodPost, "/api/review/ask", localBody)
	localRec := httptest.NewRecorder()
	mux.ServeHTTP(localRec, localReq)
	if localRec.Code != http.StatusForbidden {
		t.Fatalf("hosted local ask status=%d want 403; body=%q", localRec.Code, localRec.Body.String())
	}

	if spy.calls.Load() != 0 {
		t.Fatalf("Responder was invoked %d times despite failed permission gate", spy.calls.Load())
	}
}
