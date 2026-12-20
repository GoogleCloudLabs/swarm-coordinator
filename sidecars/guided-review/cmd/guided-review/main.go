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

// AGENT_UNIT: guided-review-cli | CLI entrypoint supporting serve --repo, version, and HTTP server startup.
package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	_ "github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/providers"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/registry"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/server"
)

const version = "0.1.0"

type cliConfig struct {
	ShowVersion bool
	Addr        string
	Repo        string
}

func buildMux() *http.ServeMux {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/health", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{"status":"ok","version":%q}`, version)
	})
	registry.MountRoutes(mux)
	return mux
}

func parseCLIArgs(args []string, errOut io.Writer) (cliConfig, error) {
	if len(args) > 0 && (args[0] == "--version" || args[0] == "-version" || args[0] == "version") {
		cfg := cliConfig{ShowVersion: true}
		return cfg, nil
	}
	name, flagArgs := "guided-review", args
	if len(args) > 0 && args[0] == "serve" {
		name, flagArgs = "guided-review serve", args[1:]
	}

	fs := flag.NewFlagSet(name, flag.ContinueOnError)
	if errOut != nil {
		fs.SetOutput(errOut)
	}
	addr := fs.String("addr", ":8080", "HTTP listen address")
	repo := fs.String("repo", "", "Local Git repository path (enables local mode)")
	if err := fs.Parse(flagArgs); err != nil {
		return cliConfig{}, err
	}
	if fs.NArg() > 0 {
		return cliConfig{}, fmt.Errorf("unexpected argument %q", fs.Arg(0))
	}

	repoFlagSet := false
	fs.Visit(func(f *flag.Flag) {
		if f.Name == "repo" {
			repoFlagSet = true
		}
	})
	trimmedRepo := strings.TrimSpace(*repo)
	if repoFlagSet && trimmedRepo == "" {
		return cliConfig{}, errors.New("--repo requires a non-empty directory path")
	}
	resolvedRepo := ""
	if trimmedRepo != "" {
		var err error
		resolvedRepo, err = resolveRepoDir(trimmedRepo)
		if err != nil {
			return cliConfig{}, err
		}
	}
	trimmedAddr := strings.TrimSpace(*addr)
	if trimmedAddr == "" {
		return cliConfig{}, errors.New("--addr requires a non-empty listen address")
	}
	cfg := cliConfig{Addr: trimmedAddr, Repo: resolvedRepo}
	return cfg, nil
}

func resolveRepoDir(raw string) (string, error) {
	absPath, err := filepath.Abs(raw)
	if err != nil {
		return "", fmt.Errorf("resolve --repo %q: %w", raw, err)
	}
	info, err := os.Stat(absPath)
	if err != nil {
		return "", fmt.Errorf("invalid --repo %q: %w", raw, err)
	}
	if !info.IsDir() {
		return "", fmt.Errorf("invalid --repo %q: path is not a directory", raw)
	}
	return absPath, nil
}

func applyCLIConfig(cfg cliConfig) error {
	if cfg.Repo == "" {
		return nil
	}
	if err := os.Setenv("GUIDED_REVIEW_MODE", "local"); err != nil {
		return fmt.Errorf("set GUIDED_REVIEW_MODE: %w", err)
	}
	if err := os.Setenv("GUIDED_REVIEW_REPO", cfg.Repo); err != nil {
		return fmt.Errorf("set GUIDED_REVIEW_REPO: %w", err)
	}
	server.SetOAuthConfig(server.LoadOAuthConfigFromEnv())
	return nil
}

func run(args []string, out, errOut io.Writer, serve func(*http.Server) error) int {
	cfg, err := parseCLIArgs(args, errOut)
	if err != nil {
		if !errors.Is(err, flag.ErrHelp) {
			_, _ = fmt.Fprintf(errOut, "argument error: %v\n", err)
		}
		return 2
	}
	if cfg.ShowVersion {
		_, _ = fmt.Fprintf(out, "guided-review %s\n", version)
		return 0
	}
	if err := applyCLIConfig(cfg); err != nil {
		_, _ = fmt.Fprintf(errOut, "config error: %v\n", err)
		return 1
	}
	srv := &http.Server{Addr: cfg.Addr, Handler: buildMux(), ReadHeaderTimeout: 10 * time.Second}
	_, _ = fmt.Fprintf(out, "guided-review %s listening on %s\n", version, cfg.Addr)
	if err := serve(srv); err != nil && err != http.ErrServerClosed {
		_, _ = fmt.Fprintf(errOut, "server error: %v\n", err)
		return 1
	}
	return 0
}

func main() {
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr, func(s *http.Server) error {
		return s.ListenAndServe()
	}))
}
