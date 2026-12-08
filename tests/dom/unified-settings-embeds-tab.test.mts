/**
 * Settings -> Embeds: self-serve `wme_` key minting.
 *
 * The gate is the point of this file. `embedAccess` and `apiAccess` are
 * different catalog flags and both Pro tiers ship `apiAccess: false`, so an
 * Embeds surface hung off the API Keys tab would be invisible to most of the
 * customers who bought embedding. These tests drive the real render/click
 * paths with each flag independently on and off.
 *
 * Harness mirrors unified-settings-theater-presets.test.mts: same module
 * mocks, same stub-config shape, same overlay activation flow.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { initTestI18n } from './helpers/i18n.mts';
import type { UnifiedSettingsConfig } from '@/components/UnifiedSettings';
import type { AuthSession } from '@/services/auth-state';
import type { EntitlementState } from '@/services/entitlements';
import type { EmbedKeyInfo } from '@/services/embed-keys';

const session: AuthSession = {
  user: { id: 'A', name: 'User A', email: 'a@example.com', role: 'pro' },
  isPending: false,
};

/** Mutated per test; every hasFeature() answer is read through this. */
const features = { apiAccess: false, mcpAccess: false, embedAccess: true };

const entitlementState: EntitlementState = {
  planKey: 'pro',
  features: {
    tier: 1,
    apiAccess: false,
    apiRateLimit: 0,
    maxDashboards: 10,
    prioritySupport: true,
    exportFormats: [],
    embedAccess: true,
  },
  validUntil: Date.now() + 86_400_000,
};

const entitlementListeners = vi.hoisted(() => new Set<(state: unknown) => void>());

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
  hasFeature: (flag: string) => Boolean((features as Record<string, boolean>)[flag]),
  hasEmbedAccessForAccount: (role: 'free' | 'pro' | undefined) => (
    role === 'pro' || features.embedAccess
  ),
  isEntitled: () => true,
  onEntitlementChange: (listener: (state: unknown) => void) => {
    entitlementListeners.add(listener);
    return () => entitlementListeners.delete(listener);
  },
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

