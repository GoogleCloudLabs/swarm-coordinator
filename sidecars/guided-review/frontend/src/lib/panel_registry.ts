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

// AGENT_UNIT: Orders auto-discovered PanelModules by panelMeta.order and partitions them by UI slot.
import type { PanelMeta, PanelModule } from '../contracts/panel_contract';

export function sortPanelModules(modules: Record<string, PanelModule>): PanelModule[] {
  return Object.values(modules)
    .filter((mod): mod is PanelModule => Boolean(mod && mod.panelMeta && typeof mod.default === 'function'))
    .sort((a, b) => {
      if (a.panelMeta.order !== b.panelMeta.order) {
        return a.panelMeta.order - b.panelMeta.order;
      }
      return a.panelMeta.id.localeCompare(b.panelMeta.id);
    });
}

export function panelsForSlot(panels: PanelModule[], slot: PanelMeta['slot']): PanelModule[] {
  return panels.filter((panel) => panel.panelMeta.slot === slot);
}

export function resolvePanels(discovered: PanelModule[], override?: PanelModule[]): PanelModule[] {
  if (!override) return discovered;
  return sortPanelModules(Object.fromEntries(override.map((p, i) => [String(i), p])));
}
