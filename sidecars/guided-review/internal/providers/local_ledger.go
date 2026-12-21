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
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
)

type ledgerRow struct {
	Seq         int    `json:"seq"`
	TS          string `json:"ts"`
	Wave        int    `json:"wave"`
	Action      string `json:"action"`
	HeadRef     string `json:"head_ref"`
	HeadSHA     string `json:"head_sha"`
	Reviewer    string `json:"reviewer,omitempty"`
	Summary     string `json:"summary,omitempty"`
	CommentKind string `json:"comment_kind,omitempty"`
	File        string `json:"file,omitempty"`
	StartLine   int    `json:"start_line,omitempty"`
	StartSide   string `json:"start_side,omitempty"`
	Line        int    `json:"line,omitempty"`
	Side        string `json:"side,omitempty"`
	Body        string `json:"body,omitempty"`
	Blocking    *bool  `json:"blocking,omitempty"`
}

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
	case "approve":
		return "approve", nil
	case "request_changes", "request_fixes":
		return "request_fixes", nil
	case "comment":
		return "comment", nil
	}
	return "", fmt.Errorf("invalid review action %q: expected approve, request_changes, or comment", raw)
}

func resolveLocalReviewer(ctx context.Context, repoDir string) string {
	if out, err := runGitCmd(ctx, repoDir, "config", "user.name"); err == nil {
		return firstNonEmpty(string(out), os.Getenv("USER"), "local-reviewer")
	}
	return firstNonEmpty(os.Getenv("USER"), "local-reviewer")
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
	var buf bytes.Buffer
	if len(existing) > 0 && existing[len(existing)-1] != '\n' {
		buf.WriteByte('\n')
	}
	for _, row := range buildLedgerRows(maxLedgerSeq(existing), wave, action, headRef, headSHA, reviewer, time.Now().UTC().Format(time.RFC3339), d) {
		enc, mErr := json.Marshal(row)
		if mErr != nil {
			return fmt.Errorf("marshal ledger row: %w", mErr)
		}
		buf.Write(enc)
		buf.WriteByte('\n')
	}
	if _, err := f.Seek(0, io.SeekEnd); err != nil {
		return fmt.Errorf("seek ledger: %w", err)
	}
	if _, err := f.Write(buf.Bytes()); err != nil {
		return fmt.Errorf("write ledger: %w", err)
	}
	return f.Sync()
}

func maxLedgerSeq(raw []byte) int {
	maxSeq := 0
	for _, line := range bytes.Split(raw, []byte("\n")) {
		var rec struct {
			Seq int `json:"seq"`
		}
		if len(bytes.TrimSpace(line)) > 0 && json.Unmarshal(line, &rec) == nil && rec.Seq > maxSeq {
			maxSeq = rec.Seq
		}
	}
	return maxSeq
}

func buildLedgerRows(seq, wave int, action, headRef, headSHA, reviewer, ts string, d model.ReviewDecision) []ledgerRow {
	rows := make([]ledgerRow, 0, len(d.Comments)+1)
	for _, c := range d.Comments {
		seq++
		kind, blocking := "nit", false
		if action == "request_fixes" {
			kind, blocking = "fix", true
		}
		row := ledgerRow{Seq: seq, TS: ts, Wave: wave, Action: "comment", HeadRef: headRef, HeadSHA: headSHA, Reviewer: reviewer, CommentKind: kind, File: normalizeRelPath(c.Path), Line: c.Line, Side: commentSideForLine(c.Line, c.Side), Body: strings.TrimSpace(c.Body), Blocking: &blocking}
		row.StartLine, row.StartSide = commentRange(c)
		rows = append(rows, row)
	}
	if summary := strings.TrimSpace(d.Summary); action != "comment" || len(d.Comments) == 0 || summary != "" {
		seq++
		row := ledgerRow{Seq: seq, TS: ts, Wave: wave, Action: action, HeadRef: headRef, HeadSHA: headSHA, Reviewer: reviewer, Summary: summary}
		if action == "comment" {
			row.Body, row.CommentKind = summary, "nit"
		}
		rows = append(rows, row)
	}
	return rows
}
