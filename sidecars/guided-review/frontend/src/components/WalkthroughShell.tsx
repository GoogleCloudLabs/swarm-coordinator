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

// AGENT_UNIT: 4-step Focus Mode walkthrough shell with left file-tree nav, keyboard nav, search, split diff, and filters.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { SelectedLine, StagedComment } from '../contracts/panel_contract';
import type { CommentSide, ReviewBundle } from '../contracts/review_bundle';
import { formatGuideItem } from '../lib/display_labels';
import { DEFAULT_FILE_FILTERS } from '../lib/file_filters';
import { effectiveTier, type ViewMode } from '../lib/file_grouping';
import type { PrSearchMatch } from '../lib/pr_search';
import { prefersReducedMotion } from '../lib/scroll_to_target';
import { subscribeOpenStep } from '../lib/step_nav_bus';
import { useReviewControls } from '../lib/use_review_controls';
import { useStepScrollSpy } from '../lib/use_step_scroll_spy';
import { DiffViewer } from './DiffViewer';
import { FileChaptersView } from './FileChaptersView';
import { FileTreeSidebar } from './FileTreeSidebar';
import { ReviewControlsToolbar } from './ReviewControlsToolbar';
import { ShortcutLegendModal } from './ShortcutLegendModal';
import { TriagedFindings } from './TriagedFindings';

export interface WalkthroughShellProps {
  bundle: ReviewBundle;
  viewMode: ViewMode;
  onViewModeChange: (mode: ViewMode) => void;
  openSteps: Record<string, boolean>;
  onToggleStep: (stepKey: string, open: boolean) => void;
  expandedFiles: Record<string, boolean>;
  expandedBuckets: Record<string, boolean>;
  reviewedFiles: Record<string, boolean>;
  activeFile: string | null;
  selectedLine: SelectedLine | null;
  highlightedLine: number | null;
  stagedComments: StagedComment[];
  onToggleBucket: (bucket: string) => void;
  onToggleExpand: (path: string) => void;
  onToggleReviewed: (path: string, checked: boolean) => void;
  onSelectLine: (sel: SelectedLine) => void;
  onJumpToFile: (path: string, line?: number, side?: CommentSide) => void;
}

const STEPS = [
  { key: 'guide', nav: '1 · Focus Guide', title: 'Step 1 · Focus Guide' },
  { key: 'focus', nav: '2 · Focus Code', title: 'Step 2 · Focus Code & Chapters' },
  { key: 'findings', nav: '3 · Findings', title: 'Step 3 · Automated Findings' },
  { key: 'tests', nav: '4 · Tests & Verification', title: 'Step 4 · Tests & Verification' },
] as const;
const STEP_KEYS = STEPS.map((s) => s.key);

