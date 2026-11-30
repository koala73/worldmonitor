import { afterEach, describe, expect, it, vi } from 'vitest';

const { trackAnalystEntryClick, overlayOpenCancelable, overlayClose, cancelHandle } = vi.hoisted(() => {
  const cancelHandle = vi.fn();
  return {
    trackAnalystEntryClick: vi.fn(),
    cancelHandle,
    overlayOpenCancelable: vi.fn(() => ({ cancel: cancelHandle })),
    overlayClose: vi.fn(),
  };
});

vi.mock('@/services/analytics', () => ({
  trackAnalystEntryClick,
}));

vi.mock('@/utils/overlay-history', () => ({
  overlayHistory: {
    openCancelable: overlayOpenCancelable,
    close: overlayClose,
  },
}));

const { AnalystFloatingHud } = await import('@/components/AnalystFloatingHud');

function makeGridWithAnalystPanel() {
  const grid = document.createElement('div');
  grid.id = 'panelsGrid';
  const before = document.createElement('div');
  before.dataset.panel = 'live-news';
  const panelEl = document.createElement('div');
  panelEl.className = 'panel hidden';
  panelEl.dataset.panel = 'chat-analyst';
  const after = document.createElement('div');
  after.dataset.panel = 'markets';
  grid.append(before, panelEl, after);
  document.body.appendChild(grid);

  const handle = {
    getElement: () => panelEl,
    show: vi.fn(),
    focusInput: vi.fn(),
    submitBriefQuery: vi.fn(),
  };

  return { grid, before, panelEl, after, handle };
}

