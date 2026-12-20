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

// AGENT_UNIT: Local Git ReviewProvider registration, shared git helpers, bundle assembly, and local head listing.
package providers

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/registry"
)

var commitTicketRe = regexp.MustCompile(`#([1-9][0-9]*)`)

func init() {
	registry.RegisterProvider(&LocalProvider{})
}

// LocalProvider serves guided review bundles and records review decisions from a local Git checkout.
type LocalProvider struct{}

// Name returns the provider identifier registered in the global registry.
func (p *LocalProvider) Name() string { return "local" }

// GetBundle builds a guided ReviewBundle from local git diffs and optional coordinator runtime metadata.
func (p *LocalProvider) GetBundle(ctx context.Context, _ string, repo, ref string) (model.ReviewBundle, error) {
	baseSpec, headSpec, err := parseRefSpec(ref)
	if err != nil {
		return model.ReviewBundle{}, err
	}
	repoDir, err := resolveRepo(ctx, repo)
	if err != nil {
		return model.ReviewBundle{}, err
	}
	baseRef, headRef, diffBase, headSHA, err := resolveBaseHead(ctx, repoDir, baseSpec, headSpec)
	if err != nil {
		return model.ReviewBundle{}, err
	}
	files, err := collectDiffFiles(ctx, repoDir, diffBase, headSHA)
	if err != nil {
		return model.ReviewBundle{}, err
	}
	commitTickets := collectCommitTickets(ctx, repoDir, diffBase, headSHA)
	bundle := buildLocalBundle(repoDir, repo, baseRef, headRef, headSHA, files, commitTickets)
	return bundle, nil
}

// ListLocalHeads returns local branch names with preview/wave-* branches first (highest wave first).
func ListLocalHeads(ctx context.Context, repo string) ([]string, error) {
	repoDir, err := resolveRepo(ctx, repo)
	if err != nil {
		return nil, err
	}
	out, err := runGitCmd(ctx, repoDir, "for-each-ref", "--format=%(refname:short)", "refs/heads")
	if err != nil {
		return nil, err
	}
	var waves, others []string
	for _, line := range strings.Split(string(out), "\n") {
		name := strings.TrimSpace(line)
		if name == "" {
			continue
		}
		if parseWaveNumber(name) > 0 {
			waves = append(waves, name)
		} else {
			others = append(others, name)
		}
	}
	slices.SortFunc(waves, func(a, b string) int {
		if wa, wb := parseWaveNumber(a), parseWaveNumber(b); wa != wb {
			return wb - wa
		}
		return strings.Compare(a, b)
	})
	slices.Sort(others)
	result := make([]string, 0, len(waves)+len(others))
	result = append(result, waves...)
	result = append(result, others...)
	return result, nil
}

func resolveRepo(ctx context.Context, repo string) (string, error) {
	dir := filepath.Clean(firstNonEmpty(repo, "."))
	if _, err := runGitCmd(ctx, dir, "rev-parse", "--git-dir"); err != nil {
		return "", fmt.Errorf("not a git repository %q: %w", dir, err)
	}
	return dir, nil
}

func runGitCmd(ctx context.Context, repo string, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, "git", append([]string{"-C", repo}, args...)...)
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0")
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		if msg := strings.TrimSpace(stderr.String()); msg != "" {
			return nil, fmt.Errorf("git %s: %s: %w", args[0], msg, err)
		}
		return nil, fmt.Errorf("git %s: %w", args[0], err)
	}
	return stdout.Bytes(), nil
}

func normalizeRelPath(raw string) string {
	p := strings.TrimPrefix(strings.ReplaceAll(strings.TrimSpace(raw), "\\", "/"), "/")
	for strings.HasPrefix(p, "./") {
		p = strings.TrimPrefix(p, "./")
	}
	return strings.TrimPrefix(p, "/")
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}

func collectCommitTickets(ctx context.Context, repo, diffBase, headSHA string) map[string]string {
	out, err := runGitCmd(ctx, repo, "log", "--no-merges", "--format=COMMIT:%s", "--name-only", diffBase+".."+headSHA)
	if err != nil {
		return nil
	}
	tickets, cur := map[string]string{}, ""
	for _, line := range strings.Split(string(out), "\n") {
		if line = strings.TrimSpace(line); line == "" {
			continue
		}
		if subj, ok := strings.CutPrefix(line, "COMMIT:"); ok {
			cur = ""
			if m := commitTicketRe.FindStringSubmatch(subj); len(m) == 2 {
				cur = "#" + m[1]
			}
		} else if cur != "" {
			if p := normalizeRelPath(line); tickets[p] == "" {
				tickets[p] = cur
			}
		}
	}
	return tickets
}
