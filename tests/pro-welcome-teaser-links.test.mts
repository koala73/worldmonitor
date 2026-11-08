/**
 * The live (post-hydration) half of the #7608 fix.
 *
 * The frozen half — the committed fallback rendered into the SEO prerender —
 * is covered by tests/welcome-teasers.test.mjs. This file covers the browser
 * path that replaces it a moment later, where the same rule has to hold: a
 * headline shown beside a masthead must link to the article that backs it, and
 * anything that is not a verifiable article URL must degrade to plain text
 * rather than become a live href.
 *
 * That check is a single ternary in a file with no other test, and it is the
 * only thing standing between a hostile or useless RSS <link> and an anchor in
 * a real visitor's browser.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createI18nEngine } from '../shared/i18n-engine.ts';

import { fetchLiveTeasers, getFallbackTeasers } from '../pro-test/src/services/teasers.ts';
import { AGGREGATOR_LINK_HOSTS } from '../shared/article-url.js';
import { throwOnMissingStaticTranslation } from '../pro-test/src/static-i18n-guard.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const originalFetch = globalThis.fetch;

interface DigestItem {
  title: string;
  source: string;
  link?: string;
  publishedAt: number;
  importanceScore: number;
}

const DEFAULT_DIGEST_TITLE = 'Outside forces fuel Sudan war, new report finds';

function digestItem(overrides: Partial<DigestItem> = {}): DigestItem {
  const title = overrides.title ?? DEFAULT_DIGEST_TITLE;
  return {
    title,
    source: 'UN News',
    // One article is one URL. The live strip dedupes by normalized article URL
    // (#8339), matching the freeze, so a fixture reusing a single link across
    // several distinct stories would collapse to one row and stop exercising
    // tie-breaking. Derive it from the title; keep the canonical Sudan URL.
    link: title === DEFAULT_DIGEST_TITLE
      ? 'https://news.un.org/feed/view/en/story/2026/09/1168270'
      : `https://news.un.org/feed/view/en/story/2026/09/${encodeURIComponent(title)}`,
    publishedAt: Date.now() - 60 * 60 * 1000,
    importanceScore: 50,
    ...overrides,
  };
}

/**
 * Serve the news digest and fail every other teaser endpoint, so each case
 * exercises the headline path alone and the other three cards keep their
 * committed fallback.
 */
function stubDigest(items: DigestItem[]): void {
  globalThis.fetch = (async (url: string | URL) => {
    const href = String(url);
    if (href.endsWith('/api/wm-session')) {
      return { ok: true, status: 200, json: async () => ({ token: 't' }) };
    }
    if (href.includes('list-feed-digest')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          generatedAt: new Date().toISOString(),
          categories: { politics: { items } },
        }),
      };
    }
    return { ok: false, status: 503, json: async () => ({}) };
  }) as unknown as typeof globalThis.fetch;
}

function stubNonLiveTeasers(): void {
  globalThis.fetch = (async (url: string | URL) => {
    const href = String(url);
    if (href.endsWith('/api/wm-session')) {
      return { ok: true, status: 200, json: async () => ({ token: 't' }) };
    }
    if (href.includes('list-feed-digest')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          generatedAt: new Date(Date.now() - 31 * 60 * 1000).toISOString(),
          categories: { politics: { items: [digestItem({ title: 'stale live headline' })] } },
        }),
      };
    }
    if (href.includes('get-risk-scores')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ciiScores: [{ region: 'Degraded region', combinedScore: 99, trend: 'up' }],
          degraded: true,
        }),
      };
    }
    if (href.includes('get-chokepoint-status')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          // Partial source coverage alone no longer demotes fresh rows
          // (tests/welcome-live-teasers.test.mts); an old capture does.
          chokepoints: [{ name: 'Stale chokepoint', status: 'red', disruptionScore: 100 }],
          fetchedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
          upstreamUnavailable: true,
        }),
      };
    }
    if (href.includes('list-market-quotes')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          quotes: [{ symbol: '^GSPC', display: 'S&P 500', price: 9999, change: 1, sparkline: [] }],
        }),
      };
    }
    if (href.includes('list-commodity-quotes') || href.includes('list-crypto-quotes')) {
      return { ok: true, status: 200, json: async () => ({ quotes: [] }) };
    }
    return { ok: false, status: 503, json: async () => ({}) };
  }) as unknown as typeof globalThis.fetch;
}

