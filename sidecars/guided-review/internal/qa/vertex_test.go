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
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/qa"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/registry"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/server"
)

func TestResponderPrecedenceAndAPIMeQAMode(t *testing.T) {
	prevCfg := server.GetOAuthConfig()
	server.SetOAuthConfig(server.OAuthConfig{Mode: "local"})
	qa.SetDefaultResponder(nil)
	t.Cleanup(func() {
		server.SetOAuthConfig(prevCfg)
		qa.SetDefaultResponder(nil)
	})

	mux := http.NewServeMux()
	registry.MountRoutes(mux)

	readMeMode := func(t *testing.T) string {
		t.Helper()
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/me", nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("/api/me status=%d body=%s", rec.Code, rec.Body.String())
		}
		var payload map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
			t.Fatalf("decode /api/me: %v", err)
		}
		got, _ := payload["qa_mode"].(string)
		return got
	}

	// 1. Neither configured -> offline
	t.Setenv("GEMINI_API_KEY", "")
	t.Setenv("GOOGLE_GENAI_USE_VERTEXAI", "")
	t.Setenv("GOOGLE_CLOUD_PROJECT", "")
	if _, ok := qa.DefaultResponder().(qa.OfflineResponder); !ok {
		t.Fatalf("expected OfflineResponder, got %T", qa.DefaultResponder())
	}
	if got := readMeMode(t); got != "offline" {
		t.Fatalf("qa_mode=%q want offline", got)
	}

	// 2. GEMINI_API_KEY set with Vertex unset/false -> gemini
	t.Setenv("GEMINI_API_KEY", "test-api-key")
	t.Setenv("GOOGLE_GENAI_USE_VERTEXAI", "false")
	if _, ok := qa.DefaultResponder().(*qa.GeminiResponder); !ok {
		t.Fatalf("expected *qa.GeminiResponder, got %T", qa.DefaultResponder())
	}
	if got := readMeMode(t); got != "gemini" {
		t.Fatalf("qa_mode=%q want gemini", got)
	}

	// 3. Vertex AI enabled + project set takes precedence even when GEMINI_API_KEY is also set
	t.Setenv("GOOGLE_GENAI_USE_VERTEXAI", "true")
	t.Setenv("GOOGLE_CLOUD_PROJECT", "demo-proj")
	if _, ok := qa.DefaultResponder().(*qa.VertexResponder); !ok {
		t.Fatalf("expected *qa.VertexResponder, got %T", qa.DefaultResponder())
	}
	if got := readMeMode(t); got != "vertex" {
		t.Fatalf("qa_mode=%q want vertex", got)
	}

	// 4. GOOGLE_GENAI_USE_VERTEXAI=1 also selects VertexResponder
	t.Setenv("GOOGLE_GENAI_USE_VERTEXAI", "1")
	if _, ok := qa.DefaultResponder().(*qa.VertexResponder); !ok {
		t.Fatalf("expected *qa.VertexResponder for =1, got %T", qa.DefaultResponder())
	}
}

