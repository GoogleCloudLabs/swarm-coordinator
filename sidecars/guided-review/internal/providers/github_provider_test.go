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

package providers_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/providers"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/registry"
)

const (
	testTokenUserA = "test-token-user-a"
	testTokenUserB = "test-token-user-b"
	testEnvToken   = "test-env-token-unused"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (fn roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) {
	return fn(req)
}

func useTestAPIBase(t *testing.T, base string) {
	t.Helper()
	providers.SetGitHubAPIBase(base)
	t.Cleanup(func() {
		providers.SetGitHubAPIBase("")
	})
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func TestAC1_AutoRegistrationAndProviderIdentity(t *testing.T) {
	p, ok := registry.ProviderByName("github")
	if !ok || p == nil {
		t.Fatalf("expected github provider to be auto-registered via init()")
	}
	if got := p.Name(); got != "github" {
		t.Fatalf("Name() = %q, want %q", got, "github")
	}
	if pCase, okCase := registry.ProviderByName("GitHub"); !okCase || pCase == nil {
		t.Fatalf("expected case-insensitive lookup for GitHub provider")
	}
	if !slices.Contains(registry.Providers(), "github") {
		t.Fatalf("registry.Providers() = %v, want to contain %q", registry.Providers(), "github")
	}

	if got := providers.StatusCode(nil); got != 0 {
		t.Fatalf("StatusCode(nil) = %d, want 0", got)
	}
	if got := providers.StatusCode(errors.New("plain error")); got != 0 {
		t.Fatalf("StatusCode(plain) = %d, want 0", got)
	}
	httpErr := &providers.HTTPError{StatusCode: http.StatusForbidden, Message: "forbidden"}
	if !strings.Contains(httpErr.Error(), "forbidden") {
		t.Fatalf("HTTPError.Error() = %q, want to include message %q", httpErr.Error(), "forbidden")
	}
	if got := providers.StatusCode(httpErr); got != http.StatusForbidden {
		t.Fatalf("StatusCode(httpErr) = %d, want %d", got, http.StatusForbidden)
	}
	wrapped := fmt.Errorf("upstream failed: %w", &providers.HTTPError{
		StatusCode: http.StatusNotFound,
		Message:    "not found",
	})
	if got := providers.StatusCode(wrapped); got != http.StatusNotFound {
		t.Fatalf("StatusCode(wrapped) = %d, want %d", got, http.StatusNotFound)
	}
}

func TestAC2_MissingTokenRejectedWithoutHTTPCallsOrEnvFallback(t *testing.T) {
	t.Setenv("GITHUB_TOKEN", testEnvToken)
	t.Setenv("GH_TOKEN", testEnvToken)

	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()
	useTestAPIBase(t, srv.URL)

	p := providers.NewGitHubProvider(srv.Client())
	for _, tok := range []string{"", " ", "   \t\n  "} {
		_, err := p.GetBundle(context.Background(), tok, "acme/private", "7")
		if err == nil {
			t.Fatalf("GetBundle(%q): expected error, got nil", tok)
		}
		if got := providers.StatusCode(err); got != http.StatusUnauthorized {
			t.Fatalf("GetBundle(%q): StatusCode = %d, want 401 (err=%v)", tok, got, err)
		}

		decision := model.ReviewDecision{Action: "approve", Summary: "LGTM"}
		err = p.SubmitDecision(context.Background(), tok, "acme/private", "7", decision)
		if err == nil {
			t.Fatalf("SubmitDecision(%q): expected error, got nil", tok)
		}
		if got := providers.StatusCode(err); got != http.StatusUnauthorized {
			t.Fatalf("SubmitDecision(%q): StatusCode = %d, want 401 (err=%v)", tok, got, err)
		}
	}

	if got := hits.Load(); got != 0 {
		t.Fatalf("expected zero outbound HTTP calls for missing tokens, got %d", got)
	}
}

func TestAC3_StrictPerUserOAuthIsolationAndZeroCrossUserCache(t *testing.T) {
	var (
		mu          sync.Mutex
		seenAuths   []string
		prCallCount atomic.Int32
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		mu.Lock()
		seenAuths = append(seenAuths, auth)
		mu.Unlock()

		if auth == "Bearer "+testTokenUserB {
			writeJSON(w, http.StatusNotFound, map[string]string{"message": "Not Found"})
			return
		}
		if auth != "Bearer "+testTokenUserA {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"message": "Bad credentials"})
			return
		}

		switch r.URL.Path {
		case "/repos/acme/secret/pulls/7":
			prCallCount.Add(1)
			writeJSON(w, http.StatusOK, map[string]any{
				"number": 7,
				"title":  "Private vault change",
				"body":   "Confidential PR body",
				"base":   map[string]string{"ref": "main"},
				"head":   map[string]string{"ref": "feat/vault"},
			})
		case "/repos/acme/secret/pulls/7/files":
			writeJSON(w, http.StatusOK, []map[string]any{
				{
					"filename":  "internal/auth/vault.go",
					"status":    "modified",
					"additions": 12,
					"deletions": 2,
					"patch":     "@@ -1,2 +1,3 @@\n // AGENT_UNIT: auth-vault | Secret rotation\n package auth\n+const rotated = true",
				},
			})
		case "/repos/acme/secret/issues/7/comments":
			writeJSON(w, http.StatusOK, []map[string]any{})
		default:
			writeJSON(w, http.StatusNotFound, map[string]string{"message": "unexpected path"})
		}
	}))
	defer srv.Close()
	useTestAPIBase(t, srv.URL)

	p := providers.NewGitHubProvider(srv.Client())

	bundleA, err := p.GetBundle(context.Background(), testTokenUserA, "acme/secret", "7")
	if err != nil {
		t.Fatalf("User A GetBundle failed: %v", err)
	}
	if bundleA.Title != "Private vault change" || len(bundleA.Files) != 1 {
		t.Fatalf("unexpected User A bundle: %+v", bundleA)
	}

	// User B requests the exact same private PR immediately after User A: must NOT see cached data.
	bundleB, err := p.GetBundle(context.Background(), testTokenUserB, "acme/secret", "7")
	if err == nil {
		t.Fatalf("User B GetBundle succeeded unexpectedly with bundle: %+v", bundleB)
	}
	if got := providers.StatusCode(err); got != http.StatusNotFound {
		t.Fatalf("User B StatusCode = %d, want 404 (err=%v)", got, err)
	}
	if len(bundleB.Files) != 0 || bundleB.Title != "" {
		t.Fatalf("User B received non-empty bundle on error: %+v", bundleB)
	}

	// Second User A call must also hit GitHub fresh (no private caching).
	if _, err := p.GetBundle(context.Background(), testTokenUserA, "acme/secret", "7"); err != nil {
		t.Fatalf("User A second GetBundle failed: %v", err)
	}
	if got := prCallCount.Load(); got < 2 {
		t.Fatalf("expected >=2 live PR fetches for User A (no caching), got %d", got)
	}

	// Concurrent calls from User A and User B under -race.
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(2)
		go func() {
			defer wg.Done()
			b, err := p.GetBundle(context.Background(), testTokenUserA, "acme/secret", "7")
			if err != nil || len(b.Files) != 1 {
				t.Errorf("concurrent User A failed: err=%v files=%d", err, len(b.Files))
			}
		}()
		go func() {
			defer wg.Done()
			b, err := p.GetBundle(context.Background(), testTokenUserB, "acme/secret", "7")
			if providers.StatusCode(err) != http.StatusNotFound || len(b.Files) != 0 {
				t.Errorf("concurrent User B leaked or wrong status: err=%v files=%d", err, len(b.Files))
			}
		}()
	}
	wg.Wait()

	mu.Lock()
	defer mu.Unlock()
	if len(seenAuths) == 0 {
		t.Fatalf("expected outbound requests with Authorization headers")
	}
	for _, h := range seenAuths {
		if h != "Bearer "+testTokenUserA && h != "Bearer "+testTokenUserB {
			t.Fatalf("unexpected Authorization header: %q", h)
		}
	}
}

