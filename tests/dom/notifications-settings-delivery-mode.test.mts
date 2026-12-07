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
import { CLOUD_PREFS_READY_EVENT } from '@/utils/cloud-prefs-events';

import { initTestI18n } from './helpers/i18n.mts';

const MODE_USER = { id: 'user_mode', email: 'mode@worldmonitor.test' };
const gate = vi.hoisted(() => ({ tier: true, cloudPrefsReady: true, user: null as { id: string; email: string } | null }));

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
  getCurrentClerkUser: () => gate.user,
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
  localStorage.setItem('wm-last-signed-in-as', 'user_mode');
  localStorage.removeItem('wm-market-device-watchlist-v1');
  gate.tier = true;
  gate.cloudPrefsReady = true;
  gate.user = MODE_USER;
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
    { scope: 'custom entries with no eligible catalog picks', catalogSelection: ['^GSPC'], entries: [{ symbol: 'AAPL' }, { symbol: 'MSFT' }], tickers: ['AAPL', 'MSFT'] },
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
    channelMocks.saveAlertRules.mockResolvedValue({ enabled: true });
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
    expect(channelMocks.saveAlertRules.mock.calls[0]?.[0]).toMatchObject({ eventTypes: ['watchlist_story_alert'], tickers: undefined });
    expect(channelMocks.saveAlertRules.mock.calls[1]?.[0]).toMatchObject({ eventTypes: [], tickers: [] });
    expect(channelMocks.saveWatchlistAlertScope).toHaveBeenCalledExactlyOnceWith({
      variant: 'full', tickers, expectedWatchlistTickers: [],
    }, 'user_mode', undefined);
  });

  it('reflects a stored watchlist opt-in in the toggle', async () => {
    const container = await mount(rule({ digestMode: 'realtime', sensitivity: 'critical', eventTypes: ['watchlist_story_alert'] }));
    expect(q<HTMLInputElement>(container, '#usWatchlistAlerts').checked).toBe(true);
  });

  it('includes the default displayed stocks when enabling alerts without a saved selection', async () => {
    setMarketWatchlistPreferences({ catalogSelection: null, entries: [{ symbol: 'PLTR' }] });
    channelMocks.saveAlertRules.mockResolvedValue({ enabled: true });
    const container = await mount(rule({ digestMode: 'realtime', sensitivity: 'critical' }));
    const toggle = q<HTMLInputElement>(container, '#usWatchlistAlerts');
    vi.useFakeTimers();
    toggle.checked = true;
    change(toggle);
    await vi.advanceTimersByTimeAsync(1000);
    vi.useRealTimers();

    const tickers = channelMocks.saveWatchlistAlertScope.mock.calls[0]?.[0].tickers;
    expect(tickers[0]).toBe('PLTR');
    expect(tickers).toEqual(expect.arrayContaining(['NVDA', 'AAPL', 'MSFT']));
    expect(tickers).not.toContain('^GSPC');
  });

  it('leaves an enabled watchlist scope out of unrelated rule and delivery saves', async () => {
    setMarketWatchlistPreferences({ catalogSelection: ['NVDA'], entries: [] });
    channelMocks.saveAlertRules.mockResolvedValue({ enabled: true });
    channelMocks.setNotificationConfig.mockResolvedValue({ enabled: true });
    const container = await mount(rule({ digestMode: 'realtime', sensitivity: 'critical', eventTypes: ['watchlist_story_alert'], tickers: ['NVDA'] }));
    vi.useFakeTimers();
    const chokepoint = q<HTMLInputElement>(container, '#usChokepointAlerts');
    chokepoint.checked = true;
    change(chokepoint);
    await vi.advanceTimersByTimeAsync(1000);
    const digestMode = q<HTMLSelectElement>(container, '#usDigestMode');
    digestMode.value = 'daily';
    change(digestMode);
    await vi.advanceTimersByTimeAsync(800);
    vi.useRealTimers();

    expect(channelMocks.saveAlertRules.mock.calls[0]?.[0]).toMatchObject({ tickers: undefined });
    expect(channelMocks.setNotificationConfig.mock.calls[0]?.[0]).toMatchObject({ tickers: undefined });
    expect(channelMocks.saveWatchlistAlertScope).not.toHaveBeenCalled();
  });

  it('uses the latest watchlist when an opt-in save finishes after a watchlist edit and panel close', async () => {
    setMarketWatchlistPreferences({ catalogSelection: ['NVDA'], entries: [] });
    let finishSave!: (result: { enabled: boolean }) => void;
    const pendingSave = new Promise<{ enabled: boolean }>((resolve) => { finishSave = resolve; });
    channelMocks.saveAlertRules.mockReturnValueOnce(pendingSave);
    const container = await mount(rule({ digestMode: 'realtime', sensitivity: 'critical' }));
    vi.useFakeTimers();
    const toggle = q<HTMLInputElement>(container, '#usWatchlistAlerts');
    toggle.checked = true;
    change(toggle);
    await vi.advanceTimersByTimeAsync(1000);
    vi.useRealTimers();
    cleanups.pop()?.();

    setMarketWatchlistPreferences({ catalogSelection: ['MSFT'], entries: [] });
    finishSave({ enabled: true });

    await vi.waitFor(() => expect(channelMocks.saveWatchlistAlertScope).toHaveBeenCalledExactlyOnceWith({
      variant: 'full', tickers: ['MSFT'], expectedWatchlistTickers: [],
    }, 'user_mode', undefined));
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

  it.each([
    { catalogSelection: ['AAPL'], entries: [{ symbol: 'AAPL' }], tickers: ['AAPL'] },
    { catalogSelection: ['NVDA'], entries: [...nearLimitEntries, { symbol: 'TEST49' }], tickers: [...nearLimitEntries.map((entry) => entry.symbol), 'TEST49'] },
  ])('repairs empty rules when catalog selection $catalogSelection adds no new ticker', async ({ catalogSelection, entries, tickers }) => {
    setMarketWatchlistPreferences({ catalogSelection, entries });
    await mount(rule({ digestMode: 'realtime', sensitivity: 'critical', eventTypes: ['watchlist_story_alert'], tickers: [] }));

    expect(channelMocks.saveWatchlistAlertScope).toHaveBeenCalledExactlyOnceWith({
      variant: 'full', tickers, expectedWatchlistTickers: [],
    }, 'user_mode', expect.any(AbortSignal));
  });

  it('repairs an empty default watchlist rule', async () => {
    await mount(rule({ digestMode: 'realtime', sensitivity: 'critical', eventTypes: ['watchlist_story_alert'], tickers: [] }));

    expect(channelMocks.saveWatchlistAlertScope).toHaveBeenCalledExactlyOnceWith({
      variant: 'full', tickers: expect.arrayContaining(['NVDA', 'AAPL']), expectedWatchlistTickers: [],
    }, 'user_mode', expect.any(AbortSignal));
  });

  it.each(['no eligible tickers', 'a different stored scope', 'alerts disabled'])(
    'preserves the stored ticker scope with %s',
    async (scenario) => {
      setMarketWatchlistPreferences({ catalogSelection: scenario === 'no eligible tickers' ? ['^GSPC'] : ['NVDA'], entries: [] });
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
    window.dispatchEvent(new Event(CLOUD_PREFS_READY_EVENT));
    expect(channelMocks.saveWatchlistAlertScope).toHaveBeenCalledExactlyOnceWith({
      variant: 'full', tickers: ['NVDA'], expectedWatchlistTickers: [],
    }, 'user_mode', expect.any(AbortSignal));
  });

  it('preserves stored tickers during channel reconciliation when the local picks belong to a different account', async () => {
    localStorage.setItem('wm-last-signed-in-as', 'previous_user');
    setMarketWatchlistPreferences({ catalogSelection: ['MSFT'], entries: [{ symbol: 'PLTR' }] });
    const data = rule({ digestMode: 'realtime', sensitivity: 'critical', eventTypes: ['watchlist_story_alert'], tickers: [] });
    data.channels = [{ channelType: 'email', verified: true, linkedAt: 1, email: 'mode@worldmonitor.test' }];
    await mount(data);

    expect(channelMocks.saveWatchlistAlertScope).not.toHaveBeenCalled();
    expect(channelMocks.saveAlertRules).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      eventTypes: ['watchlist_story_alert'], channels: ['email'], tickers: undefined,
    }), expect.any(AbortSignal));
  });

  it('fills the ticker scope after a watchlist opt-in saved during preference sync', async () => {
    gate.cloudPrefsReady = false;
    channelMocks.saveAlertRules.mockResolvedValue({ enabled: true });
    const container = await mount(rule({ digestMode: 'realtime', sensitivity: 'critical' }));
    vi.useFakeTimers();
    const toggle = q<HTMLInputElement>(container, '#usWatchlistAlerts');
    toggle.checked = true;
    change(toggle);
    await vi.advanceTimersByTimeAsync(1000);
    vi.useRealTimers();
    expect(channelMocks.saveAlertRules).toHaveBeenCalledWith(expect.objectContaining({
      eventTypes: ['watchlist_story_alert'], tickers: undefined,
    }), expect.any(AbortSignal));
    expect(channelMocks.saveWatchlistAlertScope).not.toHaveBeenCalled();

    setMarketWatchlistPreferences({ catalogSelection: ['NVDA'], entries: [] });
    gate.cloudPrefsReady = true;
    window.dispatchEvent(new Event(CLOUD_PREFS_READY_EVENT));
    expect(channelMocks.saveWatchlistAlertScope).toHaveBeenCalledExactlyOnceWith({
      variant: 'full', tickers: ['NVDA'], expectedWatchlistTickers: [],
    }, 'user_mode', undefined);
  });

  it('retries opt-in scope initialization after a failed scope save', async () => {
    setMarketWatchlistPreferences({ catalogSelection: ['NVDA'], entries: [] });
    channelMocks.saveAlertRules.mockResolvedValue({ enabled: true });
    channelMocks.saveWatchlistAlertScope.mockRejectedValueOnce(new Error('offline'));
    const container = await mount(rule({ digestMode: 'realtime', sensitivity: 'critical' }));
    vi.useFakeTimers();
    const toggle = q<HTMLInputElement>(container, '#usWatchlistAlerts');
    toggle.checked = true;
    change(toggle);
    await vi.advanceTimersByTimeAsync(1000);
    const chokepoint = q<HTMLInputElement>(container, '#usChokepointAlerts');
    chokepoint.checked = true;
    change(chokepoint);
    await vi.advanceTimersByTimeAsync(1000);
    vi.useRealTimers();

    const scope = { variant: 'full', tickers: ['NVDA'], expectedWatchlistTickers: [] };
    expect(channelMocks.saveWatchlistAlertScope.mock.calls).toEqual([
      [scope, 'user_mode', undefined],
      [scope, 'user_mode', undefined],
    ]);
  });

  it('retries an opt-in once against a scope that changed before its save', async () => {
    setMarketWatchlistPreferences({ catalogSelection: ['NVDA'], entries: [] });
    channelMocks.saveAlertRules.mockResolvedValue({ enabled: true });
    channelMocks.saveWatchlistAlertScope.mockResolvedValueOnce(['MSFT']).mockResolvedValueOnce(['NVDA']);
    const container = await mount(rule({ digestMode: 'realtime', sensitivity: 'critical' }));
    vi.useFakeTimers();
    const toggle = q<HTMLInputElement>(container, '#usWatchlistAlerts');
    toggle.checked = true;
    change(toggle);
    await vi.advanceTimersByTimeAsync(1000);
    vi.useRealTimers();

    await vi.waitFor(() => expect(channelMocks.saveWatchlistAlertScope.mock.calls).toEqual([
      [{ variant: 'full', tickers: ['NVDA'], expectedWatchlistTickers: [] }, 'user_mode', undefined],
      [{ variant: 'full', tickers: ['NVDA'], expectedWatchlistTickers: ['MSFT'] }, 'user_mode', undefined],
    ]));
  });

  it('expects the repaired scope when alerts are turned off and back on', async () => {
    setMarketWatchlistPreferences({ catalogSelection: ['NVDA'], entries: [] });
    channelMocks.saveWatchlistAlertScope.mockResolvedValueOnce(['NVDA']);
    channelMocks.saveAlertRules.mockImplementation(async (state: { enabled: boolean }) => ({ enabled: state.enabled }));
    const container = await mount(rule({ digestMode: 'realtime', sensitivity: 'critical', eventTypes: ['watchlist_story_alert'], tickers: [] }));
    await vi.waitFor(() => expect(channelMocks.saveWatchlistAlertScope).toHaveBeenCalledTimes(1));

    setMarketWatchlistPreferences({ catalogSelection: ['MSFT'], entries: [] });
    vi.useFakeTimers();
    const enabled = q<HTMLInputElement>(container, '#usNotifEnabled');
    enabled.checked = false;
    change(enabled);
    await vi.advanceTimersByTimeAsync(1000);
    enabled.checked = true;
    change(enabled);
    await vi.advanceTimersByTimeAsync(1000);
    vi.useRealTimers();

    expect(channelMocks.saveWatchlistAlertScope).toHaveBeenLastCalledWith({
      variant: 'full', tickers: ['MSFT'], expectedWatchlistTickers: ['NVDA'],
    }, 'user_mode', undefined);
  });

  it.each([
    ['after the stale scope save settles', true],
    ['while the stale scope save is still in flight', false],
  ])('starts a re-enabled scope from the opt-out, not a stale scope save, re-enabled %s', async (_label, settleFirst) => {
    setMarketWatchlistPreferences({ catalogSelection: ['NVDA'], entries: [] });
    let settle!: (stored: string[]) => void;
    channelMocks.saveWatchlistAlertScope.mockImplementationOnce(() => new Promise((resolve) => { settle = resolve; }));
    channelMocks.saveAlertRules.mockResolvedValue({ enabled: true });
    const container = await mount(rule({ digestMode: 'realtime', sensitivity: 'critical', eventTypes: ['watchlist_story_alert'], tickers: [] }));
    expect(channelMocks.saveWatchlistAlertScope).toHaveBeenCalledTimes(1);

    vi.useFakeTimers();
    const toggle = q<HTMLInputElement>(container, '#usWatchlistAlerts');
    toggle.checked = false;
    change(toggle);
    await vi.advanceTimersByTimeAsync(1000);
    expect(channelMocks.saveAlertRules).toHaveBeenLastCalledWith(expect.objectContaining({ tickers: [] }), expect.any(AbortSignal));
    // The repair reached the server before the opt-out cleared the scope.
    if (settleFirst) {
      settle(['NVDA']);
      await vi.advanceTimersByTimeAsync(0);
    }
    toggle.checked = true;
    change(toggle);
    await vi.advanceTimersByTimeAsync(1000);
    if (!settleFirst) {
      settle(['NVDA']);
      await vi.advanceTimersByTimeAsync(0);
    }
    vi.useRealTimers();

    await vi.waitFor(() => expect(channelMocks.saveWatchlistAlertScope).toHaveBeenLastCalledWith({
      variant: 'full', tickers: ['NVDA'], expectedWatchlistTickers: [],
    }, 'user_mode', undefined));
    expect(channelMocks.saveWatchlistAlertScope).toHaveBeenCalledTimes(2);
  });

  it('initializes the scope when an opt-in follows an opt-out whose reply is slow', async () => {
    setMarketWatchlistPreferences({ catalogSelection: ['NVDA'], entries: [] });
    let settleOptOut!: (result: { enabled: boolean }) => void;
    channelMocks.saveAlertRules
      .mockImplementationOnce(() => new Promise((resolve) => { settleOptOut = resolve; }))
      .mockResolvedValue({ enabled: true });
    const container = await mount(rule({ digestMode: 'realtime', sensitivity: 'critical', eventTypes: ['watchlist_story_alert'], tickers: ['NVDA'] }));
    expect(channelMocks.saveWatchlistAlertScope).not.toHaveBeenCalled();

    vi.useFakeTimers();
    const toggle = q<HTMLInputElement>(container, '#usWatchlistAlerts');
    toggle.checked = false;
    change(toggle);
    await vi.advanceTimersByTimeAsync(1000);
    toggle.checked = true;
    change(toggle);
    await vi.advanceTimersByTimeAsync(1000);
    // The opt-in reply has arrived; the opt-out's arrives after it.
    settleOptOut({ enabled: true });
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();

    await vi.waitFor(() => expect(channelMocks.saveWatchlistAlertScope).toHaveBeenCalledExactlyOnceWith({
      variant: 'full', tickers: ['NVDA'], expectedWatchlistTickers: [],
    }, 'user_mode', undefined));
    expect(channelMocks.saveAlertRules.mock.calls.map(([state]) => state.eventTypes)).toEqual([[], ['watchlist_story_alert']]);
  });

  it('fills an opt-in scope when account preferences become ready after the panel closes', async () => {
    gate.cloudPrefsReady = false;
    setMarketWatchlistPreferences({ catalogSelection: ['NVDA'], entries: [] });
    channelMocks.saveAlertRules.mockResolvedValue({ enabled: true });
    const container = await mount(rule({ digestMode: 'realtime', sensitivity: 'critical' }));
    vi.useFakeTimers();
    const toggle = q<HTMLInputElement>(container, '#usWatchlistAlerts');
    toggle.checked = true;
    change(toggle);
    await vi.advanceTimersByTimeAsync(1000);
    vi.useRealTimers();
    cleanups.pop()?.();
    expect(channelMocks.saveWatchlistAlertScope).not.toHaveBeenCalled();

    gate.cloudPrefsReady = true;
    window.dispatchEvent(new Event(CLOUD_PREFS_READY_EVENT));
    expect(channelMocks.saveWatchlistAlertScope).toHaveBeenCalledExactlyOnceWith({
      variant: 'full', tickers: ['NVDA'], expectedWatchlistTickers: [],
    }, 'user_mode', undefined);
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
  it('loads unowned device picks as a draft and only syncs after Save', async () => {
    localStorage.setItem('wm-market-device-watchlist-v1', JSON.stringify({
      catalog: '["SAP"]', entries: '[{"symbol":"PLTR"}]',
    }));
    openWatchlistModal();
    q<HTMLButtonElement>(document.body, '#wmLoadDeviceWatchlist').click();

    expect(q(document.body, '[data-symbol="SAP"]').getAttribute('aria-checked')).toBe('true');
    expect(q(document.body, '[data-remove="PLTR"]')).toBeTruthy();
    expect(getCatalogSelection()).toBeNull();
    expect(channelMocks.syncWatchlistTickersToAlertRule).not.toHaveBeenCalled();

    q<HTMLButtonElement>(document.body, '#wmMarketSaveBtn').click();
    expect(getCatalogSelection()).toEqual(['SAP']);
    await vi.waitFor(() => expect(channelMocks.syncWatchlistTickersToAlertRule).toHaveBeenCalledExactlyOnceWith({
      catalogSelection: ['SAP'], entries: [{ symbol: 'PLTR' }],
    }, 'user_mode'));
  });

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

  it('keeps edits made while the same account finished signing in', async () => {
    gate.user = null;
    setMarketWatchlistPreferences({ catalogSelection: ['NVDA'], entries: [] });
    openWatchlistModal();
    gate.user = MODE_USER;
    q<HTMLButtonElement>(document.body, '[data-symbol="MSFT"]').click();
    q<HTMLButtonElement>(document.body, '#wmMarketSaveBtn').click();

    expect(getCatalogSelection()).toEqual(['MSFT', 'NVDA']);
    await vi.waitFor(() => expect(channelMocks.syncWatchlistTickersToAlertRule).toHaveBeenCalledExactlyOnceWith({
      catalogSelection: ['MSFT', 'NVDA'], entries: [],
    }, 'user_mode'));
  });

  it('drops edits of another account\'s picks when a different account finishes signing in', () => {
    gate.user = null;
    localStorage.setItem('wm-last-signed-in-as', 'previous_user');
    setMarketWatchlistPreferences({ catalogSelection: ['NVDA'], entries: [] });
    openWatchlistModal();
    gate.user = MODE_USER;
    localStorage.setItem('wm-last-signed-in-as', 'user_mode');
    q<HTMLButtonElement>(document.body, '[data-symbol="MSFT"]').click();
    q<HTMLButtonElement>(document.body, '#wmMarketSaveBtn').click();

    expect(getCatalogSelection()).toEqual(['NVDA']);
    expect(document.querySelector('#marketWatchlistModal')).toBeNull();
    expect(channelMocks.syncWatchlistTickersToAlertRule).not.toHaveBeenCalled();
  });

  it('exposes catalog picks as checkboxes and stops Escape handling after closing', () => {
    setMarketWatchlistPreferences({ catalogSelection: ['NVDA'], entries: [] });
    openWatchlistModal();
    expect(q(document.body, '[data-symbol="NVDA"]').getAttribute('role')).toBe('checkbox');
    const removeListener = vi.spyOn(document, 'removeEventListener');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(document.querySelector('#marketWatchlistModal')).toBeNull();
    expect(removeListener).toHaveBeenCalledWith('keydown', expect.any(Function));
    removeListener.mockRestore();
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
