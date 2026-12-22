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

// AGENT_UNIT: Inline diff Ask Agent tab with collapsible line context, Q&A response, and comment/drawer handoffs.
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import type { SelectedLine } from '../contracts/panel_contract';
import type { QAResponse } from '../contracts/review_bundle';
import { openAskDrawerWith } from '../lib/ask_drawer_bus';
import { friendlyError } from '../lib/friendly_error';
import { askReviewAgent } from '../lib/interaction_api';
import { rangeStart, selectionContext } from '../lib/line_selection';
import type { ReviewActions } from '../lib/review_actions_context';
import { AskAgentNotice, isAskSubmitShortcut } from './AskAgentNotice';
import { CitationPills } from './AskAgentResponse';
import { ErrorNotice } from './ErrorNotice';

export interface InlineAskTabProps {
  selection: SelectedLine;
  actions: ReviewActions;
  autoFocusInput?: boolean;
  onEditAsComment: (draft: string) => void;
  onCancel: () => void;
}

export function InlineAskTab({ selection, actions, autoFocusInput = true, onEditAsComment, onCancel }: InlineAskTabProps) {
  const [question, setQuestion] = useState('');
  const [askedQuestion, setAskedQuestion] = useState('');
  const [loading, setLoading] = useState(false);
  const [response, setResponse] = useState<QAResponse | null>(null);
  const [error, setError] = useState('');
  const reqSeq = useRef(0);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    reqSeq.current += 1;
    setQuestion(''); setAskedQuestion(''); setLoading(false); setResponse(null); setError('');
    if (autoFocusInput) inputRef.current?.focus();
  }, [selection.path, selection.line, selection.startLine, selection.side, autoFocusInput]);

  const ctxText = selectionContext(selection);
  const lineCount = selection.line - rangeStart(selection) + 1;
  const mode = actions.mode ?? (actions.provider === 'local' ? 'local' : 'hosted');

  const submitQuestion = async () => {
    const trimmed = question.trim();
    if (!trimmed || loading) return;
    const seq = ++reqSeq.current;
    setLoading(true); setResponse(null); setError(''); setAskedQuestion(trimmed);
    try {
      const data = await askReviewAgent({
        provider: actions.provider ?? (mode === 'local' ? 'local' : 'github'),
        repo: actions.repo ?? '',
        ref: actions.refName ?? '',
        question: trimmed,
        focus_path: selection.path,
        selection: ctxText,
      });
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

  const handleSubmit = (e: FormEvent) => { e.preventDefault(); void submitQuestion(); };
  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isAskSubmitShortcut(e)) { e.preventDefault(); void submitQuestion(); }
  };

  return (
    <div className="inline-ask-tab" data-testid="inline-ask-tab">
      <AskAgentNotice mode={mode} qaMode={actions.qaMode} />
      <details className="inline-ask-context" data-testid="inline-ask-context">
        <summary className="mono">{`Context · ${lineCount} ${lineCount === 1 ? 'line' : 'lines'}`}</summary>
        <pre className="line-range-snippet mono">{ctxText}</pre>
      </details>

      <form className="ask-agent-form" onSubmit={handleSubmit}>
        <textarea
          ref={inputRef} aria-label="Ask Agent about selected lines" className="input-compact inline-textarea" rows={3}
          placeholder={lineCount > 1 ? 'Ask about these lines…' : 'Ask about this line…'}
          value={question} onChange={(e) => setQuestion(e.target.value)} onKeyDown={handleKeyDown}
        />
        <div className="inline-composer-actions">
          <button type="submit" className="btn btn-primary" disabled={loading}>{loading ? 'Asking…' : 'Ask'}</button>
          <button type="button" className="btn btn-secondary" onClick={onCancel}>Cancel</button>
          <span className="muted inline-composer-hint">Ctrl/⌘+Enter to ask · Esc to cancel</span>
        </div>
      </form>

      {error ? <ErrorNotice message={error} retryDisabled={loading} onRetry={() => void submitQuestion()} /> : null}

      {response ? (
        <div className="ask-agent-response">
          <p className="ask-agent-answer">{response.answer}</p>
          <CitationPills citations={response.citations} onJumpToFile={actions.onJumpToFile} />
          <div className="inline-ask-handoff">
            <button type="button" className="btn btn-primary" onClick={() => onEditAsComment(response.draft_comment?.trim() || response.answer)}>
              Edit as comment
            </button>
            <button type="button" className="btn btn-secondary" onClick={() => openAskDrawerWith({ question: askedQuestion, response, selection })}>
              Open in PR drawer
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
