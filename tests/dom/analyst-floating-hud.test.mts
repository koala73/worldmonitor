import { afterEach, describe, expect, it, vi } from 'vitest';

const { trackAnalystEntryClick, overlayOpen, overlayClose } = vi.hoisted(() => ({
  trackAnalystEntryClick: vi.fn(),
  overlayOpen: vi.fn(),
  overlayClose: vi.fn(),
}));

vi.mock('@/services/analytics', () => ({
  trackAnalystEntryClick,
}));

vi.mock('@/utils/overlay-history', () => ({
  overlayHistory: {
    open: overlayOpen,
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
    sessionStorage.clear();
    trackAnalystEntryClick.mockClear();
    overlayOpen.mockClear();
    overlayClose.mockClear();
  });

  it('docks the panel in place for free visitors without submitting a query, then restores it to its exact grid slot on Escape', async () => {
    const { grid, before, panelEl, after, handle } = makeGridWithAnalystPanel();
    const hud = new AnalystFloatingHud({
      getVariant: () => 'full',
      getActiveSourceCount: () => 14,
      isPro: () => false,
      getTier: () => 'free',
      resolvePanel: async () => handle,
    });
    document.body.append(
      hud.getMobileStripElement(),
      hud.getDockElement(),
      hud.getBackdropElement(),
      hud.getWindowElement(),
    );

    const chips = hud.getDockElement().querySelectorAll<HTMLButtonElement>('.analyst-hud-chip');
    expect(chips).toHaveLength(3);
    expect(hud.getDockElement().querySelector('.analyst-hud-count')?.textContent).toBe('14 live');

    chips[0]!.click();
    await vi.waitFor(() => {
      expect(hud.getWindowElement().contains(panelEl)).toBe(true);
    });

    expect(hud.getWindowElement().hidden).toBe(false);
    expect(panelEl.classList.contains('analyst-panel-docked')).toBe(true);
    expect(panelEl.classList.contains('hidden')).toBe(false);
    expect(handle.submitBriefQuery).not.toHaveBeenCalled();
    expect(hud.getWindowElement().querySelector<HTMLElement>('.analyst-floating-intent')?.hidden).toBe(false);
    expect(hud.getWindowElement().querySelector('.analyst-floating-intent')?.textContent).toContain('Situation');
    expect(trackAnalystEntryClick).toHaveBeenCalledWith({
      surface: 'floating-hud',
      angle: 'situation',
      tier: 'free',
    });

    // Escape closes the floating window and puts the panel back between live-news and markets.
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

    expect(hud.getWindowElement().hidden).toBe(true);
    expect(panelEl.classList.contains('analyst-panel-docked')).toBe(false);
    expect(panelEl.classList.contains('hidden')).toBe(true);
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
    expect(trackAnalystEntryClick).toHaveBeenCalledWith({
      surface: 'floating-hud',
      angle: 'macro',
      tier: 'pro',
    });

    hud.destroy();
  });

  it('supports tucking and expanding the HUD and cancels docking if closed mid-load', async () => {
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

    // Start opening, then close before lazy panel finishes loading.
    hud.getDockElement().querySelector<HTMLButtonElement>('.analyst-hud-open')!.click();
    expect(hud.getIsOpen()).toBe(true);
    hud.close('control');
    finishResolve(handle);
    await Promise.resolve();

    expect(hud.getIsOpen()).toBe(false);
    expect(hud.getWindowElement().contains(panelEl)).toBe(false);

    // Tuck & expand cycle persists to sessionStorage.
    hud.getDockElement().querySelector<HTMLButtonElement>('.analyst-hud-tuck')!.click();
    expect(hud.getDockElement().classList.contains('is-tucked')).toBe(true);
    expect(sessionStorage.getItem('wm-analyst-hud-tucked')).toBe('1');

    hud.getDockElement().querySelector<HTMLButtonElement>('.analyst-hud-id')!.click();
    expect(hud.getDockElement().classList.contains('is-tucked')).toBe(false);
    expect(sessionStorage.getItem('wm-analyst-hud-tucked')).toBeNull();

    hud.destroy();
  });
});
