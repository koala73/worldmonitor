/**
 * Settings -> API Keys: desktop keys for Pro and Pro Business (plan
 * 2026-10-25-001, U5).
 *
 * Which section the tab shows is decided by the entitlement, not the tab:
 *   - API plan (`apiAccess`)           -> the existing API key section;
 *   - Pro / Pro Business (`desktopKeyAccess`, no `apiAccess`) -> Desktop keys;
 *   - anything else signed in          -> an upgrade prompt naming desktop keys.
 * A downgraded API customer lands in the desktop branch: their old generic keys
 * are listed there, revoke only, and count toward `maxDesktopKeys`.
 *
 * Harness mirrors unified-settings-embeds-tab.test.mts.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { initTestI18n } from './helpers/i18n.mts';
import type { UnifiedSettingsConfig } from '@/components/UnifiedSettings';
import type { AuthSession } from '@/services/auth-state';
import type { EntitlementState } from '@/services/entitlements';
import type { ApiKeyInfo } from '@/services/api-keys';

const session: AuthSession = {
  user: { id: 'A', name: 'User A', email: 'a@example.com', role: 'pro' },
  isPending: false,
};

function proState(): EntitlementState {
  return {
    planKey: 'pro_monthly',
    features: {
      tier: 1,
      apiAccess: false,
      apiRateLimit: 0,
      maxDashboards: 10,
      prioritySupport: false,
      exportFormats: [],
      desktopKeyAccess: true,
      maxDesktopKeys: 2,
    },
    validUntil: Date.now() + 86_400_000,
  };
}

function freeState(): EntitlementState {
  return {
    planKey: 'free',
    features: {
      tier: 0,
      apiAccess: false,
      apiRateLimit: 0,
      maxDashboards: 3,
      prioritySupport: false,
      exportFormats: [],
      desktopKeyAccess: false,
      maxDesktopKeys: 0,
    },
    validUntil: 0,
  };
}

function apiStarterState(): EntitlementState {
  return {
    planKey: 'api_starter',
    features: {
      tier: 2,
      apiAccess: true,
      apiRateLimit: 60,
      maxDashboards: 10,
      prioritySupport: false,
      exportFormats: [],
      desktopKeyAccess: false,
      maxDesktopKeys: 0,
    },
    validUntil: Date.now() + 86_400_000,
  };
}

let entitlementState: EntitlementState = proState();

const storageValues = new Map<string, string>();
const storage: Storage = {
  get length() { return storageValues.size; },
  clear: () => storageValues.clear(),
  getItem: (key) => storageValues.get(key) ?? null,
  key: (index) => [...storageValues.keys()][index] ?? null,
  removeItem: (key) => { storageValues.delete(key); },
  setItem: (key, value) => { storageValues.set(key, value); },
};

vi.mock('@/services/auth-state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/auth-state')>()),
  getAuthState: () => session,
  subscribeAuthState: () => () => {},
}));

vi.mock('@/services/entitlements', () => ({
  getEntitlementState: () => entitlementState,
  getEntitlementVerificationStatus: () => 'ready',
  hasFeature: (flag: string) => Boolean((entitlementState.features as Record<string, unknown>)[flag]),
  hasEmbedAccessForAccount: () => false,
  isEntitled: () => entitlementState.planKey !== 'free',
  onEntitlementChange: () => () => {},
  onEntitlementVerificationChange: () => () => {},
}));

vi.mock('@/services/panel-gating', () => ({ hasPremiumAccess: () => true }));
vi.mock('@/services/widget-store', () => ({ isProUser: () => true }));
vi.mock('@/services/preferences-content', () => ({
  renderPreferenceSection: () => ({ html: '', attach: () => () => {} }),
}));
vi.mock('@/services/notifications-settings', () => ({
  renderNotificationsSettings: () => ({ html: '', attach: () => () => {} }),
}));
vi.mock('@/config/feeds-meta', () => ({ CANONICAL_FEEDS_META: {}, INTEL_SOURCES_META: [], SOURCE_REGION_MAP: {} }));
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
vi.mock('@/config/variant', () => ({ SITE_VARIANT: 'full' }));
let subscription: { planKey: string; status: string; apiStarterOfferPeriod?: string } | null = null;
let snapshotUserId: string | null = null;
let billingChanged: () => void;
vi.mock('@/services/billing', () => ({
  getSubscription: () => subscription,
  hasSubscriptionSnapshotForUser: (id: string) => id === snapshotUserId,
  isSubscriptionLoaded: () => true,
  onSubscriptionChange: (callback: () => void) => {
    billingChanged = callback;
    return () => {};
  },
  openBillingPortal: async () => ({ outcome: 'no-customer' as const }),
  prereserveBillingPortalTab: () => null,
  listBusinessSeats: async () => ({
    businessSubscriptionId: null,
    ownerDomain: null,
    ownerIsCorporateDomain: false,
    seats: [],
  }),
  inviteBusinessSeats: async () => ({ invited: [] }),
  removeBusinessSeat: async () => ({ status: 'removed' as const }),
}));
vi.mock('@/services/billing-state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/billing-state')>()),
  deriveBillingUxState: () => 'active',
  getReactivationHref: () => '/pro#pricing',
}));

const PLAINTEXT = `wm_${'ab12cd34ef'.repeat(4)}`;
let keyRows: ApiKeyInfo[] = [];
const createApiKey = vi.fn(async (name: string, keyKind?: 'api' | 'desktop') => {
  keyRows = [
    ...keyRows,
    { id: `k_${keyRows.length + 1}`, name, keyPrefix: PLAINTEXT.slice(0, 8), createdAt: 1_756_000_000_000, keyKind: keyKind ?? 'api' },
  ];
  return { id: `k_${keyRows.length}`, name, keyPrefix: PLAINTEXT.slice(0, 8), key: PLAINTEXT };
});
const listApiKeys = vi.fn(async () => keyRows);
const revokeApiKey = vi.fn(async (keyId: string) => {
  keyRows = keyRows.map((k) => (k.id === keyId ? { ...k, revokedAt: 1_756_100_000_000 } : k));
});

vi.mock('@/services/api-keys', () => ({
  createApiKey: (name: string, keyKind?: 'api' | 'desktop') => createApiKey(name, keyKind),
  listApiKeys: () => listApiKeys(),
  revokeApiKey: (id: string) => revokeApiKey(id),
}));
vi.mock('@/services/embed-keys', () => ({
  createEmbedKey: vi.fn(),
  listEmbedKeys: vi.fn(async () => []),
  revokeEmbedKey: vi.fn(),
}));
vi.mock('@/services/api-plan-limit-notices', () => ({
  acknowledgePlanLimitNotice: vi.fn(),
  listCurrentPlanLimitNotices: vi.fn(async () => []),
}));
vi.mock('@/services/mcp-clients', () => ({
  listMcpClients: vi.fn(),
  fetchMcpQuota: vi.fn(),
  revokeMcpClient: vi.fn(),
}));
const startCheckout = vi.hoisted(() => vi.fn(async () => true));
vi.mock('@/services/checkout', () => ({ startCheckout }));

const { UnifiedSettings } = await import('@/components/UnifiedSettings');

type SettingsInternals = {
  overlay: HTMLElement;
};

let settings: InstanceType<typeof UnifiedSettings>;
let internal: SettingsInternals;

function mount(): void {
  settings = new UnifiedSettings({
    getPanelSettings: () => ({}),
    savePanelSettings: () => {},
    getDisabledSources: () => new Set<string>(),
    toggleSource: () => {},
    setSourcesEnabled: () => {},
    getAllSourceNames: () => [],
    getLocalizedPanelName: (_key, fallback) => fallback,
    resetLayout: () => {},
    isDesktopApp: false,
  } satisfies UnifiedSettingsConfig);
  internal = settings as unknown as SettingsInternals;
}

const panel = () => internal.overlay.querySelector<HTMLElement>('[data-settings-page="api-keys"]')!;
const createButton = () => panel().querySelector<HTMLButtonElement>('.api-keys-create-btn');
const nameInput = () => panel().querySelector<HTMLInputElement>('.api-keys-name-input');
const list = () => internal.overlay.querySelector<HTMLElement>('#usApiKeysList')!;
const count = () => panel().querySelector<HTMLElement>('[data-desktop-keys-count]');

/** Open Settings and reach API keys the way a user does: its home row. */
function openApiKeysPage(): void {
  settings.open();
  internal.overlay.querySelector<HTMLButtonElement>('[data-settings-nav="api-keys"]')!.click();
}

