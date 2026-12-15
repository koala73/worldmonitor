import { afterEach, describe, expect, it, vi } from 'vitest';

const {
  trackAnalystEntryClick,
  completeEntry,
  overlayOpenCancelable,
  overlayClose,
  overlaySubscribe,
  emitOverlayTop,
  overlaySubscribers,
  cancelHandle,
} = vi.hoisted(() => {
  const cancelHandle = vi.fn();
  const overlaySubscribers = new Set<(top: string | null) => void>();
  const overlaySubscribe = vi.fn((listener: (top: string | null) => void) => {
    overlaySubscribers.add(listener);
    return () => {
      overlaySubscribers.delete(listener);
    };
  });
  const completeEntry = vi.fn();
  return {
    completeEntry,
    trackAnalystEntryClick: vi.fn(() => completeEntry),
    cancelHandle,
    overlayOpenCancelable: vi.fn((_name: string, _onClose: (origin: string) => void) => ({ cancel: cancelHandle })),
    overlayClose: vi.fn(),
    overlaySubscribe,
    overlaySubscribers,
    emitOverlayTop: (top: string | null) => {
      for (const listener of [...overlaySubscribers]) listener(top);
    },
  };
});

vi.mock('@/services/analytics', () => ({
  ANALYTICS_OPT_IN_EVENT: 'wm:analytics-opt-in',
  trackAnalystEntryClick,
}));

vi.mock('@/utils/overlay-history', () => ({
  overlayHistory: {
    openCancelable: overlayOpenCancelable,
    close: overlayClose,
    subscribe: overlaySubscribe,
  },
}));

