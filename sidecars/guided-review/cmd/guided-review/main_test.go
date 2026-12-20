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

package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/server"
)

func TestParseCLIArgs_ServeAndRootFlags(t *testing.T) {
	repoDir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatalf("eval symlinks: %v", err)
	}
	origWD, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	t.Cleanup(func() { _ = os.Chdir(origWD) })

	parentDir := filepath.Dir(repoDir)
	relName := filepath.Base(repoDir)
	if err := os.Chdir(parentDir); err != nil {
		t.Fatalf("chdir %s: %v", parentDir, err)
	}

	tests := []struct {
		name        string
		args        []string
		wantVersion bool
		wantAddr    string
		wantRepo    string
	}{
		{name: "version_flag", args: []string{"--version"}, wantVersion: true},
		{name: "version_single_dash", args: []string{"-version"}, wantVersion: true},
		{name: "version_subcommand", args: []string{"version"}, wantVersion: true},
		{name: "default_no_args", args: nil, wantAddr: ":8080", wantRepo: ""},
		{name: "root_addr_only", args: []string{"-addr", ":9000"}, wantAddr: ":9000", wantRepo: ""},
		{name: "root_repo_and_addr", args: []string{"--repo", repoDir, "--addr", "127.0.0.1:9191"}, wantAddr: "127.0.0.1:9191", wantRepo: repoDir},
		{name: "serve_repo_default_addr", args: []string{"serve", "--repo", repoDir}, wantAddr: ":8080", wantRepo: repoDir},
		{name: "serve_relative_repo_and_addr", args: []string{"serve", "--repo", relName, "--addr", ":8085"}, wantAddr: ":8085", wantRepo: repoDir},
		{name: "serve_addr_before_repo", args: []string{"serve", "--addr", ":8086", "--repo=" + repoDir}, wantAddr: ":8086", wantRepo: repoDir},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			var errOut bytes.Buffer
			cfg, err := parseCLIArgs(tc.args, &errOut)
			if err != nil {
				t.Fatalf("parseCLIArgs(%v) unexpected error: %v (stderr=%q)", tc.args, err, errOut.String())
			}
			if cfg.ShowVersion != tc.wantVersion {
				t.Errorf("ShowVersion = %v, want %v", cfg.ShowVersion, tc.wantVersion)
			}
			if cfg.Addr != tc.wantAddr {
				t.Errorf("Addr = %q, want %q", cfg.Addr, tc.wantAddr)
			}
			if cfg.Repo != tc.wantRepo {
				t.Errorf("Repo = %q, want %q", cfg.Repo, tc.wantRepo)
			}
		})
	}
}

func TestParseCLIArgs_RejectsInvalidInput(t *testing.T) {
	tmpDir := t.TempDir()
	regularFile := filepath.Join(tmpDir, "file.txt")
	if err := os.WriteFile(regularFile, []byte("hello"), 0o644); err != nil {
		t.Fatalf("write regular file: %v", err)
	}
	missingDir := filepath.Join(tmpDir, "does-not-exist")

	tests := []struct {
		name string
		args []string
	}{
		{name: "missing_repo_value", args: []string{"serve", "--repo"}},
		{name: "empty_explicit_repo", args: []string{"serve", "--repo="}},
		{name: "unknown_flag_serve", args: []string{"serve", "--nope"}},
		{name: "unknown_flag_root", args: []string{"--nope"}},
		{name: "unexpected_subcommand", args: []string{"bogus"}},
		{name: "unexpected_trailing_arg", args: []string{"serve", "--repo", tmpDir, "extra"}},
		{name: "missing_repo_dir", args: []string{"serve", "--repo", missingDir}},
		{name: "repo_is_regular_file", args: []string{"serve", "--repo", regularFile}},
		{name: "empty_addr", args: []string{"serve", "--addr="}},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			var errOut bytes.Buffer
			if _, err := parseCLIArgs(tc.args, &errOut); err == nil {
				t.Fatalf("parseCLIArgs(%v) succeeded, want error", tc.args)
			}
		})
	}
}

