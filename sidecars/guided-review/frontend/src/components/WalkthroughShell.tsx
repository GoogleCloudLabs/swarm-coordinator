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

// AGENT_UNIT: 4-step Focus Mode walkthrough shell with sticky outline, Focus Guide, Chapters, Findings, and Tests steps.
import { useState } from 'react';
import type { SelectedLine, StagedComment } from '../contracts/panel_contract';
import type { ReviewBundle } from '../contracts/review_bundle';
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
  { key: 'guide', nav: '1 · Focus Guide', title: 'Step 1 · Focus Guide', hint: 'Start here.' },
  { key: 'focus', nav: '2 · Focus Code', title: 'Step 2 · Focus Code & Chapters', hint: 'High-risk files first.' },
  { key: 'findings', nav: '3 · Findings', title: 'Step 3 · Automated Findings', hint: 'Already flagged checks.' },
  { key: 'tests', nav: '4 · Tests & Verification', title: 'Step 4 · Tests & Verification', hint: 'Proof & test diffs.' },
] as const;

export function WalkthroughShell(props: WalkthroughShellProps) {
  const { bundle, openSteps, onToggleStep, onJumpToFile, reviewedFiles } = props;
  const [guideChecks, setGuideChecks] = useState<Record<number, boolean>>({});
  const [showTestDiffs, setShowTestDiffs] = useState(false);

  const testFiles = bundle.files.filter((f) => effectiveTier(f) === 'tests');
  const findings = bundle.findings ?? [];
  const guideItems = bundle.focus_guide ?? [];
  const reviewedCount = bundle.files.filter((f) => Boolean(reviewedFiles[f.path])).length;

  return (
    <div className="steps-layout" data-testid="walkthrough-shell">
      <nav className="step-outline" aria-label="Review steps">
        {STEPS.map((s) => (
          <button
            key={s.key}
            type="button"
            className={`step-outline-link${openSteps[s.key] ? ' is-open' : ''}`}
            onClick={() => onToggleStep(s.key, true)}
          >
            {s.nav}
          </button>
        ))}
      </nav>

      <div className="steps-column">
        <details className="step-card" open={Boolean(openSteps.guide)} onToggle={(e) => onToggleStep('guide', e.currentTarget.open)}>
          <summary><span>{STEPS[0].title}</span><span className="muted step-hint">{STEPS[0].hint}</span></summary>
          <div className="step-body">
            {guideItems.length > 0 ? (
              <ul className="focus-guide-list">
                {guideItems.map((item, idx) => (
                  <li key={`${idx}-${item}`}>
                    <label className="guide-item-label">
                      <input
                        type="checkbox"
                        checked={Boolean(guideChecks[idx])}
                        onChange={(e) => setGuideChecks((prev) => ({ ...prev, [idx]: e.target.checked }))}
                      />
                      <span>{item}</span>
                    </label>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">Review Must Read files in Step 2, then skim remaining chapters.</p>
            )}
          </div>
        </details>

        <details className="step-card" open={Boolean(openSteps.focus)} onToggle={(e) => onToggleStep('focus', e.currentTarget.open)}>
          <summary><span>{STEPS[1].title}</span><span className="muted step-hint">{STEPS[1].hint}</span></summary>
          <div className="step-body">
            <FileChaptersView
              files={bundle.files} mode={props.viewMode} onModeChange={props.onViewModeChange}
              expandedFiles={props.expandedFiles} expandedBuckets={props.expandedBuckets} reviewedFiles={props.reviewedFiles}
              activeFile={props.activeFile} selectedLine={props.selectedLine} highlightedLine={props.highlightedLine}
              stagedComments={props.stagedComments} onToggleBucket={props.onToggleBucket} onToggleExpand={props.onToggleExpand}
              onToggleReviewed={props.onToggleReviewed} onSelectLine={props.onSelectLine}
            />
          </div>
        </details>

        <details className="step-card" open={Boolean(openSteps.findings)} onToggle={(e) => onToggleStep('findings', e.currentTarget.open)}>
          <summary><span>{STEPS[2].title}</span><span className="muted step-hint">{findings.length} recorded</span></summary>
          <div className="step-body">
            {findings.length > 0 ? (
              <ul className="findings-list">
                {findings.map((f, idx) => (
                  <li key={`${f.title}-${idx}`} className="finding-item">
                    <span className={`pill severity-${f.severity}`}>{f.severity}</span>
                    <span className="pill">{f.resolved ? 'resolved' : 'open'}</span>
                    <strong>{f.title}</strong>
                    <span className="muted">{f.detail}</span>
                    {f.file ? (
                      <button type="button" className="btn btn-link mono" aria-label={`Jump to ${f.file}`} onClick={() => onJumpToFile(f.file!)}>
                        {f.file}
                      </button>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">No automated findings recorded for this review.</p>
            )}
          </div>
        </details>

        <details className="step-card" open={Boolean(openSteps.tests)} onToggle={(e) => onToggleStep('tests', e.currentTarget.open)}>
          <summary>
            <span>{STEPS[3].title}</span>
            <span className="muted step-hint">{reviewedCount} / {bundle.files.length} reviewed · {testFiles.length} test files</span>
          </summary>
          <div className="step-body">
            {testFiles.length > 0 ? (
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
            ) : (
              <p className="muted">No test files changed in this review.</p>
            )}
          </div>
        </details>
      </div>
    </div>
  );
}
