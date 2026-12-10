// Runtime proof of the Notification Settings "Global beats" chip picker
// (PR #12288) in src/services/notifications-settings.ts: chips stay disabled
// until the saved beats load, a failed load offers Retry instead of a
// confident empty state, clicks add/remove through the followed-beats
// service, and a free account at its 1-beat cap is offered the upgrade.
// Harness mirrors notifications-settings-free-ladder.test.mts.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChannelsData } from '@/services/notification-channels';

import { initTestI18n } from './helpers/i18n.mts';

const gate = vi.hoisted(() => ({
  tier: false,
  trialEndsAt: null as number | null,
  trialPausedRealtime: false,
  // Mirrors the real service: when true, subscribing replays the current
  // snapshot synchronously before onEntitlementChange returns.
  replayOnSubscribe: false,
  listeners: [] as Array<(state: unknown) => void>,
  // Entitlement verification progress (#4273 pre-hydration hold): the real
  // onEntitlementVerificationChange always replays the current status
  // synchronously on subscribe, so this mock does too.
  verification: 'ready' as string,
  verificationListeners: [] as Array<(status: string) => void>,
}));

const channelMocks = vi.hoisted(() => ({
  getChannelsData: vi.fn(),
  saveAlertRules: vi.fn(),
  setNotificationConfig: vi.fn(),
  setDigestSettings: vi.fn(),
}));

const upgradeMocks = vi.hoisted(() => ({ openUpgradePlans: vi.fn() }));
const lifecycleMocks = vi.hoisted(() => ({
  canOfferSettingsDigestTrial: vi.fn<() => Promise<boolean>>().mockResolvedValue(false),
  startDigestTrialForUser: vi.fn(),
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
  setTeamsChannel: vi.fn(),
  sendChannelTest: vi.fn(),
  startSlackOAuth: vi.fn(),
  startDiscordOAuth: vi.fn(),
  deleteChannel: vi.fn(),
  setQuietHours: vi.fn(),
  setDigestSettings: channelMocks.setDigestSettings,
  setNotificationConfig: channelMocks.setNotificationConfig,
  IncompatibleDeliveryError,
}));

const clerkState = vi.hoisted(() => ({ id: 'user_ladder' as string | null }));

const beatMocks = vi.hoisted(() => ({
  loadFollowedBeats: vi.fn(),
  addBeat: vi.fn(),
  removeBeat: vi.fn(),
}));

vi.mock('@/services/followed-beats', () => ({
  WM_FOLLOWED_BEATS_CHANGED: 'wm-followed-beats-changed',
  loadFollowedBeats: beatMocks.loadFollowedBeats,
  addBeat: beatMocks.addBeat,
  removeBeat: beatMocks.removeBeat,
}));

vi.mock('@/services/clerk', () => ({
  getCurrentClerkUser: () =>
    (clerkState.id === null ? null : { id: clerkState.id, email: 'ladder@worldmonitor.test' }),
}));

vi.mock('@/services/entitlements', () => ({
  hasTier: () => gate.tier,
  getEntitlementState: () => {
    if (gate.tier) return { features: { tier: 1 } };
    if (gate.trialEndsAt !== null) {
      return {
        features: {
          tier: 0,
          alertDigestModes: ['realtime', 'daily'],
          aiDigestAccess: true,
          allowUnscopedDigest: true,
        },
        digestTrialStartedAt: gate.trialEndsAt - 7 * 24 * 60 * 60 * 1000,
        digestTrialEndsAt: gate.trialEndsAt,
        digestTrialPausedRealtime: gate.trialPausedRealtime,
      };
    }
    return null;
  },
  onEntitlementChange: (cb: (state: unknown) => void) => {
    gate.listeners.push(cb);
    if (gate.replayOnSubscribe && gate.tier) cb({ features: { tier: 1 } });
    return () => {
      gate.listeners = gate.listeners.filter(l => l !== cb);
    };
  },
  getEntitlementVerificationStatus: () => gate.verification,
  onEntitlementVerificationChange: (cb: (status: string) => void) => {
    gate.verificationListeners.push(cb);
    cb(gate.verification);
    return () => {
      gate.verificationListeners = gate.verificationListeners.filter(l => l !== cb);
    };
  },
}));

