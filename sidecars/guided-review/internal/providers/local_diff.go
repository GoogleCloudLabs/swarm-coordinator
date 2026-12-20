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

// AGENT_UNIT: Git diff parser (--name-status, --numstat, -U3 patches) and blob reader.
package providers

import (
	"bytes"
	"context"
	"strconv"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/classifier"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
)

func collectDiffFiles(ctx context.Context, repo, diffBase, headSHA string) ([]model.FileEntry, error) {
	runDiff := func(extra ...string) ([]byte, error) {
		args := append([]string{"diff", "--no-color", "--no-ext-diff", "-M"}, extra...)
		args = append(args, diffBase, headSHA, "--")
		return runGitCmd(ctx, repo, args...)
	}
	nsOut, err := runDiff("--name-status", "-z")
	if err != nil {
		return nil, err
	}
	numOut, err := runDiff("--numstat", "-z")
	if err != nil {
		return nil, err
	}
	patchOut, err := runDiff("-U3")
	if err != nil {
		return nil, err
	}
	statuses, order := parseNameStatusZ(nsOut)
	stats := parseNumstatZ(numOut)
	patches := splitUnifiedPatches(string(patchOut))
	files := make([]model.FileEntry, 0, len(order))
	for _, p := range order {
		st := stats[p]
		entry := model.FileEntry{Path: p, Status: statuses[p], Additions: st[0], Deletions: st[1], Patch: patches[p]}
		content := ""
		if entry.Status != "deleted" {
			if blob, bErr := runGitCmd(ctx, repo, "show", headSHA+":"+p); bErr == nil && !bytes.ContainsRune(blob, 0) {
				content = string(blob)
			}
		}
		classifier.AssignVirtualUnit(&entry, content)
		files = append(files, entry)
	}
	return files, nil
}

func parseNameStatusZ(raw []byte) (map[string]string, []string) {
	statuses, order := map[string]string{}, []string(nil)
	tokens := bytes.Split(raw, []byte{0})
	for i := 0; i < len(tokens); {
		code := string(tokens[i])
		if code == "" {
			i++
			continue
		}
		step, pathIdx := 2, i+1
		if code[0] == 'R' || code[0] == 'C' {
			step, pathIdx = 3, i+2
		}
		if pathIdx < len(tokens) {
			p := normalizeRelPath(string(tokens[pathIdx]))
			statuses[p] = mapGitStatus(code[0])
			order = append(order, p)
		}
		i += step
	}
	return statuses, order
}

func mapGitStatus(c byte) string {
	statusMap := map[byte]string{'A': "added", 'D': "deleted", 'R': "renamed", 'C': "copied"}
	if s, ok := statusMap[c]; ok {
		return s
	}
	return "modified"
}

func parseNumstatZ(raw []byte) map[string][2]int {
	stats := map[string][2]int{}
	tokens := bytes.Split(raw, []byte{0})
	for i := 0; i < len(tokens); i++ {
		parts := strings.SplitN(string(tokens[i]), "\t", 3)
		if len(parts) < 3 {
			continue
		}
		add, _ := strconv.Atoi(parts[0])
		del, _ := strconv.Atoi(parts[1])
		p := parts[2]
		if p == "" && i+2 < len(tokens) {
			p = string(tokens[i+2])
			i += 2
		}
		stats[normalizeRelPath(p)] = [2]int{add, del}
	}
	return stats
}

func splitUnifiedPatches(raw string) map[string]string {
	out := map[string]string{}
	if strings.TrimSpace(raw) == "" {
		return out
	}
	for _, chunk := range strings.Split("\n"+raw, "\ndiff --git ")[1:] {
		full := "diff --git " + strings.TrimRight(chunk, "\n")
		if p := patchPath(full); p != "" {
			out[p] = full
		}
	}
	return out
}

func patchPath(patch string) string {
	var fallback string
	for _, line := range strings.Split(patch, "\n") {
		if strings.HasPrefix(line, "@@") {
			break
		}
		if rest, ok := strings.CutPrefix(line, "rename to "); ok {
			return normalizeRelPath(unquoteGitPath(rest))
		}
		if rest, ok := strings.CutPrefix(line, "+++ b/"); ok {
			return normalizeRelPath(unquoteGitPath(rest))
		}
		if rest, ok := strings.CutPrefix(line, "--- a/"); ok && fallback == "" {
			fallback = normalizeRelPath(unquoteGitPath(rest))
		}
	}
	return fallback
}

func unquoteGitPath(s string) string {
	s = strings.TrimSpace(s)
	if len(s) >= 2 && s[0] == '"' && s[len(s)-1] == '"' {
		if u, err := strconv.Unquote(s); err == nil {
			return u
		}
	}
	return s
}
