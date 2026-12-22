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

// AGENT_UNIT: Auto-discovered header review bar: staged count, per-ref staged persistence, and the Finish review panel.
import { useEffect, useRef, useState } from 'react';
import { FinishReviewPanel, type SubmitAction } from '../components/FinishReviewPanel';
import type { PanelMeta, ReviewPanelProps } from '../contracts/panel_contract';
import { effectiveTier } from '../lib/file_grouping';
import { friendlyError } from '../lib/friendly_error';
import { submitReviewDecision } from '../lib/interaction_api';
import { loadReviewedFiles } from '../lib/reviewed_storage';
import { loadStagedComments, saveStagedComments } from '../lib/staged_storage';
import '../styles/review_panels.css';

export const panelMeta: PanelMeta = { id: 'review-actions', slot: 'bar', order: 10 };

const ACTION_LABEL: Record<SubmitAction, string> = {
  approve: 'Approve',
  request_changes: 'Request changes',
  comment: 'Comment',
};

export default function ReviewActionsPanel(props: ReviewPanelProps) {
  const { bundle, provider, repo, refName, stagedComments, onStageComment, onClearComments } = props;
  const [open, setOpen] = useState(false);
  const [summary, setSummary] = useState('');
  const [submitting, setSubmitting] = useState<SubmitAction | null>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [lastAction, setLastAction] = useState<SubmitAction | null>(null);
  const reqSeq = useRef(0);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const storeKey = `${repo}::${refName}`;
  const loadedKey = useRef<string | null>(null);
  const skipSave = useRef(false);
  const clearOnUnmount = useRef(onClearComments);
  clearOnUnmount.current = onClearComments;

  // App keeps staged comments while this panel is gone (failed load, logout). They are already saved under
  // their own ref, so drop them from memory on unmount; the next mount restores whatever its ref saved.
  useEffect(() => () => clearOnUnmount.current(), []);

  // Swap staged comments when the repo or ref changes, and restore saved ones on first load (refresh).
  useEffect(() => {
    reqSeq.current += 1;
    setSummary('');
    setSubmitting(null);
    setNotice('');
    setError('');
    setOpen(false);
    const firstLoad = loadedKey.current === null;
    loadedKey.current = storeKey;
    skipSave.current = true;
    if (!firstLoad) onClearComments();
    if (firstLoad && stagedComments.length > 0) return;
    for (const c of loadStagedComments(repo, refName)) onStageComment(c);
    // Only a repo or ref change re-runs this; staged comment edits are saved by the effect below.
  }, [storeKey]);

  useEffect(() => {
    if (skipSave.current) {
      skipSave.current = false;
      return;
    }
    saveStagedComments(repo, refName, stagedComments);
  }, [stagedComments]);

  const mustRead = bundle.files.filter((f) => effectiveTier(f) === 'must_read');
  const reviewed = open ? loadReviewedFiles(repo || bundle.repo, bundle.head_ref) : {};
  const unreadMustRead = mustRead.filter((f) => !reviewed[f.path]).length;

  const closePanel = () => { setOpen(false); triggerRef.current?.focus(); };

  const handleDecision = async (action: SubmitAction) => {
    if (submitting !== null) return;
    const seq = ++reqSeq.current;
    setSubmitting(action); setError(''); setNotice(''); setLastAction(action);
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
      await submitReviewDecision({ provider, repo, ref: refName, action, summary: summary.trim(), comments });
      if (seq !== reqSeq.current) return;
      onClearComments();
      saveStagedComments(repo, refName, []);
      setSummary('');
      closePanel();
      setNotice(`${ACTION_LABEL[action]} submitted.`);
    } catch (err) {
      if (seq !== reqSeq.current) return;
      setError(friendlyError(err));
    } finally {
      if (seq === reqSeq.current) setSubmitting(null);
    }
  };

  return (
    <section className="review-actions-panel" data-testid="review-actions-panel" aria-label="Review actions">
      <div className="decision-bar">
        {notice ? <span className="panel-feedback panel-feedback-ok" role="status">{notice}</span> : null}
        {stagedComments.length > 0 ? <span className="pill staged-count-pill">{stagedComments.length} staged</span> : null}
        <button ref={triggerRef} type="button" className="btn btn-primary" aria-expanded={open} aria-haspopup="dialog" onClick={() => (open ? closePanel() : setOpen(true))}>
          Finish review
        </button>
      </div>
      {open ? (
        <FinishReviewPanel
          summary={summary} onSummaryChange={setSummary} stagedComments={stagedComments}
          unreadMustRead={unreadMustRead} totalMustRead={mustRead.length} submitting={submitting} error={error}
          onDecision={(a) => void handleDecision(a)} onRetry={lastAction ? () => void handleDecision(lastAction) : undefined} onClose={closePanel}
          onUpdateComment={props.onUpdateComment} onRemoveComment={props.onRemoveComment} onJumpToFile={props.onJumpToFile}
        />
      ) : null}
    </section>
  );
}
