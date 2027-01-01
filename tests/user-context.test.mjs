import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { extractUserContext, formatUserProfile } = require('../scripts/lib/user-context.cjs');

// These helpers feed the digest AI executive summary prompt. The digest
// cron fetches userPreferences via a Convex relay endpoint that returns
// literal `null` when the (userId, variant) row doesn't exist. A user can
// have alertRules (with aiDigestEnabled: true) but no userPreferences
// document — for example, a notification rule enabled before the user
// ever synced the SPA, or under a different variant. Missing preferences
// MUST NOT silently disable the AI summary; we degrade to a generic
// "Variant: full" profile and still call the LLM.
//
// These tests lock in that contract so `extractUserContext(null)` and
// `formatUserProfile(ctx, variant)` remain null-safe.

describe('extractUserContext null-safety', () => {
  const empty = {
    tickers: [],
    airports: [],
    airlines: [],
    frameworkName: null,
    enabledPanels: [],
    disabledFeeds: [],
  };

  it('returns empty context for null', () => {
    assert.deepEqual(extractUserContext(null), empty);
  });

  it('returns empty context for undefined', () => {
    assert.deepEqual(extractUserContext(undefined), empty);
  });

  it('returns empty context for empty object', () => {
    assert.deepEqual(extractUserContext({}), empty);
  });

  it('returns empty context for non-object (string)', () => {
    assert.deepEqual(extractUserContext('not an object'), empty);
  });

  it('extracts tickers from wm-market-watchlist-v1', () => {
    const ctx = extractUserContext({
      'wm-market-watchlist-v1': [
        { symbol: 'AAPL' },
        { symbol: 'TSLA' },
        { notASymbol: true },
      ],
    });
    assert.deepEqual(ctx.tickers, ['AAPL', 'TSLA']);
  });

  it('keeps the deployment catalog mirror identical to the browser catalog', () => {
    const source = require('../shared/stocks.json').symbols.map(entry => entry.symbol);
    assert.deepEqual(require('../scripts/shared/market-catalog-symbols.generated.json'), source);
  });

  it('includes catalog-only selections in the rendered profile', () => {
    const ctx = extractUserContext({
      'wm-market-catalog-selection-v1': JSON.stringify(['AAPL', 'MSFT']),
    });
    assert.equal(formatUserProfile(ctx, 'finance'), 'Variant: finance\nWatches: AAPL, MSFT');
  });

  it('merges custom tickers first and ignores invalid or duplicate catalog entries', () => {
    const ctx = extractUserContext({
      'wm-market-watchlist-v1': [{ symbol: 'CUSTOM1' }, { symbol: 'AAPL' }, { symbol: 'CUSTOM1' }],
      'wm-market-catalog-selection-v1': [' AAPL ', 'TSLA', null, {}, 'UNKNOWN_SYMBOL', 'TSLA'],
    });
    assert.deepEqual(ctx.tickers, ['CUSTOM1', 'AAPL', 'TSLA']);
  });

  it('keeps custom tickers ahead of catalog entries at the twenty-ticker limit', () => {
    const custom = Array.from({ length: 19 }, (_, i) => `CUSTOM${i}`);
    const ctx = extractUserContext({
      'wm-market-watchlist-v1': custom.map(symbol => ({ symbol })),
      'wm-market-catalog-selection-v1': ['AAPL', 'MSFT'],
    });
    assert.deepEqual(ctx.tickers, [...custom, 'AAPL']);
  });

  it('extracts airports and airlines from aviation:watchlist:v1', () => {
    const ctx = extractUserContext({
      'aviation:watchlist:v1': {
        airports: ['JFK', 'LHR'],
        airlines: ['UAL', 'BA'],
      },
    });
    assert.deepEqual(ctx.airports, ['JFK', 'LHR']);
    assert.deepEqual(ctx.airlines, ['UAL', 'BA']);
  });
});

