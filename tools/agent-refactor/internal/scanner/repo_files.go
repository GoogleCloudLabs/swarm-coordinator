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

// AGENT_UNIT: Repository file listing and Git linguist-generated attribute lookup.
package scanner

import (
	"bytes"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/registry"
)

func listRepoFiles(repoRoot string) ([]string, bool, error) {
	if _, err := os.Stat(filepath.Join(repoRoot, ".git")); err == nil {
		cmd := exec.Command("git", "-C", repoRoot, "-c", "core.quotepath=false", "ls-files", "-z")
		var stdout, stderr bytes.Buffer
		cmd.Stdout, cmd.Stderr = &stdout, &stderr
		if err := cmd.Run(); err != nil {
			return nil, false, fmt.Errorf("git ls-files failed: %w: %s", err, strings.TrimSpace(stderr.String()))
		}
		var rels []string
		for _, p := range bytes.Split(stdout.Bytes(), []byte{0}) {
			if len(p) > 0 {
				rels = append(rels, filepath.ToSlash(string(p)))
			}
		}
		return rels, true, nil
	}
	var rels []string
	err := filepath.WalkDir(repoRoot, func(p string, d fs.DirEntry, wErr error) error {
		if wErr != nil {
			return wErr
		}
		if d.IsDir() {
			if p != repoRoot && skippedDirs[d.Name()] {
				return filepath.SkipDir
			}
			return nil
		}
		if !d.Type().IsRegular() {
			return nil
		}
		rel, rErr := filepath.Rel(repoRoot, p)
		if rErr == nil {
			rels = append(rels, filepath.ToSlash(rel))
		}
		return rErr
	})
	return rels, false, err
}

func filterCandidatePaths(rels []string) []string {
	cands := make([]string, 0, len(rels))
	for _, rel := range rels {
		if isSkippedPath(rel) || isLockfile(rel) {
			continue
		}
		if ClassifyLanguage(rel) != "" {
			cands = append(cands, rel)
			continue
		}
		if _, ok := registry.AnalyzerForExtension(strings.ToLower(path.Ext(rel))); ok {
			cands = append(cands, rel)
		}
	}
	return cands
}

func checkGitGeneratedAttrs(repoRoot string, rels []string) (map[string]bool, error) {
	attrs := make(map[string]bool)
	if len(rels) == 0 {
		return attrs, nil
	}
	var stdin bytes.Buffer
	for _, rel := range rels {
		stdin.WriteString(filepath.ToSlash(rel))
		stdin.WriteByte(0)
	}
	cmd := exec.Command("git", "-C", repoRoot, "-c", "core.quotepath=false", "check-attr", "--stdin", "-z", "linguist-generated")
	cmd.Stdin = &stdin
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("git check-attr failed: %w: %s", err, strings.TrimSpace(stderr.String()))
	}
	parts := bytes.Split(stdout.Bytes(), []byte{0})
	for i := 0; i+2 < len(parts); i += 3 {
		val := strings.TrimSpace(string(parts[i+2]))
		if val == "set" || val == "true" {
			attrs[filepath.ToSlash(string(parts[i]))] = true
		}
	}
	return attrs, nil
}

func countLines(data []byte) int {
	if len(data) == 0 {
		return 0
	}
	lines := bytes.Count(data, []byte{'\n'})
	if data[len(data)-1] != '\n' {
		lines++
	}
	return lines
}
