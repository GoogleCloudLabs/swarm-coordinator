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

// AGENT_UNIT: Pure viewport-geometry helpers for determining the active walkthrough step on scroll.

export interface StepElement {
  key: string;
  el: HTMLElement;
}

export function getActivationLine(): number {
  const isStatic = typeof window.matchMedia === 'function' && Boolean(window.matchMedia('(max-width: 900px)')?.matches);
  if (isStatic) return 20;
  const raw = typeof getComputedStyle === 'function'
    ? getComputedStyle(document.documentElement).getPropertyValue('--header-h').trim()
    : '';
  const headerH = Number.parseFloat(raw);
  return (Number.isFinite(headerH) && headerH > 0 ? headerH : 88) + 20;
}

export function pickStepByGeometry(elements: StepElement[]): string | null {
  const rects = elements.map(({ key, el }) => ({ key, rect: el.getBoundingClientRect() }));
  if (!rects.some(({ rect }) => rect.height > 0)) return null;

  const winH = window.innerHeight || document.documentElement.clientHeight || 0;
  const docH = document.documentElement.scrollHeight || 0;
  if (window.scrollY > 0 && winH > 0 && docH > winH && window.scrollY + winH >= docH - 4) {
    for (let i = rects.length - 1; i >= 0; i -= 1) {
      if (rects[i].rect.top < winH && rects[i].rect.bottom > 0) return rects[i].key;
    }
  }
  const line = getActivationLine();
  let active = rects[0].key;
  for (const { key, rect } of rects) {
    if (rect.top <= line) active = key;
  }
  return active;
}

export function isStepInViewport(key: string): boolean {
  const el = document.getElementById(`step-${key}`);
  if (!el) return true;
  const rect = el.getBoundingClientRect();
  if (rect.height <= 0) return true;
  const winH = window.innerHeight || document.documentElement.clientHeight || 0;
  return rect.top < winH && rect.bottom > 0;
}