func TestVertexResponder_EndpointURLsAuthRetryAndRedaction(t *testing.T) {
	t.Setenv("GEMINI_MODEL", "")
	t.Setenv("GOOGLE_CLOUD_LOCATION", "")
	t.Setenv("VERTEX_API_BASE", "")

	regional := qa.NewVertexResponder(qa.VertexConfig{Project: "my-proj", Location: "us-central1", Model: "gemini-2.5-flash"})
	wantRegional := "https://us-central1-aiplatform.googleapis.com/v1/projects/my-proj/locations/us-central1/publishers/google/models/gemini-2.5-flash:generateContent"
	if got := regional.EndpointURL(); got != wantRegional {
		t.Fatalf("regional URL=%q want %q", got, wantRegional)
	}

	global := qa.NewVertexResponder(qa.VertexConfig{Project: "my-proj", Location: "global", Model: "gemini-2.5-flash"})
	wantGlobal := "https://aiplatform.googleapis.com/v1/projects/my-proj/locations/global/publishers/google/models/gemini-2.5-flash:generateContent"
	if got := global.EndpointURL(); got != wantGlobal {
		t.Fatalf("global URL=%q want %q", got, wantGlobal)
	}

	defaults := qa.NewVertexResponder(qa.VertexConfig{Project: "my-proj"})
	wantDefault := "https://aiplatform.googleapis.com/v1/projects/my-proj/locations/global/publishers/google/models/gemini-helium:generateContent"
	if got := defaults.EndpointURL(); got != wantDefault {
		t.Fatalf("default URL=%q want %q", got, wantDefault)
	}

	// Live mock server: first call returns 401 with stale token, second call succeeds with refreshed token.
	const staleTok = "stale-vertex-token-secret"
	const freshTok = "fresh-vertex-token-secret"
	var tokenIdx atomic.Int32
	var gotPath string
	var gotAuth []string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		auth := r.Header.Get("Authorization")
		gotAuth = append(gotAuth, auth)
		if auth == "Bearer "+staleTok {
			http.Error(w, "expired token: "+staleTok, http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"candidates": []map[string]any{{
				"content": map[string]any{
					"parts": []map[string]any{{
						"text": `{"answer":"Vertex verified handler.go.","citations":[{"path":"internal/charge/handler.go","start_line":10,"end_line":14}],"draft_comment":"Looks good."}`,
					}},
				},
			}},
		})
	}))
	defer srv.Close()

	tp := qa.NewVertexTokenProvider(qa.VertexTokenConfig{
		EnvToken: func() string { return "" },
		IsHosted: func() bool { return false },
		RunGcloud: func(_ context.Context, _ ...string) ([]byte, error) {
			if tokenIdx.Add(1) == 1 {
				return []byte(staleTok + "\n"), nil
			}
			return []byte(freshTok + "\n"), nil
		},
	})

	vr := qa.NewVertexResponder(qa.VertexConfig{
		Project:       "my-proj",
		Location:      "us-central1",
		Model:         "gemini-2.5-flash",
		BaseURL:       srv.URL,
		TokenProvider: tp,
	})
	resp, err := vr.Ask(context.Background(), "prompt", model.QARequest{Question: "Check handler"}, sampleBundle())
	if err != nil {
		t.Fatalf("VertexResponder.Ask error: %v", err)
	}
	if gotPath != "/v1/projects/my-proj/locations/us-central1/publishers/google/models/gemini-2.5-flash:generateContent" {
		t.Fatalf("unexpected vertex path: %q", gotPath)
	}
	if len(gotAuth) != 2 || gotAuth[0] != "Bearer "+staleTok || gotAuth[1] != "Bearer "+freshTok {
		t.Fatalf("unexpected Authorization sequence: %v", gotAuth)
	}
	if resp.Answer != "Vertex verified handler.go." || len(resp.Citations) != 1 || resp.DraftComment != "Looks good." {
		t.Fatalf("unexpected parsed response: %+v", resp)
	}

	// Error redaction: Bearer token must never appear in returned error.
	errSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "bad bearer "+freshTok, http.StatusForbidden)
	}))
	defer errSrv.Close()
	errVR := qa.NewVertexResponder(qa.VertexConfig{
		Project:       "my-proj",
		BaseURL:       errSrv.URL,
		TokenProvider: qa.NewVertexTokenProvider(qa.VertexTokenConfig{EnvToken: func() string { return freshTok }}),
	})
	_, err = errVR.Ask(context.Background(), "prompt", model.QARequest{Question: "hi"}, sampleBundle())
	if err == nil || !strings.Contains(err.Error(), "403") {
		t.Fatalf("expected 403 error, got %v", err)
	}
	if strings.Contains(err.Error(), freshTok) {
		t.Fatalf("error leaked Bearer token: %v", err)
	}
}

func TestVertexTokenProvider_HostedMetadataCacheAndLocalGcloudFallback(t *testing.T) {
	// 1. Hosted mode: uses metadata server with Metadata-Flavor: Google, caches until 60s before expiry, NEVER calls gcloud.
	var metaHits, gcloudHits atomic.Int32
	var gotFlavor string
	metaSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := metaHits.Add(1)
		gotFlavor = r.Header.Get("Metadata-Flavor")
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"access_token": "meta-tok-" + string(rune('0'+n)),
			"expires_in":   120,
		})
	}))
	defer metaSrv.Close()

	now := time.Date(2026, 12, 22, 0, 0, 0, 0, time.UTC)
	hosted := qa.NewVertexTokenProvider(qa.VertexTokenConfig{
		EnvToken:    func() string { return "" },
		MetadataURL: metaSrv.URL,
		IsHosted:    func() bool { return true },
		RunGcloud: func(_ context.Context, _ ...string) ([]byte, error) {
			gcloudHits.Add(1)
			return []byte("should-not-run"), nil
		},
		Now: func() time.Time { return now },
	})

	tok1, err := hosted.Token(context.Background())
	if err != nil || tok1 != "meta-tok-1" || gotFlavor != "Google" {
		t.Fatalf("first hosted token=(%q,%v) flavor=%q", tok1, err, gotFlavor)
	}
	// Still >60s before expiry -> cached
	now = now.Add(30 * time.Second)
	tok2, err := hosted.Token(context.Background())
	if err != nil || tok2 != "meta-tok-1" || metaHits.Load() != 1 {
		t.Fatalf("expected cached token; tok2=%q err=%v hits=%d", tok2, err, metaHits.Load())
	}
	// Within 60s of expiry -> refreshes
	now = now.Add(35 * time.Second)
	tok3, err := hosted.Token(context.Background())
	if err != nil || tok3 != "meta-tok-2" || metaHits.Load() != 2 {
		t.Fatalf("expected refreshed token; tok3=%q err=%v hits=%d", tok3, err, metaHits.Load())
	}
	if gcloudHits.Load() != 0 {
		t.Fatalf("gcloud must NEVER run in hosted mode; hits=%d", gcloudHits.Load())
	}

	// 2. Local mode: falls back from ADC gcloud to user gcloud, caches result.
	var cmds []string
	local := qa.NewVertexTokenProvider(qa.VertexTokenConfig{
		EnvToken: func() string { return "" },
		IsHosted: func() bool { return false },
		RunGcloud: func(_ context.Context, args ...string) ([]byte, error) {
			cmds = append(cmds, strings.Join(args, " "))
			if len(cmds) == 1 {
				return nil, errors.New("no adc")
			}
			return []byte("gcloud-user-tok\n"), nil
		},
		Now: func() time.Time { return now },
	})
	ltok, err := local.Token(context.Background())
	if err != nil || ltok != "gcloud-user-tok" {
		t.Fatalf("local token=(%q,%v)", ltok, err)
	}
	if len(cmds) != 2 || cmds[0] != "auth application-default print-access-token" || cmds[1] != "auth print-access-token" {
		t.Fatalf("unexpected gcloud fallback commands: %v", cmds)
	}
	// Cached on second call
	ltok2, err := local.Token(context.Background())
	if err != nil || ltok2 != "gcloud-user-tok" || len(cmds) != 2 {
		t.Fatalf("expected cached local token; tok=%q err=%v cmds=%v", ltok2, err, cmds)
	}
}