describe('live welcome headlines link only to verifiable articles', () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('keeps a genuine publisher link', async () => {
    stubDigest([digestItem()]);
    const { headlines } = await fetchLiveTeasers();
    assert.equal(headlines.items[0].url, 'https://news.un.org/feed/view/en/story/2026/09/1168270');
    assert.equal(headlines.items[0].source, 'UN News');
  });

  it('drops an invalid or non-https link instead of rendering it as an href', async () => {
    for (const link of ['http://example.test/a', 'javascript:alert(1)', 'https://', '', undefined]) {
      stubDigest([digestItem({ title: `link=${String(link)}`, link })]);
      const { headlines } = await fetchLiveTeasers();
      assert.equal(
        headlines.items[0].url,
        '',
        `${String(link)} must degrade to plain text, not become a live href`,
      );
      // The row still publishes — only its link is withheld.
      assert.equal(headlines.items[0].title, `link=${String(link)}`);
    }
  });

  it('drops an aggregator redirect, matching the freeze', async () => {
    // scripts/freeze-crawlable-live-pulse.mjs rejects these because the URL is
    // opaque and expiring: the masthead is real but a reader cannot check the
    // story. The live path must not be laxer than the frozen one.
    for (const link of [
      'https://news.google.com/rss/articles/CBMifzFBVV95cUx',
      'https://news.google.com./rss/articles/CBMifzFBVV95cUx',
    ]) {
      stubDigest([digestItem({ link })]);
      const { headlines } = await fetchLiveTeasers();
      assert.equal(headlines.items[0].url, '');
    }
  });

  it('honours every host on the shared aggregator list, not a private copy (#9480)', async () => {
    // The live path used to keep its own `AGGREGATOR_LINK_HOSTS` set beside a
    // comment claiming pro-test could not import from shared/. It can, and
    // does (dedupeByArticleUrl above). Driving this case from the shared set
    // means a host added to shared/article-url.js is dropped here too,
    // instead of silently leaving the live strip laxer than the freeze.
    assert.ok(AGGREGATOR_LINK_HOSTS.size > 0, 'the shared list must not be empty');
    for (const host of AGGREGATOR_LINK_HOSTS) {
      const link = `https://${host}/rss/articles/CBMifzFBVV95cUx`;
      stubDigest([digestItem({ link })]);
      const { headlines } = await fetchLiveTeasers();
      assert.equal(
        headlines.items[0].url,
        '',
        `${host} is on the shared aggregator list and must not become a live href`,
      );
    }
  });

  it('drops a host added to the shared aggregator list later (#9480)', async () => {
    // The shared list is only news.google.com today, which the old private
    // copy also carried, so the case above passes against either. Adding a
    // host that only the shared set knows is what tells the two apart: the
    // private copy would have kept this link as a live href.
    const host = 'aggregator.example';
    assert.ok(!AGGREGATOR_LINK_HOSTS.has(host), 'the probe host must start off the list');
    AGGREGATOR_LINK_HOSTS.add(host);
    try {
      stubDigest([digestItem({ link: `https://${host}/story/1` })]);
      const { headlines } = await fetchLiveTeasers();
      assert.equal(headlines.items[0].url, '', `${host} joined the shared list and must not become a live href`);
    } finally {
      AGGREGATOR_LINK_HOSTS.delete(host);
    }
  });

  it('stays inside the browser baseline the shared validator is bundled into', () => {
    // scripts/shared/article-url.js (re-exported by shared/article-url.js) now
    // ships in the pro-test browser bundle as well as Node seeders and Edge
    // handlers. Vite 7's default target is Safari 16, so an API above that
    // baseline (URL.parse arrived in Safari 17.4 and Chrome 126) would build
    // cleanly and throw TypeError in a browser we still support.
    for (const rel of ['scripts/shared/article-url.js', 'shared/article-url.js']) {
      const source = readFileSync(resolve(repoRoot, rel), 'utf-8');
      assert.doesNotMatch(
        source,
        /\bURL\.parse\s*\(/,
        `${rel}: URL.parse is above the supported browser baseline — parse with try/catch new URL()`,
      );
    }
  });

  it('breaks importance ties the same way the freeze does', async () => {
    // Sorting on importance alone leaves ties to array order, so a tie at the
    // fourth slot could swap which headline the live fetch shows versus the
    // frozen row it replaces in place.
    const now = Date.now();
    stubDigest([
      digestItem({ title: 'older', importanceScore: 80, publishedAt: now - 9_000_000 }),
      digestItem({ title: 'newer', importanceScore: 80, publishedAt: now - 1_000 }),
      digestItem({ title: 'highest', importanceScore: 99, publishedAt: now - 9_000_000 }),
    ]);
    const { headlines } = await fetchLiveTeasers();
    assert.deepEqual(headlines.items.map((h) => h.title), ['highest', 'newer', 'older']);
  });

  it('publishes one row per article when a publisher repeats it across editions', async () => {
    // The live strip flattens every digest category, and _feeds.ts registers
    // France 24's editions in four of them, so one article arrives several
    // times with a byte-identical link (#8339). Must match the freeze, or the
    // row set changes when the live fetch replaces the frozen card.
    const link = 'https://www.france24.com/en/americas/20260914-us-g20-energy-talks-iran-war';
    stubDigest([
      digestItem({ title: 'G20 energy talks', source: 'France 24', link, importanceScore: 60 }),
      digestItem({ title: 'G20 energy talks', source: 'France 24 LatAm', link, importanceScore: 55 }),
      digestItem({ title: 'A distinct story', importanceScore: 10 }),
    ]);
    const { headlines } = await fetchLiveTeasers();
    assert.deepEqual(
      headlines.items.map((h) => h.source),
      ['France 24', 'UN News'],
      'the repeated edition drops and the next distinct story takes the slot',
    );
  });
});

