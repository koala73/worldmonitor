/**
 * The Widget Builder's entitlement gate.
 *
 * A saved custom widget keeps rendering after its owner signs out or their Pro
 * lapses, and its "Modify with AI" button stays clickable. That click used to
 * open the builder straight into a red "Pro subscription required" error with
 * no sign-in or upgrade action. `launchWidgetBuilder` is the one entry every
 * builder opener goes through; these cases drive it against live auth and
 * entitlement state and assert what the user gets.
 *
 * Only the reactive edges are stubbed: the Clerk session, the Convex
 * entitlement snapshot, and the two destinations (the modal and the plans
 * page). `hasPremiumAccess`, `isProUser` and the gate resolver run for real.
 */

import { beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { _resetPageUnloadSignalForTests, markPageUnloading } from '@/bootstrap/page-unload-signal';
import { initTestI18n } from './helpers/i18n.mts';

type Session = import('@/services/auth-state').AuthSession;
type Entitlement = import('@/services/entitlements').EntitlementState | null;

let session: Session = { user: null, isPending: true };
let entitlement: Entitlement = null;
let chunkLoadFailure: Error | null = null;

vi.mock('@/bootstrap/chunk-reload', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/bootstrap/chunk-reload')>();
  return {
    ...actual,
    readChunkModule: <T,>(load: Promise<T>) =>
      chunkLoadFailure ? actual.readChunkModule(Promise.reject(chunkLoadFailure)) : actual.readChunkModule(load),
  };
});

const showToast = vi.fn<(msg: string, durationMs?: number) => void>();
vi.mock('@/utils/toast', () => ({
  showToast: (msg: string, durationMs?: number) => showToast(msg, durationMs),
}));

vi.mock('@/services/auth-state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/auth-state')>()),
  getAuthState: () => session,
}));

vi.mock('@/services/entitlements', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/entitlements')>();
  return {
    ...actual,
    getEntitlementState: () => entitlement,
    isEntitled: () => actual.isEntitlementActive(entitlement, Date.now()),
  };
});

const openWidgetChatModal = vi.fn();
vi.mock('@/components/WidgetChatModal', () => ({
  openWidgetChatModal: (options: unknown) => openWidgetChatModal(options),
}));

const openUpgradePlans = vi.fn(async (_attribution: unknown) => {});
vi.mock('@/services/upgrade-flow', () => ({
  openUpgradePlans: (attribution: unknown) => openUpgradePlans(attribution),
}));

type Subscription = ReturnType<typeof import('@/services/billing').getSubscription>;
let subscription: Subscription = null;
vi.mock('@/services/billing', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/billing')>()),
  getSubscription: () => subscription,
}));

const openExternalUrl = vi.fn(async (_url: string) => 'opened' as const);
vi.mock('@/services/external-navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/external-navigation')>()),
  openExternalUrl: (url: string) => openExternalUrl(url),
}));

const trackGateHit = vi.fn<(feature: string) => void>();
vi.mock('@/services/analytics', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/analytics')>()),
  trackGateHit: (feature: string) => trackGateHit(feature),
}));

const { launchWidgetBuilder } = await import('@/app/widget-builder-launch');

function signedIn(): Session {
  return {
    user: { id: 'user_1', name: 'A', email: 'a@example.com', role: 'free' },
    isPending: false,
  };
}

function features(tier: number): NonNullable<Entitlement>['features'] {
  return {
    tier,
    apiAccess: tier >= 1,
    apiRateLimit: tier >= 1 ? 1000 : 0,
    maxDashboards: tier >= 1 ? 10 : 3,
    prioritySupport: false,
    exportFormats: [],
  };
}

const PRO_SNAPSHOT: Entitlement = { planKey: 'pro', features: features(1), validUntil: Date.now() + 86_400_000 };
const FREE_SNAPSHOT: Entitlement = { planKey: 'free', features: features(0), validUntil: Date.now() + 86_400_000 };

const options = { mode: 'modify' as const, onComplete: () => {} };
let openAuthModal: Mock<() => void>;

beforeAll(async () => {
  await initTestI18n();
});

beforeEach(() => {
  session = { user: null, isPending: true };
  entitlement = null;
  subscription = null;
  chunkLoadFailure = null;
  _resetPageUnloadSignalForTests();
  openExternalUrl.mockClear();
  openWidgetChatModal.mockClear();
  openUpgradePlans.mockClear();
  trackGateHit.mockClear();
  showToast.mockClear();
  openAuthModal = vi.fn<() => void>();
});