describe('extractUserContext from cloud-synced preference strings', () => {
  it('reads the JSON strings stored by the browser', () => {
    const ctx = extractUserContext({
      'wm-market-watchlist-v1': JSON.stringify([{ symbol: 'AAPL' }, { symbol: 'MSFT' }]),
      'aviation:watchlist:v1': JSON.stringify({ airports: ['JFK'], airlines: ['UAL'] }),
      'wm-analysis-frameworks': JSON.stringify([{ id: 'custom-1', name: 'My Custom Lens' }]),
      'wm-panel-frameworks': JSON.stringify({ insights: 'custom-1', 'daily-market-brief': null }),
      'worldmonitor-panels': JSON.stringify({
        insights: { enabled: true },
        markets: { enabled: false },
        news: { enabled: true },
      }),
      'worldmonitor-disabled-feeds': JSON.stringify(['feed-a', 'feed-b']),
    });
    assert.deepEqual(ctx.tickers, ['AAPL', 'MSFT']);
    assert.deepEqual(ctx.airports, ['JFK']);
    assert.deepEqual(ctx.airlines, ['UAL']);
    assert.equal(ctx.frameworkName, 'My Custom Lens');
    assert.deepEqual(ctx.enabledPanels, ['insights', 'news']);
    assert.deepEqual(ctx.disabledFeeds, ['feed-a', 'feed-b']);
  });

  it('resolves a built-in framework selection to its name', () => {
    const ctx = extractUserContext({
      'wm-panel-frameworks': JSON.stringify({ insights: 'buffett-value' }),
    });
    assert.equal(ctx.frameworkName, 'Warren Buffett Value & Risk');
  });

  it('ignores watchlist entries whose symbol is not a non-empty string', () => {
    const ctx = extractUserContext({
      'wm-market-watchlist-v1': JSON.stringify([
        { symbol: { toString: null } },
        { symbol: '' },
        { symbol: '  ' },
        { symbol: 42 },
        { symbol: ' AAPL ' },
      ]),
    });
    assert.deepEqual(ctx.tickers, ['AAPL']);
    assert.doesNotThrow(() => formatUserProfile(ctx, 'finance'));
  });

  it('selects the insights framework instead of the first panel value', () => {
    const ctx = extractUserContext({
      'wm-panel-frameworks': JSON.stringify({
        'daily-market-brief': 'dalio-macro',
        insights: 'buffett-value',
      }),
    });
    assert.equal(ctx.frameworkName, 'Warren Buffett Value & Risk');
  });

  it('keeps inherited property names as raw framework ids', () => {
    const ctx = extractUserContext({
      'wm-panel-frameworks': JSON.stringify({ insights: 'toString' }),
    });
    assert.equal(ctx.frameworkName, 'toString');
  });

  it('ignores aviation entries that are not non-empty strings', () => {
    const ctx = extractUserContext({
      'aviation:watchlist:v1': JSON.stringify({
        airports: [{ toString: null }, '', '  ', 7, null, ' JFK '],
        airlines: [{}, ' UAL '],
      }),
    });
    assert.deepEqual(ctx.airports, ['JFK']);
    assert.deepEqual(ctx.airlines, ['UAL']);
    assert.doesNotThrow(() => formatUserProfile(ctx, 'aviation'));
  });

  it('skips every malformed watchlist entry and keeps the valid ones', () => {
    const ctx = extractUserContext({
      'wm-market-watchlist-v1': JSON.stringify([
        null, 'TSLA', 5, true, [], ['X'], {}, { symbol: null }, { symbol: ['A'] }, { symbol: 'MSFT' },
      ]),
    });
    assert.deepEqual(ctx.tickers, ['MSFT']);
  });

  // Every field lands on its own line of the prompt, so no value may carry a
  // line break, be blank, or be long enough to crowd out the rest.
  for (const [label, encode] of [['JSON strings', JSON.stringify], ['decoded values', v => v]]) {
    it(`keeps odd text out of every profile line (${label})`, () => {
      const huge = 'A'.repeat(60_000);
      const odd = ['', '  ', huge, 'one\n\u2028two\u0000'];
      const profile = formatUserProfile(extractUserContext({
        'wm-market-watchlist-v1': encode(odd.map(symbol => ({ symbol }))),
        'aviation:watchlist:v1': encode({ airports: odd, airlines: odd }),
        'wm-analysis-frameworks': encode([{ id: 'custom-1', name: 'one\ntwo' }]),
        'wm-panel-frameworks': encode({ insights: 'custom-1' }),
        'worldmonitor-panels': encode(Object.fromEntries(odd.map(key => [key, { enabled: true }]))),
        'worldmonitor-disabled-feeds': encode(odd),
      }), 'full');
      assert.equal(profile, [
        'Variant: full',
        'Watches: one two',
        'Monitors airports: one two',
        'Monitors airlines: one two',
        'Analysis framework: one two',
        'Active domains: one two',
        'Ignores: one two',
      ].join('\n'));

      const oversized = extractUserContext({
        'wm-panel-frameworks': encode({ insights: huge }),
        'worldmonitor-panels': encode(odd),
      });
      assert.equal(oversized.frameworkName, null);
      assert.deepEqual(oversized.enabledPanels, ['one two']);
    });
  }

  it('falls back to another panel framework when insights has none', () => {
    for (const encode of [JSON.stringify, v => v]) {
      for (const insights of [null, '', '  ']) {
        const ctx = extractUserContext({
          'wm-analysis-frameworks': encode({ activeId: 'gone', frameworks: [] }),
          'wm-panel-frameworks': encode({ insights, deduction: 'pmesii' }),
        });
        assert.equal(ctx.frameworkName, 'PMESII-PT Analysis');
      }
    }
  });

  it('treats malformed JSON as missing preferences', () => {
    const ctx = extractUserContext({
      'wm-market-watchlist-v1': '{not json',
      'aviation:watchlist:v1': 'null',
      'wm-analysis-frameworks': '[broken',
      'wm-panel-frameworks': JSON.stringify(['not-an-object']),
      'worldmonitor-panels': JSON.stringify({ insights: 'enabled' }),
      'worldmonitor-disabled-feeds': '{"not":"an array"}',
    });
    assert.deepEqual(ctx, {
      tickers: [],
      airports: [],
      airlines: [],
      frameworkName: null,
      enabledPanels: [],
      disabledFeeds: [],
    });
  });
});