func TestAC4_GitHubErrorPassThroughAndTokenRedaction(t *testing.T) {
	statuses := []struct {
		code int
		msg  string
	}{
		{http.StatusUnauthorized, "Bad credentials"},
		{http.StatusForbidden, "Resource not accessible by integration"},
		{http.StatusNotFound, "Not Found"},
		{http.StatusUnprocessableEntity, "Validation Failed"},
	}

	for _, tc := range statuses {
		tc := tc
		t.Run(fmt.Sprintf("GetBundle_%d", tc.code), func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				// Simulate error on files endpoint for 403, comments for 422, PR metadata for 401/404.
				if tc.code == http.StatusForbidden && strings.HasSuffix(r.URL.Path, "/files") {
					writeJSON(w, tc.code, map[string]string{"message": tc.msg})
					return
				}
				if tc.code == http.StatusUnprocessableEntity && strings.HasSuffix(r.URL.Path, "/comments") {
					writeJSON(w, tc.code, map[string]string{"message": tc.msg})
					return
				}
				if (tc.code == http.StatusForbidden || tc.code == http.StatusUnprocessableEntity) && strings.HasSuffix(r.URL.Path, "/pulls/9") {
					writeJSON(w, http.StatusOK, map[string]any{
						"number": 9,
						"title":  "PR 9",
						"base":   map[string]string{"ref": "main"},
						"head":   map[string]string{"ref": "feat/x"},
					})
					return
				}
				if tc.code == http.StatusUnprocessableEntity && strings.HasSuffix(r.URL.Path, "/files") {
					writeJSON(w, http.StatusOK, []map[string]any{})
					return
				}
				writeJSON(w, tc.code, map[string]string{"message": tc.msg})
			}))
			defer srv.Close()
			useTestAPIBase(t, srv.URL)

			p := providers.NewGitHubProvider(srv.Client())
			_, err := p.GetBundle(context.Background(), testTokenUserA, "acme/repo", "9")
			if err == nil {
				t.Fatalf("expected error for status %d, got nil", tc.code)
			}
			if got := providers.StatusCode(err); got != tc.code {
				t.Fatalf("StatusCode = %d, want %d (err=%v)", got, tc.code, err)
			}
			var httpErr *providers.HTTPError
			if !errors.As(err, &httpErr) || httpErr.Message == "" {
				t.Fatalf("expected non-empty *HTTPError, got %v", err)
			}
			if strings.Contains(err.Error(), testTokenUserA) {
				t.Fatalf("error leaked caller token: %q", err.Error())
			}
		})
	}
}