describe('launchWidgetBuilder', () => {
  it('asks a signed-out visitor to sign in instead of opening the builder', async () => {
    session = { user: null, isPending: false };

    await launchWidgetBuilder(options, openAuthModal);

    expect(openAuthModal).toHaveBeenCalledOnce();
    expect(openWidgetChatModal).not.toHaveBeenCalled();
    expect(trackGateHit).toHaveBeenCalledWith('widget-builder');
  });

  it('sends a signed-in free user to the plans page once the snapshot proves it', async () => {
    session = signedIn();
    entitlement = FREE_SNAPSHOT;

    await launchWidgetBuilder(options, openAuthModal);

    expect(openUpgradePlans).toHaveBeenCalledWith({ panelKey: 'widget-builder' });
    expect(openWidgetChatModal).not.toHaveBeenCalled();
    expect(openAuthModal).not.toHaveBeenCalled();
  });

  it('sends a lapsed subscriber to resubscribe, not to a fresh checkout', async () => {
    session = signedIn();
    entitlement = { planKey: 'pro', features: features(1), validUntil: Date.now() - 86_400_000 };
    subscription = {
      planKey: 'pro_monthly',
      status: 'cancelled',
      currentPeriodEnd: Date.now() - 86_400_000,
    } as NonNullable<Subscription>;

    await launchWidgetBuilder(options, openAuthModal);

    expect(openExternalUrl).toHaveBeenCalledOnce();
    expect(openExternalUrl.mock.calls[0]![0]).toMatch(/\/pro\?wm_reactivate_plan=pro_monthly#pricing$/);
    expect(openUpgradePlans).not.toHaveBeenCalled();
    expect(openWidgetChatModal).not.toHaveBeenCalled();
  });

  it('opens the builder for a paying subscriber whose Clerk role is still "free"', async () => {
    session = signedIn();
    entitlement = PRO_SNAPSHOT;

    await launchWidgetBuilder(options, openAuthModal);

    expect(openWidgetChatModal).toHaveBeenCalledWith(options);
    expect(trackGateHit).not.toHaveBeenCalled();
  });

  it('opens the builder while the entitlement snapshot has not arrived', async () => {
    session = signedIn();
    entitlement = null;

    await launchWidgetBuilder(options, openAuthModal);

    expect(openWidgetChatModal).toHaveBeenCalledWith(options);
    expect(openUpgradePlans).not.toHaveBeenCalled();
  });

  it('opens the builder while Clerk is still resolving', async () => {
    session = { user: null, isPending: true };

    await launchWidgetBuilder(options, openAuthModal);

    expect(openWidgetChatModal).toHaveBeenCalledWith(options);
    expect(openAuthModal).not.toHaveBeenCalled();
  });

  it('runs onBeforeOpen only when the modal or gate action is ready to open', async () => {
    const order: string[] = [];
    const onBeforeOpen = vi.fn(() => { order.push('before-open'); });
    openWidgetChatModal.mockImplementationOnce(() => { order.push('modal'); });
    session = signedIn();
    entitlement = PRO_SNAPSHOT;

    await launchWidgetBuilder(options, openAuthModal, { onBeforeOpen });

    expect(order).toEqual(['before-open', 'modal']);

    order.length = 0;
    session = { user: null, isPending: false };
    entitlement = null;
    openAuthModal.mockImplementationOnce(() => { order.push('auth'); });

    await launchWidgetBuilder(options, openAuthModal, { onBeforeOpen });

    expect(order).toEqual(['before-open', 'auth']);
  });

  it('keeps the caller open and shows a toast when WidgetChatModal fails to lazy-load', async () => {
    session = signedIn();
    entitlement = PRO_SNAPSHOT;
    chunkLoadFailure = new TypeError(
      'Failed to fetch dynamically imported module: https://www.worldmonitor.app/assets/WidgetChatModal-Cj01IpjG.js',
    );
    const onBeforeOpen = vi.fn();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await launchWidgetBuilder(options, openAuthModal, { onBeforeOpen });
    } finally {
      consoleError.mockRestore();
    }

    expect(onBeforeOpen).not.toHaveBeenCalled();
    expect(openWidgetChatModal).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledOnce();
    expect(showToast.mock.calls[0]![0]).toMatch(/Widget Builder/i);
  });

  it('suppresses the failure toast when the chunk-reload guard already started unloading the page', async () => {
    session = signedIn();
    entitlement = PRO_SNAPSHOT;
    chunkLoadFailure = new TypeError('Failed to fetch dynamically imported module');
    markPageUnloading();
    const onBeforeOpen = vi.fn();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await launchWidgetBuilder(options, openAuthModal, { onBeforeOpen });
    } finally {
      consoleError.mockRestore();
    }

    expect(onBeforeOpen).not.toHaveBeenCalled();
    expect(openWidgetChatModal).not.toHaveBeenCalled();
    expect(showToast).not.toHaveBeenCalled();
  });
});
