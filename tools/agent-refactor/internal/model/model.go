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

// Package model defines shared immutable domain types and plugin interfaces.
package model

import "io"

// SymbolInfo describes a top-level function, type, route, or component in a file.
type SymbolInfo struct {
	Name        string `json:"name"`
	Kind        string `json:"kind"`
	StartLine   int    `json:"start_line"`
	EndLine     int    `json:"end_line"`
	ClusterHint string `json:"cluster_hint,omitempty"`
}

// FileAnalysis holds language-specific structural metadata for one source file.
type FileAnalysis struct {
	RelPath         string       `json:"rel_path"`
	Language        string       `json:"language"`
	LineCount       int          `json:"line_count"`
	Imports         []string     `json:"imports,omitempty"`
	Exports         []string     `json:"exports,omitempty"`
	Symbols         []SymbolInfo `json:"symbols,omitempty"`
	Routes          []string     `json:"routes,omitempty"`
	HasAutoRegister bool         `json:"has_auto_register"`
}

// FileMetrics combines file size, git churn, co-change coupling, and fan-in.
type FileMetrics struct {
	RelPath          string        `json:"rel_path"`
	Language         string        `json:"language"`
	LineCount        int           `json:"line_count"`
	IsTest           bool          `json:"is_test"`
	CommitsInWindow  int           `json:"commits_in_window"`
	CochangePartners []string      `json:"cochange_partners,omitempty"`
	ImportFanIn      int           `json:"import_fan_in"`
	Analysis         *FileAnalysis `json:"analysis,omitempty"`
}

// HotspotRank scores a refactoring candidate by ROI and lists plain-English reasons.
type HotspotRank struct {
	RelPath         string   `json:"rel_path"`
	LineCount       int      `json:"line_count"`
	CommitsInWindow int      `json:"commits_in_window"`
	ImportFanIn     int      `json:"import_fan_in"`
	ROIScore        float64  `json:"roi_score"`
	Reasons         []string `json:"reasons,omitempty"`
}

// ReadinessReport summarizes a repository's 0-100 Agent-Readiness score and hotspots.
type ReadinessReport struct {
	RepoRoot              string        `json:"repo_root"`
	Score                 int           `json:"score"`
	TotalProdFiles        int           `json:"total_prod_files"`
	TotalProdLines        int           `json:"total_prod_lines"`
	MedianProdLines       float64       `json:"median_prod_lines"`
	MaxProdLines          int           `json:"max_prod_lines"`
	FilesOver300          int           `json:"files_over_300"`
	FilesOver500          int           `json:"files_over_500"`
	GeneratedFilesSkipped int           `json:"generated_files_skipped"`
	Hotspots              []HotspotRank `json:"hotspots,omitempty"`
	Files                 []FileMetrics `json:"files,omitempty"`
}

// RefactorTicket represents one phased strangler-fig ticket for Swarm Coordinator.
type RefactorTicket struct {
	TicketID           string   `json:"ticket_id"`
	Phase              int      `json:"phase"`
	Title              string   `json:"title"`
	Area               string   `json:"area"`
	TargetFile         string   `json:"target_file"`
	AssignedFiles      []string `json:"assigned_files"`
	DependsOn          []string `json:"depends_on,omitempty"`
	AcceptanceCriteria []string `json:"acceptance_criteria,omitempty"`
	BodyMarkdown       string   `json:"body_markdown,omitempty"`
}

// MigrationPlan is the full phased strangler-fig refactoring plan for a repository.
type MigrationPlan struct {
	RepoRoot          string           `json:"repo_root"`
	Readiness         ReadinessReport  `json:"readiness"`
	Tickets           []RefactorTicket `json:"tickets,omitempty"`
	LockedWiringFiles []string         `json:"locked_wiring_files,omitempty"`
	RatchetCeilings   map[string]int   `json:"ratchet_ceilings,omitempty"`
}

// Analyzer is implemented by auto-registered language analyzer plugins.
type Analyzer interface {
	Language() string
	Extensions() []string
	Analyze(relPath string, src []byte) (FileAnalysis, error)
}

// Emitter is implemented by auto-registered backlog, ratchet, and config emitters.
type Emitter interface {
	Name() string
	Emit(plan MigrationPlan, outDir string) ([]string, error)
}

// Command is implemented by auto-registered CLI subcommands.
type Command interface {
	Name() string
	Summary() string
	Run(args []string, stdout, stderr io.Writer) int
}
