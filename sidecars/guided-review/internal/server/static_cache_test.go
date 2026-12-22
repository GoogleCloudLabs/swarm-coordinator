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
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"
)

// AC1 & AC3: Disk SPA serves index.html with Cache-Control: no-cache and nosniff,
// while leaving hashed /assets/* files free of no-cache.
func TestStaticSPA_CacheHeaders_DiskMode(t *testing.T) {
	distDir := t.TempDir()
	assetsDir := filepath.Join(distDir, "assets")
	if err := os.MkdirAll(assetsDir, 0o755); err != nil {
		t.Fatalf("mkdir assets: %v", err)
	}

	const indexBody = "<!doctype html><html><body>Disk SPA Index #242</body></html>"
	const jsBody = "console.log('disk-asset');"
	const cssBody = "body { margin: 0; }"

	indexPath := filepath.Join(distDir, "index.html")
	if err := os.WriteFile(indexPath, []byte(indexBody), 0o644); err != nil {
		t.Fatalf("write index.html: %v", err)
	}
	if err := os.WriteFile(filepath.Join(assetsDir, "app-abc123.js"), []byte(jsBody), 0o644); err != nil {
		t.Fatalf("write app-abc123.js: %v", err)
	}
	if err := os.WriteFile(filepath.Join(assetsDir, "app-abc123.css"), []byte(cssBody), 0o644); err != nil {
		t.Fatalf("write app-abc123.css: %v", err)
	}
	if err := os.Symlink(indexPath, filepath.Join(distDir, "entry.html")); err != nil {
		t.Fatalf("symlink entry.html: %v", err)
	}

	withSavedDistDir(t, distDir)
	withSavedEmbeddedFS(t, nil)
	mux := newTestMux(t)

	// AC1: index.html routes (root, explicit /index.html, local SPA route, GitHub PR alias, in-dist symlink).
	for _, tc := range []struct {
		method string
		path   string
	}{
		{method: http.MethodGet, path: "/"},
		{method: http.MethodGet, path: "/index.html"},
		{method: http.MethodHead, path: "/index.html"},
		{method: http.MethodGet, path: "/local/HEAD~3..HEAD"},
		{method: http.MethodGet, path: "/owner/repo/pull/1"},
		{method: http.MethodGet, path: "/entry.html"},
	} {
		t.Run(tc.method+"_"+tc.path, func(t *testing.T) {
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, httptest.NewRequest(tc.method, tc.path, nil))
			if rec.Code != http.StatusOK {
				t.Fatalf("%s %s status = %d, want 200 (Location=%q body=%q)",
					tc.method, tc.path, rec.Code, rec.Header().Get("Location"), rec.Body.String())
			}
			if got := rec.Header().Get("Cache-Control"); got != "no-cache" {
				t.Errorf("%s %s Cache-Control = %q, want %q", tc.method, tc.path, got, "no-cache")
			}
			if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
				t.Errorf("%s %s X-Content-Type-Options = %q, want %q", tc.method, tc.path, got, "nosniff")
			}
			if got := rec.Header().Get("Content-Type"); !strings.HasPrefix(got, "text/html") {
				t.Errorf("%s %s Content-Type = %q, want text/html prefix", tc.method, tc.path, got)
			}
			if tc.method == http.MethodGet && !strings.Contains(rec.Body.String(), "Disk SPA Index #242") {
				t.Errorf("%s %s body = %q, want index.html marker", tc.method, tc.path, rec.Body.String())
			}
		})
	}

	// AC1 revalidation: conditional GET returns 304 Not Modified while keeping Cache-Control: no-cache.
	t.Run("conditional_revalidation_304", func(t *testing.T) {
		first := httptest.NewRecorder()
		mux.ServeHTTP(first, httptest.NewRequest(http.MethodGet, "/index.html", nil))
		lastMod := first.Header().Get("Last-Modified")
		if first.Code != http.StatusOK || lastMod == "" {
			t.Fatalf("initial GET /index.html status=%d Last-Modified=%q, want 200 with Last-Modified", first.Code, lastMod)
		}
		req := httptest.NewRequest(http.MethodGet, "/index.html", nil)
		req.Header.Set("If-Modified-Since", lastMod)
		second := httptest.NewRecorder()
		mux.ServeHTTP(second, req)
		if second.Code != http.StatusNotModified {
			t.Fatalf("conditional GET /index.html status = %d, want 304", second.Code)
		}
		if got := second.Header().Get("Cache-Control"); got != "no-cache" {
			t.Errorf("304 Cache-Control = %q, want %q", got, "no-cache")
		}
		if got := second.Header().Get("X-Content-Type-Options"); got != "nosniff" {
			t.Errorf("304 X-Content-Type-Options = %q, want %q", got, "nosniff")
		}
	})

	// AC3: Hashed assets under /assets/ do not receive Cache-Control: no-cache.
	for _, tc := range []struct {
		path     string
		wantBody string
	}{
		{path: "/assets/app-abc123.js", wantBody: jsBody},
		{path: "/assets/app-abc123.css", wantBody: cssBody},
	} {
		t.Run("asset_"+tc.path, func(t *testing.T) {
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, tc.path, nil))
			if rec.Code != http.StatusOK {
				t.Fatalf("GET %s status = %d, want 200", tc.path, rec.Code)
			}
			if rec.Body.String() != tc.wantBody {
				t.Errorf("GET %s body = %q, want %q", tc.path, rec.Body.String(), tc.wantBody)
			}
			if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
				t.Errorf("GET %s X-Content-Type-Options = %q, want nosniff", tc.path, got)
			}
			cc := strings.ToLower(rec.Header().Get("Cache-Control"))
			if strings.Contains(cc, "no-cache") || strings.Contains(cc, "no-store") {
				t.Errorf("GET %s Cache-Control = %q, must not disable caching on hashed assets", tc.path, rec.Header().Get("Cache-Control"))
			}
		})
	}
}

