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

// AGENT_UNIT: Auto-discovered panel module contract and shared live review state props for Issue #8 panels.
import type { ComponentType } from 'react';
import type { CommentSide, QAMode, ReviewBundle, ReviewComment } from './review_bundle';

export interface StagedComment extends ReviewComment {
  id: string;
}

export interface SelectedLine {
  path: string;
  /** Last line of the selection (the only line for a single-line selection). */
  line: number;
  /** First line of a multi-line range on the same side and hunk; absent for one line. */
  startLine?: number;
  /** Line a Shift-click range grows from (the last plain-clicked line). */
  anchorLine?: number;
  side?: CommentSide;
  /** Selected diff row text, newline-joined for a range. */
  text?: string;
  /** Set by the range action bar so the Ask Agent drawer or comment box takes focus. */
  intent?: 'ask' | 'comment';
}

export interface PanelMeta {
  id: string;
  slot: 'bar' | 'drawer' | 'section';
  order: number;
}

export interface ReviewPanelProps {
  bundle: ReviewBundle;
  provider: 'local' | 'github';
  repo: string;
  refName: string;
  mode: 'local' | 'hosted';
  qaMode?: QAMode;
  authenticated: boolean;
  activeFile: string | null;
  selectedLine: SelectedLine | null;
  stagedComments: StagedComment[];
  onStageComment: (c: ReviewComment) => void;
  onRemoveComment: (id: string) => void;
  onUpdateComment: (id: string, body: string) => void;
  onClearComments: () => void;
  onJumpToFile: (path: string, line?: number, side?: CommentSide) => void;
  onClearSelectedLine: () => void;
}

export interface PanelModule {
  panelMeta: PanelMeta;
  default: ComponentType<ReviewPanelProps>;
}
