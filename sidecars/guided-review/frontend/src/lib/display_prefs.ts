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

// AGENT_UNIT: Persisted display preferences (diff layout, code font size, colorblind patterns) and narrow-viewport media hook.
import { useEffect, useState } from 'react';

export type DiffLayout = 'unified' | 'split';
export type CodeFontSize = 'sm' | 'md' | 'lg';

export const DIFF_LAYOUT_STORAGE_KEY = 'guided_review_diff_layout';
export const CODE_FONT_SIZE_STORAGE_KEY = 'guided_review_code_font_size';
export const COLORBLIND_PATTERNS_STORAGE_KEY = 'guided_review_colorblind_patterns';
export const NARROW_SPLIT_MEDIA_QUERY = '(max-width: 959px)';
export const NARROW_HEADER_MEDIA_QUERY = '(max-width: 900px)';

export function loadDiffLayout(): DiffLayout {
  try {
    return window.localStorage.getItem(DIFF_LAYOUT_STORAGE_KEY) === 'split' ? 'split' : 'unified';
  } catch {
    return 'unified';
  }
}

export function saveDiffLayout(layout: DiffLayout): void {
  try {
    window.localStorage.setItem(DIFF_LAYOUT_STORAGE_KEY, layout);
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

export function loadCodeFontSize(): CodeFontSize {
  try {
    const raw = window.localStorage.getItem(CODE_FONT_SIZE_STORAGE_KEY);
    return raw === 'sm' || raw === 'md' || raw === 'lg' ? raw : 'md';
  } catch {
    return 'md';
  }
}

export function saveCodeFontSize(size: CodeFontSize): void {
  try {
    window.localStorage.setItem(CODE_FONT_SIZE_STORAGE_KEY, size);
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

export function loadColorblindPatterns(): boolean {
  try {
    return window.localStorage.getItem(COLORBLIND_PATTERNS_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

export function saveColorblindPatterns(enabled: boolean): void {
  try {
    window.localStorage.setItem(COLORBLIND_PATTERNS_STORAGE_KEY, enabled ? 'true' : 'false');
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return Boolean(window.matchMedia(query)?.matches);
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia(query);
    if (!mq) return;
    const update = () => setMatches(Boolean(mq.matches));
    update();
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', update);
      return () => mq.removeEventListener('change', update);
    }
    return undefined;
  }, [query]);

  return matches;
}

export function useNarrowDiffViewport(): boolean {
  return useMediaQuery(NARROW_SPLIT_MEDIA_QUERY);
}

export function useNarrowHeaderViewport(): boolean {
  return useMediaQuery(NARROW_HEADER_MEDIA_QUERY);
}