func TestAC5_InputValidationAndAPIBaseResolution(t *testing.T) {
	t.Run("InvalidRepoAndRef", func(t *testing.T) {
		var hits atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			hits.Add(1)
			w.WriteHeader(http.StatusOK)
		}))
		defer srv.Close()
		useTestAPIBase(t, srv.URL)

		p := providers.NewGitHubProvider(srv.Client())
		badInputs := []struct {
			repo string
			ref  string
		}{
			{"", "1"},
			{"noslash", "1"},
			{"owner/", "1"},
			{"/repo", "1"},
			{"a/b/c", "1"},
			{"../evil/repo", "1"},
			{"owner/repo?x=1", "1"},
			{"owner/repo", ""},
			{"owner/repo", "abc"},
			{"owner/repo", "0"},
			{"owner/repo", "-5"},
			{"owner/repo", "pull/0"},
			{"owner/repo", "pull/abc"},
			{"owner/repo", "pull/1/../2"},
		}
		for _, tc := range badInputs {
			if _, err := p.GetBundle(context.Background(), testTokenUserA, tc.repo, tc.ref); providers.StatusCode(err) != http.StatusBadRequest {
				t.Fatalf("GetBundle(%q, %q): StatusCode = %d, want 400 (err=%v)", tc.repo, tc.ref, providers.StatusCode(err), err)
			}
			dec := model.ReviewDecision{Action: "comment", Summary: "note"}
			if err := p.SubmitDecision(context.Background(), testTokenUserA, tc.repo, tc.ref, dec); providers.StatusCode(err) != http.StatusBadRequest {
				t.Fatalf("SubmitDecision(%q, %q): StatusCode = %d, want 400 (err=%v)", tc.repo, tc.ref, providers.StatusCode(err), err)
			}
		}
		if got := hits.Load(); got != 0 {
			t.Fatalf("expected 0 HTTP calls on invalid repo/ref, got %d", got)
		}
	})

	t.Run("ValidRefFormats", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/repos/octo/demo/pulls/42":
				writeJSON(w, http.StatusOK, map[string]any{
					"number": 42,
					"title":  "Ref test",
					"base":   map[string]string{"ref": "main"},
					"head":   map[string]string{"ref": "feat/ref"},
				})
			case "/repos/octo/demo/pulls/42/files", "/repos/octo/demo/issues/42/comments":
				writeJSON(w, http.StatusOK, []map[string]any{})
			default:
				writeJSON(w, http.StatusNotFound, map[string]string{"message": "bad path: " + r.URL.Path})
			}
		}))
		defer srv.Close()
		useTestAPIBase(t, srv.URL)

		p := providers.NewGitHubProvider(srv.Client())
		for _, ref := range []string{"42", "#42", "pull/42"} {
			b, err := p.GetBundle(context.Background(), testTokenUserA, "octo/demo", ref)
			if err != nil {
				t.Fatalf("GetBundle(ref=%q) failed: %v", ref, err)
			}
			if b.PRNumber != 42 {
				t.Fatalf("GetBundle(ref=%q) PRNumber = %d, want 42", ref, b.PRNumber)
			}
		}
	})

	t.Run("EnvAPIBaseResolution", func(t *testing.T) {
		var gotPaths []string
		var mu sync.Mutex
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			mu.Lock()
			gotPaths = append(gotPaths, r.URL.Path)
			mu.Unlock()
			switch {
			case strings.HasSuffix(r.URL.Path, "/pulls/5"):
				writeJSON(w, http.StatusOK, map[string]any{
					"number": 5,
					"title":  "Env test",
					"base":   map[string]string{"ref": "main"},
					"head":   map[string]string{"ref": "feat/env"},
				})
			case strings.HasSuffix(r.URL.Path, "/files"), strings.HasSuffix(r.URL.Path, "/comments"):
				writeJSON(w, http.StatusOK, []map[string]any{})
			default:
				writeJSON(w, http.StatusNotFound, map[string]string{"message": "not found"})
			}
		}))
		defer srv.Close()

		// 1. GITHUB_API_BASE explicit override
		t.Setenv("GITHUB_API_BASE", srv.URL)
		t.Setenv("GITHUB_HOST", "https://ignored.example.test")
		useTestAPIBase(t, "")
		p := providers.NewGitHubProvider(srv.Client())
		if _, err := p.GetBundle(context.Background(), testTokenUserA, "octo/env", "5"); err != nil {
			t.Fatalf("GITHUB_API_BASE fetch failed: %v", err)
		}

		// 2. GITHUB_HOST GitHub Enterprise Server -> <host>/api/v3
		t.Setenv("GITHUB_API_BASE", "")
		t.Setenv("GITHUB_HOST", srv.URL)
		providers.SetGitHubAPIBase("")
		if _, err := p.GetBundle(context.Background(), testTokenUserA, "octo/env", "5"); err != nil {
			t.Fatalf("GITHUB_HOST enterprise fetch failed: %v", err)
		}
		mu.Lock()
		sawV3 := slices.Contains(gotPaths, "/api/v3/repos/octo/env/pulls/5")
		mu.Unlock()
		if !sawV3 {
			t.Fatalf("expected enterprise path /api/v3/repos/octo/env/pulls/5, got %v", gotPaths)
		}

		// 3. GITHUB_HOST=https://github.com -> https://api.github.com
		t.Setenv("GITHUB_API_BASE", "")
		t.Setenv("GITHUB_HOST", "https://github.com")
		providers.SetGitHubAPIBase("")
		var capturedURL string
		fakeClient := &http.Client{
			Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
				capturedURL = req.URL.String()
				body := io.NopCloser(strings.NewReader(`{"message":"stubbed"}`))
				resp := &http.Response{
					StatusCode: http.StatusNotFound,
					Header:     make(http.Header),
					Body:       body,
					Request:    req,
				}
				return resp, nil
			}),
		}
		pPublic := providers.NewGitHubProvider(fakeClient)
		_, _ = pPublic.GetBundle(context.Background(), testTokenUserA, "octo/pub", "5")
		if capturedURL != "https://api.github.com/repos/octo/pub/pulls/5" {
			t.Fatalf("public GitHub URL = %q, want %q", capturedURL, "https://api.github.com/repos/octo/pub/pulls/5")
		}
	})

	t.Run("ConcurrentSetGitHubAPIBase", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			writeJSON(w, http.StatusNotFound, map[string]string{"message": "not found"})
		}))
		defer srv.Close()
		useTestAPIBase(t, srv.URL)

		p := providers.NewGitHubProvider(srv.Client())
		var wg sync.WaitGroup
		for i := 0; i < 4; i++ {
			wg.Add(2)
			go func() {
				defer wg.Done()
				providers.SetGitHubAPIBase(srv.URL)
			}()
			go func() {
				defer wg.Done()
				_, err := p.GetBundle(context.Background(), testTokenUserA, "octo/race", "1")
				if providers.StatusCode(err) != http.StatusNotFound {
					t.Errorf("concurrent GetBundle StatusCode = %d, want 404 (err=%v)", providers.StatusCode(err), err)
				}
			}()
		}
		wg.Wait()
	})
}

