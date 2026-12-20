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

// AGENT_UNIT: Auto-registered 'ratchet-check' CLI subcommand enforcing and tightening line-count ceilings.
package commands

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"maps"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/planner"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/registry"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/scanner"
)

const ratchetUsage = "Usage: agent-refactor ratchet-check <repo> --baseline <ratchet.json> [--update]"

var _ model.Command = RatchetCommand{}

func init() { registry.RegisterCommand(RatchetCommand{}) }

type ratchetConfig struct {
	DefaultMaxLines       int            `json:"default_max_lines"`
	GrandfatheredCeilings map[string]int `json:"grandfathered_ceilings"`
}

// RatchetCommand verifies production file sizes against a ratchet baseline and optionally tightens ceilings.
type RatchetCommand struct{}

// Name returns the CLI subcommand name.
func (RatchetCommand) Name() string { return "ratchet-check" }

// Summary returns a concise description for root help output.
func (RatchetCommand) Summary() string {
	return "Verify production file line counts against a ratchet baseline"
}

// Run executes the ratchet-check subcommand.
func (RatchetCommand) Run(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("ratchet-check", flag.ContinueOnError)
	baselinePath := fs.String("baseline", "", "path to max_unit_lines_ratchet.json (required)")
	update := fs.Bool("update", false, "persist tightened ceilings for shrunk files when all checks pass")
	pos, code, ok := parseCommandArgs(fs, args, stdout, stderr, ratchetUsage)
	if !ok {
		return code
	}
	if strings.TrimSpace(*baselinePath) == "" {
		fmt.Fprintf(stderr, "error: --baseline is required\n%s\n", ratchetUsage)
		return 2
	}
	repo, code := resolveRepoArg(pos, stderr, ratchetUsage)
	if code != 0 {
		return code
	}
	cfg, err := loadRatchetConfig(*baselinePath)
	if err != nil {
		fmt.Fprintf(stderr, "error: load baseline %q: %v\n", *baselinePath, err)
		return 1
	}
	files, err := scanner.WalkFiles(repo)
	if err != nil {
		fmt.Fprintf(stderr, "error: walk repo failed: %v\n", err)
		return 1
	}
	violations, shrunk, next, prodCount, changed := evaluateRatchet(cfg, files)
	if len(shrunk) > 0 {
		fmt.Fprintln(stdout, strings.Join(shrunk, "\n"))
	}
	if len(violations) > 0 {
		fmt.Fprintf(stderr, "%s\nFAIL: %d ratchet violation(s) across %d production files\n", strings.Join(violations, "\n"), len(violations), prodCount)
		return 1
	}
	if *update && changed {
		updated := ratchetConfig{DefaultMaxLines: cfg.DefaultMaxLines, GrandfatheredCeilings: next}
		if err := writeJSONFile(*baselinePath, updated); err != nil {
			fmt.Fprintf(stderr, "error: update baseline %q: %v\n", *baselinePath, err)
			return 1
		}
		fmt.Fprintf(stdout, "Updated ratchet baseline: %s\n", *baselinePath)
	}
	fmt.Fprintf(stdout, "PASS: %d production files within ratchet ceilings (default_max_lines=%d)\n", prodCount, cfg.DefaultMaxLines)
	return 0
}

func loadRatchetConfig(filePath string) (ratchetConfig, error) {
	var cfg ratchetConfig
	data, err := os.ReadFile(filePath)
	if err == nil {
		err = json.Unmarshal(data, &cfg)
	}
	if err != nil {
		return cfg, err
	}
	if cfg.DefaultMaxLines <= 0 {
		cfg.DefaultMaxLines = planner.DefaultTargetLines
	}
	norm := make(map[string]int, len(cfg.GrandfatheredCeilings))
	for k, v := range cfg.GrandfatheredCeilings {
		if clean := path.Clean(filepath.ToSlash(strings.TrimSpace(k))); clean != "" && clean != "." && v > 0 {
			norm[clean] = v
		}
	}
	cfg.GrandfatheredCeilings = norm
	return cfg, nil
}

func evaluateRatchet(cfg ratchetConfig, files []model.FileMetrics) ([]string, []string, map[string]int, int, bool) {
	next, seen := maps.Clone(cfg.GrandfatheredCeilings), make(map[string]bool, len(files))
	var violations, shrunk, deleted []string
	prodCount, changed := 0, false
	for _, f := range files {
		if f.IsTest {
			continue
		}
		prodCount++
		rel := path.Clean(filepath.ToSlash(f.RelPath))
		seen[rel] = true
		if ceiling, ok := cfg.GrandfatheredCeilings[rel]; ok && f.LineCount > ceiling {
			violations = append(violations, fmt.Sprintf("FAIL: %s grew to %d lines (ceiling %d)", rel, f.LineCount, ceiling))
		} else if ok && f.LineCount < ceiling {
			changed = true
			if f.LineCount <= cfg.DefaultMaxLines {
				delete(next, rel)
				shrunk = append(shrunk, fmt.Sprintf("SHRUNK: %s %d -> %d lines (graduated <= %d)", rel, ceiling, f.LineCount, cfg.DefaultMaxLines))
			} else {
				next[rel] = f.LineCount
				shrunk = append(shrunk, fmt.Sprintf("SHRUNK: %s %d -> %d lines", rel, ceiling, f.LineCount))
			}
		} else if !ok && f.LineCount > cfg.DefaultMaxLines {
			violations = append(violations, fmt.Sprintf("FAIL: %s has %d lines (exceeds default_max_lines %d)", rel, f.LineCount, cfg.DefaultMaxLines))
		}
	}
	for k := range cfg.GrandfatheredCeilings {
		if !seen[k] {
			delete(next, k)
			deleted, changed = append(deleted, k), true
		}
	}
	slices.Sort(deleted)
	for _, k := range deleted {
		shrunk = append(shrunk, fmt.Sprintf("REMOVED: %s no longer present", k))
	}
	return violations, shrunk, next, prodCount, changed
}
