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

// AGENT_UNIT: File-locked wave_reviews.jsonl decision and inline comment ledger writer.
package providers

import (
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
)

// SubmitDecision appends a file-locked JSONL decision and comment rows to wave_reviews.jsonl.
func (p *LocalProvider) SubmitDecision(ctx context.Context, _ string, repo, ref string, d model.ReviewDecision) error {
	_, headSpec, err := parseRefSpec(ref)
	if err != nil {
		return err
	}
	action, err := normalizeDecisionAction(d.Action)
	if err != nil {
		return err
	}
	repoDir, err := resolveRepo(ctx, repo)
	if err != nil {
		return err
	}
	headRef := firstNonEmpty(headSpec, resolveDefaultHead(ctx, repoDir))
	headSHA, err := resolveCommit(ctx, repoDir, headRef)
	if err != nil {
		return fmt.Errorf("resolve head ref %q: %w", headRef, err)
	}
	reviewer := resolveLocalReviewer(ctx, repoDir)
	ledgerPath := filepath.Join(repoDir, filepath.FromSlash(runtimeRelDir), "wave_reviews.jsonl")
	return appendLockedLedgerRows(ledgerPath, parseWaveNumber(headRef), action, headRef, headSHA, reviewer, d)
}

func normalizeDecisionAction(raw string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "approve", "comment":
		return strings.ToLower(strings.TrimSpace(raw)), nil
	case "request_changes", "request_fixes":
		return "request_fixes", nil
	}
	return "", fmt.Errorf("invalid review action %q: expected approve, request_changes, or comment", raw)
}

func resolveLocalReviewer(ctx context.Context, repoDir string) string {
	out, _ := runGitCmd(ctx, repoDir, "config", "user.name")
	return firstNonEmpty(string(out), os.Getenv("USER"), "local-reviewer")
}

func appendLockedLedgerRows(path string, wave int, action, headRef, headSHA, reviewer string, d model.ReviewDecision) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return fmt.Errorf("create ledger dir: %w", err)
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o644)
	if err != nil {
		return fmt.Errorf("open ledger: %w", err)
	}
	defer func() { _ = f.Close() }()
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX); err != nil {
		return fmt.Errorf("lock ledger: %w", err)
	}
	defer func() { _ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN) }()
	existing, err := io.ReadAll(f)
	if err != nil {
		return fmt.Errorf("read ledger: %w", err)
	}
	buf, err := marshalLedgerChunk(existing, buildLedgerRows(maxLedgerSeq(existing), wave, action, headRef, headSHA, reviewer, time.Now().UTC().Format(time.RFC3339), d))
	if err != nil {
		return err
	}
	if _, err := f.Seek(0, io.SeekEnd); err != nil {
		return fmt.Errorf("seek ledger: %w", err)
	}
	if _, err := f.Write(buf); err != nil {
		return fmt.Errorf("write ledger: %w", err)
	}
	return f.Sync()
}