func TestAC6_PaginatedFilesAndTraditionalPRClassification(t *testing.T) {
	var baseURL string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+testTokenUserA {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"message": "missing auth"})
			return
		}
		switch r.URL.Path {
		case "/repos/octo/app/pulls/12":
			writeJSON(w, http.StatusOK, map[string]any{
				"number": 12,
				"title":  "Add OAuth token verifier",
				"body":   "Validates OAuth sessions across hosted routes.",
				"base":   map[string]string{"ref": "main"},
				"head":   map[string]string{"ref": "feat/oauth-verifier"},
			})
		case "/repos/octo/app/pulls/12/files":
			if r.URL.Query().Get("page") == "2" {
				writeJSON(w, http.StatusOK, []map[string]any{
					{
						"filename":  "frontend/src/styles/theme.css",
						"status":    "modified",
						"additions": 20,
						"deletions": 5,
						"patch":     "@@ -1,2 +1,3 @@\n :root {}\n+.btn { color: red; }",
					},
					{
						"filename":  "internal/util/format.go",
						"status":    "modified",
						"additions": 10,
						"deletions": 3,
						"patch":     "@@ -1,4 +1,5 @@\n // AGENT_UNIT: String formatting helpers\n package util\n+func Trim() {}",
					},
				})
				return
			}
			w.Header().Set("Link", fmt.Sprintf(`<%s/repos/octo/app/pulls/12/files?per_page=100&page=2>; rel="next", <%s/repos/octo/app/pulls/12/files?per_page=100&page=2>; rel="last"`, baseURL, baseURL))
			writeJSON(w, http.StatusOK, []map[string]any{
				{
					"filename":  "internal/auth/verifier.go",
					"status":    "added",
					"additions": 45,
					"deletions": 0,
					"patch":     "@@ -0,0 +1,45 @@\n+// AGENT_UNIT: auth-core | OAuth token verifier\n+package auth\n+func Verify() {}",
				},
				{
					"filename":  "internal/auth/verifier_test.go",
					"status":    "added",
					"additions": 60,
					"deletions": 0,
					"patch":     "@@ -0,0 +1,60 @@\n+package auth_test",
				},
			})
		case "/repos/octo/app/issues/12/comments":
			writeJSON(w, http.StatusOK, []map[string]any{})
		default:
			writeJSON(w, http.StatusNotFound, map[string]string{"message": "not found"})
		}
	}))
	defer srv.Close()
	baseURL = srv.URL
	useTestAPIBase(t, srv.URL)

	p := providers.NewGitHubProvider(srv.Client())
	bundle, err := p.GetBundle(context.Background(), testTokenUserA, "octo/app", "12")
	if err != nil {
		t.Fatalf("GetBundle failed: %v", err)
	}

	if bundle.SchemaVersion != "1.0" || bundle.Source != "github" {
		t.Fatalf("unexpected header: schema=%q source=%q", bundle.SchemaVersion, bundle.Source)
	}
	if bundle.Repo != "octo/app" || bundle.PRNumber != 12 {
		t.Fatalf("unexpected repo/pr: repo=%q pr=%d", bundle.Repo, bundle.PRNumber)
	}
	if bundle.BaseRef != "main" || bundle.HeadRef != "feat/oauth-verifier" {
		t.Fatalf("unexpected refs: base=%q head=%q", bundle.BaseRef, bundle.HeadRef)
	}
	if bundle.Title != "Add OAuth token verifier" || !strings.Contains(bundle.Summary, "Validates OAuth sessions") {
		t.Fatalf("unexpected title/summary: title=%q summary=%q", bundle.Title, bundle.Summary)
	}
	if len(bundle.Files) != 4 {
		t.Fatalf("len(Files) = %d, want 4 across 2 pages", len(bundle.Files))
	}

	byPath := map[string]model.FileEntry{}
	for _, f := range bundle.Files {
		byPath[f.Path] = f
	}
	authFile := byPath["internal/auth/verifier.go"]
	if authFile.Tier != model.TierMustRead || len(authFile.Reasons) == 0 {
		t.Fatalf("verifier.go: got tier=%q reasons=%v, want must_read with reasons", authFile.Tier, authFile.Reasons)
	}
	if authFile.VirtualUnit != "auth-core" || authFile.AgentRole != "OAuth token verifier" {
		t.Fatalf("verifier.go virtual unit = (%q, %q), want (auth-core, OAuth token verifier)", authFile.VirtualUnit, authFile.AgentRole)
	}
	if byPath["internal/auth/verifier_test.go"].Tier != model.TierTests {
		t.Fatalf("verifier_test.go tier = %q, want tests", byPath["internal/auth/verifier_test.go"].Tier)
	}
	if byPath["frontend/src/styles/theme.css"].Tier != model.TierStyles {
		t.Fatalf("theme.css tier = %q, want styles", byPath["frontend/src/styles/theme.css"].Tier)
	}
	utilFile := byPath["internal/util/format.go"]
	if utilFile.Tier != model.TierSkim {
		t.Fatalf("format.go tier = %q, want skim", utilFile.Tier)
	}
	if utilFile.VirtualUnit != "internal/util" || utilFile.AgentRole != "String formatting helpers" {
		t.Fatalf("format.go virtual unit = (%q, %q), want (internal/util, String formatting helpers)", utilFile.VirtualUnit, utilFile.AgentRole)
	}

	wantBreakdown := model.LineBreakdown{
		ProdAdded:    55,
		ProdDeleted:  3,
		TestAdded:    60,
		TestDeleted:  0,
		StyleAdded:   20,
		StyleDeleted: 5,
		OtherAdded:   0,
		OtherDeleted: 0,
	}
	if bundle.Breakdown != wantBreakdown {
		t.Fatalf("Breakdown = %+v, want %+v", bundle.Breakdown, wantBreakdown)
	}

	t.Run("RejectsOffOriginPaginationLink", func(t *testing.T) {
		var evilHits atomic.Int32
		evilSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			evilHits.Add(1)
			writeJSON(w, http.StatusOK, []map[string]any{})
		}))
		defer evilSrv.Close()

		goodSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/repos/octo/app/pulls/13":
				writeJSON(w, http.StatusOK, map[string]any{
					"number": 13,
					"title":  "Evil link test",
					"base":   map[string]string{"ref": "main"},
					"head":   map[string]string{"ref": "feat/link"},
				})
			case "/repos/octo/app/pulls/13/files":
				w.Header().Set("Link", fmt.Sprintf(`<%s/steal-token>; rel="next"`, evilSrv.URL))
				writeJSON(w, http.StatusOK, []map[string]any{})
			default:
				writeJSON(w, http.StatusOK, []map[string]any{})
			}
		}))
		defer goodSrv.Close()
		useTestAPIBase(t, goodSrv.URL)

		p2 := providers.NewGitHubProvider(goodSrv.Client())
		if _, err := p2.GetBundle(context.Background(), testTokenUserA, "octo/app", "13"); err == nil {
			t.Fatalf("expected error on off-origin Link next URL, got nil")
		}
		if got := evilHits.Load(); got != 0 {
			t.Fatalf("off-origin Link server received %d requests (token exfiltration risk!)", got)
		}
	})
}

