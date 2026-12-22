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

package server_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/qa"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/registry"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/server"
)

func readQAMode(t *testing.T, mux http.Handler) string {
	t.Helper()
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/me", nil))
	var payload map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("decode /api/me: %v (body=%q)", err, rec.Body.String())
	}
	got, _ := payload["qa_mode"].(string)
	return got
}

// AC1/AC2 (#245): ASK_AGENT_ENABLED=false reports qa_mode "disabled" and 403s asks before any provider or responder call.
func TestAskAgentKillSwitch_MeAndAskRoute(t *testing.T) {
	spy := &spyQAResponder{response: model.QAResponse{Answer: "should not run"}}
	qa.SetDefaultResponder(spy)
	t.Cleanup(func() { qa.SetDefaultResponder(nil) })
	prov := &countingProvider{name: "killswitch-probe"}
	registry.RegisterProvider(prov)

	for _, mode := range []string{"local", "hosted"} {
		withSavedConfig(t, server.OAuthConfig{
			Mode: mode, ClientID: testClientID, ClientSecret: testClientSecret, SessionSecret: testSessionSecret,
		})
		mux := newTestMux(t)

		for _, off := range []string{"false", "0", "no", " Off "} {
			t.Setenv("ASK_AGENT_ENABLED", off)
			if got := readQAMode(t, mux); got != "disabled" {
				t.Fatalf("%s ASK_AGENT_ENABLED=%q: /api/me qa_mode=%q want disabled", mode, off, got)
			}
			bodies := []string{
				`{"provider":"killswitch-probe","repo":"acme/widget","ref":"1","question":"What changed?"}`,
				`{"repo":"acme/widget","ref":"1","question":"What changed?"}`,
				`{bad-json`,
			}
			for _, body := range bodies {
				rec := askWith(t, mux, body, nil)
				if rec.Code != http.StatusForbidden {
					t.Fatalf("%s ASK_AGENT_ENABLED=%q body=%s status=%d want 403", mode, off, body, rec.Code)
				}
				var errBody map[string]string
				_ = json.Unmarshal(rec.Body.Bytes(), &errBody)
				if errBody["error"] != "ask agent is disabled" {
					t.Fatalf("%s: error=%q want %q", mode, errBody["error"], "ask agent is disabled")
				}
			}
		}

		t.Setenv("ASK_AGENT_ENABLED", "true")
		if got := readQAMode(t, mux); got == "disabled" {
			t.Fatalf("%s: ASK_AGENT_ENABLED=true still reports disabled", mode)
		}
	}
	if prov.calls.Load() != 0 || spy.calls.Load() != 0 {
		t.Fatalf("disabled asks reached provider=%d responder=%d, want 0", prov.calls.Load(), spy.calls.Load())
	}
}

// AC6 (#245): questions over 2,000 characters return 400 before auth, provider, or responder; 2,000 is accepted.
func TestAskQuestionLengthCap(t *testing.T) {
	t.Setenv("ASK_AGENT_ENABLED", "")
	mux, gh := setupAllowEnv(t, nil)
	spy := &spyQAResponder{response: model.QAResponse{Answer: "ok"}}
	qa.SetDefaultResponder(spy)
	prov := &countingProvider{name: "length-cap-probe"}
	registry.RegisterProvider(prov)
	alice := mustLogin(t, mux, "code-rl-a")

	askQ := func(q string, cookie *http.Cookie) *httptest.ResponseRecorder {
		raw, _ := json.Marshal(map[string]string{"provider": "length-cap-probe", "repo": "acme/widget", "ref": "1", "question": q})
		return askWith(t, mux, string(raw), cookie)
	}
	ghBefore := gh.apiCalls.Load()
	for _, q := range []string{strings.Repeat("a", 2001), strings.Repeat("é", 2001), "  " + strings.Repeat("b", 2001) + "  "} {
		for _, cookie := range []*http.Cookie{nil, alice} {
			if rec := askQ(q, cookie); rec.Code != http.StatusBadRequest {
				t.Fatalf("len=%d cookie=%v status=%d want 400", len(q), cookie != nil, rec.Code)
			}
		}
	}
	if prov.calls.Load() != 0 || spy.calls.Load() != 0 || gh.apiCalls.Load() != ghBefore {
		t.Fatalf("oversized asks reached provider=%d responder=%d github=%d, want 0",
			prov.calls.Load(), spy.calls.Load(), gh.apiCalls.Load()-ghBefore)
	}

	for _, q := range []string{strings.Repeat("c", 2000), strings.Repeat("é", 2000), " " + strings.Repeat("d", 2000) + " "} {
		if rec := askQ(q, alice); rec.Code != http.StatusOK {
			t.Fatalf("2000-char question status=%d body=%q want 200", rec.Code, rec.Body.String())
		}
	}
	if spy.calls.Load() != 3 {
		t.Fatalf("responder calls=%d want 3 for accepted questions", spy.calls.Load())
	}
}
