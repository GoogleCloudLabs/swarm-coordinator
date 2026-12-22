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

// AGENT_UNIT: Inline comment composer rendered inside the diff, directly under the selected line range.
import { useContext, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import type { SelectedLine } from '../contracts/panel_contract';
import { locationLabel, rangeComment } from '../lib/line_selection';
import { ReviewActionsContext } from '../lib/review_actions_context';

export interface InlineComposerProps {
  selection: SelectedLine;
}

export function InlineComposer({ selection }: InlineComposerProps) {
  const actions = useContext(ReviewActionsContext);
  const [draft, setDraft] = useState('');
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const label = locationLabel(selection);

  useEffect(() => {
    setDraft('');
  }, [selection.path, selection.line, selection.startLine, selection.side]);

  useEffect(() => {
    if (selection.intent === 'comment' || (!selection.intent && !selection.startLine)) {
      textareaRef.current?.focus();
    }
  }, [selection]);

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

  const handleKeyDown = (e: KeyboardEvent<HTMLFormElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      cancel();
    }
  };

  return (
    <form className="inline-composer" data-testid="inline-comment-box" onSubmit={handleStage} onKeyDown={handleKeyDown}>
      <span className="pill mono inline-composer-loc">{label}</span>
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
  );
}
