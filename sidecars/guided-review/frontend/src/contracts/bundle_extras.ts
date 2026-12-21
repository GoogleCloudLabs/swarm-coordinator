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

// AGENT_UNIT: Portable TypeScript contracts for moved blocks, ticket metadata, and repository invariants.
export interface MovedBlock {
  start_line: number;
  end_line: number;
  source_path: string;
  source_start_line: number;
  source_end_line: number;
  exact: boolean;
}

export interface TicketMeta {
  id: string;
  title?: string;
  url?: string;
}

export interface InvariantSignal {
  id: string;
  label: string;
  status: 'pass' | 'warn' | 'fail' | 'unknown' | string;
  detail?: string;
}

export interface InvariantsSummary {
  gate_verdict?: string;
  signals?: InvariantSignal[];
}
