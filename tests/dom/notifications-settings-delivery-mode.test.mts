// Runtime proof of the delivery-mode and sensitivity invariants in
// src/services/notifications-settings.ts (#8690, replacing the source-text
// checks in notifications-settings-ui-invariants.test.mjs).
//
// The server forbids (realtime, all) and (realtime, high). The panel keeps the
// user out of that pair: in realtime mode the two options are disabled and a
// switch into realtime snaps the selection to Critical only before the atomic
// save, which goes through setNotificationConfig so the pair is written in
// one request. The panel is gated on the entitlement snapshot (hasTier), so a
// Clerk role alone never unlocks writes the server would answer with 403.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { getCatalogSelection, resetMarketWatchlistPreferences, setMarketWatchlistPreferences } from '@/services/market-watchlist';
import type { ChannelsData } from '@/services/notification-channels';
import { CLOUD_PREFS_SIGN_IN_TERMINAL_EVENT } from '@/utils/cloud-prefs-events';

import { initTestI18n } from './helpers/i18n.mts';

const gate = vi.hoisted(() => ({ tier: true, cloudPrefsReady: true }));

const channelMocks = vi.hoisted(() => ({
  getChannelsData: vi.fn(),
  saveAlertRules: vi.fn(),
  setNotificationConfig: vi.fn(),
  saveWatchlistAlertScope: vi.fn(),
  setDigestSettings: vi.fn(),
  syncWatchlistTickersToAlertRule: vi.fn(),
}));

const { IncompatibleDeliveryError } = vi.hoisted(() => ({ IncompatibleDeliveryError: class IncompatibleDeliveryError extends Error {} }));

vi.mock('@/services/push-notifications', () => ({
  isWebPushSupported: () => false,
  getPushPermission: () => 'unsupported',
  subscribeToPush: vi.fn(),
  unsubscribeFromPush: vi.fn(),
}));

vi.mock('@/services/notification-channels', () => ({
  getChannelsData: channelMocks.getChannelsData,
  saveAlertRules: channelMocks.saveAlertRules,
  createPairingToken: vi.fn(),
  setEmailChannel: vi.fn(),
  setWebhookChannel: vi.fn(),
  startSlackOAuth: vi.fn(),
  startDiscordOAuth: vi.fn(),
  deleteChannel: vi.fn(),
  setQuietHours: vi.fn(),
  setDigestSettings: channelMocks.setDigestSettings,
  setNotificationConfig: channelMocks.setNotificationConfig,
  saveWatchlistAlertScope: channelMocks.saveWatchlistAlertScope,
  syncWatchlistTickersToAlertRule: channelMocks.syncWatchlistTickersToAlertRule,
  IncompatibleDeliveryError,
}));

vi.mock('@/services/clerk', () => ({
  getCurrentClerkUser: () => ({ id: 'user_mode', email: 'mode@worldmonitor.test' }),
}));

vi.mock('@/services/entitlements', () => ({
  hasTier: () => gate.tier,
  getEntitlementState: () => (gate.tier ? { features: { tier: 1 } } : null),
  onEntitlementChange: () => () => {},
  getEntitlementVerificationStatus: () => 'ready',
  onEntitlementVerificationChange: (cb: (status: string) => void) => {
    cb('ready');
    return () => {};
  },
}));

vi.mock('@/utils/cloud-prefs-sync', () => ({ cloudPrefsReadyForAccount: () => gate.cloudPrefsReady }));

vi.mock('@/utils/country-chip-picker', () => ({
  loadFollowedCountriesSafe: () => [],
  mountCountryChipPicker: () => ({ getValue: () => [], setValue: () => {}, destroy: () => {} }),
}));

vi.mock('uqr', () => ({ renderSVG: () => '<svg></svg>' }));

import { renderNotificationsSettings } from '@/services/notifications-settings';
import { openWatchlistModal } from '@/components/watchlist-modal';

const cleanups: Array<() => void> = [];

function rule(over: Partial<ChannelsData['alertRules'][number]> = {}): ChannelsData {
  return {
    channels: [],
    alertRules: [{ variant: 'full', enabled: true, eventTypes: [], sensitivity: 'all', channels: [], digestMode: 'daily', ...over }],
  };
}

async function mount(data: ChannelsData): Promise<HTMLElement> {
  channelMocks.getChannelsData.mockResolvedValue(data);
  const container = document.createElement('div');
  const rendered = renderNotificationsSettings({ isSignedIn: true });
  container.innerHTML = rendered.html;
  document.body.appendChild(container);
  cleanups.push(rendered.attach(container));
  await vi.waitFor(() => {
    expect(container.querySelector<HTMLElement>('#usNotifContent')?.style.display).toBe('block');
  });
  return container;
}