vi.mock('@/config/feeds-meta', () => ({
  CANONICAL_FEEDS_META: {},
  INTEL_SOURCES_META: [],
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

vi.mock('@/config/variant', () => ({ SITE_VARIANT: 'full' }));

vi.mock('@/services/billing', () => ({
  getSubscription: () => null,
  isSubscriptionLoaded: () => true,
  onSubscriptionChange: () => () => {},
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

vi.mock('@/services/api-keys', () => ({
  createApiKey: vi.fn(),
  listApiKeys: vi.fn(),
  revokeApiKey: vi.fn(),
}));

const PLAINTEXT = `wme_${'ab12cd34ef'.repeat(4)}`;
let embedKeyRows: EmbedKeyInfo[] = [];
const createEmbedKey = vi.fn(async (name: string, allowedOrigins: string[] = []) => {
  embedKeyRows = [
    ...embedKeyRows,
    {
      id: 'ek_1', name, keyPrefix: PLAINTEXT.slice(0, 9), createdAt: 1_756_000_000_000,
      ...(allowedOrigins.length ? { allowedOrigins } : {}),
    },
  ];
  return { id: 'ek_1', name, keyPrefix: PLAINTEXT.slice(0, 9), key: PLAINTEXT };
});
const listEmbedKeys = vi.fn(async () => embedKeyRows);
const revokeEmbedKey = vi.fn(async (_keyId: string) => {});

vi.mock('@/services/embed-keys', async (importOriginal) => ({
  // The parser is pure and is what this page validates input with, so the
  // real one runs; the network calls are stubbed.
  parseEmbedAllowedOrigins: (await importOriginal<typeof import('@/services/embed-keys')>()).parseEmbedAllowedOrigins,
  createEmbedKey: (name: string, allowedOrigins?: string[]) => createEmbedKey(name, allowedOrigins),
  listEmbedKeys: () => listEmbedKeys(),
  revokeEmbedKey: (id: string) => revokeEmbedKey(id),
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

type SettingsInternals = {
  overlay: HTMLElement;
  rebuild(runEnter: boolean): void;
  handleAccountIdentityChange(userId: string): void;
};

let settings: InstanceType<typeof UnifiedSettings>;
let internal: SettingsInternals;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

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

const navRow = (id: string) =>
  internal.overlay.querySelector<HTMLButtonElement>(`[data-settings-nav="${id}"]`);
const panel = (id: string) =>
  internal.overlay.querySelector<HTMLElement>(`[data-settings-page="${id}"]`);

/** Open Settings, then reach the page the way a user does: its home row. */
function openPage(id: string): void {
  if (!internal.overlay.classList.contains('active')) settings.open();
  else internal.overlay.querySelector<HTMLButtonElement>('[data-settings-back]')!.click();
  navRow(id)!.click();
}

beforeAll(async () => {
  await initTestI18n();
});

beforeEach(() => {
  session.user = { id: 'A', name: 'User A', email: 'a@example.com', role: 'pro' };
  document.body.replaceChildren();
  storageValues.clear();
  vi.stubGlobal('localStorage', storage);
  features.apiAccess = false;
  features.mcpAccess = false;
  features.embedAccess = true;
  embedKeyRows = [];
  createEmbedKey.mockClear();
  listEmbedKeys.mockClear();
  revokeEmbedKey.mockClear();
  mount();
});

afterEach(() => {
  settings.destroy();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  document.body.replaceChildren();
});

describe('Settings -> Embeds page gating', () => {
  it('shows the page for a plan with embedAccess but no apiAccess', () => {
    // The load-bearing case: Pro sells embedding without REST access, and the
    // API Keys tab renders an upgrade CTA for exactly this account.
    openPage('embeds');

    expect(panel('embeds')).not.toBeNull();
    expect(panel('embeds')?.textContent).toContain('Create Embed Key');
    openPage('api-keys');
    expect(panel('api-keys')?.textContent).toContain('Upgrade to API Starter');
  });

  it('shows the page for a verified Clerk PRO role before Convex entitlement hydration', () => {
    features.embedAccess = false;
    openPage('embeds');

    expect(panel('embeds')?.textContent).toContain('Create Embed Key');
  });

  it('hides the page entirely without embedAccess, even with apiAccess', () => {
    session.user = { id: 'A', name: 'User A', email: 'a@example.com', role: 'free' };
    features.embedAccess = false;
    features.apiAccess = true;
    settings.open('embeds');

    expect(navRow('embeds')).toBeNull();
    expect(panel('embeds')).toBeNull();
    expect(internal.overlay.querySelector<HTMLElement>('[data-settings-home]')!.hidden).toBe(false);
    expect(navRow('api-keys')).not.toBeNull();
  });

});

describe('Settings -> Embeds row under a sidebar search', () => {
  it('keeps open pages when an unchanged entitlement arrives while the search hides the Embeds row', () => {
    openPage('embeds');
    const mounted = panel('embeds');
    const search = internal.overlay.querySelector<HTMLInputElement>('[data-settings-search]')!;
    search.value = 'ollama';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    expect(navRow('embeds')).toBeNull();

    entitlementListeners.forEach((listener) => listener(entitlementState));

    expect(panel('embeds')).toBe(mounted);
  });

  it('still remounts when embed access really goes away', () => {
    openPage('embeds');
    features.embedAccess = false;
    session.user = { id: 'A', name: 'User A', email: 'a@example.com', role: 'free' };

    entitlementListeners.forEach((listener) => listener(entitlementState));

    expect(navRow('embeds')).toBeNull();
    expect(panel('embeds')).toBeNull();
  });
});

describe('Settings -> Embeds key lifecycle', () => {
  const input = () => panel('embeds')!.querySelector<HTMLInputElement>('.embed-keys-name-input')!;
  const button = () => panel('embeds')!.querySelector<HTMLButtonElement>('.embed-keys-create-btn')!;
  const enter = (name = 'marketing-site') => {
    input().value = name;
    input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  };

  it('keeps one mint pending across repeated Enter and a rerender', async () => {
    const pending = deferred<Awaited<ReturnType<typeof createEmbedKey>>>();
    createEmbedKey.mockImplementationOnce(() => pending.promise);
    openPage('embeds');
    enter();
    enter();
    expect(createEmbedKey).toHaveBeenCalledTimes(1);
    internal.rebuild(false);
    expect(button().disabled).toBe(true);
    enter();
    expect(createEmbedKey).toHaveBeenCalledTimes(1);

    pending.resolve({ id: 'ek_1', name: 'marketing-site', keyPrefix: PLAINTEXT.slice(0, 9), key: PLAINTEXT });
    await vi.waitFor(() => expect(button().disabled).toBe(false));
    expect(input().value).toBe('');
    expect(internal.overlay.querySelector('#usEmbedKeysBanner')?.textContent).toContain(PLAINTEXT);
  });

  it('allows retry after a failed mint, including a rerender while pending', async () => {
    const pending = deferred<Awaited<ReturnType<typeof createEmbedKey>>>();
    createEmbedKey.mockImplementationOnce(() => pending.promise);
    openPage('embeds');
    enter();
    internal.rebuild(false);
    pending.reject(new Error('Temporary failure'));
    await vi.waitFor(() => expect(button().disabled).toBe(false));
    expect(internal.overlay.querySelector('#usEmbedKeysError')?.textContent).toContain('Temporary failure');
    enter();
    await vi.waitFor(() => expect(createEmbedKey).toHaveBeenCalledTimes(2));
  });

  it('does not let an old account completion unlock a new account mint or expose its key', async () => {
    const first = deferred<Awaited<ReturnType<typeof createEmbedKey>>>();
    const second = deferred<Awaited<ReturnType<typeof createEmbedKey>>>();
    createEmbedKey.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);
    openPage('embeds');
    enter('account-a');
    session.user = { id: 'B', name: 'User B', email: 'b@example.com', role: 'pro' };
    internal.handleAccountIdentityChange('B');
    enter('account-b');
    expect(createEmbedKey).toHaveBeenCalledTimes(2);
    first.resolve({ id: 'a', name: 'account-a', keyPrefix: 'wme_a', key: 'wme_account_a' });
    await first.promise;
    await Promise.resolve();
    expect(button().disabled).toBe(true);
    enter('account-b');
    expect(createEmbedKey).toHaveBeenCalledTimes(2);
    expect(internal.overlay.textContent).not.toContain('wme_account_a');
    second.resolve({ id: 'b', name: 'account-b', keyPrefix: 'wme_b', key: 'wme_account_b' });
    await vi.waitFor(() => expect(button().disabled).toBe(false));
    expect(internal.overlay.querySelector('#usEmbedKeysBanner')?.textContent).toContain('wme_account_b');
  });

  it('mints a key, shows the plaintext once, and keeps it out of the list', async () => {
    openPage('embeds');
    const input = panel('embeds')!.querySelector<HTMLInputElement>('.embed-keys-name-input')!;
    input.value = 'marketing-site';

    panel('embeds')!.querySelector<HTMLButtonElement>('.embed-keys-create-btn')!.click();
    await vi.waitFor(() => expect(listEmbedKeys).toHaveBeenCalled());

    expect(createEmbedKey).toHaveBeenCalledWith('marketing-site', []);

    const banner = internal.overlay.querySelector<HTMLElement>('#usEmbedKeysBanner')!;
    expect(banner.style.display).toBe('block');
    expect(banner.textContent).toContain(PLAINTEXT);
    expect(banner.textContent).toContain("won't be shown again");

    await vi.waitFor(() => {
      const list = internal.overlay.querySelector<HTMLElement>('#usEmbedKeysList')!;
      expect(list.textContent).toContain('marketing-site');
    });
    const list = internal.overlay.querySelector<HTMLElement>('#usEmbedKeysList')!;
    // The row shows the 9-char display prefix and nothing more; the plaintext
    // exists only in the banner and only until the next render.
    expect(list.textContent).toContain(PLAINTEXT.slice(0, 9));
    expect(list.textContent).not.toContain(PLAINTEXT);
    expect(input.value).toBe('');
  });

  it('revokes through the real click delegation once confirmed', async () => {
    embedKeyRows = [{ id: 'ek_9', name: 'old-site', keyPrefix: 'wme_00001', createdAt: 1 }];
    openPage('embeds');
    await vi.waitFor(() => expect(listEmbedKeys).toHaveBeenCalled());
    await vi.waitFor(() =>
      expect(internal.overlay.querySelector('.embed-keys-revoke-btn')).not.toBeNull(),
    );

    vi.stubGlobal('confirm', () => false);
    internal.overlay.querySelector<HTMLButtonElement>('.embed-keys-revoke-btn')!.click();
    expect(revokeEmbedKey).not.toHaveBeenCalled();

    const confirmRevoke = vi.fn((_message: string) => true);
    vi.stubGlobal('confirm', confirmRevoke);
    internal.overlay.querySelector<HTMLButtonElement>('.embed-keys-revoke-btn')!.click();
    await vi.waitFor(() => expect(revokeEmbedKey).toHaveBeenCalledWith('ek_9'));
    expect(confirmRevoke.mock.calls[0]?.[0]).toContain('New reads with this key will be denied within about a minute');
    expect(confirmRevoke.mock.calls[0]?.[0]).toContain('Already rendered paid-only panels remain visible until reload');
  });

  it('never sends a revoke to the API-key service, or a mint to the embed one', async () => {
    // The two tabs share a layout and a shape of handler. They must not share
    // a service: revoking here must not touch userApiKeys.
    const apiKeys = await import('@/services/api-keys');
    embedKeyRows = [{ id: 'ek_9', name: 'old-site', keyPrefix: 'wme_00001', createdAt: 1 }];
    openPage('embeds');
    await vi.waitFor(() =>
      expect(internal.overlay.querySelector('.embed-keys-revoke-btn')).not.toBeNull(),
    );

    vi.stubGlobal('confirm', () => true);
    internal.overlay.querySelector<HTMLButtonElement>('.embed-keys-revoke-btn')!.click();
    await vi.waitFor(() => expect(revokeEmbedKey).toHaveBeenCalled());

    expect(apiKeys.revokeApiKey).not.toHaveBeenCalled();
    expect(apiKeys.createApiKey).not.toHaveBeenCalled();
  });

  it('sends the allowed websites as bare origins and lists them on the key', async () => {
    openPage('embeds');
    input().value = 'marketing-site';
    const origins = panel('embeds')!.querySelector<HTMLTextAreaElement>('.embed-keys-origins-input')!;
    origins.value = 'https://acme.example/news, https://www.acme.example\nhttps://acme.example';
    button().click();

    await vi.waitFor(() => expect(createEmbedKey).toHaveBeenCalledTimes(1));
    expect(createEmbedKey).toHaveBeenCalledWith('marketing-site', ['https://acme.example', 'https://www.acme.example']);
    await vi.waitFor(() => {
      const list = internal.overlay.querySelector<HTMLElement>('#usEmbedKeysList')!;
      expect(list.textContent).toContain('Only on https://acme.example, https://www.acme.example');
    });
    expect(origins.value).toBe('');
  });

  it('keeps commas inside a pasted page URL and still splits comma-separated sites', async () => {
    openPage('embeds');
    input().value = 'reports';
    const origins = panel('embeds')!.querySelector<HTMLTextAreaElement>('.embed-keys-origins-input')!;
    origins.value = 'https://partner.example/report?ids=1,2\nhttps://a.example,https://b.example, https://c.example,';
    button().click();

    await vi.waitFor(() => expect(createEmbedKey).toHaveBeenCalledTimes(1));
    expect(createEmbedKey).toHaveBeenCalledWith('reports', [
      'https://partner.example', 'https://a.example', 'https://b.example', 'https://c.example',
    ]);
  });

  it('rejects an entry with no scheme before minting and keeps the form filled', async () => {
    openPage('embeds');
    input().value = 'marketing-site';
    const origins = panel('embeds')!.querySelector<HTMLTextAreaElement>('.embed-keys-origins-input')!;
    origins.value = 'acme.example';
    button().click();

    expect(createEmbedKey).not.toHaveBeenCalled();
    expect(internal.overlay.querySelector('#usEmbedKeysError')?.textContent)
      .toBe('"acme.example" is not a website address. Enter it as https://example.com.');
    expect(origins.value).toBe('acme.example');
    expect(input().value).toBe('marketing-site');
  });

  it('rejects a comma joined to a schemeless second site instead of storing one bad host', async () => {
    openPage('embeds');
    input().value = 'marketing-site';
    const origins = panel('embeds')!.querySelector<HTMLTextAreaElement>('.embed-keys-origins-input')!;
    origins.value = 'https://good.example,evil.example';
    button().click();

    expect(createEmbedKey).not.toHaveBeenCalled();
    expect(internal.overlay.querySelector('#usEmbedKeysError')?.textContent)
      .toBe('"https://good.example,evil.example" is not a website address. Enter it as https://example.com.');
  });

  it('labels a key without declared websites as usable anywhere', async () => {
    embedKeyRows = [{ id: 'ek_9', name: 'old-site', keyPrefix: 'wme_00001', createdAt: 1 }];
    openPage('embeds');
    await vi.waitFor(() => {
      expect(internal.overlay.querySelector('#usEmbedKeysList')?.textContent).toContain('Any website');
    });
  });
});
