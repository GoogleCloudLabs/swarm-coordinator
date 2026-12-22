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

// AGENT_UNIT: Auto-registered 'emit' CLI subcommand materializing refactoring plan artifacts via emitters.
package commands

import (
	"flag"
	"fmt"
	"io"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/planner"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/registry"
)

const (
	emitUsage          = "Usage: agent-refactor emit <repo> --out <dir> [--formats markdown,github-json,ratchet,graph,capsule] [--compact] [--max-hotspots 5] [--max-leaves-per-hotspot <N>]"
	defaultEmitFormats = "markdown,github-json,ratchet,graph,capsule"
)

type compactGraphEmitter interface {
	EmitCompact(plan model.MigrationPlan, outDir string) ([]string, error)
}

var _ model.Command = EmitCommand{}

func init() {
	registry.RegisterCommand(EmitCommand{})
}

// EmitCommand generates a migration plan and invokes selected auto-registered emitters.
type EmitCommand struct{}

// Name returns the CLI subcommand name.
func (EmitCommand) Name() string {
	return "emit"
}

// Summary returns a concise description for root help output.
func (EmitCommand) Summary() string {
	return "Emit refactoring backlog, ratchet baseline, and coordinator artifacts"
}

// Run executes the emit subcommand.
func (EmitCommand) Run(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("emit", flag.ContinueOnError)
	outDir := fs.String("out", "", "output directory for generated artifacts (required)")
	formatsRaw := fs.String("formats", defaultEmitFormats, "comma-separated emitter formats")
	maxHotspots := fs.Int("max-hotspots", planner.DefaultMaxHotspots, "maximum hotspots to decompose")
	maxLeaves := fs.Int("max-leaves-per-hotspot", 0, "maximum Phase 2 leaf tickets per hotspot; omit to scale with file size")
	commits := fs.Int("commits", defaultCommitWindow, "git commit history window for churn analysis")
	compact := fs.Bool("compact", false, "emit compact 1-line-per-node .agent/graph.json for the graph emitter")

	pos, code, ok := parseCommandArgs(fs, args, stdout, stderr, emitUsage)
	if !ok {
		return code
	}
	explicitMaxLeaves := false
	fs.Visit(func(f *flag.Flag) {
		if f.Name == "max-leaves-per-hotspot" {
			explicitMaxLeaves = true
		}
	})
	if strings.TrimSpace(*outDir) == "" {
		fmt.Fprintf(stderr, "error: --out is required\n%s\n", emitUsage)
		return 2
	}
	if *maxHotspots <= 0 {
		fmt.Fprintf(stderr, "error: --max-hotspots must be > 0 (got %d)\n%s\n", *maxHotspots, emitUsage)
		return 2
	}
	if explicitMaxLeaves && *maxLeaves <= 0 {
		fmt.Fprintf(stderr, "error: --max-leaves-per-hotspot must be > 0 (got %d)\n%s\n", *maxLeaves, emitUsage)
		return 2
	}
	if *commits <= 0 {
		fmt.Fprintf(stderr, "error: --commits must be > 0 (got %d)\n%s\n", *commits, emitUsage)
		return 2
	}
	selected, err := resolveEmitters(*formatsRaw)
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n%s\n", err, emitUsage)
		return 2
	}
	repo, code := resolveRepoArg(pos, stderr, emitUsage)
	if code != 0 {
		return code
	}

	report, err := scanAndScore(repo, *commits)
	if err != nil {
		fmt.Fprintf(stderr, "error: scan failed: %v\n", err)
		return 1
	}
	opts := planner.PlanOptions{MaxHotspots: *maxHotspots, MaxLeavesPerHotspot: *maxLeaves}
	plan, err := planner.BuildPlanWithOptions(report, opts)
	if err != nil {
		fmt.Fprintf(stderr, "error: build plan failed: %v\n", err)
		return 1
	}

	for _, em := range selected {
		var paths []string
		if ce, ok := em.(compactGraphEmitter); *compact && ok {
			paths, err = ce.EmitCompact(plan, *outDir)
		} else {
			paths, err = em.Emit(plan, *outDir)
		}
		if err != nil {
			fmt.Fprintf(stderr, "error: emitter %q failed: %v\n", em.Name(), err)
			return 1
		}
		for _, p := range paths {
			fmt.Fprintln(stdout, p)
		}
	}
	return 0
}

func resolveEmitters(raw string) ([]model.Emitter, error) {
	seen := make(map[string]bool)
	var out []model.Emitter
	for _, part := range strings.Split(raw, ",") {
		name := strings.ToLower(strings.TrimSpace(part))
		if name == "" || seen[name] {
			continue
		}
		em, ok := registry.EmitterByName(name)
		if !ok {
			available := strings.Join(registry.Emitters(), ", ")
			return nil, fmt.Errorf("unknown format %q (available: %s)", name, available)
		}
		seen[name] = true
		out = append(out, em)
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("--formats must specify at least one emitter format")
	}
	return out, nil
}
