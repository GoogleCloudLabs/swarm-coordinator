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

// AGENT_UNIT: Portable review-bundle.json contract and provider interfaces.
// Package model defines the portable review-bundle.json contract and provider interfaces.
package model

import (
	"context"
	"net/http"
)

// RiskTier classifies each changed file into a guided review bucket.
type RiskTier string

const (
	TierMustRead  RiskTier = "must_read"
	TierSkim      RiskTier = "skim"
	TierGenerated RiskTier = "generated"
	TierTests     RiskTier = "tests"
	TierStyles    RiskTier = "styles"
)

// LineBreakdown summarizes additions and deletions across production, tests, styles, and config.
type LineBreakdown struct {
	ProdAdded    int `json:"prod_added"`
	ProdDeleted  int `json:"prod_deleted"`
	TestAdded    int `json:"test_added"`
	TestDeleted  int `json:"test_deleted"`
	StyleAdded   int `json:"style_added"`
	StyleDeleted int `json:"style_deleted"`
	OtherAdded   int `json:"other_added"`
	OtherDeleted int `json:"other_deleted"`
}

// FileEntry describes one changed file in a PR or wave with its diff and risk classification.
type FileEntry struct {
	Path        string       `json:"path"`
	Status      string       `json:"status"`
	Additions   int          `json:"additions"`
	Deletions   int          `json:"deletions"`
	Tier        RiskTier     `json:"tier"`
	VirtualUnit string       `json:"virtual_unit,omitempty"`
	AgentRole   string       `json:"agent_role,omitempty"`
	TicketID    string       `json:"ticket_id,omitempty"`
	Reasons     []string     `json:"reasons,omitempty"`
	Patch       string       `json:"patch,omitempty"`
	MovedBlocks []MovedBlock `json:"moved_blocks,omitempty"`
}

// ReviewFinding summarizes a deduplicated plain-English finding caught during automated review.
type ReviewFinding struct {
	Severity string `json:"severity"`
	Title    string `json:"title"`
	Detail   string `json:"detail"`
	File     string `json:"file,omitempty"`
	Line     int    `json:"line,omitempty"`
	TicketID string `json:"ticket_id,omitempty"`
	Resolved bool   `json:"resolved"`
}

// ReviewBundle is the portable JSON contract shared by Local Mode and Hosted GitHub Mode.
type ReviewBundle struct {
	SchemaVersion string                `json:"schema_version"`
	Source        string                `json:"source"`
	Repo          string                `json:"repo"`
	PRNumber      int                   `json:"pr_number,omitempty"`
	BaseRef       string                `json:"base_ref"`
	HeadRef       string                `json:"head_ref"`
	Title         string                `json:"title"`
	Summary       string                `json:"summary"`
	FocusGuide    []string              `json:"focus_guide,omitempty"`
	Breakdown     LineBreakdown         `json:"line_breakdown"`
	Files         []FileEntry           `json:"files"`
	Findings      []ReviewFinding       `json:"findings,omitempty"`
	Tickets       map[string]TicketMeta `json:"tickets,omitempty"`
	Invariants    *InvariantsSummary    `json:"invariants,omitempty"`
}

// ReviewComment represents an inline review comment submitted by a human reviewer.
type ReviewComment struct {
	Path      string `json:"path"`
	StartLine int    `json:"start_line,omitempty"`
	StartSide string `json:"start_side,omitempty"`
	Line      int    `json:"line,omitempty"`
	Side      string `json:"side,omitempty"`
	Body      string `json:"body"`
}

// ReviewDecision is a top-level review action (approve, request_changes, comment).
type ReviewDecision struct {
	Action   string          `json:"action"`
	Summary  string          `json:"summary"`
	Comments []ReviewComment `json:"comments,omitempty"`
}

// QARequest asks the grounded Q&A agent a question scoped to a review target.
type QARequest struct {
	Question  string `json:"question"`
	FocusPath string `json:"focus_path,omitempty"`
	Selection string `json:"selection,omitempty"`
}

// QACitation links an agent answer back to an exact file and line range in the diff.
type QACitation struct {
	Path      string `json:"path"`
	StartLine int    `json:"start_line"`
	EndLine   int    `json:"end_line"`
}

// QAResponse is returned by the grounded Ask Agent endpoint.
type QAResponse struct {
	Answer       string       `json:"answer"`
	Citations    []QACitation `json:"citations,omitempty"`
	DraftComment string       `json:"draft_comment,omitempty"`
}

// ReviewProvider abstracts Local Git and Hosted GitHub OAuth data access.
type ReviewProvider interface {
	Name() string
	GetBundle(ctx context.Context, token, repo, ref string) (ReviewBundle, error)
	SubmitDecision(ctx context.Context, token, repo, ref string, d ReviewDecision) error
}

// RouteRegistrar registers HTTP handlers onto the shared mux via init().
type RouteRegistrar func(mux *http.ServeMux)
