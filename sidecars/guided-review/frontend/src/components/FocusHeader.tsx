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

// AGENT_UNIT: Slim sticky Focus Mode header with target switcher, auth/mode badge, review progress bar, and bar panel slot.
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { MeResponse, ReviewBundle } from '../contracts/review_bundle';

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
  const [, setLocTick] = useState(0);
  const headerRef = useRef<HTMLElement>(null);

  // Publish the header's real height so the sticky step list and Ask Agent panel sit just below it.
  useEffect(() => {
    const el = headerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => document.documentElement.style.setProperty('--header-h', `${el.offsetHeight}px`));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => setRepoInput(repo), [repo]);
  useEffect(() => setRefInput(refName), [refName]);
  useEffect(() => {
    const onNav = () => setLocTick((n) => n + 1);
    window.addEventListener('popstate', onNav);
    window.addEventListener('hashchange', onNav);
    return () => { window.removeEventListener('popstate', onNav); window.removeEventListener('hashchange', onNav); };
  }, []);

  const loginHref = buildLoginHref();
  const showRefPill = Boolean(bundle && !(bundle.title || '').includes(bundle.head_ref));
  const pct = totalFiles > 0 ? Math.round((reviewedCount / totalFiles) * 100) : 0;
  const complete = totalFiles > 0 && reviewedCount >= totalFiles;

  const handleSubmit = (e: FormEvent) => { e.preventDefault(); onLoadTarget(provider, repoInput.trim(), refInput.trim()); };

  return (
    <header className="focus-header" data-testid="focus-header" ref={headerRef}>
      <div className="focus-header-top">
        <div className="focus-title-group">
          <h1 className="focus-title">{bundle?.title || 'Guided PR Review'}</h1>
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
        <form className="target-switcher" data-testid="target-switcher-form" onSubmit={handleSubmit}>
          {provider === 'local' ? (
            <>
              {heads.length > 0 ? (
                <label className="field-inline">
                  <span>Branch</span>
                  <select
                    aria-label="Select branch"
                    className="input-compact mono"
                    value={heads.includes(refInput) ? refInput : ''}
                    onChange={(e) => {
                      if (!e.target.value) return;
                      setRefInput(e.target.value);
                      onLoadTarget('local', repoInput.trim(), e.target.value);
                    }}
                  >
                    {!heads.includes(refInput) ? <option value="">Custom ref</option> : null}
                    {heads.map((h) => <option key={h} value={h}>{h}</option>)}
                  </select>
                </label>
              ) : null}
              <label className="field-inline">
                <span>Ref</span>
                <input aria-label="Branch or ref" className="input-compact mono" type="text" placeholder="preview/wave-1" value={refInput} onChange={(e) => setRefInput(e.target.value)} />
              </label>
            </>
          ) : (
            <>
              <label className="field-inline">
                <span>Repo</span>
                <input aria-label="Repository" className="input-compact mono" type="text" placeholder="owner/repo" value={repoInput} onChange={(e) => setRepoInput(e.target.value)} />
              </label>
              <label className="field-inline">
                <span>PR</span>
                <input aria-label="PR number or ref" className="input-compact mono" type="text" placeholder="42" value={refInput} onChange={(e) => setRefInput(e.target.value)} />
              </label>
            </>
          )}
          <button type="submit" className="btn btn-secondary">Load</button>
        </form>
        {barPanels ? <div className="panel-slot-bar" data-testid="panel-slot-bar">{barPanels}</div> : null}
      </div>
    </header>
  );
}