// AC2 & AC3: Embedded SPA serves index.html with Cache-Control: no-cache and nosniff,
// while leaving hashed /assets/* files free of no-cache.
func TestStaticSPA_CacheHeaders_EmbeddedMode(t *testing.T) {
	origWD, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	t.Cleanup(func() { _ = os.Chdir(origWD) })
	if err := os.Chdir(t.TempDir()); err != nil {
		t.Fatalf("chdir temp dir: %v", err)
	}

	modTime := time.Date(2026, 4, 1, 12, 0, 0, 0, time.UTC)
	const indexBody = "<!doctype html><html><body>Embedded SPA Index #242</body></html>"
	const jsBody = "console.log('embedded-asset');"
	const cssBody = "body { padding: 0; }"

	embeddedFS := fstest.MapFS{
		"index.html":            &fstest.MapFile{Data: []byte(indexBody), ModTime: modTime},
		"assets/app-abc123.js":  &fstest.MapFile{Data: []byte(jsBody), ModTime: modTime},
		"assets/app-abc123.css": &fstest.MapFile{Data: []byte(cssBody), ModTime: modTime},
	}

	withSavedDistDir(t, "")
	t.Setenv("GUIDED_REVIEW_DIST_DIR", "")
	withSavedEmbeddedFS(t, embeddedFS)
	mux := newTestMux(t)

	// AC2: index.html routes in embedded mode.
	for _, tc := range []struct {
		method string
		path   string
	}{
		{method: http.MethodGet, path: "/"},
		{method: http.MethodGet, path: "/index.html"},
		{method: http.MethodHead, path: "/index.html"},
		{method: http.MethodGet, path: "/local/HEAD~3..HEAD"},
		{method: http.MethodGet, path: "/owner/repo/pull/1"},
	} {
		t.Run(tc.method+"_"+tc.path, func(t *testing.T) {
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, httptest.NewRequest(tc.method, tc.path, nil))
			if rec.Code != http.StatusOK {
				t.Fatalf("%s %s status = %d, want 200 (Location=%q body=%q)",
					tc.method, tc.path, rec.Code, rec.Header().Get("Location"), rec.Body.String())
			}
			if got := rec.Header().Get("Cache-Control"); got != "no-cache" {
				t.Errorf("%s %s Cache-Control = %q, want %q", tc.method, tc.path, got, "no-cache")
			}
			if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
				t.Errorf("%s %s X-Content-Type-Options = %q, want %q", tc.method, tc.path, got, "nosniff")
			}
			if got := rec.Header().Get("Content-Type"); !strings.HasPrefix(got, "text/html") {
				t.Errorf("%s %s Content-Type = %q, want text/html prefix", tc.method, tc.path, got)
			}
			if tc.method == http.MethodGet && !strings.Contains(rec.Body.String(), "Embedded SPA Index #242") {
				t.Errorf("%s %s body = %q, want embedded index.html marker", tc.method, tc.path, rec.Body.String())
			}
		})
	}

	// AC2 revalidation: conditional GET returns 304 Not Modified with Cache-Control: no-cache.
	t.Run("conditional_revalidation_304", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/index.html", nil)
		req.Header.Set("If-Modified-Since", modTime.UTC().Format(http.TimeFormat))
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusNotModified {
			t.Fatalf("conditional GET /index.html status = %d, want 304", rec.Code)
		}
		if got := rec.Header().Get("Cache-Control"); got != "no-cache" {
			t.Errorf("304 Cache-Control = %q, want %q", got, "no-cache")
		}
		if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
			t.Errorf("304 X-Content-Type-Options = %q, want %q", got, "nosniff")
		}
	})

	// AC3: Hashed assets under /assets/ do not receive Cache-Control: no-cache.
	for _, tc := range []struct {
		path     string
		wantBody string
	}{
		{path: "/assets/app-abc123.js", wantBody: jsBody},
		{path: "/assets/app-abc123.css", wantBody: cssBody},
	} {
		t.Run("asset_"+tc.path, func(t *testing.T) {
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, tc.path, nil))
			if rec.Code != http.StatusOK {
				t.Fatalf("GET %s status = %d, want 200", tc.path, rec.Code)
			}
			if rec.Body.String() != tc.wantBody {
				t.Errorf("GET %s body = %q, want %q", tc.path, rec.Body.String(), tc.wantBody)
			}
			if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
				t.Errorf("GET %s X-Content-Type-Options = %q, want nosniff", tc.path, got)
			}
			cc := strings.ToLower(rec.Header().Get("Cache-Control"))
			if strings.Contains(cc, "no-cache") || strings.Contains(cc, "no-store") {
				t.Errorf("GET %s Cache-Control = %q, must not disable caching on hashed assets", tc.path, rec.Header().Get("Cache-Control"))
			}
		})
	}
}
