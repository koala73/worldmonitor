/**
 * PanelLayoutManager's side of WM Analyst dashboard actions (#11637): the
 * Settings/billing handoffs keep the mobile Analyst sheet open, a map action
 * on a phone expands a collapsed map and Undo puts it back, and leaving a
 * transient investigation restores the Analyst window placement.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const authUser = vi.hoisted(() => ({ current: { id: 'user_1' } as { id: string } | null }));
vi.mock('@/services/auth-state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/auth-state')>()),
  getAuthState: () => ({ user: authUser.current }),
}));

const discovery = vi.hoisted(() => ({
  snapshotReady: false,
  subscription: null as { status: 'active' | 'expired'; currentPeriodEnd: number } | null,
  track: vi.fn(),
}));
vi.mock('@/services/billing', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/billing')>()),
  getSubscription: () => discovery.subscription,
  hasSubscriptionSnapshotForUser: () => discovery.snapshotReady,
}));
vi.mock('@/services/entitlements', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/entitlements')>()),
  getEntitlementState: () => ({ planKey: 'free', validUntil: 0 }),
}));
vi.mock('@/services/analytics', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/analytics')>()),
  trackAnalystDiscoveryAvailable: discovery.track,
}));

import { initTestI18n } from './helpers/i18n.mts';
import { PanelLayoutManager } from '@/app/panel-layout';
import { loadFromStorage, saveToStorage } from '@/utils';

type Reveal = { peeked: boolean; sessionToken: number; restore: () => void } | null;

interface AnalystHooks {
  openSettingsFromAnalyst(section?: string): unknown;
  openBillingFromAnalyst(): unknown;
  revealMapForAnalystAction(): (() => void) | undefined;
  deliverPendingInvestigation(panel: unknown): void;
  exitInvestigationOverlay(): void;
  promoteInvestigationOverlayToPinned(pinnedInvestigationId?: string): void;
}

function makeHud(reveal: () => Reveal) {
  return {
    suspendMobileFocusTrap: vi.fn(),
    close: vi.fn(),
    revealActionTarget: vi.fn(reveal),
  };
}

function layoutWith(opts: { isMobile?: boolean; hud: ReturnType<typeof makeHud> }) {
  const layout = Object.create(PanelLayoutManager.prototype) as AnalystHooks;
  const unifiedSettings = { open: vi.fn(() => true), close: vi.fn() };
  Reflect.set(layout, 'ctx', {
    isDestroyed: false,
    isMobile: opts.isMobile ?? true,
    unifiedSettings,
    panels: {},
    panelSettings: {},
    activeInvestigationOverlayId: null,
  });
  Reflect.set(layout, 'analystFloatingHud', opts.hud);
  Reflect.set(layout, 'mobileMapCollapseBtn', null);
  Reflect.set(layout, 'investigationOverlaySnapshot', null);
  Reflect.set(layout, 'pendingInvestigationDelivery', null);
  Reflect.set(layout, 'restoreInvestigationReveal', null);
  Reflect.set(layout, 'applyPanelSettings', () => {});
  Reflect.set(layout, 'callbacks', { syncUrlStateNow: () => {} });
  return { layout, unifiedSettings };
}

function mountMap({ collapsed, mainScrollTop }: { collapsed: boolean; mainScrollTop: number }) {
  const main = document.createElement('div');
  main.id = 'main';
  let top = mainScrollTop;
  Object.defineProperty(main, 'scrollTop', { get: () => top, set: (v: number) => { top = v; }, configurable: true });
  main.scrollTo = ((o: ScrollToOptions) => { top = o.top ?? top; }) as typeof main.scrollTo;
  const mapSection = document.createElement('div');
  mapSection.id = 'mapSection';
  if (collapsed) mapSection.classList.add('collapsed');
  main.appendChild(mapSection);
  document.body.appendChild(main);
  saveToStorage('mobile-map-collapsed', collapsed);
  return { main, mapSection };
}

beforeAll(initTestI18n);

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
  authUser.current = { id: 'user_1' };
  discovery.snapshotReady = false;
  discovery.subscription = null;
  discovery.track.mockClear();
});

it('waits for confirmed billing and excludes lapsed or still-covered subscriptions from Analyst discovery', () => {
  const { layout } = layoutWith({ hud: makeHud(() => null) });
  Reflect.set(layout, 'analystFloatingHud', { getLauncherSurface: () => 'floating-hud' });
  const refresh = (): void => {
    const track = Reflect.get(layout, 'trackAnalystDiscovery');
    track.call(layout, { user: authUser.current, isPending: false });
  };

  refresh();
  discovery.snapshotReady = true;
  discovery.subscription = { status: 'active', currentPeriodEnd: Date.now() + 60_000 };
  refresh();
  discovery.subscription = { status: 'expired', currentPeriodEnd: 0 };
  refresh();
  expect(discovery.track).not.toHaveBeenCalled();

  discovery.subscription = null;
  refresh();
  expect(discovery.track.mock.calls).toEqual([['free', 'floating-hud']]);
});

describe('Settings and billing handoffs from WM Analyst', () => {
  it('suspends the mobile sheet focus trap instead of closing the sheet when opening Settings', () => {
    const hud = makeHud(() => null);
    const { layout, unifiedSettings } = layoutWith({ hud });

    layout.openSettingsFromAnalyst('notifications');

    expect(hud.suspendMobileFocusTrap).toHaveBeenCalledTimes(1);
    expect(hud.close).not.toHaveBeenCalled();
    expect(unifiedSettings.open).toHaveBeenCalledWith('notifications');
  });

  it('suspends instead of closing when a signed-in user opens billing', () => {
    const hud = makeHud(() => null);
    const { layout, unifiedSettings } = layoutWith({ hud });

    layout.openBillingFromAnalyst();

    expect(hud.suspendMobileFocusTrap).toHaveBeenCalledTimes(1);
    expect(hud.close).not.toHaveBeenCalled();
    expect(unifiedSettings.open).toHaveBeenCalledWith('account');
  });
});

describe('map reveal for WM Analyst actions', () => {
  it('expands a collapsed mobile map for the action and collapses it again on Undo', () => {
    const placementRestore = vi.fn();
    const hud = makeHud(() => ({ peeked: true, sessionToken: 1, restore: placementRestore }));
    const { layout } = layoutWith({ hud });
    const { main, mapSection } = mountMap({ collapsed: true, mainScrollTop: 300 });

    const undo = layout.revealMapForAnalystAction();

    expect(mapSection.classList.contains('collapsed')).toBe(false);
    expect(loadFromStorage('mobile-map-collapsed', true)).toBe(false);
    expect(main.scrollTop).toBe(0);
    expect(typeof undo).toBe('function');

    undo!();

    expect(mapSection.classList.contains('collapsed')).toBe(true);
    expect(loadFromStorage('mobile-map-collapsed', false)).toBe(true);
    expect(main.scrollTop).toBe(300);
    expect(placementRestore).toHaveBeenCalledTimes(1);
  });

  it('leaves an expanded mobile map expanded on Undo', () => {
    const hud = makeHud(() => ({ peeked: true, sessionToken: 1, restore: () => {} }));
    const { layout } = layoutWith({ hud });
    const { main, mapSection } = mountMap({ collapsed: false, mainScrollTop: 120 });

    layout.revealMapForAnalystAction()!();

    expect(mapSection.classList.contains('collapsed')).toBe(false);
    expect(loadFromStorage('mobile-map-collapsed', true)).toBe(false);
    expect(main.scrollTop).toBe(120);
  });

  it('does not touch the map on desktop and only restores window placement', () => {
    const placementRestore = vi.fn();
    const hud = makeHud(() => ({ peeked: false, sessionToken: 1, restore: placementRestore }));
    const { layout } = layoutWith({ hud, isMobile: false });
    const { main, mapSection } = mountMap({ collapsed: true, mainScrollTop: 300 });

    const undo = layout.revealMapForAnalystAction();
    expect(mapSection.classList.contains('collapsed')).toBe(true);
    expect(main.scrollTop).toBe(300);

    undo!();
    expect(mapSection.classList.contains('collapsed')).toBe(true);
    expect(placementRestore).toHaveBeenCalledTimes(1);
  });

  it('returns no Undo hook when the Analyst window is not open', () => {
    const { layout } = layoutWith({ hud: makeHud(() => null), isMobile: false });
    mountMap({ collapsed: false, mainScrollTop: 0 });

    expect(layout.revealMapForAnalystAction()).toBeUndefined();
  });
});

describe('investigation overlay reveal', () => {
  function warRoomPanel() {
    const el = document.createElement('div');
    el.scrollIntoView = vi.fn();
    document.body.appendChild(el);
    return {
      toggle: vi.fn(),
      setCollapsed: vi.fn(),
      isVisibleToUser: () => true,
      getElement: () => el,
      openInvestigation: vi.fn(async () => {}),
    };
  }

  it('restores the Analyst window placement when the transient overlay exits', () => {
    const placementRestore = vi.fn();
    const hud = makeHud(() => ({ peeked: false, sessionToken: 4, restore: placementRestore }));
    const { layout } = layoutWith({ hud, isMobile: false });
    Reflect.set(layout, 'pendingInvestigationDelivery', { investigationId: 'inv-1', transient: true });

    layout.deliverPendingInvestigation(warRoomPanel());
    expect(placementRestore).not.toHaveBeenCalled();

    layout.exitInvestigationOverlay();
    expect(placementRestore).toHaveBeenCalledTimes(1);
  });

  it('keeps the first placement snapshot when the overlay is redelivered in the same Analyst session', () => {
    const firstRestore = vi.fn();
    const secondRestore = vi.fn();
    let calls = 0;
    const hud = makeHud(() => {
      calls += 1;
      return { peeked: false, sessionToken: 4, restore: calls === 1 ? firstRestore : secondRestore };
    });
    const { layout } = layoutWith({ hud, isMobile: false });

    Reflect.set(layout, 'pendingInvestigationDelivery', { investigationId: 'inv-1', transient: true });
    layout.deliverPendingInvestigation(warRoomPanel());
    Reflect.set(layout, 'pendingInvestigationDelivery', { investigationId: 'inv-2', transient: true });
    layout.deliverPendingInvestigation(warRoomPanel());

    layout.exitInvestigationOverlay();
    expect(firstRestore).toHaveBeenCalledTimes(1);
    expect(secondRestore).not.toHaveBeenCalled();
  });

  it('does not restore placement after the overlay is pinned', () => {
    const placementRestore = vi.fn();
    const hud = makeHud(() => ({ peeked: false, sessionToken: 4, restore: placementRestore }));
    const { layout } = layoutWith({ hud, isMobile: false });
    Reflect.set(layout, 'pendingInvestigationDelivery', { investigationId: 'inv-1', transient: true });
    layout.deliverPendingInvestigation(warRoomPanel());
    (layout as unknown as { ctx: { activeInvestigationOverlayId: string } }).ctx.activeInvestigationOverlayId = 'inv-1';

    layout.promoteInvestigationOverlayToPinned('inv-1');
    layout.exitInvestigationOverlay();

    expect(placementRestore).not.toHaveBeenCalled();
  });
});
