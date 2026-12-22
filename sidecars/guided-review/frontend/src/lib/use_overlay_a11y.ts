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

// AGENT_UNIT: Shared overlay accessibility helpers for document Escape dismissal, backdrop click, and inline gutter focus return.
import { useEffect, useRef, type RefObject } from 'react';
import type { SelectedLine } from '../contracts/panel_contract';

/** Listens for Escape on document while an overlay/drawer is open so focus outside the dialog still dismisses it. */
export function useDocumentEscape(active: boolean, onClose: () => void): void {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!active || typeof document === 'undefined') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (document.querySelector('dialog[open]')) return;
      e.preventDefault();
      closeRef.current();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [active]);
}

/** Closes an overlay when a click lands directly on its backdrop element without attaching onClick to a <div>. */
export function useBackdropDismiss(active: boolean, backdropRef: RefObject<HTMLElement | null>, onClose: () => void): void {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!active || typeof document === 'undefined') return;
    const onClick = (e: MouseEvent) => {
      if (backdropRef.current && e.target === backdropRef.current) closeRef.current();
    };
    document.addEventListener('click', onClick);
    return () => document.removeEventListener('click', onClick);
  }, [active, backdropRef]);
}

/** Restores focus to the diff gutter trigger button that corresponds to a selected line. */
export function focusSelectionGutter(selection: SelectedLine): void {
  if (typeof document === 'undefined') return;
  const side = selection.side ?? 'RIGHT';
  const testId = side === 'LEFT'
    ? `diff-line-${selection.path}-left-${selection.line}`
    : `diff-line-${selection.path}-${selection.line}`;
  for (const el of document.querySelectorAll('[data-testid]')) {
    if (el.getAttribute('data-testid') === testId) {
      el.querySelector<HTMLButtonElement>('button[data-gutter-trigger="true"]')?.focus();
      return;
    }
  }
}