export function WalkthroughShell(props: WalkthroughShellProps) {
  const { bundle, openSteps, onToggleStep, onJumpToFile, reviewedFiles } = props;
  const [guideChecks, setGuideChecks] = useState<Record<number, boolean>>({});
  const [showTestDiffs, setShowTestDiffs] = useState(false);
  const [currentStep, setCurrentStep] = useState<string>('guide');
  const nav = useReviewControls({
    files: bundle.files, tickets: bundle.tickets, viewMode: props.viewMode, activeFile: props.activeFile,
    highlightedLine: props.highlightedLine, reviewedFiles, onJumpToFile, onToggleReviewed: props.onToggleReviewed,
  });
  const contextSource = { source: bundle.source, repo: bundle.repo, ref: bundle.head_ref };
  const jumpRevealing = (path: string, line?: number, side?: CommentSide) => {
    if (!nav.visibleFiles.some((f) => f.path === path)) nav.setFilters(DEFAULT_FILE_FILTERS);
    nav.jumpAndScroll(path, line, side);
  };
  const testFiles = bundle.files.filter((f) => effectiveTier(f) === 'tests');
  const findings = bundle.findings ?? [];
  const guideItems = bundle.focus_guide ?? [];
  const reviewedCount = bundle.files.filter((f) => Boolean(reviewedFiles[f.path])).length;
  const hints: Record<string, string> = {
    guide: 'Start here.', focus: 'High-risk files first.',
    findings: `${findings.filter((f) => !f.resolved).length} open of ${findings.length}`,
    tests: `${reviewedCount} / ${bundle.files.length} reviewed · ${testFiles.length} ${testFiles.length === 1 ? 'test file' : 'test files'}`,
  };
  const lockClickScroll = useStepScrollSpy(STEP_KEYS, setCurrentStep);
  const goToStep = (key: string) => {
    lockClickScroll(key);
    setCurrentStep(key); onToggleStep(key, true);
    document.getElementById(`step-${key}`)?.scrollIntoView?.({ behavior: prefersReducedMotion() ? 'instant' : 'smooth', block: 'start' });
  };
  const goToStepRef = useRef(goToStep);
  goToStepRef.current = goToStep;
  useEffect(() => subscribeOpenStep((key) => goToStepRef.current(key)), []);

  const bodies: Record<string, ReactNode> = {
    guide: guideItems.length > 0 ? (
      <ul className="focus-guide-list">
        {guideItems.map((item, idx) => (
          <li key={`${idx}-${item}`}>
            <label className="guide-item-label">
              <input type="checkbox" checked={Boolean(guideChecks[idx])} onChange={(e) => setGuideChecks((p) => ({ ...p, [idx]: e.target.checked }))} />
              <span>{formatGuideItem(item)}</span>
            </label>
          </li>
        ))}
      </ul>
    ) : <p className="muted">Review Must Read files in Step 2, then skim remaining chapters.</p>,
    focus: (
      <>
        <ReviewControlsToolbar allFiles={bundle.files} searchInputRef={nav.searchInputRef} onSelectSearchMatch={(m: PrSearchMatch) => jumpRevealing(m.path, m.line, m.side)} diffLayout={nav.diffLayout} effectiveDiffLayout={nav.effectiveDiffLayout} isNarrowViewport={nav.isNarrowViewport} onDiffLayoutChange={nav.setDiffLayout} codeFontSize={nav.codeFontSize} onCodeFontSizeChange={nav.setCodeFontSize} colorblindPatterns={nav.colorblindPatterns} onColorblindPatternsChange={nav.setColorblindPatterns} onOpenLegend={() => nav.setLegendOpen(true)} filters={nav.filters} onFiltersChange={nav.setFilters} hiddenCount={nav.hiddenCount} />
        <FileChaptersView {...props} files={nav.visibleFiles} tickets={bundle.tickets} mode={props.viewMode} diffLayout={nav.effectiveDiffLayout} contextSource={contextSource} onModeChange={props.onViewModeChange} hiddenCount={nav.hiddenCount} onResetFilters={() => nav.setFilters(DEFAULT_FILE_FILTERS)} />
      </>
    ),
    findings: <TriagedFindings findings={findings} onJumpToFile={onJumpToFile} />,
    tests: testFiles.length > 0 ? (
      <>
        <button type="button" className="btn btn-secondary test-diffs-toggle" onClick={() => setShowTestDiffs((p) => !p)}>{showTestDiffs ? 'Hide test diffs' : 'Expand test diffs'}</button>
        {showTestDiffs ? testFiles.map((file) => (
          <div key={file.path} className="test-diff-block">
            <div className="mono">{file.path}</div>
            <DiffViewer path={file.path} patch={file.patch} diffLayout={nav.effectiveDiffLayout} contextSource={contextSource} selectedLine={props.selectedLine} stagedComments={props.stagedComments} onSelectLine={props.onSelectLine} />
          </div>
        )) : null}
      </>
    ) : <p className="muted">No test files changed in this review.</p>,
  };

  return (
    <div className="steps-layout" data-testid="walkthrough-shell" data-code-font-size={nav.codeFontSize} data-colorblind-patterns={nav.colorblindPatterns ? 'true' : 'false'}>
      <div className="left-nav-rail">
        <nav className="step-outline" aria-label="Review steps">
          {STEPS.map((s) => (
            <button key={s.key} type="button" className={`step-outline-link${openSteps[s.key] ? ' is-open' : ''}`}
              aria-current={currentStep === s.key ? 'step' : undefined} onClick={() => goToStep(s.key)}>{s.nav}</button>
          ))}
        </nav>
        <FileTreeSidebar files={bundle.files} reviewedFiles={reviewedFiles} activeFile={props.activeFile} onSelectFile={jumpRevealing} onToggleReviewed={props.onToggleReviewed} />
      </div>
      <div className="steps-column">
        {STEPS.map((s) => (
          <details key={s.key} id={`step-${s.key}`} className="step-card" open={Boolean(openSteps[s.key])} onToggle={(e) => onToggleStep(s.key, e.currentTarget.open)}>
            <summary><span>{s.title}</span><span className="muted step-hint">{hints[s.key]}</span></summary>
            <div className="step-body">{bodies[s.key]}</div>
          </details>
        ))}
      </div>
      <ShortcutLegendModal open={nav.legendOpen} onClose={() => nav.setLegendOpen(false)} />
    </div>
  );
}
