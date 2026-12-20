// Runtime proof of the free alert ladder UI (#4273) in
// src/services/notifications-settings.ts.
//
// The backend ladder (capability gates + delivery clamp) shipped first; this
// suite pins the panel's side of the contract: a signed-in free account gets
// the panel clamped to the free rungs (critical-only, up to 3 countries,
// web push + email) with every paid rung rendered locked behind an upgrade
// CTA, autosaves never carry out-of-ladder values the server would 402, and
// the panel re-renders in place when the entitlement snapshot flips.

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

function change(el: HTMLElement): void {
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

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
});

afterAll(() => {
  while (cleanups.length) cleanups.pop()?.();
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe('free alert ladder UI (#4273)', () => {
  it('locks the paid channels behind upgrade CTAs and keeps the free ones connectable', async () => {
    const container = await mount(data());
    for (const type of ['slack', 'discord', 'telegram', 'teams', 'webhook']) {
      const row = q(container, `[data-channel-type="${type}"]`);
      expect(row.classList.contains('us-notif-ch-locked'), type).toBe(true);
      expect(row.querySelector('[data-ladder-upgrade]'), type).not.toBeNull();
      expect(row.textContent, type).toContain('Available on Pro');
    }
    // Email keeps its Link button; web push renders its (unsupported, in this
    // harness) row rather than a lock.
    expect(q(container, '[data-channel-type="email"]').querySelector('#usConnectEmail')).not.toBeNull();
    expect(q(container, '[data-channel-type="web_push"]').classList.contains('us-notif-ch-locked')).toBe(false);
    expect(container.querySelector('.us-notif-ladder-banner')).not.toBeNull();
  });

  it('marks digest cadences and non-critical sensitivities as Pro rungs', async () => {
    const container = await mount(data());
    for (const value of ['daily', 'twice_daily', 'weekly']) {
      const opt = q<HTMLOptionElement>(container, `#usDigestMode option[value="${value}"]`);
      expect(opt.disabled, value).toBe(true);
      expect(opt.textContent, value).toContain('(Pro)');
    }
    for (const value of ['all', 'high']) {
      const opt = q<HTMLOptionElement>(container, `#usNotifSensitivity option[value="${value}"]`);
      expect(opt.disabled, value).toBe(true);
      expect(opt.textContent, value).toContain('(Pro)');
    }
    expect(q(container, '#usSensitivityHint').textContent).toContain('Upgrade to Pro');
  });

  it('presents a legacy digest-mode row as realtime instead of unlocking the cadence', async () => {
    const container = await mount(data({
      alertRules: [{
        variant: 'full', enabled: true, eventTypes: [], sensitivity: 'critical',
        channels: [], digestMode: 'daily', countries: ['UA'],
      }],
    } as Partial<ChannelsData>));
    expect(q<HTMLSelectElement>(container, '#usDigestMode').value).toBe('realtime');
    expect(q(container, '#usRealtimeSection').style.display).toBe('');
  });

  it('caps the country picker at the free rung and names the upgrade', async () => {
    const container = await mount(data());
    const chips = Array.from(container.querySelectorAll<HTMLButtonElement>(
      '#usNotifCountryPicker [data-country-chip-row] .us-notif-country-chip:not(.us-notif-country-chip-on)',
    ));
    expect(chips.length).toBeGreaterThan(3);
    // Stored UA + two more fills the free cap of 3; the fourth is refused
    // where the user clicks, with the upgrade named.
    chips[0]!.click();
    container.querySelector<HTMLButtonElement>(
      '#usNotifCountryPicker .us-notif-country-chip:not(.us-notif-country-chip-on)',
    )!.click();
    const fourth = container.querySelector<HTMLButtonElement>(
      '#usNotifCountryPicker .us-notif-country-chip:not(.us-notif-country-chip-on)',
    )!;
    fourth.click();
    expect(container.querySelectorAll('#usNotifCountryPicker .us-notif-country-chip-on')).toHaveLength(3);
    const err = q(container, '#usNotifCountryPicker [data-country-error]');
    expect(err.hidden).toBe(false);
    expect(err.textContent).toContain('upgrade to Pro');
  });

  it('warns that alerts are paused while the free scope is empty', async () => {
    const container = await mount(data({
      alertRules: [{
        variant: 'full', enabled: true, eventTypes: [], sensitivity: 'critical',
        channels: [], digestMode: 'realtime', countries: [],
      }],
    } as Partial<ChannelsData>));
    const warn = q(container, '#usCountryScopeWarn');
    expect(warn.hidden).toBe(false);
    container.querySelector<HTMLButtonElement>(
      '#usNotifCountryPicker .us-notif-country-chip:not(.us-notif-country-chip-on)',
    )!.click();
    expect(warn.hidden).toBe(true);
  });

  it('persists a paused rule instead of an enabled save the server would reject when the scope empties', async () => {
    vi.useFakeTimers();
    const container = await mount(data());
    // Stored UA is the only selected country; removing it empties the scope.
    container.querySelector<HTMLButtonElement>(
      '#usNotifCountryPicker .us-notif-country-chip-on',
    )!.click();
    await vi.advanceTimersByTimeAsync(1000);
    const paused = channelMocks.saveAlertRules.mock.lastCall?.[0] as { enabled: boolean; countries: string[] };
    expect(paused.countries).toEqual([]);
    expect(paused.enabled).toBe(false);
    // Picking a country re-enables: the toggle still reads on.
    container.querySelector<HTMLButtonElement>(
      '#usNotifCountryPicker .us-notif-country-chip:not(.us-notif-country-chip-on)',
    )!.click();
    await vi.advanceTimersByTimeAsync(1000);
    const resumed = channelMocks.saveAlertRules.mock.lastCall?.[0] as { enabled: boolean; countries: string[] };
    expect(resumed.countries).toHaveLength(1);
    expect(resumed.enabled).toBe(true);
    vi.useRealTimers();
  });

  it('re-syncs stored channels on a paid load when a connected row is missing from the rule', async () => {
    gate.tier = true;
    // A free-plan autosave had dropped the connected Slack from the stored
    // rule; on a paid load the panel saves it back so delivery resumes.
    await mount(data({
      channels: [{ channelType: 'slack', verified: true, slackChannelName: 'alerts' }] as ChannelsData['channels'],
    } as Partial<ChannelsData>));
    await vi.waitFor(() => {
      expect(channelMocks.saveAlertRules).toHaveBeenCalled();
    });
    const payload = channelMocks.saveAlertRules.mock.lastCall?.[0] as { channels: string[] };
    expect(payload.channels).toContain('slack');
  });

  it('does not fire a re-sync save when the stored rule already carries the connected rows', async () => {
    gate.tier = true;
    await mount(data({
      channels: [{ channelType: 'slack', verified: true, slackChannelName: 'alerts' }] as ChannelsData['channels'],
      alertRules: [{
        variant: 'full', enabled: true, eventTypes: [], sensitivity: 'critical',
        channels: ['slack'], digestMode: 'realtime', countries: ['UA'],
      }],
    } as Partial<ChannelsData>));
    expect(channelMocks.saveAlertRules).not.toHaveBeenCalled();
  });

  it('keeps a legacy paid channel connected but out of the autosave payload', async () => {
    vi.useFakeTimers();
    const container = await mount(data({
      channels: [{ channelType: 'slack', verified: true, slackChannelName: 'alerts' }] as ChannelsData['channels'],
    } as Partial<ChannelsData>));
    const slackRow = q(container, '[data-channel-type="slack"]');
    expect(slackRow.classList.contains('us-notif-ch-on')).toBe(true);
    expect(slackRow.textContent).toContain('Delivery paused on your plan');
    expect(slackRow.querySelector('.us-notif-disconnect')).not.toBeNull();

    const toggle = q<HTMLInputElement>(container, '#usWatchlistAlerts');
    toggle.checked = true;
    change(toggle);
    await vi.advanceTimersByTimeAsync(1000);
    const payload = channelMocks.saveAlertRules.mock.lastCall?.[0] as { channels: string[] };
    expect(payload.channels).not.toContain('slack');
    vi.useRealTimers();
  });

  it('routes every ladder CTA to the plan picker', async () => {
    const container = await mount(data());
    container.querySelector<HTMLButtonElement>('.us-notif-ladder-banner [data-ladder-upgrade]')!.click();
    await vi.waitFor(() => {
      expect(upgradeMocks.openUpgradePlans).toHaveBeenCalledTimes(1);
    });
    container.querySelector<HTMLButtonElement>('[data-channel-type="slack"] [data-ladder-upgrade]')!.click();
    await vi.waitFor(() => {
      expect(upgradeMocks.openUpgradePlans).toHaveBeenCalledTimes(2);
    });
  });

  it('unlocks in place when the entitlement snapshot flips to paid', async () => {
    const container = await mount(data());
    expect(container.querySelector('.us-notif-ladder-banner')).not.toBeNull();
    gate.tier = true;
    for (const cb of [...gate.listeners]) cb({ features: { tier: 1 } });
    await vi.waitFor(() => {
      expect(container.querySelector('.us-notif-ladder-banner')).toBeNull();
      expect(container.querySelector('#usNotifContent')?.getAttribute('style')).toContain('block');
    });
    // The rebuilt panel is the paid surface: Slack offers Connect, digest
    // cadences are selectable.
    expect(container.querySelector('#usConnectSlack')).not.toBeNull();
    expect(container.querySelector<HTMLOptionElement>('#usDigestMode option[value="daily"]')?.disabled).toBe(false);
  });

  it('survives the synchronous subscribe replay when paid-ness flipped before a deferred attach', async () => {
    // The real onEntitlementChange replays the current snapshot before the
    // subscription returns. Render as free, flip to paid, THEN attach: the
    // replay must rebuild the panel instead of throwing on a not-yet-
    // initialized unsubscribe handle.
    gate.replayOnSubscribe = true;
    channelMocks.getChannelsData.mockResolvedValue(data());
    const rendered = renderNotificationsSettings({ isSignedIn: true });
    gate.tier = true;
    const container = document.createElement('div');
    container.innerHTML = rendered.html;
    document.body.appendChild(container);
    cleanups.push(rendered.attach(container));
    await vi.waitFor(() => {
      expect(container.querySelector('.us-notif-ladder-banner')).toBeNull();
      expect(container.querySelector('#usConnectSlack')).not.toBeNull();
    });
  });

  it('flushes a pending debounced save on close instead of dropping it', async () => {
    vi.useFakeTimers();
    const container = await mount(data());
    // Remove the only selected country: the panel shows "paused" at once and
    // schedules the enabled:false save behind the 800ms debounce.
    container.querySelector<HTMLButtonElement>(
      '#usNotifCountryPicker .us-notif-country-chip-on',
    )!.click();
    expect(channelMocks.saveAlertRules).not.toHaveBeenCalled();
    // Close the panel inside the debounce window: the pause must still be
    // persisted, and WITHOUT the panel's (now aborted) signal, which would
    // cancel the request it rode on.
    cleanups.pop()!();
    expect(channelMocks.saveAlertRules).toHaveBeenCalledTimes(1);
    const [payload, flushSignal] = channelMocks.saveAlertRules.mock.lastCall as [
      { enabled: boolean; countries: string[] },
      AbortSignal | undefined,
    ];
    expect(payload.enabled).toBe(false);
    expect(payload.countries).toEqual([]);
    expect(flushSignal).toBeUndefined();
    vi.useRealTimers();
  });

  it('does not re-send a save at close when the debounce already fired', async () => {
    // A fired debounce must null its handle; otherwise every close after a
    // completed edit flushes a duplicate write (Strix review 7).
    vi.useFakeTimers();
    const container = await mount(data());
    container.querySelector<HTMLButtonElement>(
      '#usNotifCountryPicker .us-notif-country-chip:not(.us-notif-country-chip-on)',
    )!.click();
    await vi.advanceTimersByTimeAsync(1000);
    expect(channelMocks.saveAlertRules).toHaveBeenCalledTimes(1);
    cleanups.pop()!();
    expect(channelMocks.saveAlertRules).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('skips the close-time flush when the Clerk session no longer matches the rendered account', async () => {
    // Direct A -> B multi-session switch: the host re-renders (aborting this
    // panel) while the DOM still holds A's form state. Flushing then would
    // write A's settings under B's token (Strix, CWE-488) — so it must not.
    vi.useFakeTimers();
    const container = await mount(data());
    container.querySelector<HTMLButtonElement>(
      '#usNotifCountryPicker .us-notif-country-chip-on',
    )!.click();
    clerkState.id = 'user_other_account';
    cleanups.pop()!();
    expect(channelMocks.saveAlertRules).not.toHaveBeenCalled();
    // The pending debounce must be CANCELLED, not merely left unflushed: a
    // timer surviving the switch fires with A's form state while authFetch
    // pins identity at dispatch time, writing it under B's session
    // (Strix review 17, CWE-488).
    await vi.advanceTimersByTimeAsync(2000);
    expect(channelMocks.saveAlertRules).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('holds the loading state while entitlement verification is pending, then renders the settled ladder', async () => {
    // `null` entitlement state is ambiguous (free, or paid still hydrating):
    // while verification is pending the panel must not render the free clamp
    // — an early autosave against it could narrow a paid account's stored
    // scope with nothing left to restore from.
    gate.verification = 'pending';
    channelMocks.getChannelsData.mockResolvedValue(data());
    const rendered = renderNotificationsSettings({ isSignedIn: true });
    const container = document.createElement('div');
    container.innerHTML = rendered.html;
    document.body.appendChild(container);
    cleanups.push(rendered.attach(container));
    expect(container.querySelector('#usNotifLoading')).not.toBeNull();
    expect(container.querySelector('.us-notif-ladder-banner')).toBeNull();
    expect(channelMocks.getChannelsData).not.toHaveBeenCalled();
    // Verification settles on a paid snapshot: the panel rebuilds as the
    // paid surface, never having exposed the free clamp.
    gate.tier = true;
    gate.verification = 'ready';
    for (const cb of [...gate.verificationListeners]) cb('ready');
    await vi.waitFor(() => {
      expect(container.querySelector('#usConnectSlack')).not.toBeNull();
    });
    expect(container.querySelector('.us-notif-ladder-banner')).toBeNull();
  });

  it('holds instead of clamping when verification is unavailable, then renders once a snapshot arrives', async () => {
    // 'unavailable' = no snapshot ever arrived (auth timeout, blocked socket).
    // Rendering the free clamp here let a PAID account's next autosave persist
    // a disabled rule, stripped channels and a three-country scope.
    gate.verification = 'unavailable';
    channelMocks.getChannelsData.mockResolvedValue(data());
    const rendered = renderNotificationsSettings({ isSignedIn: true });
    const container = document.createElement('div');
    container.innerHTML = rendered.html;
    document.body.appendChild(container);
    cleanups.push(rendered.attach(container));
    expect(q(container, '#usNotifLoading').textContent).toContain('Could not confirm your plan');
    expect(container.querySelector('.us-notif-ladder-banner')).toBeNull();
    expect(channelMocks.getChannelsData).not.toHaveBeenCalled();
    expect(channelMocks.saveAlertRules).not.toHaveBeenCalled();
    gate.tier = true;
    gate.verification = 'ready';
    for (const cb of [...gate.verificationListeners]) cb('ready');
    await vi.waitFor(() => {
      expect(container.querySelector('#usConnectSlack')).not.toBeNull();
    });
  });

  it('omits aiDigestEnabled from free saves so an upgrade does not read it as an opt-out', async () => {
    vi.useFakeTimers();
    const container = await mount(data());
    container.querySelector<HTMLButtonElement>(
      '#usNotifCountryPicker .us-notif-country-chip:not(.us-notif-country-chip-on)',
    )!.click();
    await vi.advanceTimersByTimeAsync(1000);
    const saved = channelMocks.saveAlertRules.mock.lastCall?.[0] as Record<string, unknown>;
    expect(saved).toBeDefined();
    expect('aiDigestEnabled' in saved && saved.aiDigestEnabled !== undefined).toBe(false);
    vi.useRealTimers();
  });

  it('locks the Pro-only watched-site, reservoir and intelligence-finding toggles and keeps their event types out of free saves', async () => {
    vi.useFakeTimers();
    const container = await mount(data({
      alertRules: [{
        variant: 'full', enabled: true, sensitivity: 'critical', channels: [], digestMode: 'realtime',
        countries: ['UA'],
        eventTypes: ['orbital_imaging_window', 'orbital_site_change', 'reservoir_level_alert', 'intelligence_finding'],
        orbitalSites: ['site-a'], reservoirAlert: { reservoirs: ['res-a'] },
      }],
    } as Partial<ChannelsData>));
    for (const id of ['#usOrbitalWindowAlerts', '#usOrbitalChangeAlerts', '#usReservoirAlerts', '#usFindingAlerts']) {
      const box = q<HTMLInputElement>(container, id);
      expect(box.disabled, id).toBe(true);
      expect(box.checked, id).toBe(false);
    }
    container.querySelector<HTMLButtonElement>(
      '#usNotifCountryPicker .us-notif-country-chip:not(.us-notif-country-chip-on)',
    )!.click();
    await vi.advanceTimersByTimeAsync(1000);
    const saved = channelMocks.saveAlertRules.mock.lastCall?.[0] as {
      eventTypes: string[]; orbitalSites?: string[]; reservoirAlert?: unknown;
    };
    expect(saved.eventTypes).toEqual([]);
    // Preserve-on-omit: the stored lists come back on upgrade.
    expect(saved.orbitalSites).toBeUndefined();
    expect(saved.reservoirAlert).toBeUndefined();
    vi.useRealTimers();
  });

  it('keeps the legacy digest conversion retryable until the digest write succeeds (CodeRabbit)', async () => {
    vi.useFakeTimers();
    const container = await mount(data({
      alertRules: [{
        variant: 'full', enabled: true, eventTypes: [], sensitivity: 'critical',
        channels: [], digestMode: 'daily', countries: ['UA'],
      }],
    } as Partial<ChannelsData>));
    // The picker re-renders its chips on every change, so re-query each time;
    // alternate add/remove to stay within the free 3-country cap. Each click
    // arms one rule autosave.
    const addChip = () => container.querySelector<HTMLButtonElement>(
      '#usNotifCountryPicker .us-notif-country-chip:not(.us-notif-country-chip-on)',
    )!.click();
    const removeChip = () => container.querySelector<HTMLButtonElement>(
      '#usNotifCountryPicker .us-notif-country-chip.us-notif-country-chip-on',
    )!.click();
    // 1. The rule save itself fails: the conversion must not be consumed.
    channelMocks.saveAlertRules.mockRejectedValueOnce(new Error('offline'));
    addChip();
    await vi.advanceTimersByTimeAsync(1000);
    expect(channelMocks.saveAlertRules).toHaveBeenCalledTimes(1);
    expect(channelMocks.setDigestSettings).not.toHaveBeenCalled();
    // 2. The rule save lands but the digest write fails: still pending.
    channelMocks.setDigestSettings.mockRejectedValueOnce(new Error('offline'));
    removeChip();
    await vi.advanceTimersByTimeAsync(1000);
    expect(channelMocks.saveAlertRules).toHaveBeenCalledTimes(2);
    expect(channelMocks.setDigestSettings).toHaveBeenCalledTimes(1);
    // 3. Both land: converted...
    addChip();
    await vi.advanceTimersByTimeAsync(1000);
    expect(channelMocks.setDigestSettings).toHaveBeenCalledTimes(2);
    expect((channelMocks.setDigestSettings.mock.lastCall?.[0] as { digestMode: string }).digestMode).toBe('realtime');
    // ...and done: a later save does not re-send it.
    removeChip();
    await vi.advanceTimersByTimeAsync(1000);
    expect(channelMocks.setDigestSettings).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it('completes the legacy digest conversion when the panel closes mid-debounce (CodeRabbit)', async () => {
    vi.useFakeTimers();
    const container = await mount(data({
      alertRules: [{
        variant: 'full', enabled: true, eventTypes: [], sensitivity: 'critical',
        channels: [], digestMode: 'daily', countries: ['UA'],
      }],
    } as Partial<ChannelsData>));
    container.querySelector<HTMLButtonElement>(
      '#usNotifCountryPicker .us-notif-country-chip:not(.us-notif-country-chip-on)',
    )!.click();
    // Close before the 800ms debounce fires: the abort-time flush sends the
    // rule save, and the conversion must follow it despite the aborted signal.
    cleanups.pop()!();
    await vi.advanceTimersByTimeAsync(0);
    expect(channelMocks.saveAlertRules).toHaveBeenCalledTimes(1);
    expect(channelMocks.setDigestSettings).toHaveBeenCalledTimes(1);
    expect((channelMocks.setDigestSettings.mock.lastCall?.[0] as { digestMode: string }).digestMode).toBe('realtime');
    vi.useRealTimers();
  });

  it('keeps the paid surface unchanged for a pro account', async () => {
    gate.tier = true;
    const container = await mount(data());
    expect(container.querySelector('.us-notif-ladder-banner')).toBeNull();
    expect(container.querySelector('.us-notif-ch-locked')).toBeNull();
    expect(container.querySelector('#usConnectSlack')).not.toBeNull();
    expect(container.querySelector('#usCountryScopeWarn')).toBeNull();
    expect(q<HTMLOptionElement>(container, '#usDigestMode option[value="daily"]').disabled).toBe(false);
  });

  it('unlocks daily digest during an active 7-day trial, keeps twice_daily/weekly locked, and locks live at expiry (#11548)', async () => {
    vi.useFakeTimers();
    const now = Date.parse('2026-12-10T12:00:00Z');
    vi.setSystemTime(now);
    gate.tier = false;
    gate.trialEndsAt = now + 5_000;

    const container = await mount(data({
      alertRules: [{
        variant: 'full', enabled: true, eventTypes: [], sensitivity: 'critical',
        channels: ['email'], digestMode: 'daily', countries: [],
      }],
    } as Partial<ChannelsData>));

    expect(container.querySelector('.us-notif-ladder-banner')?.textContent).toContain('7-day Pro digest trial active');
    expect(container.querySelector('.us-notif-ladder-banner')?.textContent).not.toContain('real-time alerts are paused');
    expect(q<HTMLOptionElement>(container, '#usDigestMode option[value="daily"]').disabled).toBe(false);
    expect(q<HTMLOptionElement>(container, '#usDigestMode option[value="twice_daily"]').disabled).toBe(true);
    expect(q<HTMLOptionElement>(container, '#usDigestMode option[value="weekly"]').disabled).toBe(true);
    // Unscoped daily digest during trial does NOT display the empty-country pause warning
    expect(container.querySelector<HTMLElement>('#usCountryScopeWarn')?.hidden).toBe(true);
    // Switching realtime -> daily keeps non-critical sensitivities locked (Pro)
    const modeSelect = q<HTMLSelectElement>(container, '#usDigestMode');
    modeSelect.value = 'realtime';
    modeSelect.dispatchEvent(new Event('change', { bubbles: true }));
    expect(container.querySelector<HTMLElement>('#usCountryScopeWarn')?.hidden).toBe(false);
    modeSelect.value = 'daily';
    modeSelect.dispatchEvent(new Event('change', { bubbles: true }));
    expect(container.querySelector<HTMLElement>('#usCountryScopeWarn')?.hidden).toBe(true);
    expect(q<HTMLOptionElement>(container, '#usNotifSensitivity option[value="all"]').disabled).toBe(true);
    expect(q<HTMLOptionElement>(container, '#usNotifSensitivity option[value="high"]').disabled).toBe(true);

    // Advance wall clock past trial expiry on the open tab: timer re-renders locked Pro upgrade state
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => {
      expect(q<HTMLOptionElement>(container, '#usDigestMode option[value="daily"]').disabled).toBe(true);
    });
    expect(container.querySelector('.us-notif-ladder-banner')?.textContent).toContain('Free plan:');
    expect(container.querySelector('[data-ladder-upgrade]')).not.toBeNull();

    gate.trialEndsAt = null;
    vi.useRealTimers();
  });

  it('tells a trial user whose real-time rule became the digest that real-time alerts are paused until it ends (#11548)', async () => {
    gate.tier = false;
    gate.trialEndsAt = Date.now() + 86_400_000;
    gate.trialPausedRealtime = true;
    try {
      const container = await mount(data({
        alertRules: [{
          variant: 'full', enabled: true, eventTypes: [], sensitivity: 'critical',
          channels: ['web_push', 'email'], digestMode: 'daily', countries: ['UA'],
        }],
      } as Partial<ChannelsData>));
      expect(container.querySelector('.us-notif-ladder-banner')?.textContent)
        .toContain('Your real-time alerts are paused while the trial digest runs and switch back on when it ends.');
    } finally {
      gate.trialEndsAt = null;
      gate.trialPausedRealtime = false;
    }
  });

  it('shows the Settings 7-day Pro digest trial CTA when eligible and starts with source="settings"', async () => {
    gate.tier = false;
    gate.trialEndsAt = null;
    lifecycleMocks.canOfferSettingsDigestTrial.mockResolvedValueOnce(true);
    lifecycleMocks.startDigestTrialForUser.mockResolvedValueOnce({
      ok: true,
      startedAt: 1_796_860_800_000,
      endsAt: 1_797_465_600_000,
      pausedRealtimeAlerts: false,
    });

    const container = await mount(data());
    const banner = container.querySelector<HTMLElement>('#usNotifDigestTrialBanner')!;
    const btn = container.querySelector<HTMLButtonElement>('#usNotifStartDigestTrialBtn')!;
    const statusEl = container.querySelector<HTMLElement>('#usNotifDigestTrialStatus')!;

    await vi.waitFor(() => {
      expect(banner.style.display).toBe('');
    });

    btn.click();
    await vi.waitFor(() => {
      expect(lifecycleMocks.startDigestTrialForUser).toHaveBeenCalledWith('user_ladder', 'settings');
      expect(btn.textContent).toBe('7-day trial active');
      expect(statusEl.textContent).toContain('Trial active through');
    });
  });

  it('keeps the Settings 7-day Pro digest trial CTA hidden when ineligible or in holdout', async () => {
    gate.tier = false;
    gate.trialEndsAt = null;
    lifecycleMocks.canOfferSettingsDigestTrial.mockResolvedValueOnce(false);

    const container = await mount(data());
    const banner = container.querySelector<HTMLElement>('#usNotifDigestTrialBanner')!;
    await vi.waitFor(() => {
      expect(lifecycleMocks.canOfferSettingsDigestTrial).toHaveBeenCalledWith('user_ladder');
    });
    expect(banner.style.display).toBe('none');
  });
});
