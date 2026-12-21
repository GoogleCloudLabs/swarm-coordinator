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
	"context"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/qa"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/registry"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/server"
)

// countingProvider is a non-GitHub provider that records whether it was reached.
type countingProvider struct {
	name  string
	calls atomic.Int64
}

func (p *countingProvider) Name() string { return p.name }

func (p *countingProvider) GetBundle(context.Context, string, string, string) (model.ReviewBundle, error) {
	p.calls.Add(1)
	b := model.ReviewBundle{Source: p.name, Repo: "acme/widget"}
	return b, nil
}

func (p *countingProvider) SubmitDecision(context.Context, string, string, string, model.ReviewDecision) error {
	p.calls.Add(1)
	return nil
}

func askWith(t *testing.T, mux http.Handler, body string, cookie *http.Cookie) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/api/review/ask", strings.NewReader(body))
	if cookie != nil {
		req.AddCookie(cookie)
	}
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	return rec
}

const askBody = `{"provider":"github","repo":"acme/widget","ref":"1","question":"What changed?"}`

// AC5: hosted /api/review/ask demands a valid session for every non-local provider before any provider call.
func TestQAHosted_RequiresSessionForEveryProvider(t *testing.T) {
	mux, gh := setupAllowEnv(t, nil)
	spy := &spyQAResponder{response: model.QAResponse{Answer: "should not run"}}
	qa.SetDefaultResponder(spy)
	prov := &countingProvider{name: "hosted-ask-probe"}
	registry.RegisterProvider(prov)

	bodies := []string{
		askBody,
		`{"repo":"acme/widget","ref":"1","question":"What changed?"}`,
		`{"provider":"hosted-ask-probe","repo":"acme/widget","ref":"1","question":"What changed?"}`,
	}
	bad := &http.Cookie{Name: "guided_review_session", Value: "tampered-value-0001"}
	for _, body := range bodies {
		for _, cookie := range []*http.Cookie{nil, bad} {
			if rec := askWith(t, mux, body, cookie); rec.Code != http.StatusUnauthorized {
				t.Fatalf("body=%s cookie=%v status=%d, want 401", body, cookie != nil, rec.Code)
			}
		}
	}
	if prov.calls.Load() != 0 || gh.apiCalls.Load() != 0 || spy.calls.Load() != 0 {
		t.Fatalf("unauthenticated asks reached provider=%d github=%d model=%d, want 0", prov.calls.Load(), gh.apiCalls.Load(), spy.calls.Load())
	}

	alice := mustLogin(t, mux, "code-alice")
	if rec := askWith(t, mux, `{"provider":"hosted-ask-probe","repo":"acme/widget","ref":"1","question":"q"}`, alice); rec.Code != http.StatusOK {
		t.Fatalf("authenticated probe-provider ask status=%d body=%q, want 200", rec.Code, rec.Body.String())
	}
}

// AC6: per-user token bucket returns 429 with Retry-After once a user spends N asks.
func TestQAHosted_PerUserRateLimit(t *testing.T) {
	mux, gh := setupAllowEnv(t, func(c *server.OAuthConfig) { c.QARateLimitPerMin = 3 })
	spy := &spyQAResponder{response: model.QAResponse{Answer: "ok"}}
	qa.SetDefaultResponder(spy)
	alice := mustLogin(t, mux, "code-rl-a")
	bob := mustLogin(t, mux, "code-rl-b")

	for i := 1; i <= 3; i++ {
		if rec := askWith(t, mux, askBody, alice); rec.Code != http.StatusOK {
			t.Fatalf("ask %d status=%d body=%q, want 200", i, rec.Code, rec.Body.String())
		}
	}
	before := gh.apiCalls.Load()
	rec := askWith(t, mux, askBody, alice)
	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("ask 4 status=%d, want 429", rec.Code)
	}
	if secs, err := strconv.Atoi(rec.Header().Get("Retry-After")); err != nil || secs < 1 || secs > 60 {
		t.Fatalf("Retry-After = %q, want whole seconds in 1..60", rec.Header().Get("Retry-After"))
	}
	if gh.apiCalls.Load() != before || spy.calls.Load() != 3 {
		t.Fatalf("429 request reached github=%d model calls=%d, want no github call and 3 model calls", gh.apiCalls.Load()-before, spy.calls.Load())
	}
	aliceAgain := mustLogin(t, mux, "code-rl-a")
	if aliceAgain.Value == alice.Value {
		t.Fatalf("second login must mint a distinct session cookie")
	}
	if rec := askWith(t, mux, askBody, aliceAgain); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("same user with a fresh session status=%d, want 429 (bucket is per user, not per cookie)", rec.Code)
	}
	if rec := askWith(t, mux, askBody, bob); rec.Code != http.StatusOK {
		t.Fatalf("second user's first ask status=%d, want 200 (separate bucket)", rec.Code)
	}
	for i := 0; i < 3; i++ {
		if rec := askWith(t, mux, askBody, nil); rec.Code != http.StatusUnauthorized {
			t.Fatalf("unauthenticated ask status=%d, want 401 (never 429)", rec.Code)
		}
	}
}

// AC6: an unset QA_RATE_LIMIT_PER_MIN means 20 asks per minute.
func TestQAHosted_DefaultRateLimitIsTwenty(t *testing.T) {
	mux, _ := setupAllowEnv(t, nil)
	cookie := mustLogin(t, mux, "code-rl-default")
	for i := 1; i <= 20; i++ {
		if rec := askWith(t, mux, askBody, cookie); rec.Code != http.StatusOK {
			t.Fatalf("ask %d status=%d, want 200", i, rec.Code)
		}
	}
	if rec := askWith(t, mux, askBody, cookie); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("ask 21 status=%d, want 429", rec.Code)
	}
}
