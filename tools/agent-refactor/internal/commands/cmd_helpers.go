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

// AGENT_UNIT: Shared CLI argument reordering, flag parsing, JSON output, and repo scan helpers.
package commands

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/planner"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/scanner"
)

const defaultCommitWindow = 500

type boolFlagValue interface {
	IsBoolFlag() bool
}

func isBoolFlag(f *flag.Flag) bool {
	bf, ok := f.Value.(boolFlagValue)
	return ok && bf.IsBoolFlag()
}

// reorderArgs moves flag tokens ahead of positional arguments so flags work before or after <repo>.
func reorderArgs(fs *flag.FlagSet, args []string) []string {
	var flags, pos []string
	missingVal := false
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			pos = append(pos, args[i+1:]...)
			break
		}
		if len(arg) > 1 && arg[0] == '-' {
			flags = append(flags, arg)
			if !strings.Contains(arg, "=") {
				name := strings.TrimPrefix(strings.TrimPrefix(arg, "-"), "-")
				if f := fs.Lookup(name); f != nil && !isBoolFlag(f) {
					if i+1 < len(args) {
						i++
						flags = append(flags, args[i])
					} else {
						missingVal = true
					}
				}
			}
			continue
		}
		pos = append(pos, arg)
	}
	if missingVal || len(pos) == 0 {
		return flags
	}
	out := make([]string, 0, len(flags)+1+len(pos))
	out = append(out, flags...)
	out = append(out, "--")
	out = append(out, pos...)
	return out
}

func parseCommandArgs(fs *flag.FlagSet, args []string, stdout, stderr io.Writer, usage string) ([]string, int, bool) {
	fs.SetOutput(stderr)
	fs.Usage = func() {}
	err := fs.Parse(reorderArgs(fs, args))
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			fmt.Fprintln(stdout, usage)
			fs.SetOutput(stdout)
			fs.PrintDefaults()
			return nil, 0, false
		}
		fmt.Fprintln(stderr, usage)
		return nil, 2, false
	}
	return fs.Args(), 0, true
}

func resolveRepoArg(pos []string, stderr io.Writer, usage string) (string, int) {
	if len(pos) == 0 {
		fmt.Fprintln(stderr, "error: missing required <repo> path")
		fmt.Fprintln(stderr, usage)
		return "", 2
	}
	if len(pos) > 1 {
		fmt.Fprintf(stderr, "error: unexpected positional arguments: %s\n", strings.Join(pos[1:], " "))
		fmt.Fprintln(stderr, usage)
		return "", 2
	}
	trimmed := strings.TrimSpace(pos[0])
	if trimmed == "" {
		fmt.Fprintln(stderr, "error: <repo> path must not be empty")
		fmt.Fprintln(stderr, usage)
		return "", 2
	}
	clean := filepath.Clean(trimmed)
	info, err := os.Stat(clean)
	if err != nil {
		fmt.Fprintf(stderr, "error: cannot access repo %q: %v\n", clean, err)
		return "", 1
	}
	if !info.IsDir() {
		fmt.Fprintf(stderr, "error: repo path %q is not a directory\n", clean)
		return "", 1
	}
	return clean, 0
}

func scanAndScore(repoRoot string, commitWindow int) (model.ReadinessReport, error) {
	res, err := scanner.ScanRepoWithSummary(repoRoot, commitWindow)
	if err != nil {
		return model.ReadinessReport{}, err
	}
	report := planner.ScoreRepository(repoRoot, res.Files, planner.DefaultTargetLines)
	report.GeneratedFilesSkipped = res.GeneratedCount
	return report, nil
}

func writeJSON(w io.Writer, v any) error {
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	return enc.Encode(v)
}

func writeJSONFile(filePath string, v any) error {
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(filePath, append(data, '\n'), 0o644)
}
