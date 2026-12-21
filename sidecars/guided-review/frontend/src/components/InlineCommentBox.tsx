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

// AGENT_UNIT: Staged comment list with jump-to-line, inline edit, and remove, shown in the Finish review panel.
import { useState } from 'react';
import type { StagedComment } from '../contracts/panel_contract';
import type { CommentSide } from '../contracts/review_bundle';
import { commentLocation } from '../lib/line_selection';

export interface StagedCommentListProps {
  stagedComments: StagedComment[];
  onUpdateComment: (id: string, body: string) => void;
  onRemoveComment: (id: string) => void;
  onJumpToFile: (path: string, line?: number, side?: CommentSide) => void;
}

export function StagedCommentList({ stagedComments, onUpdateComment, onRemoveComment, onJumpToFile }: StagedCommentListProps) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editBody, setEditBody] = useState('');

  if (stagedComments.length === 0) return <p className="muted">No staged comments.</p>;

  const handleSaveEdit = (id: string) => {
    const trimmed = editBody.trim();
    if (!trimmed) return;
    onUpdateComment(id, trimmed);
    setEditingId(null);
    setEditBody('');
  };

  return (
    <div className="staged-comments-section" data-testid="staged-comment-list">
      <h3 className="staged-comments-title">Staged comments ({stagedComments.length})</h3>
      <ul className="staged-comments-list">
        {stagedComments.map((c) => (
          <li key={c.id} className="staged-comment-item">
            <button
              type="button"
              className="btn btn-link mono staged-comment-loc"
              onClick={() => (c.side ? onJumpToFile(c.path, c.line, c.side) : onJumpToFile(c.path, c.line))}
            >
              {commentLocation(c)}
            </button>
            {editingId === c.id ? (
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
                  <button type="button" className="btn btn-secondary" onClick={() => { setEditingId(c.id); setEditBody(c.body); }}>
                    Edit
                  </button>
                  <button type="button" className="btn btn-secondary" onClick={() => onRemoveComment(c.id)}>Remove</button>
                </span>
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