const q = <T extends HTMLElement>(root: HTMLElement, selector: string): T => {
  const el = root.querySelector<T>(selector);
  expect(el, selector).not.toBeNull();
  return el!;
};

function change(el: HTMLElement): void {
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

beforeAll(async () => {
  await initTestI18n();
});

beforeEach(() => {
  while (cleanups.length) cleanups.pop()?.();
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  document.body.replaceChildren();
  resetMarketWatchlistPreferences();
  gate.tier = true;
  gate.cloudPrefsReady = true;
  channelMocks.getChannelsData.mockReset();
  channelMocks.saveAlertRules.mockReset().mockResolvedValue({});
  channelMocks.setNotificationConfig.mockReset().mockResolvedValue({});
  channelMocks.saveWatchlistAlertScope.mockReset().mockResolvedValue(undefined);
  channelMocks.setDigestSettings.mockReset().mockResolvedValue(undefined);
  channelMocks.syncWatchlistTickersToAlertRule.mockReset().mockResolvedValue(undefined);
});

afterAll(() => {
  while (cleanups.length) cleanups.pop()?.();
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe('notification settings delivery mode and sensitivity', () => {
  it('renders sensitivity outside the realtime section and the watchlist toggle inside it', async () => {
    const container = await mount(rule({ digestMode: 'daily', sensitivity: 'all' }));
    const sensitivity = q<HTMLSelectElement>(container, '#usNotifSensitivity');
    const realtime = q(container, '#usRealtimeSection');
    const watchlist = q<HTMLInputElement>(container, '#usWatchlistAlerts');
    expect(realtime.contains(sensitivity)).toBe(false);
    expect(sensitivity.compareDocumentPosition(realtime) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(realtime.contains(watchlist)).toBe(true);
    expect(realtime.style.display).toBe('none');
    expect(sensitivity.value).toBe('all');
    expect(q<HTMLOptionElement>(container, '#usNotifSensitivity option[value="all"]').disabled).toBe(false);
    expect(q<HTMLOptionElement>(container, '#usNotifSensitivity option[value="high"]').disabled).toBe(false);
    expect(q(container, '#usSensitivityHint').style.display).toBe('none');
  });

  it('disables all and high and shows the hint when the stored rule is realtime', async () => {
    const container = await mount(rule({ digestMode: 'realtime', sensitivity: 'high' }));
    expect(q<HTMLOptionElement>(container, '#usNotifSensitivity option[value="all"]').disabled).toBe(true);
    expect(q<HTMLOptionElement>(container, '#usNotifSensitivity option[value="high"]').disabled).toBe(true);
    expect(q<HTMLSelectElement>(container, '#usNotifSensitivity').value).toBe('critical');
    const hint = q(container, '#usSensitivityHint');
    expect(hint.style.display).toBe('');
    expect(hint.textContent).toContain('Real-time delivery is for Critical events only');
    expect(q(container, '#usRealtimeSection').style.display).toBe('');
  });

  it.each(['all', 'high'] as const)('snaps %s to critical when switching into realtime and saves the pair atomically', async (initialSensitivity) => {
    const container = await mount(rule({ digestMode: 'daily', sensitivity: initialSensitivity }));
    vi.useFakeTimers();
    const mode = q<HTMLSelectElement>(container, '#usDigestMode');
    const sensitivity = q<HTMLSelectElement>(container, '#usNotifSensitivity');
    mode.value = 'realtime';
    change(mode);

    expect(sensitivity.value).toBe('critical');
    expect(q<HTMLOptionElement>(container, '#usNotifSensitivity option[value="all"]').disabled).toBe(true);
    expect(q<HTMLOptionElement>(container, '#usNotifSensitivity option[value="high"]').disabled).toBe(true);
    expect(q(container, '#usRealtimeSection').style.display).toBe('');
    const hint = q(container, '#usSensitivityHint');
    expect(hint.style.display).toBe('');
    const previousLabel = initialSensitivity === 'all' ? 'All events' : 'High & critical';
    expect(hint.textContent).toContain(`doesn't support ${previousLabel}`);

    await vi.advanceTimersByTimeAsync(800);
    expect(channelMocks.setNotificationConfig).toHaveBeenCalledTimes(1);
    expect(channelMocks.setNotificationConfig.mock.calls[0]?.[0]).toMatchObject({ digestMode: 'realtime', sensitivity: 'critical' });
    expect(channelMocks.setDigestSettings).not.toHaveBeenCalled();
    expect(channelMocks.saveAlertRules).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('flushes a pending delivery-mode change atomically when the panel closes (CodeRabbit)', async () => {
    const container = await mount(rule({ digestMode: 'daily', sensitivity: 'all' }));
    vi.useFakeTimers();
    const mode = q<HTMLSelectElement>(container, '#usDigestMode');
    mode.value = 'realtime';
    change(mode);
    // Close before the 800ms debounce fires. The flush must reuse the atomic
    // setNotificationConfig payload (snapped critical sensitivity included):
    // setDigestSettings would send realtime without a sensitivity and be
    // rejected as INCOMPATIBLE_DELIVERY against the stored 'all'.
    cleanups.pop()!();
    await vi.advanceTimersByTimeAsync(0);
    expect(channelMocks.setNotificationConfig).toHaveBeenCalledTimes(1);
    expect(channelMocks.setNotificationConfig.mock.calls[0]?.[0]).toMatchObject({ digestMode: 'realtime', sensitivity: 'critical' });
    expect(channelMocks.setDigestSettings).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('re-enables all and high and hides the hint when switching back to a digest cadence', async () => {
    const container = await mount(rule({ digestMode: 'realtime', sensitivity: 'critical', enabled: true }));
    vi.useFakeTimers();
    const mode = q<HTMLSelectElement>(container, '#usDigestMode');
    mode.value = 'daily';
    change(mode);
    expect(q<HTMLOptionElement>(container, '#usNotifSensitivity option[value="all"]').disabled).toBe(false);
    expect(q<HTMLOptionElement>(container, '#usNotifSensitivity option[value="high"]').disabled).toBe(false);
    expect(q(container, '#usSensitivityHint').style.display).toBe('none');
    expect(q(container, '#usRealtimeSection').style.display).toBe('none');
    await vi.advanceTimersByTimeAsync(800);
    expect(channelMocks.setNotificationConfig.mock.calls[0]?.[0]).toMatchObject({ digestMode: 'daily', sensitivity: 'critical' });
    vi.useRealTimers();
  });

  it('surfaces an IncompatibleDeliveryError from the atomic save in the hint', async () => {
    channelMocks.setNotificationConfig.mockRejectedValue(new IncompatibleDeliveryError('Real-time delivery is for Critical events only.'));
    const container = await mount(rule({ digestMode: 'daily', sensitivity: 'critical' }));
    vi.useFakeTimers();
    const mode = q<HTMLSelectElement>(container, '#usDigestMode');
    mode.value = 'realtime';
    change(mode);
    await vi.advanceTimersByTimeAsync(800);
    expect(q(container, '#usSensitivityHint').textContent).toBe('Real-time delivery is for Critical events only.');
    vi.useRealTimers();
  });

  const nearLimitEntries = Array.from({ length: 49 }, (_, index) => ({ symbol: `TEST${index}` }));

  it.each([
    { scope: 'catalog picks', catalogSelection: ['NVDA'], entries: [], tickers: ['NVDA'] },
    { scope: 'custom entries', catalogSelection: null, entries: [{ symbol: 'AAPL' }, { symbol: 'MSFT' }], tickers: ['AAPL', 'MSFT'] },
    {
      scope: 'both watchlist layers',
      catalogSelection: ['NVDA', 'MSFT', '^GSPC'],
      entries: [{ symbol: 'msft' }, { symbol: 'PLTR' }],
      tickers: ['MSFT', 'PLTR', 'NVDA'],
    },
    {
      scope: 'a watchlist over the alert ticker limit',
      catalogSelection: ['NVDA', 'MSFT'],
      entries: nearLimitEntries,
      tickers: [...nearLimitEntries.map((entry) => entry.symbol), 'NVDA'],
    },
  ])('saves and clears the ticker scope for $scope', async ({ catalogSelection, entries, tickers }) => {
    setMarketWatchlistPreferences({ catalogSelection, entries });
    const container = await mount(rule({ digestMode: 'realtime', sensitivity: 'critical' }));
    const toggle = q<HTMLInputElement>(container, '#usWatchlistAlerts');
    expect(toggle.checked).toBe(false);

    vi.useFakeTimers();
    toggle.checked = true;
    change(toggle);
    await vi.advanceTimersByTimeAsync(1000);

    toggle.checked = false;
    change(toggle);
    await vi.advanceTimersByTimeAsync(1000);
    vi.useRealTimers();

    expect(channelMocks.saveAlertRules).toHaveBeenCalledTimes(2);
    expect(channelMocks.saveAlertRules.mock.calls[0]?.[0]).toMatchObject({ eventTypes: ['watchlist_story_alert'], tickers });
    expect(channelMocks.saveAlertRules.mock.calls[1]?.[0]).toMatchObject({ eventTypes: [], tickers: [] });
  });

  it('reflects a stored watchlist opt-in in the toggle', async () => {
    const container = await mount(rule({ digestMode: 'realtime', sensitivity: 'critical', eventTypes: ['watchlist_story_alert'] }));
    expect(q<HTMLInputElement>(container, '#usWatchlistAlerts').checked).toBe(true);
  });

  it.each([{ storedTickers: [] }, { storedTickers: ['AAPL'] }])('repairs a legacy ticker scope $storedTickers on load', async ({ storedTickers }) => {
    const entries = storedTickers.map((symbol) => ({ symbol }));
    setMarketWatchlistPreferences({ catalogSelection: ['NVDA'], entries });
    const data = rule({
      digestMode: 'realtime', sensitivity: 'critical', eventTypes: ['watchlist_story_alert'], tickers: storedTickers,
    });
    data.alertRules.unshift({ ...data.alertRules[0]!, variant: 'finance', eventTypes: [] });
    const container = await mount(data);

    expect(q<HTMLInputElement>(container, '#usWatchlistAlerts').checked).toBe(true);
    expect(channelMocks.saveWatchlistAlertScope).toHaveBeenCalledExactlyOnceWith({
      variant: 'full', tickers: [...storedTickers, 'NVDA'], expectedWatchlistTickers: storedTickers,
    }, 'user_mode', expect.any(AbortSignal));
    expect(channelMocks.saveAlertRules).not.toHaveBeenCalled();
  });

  it.each(['no saved watchlist', 'a different stored scope', 'alerts disabled'])(
    'preserves the stored ticker scope with %s',
    async (scenario) => {
      if (scenario !== 'no saved watchlist') {
        setMarketWatchlistPreferences({ catalogSelection: ['NVDA'], entries: [] });
      }
      await mount(rule({
        enabled: scenario !== 'alerts disabled', digestMode: 'realtime', sensitivity: 'critical',
        eventTypes: ['watchlist_story_alert'], tickers: scenario === 'a different stored scope' ? ['MSFT'] : [],
      }));
      expect(channelMocks.saveWatchlistAlertScope).not.toHaveBeenCalled();
    },
  );

  it('waits for the account preferences before repairing a legacy rule', async () => {
    gate.cloudPrefsReady = false;
    setMarketWatchlistPreferences({ catalogSelection: ['MSFT'], entries: [] });
    await mount(rule({ digestMode: 'realtime', sensitivity: 'critical', eventTypes: ['watchlist_story_alert'] }));
    expect(channelMocks.saveWatchlistAlertScope).not.toHaveBeenCalled();

    setMarketWatchlistPreferences({ catalogSelection: ['NVDA'], entries: [] });
    gate.cloudPrefsReady = true;
    window.dispatchEvent(new Event(CLOUD_PREFS_SIGN_IN_TERMINAL_EVENT));
    expect(channelMocks.saveWatchlistAlertScope).toHaveBeenCalledExactlyOnceWith({
      variant: 'full', tickers: ['NVDA'], expectedWatchlistTickers: [],
    }, 'user_mode', expect.any(AbortSignal));
  });

  it('keeps the sign-in gate for signed-out visitors', async () => {
    gate.tier = false;
    const container = document.createElement('div');
    const rendered = renderNotificationsSettings({ isSignedIn: false });
    container.innerHTML = rendered.html;
    document.body.appendChild(container);
    cleanups.push(rendered.attach(container));
    expect(container.querySelector('#usNotifContent')).toBeNull();
    expect(container.querySelector('#usNotifUpgradeBtn')).not.toBeNull();
    expect(channelMocks.getChannelsData).not.toHaveBeenCalled();
  });
});

describe('watchlist editor story alert scope', () => {
  it('syncs a catalog edit for a signed-in free account', async () => {
    gate.tier = false;
    setMarketWatchlistPreferences({ catalogSelection: ['NVDA'], entries: [] });
    openWatchlistModal();
    q<HTMLButtonElement>(document.body, '[data-symbol="NVDA"]').click();
    q<HTMLButtonElement>(document.body, '[data-symbol="MSFT"]').click();
    q<HTMLButtonElement>(document.body, '#wmMarketSaveBtn').click();

    expect(getCatalogSelection()).toEqual(['MSFT']);
    await vi.waitFor(() => expect(channelMocks.syncWatchlistTickersToAlertRule).toHaveBeenCalledExactlyOnceWith({
      catalogSelection: ['MSFT'], entries: [],
    }, 'user_mode'));
  });

  it('names the excluded ticker and updates the notice when a slot opens', () => {
    const entries = Array.from({ length: 50 }, (_, index) => ({ symbol: `TEST${index}` }));
    setMarketWatchlistPreferences({ catalogSelection: ['NVDA'], entries });
    openWatchlistModal();
    const limit = q(document.body, '#wmWatchlistAlertLimit');
    expect(limit.hidden).toBe(false);
    expect(limit.textContent).toContain('NVDA');
    q<HTMLButtonElement>(document.body, '[data-remove="TEST0"]').click();
    expect(limit.hidden).toBe(true);
    q<HTMLButtonElement>(document.body, '#wmMarketCancelBtn').click();
  });
});
