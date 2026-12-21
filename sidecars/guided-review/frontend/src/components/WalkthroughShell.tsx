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

// AGENT_UNIT: 4-step Focus Mode walkthrough shell with a scroll-to step outline, Focus Guide, Chapters, Findings, and Tests.
import { useState, type ReactNode } from 'react';
import type { SelectedLine, StagedComment } from '../contracts/panel_contract';
import type { ReviewBundle } from '../contracts/review_bundle';
import { formatGuideItem } from '../lib/display_labels';
import { effectiveTier, type ViewMode } from '../lib/file_grouping';
import { DiffViewer } from './DiffViewer';
import { FileChaptersView } from './FileChaptersView';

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
  onJumpToFile: (path: string, line?: number) => void;
}

const STEPS = [
  { key: 'guide', nav: '1 · Focus Guide', title: 'Step 1 · Focus Guide' },
  { key: 'focus', nav: '2 · Focus Code', title: 'Step 2 · Focus Code & Chapters' },
  { key: 'findings', nav: '3 · Findings', title: 'Step 3 · Automated Findings' },
  { key: 'tests', nav: '4 · Tests & Verification', title: 'Step 4 · Tests & Verification' },
] as const;

export function WalkthroughShell(props: WalkthroughShellProps) {
  const { bundle, openSteps, onToggleStep, onJumpToFile, reviewedFiles } = props;
  const [guideChecks, setGuideChecks] = useState<Record<number, boolean>>({});
  const [showTestDiffs, setShowTestDiffs] = useState(false);
  const [currentStep, setCurrentStep] = useState<string>('guide');

  const testFiles = bundle.files.filter((f) => effectiveTier(f) === 'tests');
  const findings = bundle.findings ?? [];
  const guideItems = bundle.focus_guide ?? [];
  const reviewedCount = bundle.files.filter((f) => Boolean(reviewedFiles[f.path])).length;
  const openFindings = findings.filter((f) => !f.resolved).length;
  const hints: Record<string, string> = {
    guide: 'Start here.',
    focus: 'High-risk files first.',
    findings: `${openFindings} open of ${findings.length}`,
    tests: `${reviewedCount} / ${bundle.files.length} reviewed · ${testFiles.length} test files`,
  };

  const goToStep = (key: string) => {
    setCurrentStep(key);
    onToggleStep(key, true);
    document.getElementById(`step-${key}`)?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  };

  const bodies: Record<string, ReactNode> = {
    guide: guideItems.length > 0 ? (
      <ul className="focus-guide-list">
        {guideItems.map((item, idx) => (
          <li key={`${idx}-${item}`}>
            <label className="guide-item-label">
              <input type="checkbox" checked={Boolean(guideChecks[idx])} onChange={(e) => setGuideChecks((prev) => ({ ...prev, [idx]: e.target.checked }))} />
              <span>{formatGuideItem(item)}</span>
            </label>
          </li>
        ))}
      </ul>
    ) : <p className="muted">Review Must Read files in Step 2, then skim remaining chapters.</p>,
    focus: (
      <FileChaptersView
        files={bundle.files} mode={props.viewMode} onModeChange={props.onViewModeChange}
        expandedFiles={props.expandedFiles} expandedBuckets={props.expandedBuckets} reviewedFiles={props.reviewedFiles}
        activeFile={props.activeFile} selectedLine={props.selectedLine} highlightedLine={props.highlightedLine}
        stagedComments={props.stagedComments} onToggleBucket={props.onToggleBucket} onToggleExpand={props.onToggleExpand}
        onToggleReviewed={props.onToggleReviewed} onSelectLine={props.onSelectLine}
      />
    ),
    findings: findings.length > 0 ? (
      <ul className="findings-list">
        {findings.map((f, idx) => (
          <li key={`${f.title}-${idx}`} className="finding-item">
            <span className={`pill severity-${f.severity}`}>{f.severity}</span>
            <span className={`pill${f.resolved ? ' finding-resolved' : ''}`}>{f.resolved ? 'resolved' : 'open'}</span>
            <strong>{f.title}</strong>
            <span className="muted">{f.detail}</span>
            {f.file ? (
              <button type="button" className="btn btn-link mono" aria-label={`Jump to ${f.file}`} onClick={() => onJumpToFile(f.file!)}>{f.file}</button>
            ) : null}
          </li>
        ))}
      </ul>
    ) : <p className="muted">No automated findings recorded for this review.</p>,
    tests: testFiles.length > 0 ? (
      <>
        <button type="button" className="btn btn-secondary" onClick={() => setShowTestDiffs((p) => !p)}>
          {showTestDiffs ? 'Hide test diffs' : 'Expand test diffs'}
        </button>
        {showTestDiffs ? testFiles.map((file) => (
          <div key={file.path} className="test-diff-block">
            <div className="mono">{file.path}</div>
            <DiffViewer path={file.path} patch={file.patch} selectedLine={props.selectedLine} stagedComments={props.stagedComments} onSelectLine={props.onSelectLine} />
          </div>
        )) : null}
      </>
    ) : <p className="muted">No test files changed in this review.</p>,
  };

  return (
    <div className="steps-layout" data-testid="walkthrough-shell">
      <nav className="step-outline" aria-label="Review steps">
        {STEPS.map((s) => (
          <button key={s.key} type="button" className={`step-outline-link${openSteps[s.key] ? ' is-open' : ''}`}
            aria-current={currentStep === s.key ? 'step' : undefined} onClick={() => goToStep(s.key)}>
            {s.nav}
          </button>
        ))}
      </nav>
      <div className="steps-column">
        {STEPS.map((s) => (
          <details key={s.key} id={`step-${s.key}`} className="step-card" open={Boolean(openSteps[s.key])}
            onToggle={(e) => onToggleStep(s.key, e.currentTarget.open)}>
            <summary><span>{s.title}</span><span className="muted step-hint">{hints[s.key]}</span></summary>
            <div className="step-body">{bodies[s.key]}</div>
          </details>
        ))}
      </div>
    </div>
  );
}
