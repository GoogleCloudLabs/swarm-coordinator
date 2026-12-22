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

// AGENT_UNIT: Geometry-aware scroll-spy hook syncing the active step rail without overriding click scrolls.
import { useCallback, useEffect, useRef } from 'react';
import { isStepInViewport, pickStepByGeometry } from './step_scroll_geometry';

const USER_SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', ' ', 'Home', 'End']);

export function useStepScrollSpy(stepKeys: readonly string[], onActiveStep: (key: string) => void): (key: string) => void {
  const keysSignature = stepKeys.join(',');
  const activeCbRef = useRef(onActiveStep);
  activeCbRef.current = onActiveStep;
  const lockedKeyRef = useRef<string | null>(null);
  const settledYRef = useRef<number | null>(null);
  const settleRafRef = useRef<number | null>(null);
  const resyncRef = useRef<() => void>(() => {});

  const cancelSettle = useCallback(() => {
    if (settleRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(settleRafRef.current);
      settleRafRef.current = null;
    }
  }, []);

  const markSettled = useCallback(() => {
    cancelSettle();
    const targetKey = lockedKeyRef.current;
    if (!targetKey) return;
    lockedKeyRef.current = null;
    if (!isStepInViewport(targetKey)) {
      settledYRef.current = null;
      resyncRef.current();
      return;
    }
    settledYRef.current = typeof window !== 'undefined' ? window.scrollY : 0;
  }, [cancelSettle]);

  const lockClickScroll = useCallback((key: string) => {
    cancelSettle();
    lockedKeyRef.current = key;
    settledYRef.current = null;
    if (typeof window === 'undefined' || typeof requestAnimationFrame !== 'function') {
      lockedKeyRef.current = null;
      return;
    }
    let lastY = window.scrollY;
    let stillFrames = 0;
    const tick = () => {
      if (!lockedKeyRef.current) { settleRafRef.current = null; return; }
      const y = window.scrollY;
      stillFrames = y === lastY ? stillFrames + 1 : 0;
      lastY = y;
      if (stillFrames >= 6) { markSettled(); return; }
      settleRafRef.current = requestAnimationFrame(tick);
    };
    settleRafRef.current = requestAnimationFrame(tick);
  }, [cancelSettle, markSettled]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const keys = keysSignature ? keysSignature.split(',') : [];
    const elements = keys.flatMap((key) => {
      const el = document.getElementById(`step-${key}`);
      return el ? [{ key, el }] : [];
    });
    if (elements.length === 0) return;

    const visible = new Set<string>();
    const elToKey = new Map<Element, string>(elements.map(({ key, el }) => [el, key]));
    let scrollRaf: number | null = null;

    const syncFromScroll = (allowFallback: boolean) => {
      if (lockedKeyRef.current) return;
      if (settledYRef.current !== null) {
        if (Math.abs(window.scrollY - settledYRef.current) < 2) return;
        settledYRef.current = null;
      }
      const byGeom = pickStepByGeometry(elements);
      if (byGeom) { activeCbRef.current(byGeom); return; }
      if (allowFallback) {
        const first = keys.find((k) => visible.has(k));
        if (first) activeCbRef.current(first);
      }
    };
    resyncRef.current = () => syncFromScroll(false);

    const onScroll = () => {
      if (typeof requestAnimationFrame !== 'function') { syncFromScroll(false); return; }
      if (scrollRaf === null) scrollRaf = requestAnimationFrame(() => { scrollRaf = null; syncFromScroll(false); });
    };
    const onUserIntent = () => { cancelSettle(); lockedKeyRef.current = null; settledYRef.current = null; };
    const onKeyDown = (e: KeyboardEvent) => { if (USER_SCROLL_KEYS.has(e.key)) onUserIntent(); };

    let observer: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== 'undefined') {
      observer = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          const key = elToKey.get(entry.target);
          if (key) { if (entry.isIntersecting) visible.add(key); else visible.delete(key); }
        }
        syncFromScroll(true);
      }, { threshold: [0, 0.1] });
      for (const { el } of elements) observer.observe(el);
    }

    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('scrollend', markSettled, { passive: true });
    window.addEventListener('wheel', onUserIntent, { passive: true });
    window.addEventListener('touchmove', onUserIntent, { passive: true });
    window.addEventListener('keydown', onKeyDown);
    return () => {
      cancelSettle();
      if (scrollRaf !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(scrollRaf);
      observer?.disconnect();
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('scrollend', markSettled);
      window.removeEventListener('wheel', onUserIntent);
      window.removeEventListener('touchmove', onUserIntent);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [keysSignature, cancelSettle, markSettled]);

  return lockClickScroll;
}
