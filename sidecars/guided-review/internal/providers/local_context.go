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

// AGENT_UNIT: Local Git file line-range reader for expanding unmodified diff context lines on demand.
package providers

import (
	"context"
	"fmt"
	"path"
	"strings"
)

const maxContextLines = 500

// ReadLocalFileContext returns 1-indexed inclusive lines [startLine, endLine] of filePath at headRef.
func ReadLocalFileContext(ctx context.Context, repo, ref, filePath string, startLine, endLine int) ([]string, error) {
	if startLine < 1 || endLine < startLine || endLine-startLine+1 > maxContextLines {
		return nil, fmt.Errorf("invalid line range %d..%d", startLine, endLine)
	}
	cleanPath, err := sanitizeRepoFilePath(filePath)
	if err != nil {
		return nil, err
	}
	repoDir, err := resolveRepo(ctx, repo)
	if err != nil {
		return nil, err
	}
	_, headSpec, err := parseRefSpec(ref)
	if err != nil {
		return nil, err
	}
	headRef := firstNonEmpty(headSpec, "HEAD")
	headBytes, err := runGitCmd(ctx, repoDir, "rev-parse", "--verify", "--end-of-options", headRef+"^{commit}")
	if err != nil {
		return nil, err
	}
	headSHA := strings.TrimSpace(string(headBytes))
	raw, err := runGitCmd(ctx, repoDir, "show", headSHA+":"+cleanPath)
	if err != nil {
		return nil, err
	}
	all := strings.Split(string(raw), "\n")
	if len(all) > 0 && all[len(all)-1] == "" {
		all = all[:len(all)-1]
	}
	if startLine > len(all) {
		return []string{}, nil
	}
	if endLine > len(all) {
		endLine = len(all)
	}
	return all[startLine-1 : endLine], nil
}

func sanitizeRepoFilePath(raw string) (string, error) {
	trimmed := strings.TrimSpace(strings.ReplaceAll(raw, "\\", "/"))
	if trimmed == "" || strings.HasPrefix(trimmed, "/") || strings.HasPrefix(trimmed, "-") {
		return "", fmt.Errorf("invalid file path %q", raw)
	}
	cleaned := path.Clean(trimmed)
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return "", fmt.Errorf("invalid file path %q", raw)
	}
	return cleaned, nil
}
