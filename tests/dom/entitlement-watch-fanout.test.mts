/**
 * The Convex watch path's listener fan-out (#5632 review follow-up).
 *
 * `tests/entitlement-listener-fanout.test.mts` proves the isolation itself, but
 * it can only reach `resetEntitlementState()` — the one emission site that
 * works without a Convex client. That leaves the site that actually matters
 * uncovered: reverting the watch callback to a raw `for (const cb of listeners)
 * cb(result)` loop keeps that suite green, so the guard's own regression would
 * be invisible. This file drives the real `initEntitlementSubscription` with
 * the Convex client stubbed, captures the update callback the module hands to
 * `onUpdate`, and invokes it — the same path a live snapshot takes.
 *
 * Lives under `tests/dom/` because that is the repo's only vitest project
 * covering `tests/`, and `vi.mock` is what makes the convex-client seam
 * stubbable; it needs no DOM of its own.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Snapshot = {
  planKey: string;
  features: { tier: number };
  validUntil: number;
  telegramReconnectRequired?: boolean;
  emailReconnectRequired?: boolean;
} | null;
type UpdateCallback = (result: Snapshot) => void;

/** The callback `initEntitlementSubscription` registers with `client.onUpdate`. */
let captured: UpdateCallback | null = null;
let unsubscribed = 0;
let watchCurrent = true;
let watchUserId = 'user_1';

vi.mock('@/services/convex-client', () => ({
  getConvexClient: async () => ({
    onUpdate: (_query: unknown, _args: unknown, cb: UpdateCallback) => {
      captured = cb;
      return { unsubscribe: () => unsubscribed++ };
    },
  }),
  getConvexApi: async () => ({ entitlements: { getEntitlementsForUser: 'q' } }),
  waitForConvexAuth: async () => true,
  waitForConvexAuthForUser: async () => true,
}));
vi.mock('@/services/clerk', () => ({
  getCurrentClerkUser: () => ({ id: watchUserId }),
}));
vi.mock('@/services/desktop-runtime', () => ({ isDesktopRuntime: vi.fn(() => false) }));
vi.mock('@/services/external-navigation', () => ({ openExternalUrl: vi.fn() }));

const {
  initEntitlementSubscription,
  destroyEntitlementSubscription,
  onEntitlementChange,
  getEntitlementState,
  resetEntitlementState,
} = await import('@/services/entitlements');

const PRO: Snapshot = { planKey: 'pro', features: { tier: 1 }, validUntil: Date.now() + 86_400_000 };

let cleanup: Array<() => void> = [];

beforeEach(async () => {
  captured = null;
  unsubscribed = 0;
  watchCurrent = true;
  watchUserId = 'user_1';
  cleanup = [];
  // `initialized` latches after the first success, so tear down between cases.
  destroyEntitlementSubscription();
  await initEntitlementSubscription('user_1', () => watchCurrent);
  expect(captured).not.toBeNull();
});

afterEach(() => {
  for (const off of cleanup) off();
  cleanup = [];
  resetEntitlementState();
  destroyEntitlementSubscription();
});

function subscribe(fn: (state: Snapshot) => void): void {
  cleanup.push(onEntitlementChange(fn as (s: unknown) => void));
}