describe('AnalystFloatingHud (Mode 2 in-place window)', () => {
  afterEach(() => {
    document.body.replaceChildren();
    document.body.className = '';
    sessionStorage.clear();
    trackAnalystEntryClick.mockClear();
    overlayOpenCancelable.mockClear();
    overlayClose.mockClear();
    cancelHandle.mockClear();
  });

  it('declares blocking reload policy, docks in place for free visitors, preserves grid marker, and reconciles via onAfterRestore on Escape', async () => {
    const { grid, before, panelEl, after, handle } = makeGridWithAnalystPanel();
    const onAfterRestore = vi.fn((el: HTMLElement) => {
      el.classList.remove('hidden');
    });
    const hud = new AnalystFloatingHud({
      getVariant: () => 'full',
      getActiveSourceCount: () => 14,
      isPro: () => false,
      getTier: () => 'free',
      resolvePanel: async () => handle,
      onAfterRestore,
    });
    document.body.append(
      hud.getMobileStripElement(),
      hud.getDockElement(),
      hud.getBackdropElement(),
      hud.getWindowElement(),
    );

    expect(hud.getWindowElement().getAttribute('role')).toBe('dialog');
    expect(hud.getWindowElement().getAttribute('data-reload-policy')).toBe('blocking');

    const chips = hud.getDockElement().querySelectorAll<HTMLButtonElement>('.analyst-hud-chip');
    expect(chips).toHaveLength(3);
    expect(hud.getDockElement().querySelector('.analyst-hud-count')?.textContent).toBe('14 live');

    chips[0]!.click();
    await vi.waitFor(() => {
      expect(hud.getWindowElement().contains(panelEl)).toBe(true);
    });

    // Grid keeps a hidden marker with dataset.panel="chat-analyst" so panel ordering stays intact.
    const marker = hud.getDockedHomeMarker();
    expect(marker).not.toBeNull();
    expect(marker?.dataset.panel).toBe('chat-analyst');
    expect(Array.from(grid.children)).toEqual([before, marker, after]);

    expect(hud.getWindowElement().hidden).toBe(false);
    expect(panelEl.classList.contains('analyst-panel-docked')).toBe(true);
    expect(handle.submitBriefQuery).not.toHaveBeenCalled();
    expect(hud.getWindowElement().querySelector<HTMLElement>('.analyst-floating-intent')?.hidden).toBe(false);
    expect(trackAnalystEntryClick).toHaveBeenCalledWith({
      surface: 'floating-hud',
      angle: 'situation',
      tier: 'free',
    });

    // Stacked modal above floating window must swallow Escape without closing the analyst window.
    const stackedModal = document.createElement('div');
    stackedModal.setAttribute('aria-modal', 'true');
    document.body.appendChild(stackedModal);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(hud.getIsOpen()).toBe(true);
    stackedModal.remove();

    // With no stacked modal, Escape closes and runs onAfterRestore instead of re-adding stale .hidden.
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

    expect(hud.getWindowElement().hidden).toBe(true);
    expect(panelEl.classList.contains('analyst-panel-docked')).toBe(false);
    expect(panelEl.classList.contains('hidden')).toBe(false);
    expect(onAfterRestore).toHaveBeenCalledWith(panelEl);
    expect(Array.from(grid.children)).toEqual([before, panelEl, after]);

    hud.destroy();
  });

  it('submits the selected brief immediately for Pro subscribers and hides the free intent strip', async () => {
    const { handle } = makeGridWithAnalystPanel();
    const hud = new AnalystFloatingHud({
      getVariant: () => 'finance',
      getActiveSourceCount: () => 9,
      isPro: () => true,
      getTier: () => 'pro',
      resolvePanel: async () => handle,
    });
    document.body.append(hud.getDockElement(), hud.getWindowElement());

    const macroChip = hud.getDockElement().querySelector<HTMLButtonElement>('[data-analyst-angle="macro"]')!;
    macroChip.click();

    await vi.waitFor(() => {
      expect(handle.submitBriefQuery).toHaveBeenCalledTimes(1);
    });
    expect(handle.submitBriefQuery.mock.calls[0]?.[0]).toContain('macro');
    expect(hud.getWindowElement().querySelector<HTMLElement>('.analyst-floating-intent')?.hidden).toBe(true);
    expect(hud.getDockElement().classList.contains('is-pro')).toBe(true);

    hud.destroy();
  });

  it('uses cancelable overlayHistory on phones and restores a docked panel on destroy()', async () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockReturnValue({ matches: true }) as unknown as typeof window.matchMedia;
    try {
      const { grid, before, panelEl, after, handle } = makeGridWithAnalystPanel();
      const hud = new AnalystFloatingHud({
        getVariant: () => 'full',
        getActiveSourceCount: () => 12,
        isPro: () => false,
        getTier: () => 'anonymous',
        resolvePanel: async () => handle,
      });
      document.body.append(
        hud.getMobileStripElement(),
        hud.getBackdropElement(),
        hud.getWindowElement(),
      );

      hud.getMobileStripElement().querySelector<HTMLButtonElement>('.analyst-mobile-strip-btn')!.click();
      await vi.waitFor(() => {
        expect(hud.getWindowElement().contains(panelEl)).toBe(true);
      });

      expect(overlayOpenCancelable).toHaveBeenCalledTimes(1);
      expect(hud.getWindowElement().getAttribute('aria-modal')).toBe('true');

      // Destroying while docked restores the panel cleanly to its grid slot and cancels history handle.
      hud.destroy();
      expect(cancelHandle).toHaveBeenCalledTimes(1);
      expect(overlayClose).toHaveBeenCalledWith('analyst');
      expect(Array.from(grid.children)).toEqual([before, panelEl, after]);
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it('supports tucking/expanding and cancels docking if closed mid-load', async () => {
    const { panelEl, handle } = makeGridWithAnalystPanel();
    let finishResolve!: (value: typeof handle) => void;
    const hud = new AnalystFloatingHud({
      getVariant: () => 'full',
      getActiveSourceCount: () => 12,
      isPro: () => true,
      getTier: () => 'pro',
      resolvePanel: () => new Promise((resolve) => { finishResolve = resolve; }),
    });
    document.body.append(hud.getDockElement(), hud.getWindowElement());

    hud.getDockElement().querySelector<HTMLButtonElement>('.analyst-hud-open')!.click();
    expect(hud.getIsOpen()).toBe(true);
    hud.close('control');
    finishResolve(handle);
    await Promise.resolve();

    expect(hud.getIsOpen()).toBe(false);
    expect(hud.getWindowElement().contains(panelEl)).toBe(false);

    hud.getDockElement().querySelector<HTMLButtonElement>('.analyst-hud-tuck')!.click();
    expect(hud.getDockElement().classList.contains('is-tucked')).toBe(true);
    expect(sessionStorage.getItem('wm-analyst-hud-tucked')).toBe('1');

    hud.getDockElement().querySelector<HTMLButtonElement>('.analyst-hud-id')!.click();
    expect(hud.getDockElement().classList.contains('is-tucked')).toBe(false);
    expect(sessionStorage.getItem('wm-analyst-hud-tucked')).toBeNull();

    hud.destroy();
  });
});
