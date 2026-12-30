/**
 * Product-analytics opt-out (Settings → Display → Product analytics): once a
 * user turns it off, no Umami event, identity or pageview leaves the browser,
 * the tracker script is not loaded on later page loads, and a flag that
 * arrived by cloud sync is honoured even before `umami.disabled` is written.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/utils/after-paint', () => ({
  scheduleAfterFirstPaint: (fn: () => void) => fn(),
}));

type TestSession = { user: { id: string } | null; isPending: boolean };
const authListeners = new Set<(state: TestSession) => void>();
let currentSession: TestSession = { user: null, isPending: true };
vi.mock('@/services/auth-state', () => ({
  subscribeAuthState: (cb: (state: TestSession) => void) => {
    authListeners.add(cb);
    cb(currentSession);
    return () => authListeners.delete(cb);
  },
  getAuthState: () => currentSession,
}));
const { vercelInject } = vi.hoisted(() => ({ vercelInject: vi.fn() }));
vi.mock('@vercel/analytics', () => ({ inject: vercelInject }));

function emitAuth(state: TestSession): void {
  currentSession = state;
  for (const cb of authListeners) cb(state);
}

import {
  ANALYTICS_OPT_IN_EVENT,
  ANALYTICS_OPT_OUT_KEY,
  destroyAuthAnalytics,
  identifyUser,
  initAuthAnalytics,
  isAnalyticsHeldForAccountRestore,
  initAnalytics,
  isAnalyticsOptedOut,
  resetAnalyticsForTesting,
  setAnalyticsOptOut,
  track,
  trackAnalystDiscoveryAvailable,
} from '@/services/analytics';
import { initVercelAnalytics } from '@/bootstrap/secondary-startup';
import { renderPreferenceSection } from '@/services/preferences-content';

type BeforeSend = (type: string, payload: Record<string, unknown>) => unknown;
type Umami = { track: ReturnType<typeof vi.fn>; identify: ReturnType<typeof vi.fn> };

function hook(): BeforeSend {
  return (window as unknown as Record<string, BeforeSend>).__wmUmamiBeforeSend!;
}

function installTracker(): Umami {
  const umami = { track: vi.fn(), identify: vi.fn() };
  (window as unknown as { umami?: Umami }).umami = umami;
  return umami;
}

function trackerScriptsAppended(spy: { mock: { calls: unknown[][] } }): number {
  return spy.mock.calls.filter(([node]) => (node as HTMLScriptElement).src?.includes('abacus.worldmonitor.app')).length;
}

describe('product analytics opt-out', () => {
  let appendSpy: { mock: { calls: unknown[][] } };

  beforeEach(() => {
    localStorage.clear();
    appendSpy = vi.spyOn(document.head, 'appendChild').mockImplementation((node) => node);
    resetAnalyticsForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetAnalyticsForTesting();
    delete (window as unknown as { umami?: Umami }).umami;
    localStorage.clear();
  });

  it('sends events and identity while analytics is on', () => {
    const umami = installTracker();
    track('panel-view' as never, { panel: 'markets' });
    identifyUser('user_1', 'pro');
    expect(umami.track).toHaveBeenCalled();
    expect(umami.identify).toHaveBeenCalled();
    expect(hook).toBeTypeOf('function');
  });

  it('sends only known dashboard form outcomes and respects opt-out', () => {
    const umami = installTracker();
    sessionStorage.setItem('wm-content-attribution-v1', JSON.stringify({ campaign: 'fixture', capturedAt: Date.now() }));
    const emit = (status: string, action = 'open-sign-in') =>
      window.dispatchEvent(new CustomEvent('wm:auth-form-status', { detail: { status, action } }));
    emit('delayed');
    emit('recovered');
    emit('persistent', 'open-sign-up');
    emit('unknown');
    emit('persistent', 'unknown');
    sessionStorage.removeItem('wm-content-attribution-v1');
    setAnalyticsOptOut(true);
    emit('delayed');
    expect(umami.track.mock.calls).toEqual([
      ['auth-form-delayed', { action: 'open-sign-in' }],
      ['auth-form-recovered', { action: 'open-sign-in' }],
      ['auth-form-persistent', { action: 'open-sign-up' }],
    ]);
  });

  it('drops events, identity and queued calls after opting out', () => {
    track('panel-view' as never, { panel: 'queued-before-load' });
    setAnalyticsOptOut(true);
    const umami = installTracker();

    track('panel-view' as never, { panel: 'markets' });
    identifyUser('user_1', 'pro');

    expect(umami.track).not.toHaveBeenCalled();
    expect(umami.identify).not.toHaveBeenCalled();
    expect(localStorage.getItem(ANALYTICS_OPT_OUT_KEY)).toBe('1');
    expect(localStorage.getItem('umami.disabled')).toBe('1');
  });

  it('makes the before-send hook cancel pageviews the tracker sends on its own', () => {
    initAnalytics();
    expect(hook()('event', { url: '/dashboard' })).toEqual({ url: '/dashboard' });
    setAnalyticsOptOut(true);
    expect(hook()('event', { url: '/dashboard' })).toBeNull();
  });

  it('does not load the tracker on a page load that starts opted out', () => {
    localStorage.setItem(ANALYTICS_OPT_OUT_KEY, '1');
    initAnalytics();
    expect(trackerScriptsAppended(appendSpy)).toBe(0);
    // A flag that arrived by cloud sync also arms the tracker's own switch.
    expect(localStorage.getItem('umami.disabled')).toBe('1');
  });

  it('opting back in clears both flags and loads the tracker', () => {
    localStorage.setItem(ANALYTICS_OPT_OUT_KEY, '1');
    initAnalytics();
    setAnalyticsOptOut(false);
    expect(isAnalyticsOptedOut()).toBe(false);
    // An explicit '0', so the opt-in syncs past clients that omit the key.
    expect(localStorage.getItem(ANALYTICS_OPT_OUT_KEY)).toBe('0');
    expect(localStorage.getItem('umami.disabled')).toBeNull();
    expect(trackerScriptsAppended(appendSpy)).toBe(1);
  });

  it('records discovery once after opt-in when the earlier opportunity was opted out or discarded', () => {
    trackAnalystDiscoveryAvailable('free', 'mobile-strip'); // queued before the tracker loads
    expect(setAnalyticsOptOut(true)).toBe(true);
    trackAnalystDiscoveryAvailable('anonymous', 'floating-hud');
    const tracker = installTracker();
    const recheck = () => {
      trackAnalystDiscoveryAvailable('free', 'mobile-strip');
      trackAnalystDiscoveryAvailable('anonymous', 'floating-hud');
    };
    window.addEventListener(ANALYTICS_OPT_IN_EVENT, recheck);
    try {
      expect(tracker.track).not.toHaveBeenCalled();
      expect(setAnalyticsOptOut(false)).toBe(true);
      recheck();
      expect(tracker.track.mock.calls.filter(([event]) => event === 'analyst-discovery-available')).toEqual([
        ['analyst-discovery-available', { tier: 'free', surface: 'mobile-strip', deviceClass: 'mobile' }],
        ['analyst-discovery-available', { tier: 'anonymous', surface: 'floating-hud', deviceClass: 'desktop' }],
      ]);
    } finally {
      window.removeEventListener(ANALYTICS_OPT_IN_EVENT, recheck);
    }
  });

  it('retries discovery after queue eviction and deduplicates a sent event', () => {
    const discover = () => trackAnalystDiscoveryAvailable('anonymous', 'floating-hud');
    discover();
    for (let index = 0; index < 50; index += 1) track('search-open');
    const tracker = installTracker();

    discover();
    discover();
    expect(tracker.track).toHaveBeenCalledExactlyOnceWith(
      'analyst-discovery-available',
      { tier: 'anonymous', surface: 'floating-hud', deviceClass: 'desktop' },
    );
  });

  it('reports a write the browser refused instead of claiming the opt-out', () => {
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError');
    });
    expect(setAnalyticsOptOut(true)).toBe(false);
    expect(isAnalyticsOptedOut()).toBe(false);
  });

  it('reports failure when the browser exposes no storage at all', () => {
    vi.stubGlobal('localStorage', null);
    try {
      expect(setAnalyticsOptOut(true)).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('settings switch snaps back and says why when the opt-out cannot be saved', () => {
    const section = renderPreferenceSection('display', { isDesktopApp: false, onSettingSaved: vi.fn() });
    const root = document.createElement('div');
    root.innerHTML = section.html;
    document.body.appendChild(root);
    const detach = section.attach(root);
    try {
      const toggle = root.querySelector<HTMLInputElement>('#us-product-analytics')!;
      const error = root.querySelector<HTMLElement>('[data-product-analytics-save-error]')!;
      expect(toggle.checked).toBe(true);
      expect(error.hidden).toBe(true);

      const setItem = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
        throw new DOMException('blocked', 'SecurityError');
      });
      toggle.checked = false;
      toggle.dispatchEvent(new Event('change', { bubbles: true }));
      expect(toggle.checked).toBe(true);
      expect(error.hidden).toBe(false);
      expect(error.getAttribute('role')).toBe('alert');

      setItem.mockRestore();
      toggle.checked = false;
      toggle.dispatchEvent(new Event('change', { bubbles: true }));
      expect(toggle.checked).toBe(false);
      expect(error.hidden).toBe(true);
      expect(isAnalyticsOptedOut()).toBe(true);
    } finally {
      detach();
      root.remove();
    }
  });

  describe('waiting for the account restore on sign-in', () => {
    afterEach(() => {
      destroyAuthAnalytics();
      currentSession = { user: null, isPending: true };
    });

    function restoreFinished(accountId: string, outcome: 'synced' | 'error' | 'skipped' = 'synced'): void {
      window.dispatchEvent(new CustomEvent('wm:cloud-prefs-sign-in-terminal', {
        detail: { accountId, authGeneration: 1, handoffGeneration: 1, origin: 'sign-in', outcome },
      }));
    }

    it.each(['signed-in', 'signed-out', 'expired', 'rejected', 'opt-out', 'restored opt-out', 'slow', 'slow opt-out', 'slow switch'])(
      'counts only a fresh, consented hosted return once (%s)', async outcome => {
        const original = location.href;
        history.replaceState(null, '', '/dashboard');
        const umami = installTracker();
        const emit = (status: string) => window.dispatchEvent(new CustomEvent('wm:auth-form-status', {
          detail: { action: 'open-sign-up', status },
        }));
        try {
          if (outcome === 'opt-out') setAnalyticsOptOut(true);
          emit('hosted-click');
          if (outcome === 'rejected') emit('hosted-rejected');
          if (outcome === 'expired') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60_000);
          expect(umami.track.mock.calls.length).toBe(outcome === 'opt-out' ? 0 : 1);
          if (outcome !== 'opt-out') expect(umami.track).toHaveBeenCalledWith('auth-hosted-clicked', { action: 'open-sign-up' });
          if (outcome.startsWith('slow')) vi.useFakeTimers();
          initAnalytics({ waitForAccountRestore: true });
          initAuthAnalytics();
          if (outcome.startsWith('slow')) {
            vi.advanceTimersByTime(20_000);
            expect(isAnalyticsHeldForAccountRestore()).toBe(false);
          }
          if (outcome === 'signed-out') emitAuth({ user: null, isPending: false });
          emitAuth({ user: { id: 'fixture' }, isPending: false });
          await Promise.resolve();
          expect(umami.track).not.toHaveBeenCalledWith('auth-hosted-signed-in', expect.anything());
          if (outcome === 'slow switch') {
            emitAuth({ user: { id: 'other' }, isPending: false });
            restoreFinished('other');
            await Promise.resolve();
          }
          if (outcome === 'restored opt-out' || outcome === 'slow opt-out') localStorage.setItem(ANALYTICS_OPT_OUT_KEY, '1');
          restoreFinished('fixture');
          emitAuth({ user: { id: 'fixture' }, isPending: false });
          await Promise.resolve();
          expect(umami.track.mock.calls.filter(([event]) => event === 'auth-hosted-signed-in')).toEqual(
            outcome === 'signed-in' || outcome === 'slow' ? [['auth-hosted-signed-in', { action: 'open-sign-up' }]] : [],
          );
          expect(sessionStorage.getItem('wm-auth-hosted-return')).toBeNull();
        } finally {
          vi.useRealTimers();
          history.replaceState(null, '', original);
        }
      },
    );

    it('holds checkout attribution through initial restore and later account changes', () => {
      initAnalytics({ waitForAccountRestore: true });
      initAuthAnalytics();
      expect(isAnalyticsHeldForAccountRestore()).toBe(true);
      emitAuth({ user: { id: 'user_1' }, isPending: false });
      expect(isAnalyticsHeldForAccountRestore()).toBe(true);
      restoreFinished('user_1');
      expect(isAnalyticsHeldForAccountRestore()).toBe(false);
      emitAuth({ user: { id: 'user_2' }, isPending: false });
      expect(isAnalyticsHeldForAccountRestore()).toBe(true);
      restoreFinished('user_2', 'error');
      expect(isAnalyticsHeldForAccountRestore()).toBe(true);
      restoreFinished('user_2');
      expect(isAnalyticsHeldForAccountRestore()).toBe(false);
    });

    it('holds the tracker until the signed-in account\'s preferences are restored', () => {
      initAnalytics({ waitForAccountRestore: true });
      initAuthAnalytics();
      emitAuth({ user: { id: 'user_1' }, isPending: false });
      expect(trackerScriptsAppended(appendSpy)).toBe(0);

      restoreFinished('user_1');
      expect(trackerScriptsAppended(appendSpy)).toBe(1);
    });

    it('never loads the tracker when the restore brings back an opt-out', () => {
      initAnalytics({ waitForAccountRestore: true });
      initAuthAnalytics();
      emitAuth({ user: { id: 'user_1' }, isPending: false });
      localStorage.setItem(ANALYTICS_OPT_OUT_KEY, '1');
      restoreFinished('user_1');

      expect(trackerScriptsAppended(appendSpy)).toBe(0);
      expect(localStorage.getItem('umami.disabled')).toBe('1');
      // Opting back in later still loads it.
      setAnalyticsOptOut(false);
      expect(trackerScriptsAppended(appendSpy)).toBe(1);
    });

    it('loads at once for a signed-out visitor', () => {
      initAnalytics({ waitForAccountRestore: true });
      initAuthAnalytics();
      expect(trackerScriptsAppended(appendSpy)).toBe(0);
      emitAuth({ user: null, isPending: false });
      expect(trackerScriptsAppended(appendSpy)).toBe(1);
    });

    it('holds Vercel Analytics for the same restore, so a restored opt-out drops its first pageview', async () => {
      // A real macrotask: the dynamic import of the mocked module needs more than a few microtasks.
      const flush = () => new Promise((resolve) => setTimeout(resolve, 50));
      initAnalytics({ waitForAccountRestore: true });
      initAuthAnalytics();
      emitAuth({ user: { id: 'user_1' }, isPending: false });
      initVercelAnalytics();
      await flush();
      expect(vercelInject).not.toHaveBeenCalled();

      localStorage.setItem(ANALYTICS_OPT_OUT_KEY, '1');
      restoreFinished('user_1');
      await vi.waitFor(() => expect(vercelInject).toHaveBeenCalledTimes(1));
      const { beforeSend } = vercelInject.mock.calls[0]![0] as { beforeSend: (event: { type: string; url: string }) => unknown };
      expect(beforeSend({ type: 'pageview', url: 'https://www.worldmonitor.app/dashboard' })).toBeNull();
    });

    function cloudPrefsApplied(keys: string[]): void {
      window.dispatchEvent(new CustomEvent('wm:cloud-prefs-applied', { detail: { keys } }));
    }

    it('holds identity and events for an account that signs in after the page started signed out', () => {
      initAnalytics({ waitForAccountRestore: true });
      initAuthAnalytics();
      emitAuth({ user: null, isPending: false });
      const umami = installTracker();

      emitAuth({ user: { id: 'user_2' }, isPending: false });
      track('search-open');
      expect(umami.identify).not.toHaveBeenCalled();
      expect(umami.track).not.toHaveBeenCalled();

      // The account's restore brings back the opt-out it set on another device.
      localStorage.setItem(ANALYTICS_OPT_OUT_KEY, '1');
      restoreFinished('user_2');
      expect(umami.identify).not.toHaveBeenCalled();
      expect(umami.track).not.toHaveBeenCalled();
    });

    it('holds an account that signs out before its restore and then signs back in', () => {
      initAnalytics({ waitForAccountRestore: true });
      initAuthAnalytics();
      emitAuth({ user: { id: 'user_1' }, isPending: false });
      emitAuth({ user: null, isPending: false });
      const umami = installTracker();

      emitAuth({ user: { id: 'user_1' }, isPending: false });
      expect(umami.identify).not.toHaveBeenCalled();
      restoreFinished('user_1');
      expect(umami.identify).toHaveBeenCalled();
    });

    it('keeps holding a sign-in past the cap while its restore has not reported back', () => {
      vi.useFakeTimers();
      try {
        initAnalytics({ waitForAccountRestore: true });
        initAuthAnalytics();
        emitAuth({ user: null, isPending: false });
        const umami = installTracker();
        emitAuth({ user: { id: 'user_2' }, isPending: false });
        track('search-open');
        const discover = () => trackAnalystDiscoveryAvailable('free', 'mobile-strip');
        discover();
        vi.advanceTimersByTime(20_000);
        expect(umami.identify).not.toHaveBeenCalled();
        expect(umami.track).not.toHaveBeenCalled();

        // The queue was dropped at the cap; a late successful restore sends only what follows.
        restoreFinished('user_2');
        expect(umami.identify).toHaveBeenCalled();
        expect(umami.track).not.toHaveBeenCalledWith('search-open', expect.anything());
        expect(umami.track).not.toHaveBeenCalledWith('analyst-discovery-available', expect.anything());

        discover();
        discover();
        expect(umami.track).toHaveBeenCalledExactlyOnceWith(
          'analyst-discovery-available',
          { tier: 'free', surface: 'mobile-strip', deviceClass: 'mobile' },
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps a sign-in held and drops its queue when the restore fails', () => {
      initAnalytics({ waitForAccountRestore: true });
      initAuthAnalytics();
      emitAuth({ user: null, isPending: false });
      const umami = installTracker();
      emitAuth({ user: { id: 'user_2' }, isPending: false });
      track('search-open');

      restoreFinished('user_2', 'error');
      expect(umami.identify).not.toHaveBeenCalled();
      expect(umami.track).not.toHaveBeenCalled();

      // A retry that succeeds releases the hold.
      restoreFinished('user_2');
      expect(umami.identify).toHaveBeenCalled();
      expect(umami.track).not.toHaveBeenCalledWith('search-open', expect.anything());
    });

    const sentFor = (umami: Umami, userId: string) => umami.identify.mock.calls.some((call) => JSON.stringify(call).includes(userId));

    it('never sends an unrestored account\'s identity when it signs out after switching from a restored one', () => {
      initAnalytics({ waitForAccountRestore: true });
      initAuthAnalytics();
      emitAuth({ user: { id: 'user_1' }, isPending: false });
      restoreFinished('user_1');
      const umami = installTracker();

      // A direct account switch; the new account's choice never arrives.
      emitAuth({ user: { id: 'user_2' }, isPending: false });
      restoreFinished('user_2', 'error');
      emitAuth({ user: null, isPending: false });
      expect(sentFor(umami, 'user_2')).toBe(false);
    });

    it('tracks the signed-out visitor again after an unrestored account signs out', () => {
      initAnalytics({ waitForAccountRestore: true });
      initAuthAnalytics();
      emitAuth({ user: null, isPending: false });
      const umami = installTracker();
      emitAuth({ user: { id: 'user_2' }, isPending: false });
      restoreFinished('user_2', 'error');

      emitAuth({ user: null, isPending: false });
      track('search-open');
      expect(umami.track.mock.calls.map(([event]) => event)).toContain('search-open');
      expect(sentFor(umami, 'user_2')).toBe(false);
    });

    it('keeps the tracker off when the signed-in account\'s restore fails at page load', () => {
      initAnalytics({ waitForAccountRestore: true });
      initAuthAnalytics();
      emitAuth({ user: { id: 'user_1' }, isPending: false });
      restoreFinished('user_1', 'error');
      expect(trackerScriptsAppended(appendSpy)).toBe(0);

      restoreFinished('user_1');
      expect(trackerScriptsAppended(appendSpy)).toBe(1);
    });

    it('loads when cloud sync is off, since no account choice can arrive', () => {
      initAnalytics({ waitForAccountRestore: true });
      initAuthAnalytics();
      emitAuth({ user: { id: 'user_1' }, isPending: false });
      restoreFinished('user_1', 'skipped');
      expect(trackerScriptsAppended(appendSpy)).toBe(1);
    });

    it('a choice made on this device ends the wait for the account\'s restore', () => {
      initAnalytics({ waitForAccountRestore: true });
      initAuthAnalytics();
      emitAuth({ user: { id: 'user_1' }, isPending: false });
      restoreFinished('user_1', 'error');
      expect(setAnalyticsOptOut(false)).toBe(true);
      expect(trackerScriptsAppended(appendSpy)).toBe(1);
    });

    it('turns the tracker back on when a restore brings an opt-in from another device', () => {
      localStorage.setItem(ANALYTICS_OPT_OUT_KEY, '1');
      localStorage.setItem('umami.disabled', '1');
      initAnalytics({ waitForAccountRestore: true });
      initAuthAnalytics();
      emitAuth({ user: null, isPending: false });
      expect(trackerScriptsAppended(appendSpy)).toBe(0);

      localStorage.setItem(ANALYTICS_OPT_OUT_KEY, '0');
      cloudPrefsApplied([ANALYTICS_OPT_OUT_KEY]);
      expect(localStorage.getItem('umami.disabled')).toBeNull();
      expect(trackerScriptsAppended(appendSpy)).toBe(1);
    });

    it('clears a stale umami.disabled on a page load that starts opted in', () => {
      localStorage.setItem(ANALYTICS_OPT_OUT_KEY, '0');
      localStorage.setItem('umami.disabled', '1');
      initAnalytics();
      expect(localStorage.getItem('umami.disabled')).toBeNull();
    });

    it('turns the tracker off when a restore brings an opt-out after the page loaded', () => {
      initAnalytics({ waitForAccountRestore: true });
      initAuthAnalytics();
      emitAuth({ user: null, isPending: false });
      localStorage.setItem(ANALYTICS_OPT_OUT_KEY, '1');
      cloudPrefsApplied([ANALYTICS_OPT_OUT_KEY]);
      expect(localStorage.getItem('umami.disabled')).toBe('1');
    });

    it('keeps the tracker off past the cap while a signed-in restore has not reported back', () => {
      vi.useFakeTimers();
      try {
        initAnalytics({ waitForAccountRestore: true });
        initAuthAnalytics();
        emitAuth({ user: { id: 'user_1' }, isPending: false });
        vi.advanceTimersByTime(20_000);
        expect(trackerScriptsAppended(appendSpy)).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('stops waiting after the cap when auth never resolves', () => {
      vi.useFakeTimers();
      try {
        initAnalytics({ waitForAccountRestore: true });
        initAuthAnalytics();
        vi.advanceTimersByTime(20_000);
        expect(trackerScriptsAppended(appendSpy)).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });
  });

});
