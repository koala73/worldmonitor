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

import {
  ANALYTICS_OPT_OUT_KEY,
  identifyUser,
  initAnalytics,
  isAnalyticsOptedOut,
  resetAnalyticsForTesting,
  setAnalyticsOptOut,
  track,
} from '@/services/analytics';
import { renderPreferenceSection } from '@/services/preferences-content';
import { CLOUD_SYNC_KEYS } from '@/utils/sync-keys';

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
    expect(localStorage.getItem('umami.disabled')).toBeNull();
    expect(trackerScriptsAppended(appendSpy)).toBe(1);
  });

  it('reports a write the browser refused instead of claiming the opt-out', () => {
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError');
    });
    expect(setAnalyticsOptOut(true)).toBe(false);
    expect(isAnalyticsOptedOut()).toBe(false);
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

  it('syncs the choice with the signed-in account', () => {
    expect(CLOUD_SYNC_KEYS).toContain(ANALYTICS_OPT_OUT_KEY);
  });
});
