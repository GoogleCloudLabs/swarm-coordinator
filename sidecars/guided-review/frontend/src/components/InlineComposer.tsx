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

// AGENT_UNIT: Unified 2-tab inline diff card (Comment | Ask Agent, comment-only when Ask Agent is disabled) under the selected line or range.
import { useContext, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import type { SelectedLine } from '../contracts/panel_contract';
import { locationLabel, rangeComment } from '../lib/line_selection';
import { ReviewActionsContext } from '../lib/review_actions_context';
import { InlineAskTab } from './InlineAskTab';

export interface InlineComposerProps {
  selection: SelectedLine;
}

type InlineTab = 'comment' | 'ask';

export function InlineComposer({ selection }: InlineComposerProps) {
  const actions = useContext(ReviewActionsContext);
  const [tab, setTab] = useState<InlineTab>(selection.intent === 'ask' ? 'ask' : 'comment');
  const [draft, setDraft] = useState('');
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const focusCommentNext = useRef(false);
  const label = locationLabel(selection);
  const askEnabled = actions?.qaMode !== 'disabled';
  const activeTab: InlineTab = askEnabled ? tab : 'comment';

  useEffect(() => {
    setDraft('');
    setTab(selection.intent === 'ask' ? 'ask' : 'comment');
  }, [selection.path, selection.line, selection.startLine, selection.side]);

  useEffect(() => {
    if (selection.intent === 'ask') setTab('ask');
    else if (selection.intent === 'comment') setTab('comment');
  }, [selection.intent]);

  useEffect(() => {
    const askFallback = !askEnabled && selection.intent === 'ask';
    if (activeTab === 'comment' && (focusCommentNext.current || selection.intent === 'comment' || askFallback || (!selection.intent && !selection.startLine))) {
      focusCommentNext.current = false;
      textareaRef.current?.focus();
    }
  }, [activeTab, askEnabled, selection]);

  if (!actions) return null;

  const cancel = () => {
    setDraft('');
    actions.onClearSelectedLine();
  };

  const handleStage = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed) return;
    actions.onStageComment(rangeComment(selection, trimmed));
    setDraft('');
    actions.onClearSelectedLine();
  };

  const handleCardKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      cancel();
    }
  };

  const handleEditAsComment = (prefill: string) => {
    focusCommentNext.current = true;
    setDraft(prefill);
    setTab('comment');
  };

  return (
    <div className="inline-composer" data-testid="inline-comment-box" onKeyDown={handleCardKeyDown}>
      <div className="inline-composer-head">
        <div className="inline-composer-tabs" role="tablist" aria-label="Inline line actions">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'comment'}
            className={`inline-tab${activeTab === 'comment' ? ' is-active' : ''}`}
            onClick={() => { focusCommentNext.current = true; setTab('comment'); }}
          >
            Comment
          </button>
          {askEnabled ? (
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'ask'}
              className={`inline-tab${activeTab === 'ask' ? ' is-active' : ''}`}
              onClick={() => setTab('ask')}
            >
              Ask Agent
            </button>
          ) : null}
        </div>
        <span className="pill mono inline-composer-loc">{label}</span>
      </div>

      {activeTab === 'comment' ? (
        <form className="inline-comment-form" onSubmit={handleStage}>
          <textarea
            ref={textareaRef}
            aria-label="Inline comment"
            className="input-compact inline-textarea"
            rows={3}
            placeholder={`Comment on ${label}…`}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
          />
          <div className="inline-composer-actions">
            <button type="submit" className="btn btn-primary">Stage Comment</button>
            <button type="button" className="btn btn-secondary" onClick={cancel}>Cancel</button>
            <span className="muted inline-composer-hint">Esc to cancel</span>
          </div>
        </form>
      ) : (
        <InlineAskTab
          selection={selection}
          actions={actions}
          onEditAsComment={handleEditAsComment}
          onCancel={cancel}
        />
      )}
    </div>
  );
}
