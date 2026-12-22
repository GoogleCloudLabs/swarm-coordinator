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

// AGENT_UNIT: Top-level Guided PR Review app shell with live API loading, review state, and auto-discovered panel slots.
import { useEffect, useMemo, useRef, useState } from 'react';
import { ExecutiveBrief } from './components/ExecutiveBrief';
import { FocusHeader } from './components/FocusHeader';
import { WalkthroughShell } from './components/WalkthroughShell';
import type { PanelModule, ReviewPanelProps, SelectedLine, StagedComment } from './contracts/panel_contract';
import type { CommentSide, MeResponse, ReviewBundle, ReviewComment } from './contracts/review_bundle';
import { collapsedBucketForPath, initialExpandedFiles, type ViewMode } from './lib/file_grouping';
import { panelsForSlot, resolvePanels, sortPanelModules } from './lib/panel_registry';
import { ReviewActionsContext } from './lib/review_actions_context';
import { ApiError, bootstrapSession, fetchReviewBundle, logoutSession } from './lib/review_api';
import { loadReviewedFiles, updateReviewedMap } from './lib/reviewed_storage';
import { buildReviewPath, parseReviewRoute } from './lib/route_parser';
import { scrollToReviewTarget } from './lib/scroll_to_target';
import './styles/focus_mode.css';

const DISCOVERED = sortPanelModules(import.meta.glob<PanelModule>('./panels/*.panel.tsx', { eager: true }));

export interface AppProps { panels?: PanelModule[]; }

