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

// AGENT_UNIT: Auto-registered 'scan' CLI subcommand reporting repository readiness and hotspots.
package commands

import (
	"flag"
	"fmt"
	"io"
	"strings"
	"text/tabwriter"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/registry"
)

const scanUsage = "Usage: agent-refactor scan <repo> [--json] [--commits 500]"

var _ model.Command = ScanCommand{}

func init() {
	registry.RegisterCommand(ScanCommand{})
}

// ScanCommand runs repository scanning and readiness scoring.
type ScanCommand struct{}

// Name returns the CLI subcommand name.
func (ScanCommand) Name() string {
	return "scan"
}

// Summary returns a concise description for root help output.
func (ScanCommand) Summary() string {
	return "Scan a repository and report its Agent-Readiness score and hotspots"
}

// Run executes the scan subcommand.
func (ScanCommand) Run(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("scan", flag.ContinueOnError)
	asJSON := fs.Bool("json", false, "output ReadinessReport as JSON")
	commits := fs.Int("commits", defaultCommitWindow, "git commit history window for churn analysis")

	pos, code, ok := parseCommandArgs(fs, args, stdout, stderr, scanUsage)
	if !ok {
		return code
	}
	if *commits <= 0 {
		fmt.Fprintf(stderr, "error: --commits must be > 0 (got %d)\n%s\n", *commits, scanUsage)
		return 2
	}
	repo, code := resolveRepoArg(pos, stderr, scanUsage)
	if code != 0 {
		return code
	}

	report, err := scanAndScore(repo, *commits)
	if err != nil {
		fmt.Fprintf(stderr, "error: scan failed: %v\n", err)
		return 1
	}
	if *asJSON {
		if err := writeJSON(stdout, report); err != nil {
			fmt.Fprintf(stderr, "error: encode scan JSON: %v\n", err)
			return 1
		}
		return 0
	}

	printScanTable(stdout, report)
	return 0
}

func printScanTable(w io.Writer, r model.ReadinessReport) {
	fmt.Fprintf(w, "Repository:            %s\n", r.RepoRoot)
	fmt.Fprintf(w, "Agent-Readiness Score: %d/100\n", r.Score)
	fmt.Fprintf(w, "Production Files:      %d (%d lines, median %.1fL, max %dL)\n",
		r.TotalProdFiles, r.TotalProdLines, r.MedianProdLines, r.MaxProdLines)
	fmt.Fprintf(w, "Files > 300L / > 500L: %d / %d\n", r.FilesOver300, r.FilesOver500)
	fmt.Fprintf(w, "Generated Left Out:    %d\n", r.GeneratedFilesSkipped)

	if len(r.Hotspots) == 0 {
		fmt.Fprintln(w, "\nTop Hotspots: none (all production files <= 300 lines)")
		return
	}

	fmt.Fprintln(w, "\nTop Hotspots:")
	tw := tabwriter.NewWriter(w, 0, 2, 2, ' ', 0)
	fmt.Fprintln(tw, "FILE\tLINES\tCOMMITS\tFAN-IN\tROI\tREASONS")
	limit := min(len(r.Hotspots), 10)
	for _, h := range r.Hotspots[:limit] {
		fmt.Fprintf(tw, "%s\t%d\t%d\t%d\t%.1f\t%s\n",
			h.RelPath, h.LineCount, h.CommitsInWindow, h.ImportFanIn, h.ROIScore, strings.Join(h.Reasons, "; "))
	}
	_ = tw.Flush()
}
