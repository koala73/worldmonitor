import { STORAGE_KEYS } from '@/config/variants/base';
import type { PanelConfig } from '@/types';
import { loadFromStorage, saveToStorage } from '@/utils';
import {
  safeStorageGet,
  safeStorageGetChecked,
  safeStorageRemove,
  safeStorageRemoveChecked,
  safeStorageSetChecked,
} from '@/utils/safe-storage';
import { LIVE_LAYOUT_TAB_KEY } from '@/utils/sync-keys';

/** The parts of a layout the live keys hold. */
export interface LiveValues {
  panels?: Record<string, PanelConfig>;
  order?: string[];
  bottomSet?: string[];
}

const liveKeys = (panelOrderKey: string): [string, string, string] =>
  [STORAGE_KEYS.panels, panelOrderKey, `${panelOrderKey}-bottom-set`];

/** Attempts every given value. Returns the keys the browser refused. */
function writeLiveValues(panelOrderKey: string, { panels, order, bottomSet }: LiveValues): string[] {
  const values = [panels, order, bottomSet];
  return liveKeys(panelOrderKey).filter((key, i) => values[i] !== undefined && !saveToStorage(key, values[i]));
}

type LiveContext = { liveLayout?: LiveLayout; PANEL_ORDER_KEY: string };

/**
 * Whose layout the live panel keys hold (`LIVE_LAYOUT_TAB_KEY`).
 *
 * `STORAGE_KEYS.panels` and the panel-order keys hold "the active dashboard
 * tab's layout", but every browser window has its own active tab and they all
 * share those keys. This marker names the tab they describe, so a window on
 * another tab does not read them as its own.
 */
export class LiveLayout {
  /** Live keys whose last save for `tab` from here was refused, and what each still held. */
  private refused: { tab: string; held: Map<string, string | null> } | null = null;

  constructor(
    private readonly activeTabId: () => string | null,
    private readonly panelOrderKey: string,
    /** This window's whole layout, written when it takes the keys from another tab. */
    private readonly capture: () => Required<LiveValues>,
    /**
     * Copies the live keys into the stored tab they describe, before they are
     * overwritten: they can be the only place its latest layout was saved, and
     * its window can be closed. False when the browser refused the copy.
     */
    private readonly keepLayoutOf: (tabId: string) => boolean,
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

  /**
   * Which live keys (panels, order, bottom set) are older than the tab's
   * snapshot, because this window's save of them was refused. A key another
   * window has written since is not.
   */
  stale(tabId: string): [panels: boolean, order: boolean, bottomSet: boolean] {
    const held = this.refused?.tab === tabId ? this.refused.held : null;
    const isStale = (key: string): boolean => !!held?.has(key) && held.get(key) === safeStorageGet(key);
    const [panels, order, bottomSet] = liveKeys(this.panelOrderKey);
    return [isStale(panels), isStale(order), isStale(bottomSet)];
  }

  /**
   * A storage event: another window wrote `key`. The first write after a
   * refused save replaces the value that save left in place; an event for any
   * other replaced value can be a late one, from before it.
   */
  noteOtherWindowWrote(key: string, replaced: string | null): void {
    if (this.refused?.held.get(key) === replaced) this.refused.held.delete(key);
  }

  /**
   * Save part of this window's layout. When the keys held another tab, all of
   * them are written, and if any write is refused they are all put back: a
   * marker over another tab's panels would open them under this tab on reload.
   */
  save(values: LiveValues): boolean {
    const mine = this.activeTabId();
    const owner = this.owner();
    if (mine === null || owner === mine) {
      const refused = writeLiveValues(this.panelOrderKey, values);
      if (mine !== null) {
        const held = this.refused?.tab === mine ? this.refused.held : new Map<string, string | null>();
        const attempted = [values.panels, values.order, values.bottomSet];
        liveKeys(this.panelOrderKey).forEach((key, i) => {
          if (refused.includes(key)) held.set(key, safeStorageGet(key));
          else if (attempted[i] !== undefined) held.delete(key);
        });
        this.refused = { tab: mine, held };
      }
      return refused.length === 0;
    }
    if (owner !== null && !this.keepLayoutOf(owner)) return false;

    const before = [LIVE_LAYOUT_TAB_KEY, ...liveKeys(this.panelOrderKey)].map(
      (key) => [key, safeStorageGetChecked(key)] as const,
    );
    if (before.some(([, read]) => !read.ok)) return false;
    const saved = safeStorageSetChecked(LIVE_LAYOUT_TAB_KEY, mine)
      && writeLiveValues(this.panelOrderKey, owner === null ? values : { ...this.capture(), ...values }).length === 0;
    if (saved) {
      this.refused = null;
      return true;
    }
    // Last written first, so each step is a state that already fitted.
    let markerRestored = true;
    for (const [key, { value }] of before.reverse()) {
      const ok = value === null ? safeStorageRemoveChecked(key) : safeStorageSetChecked(key, value);
      if (!ok && key === LIVE_LAYOUT_TAB_KEY) markerRestored = false;
    }
    if (!markerRestored) {
      const held = new Map<string, string | null>();
      for (const key of liveKeys(this.panelOrderKey)) held.set(key, safeStorageGet(key));
      this.refused = { tab: mine, held };
    }
    return false;
  }

  /** The account's preferences wrote the panels key and this window now shows them. */
  claimApplied(orderApplied: boolean, bottomSetApplied = orderApplied): void {
    const mine = this.activeTabId();
    if (mine === null || this.owner() === mine) return;
    const foreign = this.isForeign();
    if (!safeStorageSetChecked(LIVE_LAYOUT_TAB_KEY, mine)) return;
    this.refused = null;
    if (!foreign || (orderApplied && bottomSetApplied)) return;
    const { order, bottomSet } = this.capture();
    const missing: LiveValues = {
      ...(orderApplied ? {} : { order }),
      ...(bottomSetApplied ? {} : { bottomSet }),
    };
    // The default order is better than the other tab's under these panels.
    for (const key of writeLiveValues(this.panelOrderKey, missing)) safeStorageRemove(key);
  }
}

/** This window's stored panels: its own copy while the live key holds another window's tab. */
export function loadLivePanels(ctx: { liveLayout?: LiveLayout; panelSettings: Record<string, PanelConfig> }): Record<string, PanelConfig> {
  if (ctx.liveLayout?.isForeign()) return structuredClone(ctx.panelSettings);
  return loadFromStorage<Record<string, PanelConfig>>(STORAGE_KEYS.panels, {});
}

/** Save part of this window's layout to the live keys. False when storage refused it. */
export function saveLiveLayout(ctx: LiveContext, values: LiveValues): boolean {
  return ctx.liveLayout ? ctx.liveLayout.save(values) : writeLiveValues(ctx.PANEL_ORDER_KEY, values).length === 0;
}

/** Save this window's panels to the live key. False when storage refused them. */
export function saveLivePanels(ctx: LiveContext, settings: Record<string, PanelConfig>): boolean {
  return saveLiveLayout(ctx, { panels: settings });
}
