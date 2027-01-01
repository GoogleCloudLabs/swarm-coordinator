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
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/registry"
)

const binarySniffBytes = 8192

// WalkResult holds scanned non-generated file metrics and the count of skipped generated files.
type WalkResult struct {
	Files          []model.FileMetrics
	GeneratedCount int
}

// ScanRepo walks a repository, invokes matching analyzers, attaches git churn, and computes import fan-in.
func ScanRepo(repoRoot string, commitWindow int) ([]model.FileMetrics, error) {
	res, err := ScanRepoWithSummary(repoRoot, commitWindow)
	return res.Files, err
}

// ScanRepoWithSummary walks a repository, skips generated files, attaches git churn, and computes import fan-in.
func ScanRepoWithSummary(repoRoot string, commitWindow int) (WalkResult, error) {
	res, err := WalkFilesWithSummary(repoRoot)
	if err != nil {
		return WalkResult{}, err
	}
	churn, err := CollectGitChurn(repoRoot, commitWindow)
	if err != nil {
		return WalkResult{}, err
	}
	for i := range res.Files {
		if st, ok := churn[res.Files[i].RelPath]; ok {
			res.Files[i].CommitsInWindow = st.CommitsInWindow
			res.Files[i].CochangePartners = st.CochangePartners
		}
	}
	ComputeImportFanIn(res.Files)
	return res, nil
}

// WalkFiles lists tracked source files (or walks repoRoot if .git is absent) and produces FileMetrics.
func WalkFiles(repoRoot string) ([]model.FileMetrics, error) {
	res, err := WalkFilesWithSummary(repoRoot)
	return res.Files, err
}

// WalkFilesWithSummary lists non-generated source files and reports how many generated files were skipped.
func WalkFilesWithSummary(repoRoot string) (WalkResult, error) {
	if _, err := os.Stat(repoRoot); err != nil {
		return WalkResult{}, err
	}
	rels, hasGit, err := listRepoFiles(repoRoot)
	if err != nil {
		return WalkResult{}, err
	}
	cands := filterCandidatePaths(rels)
	var gitGen map[string]bool
	if hasGit {
		gitGen, err = checkGitGeneratedAttrs(repoRoot, cands)
		if err != nil {
			return WalkResult{}, err
		}
	}
	out := WalkResult{Files: make([]model.FileMetrics, 0, len(cands))}
	for _, rel := range cands {
		fm, isGen, err := inspectFile(repoRoot, rel, gitGen[rel])
		if err != nil {
			return WalkResult{}, err
		}
		if isGen {
			out.GeneratedCount++
		} else if fm != nil {
			out.Files = append(out.Files, *fm)
		}
	}
	slices.SortFunc(out.Files, func(a, b model.FileMetrics) int { return strings.Compare(a.RelPath, b.RelPath) })
	return out, nil
}

func inspectFile(repoRoot, rel string, isGitGenerated bool) (*model.FileMetrics, bool, error) {
	lang := ClassifyLanguage(rel)
	analyzer, hasAnalyzer := registry.AnalyzerForExtension(strings.ToLower(path.Ext(rel)))
	if lang == "" && !hasAnalyzer {
		return nil, false, nil
	}
	if lang == "" {
		lang = strings.ToLower(analyzer.Language())
	}
	full := filepath.Join(repoRoot, filepath.FromSlash(rel))
	info, err := os.Stat(full)
	if errors.Is(err, os.ErrNotExist) || (err == nil && !info.Mode().IsRegular()) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	if isGitGenerated {
		return nil, true, nil
	}
	data, err := os.ReadFile(full)
	if err != nil || bytes.IndexByte(data[:min(len(data), binarySniffBytes)], 0) >= 0 {
		return nil, false, err
	}
	if IsGeneratedContent(lang, data) {
		return nil, true, nil
	}
	fm := model.FileMetrics{RelPath: rel, Language: lang, LineCount: countLines(data), IsTest: IsTestFile(rel)}
	if hasAnalyzer {
		analysis, aErr := analyzer.Analyze(rel, data)
		if aErr != nil {
			return nil, false, fmt.Errorf("analyze %s: %w", rel, aErr)
		}
		fm.Analysis = &analysis
	}
	return &fm, false, nil
}
