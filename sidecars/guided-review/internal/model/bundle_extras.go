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

// AGENT_UNIT: Portable bundle extension structs for moved blocks, ticket metadata, and repository invariants.
package model

// MovedBlock records a contiguous multi-line block moved unchanged from another file in the same bundle.
type MovedBlock struct {
	StartLine       int    `json:"start_line"`
	EndLine         int    `json:"end_line"`
	SourcePath      string `json:"source_path"`
	SourceStartLine int    `json:"source_start_line"`
	SourceEndLine   int    `json:"source_end_line"`
	Exact           bool   `json:"exact"`
}

// TicketMeta describes a ticket referenced by a review bundle chapter.
type TicketMeta struct {
	ID    string `json:"id"`
	Title string `json:"title,omitempty"`
	URL   string `json:"url,omitempty"`
}

// InvariantSignal captures a single machine-checked repository rule or gate status.
type InvariantSignal struct {
	ID     string `json:"id"`
	Label  string `json:"label"`
	Status string `json:"status"`
	Detail string `json:"detail,omitempty"`
}

// InvariantsSummary holds the overall gate verdict and individual repository invariant checks.
type InvariantsSummary struct {
	GateVerdict string            `json:"gate_verdict,omitempty"`
	Signals     []InvariantSignal `json:"signals,omitempty"`
}
