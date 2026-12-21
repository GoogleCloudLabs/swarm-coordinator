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

package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/providers"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/registry"
)

// refillProbe answers every bundle request with 404 so a non-429 status proves a token was spent.
type refillProbe struct{}

func (refillProbe) Name() string { return "refill-probe" }

func (refillProbe) GetBundle(context.Context, string, string, string) (model.ReviewBundle, error) {
	return model.ReviewBundle{}, &providers.HTTPError{StatusCode: http.StatusNotFound, Message: "probe"}
}

func (refillProbe) SubmitDecision(context.Context, string, string, string, model.ReviewDecision) error {
	return nil
}

// refillRun keeps each run's login unique so go test -count=N starts with a full bucket.
var refillRun atomic.Int64

type fakeClock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	c.now = c.now.Add(d)
	c.mu.Unlock()
}

// loginThroughOAuth signs in through the real /auth/login and /auth/callback routes
// against a fake GitHub and returns the issued session cookie.
func loginThroughOAuth(t *testing.T, mux http.Handler, login string) *http.Cookie {
	t.Helper()
	gh := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/login/oauth/access_token":
			_ = json.NewEncoder(w).Encode(map[string]string{"access_token": "test-token-placeholder"})
		case "/user":
			_ = json.NewEncoder(w).Encode(map[string]string{"login": login})
		default:
			http.NotFound(w, r)
		}
	}))
	defer gh.Close()
	cfg := GetOAuthConfig()
	cfg.GitHubHost, cfg.GitHubAPIBase = gh.URL, gh.URL
	SetOAuthConfig(cfg)

	loginRec := httptest.NewRecorder()
	mux.ServeHTTP(loginRec, httptest.NewRequest(http.MethodGet, "/auth/login", nil))
	loc, err := url.Parse(loginRec.Header().Get("Location"))
	if err != nil || loginRec.Code != http.StatusFound {
		t.Fatalf("/auth/login status=%d location=%q", loginRec.Code, loginRec.Header().Get("Location"))
	}
	cb := httptest.NewRequest(http.MethodGet, "/auth/callback?code=test-oauth-code-0001&state="+url.QueryEscape(loc.Query().Get("state")), nil)
	for _, c := range loginRec.Result().Cookies() {
		cb.AddCookie(c)
	}
	cbRec := httptest.NewRecorder()
	mux.ServeHTTP(cbRec, cb)
	for _, c := range cbRec.Result().Cookies() {
		if strings.Contains(c.Name, "session") && c.Value != "" && c.MaxAge >= 0 {
			return c
		}
	}
	t.Fatalf("/auth/callback status=%d issued no session cookie", cbRec.Code)
	return nil
}

// AC6: the bucket refills continuously at N per minute and never holds more than N tokens.
func TestQARateLimit_RefillsAtConfiguredRate(t *testing.T) {
	prev := GetOAuthConfig()
	t.Cleanup(func() { SetOAuthConfig(prev) })
	SetOAuthConfig(OAuthConfig{
		Mode: modeHosted, ClientID: "test-client-id-0001", ClientSecret: "test-client-secret-0001",
		SessionSecret: "test-session-secret-0001", QARateLimitPerMin: 2,
	})
	clock := &fakeClock{now: time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)}
	prevNow := qaRateLimitNow
	qaRateLimitNow = clock.Now
	t.Cleanup(func() { qaRateLimitNow = prevNow })
	registry.RegisterProvider(refillProbe{})

	mux := http.NewServeMux()
	registry.MountRoutes(mux)
	session := loginThroughOAuth(t, mux, fmt.Sprintf("refill-user-%d", refillRun.Add(1)))
	ask := func() int {
		req := httptest.NewRequest(http.MethodPost, "/api/review/ask", strings.NewReader(`{"provider":"refill-probe","repo":"acme/widget","ref":"1","question":"q"}`))
		req.AddCookie(session)
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		return rec.Code
	}
	expect := func(step string, want ...int) {
		t.Helper()
		for i, w := range want {
			if got := ask(); got != w {
				t.Fatalf("%s ask %d status=%d, want %d", step, i+1, got, w)
			}
		}
	}

	expect("start", http.StatusNotFound, http.StatusNotFound, http.StatusTooManyRequests)
	clock.Advance(29 * time.Second)
	expect("after 29s", http.StatusTooManyRequests)
	clock.Advance(1 * time.Second)
	expect("after 30s", http.StatusNotFound, http.StatusTooManyRequests)
	clock.Advance(10 * time.Minute)
	expect("after idle", http.StatusNotFound, http.StatusNotFound, http.StatusTooManyRequests)
}
