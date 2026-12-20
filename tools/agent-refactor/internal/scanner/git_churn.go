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

// AGENT_UNIT: Git log churn and co-change coupling miner with graceful handling of empty, shallow, and non-git directories.
package scanner

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

const (
	defaultCommitWindow = 500
	minCochangeCommits  = 2
	maxCochangePartners = 10
)

// ChurnStats holds commit frequency and top co-change partners for one repository file.
type ChurnStats struct {
	CommitsInWindow  int
	CochangePartners []string
}

// CollectGitChurn mines recent git log history up to commitWindow commits (default 500).
func CollectGitChurn(repoRoot string, commitWindow int) (map[string]ChurnStats, error) {
	if commitWindow <= 0 {
		commitWindow = defaultCommitWindow
	}
	if _, err := os.Stat(filepath.Join(repoRoot, ".git")); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return map[string]ChurnStats{}, nil
		}
		return nil, err
	}
	cmd := exec.Command(
		"git", "-C", repoRoot, "-c", "core.quotepath=false",
		"log", "--name-only", "--pretty=format:COMMIT", "-n", strconv.Itoa(commitWindow),
	)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.ToLower(stderr.String())
		if strings.Contains(msg, "does not have any commits yet") ||
			strings.Contains(msg, "not a git repository") ||
			strings.Contains(msg, "unknown revision") {
			return map[string]ChurnStats{}, nil
		}
		return nil, fmt.Errorf("git log failed: %w: %s", err, strings.TrimSpace(stderr.String()))
	}
	return parseGitLogChurn(stdout.String()), nil
}

func parseGitLogChurn(logOutput string) map[string]ChurnStats {
	commitCounts := make(map[string]int)
	cochange := make(map[string]map[string]int)

	var current []string
	seen := make(map[string]struct{})
	flush := func() {
		if len(current) == 0 {
			return
		}
		for _, f := range current {
			commitCounts[f]++
		}
		for i := 0; i < len(current); i++ {
			a := current[i]
			if cochange[a] == nil {
				cochange[a] = make(map[string]int)
			}
			for j := i + 1; j < len(current); j++ {
				b := current[j]
				if cochange[b] == nil {
					cochange[b] = make(map[string]int)
				}
				cochange[a][b]++
				cochange[b][a]++
			}
		}
		current = current[:0]
		clear(seen)
	}

	for _, rawLine := range strings.Split(logOutput, "\n") {
		line := strings.TrimRight(rawLine, "\r")
		if line == "" {
			continue
		}
		if line == "COMMIT" {
			flush()
			continue
		}
		rel := filepath.ToSlash(line)
		if _, dup := seen[rel]; dup {
			continue
		}
		seen[rel] = struct{}{}
		current = append(current, rel)
	}
	flush()

	result := make(map[string]ChurnStats, len(commitCounts))
	for f, count := range commitCounts {
		partners := rankCochangePartners(cochange[f])
		result[f] = ChurnStats{
			CommitsInWindow:  count,
			CochangePartners: partners,
		}
	}
	return result
}

func rankCochangePartners(counts map[string]int) []string {
	type pair struct {
		path  string
		count int
	}
	var qualified []pair
	for p, c := range counts {
		if c >= minCochangeCommits {
			qualified = append(qualified, pair{path: p, count: c})
		}
	}
	if len(qualified) == 0 {
		return nil
	}
	slices.SortFunc(qualified, func(a, b pair) int {
		if a.count != b.count {
			return b.count - a.count
		}
		return strings.Compare(a.path, b.path)
	})
	if len(qualified) > maxCochangePartners {
		qualified = qualified[:maxCochangePartners]
	}
	out := make([]string, len(qualified))
	for i, q := range qualified {
		out[i] = q.path
	}
	return out
}