async function keysLoaded(): Promise<void> {
  await vi.waitFor(() => expect(listApiKeys).toHaveBeenCalled());
  await vi.waitFor(() => expect(list().querySelector('.api-keys-loading')).toBeNull());
}

function desktopKey(id: string, name: string, extra: Partial<ApiKeyInfo> = {}): ApiKeyInfo {
  return { id, name, keyPrefix: `wm_${id.padStart(5, '0').slice(-5)}`, createdAt: 1_700_000_000_000, keyKind: 'desktop', ...extra };
}

beforeAll(async () => {
  await initTestI18n();
});

beforeEach(() => {
  session.user = { id: 'A', name: 'User A', email: 'a@example.com', role: 'pro' };
  entitlementState = proState();
  subscription = null;
  snapshotUserId = 'A';
  document.body.replaceChildren();
  storageValues.clear();
  vi.stubGlobal('localStorage', storage);
  keyRows = [];
  createApiKey.mockClear();
  listApiKeys.mockClear();
  revokeApiKey.mockClear();
  startCheckout.mockClear();
  mount();
});

afterEach(() => {
  settings.destroy();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe('Settings -> API Keys: which section each plan sees', () => {
  it('shows a Pro owner the Desktop keys section, not the API key form', async () => {
    openApiKeysPage();
    await keysLoaded();

    const text = panel().textContent ?? '';
    expect(text).toContain('Desktop keys');
    expect(text).toContain('in your desktop app and on self-hosted dashboards');
    expect(text).toContain('On a shared install, each person enters their own key');
    expect(text).toContain('An API plan is for calling the API directly');
    expect(text).not.toContain('Shared or public deployments need an API plan');
    expect(text).not.toContain('Create API keys to access WorldMonitor data programmatically');
    expect(createButton()?.textContent).toContain('Create desktop key');
    expect(count()?.textContent).toContain('0 of 2');
  });

  // Pro holders were a third of API Starter buyers (two thirds in October 2026),
  // and this tab was their way in. #9687 replaced it with the desktop section
  // and no Starter offer; Starter sales fell from 3-8 a week to about zero.
  it('offers a Pro owner API Starter below their desktop keys, Terms first', async () => {
    subscription = { planKey: 'pro_monthly', status: 'active', apiStarterOfferPeriod: 'monthly' };
    openApiKeysPage();
    await keysLoaded();

    const offer = panel().querySelector<HTMLElement>('[data-api-starter-offer]');
    expect(offer?.textContent).toContain('REST API, SDKs or webhooks');
    const cta = offer?.querySelector<HTMLButtonElement>('.api-keys-gate-btn');
    expect(cta?.textContent).toBe('Upgrade to API Starter');
    const consent = offer?.querySelector('.checkout-consent');
    expect(consent).not.toBeNull();
    const price = offer?.querySelector('[data-api-starter-price]');
    await vi.waitFor(() => expect(price?.textContent).toMatch(/USD\s99\.99 per month/));
    expect(price?.textContent).not.toContain('per year');
    expect(price!.compareDocumentPosition(consent!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(consent!.compareDocumentPosition(cta!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    cta!.click();
    const { DODO_PRODUCTS } = await import('@/config/products');
    await vi.waitFor(() => expect(startCheckout).toHaveBeenCalledWith(DODO_PRODUCTS.API_STARTER_MONTHLY));
  });

  it('shows monthly checkout for Pro Business and updates only the price when an annual Pro subscription arrives', async () => {
    entitlementState = { ...proState(), planKey: 'pro_business_annual' };
    subscription = { planKey: 'pro_annual', status: 'active', apiStarterOfferPeriod: 'monthly' };
    openApiKeysPage();
    await keysLoaded();
    const price = panel().querySelector('[data-api-starter-price]');
    await vi.waitFor(() => expect(price?.textContent).toMatch(/USD\s99\.99 per month/));
    expect(price?.parentElement?.textContent).not.toContain('per year');
    nameInput()!.value = 'Work laptop';
    entitlementState = { ...proState(), planKey: 'pro_annual' };
    subscription = { planKey: 'pro_annual', status: 'active', apiStarterOfferPeriod: 'annual' };
    billingChanged();
    await vi.waitFor(() => expect(price?.textContent).toMatch(/USD\s899\.99 per year/));
    expect(price?.parentElement?.textContent).not.toContain('per month');
    expect(nameInput()?.value).toBe('Work laptop');
  });

  it('keeps the price neutral after a billing error until this account confirms no subscription', async () => {
    subscription = { planKey: 'pro_annual', status: 'active', apiStarterOfferPeriod: 'annual' };
    openApiKeysPage();
    await keysLoaded();
    const price = panel().querySelector('[data-api-starter-price]');
    await vi.waitFor(() => expect(price?.textContent).toContain('per year'));
    subscription = null;
    snapshotUserId = null;
    billingChanged();
    await vi.dynamicImportSettled();
    expect(price?.textContent).toContain('Review the API Starter price');
    snapshotUserId = 'A';
    billingChanged();
    await vi.waitFor(() => expect(price?.textContent).toContain('per month'));
  });

  it('shows an API-plan owner the existing API key section unchanged', async () => {
    entitlementState = apiStarterState();
    openApiKeysPage();
    await keysLoaded();

    const text = panel().textContent ?? '';
    expect(text).toContain('Create API keys to access WorldMonitor data programmatically');
    expect(createButton()?.textContent).toBe('Create Key');
    expect(count()).toBeNull();
    expect(text).not.toContain('Desktop keys');
  });

  it('shows a free owner an upgrade prompt naming desktop keys as a Pro feature', async () => {
    session.user = { id: 'A', name: 'User A', email: 'a@example.com', role: 'free' };
    entitlementState = freeState();
    openApiKeysPage();

    const text = panel().textContent ?? '';
    expect(text).toContain('Desktop keys come with Pro');
    const pro = panel().querySelector('.upgrade-pro-cta');
    expect(pro?.textContent).toContain('Upgrade to Pro');
    // "Upgrade to Pro" opens the /pro plan picker; only API Starter checks out
    // here, so the one Terms line sits between the two, above API Starter.
    const price = panel().querySelector('[data-api-starter-price]');
    await vi.waitFor(() => expect(price?.textContent).toMatch(/USD\s99\.99 per month/));
    expect(price?.parentElement?.textContent).toContain('Renews monthly. Checkout shows the final currency and tax.');
    const starter = panel().querySelector<HTMLButtonElement>('.api-keys-gate-btn');
    expect(starter?.textContent).toBe('Upgrade to API Starter');
    const consents = panel().querySelectorAll('.checkout-consent');
    expect(consents).toHaveLength(1);
    expect(pro!.compareDocumentPosition(price!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(price!.compareDocumentPosition(consents[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(consents[0]!.compareDocumentPosition(starter!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(createButton()).toBeNull();
    expect(listApiKeys).not.toHaveBeenCalled();
    starter!.click();
    const { DODO_PRODUCTS } = await import('@/config/products');
    await vi.waitFor(() => expect(startCheckout).toHaveBeenCalledWith(DODO_PRODUCTS.API_STARTER_MONTHLY));
  });
});

describe('Settings -> API Keys: desktop key lifecycle', () => {
  it('creates a desktop key, shows the full key once, then lists only the prefix', async () => {
    openApiKeysPage();
    await keysLoaded();

    nameInput()!.value = 'my-laptop';
    createButton()!.click();
    await vi.waitFor(() => expect(createApiKey).toHaveBeenCalledWith('my-laptop', 'desktop'));

    const banner = internal.overlay.querySelector<HTMLElement>('#usApiKeysBanner')!;
    await vi.waitFor(() => expect(banner.textContent).toContain(PLAINTEXT));
    expect(banner.textContent).toContain("won't be shown again");

    await vi.waitFor(() => expect(list().textContent).toContain('my-laptop'));
    expect(list().textContent).toContain(PLAINTEXT.slice(0, 8));
    expect(list().textContent).not.toContain(PLAINTEXT);
    expect(count()?.textContent).toContain('1 of 2');

    // Closing Settings disposes the page, so reopening never shows the plaintext.
    settings.close();
    expect(internal.overlay.textContent).not.toContain(PLAINTEXT);
    openApiKeysPage();
    expect(internal.overlay.textContent).not.toContain(PLAINTEXT);
  });

  it('disables create at the limit and names the cap', async () => {
    keyRows = [desktopKey('1', 'laptop'), desktopKey('2', 'desktop')];
    openApiKeysPage();
    await keysLoaded();

    expect(count()?.textContent).toContain('2 of 2');
    expect(createButton()!.disabled).toBe(true);
    expect(nameInput()!.disabled).toBe(true);
    expect(panel().textContent).toContain('Your plan allows 2 desktop keys');
  });

  it('keeps create disabled at the limit after a create completes', async () => {
    keyRows = [desktopKey('1', 'laptop')];
    openApiKeysPage();
    await keysLoaded();
    expect(createButton()!.disabled).toBe(false);

    nameInput()!.value = 'second';
    createButton()!.click();
    await vi.waitFor(() => expect(count()?.textContent).toContain('2 of 2'));
    await vi.waitFor(() => expect(createButton()!.textContent).toBe('Create desktop key'));
    expect(createButton()!.disabled).toBe(true);
  });

  it('revoked keys do not count toward the limit', async () => {
    keyRows = [desktopKey('1', 'laptop'), desktopKey('2', 'old', { revokedAt: 1_700_100_000_000 })];
    openApiKeysPage();
    await keysLoaded();

    expect(count()?.textContent).toContain('1 of 2');
    expect(createButton()!.disabled).toBe(false);
  });

  it('revokes a desktop key through the list', async () => {
    keyRows = [desktopKey('1', 'laptop'), desktopKey('2', 'desktop')];
    openApiKeysPage();
    await keysLoaded();
    vi.stubGlobal('confirm', () => true);

    list().querySelector<HTMLButtonElement>('.api-keys-revoke-btn[data-key-id="1"]')!.click();
    await vi.waitFor(() => expect(revokeApiKey).toHaveBeenCalledWith('1'));
    await vi.waitFor(() => expect(count()?.textContent).toContain('1 of 2'));
    expect(createButton()!.disabled).toBe(false);
  });

  it('shows a downgraded owner their old API keys as desktop access, revoke only, counted', async () => {
    // AE6: three generic keys from an API plan, now on Pro with a cap of 2.
    keyRows = [
      { id: 'a1', name: 'old-1', keyPrefix: 'wm_aaaaa', createdAt: 1, keyKind: 'api' },
      { id: 'a2', name: 'old-2', keyPrefix: 'wm_bbbbb', createdAt: 2, keyKind: 'api' },
      { id: 'a3', name: 'old-3', keyPrefix: 'wm_ccccc', createdAt: 3, keyKind: 'api' },
    ];
    openApiKeysPage();
    await keysLoaded();

    const rows = [...list().querySelectorAll<HTMLElement>('.api-keys-item')];
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.textContent).toContain('Desktop access');
      expect(row.querySelector('.api-keys-revoke-btn')).not.toBeNull();
    }
    expect(count()?.textContent).toContain('3 of 2');
    expect(createButton()!.disabled).toBe(true);
    expect(panel().textContent).toContain('Revoke 1 key');
  });

  it.each([
    ['DESKTOP_KEY_LIMIT_REACHED', 'Your plan allows 2 desktop keys'],
    ['DESKTOP_KEYS_DISABLED', "Desktop keys aren't available yet"],
    ['DESKTOP_KEY_ACCESS_REQUIRED', 'Desktop keys need an active Pro or Pro Business plan'],
    ['INVALID_API_KEY_SCOPES', 'Desktop keys cannot have API scopes'],
    ['service_unavailable', 'Key creation is temporarily unavailable'],
    ['unauthenticated', 'Your session expired'],
    ['Too many requests', 'Too many key creation attempts'],
    ['ACCOUNT_DELETION_IN_PROGRESS', 'account deletion is in progress'],
  ])('maps %s to a clear message in desktop mode', async (code, message) => {
    createApiKey.mockImplementationOnce(async () => {
      throw new Error(code);
    });
    openApiKeysPage();
    await keysLoaded();

    nameInput()!.value = 'laptop';
    createButton()!.click();
    const error = internal.overlay.querySelector<HTMLElement>('#usApiKeysError')!;
    await vi.waitFor(() => expect(error.textContent).toContain(message));
    expect(error.textContent).not.toContain(code);
  });

  it.each([
    ['service_unavailable', 'Key creation is temporarily unavailable'],
    ['unauthenticated', 'Your session expired'],
    ['Too many requests', 'Too many key creation attempts'],
    ['ACCOUNT_DELETION_IN_PROGRESS', 'account deletion is in progress'],
    ['KEY_LIMIT_REACHED', 'Maximum of 5 active keys reached'],
    ['API_ACCESS_REQUIRED', 'API keys require an API access subscription'],
  ])('maps %s to a clear message in API key mode', async (code, message) => {
    entitlementState = apiStarterState();
    createApiKey.mockImplementationOnce(async () => {
      throw new Error(code);
    });
    openApiKeysPage();
    await keysLoaded();

    nameInput()!.value = 'prod-bot';
    createButton()!.click();
    const error = internal.overlay.querySelector<HTMLElement>('#usApiKeysError')!;
    await vi.waitFor(() => expect(error.textContent).toContain(message));
    expect(error.textContent).not.toContain(code);
  });
});
