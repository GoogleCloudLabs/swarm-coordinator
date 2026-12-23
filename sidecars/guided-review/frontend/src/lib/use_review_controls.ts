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

// AGENT_UNIT: Walkthrough navigation controller hook managing display preferences, noise filters, and keyboard shortcuts.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { CommentSide, FileEntry, TicketMeta } from '../contracts/review_bundle';
import {
  loadCodeFontSize, loadColorblindPatterns, loadDiffLayout, saveCodeFontSize, saveColorblindPatterns, saveDiffLayout,
  useNarrowDiffViewport, type CodeFontSize, type DiffLayout,
} from './display_prefs';
import { DEFAULT_FILE_FILTERS, filterFiles, orderedFilesForMode, type FileFilterState } from './file_filters';
import type { ViewMode } from './file_grouping';
import { collectHunkTargets, isEditableTarget, stepFilePath, stepHunkTarget } from './keyboard_nav';

export interface UseReviewControlsArgs {
  files: FileEntry[];
  tickets?: Record<string, TicketMeta>;
  viewMode: ViewMode;
  activeFile: string | null;
  highlightedLine: number | null;
  reviewedFiles: Record<string, boolean>;
  onJumpToFile: (path: string, line?: number, side?: CommentSide) => void;
  onToggleReviewed: (path: string, checked: boolean) => void;
}

export function useReviewControls({
  files, tickets, viewMode, activeFile, highlightedLine, reviewedFiles, onJumpToFile, onToggleReviewed,
}: UseReviewControlsArgs) {
  const [diffLayout, setDiffLayoutState] = useState<DiffLayout>(loadDiffLayout);
  const [codeFontSize, setCodeFontSizeState] = useState<CodeFontSize>(loadCodeFontSize);
  const [colorblindPatterns, setColorblindState] = useState<boolean>(loadColorblindPatterns);
  const [filters, setFilters] = useState<FileFilterState>(DEFAULT_FILE_FILTERS);
  const [legendOpen, setLegendOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const isNarrowViewport = useNarrowDiffViewport();
  const effectiveDiffLayout: DiffLayout = isNarrowViewport ? 'unified' : diffLayout;

  const { visible: visibleFiles, hiddenCount } = useMemo(() => filterFiles(files, filters), [files, filters]);
  const orderedFiles = useMemo(() => orderedFilesForMode(visibleFiles, viewMode, tickets), [visibleFiles, viewMode, tickets]);
  const hunks = useMemo(() => collectHunkTargets(orderedFiles), [orderedFiles]);

  const setDiffLayout = (next: DiffLayout) => {
    setDiffLayoutState(next);
    saveDiffLayout(next);
  };

  const setCodeFontSize = (next: CodeFontSize) => {
    setCodeFontSizeState(next);
    saveCodeFontSize(next);
  };

  const setColorblindPatterns = (next: boolean) => {
    setColorblindState(next);
    saveColorblindPatterns(next);
  };

  const jumpAndScroll = (path: string, line?: number, side?: CommentSide) => {
    onJumpToFile(path, line, side);
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
        return;
      }
      if (e.key === 'Escape' && legendOpen) {
        e.preventDefault();
        setLegendOpen(false);
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey || isEditableTarget(e.target)) return;

      if (e.key === '?') {
        e.preventDefault();
        setLegendOpen((prev) => !prev);
      } else if (e.key === '/') {
        e.preventDefault();
        searchInputRef.current?.focus();
      } else if (e.key === 'j' || e.key === 'k') {
        const nextPath = stepFilePath(orderedFiles, activeFile, e.key === 'j' ? 1 : -1);
        if (nextPath) {
          e.preventDefault();
          jumpAndScroll(nextPath);
        }
      } else if (e.key === 'n' || e.key === 'p') {
        const target = stepHunkTarget(hunks, activeFile, highlightedLine, e.key === 'n' ? 1 : -1);
        if (target) {
          e.preventDefault();
          jumpAndScroll(target.path, target.line, target.side);
        }
      } else if (e.key === 'v') {
        const targetPath = activeFile ?? orderedFiles[0]?.path ?? null;
        if (targetPath) {
          e.preventDefault();
          onToggleReviewed(targetPath, !reviewedFiles[targetPath]);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [orderedFiles, hunks, activeFile, highlightedLine, reviewedFiles, legendOpen, onJumpToFile, onToggleReviewed]);

  return {
    diffLayout, effectiveDiffLayout, isNarrowViewport, setDiffLayout,
    codeFontSize, setCodeFontSize,
    colorblindPatterns, setColorblindPatterns,
    filters, setFilters, visibleFiles, hiddenCount,
    legendOpen, setLegendOpen, searchInputRef, jumpAndScroll,
  };
}