func TestAC7_EmbeddedWaveBundleCommentMergeAndMalformedFallback(t *testing.T) {
	t.Run("EmbeddedGuidedReviewBundle", func(t *testing.T) {
		embedded := map[string]any{
			"summary":     "Wave 1 delivers GitHub provider with strict OAuth isolation.",
			"focus_guide": []string{"Verify per-user OAuth token isolation", "Check writeback status mapping"},
			"hotspots":    []string{"internal/util/helper.go", "internal/util/helper_test.go"},
			"findings": []map[string]any{
				{
					"severity":  "high",
					"title":     "Empty token guard",
					"detail":    "Fixed missing 401 before HTTP call",
					"file":      "internal/util/helper.go",
					"ticket_id": "#4",
					"resolved":  true,
				},
			},
			"files": []map[string]any{
				{
					"path":         "internal/util/helper.go",
					"ticket_id":    "#4",
					"virtual_unit": "github-provider",
					"agent_role":   "Helper unit",
				},
			},
		}
		rawEmbedded, err := json.Marshal(embedded)
		if err != nil {
			t.Fatalf("marshal embedded: %v", err)
		}

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/repos/octo/wave/pulls/21":
				writeJSON(w, http.StatusOK, map[string]any{
					"number": 21,
					"title":  "Wave 1 Preview",
					"body":   "Fallback PR body",
					"base":   map[string]string{"ref": "main"},
					"head":   map[string]string{"ref": "preview/wave-1"},
				})
			case "/repos/octo/wave/pulls/21/files":
				writeJSON(w, http.StatusOK, []map[string]any{
					{
						"filename":  "internal/util/helper.go",
						"status":    "added",
						"additions": 15,
						"deletions": 0,
						"patch":     "@@ -0,0 +1,15 @@\n+package util",
					},
					{
						"filename":  "internal/util/helper_test.go",
						"status":    "added",
						"additions": 30,
						"deletions": 0,
						"patch":     "@@ -0,0 +1,30 @@\n+package util_test",
					},
				})
			case "/repos/octo/wave/issues/21/comments":
				writeJSON(w, http.StatusOK, []map[string]any{
					{"id": 1, "body": "Regular reviewer comment"},
					{"id": 2, "body": "<!-- guided-review-bundle: {malformed json -->"},
					{"id": 3, "body": "<!-- guided-pr-review-link -->\n[Open Guided Review](https://review.example.test)\n<!-- guided-review-bundle: " + string(rawEmbedded) + " -->"},
				})
			default:
				writeJSON(w, http.StatusNotFound, map[string]string{"message": "not found"})
			}
		}))
		defer srv.Close()
		useTestAPIBase(t, srv.URL)

		p := providers.NewGitHubProvider(srv.Client())
		bundle, err := p.GetBundle(context.Background(), testTokenUserA, "octo/wave", "21")
		if err != nil {
			t.Fatalf("GetBundle failed: %v", err)
		}
		if bundle.Summary != "Wave 1 delivers GitHub provider with strict OAuth isolation." {
			t.Fatalf("Summary = %q, want embedded summary", bundle.Summary)
		}
		if len(bundle.FocusGuide) != 2 || bundle.FocusGuide[0] != "Verify per-user OAuth token isolation" {
			t.Fatalf("FocusGuide = %v, want 2 items from embedded bundle", bundle.FocusGuide)
		}
		if len(bundle.Findings) != 1 || bundle.Findings[0].Title != "Empty token guard" || !bundle.Findings[0].Resolved {
			t.Fatalf("Findings = %+v, want 1 embedded finding", bundle.Findings)
		}

		byPath := map[string]model.FileEntry{}
		for _, f := range bundle.Files {
			byPath[f.Path] = f
		}
		helper := byPath["internal/util/helper.go"]
		if helper.Tier != model.TierMustRead {
			t.Fatalf("hotspot helper.go tier = %q, want must_read", helper.Tier)
		}
		if helper.TicketID != "#4" || helper.VirtualUnit != "github-provider" || helper.AgentRole != "Helper unit" {
			t.Fatalf("helper.go metadata = (%q, %q, %q), want (#4, github-provider, Helper unit)", helper.TicketID, helper.VirtualUnit, helper.AgentRole)
		}
		// Strict Focus Code invariant: even when listed in hotspots, tests NEVER promote to must_read.
		if byPath["internal/util/helper_test.go"].Tier != model.TierTests {
			t.Fatalf("helper_test.go tier = %q, want tests", byPath["internal/util/helper_test.go"].Tier)
		}
	})

	t.Run("WaveBriefPayloadMerge", func(t *testing.T) {
		waveBrief := map[string]any{
			"overview":    "Wave brief overview from coordinator.",
			"focus_guide": []string{"Inspect state machine updates"},
			"hotspots":    []string{"internal/core/worker.go"},
			"tickets": map[string]any{
				"#14": map[string]any{
					"files": []string{"internal/core/worker.go"},
				},
			},
		}
		rawBrief, err := json.Marshal(waveBrief)
		if err != nil {
			t.Fatalf("marshal wave brief: %v", err)
		}

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/repos/octo/wave/pulls/23":
				writeJSON(w, http.StatusOK, map[string]any{
					"number": 23,
					"title":  "Wave Brief PR",
					"body":   "Default body",
					"base":   map[string]string{"ref": "main"},
					"head":   map[string]string{"ref": "preview/wave-2"},
				})
			case "/repos/octo/wave/pulls/23/files":
				writeJSON(w, http.StatusOK, []map[string]any{
					{
						"filename":  "internal/core/worker.go",
						"status":    "modified",
						"additions": 10,
						"deletions": 2,
						"patch":     "@@ -1,2 +1,3 @@\n // AGENT_UNIT: core-worker | Task dispatcher\n package core\n+var active = true",
					},
				})
			case "/repos/octo/wave/issues/23/comments":
				writeJSON(w, http.StatusOK, []map[string]any{
					{"id": 10, "body": "wave_brief.json\n```json\n" + string(rawBrief) + "\n```"},
				})
			default:
				writeJSON(w, http.StatusNotFound, map[string]string{"message": "not found"})
			}
		}))
		defer srv.Close()
		useTestAPIBase(t, srv.URL)

		p := providers.NewGitHubProvider(srv.Client())
		bundle, err := p.GetBundle(context.Background(), testTokenUserA, "octo/wave", "23")
		if err != nil {
			t.Fatalf("GetBundle failed: %v", err)
		}
		if bundle.Summary != "Wave brief overview from coordinator." {
			t.Fatalf("Summary = %q, want wave_brief overview", bundle.Summary)
		}
		if len(bundle.FocusGuide) != 1 || bundle.FocusGuide[0] != "Inspect state machine updates" {
			t.Fatalf("FocusGuide = %v, want 1 wave_brief focus item", bundle.FocusGuide)
		}
		if len(bundle.Files) != 1 {
			t.Fatalf("len(Files) = %d, want 1", len(bundle.Files))
		}
		f := bundle.Files[0]
		if f.TicketID != "#14" || f.Tier != model.TierMustRead || f.VirtualUnit != "core-worker" {
			t.Fatalf("worker.go = %+v, want TicketID=#14 Tier=must_read VirtualUnit=core-worker", f)
		}
	})

	t.Run("PostPRLinkFormattedWaveBrief", func(t *testing.T) {
		tmpDir := t.TempDir()
		briefObj := map[string]any{
			"wave":                    1,
			"tickets":                 []string{"9"},
			"executive_summary":       "Wave 1 routes PR links --> guided review with zero secret leaks.",
			"human_judgment_callouts": []string{"Confirm OAuth cookie SameSite policy"},
			"preview_walkthrough":     []string{"Open /review/octo/wave/pull/24 and verify Focus Mode"},
			"file_summaries": map[string]any{
				"internal/util/action_bridge.go": map[string]any{
					"summary":     "Bridges PR link action metadata into review bundles.",
					"why_flagged": "New cross-lane integration boundary",
					"ticket_id":   "#9",
				},
			},
		}
		briefBytes, err := json.Marshal(briefObj)
		if err != nil {
			t.Fatalf("marshal wave brief: %v", err)
		}
		briefPath := filepath.Join(tmpDir, "wave_brief.json")
		if err := os.WriteFile(briefPath, briefBytes, 0o600); err != nil {
			t.Fatalf("write wave_brief.json: %v", err)
		}
		filesPath := filepath.Join(tmpDir, "files.json")
		if err := os.WriteFile(filesPath, []byte(`[{"filename":"internal/util/action_bridge.go","additions":18,"deletions":2}]`), 0o600); err != nil {
			t.Fatalf("write files.json: %v", err)
		}

		scriptPath := filepath.Join("..", "..", "scripts", "post_pr_link.sh")
		cmd := exec.Command(scriptPath, "--format-only")
		cmd.Env = append(os.Environ(),
			"REVIEW_APP_URL=https://review.example.test",
			"GITHUB_REPOSITORY=octo/wave",
			"PR_NUMBER=24",
			"WAVE_BRIEF_PATH="+briefPath,
			"FILES_JSON_PATH="+filesPath,
		)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("post_pr_link.sh --format-only failed: %v\noutput:\n%s", err, string(out))
		}
		commentBody := string(out)

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/repos/octo/wave/pulls/24":
				writeJSON(w, http.StatusOK, map[string]any{
					"number": 24,
					"title":  "Wave 1 Action Integration",
					"body":   "Fallback PR body",
					"base":   map[string]string{"ref": "main"},
					"head":   map[string]string{"ref": "preview/wave-1"},
				})
			case "/repos/octo/wave/pulls/24/files":
				writeJSON(w, http.StatusOK, []map[string]any{
					{
						"filename":  "internal/util/action_bridge.go",
						"status":    "added",
						"additions": 18,
						"deletions": 2,
						"patch":     "@@ -0,0 +1,18 @@\n+// AGENT_UNIT: pr-link-bridge | Wave brief bridge\n+package util",
					},
				})
			case "/repos/octo/wave/issues/24/comments":
				writeJSON(w, http.StatusOK, []map[string]any{
					{"id": 42, "body": commentBody},
				})
			default:
				writeJSON(w, http.StatusNotFound, map[string]string{"message": "not found"})
			}
		}))
		defer srv.Close()
		useTestAPIBase(t, srv.URL)

		p := providers.NewGitHubProvider(srv.Client())
		bundle, err := p.GetBundle(context.Background(), testTokenUserA, "octo/wave", "24")
		if err != nil {
			t.Fatalf("GetBundle failed: %v", err)
		}
		wantSummary := "Wave 1 routes PR links --> guided review with zero secret leaks."
		if bundle.Summary != wantSummary {
			t.Fatalf("Summary = %q, want %q", bundle.Summary, wantSummary)
		}
		wantGuide := []string{
			"Confirm OAuth cookie SameSite policy",
			"Open /review/octo/wave/pull/24 and verify Focus Mode",
		}
		if !slices.Equal(bundle.FocusGuide, wantGuide) {
			t.Fatalf("FocusGuide = %v, want %v", bundle.FocusGuide, wantGuide)
		}
		if len(bundle.Files) != 1 {
			t.Fatalf("len(Files) = %d, want 1", len(bundle.Files))
		}
		f := bundle.Files[0]
		if f.TicketID != "#9" {
			t.Fatalf("TicketID = %q, want %q", f.TicketID, "#9")
		}
		if !slices.Contains(f.Reasons, "New cross-lane integration boundary") ||
			!slices.Contains(f.Reasons, "Bridges PR link action metadata into review bundles.") {
			t.Fatalf("Reasons = %v, want file_summaries why_flagged and summary", f.Reasons)
		}
	})

	t.Run("NumericTicketArrayAndPreviewWalkthroughFallback", func(t *testing.T) {
		rawBrief := `{"tickets":[9,10],"executive_summary":"Numeric ticket list summary.","preview_walkthrough":["Walk step 1"],"file_summaries":{"./internal/util/note.go":"Plain string summary"}}`
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/repos/octo/wave/pulls/25":
				writeJSON(w, http.StatusOK, map[string]any{
					"number": 25,
					"title":  "Numeric tickets PR",
					"body":   "Fallback body",
					"base":   map[string]string{"ref": "main"},
					"head":   map[string]string{"ref": "preview/wave-1"},
				})
			case "/repos/octo/wave/pulls/25/files":
				writeJSON(w, http.StatusOK, []map[string]any{
					{
						"filename":  "internal/util/note.go",
						"status":    "added",
						"additions": 4,
						"deletions": 0,
					},
				})
			case "/repos/octo/wave/issues/25/comments":
				writeJSON(w, http.StatusOK, []map[string]any{
					{"id": 99, "body": "<!-- guided-review-bundle: " + rawBrief + " -->"},
				})
			default:
				writeJSON(w, http.StatusNotFound, map[string]string{"message": "not found"})
			}
		}))
		defer srv.Close()
		useTestAPIBase(t, srv.URL)

		p := providers.NewGitHubProvider(srv.Client())
		bundle, err := p.GetBundle(context.Background(), testTokenUserA, "octo/wave", "25")
		if err != nil {
			t.Fatalf("GetBundle failed: %v", err)
		}
		if bundle.Summary != "Numeric ticket list summary." {
			t.Fatalf("Summary = %q, want executive_summary", bundle.Summary)
		}
		if !slices.Equal(bundle.FocusGuide, []string{"Walk step 1"}) {
			t.Fatalf("FocusGuide = %v, want [Walk step 1]", bundle.FocusGuide)
		}
		if len(bundle.Files) != 1 || !slices.Contains(bundle.Files[0].Reasons, "Plain string summary") {
			t.Fatalf("Files[0].Reasons = %v, want Plain string summary", bundle.Files[0].Reasons)
		}
	})

	t.Run("MalformedEmbeddedCommentGracefulFallback", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/repos/octo/wave/pulls/22":
				writeJSON(w, http.StatusOK, map[string]any{
					"number": 22,
					"title":  "Malformed comment PR",
					"body":   "Plain PR description.",
					"base":   map[string]string{"ref": "main"},
					"head":   map[string]string{"ref": "feat/plain"},
				})
			case "/repos/octo/wave/pulls/22/files":
				writeJSON(w, http.StatusOK, []map[string]any{
					{
						"filename":  "internal/util/plain.go",
						"status":    "added",
						"additions": 5,
						"deletions": 0,
					},
				})
			case "/repos/octo/wave/issues/22/comments":
				writeJSON(w, http.StatusOK, []map[string]any{
					{"id": 1, "body": "<!-- guided-review-bundle: {not valid json at all -->"},
				})
			default:
				writeJSON(w, http.StatusNotFound, map[string]string{"message": "not found"})
			}
		}))
		defer srv.Close()
		useTestAPIBase(t, srv.URL)

		p := providers.NewGitHubProvider(srv.Client())
		bundle, err := p.GetBundle(context.Background(), testTokenUserA, "octo/wave", "22")
		if err != nil {
			t.Fatalf("expected graceful fallback on malformed comment, got err: %v", err)
		}
		if bundle.Summary != "Plain PR description." || len(bundle.Files) != 1 {
			t.Fatalf("unexpected fallback bundle: %+v", bundle)
		}
	})
}

