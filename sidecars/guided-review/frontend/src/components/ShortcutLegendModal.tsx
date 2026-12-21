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

// AGENT_UNIT: Compact keyboard shortcut legend dialog toggled by '?' and dismissed with Escape or Close.
import { useEffect, useRef } from 'react';

export interface ShortcutLegendModalProps {
  open: boolean;
  onClose: () => void;
}

const SHORTCUTS: Array<{ keys: string; desc: string }> = [
  { keys: 'j / k', desc: 'Next / previous file' },
  { keys: 'n / p', desc: 'Next / previous diff hunk' },
  { keys: 'v', desc: 'Toggle current file reviewed' },
  { keys: '/ or Ctrl+Shift+F', desc: 'Search across all PR files and diffs' },
  { keys: '?', desc: 'Open or close this shortcut legend' },
  { keys: 'Esc', desc: 'Close legend or dismiss search results' },
];

export function ShortcutLegendModal({ open, onClose }: ShortcutLegendModalProps) {
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (open) closeBtnRef.current?.focus();
  }, [open]);

  if (!open) return null;

  return (
    <div className="shortcut-modal-backdrop" onClick={onClose} data-testid="shortcut-legend-backdrop">
      <div
        className="shortcut-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="shortcut-legend-title"
        data-testid="shortcut-legend-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="shortcut-modal-head">
          <h2 id="shortcut-legend-title" className="section-heading">Keyboard Shortcuts</h2>
          <button ref={closeBtnRef} type="button" className="btn btn-secondary" onClick={onClose}>
            Close
          </button>
        </div>
        <dl className="shortcut-list">
          {SHORTCUTS.map((item) => (
            <div key={item.keys} className="shortcut-row">
              <dt><kbd className="shortcut-kbd mono">{item.keys}</kbd></dt>
              <dd>{item.desc}</dd>
            </div>
          ))}
        </dl>
      </div>
    </div>
  );
}
