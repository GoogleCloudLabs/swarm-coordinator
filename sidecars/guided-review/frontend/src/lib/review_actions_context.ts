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

// AGENT_UNIT: React context that hands live review actions and Q&A context to inline diff composers.
import { createContext } from 'react';
import type { CommentSide, QAMode, ReviewComment } from '../contracts/review_bundle';

export interface ReviewActions {
  provider?: 'local' | 'github';
  repo?: string;
  refName?: string;
  mode?: 'local' | 'hosted';
  qaMode?: QAMode;
  onStageComment: (comment: ReviewComment) => void;
  onClearSelectedLine: () => void;
  onJumpToFile?: (path: string, line?: number, side?: CommentSide) => void;
}

/** Null outside the App shell, so a standalone diff view renders without a comment box. */
export const ReviewActionsContext = createContext<ReviewActions | null>(null);
