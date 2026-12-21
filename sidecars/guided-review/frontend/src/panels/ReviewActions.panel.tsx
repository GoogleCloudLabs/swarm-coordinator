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

// AGENT_UNIT: Auto-discovered sticky review actions bar with inline comment staging and live decision submission.
import { useEffect, useRef, useState } from 'react';
import { InlineCommentBox } from '../components/InlineCommentBox';
import type { PanelMeta, ReviewPanelProps } from '../contracts/panel_contract';
import { submitReviewDecision } from '../lib/interaction_api';
import '../styles/review_panels.css';

export const panelMeta: PanelMeta = {
  id: 'review-actions',
  slot: 'bar',
  order: 10,
};

type SubmitAction = 'approve' | 'request_changes' | 'comment';

const ACTION_LABEL: Record<SubmitAction, string> = {
  approve: 'Approve',
  request_changes: 'Request changes',
  comment: 'Comment',
};

export default function ReviewActionsPanel({
  provider,
  repo,
  refName,
  selectedLine,
  stagedComments,
  onStageComment,
  onUpdateComment,
  onRemoveComment,
  onClearComments,
  onJumpToFile,
  onClearSelectedLine,
}: ReviewPanelProps) {
  const [summary, setSummary] = useState('');
  const [submitting, setSubmitting] = useState<SubmitAction | null>(null);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const reqSeq = useRef(0);

  useEffect(() => {
    reqSeq.current += 1;
    setSummary('');
    setSubmitting(null);
    setFeedback(null);
  }, [provider, repo, refName]);

  const handleDecision = async (action: SubmitAction) => {
    if (submitting !== null) return;
    const seq = ++reqSeq.current;
    setSubmitting(action);
    setFeedback(null);
    const comments = stagedComments.map(({ path, start_line, start_side, line, side, body }) => ({
      path,
      ...(line !== undefined && start_line !== undefined && start_line < line
        ? { start_line, ...(start_side ? { start_side } : {}) }
        : {}),
      ...(line !== undefined ? { line } : {}),
      ...(line !== undefined && side ? { side } : {}),
      body,
    }));
    try {
      await submitReviewDecision({
        provider,
        repo,
        ref: refName,
        action,
        summary: summary.trim(),
        comments,
      });
      if (seq !== reqSeq.current) return;
      onClearComments();
      setSummary('');
      setFeedback({ kind: 'ok', text: `${ACTION_LABEL[action]} submitted.` });
    } catch (err) {
      if (seq !== reqSeq.current) return;
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (seq === reqSeq.current) setSubmitting(null);
    }
  };

  return (
    <section className="review-actions-panel" data-testid="review-actions-panel" aria-label="Review actions">
      <div className="decision-bar">
        <input
          aria-label="Review summary"
          className="input-compact decision-summary"
          type="text"
          placeholder="Overall review summary…"
          value={summary}
          onChange={(e) => setSummary(e.target.value)}
        />
        {stagedComments.length > 0 ? (
          <span className="pill mono staged-count-pill">{stagedComments.length} staged</span>
        ) : null}
        <div className="decision-buttons">
          <button
            type="button"
            className="btn btn-approve"
            disabled={submitting !== null}
            onClick={() => void handleDecision('approve')}
          >
            Approve
          </button>
          <button
            type="button"
            className="btn btn-request-changes"
            disabled={submitting !== null}
            onClick={() => void handleDecision('request_changes')}
          >
            Request Changes
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={submitting !== null}
            onClick={() => void handleDecision('comment')}
          >
            Comment Only
          </button>
        </div>
      </div>

      {feedback ? (
        <div
          className={feedback.kind === 'err' ? 'panel-feedback panel-feedback-err' : 'panel-feedback panel-feedback-ok'}
          role={feedback.kind === 'err' ? 'alert' : 'status'}
        >
          {feedback.text}
        </div>
      ) : null}

      <InlineCommentBox
        selectedLine={selectedLine}
        stagedComments={stagedComments}
        onStageComment={onStageComment}
        onUpdateComment={onUpdateComment}
        onRemoveComment={onRemoveComment}
        onJumpToFile={onJumpToFile}
        onClearSelectedLine={onClearSelectedLine}
      />
    </section>
  );
}
