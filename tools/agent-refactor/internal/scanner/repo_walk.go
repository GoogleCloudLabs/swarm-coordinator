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

// AGENT_UNIT: Repository file walker orchestrating tracked file discovery, line counting, and analyzer dispatch.
package scanner

import (
	"bytes"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"slices"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/registry"
)

const binarySniffBytes = 8192

// ScanRepo walks a repository, invokes matching analyzers, attaches git churn, and computes import fan-in.
func ScanRepo(repoRoot string, commitWindow int) ([]model.FileMetrics, error) {
	files, err := WalkFiles(repoRoot)
	if err != nil {
		return nil, err
	}
	churn, err := CollectGitChurn(repoRoot, commitWindow)
	if err != nil {
		return nil, err
	}
	for i := range files {
		if st, ok := churn[files[i].RelPath]; ok {
			files[i].CommitsInWindow = st.CommitsInWindow
			files[i].CochangePartners = st.CochangePartners
		}
	}
	ComputeImportFanIn(files)
	return files, nil
}

// WalkFiles lists tracked source files (or walks repoRoot if .git is absent) and produces FileMetrics.
func WalkFiles(repoRoot string) ([]model.FileMetrics, error) {
	if _, err := os.Stat(repoRoot); err != nil {
		return nil, err
	}
	rels, err := listRepoFiles(repoRoot)
	if err != nil {
		return nil, err
	}
	out := make([]model.FileMetrics, 0, len(rels))
	for _, rel := range rels {
		fm, err := inspectFile(repoRoot, rel)
		if err != nil {
			return nil, err
		}
		if fm != nil {
			out = append(out, *fm)
		}
	}
	slices.SortFunc(out, func(a, b model.FileMetrics) int { return strings.Compare(a.RelPath, b.RelPath) })
	return out, nil
}

func inspectFile(repoRoot, rel string) (*model.FileMetrics, error) {
	if isSkippedPath(rel) || isLockfile(rel) {
		return nil, nil
	}
	lang := ClassifyLanguage(rel)
	analyzer, hasAnalyzer := registry.AnalyzerForExtension(strings.ToLower(path.Ext(rel)))
	if lang == "" && !hasAnalyzer {
		return nil, nil
	}
	if lang == "" {
		lang = strings.ToLower(analyzer.Language())
	}
	full := filepath.Join(repoRoot, filepath.FromSlash(rel))
	info, err := os.Stat(full)
	if errors.Is(err, os.ErrNotExist) || (err == nil && !info.Mode().IsRegular()) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	data, err := os.ReadFile(full)
	if err != nil || bytes.IndexByte(data[:min(len(data), binarySniffBytes)], 0) >= 0 {
		return nil, err
	}
	fm := model.FileMetrics{RelPath: rel, Language: lang, LineCount: countLines(data), IsTest: IsTestFile(rel)}
	if hasAnalyzer {
		analysis, aErr := analyzer.Analyze(rel, data)
		if aErr != nil {
			return nil, fmt.Errorf("analyze %s: %w", rel, aErr)
		}
		fm.Analysis = &analysis
	}
	return &fm, nil
}

func listRepoFiles(repoRoot string) ([]string, error) {
	if _, err := os.Stat(filepath.Join(repoRoot, ".git")); err == nil {
		cmd := exec.Command("git", "-C", repoRoot, "-c", "core.quotepath=false", "ls-files", "-z")
		var stdout, stderr bytes.Buffer
		cmd.Stdout, cmd.Stderr = &stdout, &stderr
		if err := cmd.Run(); err != nil {
			return nil, fmt.Errorf("git ls-files failed: %w: %s", err, strings.TrimSpace(stderr.String()))
		}
		var rels []string
		for _, p := range bytes.Split(stdout.Bytes(), []byte{0}) {
			if len(p) > 0 {
				rels = append(rels, filepath.ToSlash(string(p)))
			}
		}
		return rels, nil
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
	return rels, err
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