describe('welcome teaser provenance', () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('keeps the committed snapshot when fetched rows are stale, degraded, unavailable, or partial', async () => {
    stubNonLiveTeasers();
    const teasers = await fetchLiveTeasers();
    assert.deepEqual(teasers, getFallbackTeasers());
  });
});

describe('third-party headline text survives the prerender splice', () => {
  it('fails at a real missing static translation instead of scanning rendered data', async () => {
    const instance = createI18nEngine();
    instance.init({
      resources: { en: { welcome: { known: 'Known copy' } } },
      lng: 'en',
      fallbackLng: 'en',
      parseMissingKeyHandler: throwOnMissingStaticTranslation,
    });
    assert.equal(instance.t('welcome.known'), 'Known copy');
    assert.throws(
      () => instance.t('welcome.missing'),
      /missing welcome SSR locale key: welcome\.missing/,
    );

    const i18nSource = readFileSync(resolve(repoRoot, 'pro-test/src/i18n.ts'), 'utf8');
    const prerenderSource = readFileSync(resolve(repoRoot, 'pro-test/prerender.mjs'), 'utf8');
    assert.match(i18nSource, /parseMissingKeyHandler:\s*throwOnMissingStaticTranslation/);
    assert.doesNotMatch(prerenderSource, /content\.includes\(['"]undefined['"]\)/);
  });

  it('does not evaluate relative headline age during SSR or initial hydration', () => {
    const source = readFileSync(resolve(repoRoot, 'pro-test/src/welcome/LiveStrip.tsx'), 'utf8');
    assert.match(source, /const \[mounted, setMounted\] = useState\(false\)/);
    assert.match(source, /mounted && h\.publishedAt \? ` · \$\{timeAgo\(h\.publishedAt\)\}`/);
  });

  it('prerender.mjs splices with function replacements, not replacement strings', () => {
    const source = readFileSync(resolve(repoRoot, 'pro-test/prerender.mjs'), 'utf8');
    for (const call of [
      'html.replace(emptyRoot,',
      'html.replace(stylesheetTag,',
      'rewritten.replace(sourceAssetPattern,',
    ]) {
      const index = source.indexOf(call);
      assert.notEqual(index, -1, `${call} moved -- update this guard`);
      assert.match(
        source.slice(index, index + call.length + 8),
        /\(\) =>/,
        `${call} must take a replacer FUNCTION: since #7608 the spliced markup carries `
        + 'headline text from third-party RSS feeds, and a string replacement would let '
        + 'a $-pattern in a headline rewrite the page',
      );
    }
  });

  it('critical CSS never selects on a substring of a feed-supplied href', () => {
    // The inline critical CSS is UNLAYERED, so it wins the cascade until the
    // deferred stylesheet loads. `main` now contains headline anchors pointing
    // at third-party article URLs, so a `[href*="..."]` substring match there
    // lets a story slug inherit hero-CTA styling for that window.
    const source = readFileSync(resolve(repoRoot, 'pro-test/prerender.mjs'), 'utf8');
    const cssStart = source.indexOf('const CRITICAL_CSS');
    const cssEnd = source.indexOf('].join(', cssStart);
    assert.ok(cssStart !== -1 && cssEnd > cssStart, 'CRITICAL_CSS block moved -- update this guard');
    const css = source.slice(cssStart, cssEnd);
    const substringHrefRules = css.match(/a\[href\*=/g) ?? [];
    assert.deepEqual(
      substringHrefRules,
      [],
      'use an exact [href="..."] match: a substring match in `main` can be satisfied by a '
      + 'third-party headline URL',
    );
  });

});
