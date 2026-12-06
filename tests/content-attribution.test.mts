import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  appendContentAttributionToUrl,
  appendInboundUtmParams,
  captureContentAttributionFromUrl,
  CONTENT_ATTRIBUTION_STORAGE_KEY,
  getContentAttributionAnalyticsFields,
  inferLandingPageFamily,
  normalizeContentAttribution,
  parseContentAttribution,
  withContentAttribution,
} from '../shared/content-attribution.ts';
import { resolveLandingPageFamilyForEvent } from '../shared/conversion-attribution.ts';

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

afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
});

describe('content attribution contract', () => {
  it('parses direct handoffs into the closed reporting dimensions', () => {
    const attribution = parseContentAttribution(
      '?wm_content_source=worldmonitor-blog'
        + '&wm_content_medium=owned-content'
        + '&wm_content_campaign=country-risk'
        + '&wm_content_destination=dashboard'
        + '&wm_content_placement=article-cta-dashboard',
      '/dashboard',
    );

    assert.deepEqual(attribution, {
      source: 'worldmonitor-blog',
      medium: 'owned-content',
      campaign: 'country-risk',
      destination: 'dashboard',
      placement: 'article-cta-dashboard',
      landingPageFamily: 'dashboard',
    });
  });

  it('keeps destination URLs bounded and preserves existing query fields', () => {
    const url = new URL(appendContentAttributionToUrl(
      'https://www.worldmonitor.app/pro?ref=affiliate&utm_source=chatgpt.com#pricing',
      {
        source: 'worldmonitor-blog',
        medium: 'owned-content',
        campaign: 'country-risk',
        destination: 'pro',
        placement: 'article-cta-pro',
      },
    ));

    assert.equal(url.searchParams.get('ref'), 'affiliate');
    assert.equal(url.searchParams.get('utm_source'), 'chatgpt.com');
    assert.equal(url.searchParams.get('wm_content_destination'), 'pro');
    assert.equal(url.searchParams.get('wm_content_campaign'), 'country-risk');
    assert.equal(url.hash, '#pricing');
  });

  it('copies inbound UTMs without overwriting or copying affiliate parameters', () => {
    const url = new URL(appendInboundUtmParams(
      'https://www.worldmonitor.app/pro?ref=affiliate&utm_campaign=existing',
      '?utm_source=chatgpt.com&utm_campaign=inbound&utm_medium=referral&wm_referral=partner',
    ));

    assert.equal(url.searchParams.get('utm_source'), 'chatgpt.com');
    assert.equal(url.searchParams.get('utm_medium'), 'referral');
    assert.equal(url.searchParams.get('utm_campaign'), 'existing');
    assert.equal(url.searchParams.get('ref'), 'affiliate');
    assert.equal(url.searchParams.has('wm_referral'), false);
  });

  it('collapses unknown, malformed, and repeated values to bounded fallbacks', () => {
    const attribution = parseContentAttribution(
      '?wm_content_source=%3Cscript%3E'
        + '&wm_content_medium=owned-content'
        + '&wm_content_campaign=%3Cprompt%20text%3E'
        + '&wm_content_destination=not-a-product&wm_content_destination=pro'
        + '&wm_content_placement=unknown-placement',
      '/not-a-product',
    );

    assert.deepEqual(attribution, {
      source: 'unknown',
      medium: 'owned-content',
      campaign: 'unknown',
      destination: 'unknown',
      placement: 'unknown',
      landingPageFamily: 'unknown',
    });
  });

  it('sends only content dimensions to product events', () => {
    const attribution = normalizeContentAttribution({
      source: 'worldmonitor-blog',
      medium: 'owned-content',
      campaign: 'country-risk',
      destination: 'mcp',
      placement: 'article-cta-mcp',
      landingPageFamily: 'documentation',
    });
    const fields = getContentAttributionAnalyticsFields(attribution);

    assert.deepEqual(withContentAttribution({ eventValue: 'safe' }, attribution), {
      eventValue: 'safe',
      contentSource: 'worldmonitor-blog',
      contentMedium: 'owned-content',
      contentCampaign: 'country-risk',
      contentDestination: 'mcp',
      contentPlacement: 'article-cta-mcp',
      landingPageFamily: 'documentation',
    });
    assert.deepEqual(Object.keys(fields).sort(), [
      'contentCampaign',
      'contentDestination',
      'contentMedium',
      'contentPlacement',
      'contentSource',
      'landingPageFamily',
    ]);
  });

  it('maps product surfaces to scorecard page families', () => {
    assert.equal(inferLandingPageFamily('/'), 'homepage');
    assert.equal(inferLandingPageFamily('/pro'), 'pricing');
    assert.equal(inferLandingPageFamily('/mcp'), 'developer_mcp');
    assert.equal(inferLandingPageFamily('/docs/api-reference'), 'documentation');
    assert.equal(inferLandingPageFamily('/use-cases'), 'use-cases');
    assert.equal(inferLandingPageFamily('/use-cases/monitor-country-risk/'), 'use-cases');
    assert.equal(inferLandingPageFamily('/tools/fear-and-greed-index/'), 'tools');
    assert.equal(inferLandingPageFamily('/crises/ukraine-war/'), 'crises');
    assert.equal(inferLandingPageFamily('/monitor-the-situation/'), 'crises');
    assert.equal(inferLandingPageFamily('/chokepoints/strait-of-hormuz/'), 'chokepoints');
    assert.equal(inferLandingPageFamily('/countries/indonesia/'), 'country_pages');
    assert.equal(inferLandingPageFamily('/country-instability-index/'), 'country_pages');
    assert.equal(inferLandingPageFamily('/compare/liveuamap-alternatives/'), 'compare');
    assert.equal(inferLandingPageFamily('/blog/glossary/pentagon-pizza-index/'), 'blog');
    assert.equal(inferLandingPageFamily('/sources/news/'), 'sources');
    assert.equal(inferLandingPageFamily('/research/strait-of-hormuz-transit-report-2026-07/'), 'research');
    assert.equal(inferLandingPageFamily('/accuracy/'), 'research');
    assert.equal(inferLandingPageFamily('/docs/zh/about'), 'docs_zh');
    assert.equal(inferLandingPageFamily('/fr/'), 'homepage');
    assert.equal(inferLandingPageFamily('/crafted-by-a-user'), 'unknown');
  });

  it('resolves canonical landingPageFamily preferring first-touch acquisition over destination path', () => {
    const attribution = normalizeContentAttribution({
      source: 'worldmonitor-tools',
      medium: 'owned-content',
      campaign: 'fear-and-greed-index',
      destination: 'dashboard',
      placement: 'tool-cta-dashboard',
      landingPageFamily: 'dashboard',
    });
    assert.equal(resolveLandingPageFamilyForEvent({
      acquisition: { landing: 'tools', path: '/tools/fear-and-greed-index/' },
      contentAttribution: attribution,
      pathname: '/dashboard',
    }), 'tools');
    assert.equal(resolveLandingPageFamilyForEvent({
      acquisition: { landing: 'countries', path: '/countries/indonesia/' },
      pathname: '/pro',
    }), 'country_pages');
    assert.equal(resolveLandingPageFamilyForEvent({
      acquisition: { landing: 'use-cases' },
      pathname: '/pro',
    }), 'use_cases');
    assert.equal(resolveLandingPageFamilyForEvent({
      contentAttribution: attribution,
      pathname: '/dashboard',
    }), 'dashboard');
    assert.equal(resolveLandingPageFamilyForEvent({
      acquisition: { landing: 'constructor' },
      pathname: '/pro',
    }), 'pricing');
    assert.equal(resolveLandingPageFamilyForEvent({ pathname: '/unknown-path' }), undefined);
  });

  it('accepts the bounded use-cases attribution identity', () => {
    const attribution = normalizeContentAttribution({
      source: 'worldmonitor-use-cases',
      medium: 'owned-content',
      campaign: 'monitor-country-risk',
      destination: 'dashboard',
      placement: 'use-case-cta-dashboard',
      landingPageFamily: 'use-cases',
    });
    assert.equal(attribution.source, 'worldmonitor-use-cases');
    assert.equal(attribution.placement, 'use-case-cta-dashboard');
    assert.equal(attribution.landingPageFamily, 'use-cases');
  });

  it('accepts crawlable hub sources and underscore-separated landing page families', () => {
    const attribution = normalizeContentAttribution({
      source: 'worldmonitor-crises',
      medium: 'owned-content',
      campaign: 'crises-hub',
      destination: 'dashboard',
      placement: 'hub-cta-dashboard',
      landingPageFamily: 'country_pages',
    });
    assert.equal(attribution.source, 'worldmonitor-crises');
    assert.equal(attribution.placement, 'hub-cta-dashboard');
    assert.equal(attribution.landingPageFamily, 'country_pages');
  });

  it('captures a direct handoff once, cleans the URL, and persists the record', () => {
    const storage = new MemoryStorage();
    const location = {
      href: 'https://www.worldmonitor.app/dashboard'
        + '?wm_content_source=worldmonitor-blog'
        + '&wm_content_medium=owned-content'
        + '&wm_content_campaign=country-risk'
        + '&wm_content_destination=dashboard'
        + '&wm_content_placement=article-cta-dashboard'
        + '&utm_source=chatgpt.com#overview',
    };
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        location,
        sessionStorage: storage,
        history: {
          replaceState(_state: unknown, _title: string, nextUrl: string) {
            location.href = new URL(nextUrl, location.href).href;
          },
        },
      },
    });

    const captured = captureContentAttributionFromUrl();
    assert.ok(captured);
    assert.deepEqual({ ...captured, capturedAt: undefined }, {
      source: 'worldmonitor-blog',
      medium: 'owned-content',
      campaign: 'country-risk',
      destination: 'dashboard',
      placement: 'article-cta-dashboard',
      landingPageFamily: 'dashboard',
      capturedAt: undefined,
    });
    assert.equal(new URL(location.href).search, '?utm_source=chatgpt.com');
    assert.equal(new URL(location.href).hash, '#overview');

    const stored = JSON.parse(storage.getItem(CONTENT_ATTRIBUTION_STORAGE_KEY)!);
    assert.equal(stored.source, 'worldmonitor-blog');
    assert.equal(stored.destination, 'dashboard');
    assert.equal(typeof stored.capturedAt, 'number');
    assert.equal(captureContentAttributionFromUrl(), null);
  });
});
