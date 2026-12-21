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

// AGENT_UNIT: Auto-discovered slide-over Ask Agent Q&A drawer with clickable citations and one-click comment staging.
import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { PanelMeta, ReviewPanelProps } from '../contracts/panel_contract';
import type { QACitation, QAResponse } from '../contracts/review_bundle';
import { LineRangeContext } from '../components/LineRangeActionBar';
import { askReviewAgent } from '../lib/interaction_api';
import { locationLabel, rangeStart, selectionContext } from '../lib/line_selection';
import '../styles/review_panels.css';

export const panelMeta: PanelMeta = { id: 'ask-agent', slot: 'drawer', order: 10 };

function formatCitation(c: QACitation): string {
  if (c.start_line <= 0) return c.path;
  return c.end_line > c.start_line ? `${c.path}:${c.start_line}-${c.end_line}` : `${c.path}:${c.start_line}`;
}

export default function AskAgentPanel({
  bundle, provider, repo, refName, activeFile, selectedLine, onStageComment, onJumpToFile,
}: ReviewPanelProps) {
  const [open, setOpen] = useState(true);
  const [question, setQuestion] = useState('');
  const [loading, setLoading] = useState(false);
  const [response, setResponse] = useState<QAResponse | null>(null);
  const [error, setError] = useState('');
  const [stagedNotice, setStagedNotice] = useState('');
  const reqSeq = useRef(0);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const askIntent = selectedLine?.intent === 'ask';

  useEffect(() => {
    reqSeq.current += 1;
    setQuestion('');
    setLoading(false);
    setResponse(null);
    setError('');
    setStagedNotice('');
  }, [provider, repo, refName]);

  // "Ask Agent about lines X–Y" opens the drawer and focuses the question box.
  useEffect(() => {
    if (askIntent) setOpen(true);
  }, [askIntent, selectedLine]);
  useEffect(() => {
    if (open && askIntent) inputRef.current?.focus();
  }, [open, askIntent, selectedLine]);

  const focusPath = selectedLine?.path ?? activeFile ?? '';
  const selection = selectionContext(selectedLine);
  const showContext = Boolean(selectedLine && (askIntent || rangeStart(selectedLine) < selectedLine.line));

  const handleAsk = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = question.trim();
    if (!trimmed || loading) return;
    const seq = ++reqSeq.current;
    setLoading(true);
    setResponse(null);
    setError('');
    setStagedNotice('');
    try {
      const data = await askReviewAgent({
        provider, repo, ref: refName, question: trimmed, focus_path: focusPath, selection,
      });
      if (seq !== reqSeq.current) return;
      setResponse(data);
      setQuestion('');
    } catch (err) {
      if (seq !== reqSeq.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === reqSeq.current) setLoading(false);
    }
  };

  const handleStageDraft = () => {
    const draft = response?.draft_comment?.trim();
    if (!draft) return;
    const firstCitation = response?.citations?.find((c) => Boolean(c.path));
    const path = firstCitation?.path || selectedLine?.path || activeFile || bundle.files[0]?.path || '';
    const line = firstCitation
      ? (firstCitation.start_line > 0 ? firstCitation.start_line : undefined)
      : selectedLine?.line;
    const sameAnchor = !firstCitation || (firstCitation.path === selectedLine?.path && firstCitation.start_line === selectedLine?.line);
    const side = line !== undefined && sameAnchor ? selectedLine?.side : undefined;
    onStageComment({ path, ...(line !== undefined ? { line } : {}), ...(side ? { side } : {}), body: draft });
    setStagedNotice('Draft comment staged.');
  };

  const draftComment = response?.draft_comment?.trim() ?? '';
  const scopeLabel = selectedLine ? locationLabel(selectedLine) : activeFile || `${repo || bundle.repo} · ${refName}`;

  return (
    <section className={`ask-agent-drawer${open ? ' is-open' : ''}`} data-testid="ask-agent-drawer">
      <div className="ask-agent-header">
        <button
          type="button"
          className="btn btn-secondary ask-agent-toggle"
          aria-expanded={open}
          onClick={() => setOpen((prev) => !prev)}
        >
          {open ? 'Hide Ask Agent' : 'Ask Agent'}
        </button>
        <span className="pill mono ask-agent-scope">{scopeLabel}</span>
      </div>

      {open ? (
        <div className="ask-agent-body">
          {showContext && selectedLine ? <LineRangeContext selection={selectedLine} /> : null}
          <form className="ask-agent-form" onSubmit={(e) => void handleAsk(e)}>
            <textarea
              ref={inputRef}
              aria-label="Ask about this PR"
              className="input-compact ask-agent-input"
              rows={3}
              placeholder="Ask about this PR, selected file, or diff line…"
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
            />
            <button type="submit" className="btn btn-primary" disabled={loading}>
              {loading ? 'Asking…' : 'Ask'}
            </button>
          </form>

          {error ? <div className="panel-feedback panel-feedback-err" role="alert">{error}</div> : null}

          {response ? (
            <div className="ask-agent-response">
              <p className="ask-agent-answer">{response.answer}</p>
              {response.citations && response.citations.length > 0 ? (
                <div className="ask-agent-citations">
                  {response.citations.map((c, idx) => (
                    <button
                      key={`${c.path}-${c.start_line}-${c.end_line}-${idx}`}
                      type="button"
                      className="pill mono citation-pill"
                      onClick={() => onJumpToFile(c.path, c.start_line > 0 ? c.start_line : undefined)}
                    >
                      {formatCitation(c)}
                    </button>
                  ))}
                </div>
              ) : null}
              {draftComment ? (
                <div className="ask-agent-draft">
                  <p className="ask-agent-draft-text">{draftComment}</p>
                  <button type="button" className="btn btn-primary" onClick={handleStageDraft}>
                    Stage as GitHub Comment
                  </button>
                </div>
              ) : null}
              {stagedNotice ? <div className="panel-feedback panel-feedback-ok" role="status">{stagedNotice}</div> : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