describe('formatUserProfile null-safety', () => {
  it('handles an entirely empty context (no crash, no empty lines)', () => {
    const emptyCtx = extractUserContext(null);
    const profile = formatUserProfile(emptyCtx, 'full');
    assert.equal(profile, 'Variant: full');
  });

  it('handles empty context for every variant value', () => {
    for (const variant of ['full', 'tech', 'finance', 'commodity', 'happy']) {
      const profile = formatUserProfile(extractUserContext(null), variant);
      assert.equal(profile, `Variant: ${variant}`);
    }
  });

  it('includes watchlist entries when present', () => {
    const ctx = extractUserContext({
      'wm-market-watchlist-v1': [{ symbol: 'AAPL' }, { symbol: 'TSLA' }],
    });
    const profile = formatUserProfile(ctx, 'finance');
    assert.match(profile, /^Variant: finance$/m);
    assert.match(profile, /^Watches: AAPL, TSLA$/m);
  });

  it('always includes the Variant line even with rich context', () => {
    const ctx = extractUserContext({
      'wm-market-watchlist-v1': [{ symbol: 'AAPL' }],
      'aviation:watchlist:v1': { airports: ['JFK'], airlines: ['UAL'] },
    });
    const profile = formatUserProfile(ctx, 'full');
    assert.match(profile, /^Variant: full$/m);
    assert.match(profile, /Watches: AAPL/);
    assert.match(profile, /Monitors airports: JFK/);
    assert.match(profile, /Monitors airlines: UAL/);
  });
});

// l10n PR 3 (#10884): brief-language lookup on the relay call.
describe('fetchUserPreferences brief language', () => {
  const modPath = require.resolve('../scripts/lib/user-context.cjs');
  async function withRelay(responseBody, fn, { ok = true } = {}) {
    const savedFetch = globalThis.fetch;
    const savedEnv = { CONVEX_SITE_URL: process.env.CONVEX_SITE_URL, CONVEX_NOTIFICATION_RELAY_SECRET: process.env.CONVEX_NOTIFICATION_RELAY_SECRET };
    process.env.CONVEX_SITE_URL = 'https://convex.test';
    process.env.CONVEX_NOTIFICATION_RELAY_SECRET = 'test-secret';
    delete require.cache[modPath];
    const bodies = [];
    globalThis.fetch = async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return { ok, status: ok ? 200 : 500, json: async () => responseBody };
    };
    try {
      const { fetchUserPreferences } = require(modPath);
      return await fn(fetchUserPreferences, bodies);
    } finally {
      globalThis.fetch = savedFetch;
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
      delete require.cache[modPath];
    }
  }

  it('without the flag, posts { userId, variant } and returns the raw body', async () => {
    await withRelay({ watchlist: [] }, async (fetchUserPreferences, bodies) => {
      const out = await fetchUserPreferences('u1', 'full');
      assert.deepEqual(bodies[0], { userId: 'u1', variant: 'full' });
      assert.deepEqual(out, { data: { watchlist: [] }, error: false });
    });
  });

  it('with the flag, unwraps { data, briefLanguage }', async () => {
    await withRelay({ data: { watchlist: [] }, briefLanguage: 'fr' }, async (fetchUserPreferences, bodies) => {
      const out = await fetchUserPreferences('u1', 'full', { includeBriefLanguage: true, timeoutMs: 3000 });
      assert.deepEqual(bodies[0], { userId: 'u1', variant: 'full', includeBriefLanguage: true });
      assert.deepEqual(out, { data: { watchlist: [] }, error: false, briefLanguage: 'fr' });
    });
  });

  it('an old Convex response without briefLanguage reads as a legacy blob in English', async () => {
    await withRelay({ watchlist: ['x'] }, async (fetchUserPreferences) => {
      const out = await fetchUserPreferences('u1', 'full', { includeBriefLanguage: true });
      assert.deepEqual(out, { data: { watchlist: ['x'] }, error: false, briefLanguage: 'en' });
    });
  });

  it('an HTTP error still returns { data: null, error: true }', async () => {
    await withRelay({}, async (fetchUserPreferences) => {
      const out = await fetchUserPreferences('u1', 'full', { includeBriefLanguage: true });
      assert.equal(out.data, null);
      assert.equal(out.error, true);
    }, { ok: false });
  });
});