func TestAC8_NativeReviewWritebackAndInlineComments(t *testing.T) {
	t.Run("ValidActionsAndInlineComments", func(t *testing.T) {
		cases := []struct {
			action    string
			wantEvent string
		}{
			{"approve", "APPROVE"},
			{"request_changes", "REQUEST_CHANGES"},
			{"comment", "COMMENT"},
		}

		for _, tc := range cases {
			tc := tc
			t.Run(tc.action, func(t *testing.T) {
				var (
					gotMethod string
					gotPath   string
					gotAuth   string
					gotBody   struct {
						Body     string `json:"body"`
						Event    string `json:"event"`
						Comments []struct {
							Path string `json:"path"`
							Line int    `json:"line"`
							Body string `json:"body"`
						} `json:"comments"`
					}
				)
				srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					gotMethod = r.Method
					gotPath = r.URL.Path
					gotAuth = r.Header.Get("Authorization")
					if err := json.NewDecoder(r.Body).Decode(&gotBody); err != nil {
						t.Errorf("decode review payload: %v", err)
					}
					writeJSON(w, http.StatusOK, map[string]any{"id": 99, "state": tc.wantEvent})
				}))
				defer srv.Close()
				useTestAPIBase(t, srv.URL)

				p := providers.NewGitHubProvider(srv.Client())
				decision := model.ReviewDecision{
					Action:  tc.action,
					Summary: "Looks solid overall.",
					Comments: []model.ReviewComment{
						{Path: "internal/auth/verifier.go", Line: 27, Body: "Check nil clock"},
					},
				}
				if err := p.SubmitDecision(context.Background(), testTokenUserA, "octo/app", "pull/12", decision); err != nil {
					t.Fatalf("SubmitDecision(%q) failed: %v", tc.action, err)
				}
				if gotMethod != http.MethodPost || gotPath != "/repos/octo/app/pulls/12/reviews" {
					t.Fatalf("unexpected request: %s %s", gotMethod, gotPath)
				}
				if gotAuth != "Bearer "+testTokenUserA {
					t.Fatalf("Authorization = %q, want %q", gotAuth, "Bearer "+testTokenUserA)
				}
				if gotBody.Event != tc.wantEvent || gotBody.Body != "Looks solid overall." {
					t.Fatalf("unexpected payload: %+v", gotBody)
				}
				if len(gotBody.Comments) != 1 || gotBody.Comments[0].Path != "internal/auth/verifier.go" || gotBody.Comments[0].Line != 27 || gotBody.Comments[0].Body != "Check nil clock" {
					t.Fatalf("unexpected inline comments: %+v", gotBody.Comments)
				}
			})
		}
	})

	t.Run("CommentSidesAndLinelessBodyFallback", func(t *testing.T) {
		var (
			rawPayload string
			gotBody    struct {
				Body     string `json:"body"`
				Event    string `json:"event"`
				Comments []struct {
					Path string `json:"path"`
					Line int    `json:"line"`
					Side string `json:"side"`
					Body string `json:"body"`
				} `json:"comments"`
			}
		)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			b, err := io.ReadAll(r.Body)
			if err != nil {
				t.Errorf("read body: %v", err)
			}
			rawPayload = string(b)
			if err := json.Unmarshal(b, &gotBody); err != nil {
				t.Errorf("decode review payload: %v", err)
			}
			writeJSON(w, http.StatusOK, map[string]any{"id": 100, "state": "COMMENT"})
		}))
		defer srv.Close()
		useTestAPIBase(t, srv.URL)

		p := providers.NewGitHubProvider(srv.Client())
		decision := model.ReviewDecision{
			Action:  "comment",
			Summary: "Summary header.",
			Comments: []model.ReviewComment{
				{Path: "internal/auth/verifier.go", Line: 14, Side: "LEFT", Body: "Why remove legacy check?"},
				{Path: "internal/auth/verifier.go", Line: 27, Side: "right", Body: "Check nil clock"},
				{Path: "internal/auth/verifier.go", Line: 30, Side: "INVALID", Body: "Drop invalid side"},
				{Path: "internal/auth/session.go", Line: 0, Body: "Document key rotation policy."},
				{Path: "", Line: 0, Body: "Follow up on metrics."},
			},
		}
		if err := p.SubmitDecision(context.Background(), testTokenUserA, "octo/app", "12", decision); err != nil {
			t.Fatalf("SubmitDecision failed: %v", err)
		}
		if len(gotBody.Comments) != 3 {
			t.Fatalf("len(Comments) = %d (%+v), want 3 inline comments (line-less excluded)", len(gotBody.Comments), gotBody.Comments)
		}
		if gotBody.Comments[0].Line != 14 || gotBody.Comments[0].Side != "LEFT" {
			t.Fatalf("Comments[0] = %+v, want line 14 side LEFT", gotBody.Comments[0])
		}
		if gotBody.Comments[1].Line != 27 || gotBody.Comments[1].Side != "RIGHT" {
			t.Fatalf("Comments[1] = %+v, want line 27 side RIGHT", gotBody.Comments[1])
		}
		if gotBody.Comments[2].Line != 30 || gotBody.Comments[2].Side != "" {
			t.Fatalf("Comments[2] = %+v, want line 30 empty side", gotBody.Comments[2])
		}
		if strings.Contains(rawPayload, "INVALID") {
			t.Fatalf("raw payload leaked invalid side value: %s", rawPayload)
		}
		wantBody := "Summary header.\n\n`internal/auth/session.go`: Document key rotation policy.\n\nFollow up on metrics."
		if gotBody.Body != wantBody {
			t.Fatalf("Body = %q, want %q", gotBody.Body, wantBody)
		}
	})

	t.Run("OnlyLinelessCommentsOmitsCommentsArray", func(t *testing.T) {
		var rawMap map[string]any
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if err := json.NewDecoder(r.Body).Decode(&rawMap); err != nil {
				t.Errorf("decode review payload: %v", err)
			}
			writeJSON(w, http.StatusOK, map[string]any{"id": 101, "state": "COMMENT"})
		}))
		defer srv.Close()
		useTestAPIBase(t, srv.URL)

		p := providers.NewGitHubProvider(srv.Client())
		decision := model.ReviewDecision{
			Action:  "comment",
			Summary: "",
			Comments: []model.ReviewComment{
				{Path: "internal/auth/session.go", Line: 0, Body: "Add README note."},
			},
		}
		if err := p.SubmitDecision(context.Background(), testTokenUserA, "octo/app", "12", decision); err != nil {
			t.Fatalf("SubmitDecision failed: %v", err)
		}
		if _, hasComments := rawMap["comments"]; hasComments {
			t.Fatalf("expected comments field to be omitted when all comments are line-less, got %+v", rawMap)
		}
		if got := rawMap["body"]; got != "`internal/auth/session.go`: Add README note." {
			t.Fatalf("body = %q, want folded path+note", got)
		}
	})

	t.Run("InvalidActionRejectedWithoutHTTPCall", func(t *testing.T) {
		var hits atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			hits.Add(1)
			w.WriteHeader(http.StatusOK)
		}))
		defer srv.Close()
		useTestAPIBase(t, srv.URL)

		p := providers.NewGitHubProvider(srv.Client())
		for _, badAction := range []string{"", "merge", "LGTM", "dismiss"} {
			dec := model.ReviewDecision{Action: badAction, Summary: "nope"}
			err := p.SubmitDecision(context.Background(), testTokenUserA, "octo/app", "12", dec)
			if providers.StatusCode(err) != http.StatusBadRequest {
				t.Fatalf("SubmitDecision(%q): StatusCode = %d, want 400 (err=%v)", badAction, providers.StatusCode(err), err)
			}
		}
		if got := hits.Load(); got != 0 {
			t.Fatalf("expected 0 HTTP calls on invalid review action, got %d", got)
		}
	})

	t.Run("WritebackErrorPropagation", func(t *testing.T) {
		for _, code := range []int{http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusUnprocessableEntity} {
			code := code
			t.Run(fmt.Sprintf("status_%d", code), func(t *testing.T) {
				srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					writeJSON(w, code, map[string]string{"message": "review failed"})
				}))
				defer srv.Close()
				useTestAPIBase(t, srv.URL)

				p := providers.NewGitHubProvider(srv.Client())
				dec := model.ReviewDecision{Action: "request_changes", Summary: "Fix race"}
				err := p.SubmitDecision(context.Background(), testTokenUserA, "octo/app", "12", dec)
				if got := providers.StatusCode(err); got != code {
					t.Fatalf("StatusCode = %d, want %d (err=%v)", got, code, err)
				}
				if strings.Contains(err.Error(), testTokenUserA) {
					t.Fatalf("writeback error leaked token: %q", err.Error())
				}
			})
		}
	})
}
