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
