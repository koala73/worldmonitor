/**
 * The cancel save offer in Settings → Account. A Pro Monthly subscriber with a
 * scheduled cancel and an open offer sees the offer and its button in place of
 * the plain yearly switch. The offer belongs to one account: a sign-out or an
 * account switch must never show account A's offer, or a late answer for A,
 * to account B.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { initTestI18n } from './helpers/i18n.mts';
import type { UnifiedSettingsConfig } from '@/components/UnifiedSettings';
import type { AuthSession } from '@/services/auth-state';
import type { CancelSaveOffer, SubscriptionInfo } from '@/services/billing';

const DAY = 86_400_000;

function sessionFor(id: string): AuthSession {
  return { user: { id, name: `Owner ${id}`, email: `${id}@example.com`, role: 'pro' }, isPending: false };
}

let session: AuthSession = sessionFor('A');
let authListener: ((state: AuthSession) => void) | null = null;
let mockSubscription: SubscriptionInfo | null = null;
let fetchOffer: () => Promise<CancelSaveOffer | null> = async () => null;

const storageValues = new Map<string, string>();
const storage: Storage = {
  get length() { return storageValues.size; },
  clear: () => storageValues.clear(),
  getItem: (key) => storageValues.get(key) ?? null,
  key: (index) => [...storageValues.keys()][index] ?? null,
  removeItem: (key) => { storageValues.delete(key); },
  setItem: (key, value) => { storageValues.set(key, value); },
};

vi.mock('@/services/desktop-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/desktop-runtime')>()),
  isDesktopRuntime: () => false,
}));

vi.mock('@/services/auth-state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/auth-state')>()),
  getAuthState: () => session,
  subscribeAuthState: (listener: (state: AuthSession) => void) => {
    authListener = listener;
    return () => { authListener = null; };
  },
}));

// Entitled with a settled entitlement snapshot, so renderUpgradeSection reaches
// the plan-status render rather than either "Checking your plan…" guard.
vi.mock('@/services/entitlements', () => ({
  getEntitlementState: () => ({ planKey: 'pro_monthly', validUntil: Date.now() + 1e9 }),
  getEntitlementVerificationStatus: () => 'ready',
  hasFeature: () => true,
  hasEmbedAccessForAccount: () => true,
  isEntitled: () => true,
  onEntitlementChange: () => () => {},
  onEntitlementVerificationChange: () => () => {},
}));

vi.mock('@/services/panel-gating', () => ({
  hasPremiumAccess: () => true,
}));

vi.mock('@/services/widget-store', () => ({
  isProUser: () => true,
}));

vi.mock('@/services/preferences-content', () => ({
  renderPreferenceSection: () => ({ html: '', attach: () => () => {} }),
}));

vi.mock('@/services/notifications-settings', () => ({
  renderNotificationsSettings: () => ({ html: '', attach: () => () => {} }),
}));

vi.mock('@/config/feeds', () => ({
  CANONICAL_FEEDS: {},
  INTEL_SOURCES: [],
  SOURCE_REGION_MAP: {},
}));

vi.mock('@/config/panels', () => ({
  PANEL_CATEGORY_MAP: {},
  ALL_PANELS: {},
  VARIANT_DEFAULTS: { full: [] },
  getEffectivePanelConfig: () => ({ name: '', enabled: false }),
  getVariantPanelCategories: () => [],
  isPanelEntitled: () => true,
  FREE_MAX_PANELS: 3,
  countFreePanelCapUsage: () => 0,
  isFreePanelCapCounted: () => false,
}));

vi.mock('@/config/variant', () => ({
  SITE_VARIANT: 'full',
}));

vi.mock('@/services/billing', () => ({
  getSubscription: () => mockSubscription,
  isSubscriptionLoaded: () => true,
  onSubscriptionChange: () => () => {},
  openBillingPortal: async () => ({ outcome: 'no-customer' as const }),
  prereserveBillingPortalTab: () => null,
  fetchCancelSaveOffer: () => fetchOffer(),
  listBusinessSeats: async () => ({
    businessSubscriptionId: null,
    ownerDomain: null,
    ownerIsCorporateDomain: false,
    seats: [],
  }),
  inviteBusinessSeats: async () => ({ invited: [] }),
  removeBusinessSeat: async () => ({ status: 'removed' as const }),
}));

// The switch flow itself is covered by tests/cancel-save-offer-flow.test.mts;
// here it only reports what the server said.
let switchOutcome: 'unavailable' | 'dismissed' = 'dismissed';
const startProAnnualSaveSwitch = vi.fn(
  async (_offer: unknown, _fallback: () => void, onDismiss?: () => void, onUnavailable?: () => void) => {
    if (switchOutcome === 'unavailable') onUnavailable?.();
    onDismiss?.();
  },
);
vi.mock('@/services/checkout', () => ({ startProAnnualSaveSwitch }));

vi.mock('@/services/api-keys', () => ({
  createApiKey: vi.fn(),
  listApiKeys: vi.fn(),
  revokeApiKey: vi.fn(),
}));

vi.mock('@/services/api-plan-limit-notices', () => ({
  acknowledgePlanLimitNotice: vi.fn(),
  listCurrentPlanLimitNotices: vi.fn(),
}));

vi.mock('@/services/mcp-clients', () => ({
  listMcpClients: vi.fn(),
  fetchMcpQuota: vi.fn(),
  revokeMcpClient: vi.fn(),
}));

const { UnifiedSettings } = await import('@/components/UnifiedSettings');

let settings: InstanceType<typeof UnifiedSettings>;

function config(): UnifiedSettingsConfig {
  return {
    getPanelSettings: () => ({}),
    savePanelSettings: () => {},
    getDisabledSources: () => new Set(),
    toggleSource: () => {},
    setSourcesEnabled: () => {},
    getAllSourceNames: () => [],
    getLocalizedPanelName: (_key, fallback) => fallback,
    resetLayout: () => {},
    isDesktopApp: false,
  };
}

function subscription(overrides: Partial<SubscriptionInfo> = {}): SubscriptionInfo {
  return {
    planKey: 'pro_monthly',
    displayName: 'Pro',
    status: 'active',
    currentPeriodEnd: Date.now() + 30 * DAY,
    renewalVerificationState: null,
    ...overrides,
  };
}

const OFFER: CancelSaveOffer = { priceCents: 19_900, listCents: 35_999, offerEndsAt: Date.now() + 10 * DAY };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function switchAccount(id: string): void {
  session = sessionFor(id);
  authListener?.(session);
}

const offerButton = () => document.querySelector('.save-offer-btn');

beforeAll(async () => {
  await initTestI18n();
});

beforeEach(() => {
  storageValues.clear();
  vi.stubGlobal('localStorage', storage);
  session = sessionFor('A');
  mockSubscription = subscription({ cancelAtPeriodEnd: true });
  settings = new UnifiedSettings(config());
});

afterEach(() => {
  settings?.destroy();
  mockSubscription = null;
  fetchOffer = async () => null;
  switchOutcome = 'dismissed';
  startProAnnualSaveSwitch.mockClear();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe('UnifiedSettings cancel save offer', () => {
  it('shows the open offer and its button in place of the yearly switch', async () => {
    fetchOffer = async () => OFFER;
    settings.open('account');
    await vi.waitFor(() => expect(offerButton()).not.toBeNull());
    expect(offerButton()?.textContent).toBe('Keep Pro for $199.00');
    expect(document.querySelector('.switch-to-yearly-btn')).toBeNull();
  });

  it('shows neither the offer nor the plain switch until the lookup answers', async () => {
    const pending = deferred<CancelSaveOffer | null>();
    fetchOffer = () => pending.promise;
    settings.open('account');
    await Promise.resolve();
    expect(offerButton()).toBeNull();
    expect(document.querySelector('.switch-to-yearly-btn')).toBeNull();
    pending.resolve(null);
    await vi.waitFor(() => expect(document.querySelector('.switch-to-yearly-btn')).not.toBeNull());
    expect(offerButton()).toBeNull();
  });

  it('the offer button starts the save switch with that offer', async () => {
    fetchOffer = async () => OFFER;
    settings.open('account');
    await vi.waitFor(() => expect(offerButton()).not.toBeNull());
    (offerButton() as HTMLButtonElement).click();
    await vi.waitFor(() => expect(startProAnnualSaveSwitch).toHaveBeenCalledTimes(1));
    expect(startProAnnualSaveSwitch.mock.calls[0]![0]).toEqual(OFFER);
    expect(offerButton()).not.toBeNull();
  });

  it('an offer the server reports closed stops showing, and focus moves to the plain switch', async () => {
    fetchOffer = async () => OFFER;
    switchOutcome = 'unavailable';
    settings.open('account');
    await vi.waitFor(() => expect(offerButton()).not.toBeNull());
    (offerButton() as HTMLButtonElement).click();
    await vi.waitFor(() => expect(offerButton()).toBeNull());
    const plain = document.querySelector('.switch-to-yearly-btn');
    expect(plain).not.toBeNull();
    expect(document.activeElement).toBe(plain);
  });

  it('retries a failed lookup a bounded number of times, not on every render', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let calls = 0;
      fetchOffer = async () => {
        calls += 1;
        if (calls === 1) throw new Error('network');
        return OFFER;
      };
      settings.open('account');
      await vi.advanceTimersByTimeAsync(0);
      expect(offerButton()).toBeNull();
      expect(calls).toBe(1);
      // A keyboard user inside the billing section keeps focus there when the
      // retry replaces it.
      document.querySelector<HTMLElement>('.upgrade-pro-section button')!.focus();
      await vi.advanceTimersByTimeAsync(15_000);
      await vi.waitFor(() => expect(offerButton()).not.toBeNull());
      expect(calls).toBe(2);
      expect(document.activeElement?.closest('.upgrade-pro-section')).not.toBeNull();

      // A lookup that keeps failing stops after three attempts.
      settings.close();
      calls = 0;
      fetchOffer = async () => { calls += 1; throw new Error('network'); };
      settings.open('account');
      await vi.advanceTimersByTimeAsync(5 * 15_000);
      expect(calls).toBe(3);
      expect(offerButton()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops account A's offer when the account changes", async () => {
    fetchOffer = async () => OFFER;
    settings.open('account');
    await vi.waitFor(() => expect(offerButton()).not.toBeNull());

    const forB = deferred<CancelSaveOffer | null>();
    fetchOffer = () => forB.promise;
    switchAccount('B');
    expect(offerButton()).toBeNull();
    forB.resolve(null);
    await Promise.resolve();
    expect(offerButton()).toBeNull();
  });

  it("never shows a late answer for account A to account B", async () => {
    const forA = deferred<CancelSaveOffer | null>();
    fetchOffer = () => forA.promise;
    settings.open('account');

    const forB = deferred<CancelSaveOffer | null>();
    fetchOffer = () => forB.promise;
    switchAccount('B');
    forA.resolve(OFFER);
    await new Promise((r) => setTimeout(r, 0));
    forB.resolve(null);
    await new Promise((r) => setTimeout(r, 0));
    expect(offerButton()).toBeNull();
  });
});
