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

// AGENT_UNIT: IntersectionObserver scroll-spy hook keeping the active walkthrough step in sync while scrolling.
import { useEffect } from 'react';

export function useStepScrollSpy(
  stepKeys: readonly string[],
  onActiveStep: (key: string) => void,
): void {
  const keysSignature = stepKeys.join(',');

  useEffect(() => {
    if (typeof document === 'undefined' || typeof IntersectionObserver === 'undefined') return;
    const keys = keysSignature ? keysSignature.split(',') : [];
    const elements: Array<{ key: string; el: HTMLElement }> = [];
    for (const key of keys) {
      const el = document.getElementById(`step-${key}`);
      if (el) elements.push({ key, el });
    }
    if (elements.length === 0) return;

    const visible = new Set<string>();
    const elToKey = new Map<Element, string>(elements.map(({ key, el }) => [el, key]));

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const key = elToKey.get(entry.target);
          if (!key) continue;
          if (entry.isIntersecting) visible.add(key);
          else visible.delete(key);
        }
        const firstVisible = keys.find((k) => visible.has(k));
        if (firstVisible) onActiveStep(firstVisible);
      },
      { rootMargin: '-96px 0px -50% 0px', threshold: [0, 0.1] },
    );

    for (const { el } of elements) observer.observe(el);
    return () => observer.disconnect();
  }, [keysSignature, onActiveStep]);
}
