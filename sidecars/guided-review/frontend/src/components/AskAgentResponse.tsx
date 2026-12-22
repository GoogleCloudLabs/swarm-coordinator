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

// AGENT_UNIT: Ask Agent answer view with clickable wrapped file:line citations and mode-aware draft comment button.
import type { QACitation, QAResponse } from '../contracts/review_bundle';

export interface AskAgentResponseProps {
  response: QAResponse;
  mode?: 'local' | 'hosted';
  stagedNotice: string;
  onJumpToFile: (path: string, line?: number) => void;
  onStageDraft: () => void;
}

export function formatCitation(c: QACitation): string {
  if (c.start_line <= 0) return c.path;
  return c.end_line > c.start_line ? `${c.path}:${c.start_line}-${c.end_line}` : `${c.path}:${c.start_line}`;
}

export function CitationPills({
  citations, onJumpToFile,
}: { citations?: QACitation[]; onJumpToFile?: (path: string, line?: number) => void }) {
  if (!citations || citations.length === 0) return null;
  return (
    <div className="ask-agent-citations">
      {citations.map((c, idx) => (
        <button
          key={`${c.path}-${c.start_line}-${c.end_line}-${idx}`}
          type="button"
          className="pill mono citation-pill"
          onClick={() => onJumpToFile?.(c.path, c.start_line > 0 ? c.start_line : undefined)}
        >
          {formatCitation(c)}
        </button>
      ))}
    </div>
  );
}

export function AskAgentResponse({
  response, mode = 'hosted', stagedNotice, onJumpToFile, onStageDraft,
}: AskAgentResponseProps) {
  const draftComment = response.draft_comment?.trim() ?? '';
  const draftLabel = mode === 'local' ? 'Stage Draft Comment' : 'Stage as GitHub Comment';
  return (
    <div className="ask-agent-response">
      <p className="ask-agent-answer">{response.answer}</p>
      <CitationPills citations={response.citations} onJumpToFile={onJumpToFile} />
      {draftComment ? (
        <div className="ask-agent-draft">
          <p className="ask-agent-draft-text">{draftComment}</p>
          <button type="button" className="btn btn-primary" onClick={onStageDraft}>{draftLabel}</button>
        </div>
      ) : null}
      {stagedNotice ? <div className="panel-feedback panel-feedback-ok" role="status">{stagedNotice}</div> : null}
    </div>
  );
}