export function App({ panels }: AppProps) {
  const ordered = useMemo(() => resolvePanels(DISCOVERED, panels), [panels]);
  const [me, setMe] = useState<MeResponse | null>(null);
  const [heads, setHeads] = useState<string[]>([]);
  const [target, setTarget] = useState<{ provider: 'local' | 'github'; repo: string; refName: string }>({ provider: 'github', repo: '', refName: '' });
  const [bundle, setBundle] = useState<ReviewBundle | null>(null);
  const [status, setStatus] = useState({ loading: true, error: '', authRequired: false });
  const [viewMode, setViewMode] = useState<ViewMode>('risk');
  const [openSteps, setOpenSteps] = useState<Record<string, boolean>>({ guide: true, focus: true, findings: false, tests: false });
  const [expandedFiles, setExpandedFiles] = useState<Record<string, boolean>>({});
  const [expandedBuckets, setExpandedBuckets] = useState<Record<string, boolean>>({});
  const [reviewedFiles, setReviewedFiles] = useState<Record<string, boolean>>({});
  const [sel, setSel] = useState<{ activeFile: string | null; selectedLine: SelectedLine | null; highlightedLine: number | null }>({ activeFile: null, selectedLine: null, highlightedLine: null });
  const [stagedComments, setStagedComments] = useState<StagedComment[]>([]);
  const reqSeq = useRef(0);
  const commentSeq = useRef(0);
  const loadBundle = async (provider: 'local' | 'github', repo: string, refName: string, syncHistory = false) => {
    const seq = ++reqSeq.current;
    setTarget({ provider, repo, refName });
    setStatus({ loading: true, error: '', authRequired: false });
    if (syncHistory) {
      const nextUrl = buildReviewPath(provider, repo, refName);
      if (nextUrl !== '/') window.history.replaceState({}, '', nextUrl);
    }
    try {
      const data = await fetchReviewBundle(provider, repo, refName);
      if (seq !== reqSeq.current) return;
      setBundle(data);
      setTarget({ provider, repo: data.repo || repo, refName: refName || data.head_ref });
      setExpandedFiles(initialExpandedFiles(data.files));
      setExpandedBuckets({});
      setSel({ activeFile: null, selectedLine: null, highlightedLine: null });
      setReviewedFiles(loadReviewedFiles(data.repo || repo, data.head_ref));
      setOpenSteps({ guide: true, focus: true, findings: Boolean(data.findings?.some((f) => !f.resolved)), tests: false });
      setStatus({ loading: false, error: '', authRequired: false });
    } catch (err) {
      if (seq !== reqSeq.current) return;
      setBundle(null);
      setStatus({ loading: false, error: err instanceof Error ? err.message : String(err), authRequired: err instanceof ApiError && err.status === 401 });
    }
  };
  useEffect(() => {
    let active = true;
    void bootstrapSession(parseReviewRoute(window.location.pathname, window.location.search)).then((res) => {
      if (!active) return;
      setMe(res.me);
      setHeads(res.heads);
      if (res.shouldLoad) return loadBundle(res.provider, res.repo, res.refName);
      setTarget({ provider: res.provider, repo: res.repo, refName: res.refName });
      setStatus({ loading: false, error: '', authRequired: false });
    }).catch((err) => active && setStatus({ loading: false, error: err instanceof Error ? err.message : String(err), authRequired: false }));
    return () => { active = false; };
  }, []);
  const handleToggleReviewed = (path: string, checked: boolean) => {
    setReviewedFiles((prev) => (bundle ? updateReviewedMap(prev, path, checked, bundle.repo || target.repo, bundle.head_ref) : prev));
    if (checked) setExpandedFiles((prev) => ({ ...prev, [path]: false }));
  };
  const handleJumpToFile = (path: string, line?: number, side?: CommentSide) => {
    setOpenSteps((prev) => ({ ...prev, focus: true }));
    const bucket = bundle ? collapsedBucketForPath(bundle.files, path) : null;
    if (bucket) setExpandedBuckets((prev) => ({ ...prev, [bucket]: true }));
    setExpandedFiles((prev) => ({ ...prev, [path]: true }));
    const nextSel = line !== undefined ? (side ? { path, line, side } : { path, line }) : null;
    setSel({ activeFile: path, selectedLine: nextSel, highlightedLine: line ?? null });
    scrollToReviewTarget(path, line, side);
  };
  const handleLogout = () => {
    void logoutSession().then((nextMe) => {
      setMe(nextMe);
      if (target.provider === 'github') { setBundle(null); setStatus({ loading: false, error: '', authRequired: true }); }
    }).catch((err) => setStatus((prev) => ({ ...prev, error: err instanceof Error ? err.message : String(err) })));
  };
  const panelProps: ReviewPanelProps | null = bundle ? {
    bundle, provider: target.provider, repo: bundle.repo || target.repo, refName: target.refName || bundle.head_ref,
    mode: me?.mode ?? (target.provider === 'local' ? 'local' : 'hosted'), qaMode: me?.qa_mode ?? 'offline', authenticated: Boolean(me?.authenticated),
    activeFile: sel.activeFile, selectedLine: sel.selectedLine, stagedComments,
    onStageComment: (c: ReviewComment) => setStagedComments((prev) => [...prev, { ...c, id: `c-${++commentSeq.current}` }]),
    onRemoveComment: (id: string) => setStagedComments((prev) => prev.filter((c) => c.id !== id)),
    onUpdateComment: (id: string, body: string) => setStagedComments((prev) => prev.map((c) => (c.id === id ? { ...c, body } : c))),
    onClearComments: () => setStagedComments([]), onJumpToFile: handleJumpToFile,
    onClearSelectedLine: () => setSel((prev) => ({ ...prev, selectedLine: null, highlightedLine: null })),
  } : null;
  const renderSlot = (slot: 'bar' | 'section' | 'drawer') =>
    panelProps ? panelsForSlot(ordered, slot).map(({ panelMeta, default: Panel }) => <Panel key={panelMeta.id} {...panelProps} />) : null;
  const reviewedCount = bundle ? bundle.files.filter((f) => Boolean(reviewedFiles[f.path])).length : 0;
  return (
    <main className="guided-app" data-testid="guided-review-app">
      <FocusHeader bundle={bundle} me={me} provider={target.provider} repo={target.repo} refName={target.refName} heads={heads} reviewedCount={reviewedCount} totalFiles={bundle?.files.length ?? 0} onLoadTarget={(p, r, rf) => void loadBundle(p, r, rf, true)} onLogout={handleLogout} barPanels={renderSlot('bar')} />
      {status.loading ? <div className="status-banner muted">Loading review…</div> : null}
      {status.authRequired ? <section className="status-banner auth-prompt"><p>Authentication required to review this repository with your own OAuth permissions.</p></section> : status.error ? <div className="status-banner error-banner" role="alert">{status.error}</div> : null}
      {bundle ? (
        <div className="review-workspace">
          <div className="review-main">
            <ExecutiveBrief bundle={bundle} />
            <div className="panel-slot-section" data-testid="panel-slot-section">{renderSlot('section')}</div>
            <ReviewActionsContext.Provider value={panelProps}>
              <WalkthroughShell
                bundle={bundle} viewMode={viewMode} onViewModeChange={setViewMode} openSteps={openSteps}
                onToggleStep={(k, open) => setOpenSteps((prev) => ({ ...prev, [k]: open }))}
                expandedFiles={expandedFiles} expandedBuckets={expandedBuckets} reviewedFiles={reviewedFiles}
                activeFile={sel.activeFile} selectedLine={sel.selectedLine} highlightedLine={sel.highlightedLine} stagedComments={stagedComments}
                onToggleBucket={(b) => setExpandedBuckets((prev) => ({ ...prev, [b]: !prev[b] }))}
                onToggleExpand={(p) => { setSel((prev) => ({ ...prev, activeFile: p })); setExpandedFiles((prev) => ({ ...prev, [p]: !prev[p] })); }}
                onToggleReviewed={handleToggleReviewed}
                onSelectLine={(s) => setSel({ activeFile: s.path, selectedLine: s, highlightedLine: s.line })}
                onJumpToFile={handleJumpToFile}
              />
            </ReviewActionsContext.Provider>
          </div>
          <aside className="panel-slot-drawer" data-testid="panel-slot-drawer">{renderSlot('drawer')}</aside>
        </div>
      ) : null}
    </main>
  );
}
export default App;
