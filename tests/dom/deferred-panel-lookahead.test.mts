import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { initTestI18n } from './helpers/i18n.mts';
import { PanelLayoutManager } from '@/app/panel-layout';
import { Panel } from '@/components/Panel';

/**
 * The dashboard scrolls inside `.main-content` or `.panels-grid`, which clips
 * a shell before `rootMargin` applies. Only `scrollMargin` lets it load before
 * it is on screen, and only after the first scroll: start-up must not mount or
 * request more panels (#13039).
 */
type FakeObserver = { options: IntersectionObserverInit; target: Element | null; connected: boolean; fire: () => void };
let observers: FakeObserver[] = [];
const live = () => observers.filter((o) => o.connected);

beforeAll(initTestI18n);
beforeEach(() => {
  observers = [];
  vi.stubGlobal('IntersectionObserver', class {
    record: FakeObserver;
    constructor(callback: IntersectionObserverCallback, options: IntersectionObserverInit = {}) {
      this.record = {
        options,
        target: null,
        connected: true,
        fire: () => callback([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver),
      };
      observers.push(this.record);
    }
    observe(target: Element) { this.record.target = target; }
    disconnect() { this.record.connected = false; }
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.replaceChildren();
});

function setup(keys: string[], load: () => Promise<Panel | null> = () => new Promise(() => {})) {
  document.body.innerHTML = '<main class="main-content"><div class="panels-grid" id="panelsGrid"></div></main>';
  const grid = document.getElementById('panelsGrid')!;
  const manager = Object.create(PanelLayoutManager.prototype);
  manager.ctx = { isMobile: false, isDestroyed: false, panels: {}, panelSettings: {} };
  manager.deferredPanelMounts = new Map();
  manager.lazyPanelRegistrations = new Map();
  manager.staticallyLockedPanels = new Set();
  manager.dashboardScrolled = false;
  manager.loadsAhead = false;
  manager.insertByOrder = (g: HTMLElement, el: HTMLElement) => g.append(el);
  manager.getPanelMountGrid = () => grid;
  const loadPanel = vi.fn(load);
  manager.loadRegisteredPanel = loadPanel;
  for (const key of keys) {
    manager.lazyPanelRegistrations.set(key, {});
    manager.deferPanelMount(key, null, grid, true);
  }
  return { manager, loadPanel };
}

describe('deferred panel lookahead', () => {
  it('starts nothing extra before the first scroll', () => {
    const { loadPanel } = setup(['a', 'b']);
    expect(live().map((o) => o.options.scrollMargin)).toEqual([undefined, undefined]);
    expect(loadPanel).not.toHaveBeenCalled();
  });

  it('looks 450px past the scroller once the dashboard scrolls', () => {
    const { manager, loadPanel } = setup(['a', 'b']);
    manager.updatePanelLookahead(true);
    expect(live().map((o) => o.options.scrollMargin)).toEqual(['450px 0px', '450px 0px']);
    expect(loadPanel).not.toHaveBeenCalled();
    live()[0]!.fire();
    expect(loadPanel.mock.calls).toEqual([['a']]);
  });

  it('re-observes only once across a stream of scroll events', () => {
    const { manager } = setup(['a']);
    manager.updatePanelLookahead(true);
    manager.updatePanelLookahead(true);
    expect(observers).toHaveLength(2);
  });

  // A failed panel import spends the page's one chunk reload, which offline
  // replaces the whole dashboard. Only a panel on screen may risk that.
  describe('without a connection', () => {
    const margins = () => live().map((o) => o.options.scrollMargin);
    let onLine: ReturnType<typeof vi.spyOn>;
    beforeEach(() => { onLine = vi.spyOn(navigator, 'onLine', 'get'); });
    afterEach(() => onLine.mockRestore());
    const setOnline = (manager: ReturnType<typeof setup>['manager'], value: boolean) => {
      onLine.mockReturnValue(value);
      manager.updatePanelLookahead();
    };

    it('does not start on an offline scroll, and starts once back online', () => {
      const { manager } = setup(['a']);
      setOnline(manager, false);
      manager.updatePanelLookahead(true);
      expect(margins()).toEqual([undefined]);
      setOnline(manager, true);
      expect(margins()).toEqual(['450px 0px']);
    });

    it('drops the margin when the connection goes and restores it when it returns', () => {
      const { manager } = setup(['a', 'b']);
      manager.updatePanelLookahead(true);
      setOnline(manager, false);
      expect(margins()).toEqual([undefined, undefined]);
      setOnline(manager, true);
      expect(margins()).toEqual(['450px 0px', '450px 0px']);
    });

    it('does not start on a connection change before the first scroll', () => {
      const { manager } = setup(['a']);
      setOnline(manager, false);
      setOnline(manager, true);
      expect(margins()).toEqual([undefined]);
    });

    it('retries a failed panel without the margin while offline', async () => {
      vi.useFakeTimers();
      const { manager, loadPanel } = setup(['a'], async () => { throw new Error('offline'); });
      manager.updatePanelLookahead(true);
      live()[0]!.fire();
      setOnline(manager, false);
      expect(live()).toEqual([]);
      await vi.advanceTimersByTimeAsync(5000);
      expect(margins()).toEqual([undefined]);
      expect(loadPanel).toHaveBeenCalledTimes(1);
      setOnline(manager, true);
      expect(margins()).toEqual(['450px 0px']);
    });
  });

  it('leaves a loading panel alone and keeps the margin on its retry', async () => {
    vi.useFakeTimers();
    const { manager, loadPanel } = setup(['a', 'b'], async () => { throw new Error('offline'); });
    live()[0]!.fire();
    manager.updatePanelLookahead(true);
    expect(live()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5000);
    const retry = live().find((o) => (o.target as HTMLElement).dataset.panel === 'a');
    expect(retry?.options.scrollMargin).toBe('450px 0px');
    expect(loadPanel).toHaveBeenCalledTimes(1);
  });
});
