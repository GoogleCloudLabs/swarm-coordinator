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

// AGENT_UNIT: Inline comment composer for selected diff lines and pending staged comments list.
import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { SelectedLine, StagedComment } from '../contracts/panel_contract';
import type { CommentSide, ReviewComment } from '../contracts/review_bundle';
import { commentLocation, locationLabel, rangeComment } from '../lib/line_selection';

export interface InlineCommentBoxProps {
  selectedLine: SelectedLine | null;
  stagedComments: StagedComment[];
  onStageComment: (comment: ReviewComment) => void;
  onUpdateComment: (id: string, body: string) => void;
  onRemoveComment: (id: string) => void;
  onJumpToFile: (path: string, line?: number, side?: CommentSide) => void;
  onClearSelectedLine: () => void;
}

export function InlineCommentBox({
  selectedLine, stagedComments, onStageComment, onUpdateComment, onRemoveComment, onJumpToFile, onClearSelectedLine,
}: InlineCommentBoxProps) {
  const [draft, setDraft] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editBody, setEditBody] = useState('');
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    setDraft('');
  }, [selectedLine?.path, selectedLine?.line, selectedLine?.startLine, selectedLine?.side]);

  useEffect(() => {
    if (selectedLine?.intent === 'comment') textareaRef.current?.focus();
  }, [selectedLine]);

  if (!selectedLine && stagedComments.length === 0) return null;

  const handleStage = (e: FormEvent) => {
    e.preventDefault();
    if (!selectedLine) return;
    const trimmed = draft.trim();
    if (!trimmed) return;
    onStageComment(rangeComment(selectedLine, trimmed));
    setDraft('');
    onClearSelectedLine();
  };

  const handleSaveEdit = (id: string) => {
    const trimmed = editBody.trim();
    if (!trimmed) return;
    onUpdateComment(id, trimmed);
    setEditingId(null);
    setEditBody('');
  };

  return (
    <div className="inline-comment-box" data-testid="inline-comment-box">
      {selectedLine ? (
        <form className="inline-composer" onSubmit={handleStage}>
          <div className="inline-composer-head">
            <span className="pill mono">{locationLabel(selectedLine)}</span>
            {selectedLine.text ? <code className="inline-line-preview mono muted">{selectedLine.text}</code> : null}
          </div>
          <textarea
            ref={textareaRef}
            aria-label="Inline comment"
            className="input-compact inline-textarea"
            rows={2}
            placeholder={`Comment on ${locationLabel(selectedLine)}…`}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
          />
          <div className="inline-composer-actions">
            <button type="submit" className="btn btn-primary">Stage Comment</button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => { setDraft(''); onClearSelectedLine(); }}
            >
              Cancel
            </button>
          </div>
        </form>
      ) : null}

      {stagedComments.length > 0 ? (
        <div className="staged-comments-section">
          <div className="staged-comments-title muted">Pending staged comments ({stagedComments.length})</div>
          <ul className="staged-comments-list">
            {stagedComments.map((c) => {
              const loc = commentLocation(c);
              const isEditing = editingId === c.id;
              return (
                <li key={c.id} className="staged-comment-item">
                  <button
                    type="button"
                    className="btn btn-link mono staged-comment-loc"
                    onClick={() => (c.side ? onJumpToFile(c.path, c.line, c.side) : onJumpToFile(c.path, c.line))}
                  >
                    {loc}
                  </button>
                  {isEditing ? (
                    <div className="staged-comment-edit">
                      <input
                        aria-label="Edit comment"
                        className="input-compact"
                        type="text"
                        value={editBody}
                        onChange={(e) => setEditBody(e.target.value)}
                      />
                      <button type="button" className="btn btn-primary" onClick={() => handleSaveEdit(c.id)}>Save</button>
                      <button type="button" className="btn btn-secondary" onClick={() => setEditingId(null)}>Cancel</button>
                    </div>
                  ) : (
                    <div className="staged-comment-view">
                      <span className="staged-comment-body">{c.body}</span>
                      <span className="staged-comment-btns">
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => { setEditingId(c.id); setEditBody(c.body); }}
                        >
                          Edit
                        </button>
                        <button type="button" className="btn btn-secondary" onClick={() => onRemoveComment(c.id)}>
                          Remove
                        </button>
                      </span>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
