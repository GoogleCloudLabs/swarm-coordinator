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
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/registry"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/server"
)

func initTestRepo(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	run := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=Test", "GIT_AUTHOR_EMAIL=test@example.com",
			"GIT_COMMITTER_NAME=Test", "GIT_COMMITTER_EMAIL=test@example.com",
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
		}
	}
	run("init", "-b", "main")
	if err := os.WriteFile(filepath.Join(dir, "sample.go"), []byte("line1\nline2\nline3\nline4\nline5\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	run("add", "sample.go")
	run("commit", "-m", "init")
	return dir
}

func TestContextRouteLocalAndValidation(t *testing.T) {
	repo := initTestRepo(t)
	mux := http.NewServeMux()
	registry.MountRoutes(mux)

	orig := server.GetOAuthConfig()
	t.Cleanup(func() { server.SetOAuthConfig(orig) })

	server.SetOAuthConfig(server.OAuthConfig{Mode: "hosted"})
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/review/context?path=sample.go&start=2&end=4", nil))
	if rec.Code != http.StatusNotImplemented {
		t.Fatalf("hosted status = %d, want %d", rec.Code, http.StatusNotImplemented)
	}

	server.SetOAuthConfig(server.OAuthConfig{Mode: "local", LocalRepoPath: repo})

	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/review/context?ref=main&path=sample.go&start=2&end=4", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("local status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var payload struct {
		Path  string   `json:"path"`
		Start int      `json:"start"`
		Lines []string `json:"lines"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if payload.Start != 2 || len(payload.Lines) != 3 || payload.Lines[0] != "line2" || payload.Lines[2] != "line4" {
		t.Fatalf("unexpected context payload: %+v", payload)
	}

	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/review/context?ref=main&path=../etc/passwd&start=1&end=2", nil))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("path traversal status = %d, want 400", rec.Code)
	}
}
