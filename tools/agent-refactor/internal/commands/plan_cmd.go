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

// AGENT_UNIT: Auto-registered 'plan' CLI subcommand generating phased strangler-fig migration plans.
package commands

import (
	"flag"
	"fmt"
	"io"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/planner"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/registry"
)

const planUsage = "Usage: agent-refactor plan <repo> [--max-hotspots 5] [--max-leaves-per-hotspot <N>] [--commits 500] [--json]"

var _ model.Command = PlanCommand{}

func init() {
	registry.RegisterCommand(PlanCommand{})
}

// PlanCommand generates a phased strangler-fig refactoring plan.
type PlanCommand struct{}

// Name returns the CLI subcommand name.
func (PlanCommand) Name() string {
	return "plan"
}

// Summary returns a concise description for root help output.
func (PlanCommand) Summary() string {
	return "Generate a phased strangler-fig refactoring plan for a repository"
}

// Run executes the plan subcommand.
func (PlanCommand) Run(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("plan", flag.ContinueOnError)
	maxHotspots := fs.Int("max-hotspots", planner.DefaultMaxHotspots, "maximum hotspots to decompose")
	maxLeaves := fs.Int("max-leaves-per-hotspot", 0, "maximum Phase 2 leaf tickets per hotspot; omit to scale with file size")
	commits := fs.Int("commits", defaultCommitWindow, "git commit history window for churn analysis")
	asJSON := fs.Bool("json", false, "output MigrationPlan as JSON")

	pos, code, ok := parseCommandArgs(fs, args, stdout, stderr, planUsage)
	if !ok {
		return code
	}
	explicitMaxLeaves := false
	fs.Visit(func(f *flag.Flag) {
		if f.Name == "max-leaves-per-hotspot" {
			explicitMaxLeaves = true
		}
	})
	if *maxHotspots <= 0 {
		fmt.Fprintf(stderr, "error: --max-hotspots must be > 0 (got %d)\n%s\n", *maxHotspots, planUsage)
		return 2
	}
	if explicitMaxLeaves && *maxLeaves <= 0 {
		fmt.Fprintf(stderr, "error: --max-leaves-per-hotspot must be > 0 (got %d)\n%s\n", *maxLeaves, planUsage)
		return 2
	}
	if *commits <= 0 {
		fmt.Fprintf(stderr, "error: --commits must be > 0 (got %d)\n%s\n", *commits, planUsage)
		return 2
	}
	repo, code := resolveRepoArg(pos, stderr, planUsage)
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
	if *asJSON {
		if err := writeJSON(stdout, plan); err != nil {
			fmt.Fprintf(stderr, "error: encode plan JSON: %v\n", err)
			return 1
		}
		return 0
	}

	printPlanSummary(stdout, plan)
	return 0
}

func printPlanSummary(w io.Writer, plan model.MigrationPlan) {
	phaseCounts := [4]int{}
	for _, tk := range plan.Tickets {
		if tk.Phase >= 0 && tk.Phase < len(phaseCounts) {
			phaseCounts[tk.Phase]++
		}
	}

	fmt.Fprintf(w, "Repository:            %s\n", plan.RepoRoot)
	fmt.Fprintf(w, "Agent-Readiness Score: %d/100\n", plan.Readiness.Score)
	fmt.Fprintf(w, "Total Tickets:         %d\n", len(plan.Tickets))
	fmt.Fprintf(w, "Parallel Lane Width:   %d (Phase 2 disjoint leaf tickets)\n", phaseCounts[2])
	fmt.Fprintf(w, "Ratchet Ceilings:      %d\n\n", len(plan.RatchetCeilings))

	fmt.Fprintln(w, "Phased Wave Breakdown:")
	fmt.Fprintf(w, "  Phase 0 (characterization):         %d\n", phaseCounts[0])
	fmt.Fprintf(w, "  Phase 1 (contracts-and-registry):   %d\n", phaseCounts[1])
	fmt.Fprintf(w, "  Phase 2 (parallel-leaf-extraction): %d\n", phaseCounts[2])
	fmt.Fprintf(w, "  Phase 3 (slim-facade-and-lock):     %d\n", phaseCounts[3])

	fmt.Fprintln(w, "\nLocked Wiring Files:")
	if len(plan.LockedWiringFiles) == 0 {
		fmt.Fprintln(w, "  - None")
		return
	}
	for _, f := range plan.LockedWiringFiles {
		fmt.Fprintf(w, "  - %s\n", f)
	}
}