func TestRun_ServeRepoReloadsEnvAndServesLocalRepo(t *testing.T) {
	origCfg := server.GetOAuthConfig()
	t.Cleanup(func() { server.SetOAuthConfig(origCfg) })

	// Simulate an already-loaded hosted OAuth config from package init().
	t.Setenv("GUIDED_REVIEW_MODE", "hosted")
	t.Setenv("GUIDED_REVIEW_REPO", ".")
	t.Setenv("GITHUB_CLIENT_ID", "hosted-client-id-0001")
	server.SetOAuthConfig(server.LoadOAuthConfigFromEnv())
	if server.IsLocalMode() {
		t.Fatalf("precondition failed: expected hosted mode before serve --repo")
	}

	repoDir, _ := initLocalE2ERepo(t)
	var out, errOut bytes.Buffer
	var capturedSrv *http.Server

	code := run(
		[]string{"serve", "--repo", repoDir, "--addr", "127.0.0.1:0"},
		&out,
		&errOut,
		func(s *http.Server) error {
			capturedSrv = s
			return http.ErrServerClosed
		},
	)
	if code != 0 {
		t.Fatalf("run() exit code = %d, want 0; stderr=%q", code, errOut.String())
	}
	if capturedSrv == nil || capturedSrv.Addr != "127.0.0.1:0" {
		t.Fatalf("captured server = %+v, want Addr 127.0.0.1:0", capturedSrv)
	}
	if got := os.Getenv("GUIDED_REVIEW_MODE"); got != "local" {
		t.Errorf("GUIDED_REVIEW_MODE = %q, want local", got)
	}
	if got := os.Getenv("GUIDED_REVIEW_REPO"); got != repoDir {
		t.Errorf("GUIDED_REVIEW_REPO = %q, want %q", got, repoDir)
	}
	if !server.IsLocalMode() || server.LocalRepoPath() != repoDir {
		t.Fatalf("reloaded server config = %+v, want local mode with repo %q", server.GetOAuthConfig(), repoDir)
	}

	// Verify /api/me and /api/heads on the constructed handler reflect the reloaded local repo.
	meRec := httptest.NewRecorder()
	capturedSrv.Handler.ServeHTTP(meRec, httptest.NewRequest(http.MethodGet, "/api/me", nil))
	if meRec.Code != http.StatusOK {
		t.Fatalf("GET /api/me status = %d, want 200; body=%q", meRec.Code, meRec.Body.String())
	}
	var me struct {
		Authenticated bool   `json:"authenticated"`
		Mode          string `json:"mode"`
	}
	if err := json.Unmarshal(meRec.Body.Bytes(), &me); err != nil {
		t.Fatalf("decode /api/me: %v", err)
	}
	if !me.Authenticated || me.Mode != "local" {
		t.Fatalf("/api/me = %+v, want authenticated local mode", me)
	}

	headsRec := httptest.NewRecorder()
	capturedSrv.Handler.ServeHTTP(headsRec, httptest.NewRequest(http.MethodGet, "/api/heads", nil))
	if headsRec.Code != http.StatusOK {
		t.Fatalf("GET /api/heads status = %d, want 200; body=%q", headsRec.Code, headsRec.Body.String())
	}
	var heads struct {
		Heads []string `json:"heads"`
		Repo  string   `json:"repo"`
	}
	if err := json.Unmarshal(headsRec.Body.Bytes(), &heads); err != nil {
		t.Fatalf("decode /api/heads: %v", err)
	}
	if heads.Repo != repoDir || !slices.Contains(heads.Heads, "preview/wave-1") {
		t.Fatalf("/api/heads = %+v, want repo %q with preview/wave-1", heads, repoDir)
	}
}

func TestRun_VersionAndErrorExitCodes(t *testing.T) {
	noopServe := func(*http.Server) error {
		t.Fatalf("serve should not be called")
		return nil
	}

	for _, arg := range []string{"--version", "version"} {
		t.Run("version_"+arg, func(t *testing.T) {
			var out, errOut bytes.Buffer
			code := run([]string{arg}, &out, &errOut, noopServe)
			if code != 0 {
				t.Fatalf("run(%q) exit code = %d, want 0", arg, code)
			}
			if got := strings.TrimSpace(out.String()); got != "guided-review "+version {
				t.Errorf("stdout = %q, want %q", got, "guided-review "+version)
			}
		})
	}

	t.Run("unknown_flag_nonzero", func(t *testing.T) {
		var out, errOut bytes.Buffer
		if code := run([]string{"serve", "--unknown"}, &out, &errOut, noopServe); code == 0 {
			t.Fatalf("expected non-zero exit code for unknown flag")
		}
		if errOut.Len() == 0 {
			t.Errorf("expected diagnostic output on stderr")
		}
	})

	t.Run("missing_repo_nonzero", func(t *testing.T) {
		var out, errOut bytes.Buffer
		missing := filepath.Join(t.TempDir(), "missing")
		if code := run([]string{"serve", "--repo", missing}, &out, &errOut, noopServe); code == 0 {
			t.Fatalf("expected non-zero exit code for missing repo directory")
		}
		if !strings.Contains(errOut.String(), "invalid --repo") {
			t.Errorf("stderr = %q, want invalid --repo message", errOut.String())
		}
	})
}
