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

// AGENT_UNIT: PR-wide filename and diff-line search bar with keyboard-navigable match list across all bundle files.
import { useMemo, useState, type KeyboardEvent, type RefObject } from 'react';
import type { FileEntry } from '../contracts/review_bundle';
import { searchReviewFiles, type PrSearchMatch } from '../lib/pr_search';

export interface PrSearchBarProps {
  files: FileEntry[];
  inputRef: RefObject<HTMLInputElement | null>;
  onSelectMatch: (match: PrSearchMatch) => void;
}

export function PrSearchBar({ files, inputRef, onSelectMatch }: PrSearchBarProps) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);

  const { matches, total } = useMemo(() => searchReviewFiles(files, query), [files, query]);
  const showResults = open && query.trim().length > 0;

  const choose = (match: PrSearchMatch) => {
    onSelectMatch(match);
    setOpen(false);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      setOpen(false);
      e.currentTarget.blur();
      return;
    }
    if (!showResults || matches.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIdx((prev) => (prev + 1) % matches.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIdx((prev) => (prev - 1 + matches.length) % matches.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      choose(matches[Math.min(activeIdx, matches.length - 1)]);
    }
  };

  return (
    <div className="pr-search-wrap" data-testid="pr-search-bar">
      <div className="pr-search-input-row">
        <input
          ref={inputRef}
          type="search"
          className="input-compact pr-search-input"
          aria-label="Search PR files and diffs"
          placeholder="Search files & diffs (/ or Ctrl+Shift+F)"
          value={query}
          onFocus={() => setOpen(true)}
          onChange={(e) => {
            setQuery(e.target.value);
            setActiveIdx(0);
            setOpen(true);
          }}
          onKeyDown={handleKeyDown}
        />
        {query.trim() ? (
          <span className="muted pr-search-count" data-testid="pr-search-count">
            {total} {total === 1 ? 'match' : 'matches'}
          </span>
        ) : null}
        {query ? (
          <button
            type="button"
            className="btn btn-secondary"
            aria-label="Clear PR search"
            onClick={() => {
              setQuery('');
              setOpen(false);
            }}
          >
            Clear
          </button>
        ) : null}
      </div>

      {showResults ? (
        <div className="pr-search-results" role="listbox" aria-label="PR search matches" data-testid="pr-search-results">
          {matches.length === 0 ? (
            <div className="pr-search-empty muted">No matching files or diff lines.</div>
          ) : (
            matches.map((match, idx) => (
              <button
                key={match.id}
                type="button"
                role="option"
                aria-selected={idx === activeIdx}
                className={`pr-search-item${idx === activeIdx ? ' is-active' : ''}`}
                onClick={() => choose(match)}
              >
                <span className="pr-search-item-meta mono">
                  {match.path}
                  {match.line !== undefined ? `:${match.line}` : ''}
                </span>
                <code className="pr-search-item-snippet mono">{match.kind === 'file' ? 'filename match' : match.text.trim()}</code>
              </button>
            ))
          )}
        </div>
      ) : null}
    </div>
  );
}
