import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { CONTENT_ATTRIBUTION_STORAGE_KEY } from '../shared/content-attribution.ts';

class MemoryStorage {
  private readonly values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }
}

describe('dashboard content attribution analytics', () => {
  afterEach(() => {
    delete (globalThis as { window?: unknown }).window;
    delete (globalThis as { document?: unknown }).document;
  });

  it('enriches sign-up, checkout, and MCP events without adding user-level data', async () => {
    const storage = new MemoryStorage();
    storage.setItem(CONTENT_ATTRIBUTION_STORAGE_KEY, JSON.stringify({
      source: 'worldmonitor-blog',
      medium: 'owned-content',
      campaign: 'country-risk',
      destination: 'pro',
      placement: 'article-cta-pro',
      landingPageFamily: 'pricing',
      capturedAt: Date.now(),
    }));
    const calls: Array<{ name: string; data?: Record<string, unknown> }> = [];
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        sessionStorage: storage,
        localStorage: storage,
        umami: {
          track: (name: string, data?: Record<string, unknown>) => calls.push({ name, data }),
          identify: () => {},
        },
      },
    });

    const analytics = await import('../src/services/analytics.ts');
    analytics.resetAnalyticsForTesting();
    analytics.trackSignUp('clerk');
    analytics.trackCheckoutStart('pdt_0Nbtt71uObulf7fGXhQup', true);
    analytics.track('mcp-connect-success', { toolCount: 3 });
    analytics.trackSearchResultSelected('country', { includeAttribution: false });
    analytics.trackContentHandoff();

    assert.deepEqual(calls.map(({ name, data }) => ({
      name,
      data: {
        contentSource: data?.contentSource,
        contentMedium: data?.contentMedium,
        contentCampaign: data?.contentCampaign,
        contentDestination: data?.contentDestination,
        contentPlacement: data?.contentPlacement,
        landingPageFamily: data?.landingPageFamily,
      },
    })), [
      { name: 'sign-up', data: {
        contentSource: 'worldmonitor-blog',
        contentMedium: 'owned-content',
        contentCampaign: 'country-risk',
        contentDestination: 'pro',
        contentPlacement: 'article-cta-pro',
        landingPageFamily: 'pricing',
      } },
      { name: 'checkout-start', data: {
        contentSource: 'worldmonitor-blog',
        contentMedium: 'owned-content',
        contentCampaign: 'country-risk',
        contentDestination: 'pro',
        contentPlacement: 'article-cta-pro',
        landingPageFamily: 'pricing',
      } },
      { name: 'mcp-connect-success', data: {
        contentSource: 'worldmonitor-blog',
        contentMedium: 'owned-content',
        contentCampaign: 'country-risk',
        contentDestination: 'pro',
        contentPlacement: 'article-cta-pro',
        landingPageFamily: 'pricing',
      } },
      { name: 'search-result-selected', data: {
        contentSource: undefined,
        contentMedium: undefined,
        contentCampaign: undefined,
        contentDestination: undefined,
        contentPlacement: undefined,
        landingPageFamily: undefined,
      } },
      { name: 'content-handoff', data: {
        contentSource: 'worldmonitor-blog',
        contentMedium: 'owned-content',
        contentCampaign: 'country-risk',
        contentDestination: 'pro',
        contentPlacement: 'article-cta-pro',
        landingPageFamily: 'pricing',
      } },
    ]);
    assert.equal(calls[2]?.data?.toolCount, 3);
    assert.equal('prompt' in (calls[2]?.data ?? {}), false);
    assert.equal('accountHistory' in (calls[2]?.data ?? {}), false);
    assert.deepEqual(calls[3]?.data, { type: 'country' });
  });

  it('attaches first-touch landingPageFamily from wm-acq cookie onto conversion events without polluting panel views', async () => {
    const storage = new MemoryStorage();
    const acqCookie = encodeURIComponent(JSON.stringify({
      landing: 'tools',
      path: '/tools/fear-and-greed-index/',
      referrer: 'google.com',
      firstSeen: '2026-12-06',
      capturedAt: Date.now(),
    }));
    const calls: Array<{ name: string; data?: Record<string, unknown> }> = [];
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { cookie: `wm-acq=${acqCookie}` },
    });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        location: { pathname: '/dashboard' },
        sessionStorage: storage,
        localStorage: storage,
        umami: {
          track: (name: string, data?: Record<string, unknown>) => calls.push({ name, data }),
          identify: () => {},
        },
      },
    });

    const analytics = await import('../src/services/analytics.ts');
    analytics.resetAnalyticsForTesting();
    analytics.trackSignUp('clerk');
    analytics.trackApiAction('key-created');
    analytics.track('mcp-connect-success', { toolCount: 2 });
    analytics.track('panel-viewed', { panelKey: 'news' });

    assert.equal(calls.find((c) => c.name === 'sign-up')?.data?.landingPageFamily, 'tools');
    assert.equal(calls.find((c) => c.name === 'api-action')?.data?.landingPageFamily, 'tools');
    assert.equal(calls.find((c) => c.name === 'mcp-connect-success')?.data?.landingPageFamily, 'tools');
    assert.equal(calls.find((c) => c.name === 'panel-viewed')?.data?.landingPageFamily, undefined);

    // Excluded events must retain stored contentAttribution.landingPageFamily rather than reading wm-acq.
    storage.setItem(CONTENT_ATTRIBUTION_STORAGE_KEY, JSON.stringify({
      source: 'worldmonitor-blog',
      medium: 'owned-content',
      campaign: 'country-risk',
      destination: 'dashboard',
      placement: 'article-cta-dashboard',
      landingPageFamily: 'dashboard',
      capturedAt: Date.now(),
    }));
    analytics.track('panel-viewed', { panelKey: 'markets' });
    const marketsCall = calls.find((c) => c.name === 'panel-viewed' && c.data?.panelKey === 'markets');
    assert.equal(marketsCall?.data?.landingPageFamily, 'dashboard');
  });

  it('preserves recorded landingPageFamily during durable checkout-start replay without cookies', async () => {
    const storage = new MemoryStorage();
    storage.setItem('wm-pro-funnel-pending', JSON.stringify([{
      event: 'checkout-start',
      data: {
        productId: 'pro_monthly',
        surface: 'pro-page',
        authed: true,
        landingPageFamily: 'pricing',
      },
    }]));
    const calls: Array<{ name: string; data?: Record<string, unknown> }> = [];
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        location: { pathname: '/dashboard' },
        sessionStorage: storage,
        localStorage: storage,
        umami: {
          track: (name: string, data?: Record<string, unknown>) => calls.push({ name, data }),
          identify: () => {},
        },
      },
    });

    const analytics = await import('../src/services/analytics.ts');
    analytics.resetAnalyticsForTesting();
    analytics.replayPendingProFunnelEvents();

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.name, 'checkout-start');
    assert.equal(calls[0]?.data?.replayed, true);
    assert.equal(calls[0]?.data?.landingPageFamily, 'pricing');
  });

  it('stores landingPageFamily in checkout-start pending snapshot before navigation and keeps it on replay', async () => {
    const storage = new MemoryStorage();
    const acqCookie = encodeURIComponent(JSON.stringify({
      landing: 'tools',
      path: '/tools/fear-and-greed-index/',
      referrer: 'google.com',
      firstSeen: '2026-12-06',
      capturedAt: Date.now(),
    }));
    const calls: Array<{ name: string; data?: Record<string, unknown> }> = [];
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { cookie: `wm-acq=${acqCookie}` },
    });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        location: { pathname: '/dashboard' },
        sessionStorage: storage,
        localStorage: storage,
        umami: {
          track: (name: string, data?: Record<string, unknown>) => calls.push({ name, data }),
          identify: () => {},
        },
      },
    });

    const analytics = await import('../src/services/analytics.ts');
    analytics.resetAnalyticsForTesting();
    analytics.trackCheckoutStart('pdt_0Nbtt71uObulf7fGXhQup', true);

    const pending = JSON.parse(storage.getItem('wm-conversion-pending')!) as Array<{ event: string; data: Record<string, unknown> }>;
    assert.equal(pending[0]?.data?.landingPageFamily, 'tools');
    assert.equal('contentSource' in (pending[0]?.data ?? {}), false);

    // Simulate navigation/replay without cookie or session attribution on a different pathname.
    calls.length = 0;
    Object.defineProperty(globalThis, 'document', { configurable: true, value: { cookie: '' } });
    (globalThis as { window: { location: { pathname: string } } }).window.location.pathname = '/pro';
    analytics.replayPendingConversionEvents();

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.name, 'checkout-start');
    assert.equal(calls[0]?.data?.replayed, true);
    assert.equal(calls[0]?.data?.landingPageFamily, 'tools');
  });
});
