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

// AGENT_UNIT: TypeScript data contracts mirroring internal/model/review_bundle.go and /api/me, /api/heads responses.
import type { InvariantsSummary, MovedBlock, TicketMeta } from './bundle_extras';
export type { InvariantSignal, InvariantsSummary, MovedBlock, TicketMeta } from './bundle_extras';
export type RiskTier = 'must_read' | 'skim' | 'generated' | 'tests' | 'styles';

export interface LineBreakdown {
  prod_added: number;
  prod_deleted: number;
  test_added: number;
  test_deleted: number;
  style_added: number;
  style_deleted: number;
  other_added: number;
  other_deleted: number;
}

export interface FileEntry {
  path: string;
  status: string;
  additions: number;
  deletions: number;
  tier: RiskTier;
  virtual_unit?: string;
  agent_role?: string;
  ticket_id?: string;
  reasons?: string[];
  patch?: string;
  moved_blocks?: MovedBlock[];
}

export interface ReviewFinding {
  severity: string;
  title: string;
  detail: string;
  file?: string;
  line?: number;
  ticket_id?: string;
  resolved: boolean;
}

export interface ReviewBundle {
  schema_version: string;
  source: string;
  repo: string;
  pr_number?: number;
  base_ref: string;
  head_ref: string;
  title: string;
  summary: string;
  focus_guide?: string[];
  line_breakdown: LineBreakdown;
  files: FileEntry[];
  findings?: ReviewFinding[];
  tickets?: Record<string, TicketMeta>;
  invariants?: InvariantsSummary;
}

export type CommentSide = 'LEFT' | 'RIGHT';

export interface ReviewComment {
  path: string;
  /** First line of a multi-line comment; sent only when it is below `line`. */
  start_line?: number;
  start_side?: CommentSide;
  line?: number;
  side?: CommentSide;
  body: string;
}

export interface ReviewDecision {
  action: 'approve' | 'request_changes' | 'comment' | 'request_fixes';
  summary: string;
  comments?: ReviewComment[];
}

export interface QARequest {
  question: string;
  focus_path?: string;
  selection?: string;
}

export interface QACitation {
  path: string;
  start_line: number;
  end_line: number;
}

export interface QAResponse {
  answer: string;
  citations?: QACitation[];
  draft_comment?: string;
}

export type QAMode = 'gemini' | 'vertex' | 'offline' | 'disabled';

export interface MeResponse {
  authenticated: boolean;
  login: string;
  mode: 'local' | 'hosted';
  qa_mode?: QAMode;
}

export interface HeadsResponse {
  heads: string[];
  default_base: string;
  repo: string;
}
