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

// AGENT_UNIT: Slim sticky Focus Mode header with compact narrow Change ref toggle, auth/mode badge, progress, and bar slot.
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { MeResponse, ReviewBundle } from '../contracts/review_bundle';
import { formatReviewTitle } from '../lib/display_labels';
import { useNarrowHeaderViewport } from '../lib/display_prefs';
import { TargetSwitcherForm } from './TargetSwitcherForm';

export interface FocusHeaderProps {
  bundle: ReviewBundle | null;
  me: MeResponse | null;
  provider: 'local' | 'github';
  repo: string;
  refName: string;
  heads: string[];
  reviewedCount: number;
  totalFiles: number;
  onLoadTarget: (provider: 'local' | 'github', repo: string, refName: string) => void;
  onLogout: () => void;
  barPanels?: ReactNode;
}

function buildLoginHref(): string {
  if (typeof window === 'undefined') return '/auth/login';
  const next = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (!next || next === '/' || next === '/auth' || next.startsWith('/auth/')) return '/auth/login';
  return `/auth/login?next=${encodeURIComponent(next)}`;
}

export function FocusHeader({
  bundle, me, provider, repo, refName, heads, reviewedCount, totalFiles, onLoadTarget, onLogout, barPanels,
}: FocusHeaderProps) {
  const [repoInput, setRepoInput] = useState(repo);
  const [refInput, setRefInput] = useState(refName);
  const [refOpen, setRefOpen] = useState(false);
  const [, setLocTick] = useState(0);
  const isNarrow = useNarrowHeaderViewport();
  const headerRef = useRef<HTMLElement>(null);

  // Publish the header's real height so the sticky step list and overlay panels sit just below it.
  useEffect(() => {
    const el = headerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => document.documentElement.style.setProperty('--header-h', `${el.offsetHeight}px`));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => setRepoInput(repo), [repo]);
  useEffect(() => setRefInput(refName), [refName]);
  useEffect(() => { if (!isNarrow) setRefOpen(false); }, [isNarrow]);
  useEffect(() => {
    const onNav = () => setLocTick((n) => n + 1);
    window.addEventListener('popstate', onNav);
    window.addEventListener('hashchange', onNav);
    return () => { window.removeEventListener('popstate', onNav); window.removeEventListener('hashchange', onNav); };
  }, []);

  const loginHref = buildLoginHref();
  const displayTitle = formatReviewTitle(bundle?.title || 'Guided PR Review');
  const showRefPill = Boolean(bundle && !displayTitle.includes(bundle.head_ref));
  const pct = totalFiles > 0 ? Math.round((reviewedCount / totalFiles) * 100) : 0;
  const complete = totalFiles > 0 && reviewedCount >= totalFiles;

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (isNarrow) setRefOpen(false);
    onLoadTarget(provider, repoInput.trim(), refInput.trim());
  };
  const handleSelectBranch = (branch: string) => {
    setRefInput(branch);
    if (isNarrow) setRefOpen(false);
    onLoadTarget('local', repoInput.trim(), branch);
  };

  return (
    <header className="focus-header" data-testid="focus-header" ref={headerRef}>
      <div className="focus-header-top">
        <div className="focus-title-group">
          <h1 className="focus-title">{displayTitle}</h1>
          {bundle && showRefPill ? <span className="focus-ref-pill mono" title="base ← head">{bundle.base_ref} ← {bundle.head_ref}</span> : null}
        </div>
        <div className="focus-header-meta">
          <div className="review-progress" data-testid="review-progress" data-complete={String(complete)}>
            <span>Reviewed {reviewedCount} / {totalFiles}</span>
            <div className="review-progress-track" aria-hidden="true">
              <div className="review-progress-fill" style={{ transform: `scaleX(${pct / 100})` }} />
            </div>
          </div>
          {me?.mode === 'local' ? <span className="mode-badge mode-local">Local Mode</span> : me?.authenticated ? (
            <div className="auth-controls">
              <span className="mode-badge mode-user">@{me.login}</span>
              <button type="button" className="btn btn-secondary" onClick={onLogout}>Logout</button>
            </div>
          ) : <a className="btn btn-primary" href={loginHref}>Sign in with GitHub</a>}
        </div>
      </div>
      <div className="focus-header-controls">
        {isNarrow ? (
          <button
            type="button"
            className="btn btn-secondary change-ref-toggle"
            data-testid="change-ref-toggle"
            aria-expanded={refOpen}
            aria-controls={refOpen ? 'target-switcher-form' : undefined}
            onClick={() => setRefOpen((v) => !v)}
          >
            {refOpen ? 'Hide ref' : 'Change ref'}
          </button>
        ) : null}
        {!isNarrow || refOpen ? (
          <TargetSwitcherForm
            provider={provider} heads={heads} repoInput={repoInput} refInput={refInput}
            onRepoChange={setRepoInput} onRefChange={setRefInput}
            onSelectBranch={handleSelectBranch} onSubmit={handleSubmit}
          />
        ) : null}
        {barPanels ? <div className="panel-slot-bar" data-testid="panel-slot-bar">{barPanels}</div> : null}
      </div>
    </header>
  );
}
