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

// AGENT_UNIT: Finish review overlay with summary, staged comments, unread Must Read warning, and the three decisions.
import { useEffect, useRef, type KeyboardEvent } from 'react';
import type { StagedComment } from '../contracts/panel_contract';
import type { CommentSide } from '../contracts/review_bundle';
import { StagedCommentList } from './InlineCommentBox';

export type SubmitAction = 'approve' | 'request_changes' | 'comment';

export interface FinishReviewPanelProps {
  summary: string;
  onSummaryChange: (value: string) => void;
  stagedComments: StagedComment[];
  unreadMustRead: number;
  totalMustRead: number;
  submitting: SubmitAction | null;
  error: string;
  onDecision: (action: SubmitAction) => void;
  onClose: () => void;
  onUpdateComment: (id: string, body: string) => void;
  onRemoveComment: (id: string) => void;
  onJumpToFile: (path: string, line?: number, side?: CommentSide) => void;
}

export function FinishReviewPanel(props: FinishReviewPanelProps) {
  const { summary, onSummaryChange, unreadMustRead, totalMustRead, submitting, error, onDecision, onClose } = props;
  const summaryRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    summaryRef.current?.focus();
  }, []);

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    }
  };

  const busy = submitting !== null;
  return (
    <div className="finish-review-panel" role="dialog" aria-label="Finish review" onKeyDown={handleKeyDown}>
      <div className="finish-review-head">
        <h2 className="finish-review-title">Finish review</h2>
        <button type="button" className="btn btn-secondary" onClick={onClose}>Close</button>
      </div>
      {unreadMustRead > 0 ? (
        <p className="finish-review-warning">
          {unreadMustRead} of {totalMustRead} Must Read files not marked reviewed.
        </p>
      ) : null}
      <label className="finish-review-field">
        <span>Summary</span>
        <textarea
          ref={summaryRef}
          aria-label="Review summary"
          className="input-compact"
          rows={3}
          placeholder="Overall review summary…"
          value={summary}
          onChange={(e) => onSummaryChange(e.target.value)}
        />
      </label>
      <StagedCommentList
        stagedComments={props.stagedComments}
        onUpdateComment={props.onUpdateComment}
        onRemoveComment={props.onRemoveComment}
        onJumpToFile={props.onJumpToFile}
      />
      {error ? <div className="panel-feedback panel-feedback-err" role="alert">{error}</div> : null}
      <div className="decision-buttons">
        <button type="button" className="btn btn-approve" disabled={busy} onClick={() => onDecision('approve')}>
          Approve
        </button>
        <button type="button" className="btn btn-request-changes" disabled={busy} onClick={() => onDecision('request_changes')}>
          Request Changes
        </button>
        <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => onDecision('comment')}>
          Comment Only
        </button>
      </div>
    </div>
  );
}