vi.mock('@/services/upgrade-flow', () => ({
  openUpgradePlans: upgradeMocks.openUpgradePlans,
}));

vi.mock('@/services/signup-lifecycle', () => ({
  canOfferSettingsDigestTrial: lifecycleMocks.canOfferSettingsDigestTrial,
  startDigestTrialForUser: lifecycleMocks.startDigestTrialForUser,
}));

vi.mock('uqr', () => ({ renderSVG: () => '<svg></svg>' }));

// The REAL country-chip-picker mounts here — the cap and scope-warning tests
// exercise its max/maxMessage contract end to end.
import { renderNotificationsSettings } from '@/services/notifications-settings';

const cleanups: Array<() => void> = [];

function data(over: Partial<ChannelsData> = {}): ChannelsData {
  return {
    channels: [],
    alertRules: [{
      variant: 'full', enabled: true, eventTypes: [], sensitivity: 'critical',
      channels: [], digestMode: 'realtime', countries: ['UA'],
    }],
    ...over,
  } as ChannelsData;
}

async function mount(channelsData: ChannelsData): Promise<HTMLElement> {
  channelMocks.getChannelsData.mockResolvedValue(channelsData);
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

beforeAll(async () => {
  await initTestI18n();
});

beforeEach(() => {
  while (cleanups.length) cleanups.pop()?.();
  document.body.replaceChildren();
  gate.tier = false;
  gate.replayOnSubscribe = false;
  gate.listeners = [];
  gate.verification = 'ready';
  gate.verificationListeners = [];
  clerkState.id = 'user_ladder';
  channelMocks.getChannelsData.mockReset();
  channelMocks.saveAlertRules.mockReset().mockResolvedValue({});
  channelMocks.setNotificationConfig.mockReset().mockResolvedValue({});
  channelMocks.setDigestSettings.mockReset().mockResolvedValue(undefined);
  upgradeMocks.openUpgradePlans.mockReset();
  beatMocks.loadFollowedBeats.mockReset().mockResolvedValue([]);
  beatMocks.addBeat.mockReset();
  beatMocks.removeBeat.mockReset();
});

afterAll(() => {
  while (cleanups.length) cleanups.pop()?.();
  document.body.replaceChildren();
  vi.useRealTimers();
});

const beatChip = (root: HTMLElement, id: string): HTMLButtonElement =>
  q<HTMLButtonElement>(root, `#usNotifBeatChips [data-notif-beat="${id}"]`);

describe('Notification Settings beat picker', () => {
  it('keeps chips disabled until the saved beats load, then marks the followed beat', async () => {
    let resolveLoad!: (beats: string[]) => void;
    beatMocks.loadFollowedBeats.mockReturnValue(new Promise((r) => { resolveLoad = r; }));
    const container = await mount(data());
    await vi.waitFor(() => expect(beatMocks.loadFollowedBeats).toHaveBeenCalled());
    expect(beatChip(container, 'energy').disabled).toBe(true);

    resolveLoad(['shipping']);
    await vi.waitFor(() => expect(beatChip(container, 'shipping').disabled).toBe(false));
    expect(beatChip(container, 'shipping').getAttribute('aria-pressed')).toBe('true');
    expect(beatChip(container, 'energy').getAttribute('aria-pressed')).toBe('false');
  });

  it('shows Retry instead of an empty picker when the load fails, and recovers', async () => {
    beatMocks.loadFollowedBeats.mockResolvedValueOnce(null).mockResolvedValueOnce(['cyber']);
    const container = await mount(data());
    const status = q(container, '#usNotifBeatStatus');
    await vi.waitFor(() => expect(status.textContent).toContain('Could not load your saved beats.'));
    expect(beatChip(container, 'cyber').disabled).toBe(true);

    q<HTMLButtonElement>(status, 'button').click();
    await vi.waitFor(() => expect(beatChip(container, 'cyber').getAttribute('aria-pressed')).toBe('true'));
    expect(beatChip(container, 'cyber').disabled).toBe(false);
  });

  it('adds an unfollowed beat and removes a followed one', async () => {
    beatMocks.loadFollowedBeats.mockResolvedValue(['energy']);
    beatMocks.removeBeat.mockResolvedValue({ ok: true, beats: [], count: 0 });
    beatMocks.addBeat.mockResolvedValue({ ok: true, beats: ['macro'], count: 1 });
    const container = await mount(data());
    await vi.waitFor(() => expect(beatChip(container, 'energy').disabled).toBe(false));

    beatChip(container, 'energy').click();
    await vi.waitFor(() => expect(beatMocks.removeBeat).toHaveBeenCalledWith('energy'));
    await vi.waitFor(() => expect(beatChip(container, 'energy').getAttribute('aria-pressed')).toBe('false'));

    beatChip(container, 'macro').click();
    await vi.waitFor(() => expect(beatMocks.addBeat).toHaveBeenCalledWith('macro'));
    await vi.waitFor(() => expect(beatChip(container, 'macro').getAttribute('aria-pressed')).toBe('true'));
  });

  it('picks up beats merged from the signed-out picker after the first load', async () => {
    beatMocks.loadFollowedBeats.mockResolvedValue([]);
    const container = await mount(data());
    await vi.waitFor(() => expect(beatChip(container, 'energy').disabled).toBe(false));
    expect(beatChip(container, 'macro').getAttribute('aria-pressed')).toBe('false');

    window.dispatchEvent(new CustomEvent('wm-followed-beats-changed', { detail: { beats: ['macro', 'bogus'] } }));
    expect(beatChip(container, 'macro').getAttribute('aria-pressed')).toBe('true');
    expect(beatChip(container, 'energy').getAttribute('aria-pressed')).toBe('false');
  });

  it('enables the picker when a merge lands after the first load failed', async () => {
    beatMocks.loadFollowedBeats.mockResolvedValue(null);
    const container = await mount(data());
    const status = q(container, '#usNotifBeatStatus');
    await vi.waitFor(() => expect(status.textContent).toContain('Could not load your saved beats.'));

    window.dispatchEvent(new CustomEvent('wm-followed-beats-changed', { detail: { beats: ['cyber'] } }));
    expect(beatChip(container, 'cyber').getAttribute('aria-pressed')).toBe('true');
    expect(beatChip(container, 'cyber').disabled).toBe(false);
    expect(status.textContent).toBe('');
  });

  it('a merge during the first load enables working chips and is not overwritten by the older load', async () => {
    let resolveLoad!: (beats: string[]) => void;
    beatMocks.loadFollowedBeats.mockReturnValue(new Promise((r) => { resolveLoad = r; }));
    beatMocks.removeBeat.mockResolvedValue({ ok: true, beats: [], count: 0 });
    const container = await mount(data());
    await vi.waitFor(() => expect(beatMocks.loadFollowedBeats).toHaveBeenCalled());

    window.dispatchEvent(new CustomEvent('wm-followed-beats-changed', { detail: { beats: ['macro'] } }));
    expect(beatChip(container, 'macro').disabled).toBe(false);
    beatChip(container, 'macro').click();
    await vi.waitFor(() => expect(beatMocks.removeBeat).toHaveBeenCalledWith('macro'));
    await vi.waitFor(() => expect(beatChip(container, 'macro').getAttribute('aria-pressed')).toBe('false'));

    // The load began before the merge and the removal, so its result is older.
    resolveLoad(['energy']);
    await new Promise((r) => setTimeout(r, 0));
    expect(beatChip(container, 'energy').getAttribute('aria-pressed')).toBe('false');
    expect(beatChip(container, 'macro').getAttribute('aria-pressed')).toBe('false');
  });

  it('names the free cap and offers the upgrade when a second beat is refused', async () => {
    beatMocks.loadFollowedBeats.mockResolvedValue(['energy']);
    beatMocks.addBeat.mockResolvedValue({ ok: false, reason: 'FREE_CAP', currentCount: 1, limit: 1 });
    const container = await mount(data());
    await vi.waitFor(() => expect(beatChip(container, 'shipping').disabled).toBe(false));

    beatChip(container, 'shipping').click();
    const status = q(container, '#usNotifBeatStatus');
    await vi.waitFor(() => expect(status.textContent).toContain('Free plan includes 1 global beat'));
    expect(beatChip(container, 'shipping').getAttribute('aria-pressed')).toBe('false');
    expect(beatChip(container, 'energy').getAttribute('aria-pressed')).toBe('true');

    q<HTMLButtonElement>(status, '[data-ladder-upgrade]').click();
    await vi.waitFor(() => expect(upgradeMocks.openUpgradePlans).toHaveBeenCalled());
  });

  it('treats a followed beat as valid free-plan scope: hides scope warning, saves enabled=true, and auto-saves when a beat restores/empties scope (#9, #13)', async () => {
    beatMocks.loadFollowedBeats.mockResolvedValue(['energy']);
    beatMocks.removeBeat.mockResolvedValue({ ok: true, beats: [], count: 0 });
    beatMocks.addBeat.mockResolvedValue({ ok: true, beats: ['energy'], count: 1 });
    channelMocks.saveAlertRules.mockResolvedValue({ ok: true, enabled: true });

    const container = await mount(data({
      alertRules: [{
        variant: 'full', enabled: true, eventTypes: [], sensitivity: 'critical',
        channels: ['email'], digestMode: 'realtime', countries: [],
      }],
    }));
    await vi.waitFor(() => expect(beatChip(container, 'energy').getAttribute('aria-pressed')).toBe('true'));

    // With countries=[] and 1 followed beat, the scope warning is hidden.
    const warn = q(container, '#usCountryScopeWarn');
    expect(warn.hidden).toBe(true);

    // Removing the only beat empties scope on free plan -> shows warning and auto-saves enabled=false.
    beatChip(container, 'energy').click();
    await vi.waitFor(() => expect(channelMocks.saveAlertRules).toHaveBeenCalled());
    const pausedPayload = channelMocks.saveAlertRules.mock.lastCall?.[0] as { enabled?: boolean; countries?: string[] };
    expect(pausedPayload.countries).toEqual([]);
    expect(pausedPayload.enabled).toBe(false);
    expect(warn.hidden).toBe(false);

    // Adding a beat back restores scope -> hides warning and auto-saves enabled=true.
    beatChip(container, 'energy').click();
    await vi.waitFor(() => expect(channelMocks.saveAlertRules.mock.calls.length).toBeGreaterThanOrEqual(2));
    const resumedPayload = channelMocks.saveAlertRules.mock.lastCall?.[0] as { enabled?: boolean; countries?: string[] };
    expect(resumedPayload.countries).toEqual([]);
    expect(resumedPayload.enabled).toBe(true);
    expect(warn.hidden).toBe(true);
  });

  it('preserves enabled=true on save for an already-enabled beat-only free rule when beat loading fails', async () => {
    beatMocks.loadFollowedBeats.mockResolvedValue(null);
    channelMocks.saveAlertRules.mockResolvedValue({ ok: true, enabled: true });
    const container = await mount(data({
      alertRules: [{
        variant: 'full', enabled: true, eventTypes: [], sensitivity: 'critical',
        channels: ['email'], digestMode: 'realtime', countries: [],
      }],
    }));
    await vi.waitFor(() => expect(q(container, '#usNotifBeatStatus').textContent).toContain('Could not load your saved beats.'));
    // Trigger an unrelated save (toggling chokepoint alerts) and flush on close -> must NOT pause the beat-only rule.
    const chokepointToggle = q<HTMLInputElement>(container, '#usChokepointAlerts');
    chokepointToggle.checked = true;
    chokepointToggle.dispatchEvent(new Event('change', { bubbles: true }));
    cleanups.pop()?.();
    await vi.waitFor(() => expect(channelMocks.saveAlertRules).toHaveBeenCalled());
    const payload = channelMocks.saveAlertRules.mock.lastCall?.[0] as { enabled?: boolean; countries?: string[] };
    expect(payload.enabled).toBe(true);
    expect(payload.countries).toEqual([]);
  });
});
