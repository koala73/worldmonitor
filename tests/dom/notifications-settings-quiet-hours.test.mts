// Sentry WORLDMONITOR-16T: the From and To selects could hold the same hour.
// Each change auto-saves, and the server refused that window with a 500 the
// panel only logged, so the user's quiet hours silently did not save. The
// panel now says so under the selects and sends nothing until the hours
// differ.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChannelsData } from '@/services/notification-channels';

import { initTestI18n } from './helpers/i18n.mts';

const gate = vi.hoisted(() => ({ tier: true }));

const channelMocks = vi.hoisted(() => ({
  getChannelsData: vi.fn(),
  saveAlertRules: vi.fn(),
  setNotificationConfig: vi.fn(),
  setDigestSettings: vi.fn(),
  setQuietHours: vi.fn(),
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
  setQuietHours: channelMocks.setQuietHours,
  setDigestSettings: channelMocks.setDigestSettings,
  setNotificationConfig: channelMocks.setNotificationConfig,
  IncompatibleDeliveryError,
}));

vi.mock('@/services/clerk', () => ({
  getCurrentClerkUser: () => ({ id: 'user_qh', email: 'qh@worldmonitor.test' }),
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

vi.mock('@/services/market-watchlist', () => ({
  getMarketWatchlistEntries: () => [{ symbol: 'AAPL' }, { symbol: 'MSFT' }],
}));

vi.mock('@/utils/country-chip-picker', () => ({
  loadFollowedCountriesSafe: () => [],
  mountCountryChipPicker: () => ({ getValue: () => [], setValue: () => {}, destroy: () => {} }),
}));

vi.mock('uqr', () => ({ renderSVG: () => '<svg></svg>' }));

import { renderNotificationsSettings } from '@/services/notifications-settings';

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
  document.body.replaceChildren();
  gate.tier = true;
  channelMocks.getChannelsData.mockReset();
  channelMocks.saveAlertRules.mockReset().mockResolvedValue({});
  channelMocks.setNotificationConfig.mockReset().mockResolvedValue({});
  channelMocks.setDigestSettings.mockReset().mockResolvedValue(undefined);
  channelMocks.setQuietHours.mockReset().mockResolvedValue(undefined);
});

afterAll(() => {
  while (cleanups.length) cleanups.pop()?.();
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe('quiet hours with the same start and end hour', () => {
  const quiet = rule({ quietHoursEnabled: true, quietHoursStart: 22, quietHoursEnd: 7 });
  const error = (root: HTMLElement) => root.querySelector<HTMLElement>('#usQhDetails .us-notif-error');
  // The test DOM does not apply the rendered `selected` attribute, so set
  // the stored 22 → 7 window on the selects before each change.
  async function mountQuiet(): Promise<HTMLElement> {
    const container = await mount(quiet);
    q<HTMLSelectElement>(container, '#usQhStart').value = '22';
    q<HTMLSelectElement>(container, '#usQhEnd').value = '7';
    return container;
  }

  it('says so under the hours and does not save', async () => {
    const container = await mountQuiet();
    vi.useFakeTimers();
    const end = q<HTMLSelectElement>(container, '#usQhEnd');
    end.value = '22';
    change(end);
    expect(error(container)?.getAttribute('role')).toBe('alert');
    expect(error(container)?.textContent).toBe("Choose a different end hour. Quiet hours can't start and end at the same time.");
    for (const id of ['#usQhStart', '#usQhEnd']) {
      const select = q<HTMLSelectElement>(container, id);
      expect(select.getAttribute('aria-invalid')).toBe('true');
      expect(select.getAttribute('aria-describedby')).toBe(error(container)?.id);
    }
    expect(error(container)?.id).toBe('usQhError');
    await vi.advanceTimersByTimeAsync(1000);
    expect(channelMocks.setQuietHours).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('does not save the same hours when the panel closes', async () => {
    const container = await mountQuiet();
    vi.useFakeTimers();
    const start = q<HTMLSelectElement>(container, '#usQhStart');
    start.value = '7';
    change(start);
    cleanups.pop()!();
    await vi.advanceTimersByTimeAsync(1000);
    expect(channelMocks.setQuietHours).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('clears the message and saves once the hours differ', async () => {
    const container = await mountQuiet();
    vi.useFakeTimers();
    const end = q<HTMLSelectElement>(container, '#usQhEnd');
    end.value = '22';
    change(end);
    end.value = '6';
    change(end);
    expect(error(container)).toBeNull();
    for (const id of ['#usQhStart', '#usQhEnd']) {
      const select = q<HTMLSelectElement>(container, id);
      expect(select.hasAttribute('aria-invalid')).toBe(false);
      expect(select.hasAttribute('aria-describedby')).toBe(false);
    }
    await vi.advanceTimersByTimeAsync(1000);
    expect(channelMocks.setQuietHours).toHaveBeenCalledTimes(1);
    expect(channelMocks.setQuietHours.mock.calls[0]?.[0]).toMatchObject({ quietHoursEnabled: true, quietHoursStart: 22, quietHoursEnd: 6 });
    vi.useRealTimers();
  });

  it('saves turning quiet hours off even when the hours match', async () => {
    const container = await mountQuiet();
    vi.useFakeTimers();
    const end = q<HTMLSelectElement>(container, '#usQhEnd');
    end.value = '22';
    change(end);
    const enabled = q<HTMLInputElement>(container, '#usQhEnabled');
    enabled.checked = false;
    change(enabled);
    expect(error(container)).toBeNull();
    await vi.advanceTimersByTimeAsync(1000);
    expect(channelMocks.setQuietHours).toHaveBeenCalledTimes(1);
    expect(channelMocks.setQuietHours.mock.calls[0]?.[0]).toMatchObject({ quietHoursEnabled: false });
    vi.useRealTimers();
  });
});
