import { STORAGE_KEYS } from '@/config/variants/base';
import type { PanelConfig } from '@/types';
import { loadFromStorage, saveToStorage } from '@/utils';
import { safeStorageGet, safeStorageSet } from '@/utils/safe-storage';
import { LIVE_LAYOUT_TAB_KEY } from '@/utils/sync-keys';

/**
 * Whose layout the live panel keys hold (`LIVE_LAYOUT_TAB_KEY`).
 *
 * `STORAGE_KEYS.panels` and the panel-order keys hold "the active dashboard
 * tab's layout", but every browser window has its own active tab and they all
 * share those keys. This marker names the tab they describe, so a window on
 * another tab does not read them as its own.
 */
export class LiveLayout {
  constructor(
    private readonly activeTabId: () => string | null,
    /** Writes this window's panel order over the previous tab's. */
    readonly writePanelOrder: () => void,
  ) {}

  /** The tab the live keys describe, or null before any window has said. */
  owner(): string | null {
    return safeStorageGet(LIVE_LAYOUT_TAB_KEY) || null;
  }

  /** The live keys hold a tab this window is not showing. */
  isForeign(): boolean {
    const mine = this.activeTabId();
    const owner = this.owner();
    return mine !== null && owner !== null && owner !== mine;
  }

  /** Call before writing a live key. True when the keys held another tab, so all of them must be written. */
  claim(): boolean {
    const mine = this.activeTabId();
    if (mine === null) return false;
    const foreign = this.isForeign();
    if (this.owner() !== mine) safeStorageSet(LIVE_LAYOUT_TAB_KEY, mine);
    return foreign;
  }
}

/** This window's stored panels: its own copy while the live key holds another window's tab. */
export function loadLivePanels(ctx: { liveLayout?: LiveLayout; panelSettings: Record<string, PanelConfig> }): Record<string, PanelConfig> {
  if (ctx.liveLayout?.isForeign()) return structuredClone(ctx.panelSettings);
  return loadFromStorage<Record<string, PanelConfig>>(STORAGE_KEYS.panels, {});
}

/** Save this window's panels to the live key. False when storage refused them. */
export function saveLivePanels(ctx: { liveLayout?: LiveLayout }, settings: Record<string, PanelConfig>): boolean {
  const tookOver = ctx.liveLayout?.claim() ?? false;
  const saved = saveToStorage(STORAGE_KEYS.panels, settings);
  if (tookOver) ctx.liveLayout!.writePanelOrder();
  return saved;
}