const { AnalystFloatingHud } = await import('@/components/AnalystFloatingHud');
const { SearchSelectionDispatcher } = await import('@/app/search-selection-dispatcher');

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
    setEntrySurface: vi.fn(),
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
    completeEntry.mockClear();
    overlayOpenCancelable.mockClear();
    overlayClose.mockClear();
    overlaySubscribe.mockClear();
    overlaySubscribers.clear();
    cancelHandle.mockClear();
  });

  it('only reports a visible launcher and rechecks when playback or TV mode ends', async () => {
    const surfaces: Array<string | null> = [];
    const hud = new AnalystFloatingHud({
      getVariant: () => 'full',
      getActiveSourceCount: () => 0,
      isPro: () => false,
      getTier: () => 'anonymous',
      resolvePanel: async () => null,
      onLauncherAvailabilityChange: () => surfaces.push(hud.getLauncherSurface()),
    });
    const launcher = hud.getDockElement();
    document.body.append(launcher);
    try {
      expect(hud.getLauncherSurface()).toBe('floating-hud');
      // Simulate the CSS renderer's response to the mode attributes.
      launcher.style.display = 'none';
      document.body.classList.add('playback-mode');
      await vi.waitFor(() => expect(surfaces).toEqual([null]));
      document.documentElement.setAttribute('data-tv-mode', 'true');
      document.body.classList.remove('playback-mode');
      expect(hud.getLauncherSurface()).toBeNull();
      await vi.waitFor(() => expect(surfaces.length).toBeGreaterThan(1));
      expect(surfaces[surfaces.length - 1]).toBeNull();
      launcher.style.display = '';
      document.documentElement.removeAttribute('data-tv-mode');
      await vi.waitFor(() => expect(surfaces[surfaces.length - 1]).toBe('floating-hud'));
      window.dispatchEvent(new Event('wm:analytics-opt-in'));
      expect(surfaces.slice(-2)).toEqual(['floating-hud', 'floating-hud']);
    } finally {
      document.documentElement.removeAttribute('data-tv-mode');
      hud.destroy();
    }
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

    // Simplified dock removes auto-sending preset chips and the ambiguous panel-count badge.
    expect(hud.getDockElement().querySelectorAll('.analyst-hud-chip')).toHaveLength(0);
    expect(hud.getDockElement().querySelector('.analyst-hud-count')).toBeNull();
    expect(hud.getWindowElement().querySelector('.analyst-floating-status')?.textContent).toBe('PRO');
    expect(hud.getMobileStripElement().querySelector('.analyst-mobile-strip-kicker')?.textContent).toBe('WM ANALYST \u00B7 PRO');

    hud.getDockElement().querySelector<HTMLButtonElement>('.analyst-hud-open')!.click();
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
    expect(hud.getWindowElement().querySelector<HTMLElement>('.analyst-floating-intent')?.hidden).toBe(true);
    expect(trackAnalystEntryClick).toHaveBeenCalledWith({
      surface: 'floating-hud',
      angle: 'open',
      tier: 'free',
    });

    expect(completeEntry).toHaveBeenCalledTimes(1);
    expect(completeEntry).toHaveBeenCalledWith('succeeded');
    expect(handle.setEntrySurface).toHaveBeenLastCalledWith('floating-hud');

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
    expect(handle.setEntrySurface).toHaveBeenLastCalledWith('grid');
    expect(Array.from(grid.children)).toEqual([before, panelEl, after]);

    hud.destroy();
  });

  it('opens cleanly for Pro subscribers without spending tokens on dock click, and still supports programmatic queries', async () => {
    const { handle } = makeGridWithAnalystPanel();
    const hud = new AnalystFloatingHud({
      getVariant: () => 'finance',
      isPro: () => true,
      getTier: () => 'pro',
      resolvePanel: async () => handle,
    });
    document.body.append(hud.getMobileStripElement(), hud.getDockElement(), hud.getWindowElement());

    expect(hud.getWindowElement().querySelector('.analyst-floating-status')?.textContent).toBe('LIVE');
    expect(hud.getMobileStripElement().querySelector('.analyst-mobile-strip-kicker')?.textContent).toBe('WM ANALYST \u00B7 LIVE');

    hud.getDockElement().querySelector<HTMLButtonElement>('.analyst-hud-open')!.click();
    await vi.waitFor(() => {
      expect(handle.focusInput).toHaveBeenCalledTimes(1);
    });
    expect(handle.submitBriefQuery).not.toHaveBeenCalled();

    // Programmatic callers supplying an explicit query still submit it for Pro subscribers.
    await hud.open({
      surface: 'floating-hud',
      angle: 'macro',
      angleLabel: 'Macro',
      query: 'Summarize macro stress today',
    });
    expect(handle.submitBriefQuery).toHaveBeenCalledTimes(1);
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

      const mobileTrigger = hud.getMobileStripElement().querySelector<HTMLButtonElement>('.analyst-mobile-strip-btn')!;
      mobileTrigger.click();
      await vi.waitFor(() => {
        expect(hud.getWindowElement().contains(panelEl)).toBe(true);
      });

      expect(overlayOpenCancelable).toHaveBeenCalledTimes(1);
      expect(hud.getWindowElement().getAttribute('aria-modal')).toBe('true');

      // Mobile Back (origin === 'history') restores focus to the trigger without calling overlayHistory.close.
      const historyCloseCallback = overlayOpenCancelable.mock.calls[0]?.[1];
      historyCloseCallback?.('history');
      expect(hud.getIsOpen()).toBe(false);
      expect(document.activeElement).toBe(mobileTrigger);
      expect(overlayClose).not.toHaveBeenCalled();

      // Re-open, then verify destroy() restores the panel cleanly to its grid slot and cancels history handle.
      mobileTrigger.click();
      await vi.waitFor(() => {
        expect(hud.getWindowElement().contains(panelEl)).toBe(true);
      });
      hud.destroy();
      expect(cancelHandle).toHaveBeenCalledTimes(2);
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

  it('reports the newly mounted launcher surface on breakpoint changes while closed', () => {
    const originalMatchMedia = window.matchMedia;
    let mobile = false;
    const media = new EventTarget();
    Object.defineProperty(media, 'matches', { get: () => mobile });
    window.matchMedia = vi.fn().mockReturnValue(media);
    const onLauncherAvailabilityChange = vi.fn();
    const hud = new AnalystFloatingHud({
      getVariant: () => 'full',
      isPro: () => false,
      getTier: () => 'free',
      resolvePanel: async () => null,
      onLauncherAvailabilityChange,
    });

    try {
      document.body.append(hud.getDockElement(), hud.getMobileStripElement());
      expect(hud.getLauncherSurface()).toBe('floating-hud');
      mobile = true;
      media.dispatchEvent(new Event('change'));
      expect(hud.getIsOpen()).toBe(false);
      expect(onLauncherAvailabilityChange).toHaveBeenCalledTimes(1);
      expect(hud.getLauncherSurface()).toBe('mobile-strip');
      hud.destroy();
      media.dispatchEvent(new Event('change'));
      expect(onLauncherAvailabilityChange).toHaveBeenCalledTimes(1);
    } finally {
      hud.destroy();
      window.matchMedia = originalMatchMedia;
    }
  });

  it('completes cancelled opens before their resolver settles', async () => {
    const { handle } = makeGridWithAnalystPanel();
    const resolvers: Array<(panel: typeof handle) => void> = [];
    const hud = new AnalystFloatingHud({
      getVariant: () => 'full',
      isPro: () => false,
      getTier: () => 'free',
      resolvePanel: () => new Promise((resolve) => resolvers.push(resolve)),
    });
    document.body.append(hud.getDockElement(), hud.getWindowElement());

    const first = hud.open({ surface: 'floating-hud' });
    hud.close();
    expect(completeEntry.mock.calls).toEqual([['cancelled']]);

    const second = hud.open({ surface: 'mobile-strip' });
    const third = hud.open({ surface: 'command-palette' });
    expect(completeEntry.mock.calls).toEqual([['cancelled'], ['cancelled']]);
    hud.destroy();
    expect(completeEntry.mock.calls).toEqual([['cancelled'], ['cancelled'], ['cancelled']]);

    for (const resolve of resolvers) resolve(handle);
    await expect(Promise.all([first, second, third])).resolves.toEqual([false, false, false]);
    expect(completeEntry).toHaveBeenCalledTimes(3);
  });

  it('syncs aria-modal, focus trap, and overlayHistory when crossing 768px while open, and follows moved dock markers', async () => {
    const originalMatchMedia = window.matchMedia;
    let mobileMatches = false;
    const listeners = new Set<() => void>();
    const mql = {
      get matches() {
        return mobileMatches;
      },
      addEventListener: (_event: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_event: string, listener: () => void) => listeners.delete(listener),
    };
    window.matchMedia = vi.fn().mockReturnValue(mql) as unknown as typeof window.matchMedia;

    try {
      const { grid, panelEl, handle } = makeGridWithAnalystPanel();
      const bottomGrid = document.createElement('div');
      bottomGrid.id = 'mapBottomGrid';
      bottomGrid.appendChild(panelEl);
      document.body.appendChild(bottomGrid);

      const hud = new AnalystFloatingHud({
        getVariant: () => 'full',
        getActiveSourceCount: () => 12,
        isPro: () => false,
        getTier: () => 'free',
        resolvePanel: async () => handle,
      });
      document.body.append(hud.getDockElement(), hud.getBackdropElement(), hud.getWindowElement());

      // Open on desktop: non-modal, no phone history entry.
      hud.getDockElement().querySelector<HTMLButtonElement>('.analyst-hud-open')!.click();
      await vi.waitFor(() => {
        expect(hud.getWindowElement().contains(panelEl)).toBe(true);
      });
      expect(hud.getWindowElement().getAttribute('aria-modal')).toBe('false');
      expect(overlayOpenCancelable).not.toHaveBeenCalled();

      // Simulate ultrawide -> narrow zone collapse moving dock marker from mapBottomGrid to panelsGrid.
      const movedMarkers = bottomGrid.querySelectorAll<HTMLElement>('.panel, [data-analyst-dock-marker="true"]');
      expect(movedMarkers).toHaveLength(1);
      grid.appendChild(movedMarkers[0]!);

      // Narrow across 768px while an external stacked modal owns focus: must NOT steal focus from it.
      const stackedModal = document.createElement('div');
      stackedModal.setAttribute('aria-modal', 'true');
      const modalInput = document.createElement('button');
      modalInput.type = 'button';
      modalInput.textContent = 'Modal action';
      stackedModal.appendChild(modalInput);
      document.body.appendChild(stackedModal);
      modalInput.focus();
      expect(document.activeElement).toBe(modalInput);

      mobileMatches = true;
      for (const listener of listeners) listener();
      expect(hud.getWindowElement().getAttribute('aria-modal')).toBe('true');
      expect(overlayOpenCancelable).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(modalInput);

      // Once the external modal closes and focus shifts, the deferred mobile trap activates inside Analyst.
      stackedModal.remove();
      document.body.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      expect(hud.getWindowElement().contains(document.activeElement)).toBe(true);

      // Widen back across 768px while open: leaves modal sheet + cancels/closes overlayHistory.
      mobileMatches = false;
      for (const listener of listeners) listener();
      expect(hud.getWindowElement().getAttribute('aria-modal')).toBe('false');
      expect(cancelHandle).toHaveBeenCalledTimes(1);
      expect(overlayClose).toHaveBeenCalledWith('analyst');

      // Closing restores chat-analyst into panelsGrid where the marker moved, not the old hidden mapBottomGrid.
      hud.close('control');
      expect(grid.contains(panelEl)).toBe(true);
      expect(bottomGrid.contains(panelEl)).toBe(false);

      hud.destroy();
      expect(listeners.size).toBe(0);
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it('preserves external-modal focus when async panel loading completes for both free and Pro visitors', async () => {
    for (const isPro of [false, true]) {
      document.body.replaceChildren();
      const { panelEl, handle } = makeGridWithAnalystPanel();
      let resolvePanel!: (value: typeof handle) => void;
      const hud = new AnalystFloatingHud({
        getVariant: () => 'full',
        getActiveSourceCount: () => 8,
        isPro: () => isPro,
        getTier: () => (isPro ? 'pro' : 'free'),
        resolvePanel: () => new Promise((resolve) => { resolvePanel = resolve; }),
      });
      document.body.append(hud.getDockElement(), hud.getBackdropElement(), hud.getWindowElement());

      const openPromise = hud.open({ surface: 'floating-hud', angle: 'open' });

      // Another modal opens while chat-analyst is still loading and owns keyboard focus.
      const stackedModal = document.createElement('div');
      stackedModal.setAttribute('aria-modal', 'true');
      const modalButton = document.createElement('button');
      modalButton.type = 'button';
      modalButton.textContent = 'External dialog action';
      stackedModal.appendChild(modalButton);
      document.body.appendChild(stackedModal);
      modalButton.focus();
      expect(document.activeElement).toBe(modalButton);

      resolvePanel(handle);
      expect(await openPromise).toBe(true);
      expect(hud.getWindowElement().contains(panelEl)).toBe(true);
      expect(document.activeElement).toBe(modalButton);
      expect(handle.focusInput).not.toHaveBeenCalled();

      hud.destroy();
    }
  });

  it('reports Analyst presentation failure and AbortSignal cancellation to programmatic SearchSelectionDispatcher callers', async () => {
    const createDispatcher = () => new SearchSelectionDispatcher({
      ctx: {
        panelSettings: { 'chat-analyst': { name: 'WM Analyst', enabled: true, priority: 1 } },
        mapLayers: {},
      } as never,
      getVariant: () => 'full',
      hasPremiumAccess: () => false,
      openCountryBriefByCode: () => false,
      enablePanel: () => true,
      trackSearchResultSelected: () => {},
      trackCountrySelected: () => {},
      runWithAgentAnalyticsSuppressed: (cb) => cb(),
      suppressNextAgentPanelView: () => {},
      resolveExecutableNewsPanel: () => null,
      openArticle: () => false,
      saveToStorage: () => {},
      setTheme: () => {},
      openExternalLink: () => {},
      setTimeout: (cb, ms) => globalThis.setTimeout(cb, ms),
      clearTimeout: (timer) => globalThis.clearTimeout(timer),
    });

    const match = {
      kind: 'command' as const,
      score: 100,
      title: 'WM Analyst',
      subtitle: 'Panel',
      command: {
        id: 'panel:chat-analyst',
        label: 'WM Analyst',
        category: 'panels' as const,
        icon: '',
        keywords: ['analyst'],
      },
    };

    // 1. Failure path: resolvePanel returns null -> programmatic caller gets false.
    const failingHud = new AnalystFloatingHud({
      getVariant: () => 'full',
      getActiveSourceCount: () => 10,
      isPro: () => false,
      getTier: () => 'free',
      resolvePanel: async () => null,
    });
    document.body.append(failingHud.getDockElement(), failingHud.getWindowElement());
    const failListener = (event: Event) => {
      event.preventDefault();
      const detail = (event as CustomEvent<{ surface?: 'command-palette'; presentation?: Promise<boolean> }>).detail;
      detail.presentation = failingHud.open({ surface: detail.surface ?? 'command-palette', angle: 'open' });
    };
    window.addEventListener('wm:open-analyst', failListener);
    const dispatcher = createDispatcher();
    try {
      expect(await dispatcher.selectProgrammaticMatch(match)).toBe(false);
      expect(completeEntry).toHaveBeenLastCalledWith('failed');
    } finally {
      window.removeEventListener('wm:open-analyst', failListener);
      failingHud.destroy();
    }

    // 2. Abort path: AbortSignal cancels while resolvePanel is pending -> cancels & closes the owned HUD opening without docking later.
    let resolveSlow!: (value: ReturnType<typeof makeGridWithAnalystPanel>['handle'] | null) => void;
    const { panelEl: slowPanelEl, handle } = makeGridWithAnalystPanel();
    const slowHud = new AnalystFloatingHud({
      getVariant: () => 'full',
      getActiveSourceCount: () => 10,
      isPro: () => false,
      getTier: () => 'free',
      resolvePanel: () => new Promise((resolve) => { resolveSlow = resolve; }),
    });
    document.body.append(slowHud.getDockElement(), slowHud.getWindowElement());
    const slowListener = (event: Event) => {
      event.preventDefault();
      const detail = (event as CustomEvent<{
        surface?: 'command-palette';
        signal?: AbortSignal;
        presentation?: Promise<boolean>;
      }>).detail;
      detail.presentation = slowHud.open({
        surface: detail.surface ?? 'command-palette',
        angle: 'open',
        signal: detail.signal,
      });
    };
    window.addEventListener('wm:open-analyst', slowListener);
    const abortController = new AbortController();
    try {
      const pending = dispatcher.selectProgrammaticMatch(match, () => match, abortController.signal);
      expect(slowHud.getIsOpen()).toBe(true);
      abortController.abort(new DOMException('Cancelled', 'AbortError'));
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      expect(slowHud.getIsOpen()).toBe(false);
      resolveSlow(handle);
      await Promise.resolve();
      expect(completeEntry).toHaveBeenLastCalledWith('cancelled');
      expect(slowHud.getIsOpen()).toBe(false);
      expect(slowHud.getWindowElement().contains(slowPanelEl)).toBe(false);
    } finally {
      window.removeEventListener('wm:open-analyst', slowListener);
      slowHud.destroy();
    }

    // 3. Success path + fallback pre-open focus capture when no triggerEl is supplied.
    const { handle: okHandle } = makeGridWithAnalystPanel();
    const preOpenControl = document.createElement('button');
    preOpenControl.type = 'button';
    preOpenControl.textContent = 'Dashboard control';
    document.body.appendChild(preOpenControl);
    preOpenControl.focus();
    expect(document.activeElement).toBe(preOpenControl);

    const okHud = new AnalystFloatingHud({
      getVariant: () => 'full',
      getActiveSourceCount: () => 10,
      isPro: () => false,
      getTier: () => 'free',
      resolvePanel: async () => okHandle,
    });
    document.body.append(okHud.getDockElement(), okHud.getWindowElement());
    const okListener = (event: Event) => {
      event.preventDefault();
      const detail = (event as CustomEvent<{
        surface?: 'command-palette';
        signal?: AbortSignal;
        presentation?: Promise<boolean>;
      }>).detail;
      detail.presentation = okHud.open({
        surface: detail.surface ?? 'command-palette',
        angle: 'open',
        signal: detail.signal,
      });
    };
    window.addEventListener('wm:open-analyst', okListener);
    try {
      expect(await dispatcher.selectProgrammaticMatch(match)).toBe(true);
      okHud.close('control');
      expect(document.activeElement).toBe(preOpenControl);
    } finally {
      window.removeEventListener('wm:open-analyst', okListener);
      okHud.destroy();
      dispatcher.destroy();
    }
  });

  it('parks the desktop floating window to the opposite side when open_panel targets a covered column and restores on Undo', async () => {
    const originalInnerWidth = window.innerWidth;
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true });
    window.matchMedia = vi.fn().mockReturnValue({ matches: false }) as unknown as typeof window.matchMedia;
    try {
      const { handle } = makeGridWithAnalystPanel();
      const hud = new AnalystFloatingHud({
        getVariant: () => 'full',
        isPro: () => true,
        getTier: () => 'pro',
        resolvePanel: async () => handle,
      });
      document.body.append(hud.getDockElement(), hud.getWindowElement());
      await hud.open({ surface: 'floating-hud', angle: 'open' });

      const winEl = hud.getWindowElement();
      vi.spyOn(winEl, 'getBoundingClientRect').mockReturnValue(new DOMRect(980, 260, 440, 560));

      const rightPanel = document.createElement('div');
      vi.spyOn(rightPanel, 'getBoundingClientRect').mockReturnValue(new DOMRect(980, 320, 420, 360));
      document.body.appendChild(rightPanel);

      const revealed = hud.revealActionTarget(rightPanel, 'panel');
      expect(revealed).not.toBeNull();
      expect(revealed?.peeked).toBe(false);
      expect(winEl.classList.contains('is-parked-left')).toBe(true);
      expect(winEl.classList.contains('is-parked-right')).toBe(false);

      // Targeting a left-column panel shifts the window back to the right side.
      const leftPanel = document.createElement('div');
      vi.spyOn(leftPanel, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 320, 420, 360));
      document.body.appendChild(leftPanel);
      const leftReveal = hud.revealActionTarget(leftPanel, 'panel');
      expect(winEl.classList.contains('is-parked-right')).toBe(true);
      expect(winEl.classList.contains('is-parked-left')).toBe(false);

      // Undoing the first reveal keeps the left-column target unobstructed.
      revealed?.restore();
      expect(winEl.classList.contains('is-parked-right')).toBe(true);

      // Undoing the last live reveal returns to the original default placement.
      leftReveal?.restore();
      expect(winEl.classList.contains('is-parked-left')).toBe(false);
      expect(winEl.classList.contains('is-parked-right')).toBe(false);

      hud.destroy();
    } finally {
      Object.defineProperty(window, 'innerWidth', { value: originalInnerWidth, configurable: true });
      window.matchMedia = originalMatchMedia;
    }
  });

  it('shrinks the mobile sheet to a peek state for map/panel actions, exposes Expand, and keeps the sheet alive across Settings handoff', async () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockReturnValue({ matches: true }) as unknown as typeof window.matchMedia;
    try {
      const { handle } = makeGridWithAnalystPanel();
      const hud = new AnalystFloatingHud({
        getVariant: () => 'full',
        isPro: () => true,
        getTier: () => 'pro',
        resolvePanel: async () => handle,
      });
      document.body.append(hud.getMobileStripElement(), hud.getBackdropElement(), hud.getWindowElement());
      await hud.open({ surface: 'mobile-strip', angle: 'open' });

      const winEl = hud.getWindowElement();
      const backdropEl = hud.getBackdropElement();

      const revealed = hud.revealActionTarget(null, 'map');
      expect(revealed?.peeked).toBe(true);
      expect(winEl.classList.contains('is-action-peek')).toBe(true);
      expect(backdropEl.classList.contains('is-action-peek')).toBe(true);

      const expandBtn = winEl.querySelector<HTMLButtonElement>('.analyst-floating-expand');
      expect(expandBtn).not.toBeNull();
      expect(expandBtn?.hidden).toBe(false);

      expandBtn!.click();
      expect(winEl.classList.contains('is-action-peek')).toBe(false);
      expect(backdropEl.classList.contains('is-action-peek')).toBe(false);
      expect(expandBtn?.hidden).toBe(true);

      // Opening Settings from a mobile handoff suspends the focus trap without closing the sheet.
      const settingsModal = document.createElement('div');
      settingsModal.setAttribute('aria-modal', 'true');
      const settingsBtn = document.createElement('button');
      settingsBtn.type = 'button';
      settingsModal.appendChild(settingsBtn);
      hud.suspendMobileFocusTrap();
      document.body.appendChild(settingsModal);
      settingsBtn.focus();
      expect(hud.getIsOpen()).toBe(true);
      expect(document.activeElement).toBe(settingsBtn);

      // Closing Settings restores focus and re-arms the mobile sheet without reopening it.
      settingsModal.remove();
      document.body.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      expect(hud.getIsOpen()).toBe(true);
      expect(winEl.contains(document.activeElement)).toBe(true);

      hud.destroy();
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it('re-arms the suspended mobile focus trap via overlayHistory without focusin, preserves active focus inside window, and suppresses modal trap during peek', async () => {
    const originalMatchMedia = window.matchMedia;
    let mobileMatches = true;
    const listeners = new Set<() => void>();
    const mql = {
      get matches() {
        return mobileMatches;
      },
      addEventListener: (_event: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_event: string, listener: () => void) => listeners.delete(listener),
    };
    window.matchMedia = vi.fn().mockReturnValue(mql) as unknown as typeof window.matchMedia;

    try {
      const { panelEl, handle } = makeGridWithAnalystPanel();
      const inputBtn = document.createElement('button');
      inputBtn.type = 'button';
      inputBtn.textContent = 'Composer button';
      panelEl.appendChild(inputBtn);

      const hud = new AnalystFloatingHud({
        getVariant: () => 'full',
        isPro: () => true,
        getTier: () => 'pro',
        resolvePanel: async () => handle,
      });
      document.body.append(hud.getMobileStripElement(), hud.getBackdropElement(), hud.getWindowElement());
      await hud.open({ surface: 'mobile-strip', angle: 'open' });

      const winEl = hud.getWindowElement();
      expect(winEl.getAttribute('aria-modal')).toBe('true');

      // 1. Entering peek drops aria-modal to false and prevents viewport sync from re-trapping focus.
      const revealed = hud.revealActionTarget(null, 'map');
      expect(revealed?.peeked).toBe(true);
      expect(winEl.getAttribute('aria-modal')).toBe('false');

      const externalBtn = document.createElement('button');
      externalBtn.type = 'button';
      document.body.appendChild(externalBtn);
      externalBtn.focus();
      expect(document.activeElement).toBe(externalBtn);

      // Firing a mobile viewport sync while peeked must NOT steal focus back into the sheet.
      mobileMatches = true;
      for (const listener of listeners) listener();
      expect(winEl.getAttribute('aria-modal')).toBe('false');
      expect(document.activeElement).toBe(externalBtn);

      // Expanding exits peek and restores aria-modal="true" + focus trap.
      winEl.querySelector<HTMLButtonElement>('.analyst-floating-expand')!.click();
      expect(winEl.getAttribute('aria-modal')).toBe('true');

      // 2. Suspend trap for Settings, close Settings without firing focusin, and rely on overlayHistory top returning to 'analyst'.
      const settingsModal = document.createElement('div');
      settingsModal.setAttribute('aria-modal', 'true');
      const settingsBtn = document.createElement('button');
      settingsBtn.type = 'button';
      settingsModal.appendChild(settingsBtn);
      hud.suspendMobileFocusTrap();
      document.body.appendChild(settingsModal);
      settingsBtn.focus();

      settingsModal.remove();
      // Place focus on an existing button inside winEl before overlayHistory notifies to verify initialFocus preserves it.
      inputBtn.focus();
      expect(document.activeElement).toBe(inputBtn);
      emitOverlayTop('analyst');
      await Promise.resolve();
      expect(document.activeElement).toBe(inputBtn);

      // Verify focus trap is actually active again (Tab wraps inside winEl).
      expect(winEl.contains(document.activeElement)).toBe(true);

      // Repeat with focus on document.body (detached trigger, no focusin) -> trap moves focus back into winEl.
      hud.suspendMobileFocusTrap();
      document.body.appendChild(settingsModal);
      settingsBtn.focus();
      settingsModal.remove();
      emitOverlayTop('analyst');
      await Promise.resolve();
      expect(winEl.contains(document.activeElement)).toBe(true);

      expect(overlaySubscribers.size).toBe(1);
      hud.destroy();
      expect(overlaySubscribers.size).toBe(0);
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it('returns the mobile sheet to full size when two reveals are undone in either order', async () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockReturnValue({ matches: true }) as unknown as typeof window.matchMedia;
    try {
      const { handle } = makeGridWithAnalystPanel();
      const hud = new AnalystFloatingHud({
        getVariant: () => 'full',
        isPro: () => true,
        getTier: () => 'pro',
        resolvePanel: async () => handle,
      });
      document.body.append(hud.getMobileStripElement(), hud.getBackdropElement(), hud.getWindowElement());
      await hud.open({ surface: 'mobile-strip', angle: 'open' });
      const winEl = hud.getWindowElement();

      // One reply: open_panel then set_view. User clicks the Undo chips top to bottom.
      const panelReveal = hud.revealActionTarget(document.createElement('div'), 'panel');
      const mapReveal = hud.revealActionTarget(null, 'map');
      panelReveal?.restore();
      expect(winEl.classList.contains('is-action-peek')).toBe(true);
      mapReveal?.restore();
      expect(winEl.classList.contains('is-action-peek')).toBe(false);
      expect(winEl.getAttribute('aria-modal')).toBe('true');

      // Bottom to top ends in the same place.
      const a = hud.revealActionTarget(document.createElement('div'), 'panel');
      const b = hud.revealActionTarget(null, 'map');
      b?.restore();
      expect(winEl.classList.contains('is-action-peek')).toBe(true);
      a?.restore();
      expect(winEl.classList.contains('is-action-peek')).toBe(false);
      expect(winEl.getAttribute('aria-modal')).toBe('true');

      hud.destroy();
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it('activates desktop action-peek when a wide target still overlaps >25% on either side and clears it on restore', async () => {
    const originalInnerWidth = window.innerWidth;
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'innerWidth', { value: 1024, configurable: true });
    window.matchMedia = vi.fn().mockReturnValue({ matches: false }) as unknown as typeof window.matchMedia;
    try {
      const { handle } = makeGridWithAnalystPanel();
      const hud = new AnalystFloatingHud({
        getVariant: () => 'full',
        isPro: () => true,
        getTier: () => 'pro',
        resolvePanel: async () => handle,
      });
      document.body.append(hud.getDockElement(), hud.getWindowElement());
      await hud.open({ surface: 'floating-hud', angle: 'open' });

      const winEl = hud.getWindowElement();
      vi.spyOn(winEl, 'getBoundingClientRect').mockReturnValue(new DOMRect(564, 240, 440, 560));

      // Wide panel spanning almost the entire 1024px viewport overlaps >25% on both left and right.
      const widePanel = document.createElement('div');
      vi.spyOn(widePanel, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 260, 944, 400));
      document.body.appendChild(widePanel);

      const revealed = hud.revealActionTarget(widePanel, 'panel');
      expect(revealed?.peeked).toBe(true);
      expect(winEl.classList.contains('is-action-peek')).toBe(true);
      expect(winEl.querySelector<HTMLButtonElement>('.analyst-floating-expand')?.hidden).toBe(false);

      revealed?.restore();
      expect(winEl.classList.contains('is-action-peek')).toBe(false);
      expect(winEl.querySelector<HTMLButtonElement>('.analyst-floating-expand')?.hidden).toBe(true);

      // A restore callback from a closed session must not overwrite a reopened session's placement.
      const firstReveal = hud.revealActionTarget(widePanel, 'panel');
      expect(winEl.classList.contains('is-action-peek')).toBe(true);
      hud.close('control');
      await hud.open({ surface: 'floating-hud', angle: 'open' });
      hud.revealActionTarget(widePanel, 'panel');
      expect(winEl.classList.contains('is-action-peek')).toBe(true);
      firstReveal?.restore();
      expect(winEl.classList.contains('is-action-peek')).toBe(true);

      hud.destroy();
    } finally {
      Object.defineProperty(window, 'innerWidth', { value: originalInnerWidth, configurable: true });
      window.matchMedia = originalMatchMedia;
    }
  });
});