describe('Convex watch fan-out (#5632)', () => {
  it('retires the reminder at the latest expiry without another watch update', async () => {
    const { mountChannelReconnectNotice } = await import('@/app/channel-reconnect-notice');
    vi.useFakeTimers();
    try {
      const root = document.createElement('div');
      const dispose = mountChannelReconnectNotice(root, vi.fn());
      cleanup.push(dispose);
      const pending = { ...PRO!, telegramReconnectRequired: true };
      captured!({ ...pending, validUntil: Date.now() + 100 });
      const month = 30 * 86_400_000;
      captured!({ ...pending, validUntil: Date.now() + month });
      vi.advanceTimersByTime(month);
      expect(root.childElementCount).toBe(1);
      vi.advanceTimersByTime(1);
      expect(root.childElementCount).toBe(0);
      captured!({ ...pending, validUntil: Date.now() + 100 });
      dispose();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens web notification settings instead of the desktop settings fallback', async () => {
    const { isDesktopRuntime } = await import('@/services/desktop-runtime');
    const { openExternalUrl } = await import('@/services/external-navigation');
    const { mountChannelReconnectNotice } = await import('@/app/channel-reconnect-notice');
    const root = document.createElement('div');
    const open = vi.fn();
    cleanup.push(mountChannelReconnectNotice(root, open));
    captured!({ ...PRO!, telegramReconnectRequired: true });
    vi.mocked(isDesktopRuntime).mockReturnValueOnce(true);
    root.querySelector('button')!.click();
    expect(openExternalUrl).toHaveBeenCalledWith('https://worldmonitor.app/dashboard?settings=notifications');
    expect(open).not.toHaveBeenCalled();
  });

  it('localizes the Telegram reminder and its accessible label', async () => {
    const { i18nEngine } = await import('@/services/i18n');
    const { mountChannelReconnectNotice } = await import('@/app/channel-reconnect-notice');
    const { telegramReconnect } = (await import('@/locales/es.json')).default;
    const previous = i18nEngine.language;
    i18nEngine.addResourceBundle('es', { telegramReconnect }, true, true);
    i18nEngine.changeLanguage('es');
    cleanup.push(() => i18nEngine.changeLanguage(previous));
    const root = document.createElement('div');
    cleanup.push(mountChannelReconnectNotice(root, vi.fn()));
    captured!({ ...PRO!, telegramReconnectRequired: true });
    expect(root.querySelector('aside')?.getAttribute('aria-label')).toBe(telegramReconnect.label);
    expect(root.querySelector('span')?.textContent).toBe(telegramReconnect.message);
    expect(root.querySelector('button')?.textContent).toBe(telegramReconnect.action);
  });

  it('shows one Telegram reminder, opens settings and clears on pairing, logout or teardown', async () => {
    const { mountChannelReconnectNotice } = await import('@/app/channel-reconnect-notice');
    const root = document.createElement('div');
    const open = vi.fn();
    const pending = { ...PRO!, telegramReconnectRequired: true };
    captured!(pending);
    const dispose = mountChannelReconnectNotice(root, open);
    cleanup.push(dispose);
    captured!(pending);
    expect(root.querySelectorAll('button')).toHaveLength(1);
    root.querySelector('button')!.click();
    expect(open).toHaveBeenCalledOnce();
    captured!(PRO);
    expect(root.childElementCount).toBe(0);
    captured!(pending);
    resetEntitlementState();
    expect(root.childElementCount).toBe(0);
    captured!(pending);
    dispose();
    captured!(pending);
    expect(root.childElementCount).toBe(0);
  });

  it('shows the email reminder on the free plan and stacks it with the Telegram one', async () => {
    const { mountChannelReconnectNotice } = await import('@/app/channel-reconnect-notice');
    const root = document.body.appendChild(document.createElement('div'));
    cleanup.push(() => root.remove());
    const open = vi.fn();
    cleanup.push(mountChannelReconnectNotice(root, open));
    // Email is a free channel: the free snapshot has no plan expiry to wait for.
    captured!({ planKey: 'free', features: { tier: 0 }, validUntil: 0, emailReconnectRequired: true });
    expect([...root.querySelectorAll('aside')].map(el => el.dataset.channel)).toEqual(['email']);
    expect(root.querySelector('span')?.textContent).toBe(
      'Email notifications are paused. Link your account email in notification settings.',
    );
    const emailButton = root.querySelector('button')!;
    emailButton.click();
    expect(open).toHaveBeenCalledOnce();
    captured!({ ...PRO!, telegramReconnectRequired: true, emailReconnectRequired: true });
    expect([...root.querySelectorAll('aside')].map(el => el.dataset.channel)).toEqual(['telegram', 'email']);
    // A rebuilt banner would drop keyboard focus from its button.
    expect(root.querySelector('[data-channel="email"] button')).toBe(emailButton);
    expect(root.querySelector('[data-channel="telegram"] span')?.textContent).toBe(
      'Telegram notifications are paused. Confirm your chat in notification settings.',
    );
    captured!({ ...PRO!, telegramReconnectRequired: true });
    expect([...root.querySelectorAll('aside')].map(el => el.dataset.channel)).toEqual(['telegram']);
    captured!(PRO);
    expect(root.childElementCount).toBe(0);
  });

  it('localizes the email reminder and its accessible label', async () => {
    const { i18nEngine } = await import('@/services/i18n');
    const { mountChannelReconnectNotice } = await import('@/app/channel-reconnect-notice');
    const { emailReconnect } = (await import('@/locales/es.json')).default;
    const previous = i18nEngine.language;
    i18nEngine.addResourceBundle('es', { emailReconnect }, true, true);
    i18nEngine.changeLanguage('es');
    cleanup.push(() => i18nEngine.changeLanguage(previous));
    const root = document.createElement('div');
    cleanup.push(mountChannelReconnectNotice(root, vi.fn()));
    captured!({ ...PRO!, emailReconnectRequired: true });
    expect(root.querySelector('aside')?.getAttribute('aria-label')).toBe(emailReconnect.label);
    expect(root.querySelector('span')?.textContent).toBe(emailReconnect.message);
    expect(root.querySelector('button')?.textContent).toBe(emailReconnect.action);
  });

  it('keeps notifying later listeners when an earlier one throws', () => {
    const order: string[] = [];
    subscribe(() => {
      order.push('first');
      throw new Error('listener blew up');
    });
    subscribe(() => order.push('second'));

    // The real path a live entitlement snapshot takes.
    expect(() => captured!(PRO)).not.toThrow();

    expect(order).toEqual(['first', 'second']);
  });

  it('still commits the snapshot when a listener throws', () => {
    // The throw must not strand `currentState` on the previous value — every
    // later reader (hasTier, isEntitled, the gates) reads that field directly.
    subscribe(() => {
      throw new Error('bad');
    });

    captured!(PRO);

    expect(getEntitlementState()).toEqual(PRO);
  });

  it('drops a late snapshot after the account handoff becomes stale', () => {
    const seen: Snapshot[] = [];
    subscribe((state) => seen.push(state));
    watchUserId = 'user_2';

    captured!(PRO);

    expect(getEntitlementState()).toBeNull();
    expect(seen).toEqual([]);
  });
});
