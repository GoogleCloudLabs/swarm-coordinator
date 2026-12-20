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

// AGENT_UNIT: Strict Git ref validation, wave branch parsing, and base/head commit resolution.
package providers

import (
	"context"
	"fmt"
	"strconv"
	"strings"
)

func parseRefSpec(raw string) (string, string, error) {
	if raw == "" {
		return "", "", nil
	}
	if strings.Contains(raw, "...") || strings.Contains(raw, "../") || strings.Contains(raw, "/..") {
		return "", "", fmt.Errorf("invalid ref %q: traversal or triple-dot range rejected", raw)
	}
	if strings.Contains(raw, "..") {
		parts := strings.Split(raw, "..")
		if len(parts) != 2 {
			return "", "", fmt.Errorf("invalid ref %q: expected base..head", raw)
		}
		if err := validateSingleRef(parts[0]); err != nil {
			return "", "", err
		}
		if err := validateSingleRef(parts[1]); err != nil {
			return "", "", err
		}
		return parts[0], parts[1], nil
	}
	if err := validateSingleRef(raw); err != nil {
		return "", "", err
	}
	return "", raw, nil
}

func validateSingleRef(ref string) error {
	if ref == "" || strings.HasPrefix(ref, "-") || strings.HasPrefix(ref, "/") || strings.HasSuffix(ref, "/") ||
		strings.HasPrefix(ref, ".") || strings.HasSuffix(ref, ".") || strings.Contains(ref, "..") ||
		strings.Contains(ref, "//") || strings.Contains(ref, "@{") {
		return fmt.Errorf("invalid ref %q", ref)
	}
	for i := 0; i < len(ref); i++ {
		c := ref[i]
		isAlphaNum := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
		isAllowed := isAlphaNum || c == '.' || c == '_' || c == '/' || c == '~' || c == '^' || c == '-'
		if !isAllowed {
			return fmt.Errorf("invalid ref %q: disallowed character", ref)
		}
	}
	return nil
}

func resolveBaseHead(ctx context.Context, repo, baseSpec, headSpec string) (string, string, string, string, error) {
	headRef := headSpec
	if headRef == "" {
		headRef = resolveDefaultHead(ctx, repo)
	}
	headSHA, err := resolveCommit(ctx, repo, headRef)
	if err != nil {
		return "", "", "", "", fmt.Errorf("resolve head ref %q: %w", headRef, err)
	}
	baseRef := baseSpec
	if baseRef == "" {
		baseRef, err = resolveDefaultBase(ctx, repo, headRef)
		if err != nil {
			return "", "", "", "", err
		}
	}
	baseSHA, err := resolveCommit(ctx, repo, baseRef)
	if err != nil {
		return "", "", "", "", fmt.Errorf("resolve base ref %q: %w", baseRef, err)
	}
	diffBase := baseSHA
	if mb, mbErr := runGitCmd(ctx, repo, "merge-base", baseSHA, headSHA); mbErr == nil {
		if s := strings.TrimSpace(string(mb)); s != "" {
			diffBase = s
		}
	}
	return baseRef, headRef, diffBase, headSHA, nil
}

func resolveDefaultHead(ctx context.Context, repo string) string {
	heads, err := ListLocalHeads(ctx, repo)
	if err == nil && len(heads) > 0 && parseWaveNumber(heads[0]) > 0 {
		return heads[0]
	}
	return "HEAD"
}

func resolveDefaultBase(ctx context.Context, repo, headRef string) (string, error) {
	curBranch := ""
	if headRef == "HEAD" {
		if out, err := runGitCmd(ctx, repo, "symbolic-ref", "--quiet", "--short", "HEAD"); err == nil {
			curBranch = strings.TrimSpace(string(out))
		}
	}
	for _, cand := range []string{"main", "master"} {
		if cand == headRef || cand == curBranch {
			continue
		}
		if _, err := resolveCommit(ctx, repo, cand); err == nil {
			return cand, nil
		}
	}
	for _, cand := range []string{headRef + "~1", "HEAD~1"} {
		if _, err := resolveCommit(ctx, repo, cand); err == nil {
			return cand, nil
		}
	}
	return "", fmt.Errorf("cannot resolve default base ref for %q", headRef)
}

func resolveCommit(ctx context.Context, repo, ref string) (string, error) {
	out, err := runGitCmd(ctx, repo, "rev-parse", "--verify", "--quiet", ref+"^{commit}")
	if err != nil {
		return "", err
	}
	sha := strings.TrimSpace(string(out))
	if sha == "" {
		return "", fmt.Errorf("empty commit sha for %q", ref)
	}
	return sha, nil
}

func parseWaveNumber(ref string) int {
	trimmed := strings.TrimPrefix(strings.TrimSpace(ref), "origin/")
	rest, ok := strings.CutPrefix(trimmed, "preview/wave-")
	if !ok || rest == "" {
		return 0
	}
	n, err := strconv.Atoi(rest)
	if err != nil || n <= 0 {
		return 0
	}
	return n
}
