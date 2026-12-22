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
import { ErrorBoundary } from './components/ErrorBoundary';
import { ExecutiveBrief } from './components/ExecutiveBrief';
import { FocusHeader } from './components/FocusHeader';
import { ReviewStatus } from './components/ReviewStatus';
import { WalkthroughShell } from './components/WalkthroughShell';
import type { PanelModule, ReviewPanelProps, SelectedLine, StagedComment } from './contracts/panel_contract';
import type { CommentSide, MeResponse, ReviewBundle, ReviewComment } from './contracts/review_bundle';
import { collapsedBucketForPath, initialExpandedFiles, type ViewMode } from './lib/file_grouping';
import { friendlyError } from './lib/friendly_error';
import { panelsForSlot, resolvePanels, sortPanelModules } from './lib/panel_registry';
import { ReviewActionsContext } from './lib/review_actions_context';
import { bootstrapSession, logoutSession } from './lib/review_api';
import { loadReviewedFiles, updateReviewedMap } from './lib/reviewed_storage';
import { parseReviewRoute } from './lib/route_parser';
import { scrollToReviewTarget } from './lib/scroll_to_target';
import { IDLE_STATUS, reviewKey, useReviewLoader } from './lib/use_review_loader';
import './styles/focus_mode.css';

const DISCOVERED = sortPanelModules(import.meta.glob<PanelModule>('./panels/*.panel.tsx', { eager: true }));

export interface AppProps { panels?: PanelModule[]; }

export function App({ panels }: AppProps) {
  const ordered = useMemo(() => resolvePanels(DISCOVERED, panels), [panels]);
  const [me, setMe] = useState<MeResponse | null>(null);
  const [heads, setHeads] = useState<string[]>([]);
  const [viewMode, setViewMode] = useState<ViewMode>('risk');
  const [openSteps, setOpenSteps] = useState<Record<string, boolean>>({ guide: true, focus: true, findings: false, tests: false });
  const [expandedFiles, setExpandedFiles] = useState<Record<string, boolean>>({});
  const [expandedBuckets, setExpandedBuckets] = useState<Record<string, boolean>>({});
  const [reviewedFiles, setReviewedFiles] = useState<Record<string, boolean>>({});
  const [sel, setSel] = useState<{ activeFile: string | null; selectedLine: SelectedLine | null; highlightedLine: number | null }>({ activeFile: null, selectedLine: null, highlightedLine: null });
  const [stagedComments, setStagedComments] = useState<StagedComment[]>([]);
  const commentSeq = useRef(0);
  const { target, setTarget, loaded, setLoaded, status, setStatus, load, retry } = useReviewLoader((data: ReviewBundle, repo: string) => {
    setExpandedFiles(initialExpandedFiles(data.files));
    setExpandedBuckets({});
    setSel({ activeFile: null, selectedLine: null, highlightedLine: null });
    setReviewedFiles(loadReviewedFiles(repo, data.head_ref));
    setOpenSteps({ guide: true, focus: true, findings: Boolean(data.findings?.some((f) => !f.resolved)), tests: false });
  });
  const bundle = loaded?.bundle ?? null;
  const activeKey = reviewKey(bundle);
  useEffect(() => {
    let active = true;
    void bootstrapSession(parseReviewRoute(window.location.pathname, window.location.search)).then((res) => {
      if (!active) return;
      setMe(res.me);
      setHeads(res.heads);
      if (res.shouldLoad) return load(res.provider, res.repo, res.refName);
      setTarget({ provider: res.provider, repo: res.repo, refName: res.refName });
      setStatus(IDLE_STATUS);
    }).catch((err) => active && setStatus({ ...IDLE_STATUS, error: friendlyError(err) }));
    return () => { active = false; };
  }, []);
  const handleToggleReviewed = (path: string, checked: boolean) => {
    setReviewedFiles((prev) => (loaded ? updateReviewedMap(prev, path, checked, loaded.repo, loaded.bundle.head_ref) : prev));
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
      if (target.provider === 'github') { setLoaded(null); setStatus({ ...IDLE_STATUS, authRequired: true }); }
    }).catch((err) => setStatus((prev) => ({ ...prev, error: friendlyError(err) })));
  };
  // Built only from the loaded review, so an in-flight switch never pairs the old bundle with the new ref.
  const panelProps: ReviewPanelProps | null = loaded ? {
    bundle: loaded.bundle, provider: loaded.provider, repo: loaded.repo, refName: loaded.refName,
    mode: me?.mode ?? (loaded.provider === 'local' ? 'local' : 'hosted'), qaMode: me?.qa_mode ?? 'offline', authenticated: Boolean(me?.authenticated),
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
      <FocusHeader bundle={bundle} me={me} provider={target.provider} repo={target.repo} refName={target.refName} heads={heads} reviewedCount={reviewedCount} totalFiles={bundle?.files.length ?? 0} onLoadTarget={(p, r, rf) => void load(p, r, rf, true)} onLogout={handleLogout} barPanels={renderSlot('bar')} />
      <ReviewStatus status={status} hasBundle={Boolean(bundle)} onRetry={me ? retry : () => window.location.reload()} />
      {bundle ? (
        <ErrorBoundary resetKey={activeKey}>
          <div className="review-workspace">
            <div className="review-main">
              <ExecutiveBrief bundle={bundle} />
              <div className="panel-slot-section" data-testid="panel-slot-section">{renderSlot('section')}</div>
              <ReviewActionsContext.Provider value={panelProps}>
                <WalkthroughShell
                  key={activeKey} bundle={bundle} viewMode={viewMode} onViewModeChange={setViewMode} openSteps={openSteps}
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
        </ErrorBoundary>
      ) : null}
    </main>
  );
}
export default App;