func TestPrioritizeFiles_BoostsNamedFilePathOrUniqueBasename(t *testing.T) {
	bundle := model.ReviewBundle{
		Title: "OAuth crypto update",
		Files: []model.FileEntry{
			{Path: "internal/core/must.go", Tier: model.TierMustRead, Patch: "@@ -1,1 +1,2 @@\n+mustSentinel := 1"},
			{Path: "internal/server/oauth_crypto.go", Tier: model.TierSkim, Patch: "@@ -15,2 +15,4 @@\n+oauthCryptoSentinel := 2"},
			{Path: "pkg/a/util.go", Tier: model.TierSkim, Patch: "@@ -1,1 +1,2 @@\n+utilA := 1"},
			{Path: "pkg/b/util.go", Tier: model.TierSkim, Patch: "@@ -1,1 +1,2 @@\n+utilB := 2"},
		},
	}

	// Naming unique basename oauth_crypto.go boosts it ahead of unrelated focus_path and Must Read.
	req := model.QARequest{
		Question:  "How does oauth_crypto.go seal cookies?",
		FocusPath: "internal/core/must.go",
	}
	prompt := qa.BuildPrompt(bundle, req)
	cryptoIdx := strings.Index(prompt, "oauthCryptoSentinel := 2")
	mustIdx := strings.Index(prompt, "mustSentinel := 1")
	if cryptoIdx < 0 || mustIdx < 0 || cryptoIdx >= mustIdx {
		t.Fatalf("expected oauth_crypto.go before unrelated focus_path; cryptoIdx=%d mustIdx=%d", cryptoIdx, mustIdx)
	}

	offlineResp, err := (qa.OfflineResponder{}).Ask(context.Background(), prompt, req, bundle)
	if err != nil {
		t.Fatalf("OfflineResponder.Ask error: %v", err)
	}
	if !strings.Contains(offlineResp.Answer, "internal/server/oauth_crypto.go") {
		t.Fatalf("offline answer should pick oauth_crypto.go; got %q", offlineResp.Answer)
	}
	if len(offlineResp.Citations) == 0 || offlineResp.Citations[0].Path != "internal/server/oauth_crypto.go" {
		t.Fatalf("offline citation should point to oauth_crypto.go; got %+v", offlineResp.Citations)
	}

	// Duplicate basename util.go does NOT boost ahead of focus_path, whereas full path pkg/b/util.go does.
	dupReq := model.QARequest{Question: "Check util.go", FocusPath: "internal/core/must.go"}
	dupResp, _ := (qa.OfflineResponder{}).Ask(context.Background(), "", dupReq, bundle)
	if !strings.Contains(dupResp.Answer, "internal/core/must.go") {
		t.Fatalf("duplicate basename should not override focus_path; got %q", dupResp.Answer)
	}
	fullReq := model.QARequest{Question: "Check pkg/b/util.go please", FocusPath: "internal/core/must.go"}
	fullResp, _ := (qa.OfflineResponder{}).Ask(context.Background(), "", fullReq, bundle)
	if !strings.Contains(fullResp.Answer, "pkg/b/util.go") {
		t.Fatalf("full path match should boost pkg/b/util.go; got %q", fullResp.Answer)
	}
}
