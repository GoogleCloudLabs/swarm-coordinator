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

// AGENT_UNIT: Header-launched slide-over Ask Agent Q&A drawer with offline notice, kill switch, shortcuts, citations, and handoff support.
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { AskAgentNotice, isAskSubmitShortcut } from '../components/AskAgentNotice';
import { AskAgentResponse } from '../components/AskAgentResponse';
import { ErrorNotice } from '../components/ErrorNotice';
import { LineRangeContext } from '../components/LineRangeContext';
import type { PanelMeta, ReviewPanelProps, SelectedLine } from '../contracts/panel_contract';
import type { QAResponse } from '../contracts/review_bundle';
import { subscribeAskDrawer } from '../lib/ask_drawer_bus';
import { repoDisplayName, truncateScopeLabel } from '../lib/display_labels';
import { friendlyError } from '../lib/friendly_error';
import { askReviewAgent } from '../lib/interaction_api';
import { locationLabel, rangeStart, selectionContext } from '../lib/line_selection';
import { useBackdropDismiss, useDocumentEscape } from '../lib/use_overlay_a11y';
import '../styles/review_panels.css';

export const panelMeta: PanelMeta = { id: 'ask-agent', slot: 'bar', order: 5 };

export default function AskAgentPanel({
  bundle, provider, repo, refName, mode, qaMode, activeFile, selectedLine, onStageComment, onJumpToFile,
}: ReviewPanelProps) {
  const [open, setOpen] = useState(false);
  const [question, setQuestion] = useState('');
  const [loading, setLoading] = useState(false);
  const [response, setResponse] = useState<QAResponse | null>(null);
  const [handoffSel, setHandoffSel] = useState<SelectedLine | null>(null);
  const [error, setError] = useState('');
  const [stagedNotice, setStagedNotice] = useState('');
  const reqSeq = useRef(0);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    reqSeq.current += 1;
    setOpen(false); setQuestion(''); setLoading(false); setResponse(null); setHandoffSel(null); setError(''); setStagedNotice('');
  }, [provider, repo, refName]);

  useEffect(() => subscribeAskDrawer((payload) => {
    setQuestion(payload.question); setResponse(payload.response); setHandoffSel(payload.selection);
    setError(''); setStagedNotice(''); setOpen(true);
  }), []);

  useEffect(() => { if (open) inputRef.current?.focus(); }, [open]);

  const closeDrawer = () => { setOpen(false); triggerRef.current?.focus(); };
  useDocumentEscape(open, closeDrawer);
  useBackdropDismiss(open, backdropRef, closeDrawer);
  const activeSel = handoffSel ?? selectedLine;
  const focusPath = activeSel?.path ?? activeFile ?? '';
  const selection = selectionContext(activeSel);
  const showContext = Boolean(activeSel && (handoffSel || rangeStart(activeSel) < activeSel.line));

  const submitQuestion = async () => {
    const trimmed = question.trim();
    if (!trimmed || loading) return;
    const seq = ++reqSeq.current;
    setLoading(true); setResponse(null); setError(''); setStagedNotice('');
    try {
      const data = await askReviewAgent({ provider, repo, ref: refName, question: trimmed, focus_path: focusPath, selection });
      if (seq !== reqSeq.current) return;
      setResponse(data);
      setQuestion('');
    } catch (err) {
      if (seq !== reqSeq.current) return;
      setError(friendlyError(err));
    } finally {
      if (seq === reqSeq.current) setLoading(false);
    }
  };

  const handleAsk = (e: FormEvent) => { e.preventDefault(); void submitQuestion(); };
  const handleTextareaKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isAskSubmitShortcut(e)) { e.preventDefault(); void submitQuestion(); }
  };

  const handleStageDraft = () => {
    const draft = response?.draft_comment?.trim();
    if (!draft) return;
    const firstCitation = response?.citations?.find((c) => Boolean(c.path));
    const path = firstCitation?.path || activeSel?.path || activeFile || bundle.files[0]?.path || '';
    const line = firstCitation ? (firstCitation.start_line > 0 ? firstCitation.start_line : undefined) : activeSel?.line;
    const sameAnchor = !firstCitation || (firstCitation.path === activeSel?.path && firstCitation.start_line === activeSel?.line);
    const side = line !== undefined && sameAnchor ? activeSel?.side : undefined;
    onStageComment({ path, ...(line !== undefined ? { line } : {}), ...(side ? { side } : {}), body: draft });
    setStagedNotice('Draft comment staged.');
  };

  const scopeLabel = activeSel ? locationLabel(activeSel) : activeFile || `${repoDisplayName(repo || bundle.repo)} · ${refName}`;
  // ASK_AGENT_ENABLED kill switch: hide the header button and drawer entirely (hooks above still run).
  if (qaMode === 'disabled') return null;

  return (
    <div className="ask-agent-panel" data-testid="ask-agent-panel">
      <button
        ref={triggerRef} type="button" className="btn btn-secondary ask-agent-toggle"
        aria-expanded={open} aria-haspopup="dialog" onClick={() => (open ? closeDrawer() : setOpen(true))}
      >
        Ask Agent
      </button>

      {open ? (
        <>
          <div ref={backdropRef} className="ask-agent-backdrop" data-testid="ask-agent-backdrop" aria-hidden="true" />
          <section className="ask-agent-drawer ask-agent-overlay is-open" role="dialog" aria-labelledby="ask-agent-title" data-testid="ask-agent-drawer">
            <div className="ask-agent-header">
              <h2 id="ask-agent-title" className="finish-review-title ask-agent-heading">Ask Agent</h2>
              <span className="pill mono ask-agent-scope" data-testid="ask-agent-scope" title={scopeLabel}>{truncateScopeLabel(scopeLabel)}</span>
              <button type="button" className="btn btn-secondary" onClick={closeDrawer}>Close</button>
            </div>
            <div className="ask-agent-body">
              <AskAgentNotice mode={mode} qaMode={qaMode} />
              {showContext && activeSel ? <LineRangeContext selection={activeSel} /> : null}
              <form className="ask-agent-form" onSubmit={handleAsk}>
                <textarea
                  ref={inputRef} aria-label="Ask about this PR" className="input-compact ask-agent-input" rows={3}
                  placeholder="Ask about this PR, selected file, or diff line…"
                  value={question} onChange={(e) => setQuestion(e.target.value)} onKeyDown={handleTextareaKeyDown}
                />
                <button type="submit" className="btn btn-primary" disabled={loading}>{loading ? 'Asking…' : 'Ask'}</button>
              </form>
              {error ? <ErrorNotice message={error} retryDisabled={loading} onRetry={() => void submitQuestion()} /> : null}
              {response ? (
                <AskAgentResponse response={response} mode={mode} stagedNotice={stagedNotice} onJumpToFile={onJumpToFile} onStageDraft={handleStageDraft} />
              ) : null}
            </div>
          </section>
        </>
      ) : null}
    </div>
  );
}
