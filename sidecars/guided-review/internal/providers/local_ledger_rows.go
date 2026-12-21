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

// AGENT_UNIT: Wave review ledger row schema, sequence parsing, and JSONL chunk marshaling.
package providers

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"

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

func marshalLedgerChunk(existing []byte, rows []ledgerRow) ([]byte, error) {
	var buf bytes.Buffer
	if len(existing) > 0 && existing[len(existing)-1] != '\n' {
		buf.WriteByte('\n')
	}
	for _, row := range rows {
		enc, err := json.Marshal(row)
		if err != nil {
			return nil, fmt.Errorf("marshal ledger row: %w", err)
		}
		buf.Write(enc)
		buf.WriteByte('\n')
	}
	return buf.Bytes(), nil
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
