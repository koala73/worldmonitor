import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { REFERRER_FAMILIES } from '../scripts/seo-ai-visibility-collector.mjs';
import {
  ENDPOINTS,
  FAMILY_ORDER,
  UMAMI_WEBSITE_ID,
  assertNoSecrets,
  classifyLandingPath,
  collectUmamiSnapshot,
  createLiveTransport,
  deriveWindow,
  normalizeEventLandingFamily,
  normalizeLandingPath,
  referrerFamily,
  renderUmamiMarkdown,
  runCli,
  toScorecardReferralExport,
  utmSourceFamily,
} from '../scripts/seo-umami-collect.mjs';

const repoPath = (relativePath) => new URL(`../${relativePath}`, import.meta.url).pathname;
const FIXTURES = 'tests/fixtures/umami/';
const OBSERVED_AT = '2026-11-02T06:00:00Z';
const silent = () => {};

const collect = () => runCli(['--fixtures', FIXTURES, '--stdout'], { log: silent });
const recorded = (file) => JSON.parse(readFileSync(repoPath(`${FIXTURES}${file}`), 'utf8'));

const FIRST_DAY = deriveWindow(OBSERVED_AT).startAt;

const EMPTY_DAY = { pageviews: 0, visitors: 0, visits: 0, bounces: 0, totaltime: 0 };

/**
 * Answers each endpoint from `responses` on the first day of the window and
 * with an empty day on the others, unless `days` maps a day offset to its own
 * answer. An Error value answers as that failure.
 */
const memoryTransport = (responses, days = {}) => ({
  kind: 'memory',
  calls: [],
  async call(endpoint, range) {
    this.calls.push({ endpoint, range });
    const offset = Math.round((range.startAt - FIRST_DAY) / 86_400_000);
    const empty = endpoint === ENDPOINTS.totals ? EMPTY_DAY : [];
    const response = days[endpoint]?.[offset] ?? (offset === 0 ? responses[endpoint] : empty);
    if (response instanceof Error) throw response;
    return response;
  },
});

const STATS = { pageviews: 1000, visitors: 300, visits: 400, bounces: 100, totaltime: 48_000 };
const CHANNELS = [{ x: 'organicSearch', y: 120 }, { x: 'direct', y: 200 }, { x: 'llm', y: 3 }];
const REFERRERS = [
  { x: 'google.com', y: 100 },
  { x: 'chatgpt.com', y: 7 },
  { x: 'gemini.google.com', y: 2 },
  { x: 'tech.worldmonitor.app', y: 9 },
  { x: 't.co', y: 4 },
  { x: 'example.org', y: 1 },
];
// ChatGPT tags the links it cites with utm_source=chatgpt.com, so this count is larger than its referrer row.
const UTM_SOURCES = [
  { x: 'chatgpt.com', y: 12 },
  { x: 'welcome', y: 4 },
  { x: 'perplexity', y: 2 },
];
const SITEWIDE_ENTRY_PAGES = [
  { name: '/', pageviews: '50', visitors: 45, visits: 50, bounces: 50, totaltime: '0' },
  { name: '/dashboard', pageviews: '30', visitors: 25, visits: 30, bounces: 30, totaltime: '0' },
  { name: '/pro', pageviews: '8', visitors: 7, visits: 8, bounces: 8, totaltime: '0' },
  { name: '/tools/fear-and-greed-index/', pageviews: '5', visitors: 5, visits: 5, bounces: 5, totaltime: '0' },
  { name: '/nonexistent-404?token=secret', pageviews: '2', visitors: 2, visits: 2, bounces: 2, totaltime: '0' },
];
const SITEWIDE_PATH_PAGES = [
  { name: '/dashboard', pageviews: '500', visitors: 40, visits: 45, bounces: 10, totaltime: '9000' },
  { name: '/pro', pageviews: '14', visitors: 11, visits: 12, bounces: 4, totaltime: '300' },
  { name: '/pricing', pageviews: '3', visitors: 3, visits: 3, bounces: 1, totaltime: '60' },
];
const CHATGPT_ENTRY_PAGES = [
  { name: '/', pageviews: '9', visitors: 8, visits: 9, bounces: 9, totaltime: '0' },
  { name: '/dashboard', pageviews: '3', visitors: 3, visits: 3, bounces: 3, totaltime: '0' },
  { name: '/tools/fear-and-greed-index/', pageviews: '2', visitors: 2, visits: 2, bounces: 2, totaltime: '0' },
  { name: '/monitor-the-situation/', pageviews: '1', visitors: 1, visits: 1, bounces: 1, totaltime: '0' },
];
const CHATGPT_PATH_PAGES = [
  { name: '/', pageviews: '12', visitors: 8, visits: 9, bounces: 6, totaltime: '400' },
  { name: '/pro', pageviews: '2', visitors: 1, visits: 1, bounces: 0, totaltime: '120' },
];
const CHATGPT_EVENTS = [
  { x: 'welcome-cta', y: 6 },
  { x: 'sign-up', y: 2 },
  { x: 'checkout-success', y: 1 },
  { x: 'mcp-connect-success', y: 1 },
];
const responses = (overrides = {}) => ({
  [ENDPOINTS.totals]: STATS,
  [ENDPOINTS.channels]: CHANNELS,
  [ENDPOINTS.referrers]: REFERRERS,
  [ENDPOINTS.utmSources]: UTM_SOURCES,
  [ENDPOINTS.events]: [],
  [ENDPOINTS.entryPages]: SITEWIDE_ENTRY_PAGES,
  [ENDPOINTS.pathPages]: SITEWIDE_PATH_PAGES,
  [ENDPOINTS.aiChatgptEntry]: CHATGPT_ENTRY_PAGES,
  [ENDPOINTS.aiChatgptPath]: CHATGPT_PATH_PAGES,
  [ENDPOINTS.aiChatgptEvents]: CHATGPT_EVENTS,
  [ENDPOINTS.aiPerplexityEntry]: [{ name: '/crises/', pageviews: '2', visitors: 2, visits: 2, bounces: 2, totaltime: '0' }],
  [ENDPOINTS.aiClaudeEntry]: [{ name: '/docs/mcp-overview', pageviews: '1', visitors: 1, visits: 1, bounces: 1, totaltime: '0' }],
  [ENDPOINTS.aiGeminiEntry]: [{ name: '/tools/internet-outages/', pageviews: '3', visitors: 2, visits: 3, bounces: 3, totaltime: '0' }],
  ...overrides,
});

describe('Umami referral collector', () => {
  it('produces the same snapshot from the same fixtures', async () => {
    const first = await collect();
    const second = await collect();
    assert.deepEqual(first.snapshot, second.snapshot);
    assert.equal(first.markdown, second.markdown);
    assert.equal(first.snapshot.snapshotId, 'umami-2026-11-02');
    assert.deepEqual(first.snapshot.window, { label: '28d', startDate: '2026-10-05', endDate: '2026-11-01' });
  });

  it('asks Umami for the 28 complete UTC days before the run', () => {
    const window = deriveWindow('2026-11-02T23:59:00Z');
    assert.equal(window.endAt, Date.parse('2026-11-02T00:00:00Z'));
    assert.equal(window.endAt - window.startAt, 28 * 86_400_000);
    assert.equal(window.endDate, '2026-11-01');
  });

  it('sums each referrer family from exactly the recorded rows in it', async () => {
    const { snapshot } = await collect();
    const rows = Object.values(recorded('referrers.json')).flat().filter((row) => row.x !== '');
    for (const family of FAMILY_ORDER) {
      const inFamily = rows.filter((row) => referrerFamily(row.x) === family);
      assert.equal(snapshot.referrers.byFamily[family].visitorDays, inFamily.reduce((total, row) => total + row.y, 0), family);
      assert.equal(snapshot.referrers.byFamily[family].domains, new Set(inFamily.map((row) => row.x)).size, family);
    }
    assert.equal(snapshot.referrers.domains, new Set(rows.map((row) => row.x)).size);
    assert.equal(snapshot.referrers.daysReported, 28);
  });

  it('classifies referrer domains by suffix, never by substring', () => {
    const cases = {
      'google.com': 'search',
      'google.com.hk': 'search',
      'com.google.android.googlequicksearchbox': 'search',
      'noai.duckduckgo.com': 'search',
      'fr.search.yahoo.com': 'search',
      'yandex.com.tr': 'search',
      'search.yahoo.co.jp': 'search',
      'com.twitter.android': 'social',
      '127.0.0.1': 'internal',
      'gemini.google.com': 'other_ai_search',
      'chatgpt.com': 'chatgpt',
      'chat.openai.com': 'chatgpt',
      'www.perplexity.ai': 'perplexity',
      'claude.ai': 'claude',
      'copilot.microsoft.com': 'copilot_bing',
      'tech.worldmonitor.app': 'internal',
      'l.facebook.com': 'social',
      'com.reddit.frontpage': 'social',
      'www-worldmonitor-app.translate.goog': 'other',
      'notgoogle.com': 'other',
      'fakechatgpt.com': 'other',
      'googleusercontent.com': 'other',
    };
    for (const [domain, family] of Object.entries(cases)) assert.equal(referrerFamily(domain), family, domain);
  });

  it('maps only onto referrer families the visibility collector defines', async () => {
    const { snapshot } = await collect();
    for (const family of Object.keys(snapshot.referrers.referrerFamilies)) {
      assert.ok(REFERRER_FAMILIES.has(family), family);
    }
    assert.deepEqual(new Set(Object.keys(snapshot.referrers.referrerFamilies)), REFERRER_FAMILIES);
  });

  it('reports google_search_ai as unavailable, never zero, and direct visitors from the channel', async () => {
    const snapshot = await collectUmamiSnapshot({ transport: memoryTransport(responses()), observedAt: OBSERVED_AT });
    const { google_search_ai: googleAi, unknown_direct: direct, chatgpt, other_ai_search: otherAi } = snapshot.referrers.referrerFamilies;
    assert.equal(googleAi.availability, 'unavailable');
    assert.equal(googleAi.visitorDays, null);
    assert.equal(direct.visitorDays, 200);
    // 12 utm_source visitor-days beat the 7 referrer ones; the figure is the larger, not their sum.
    assert.equal(chatgpt.visitorDays, 12);
    assert.equal(chatgpt.referrerVisitorDays, 7);
    assert.equal(chatgpt.utmVisitorDays, 12);
    assert.equal(otherAi.visitorDays, 2);
    assert.equal(snapshot.referrers.byFamily.search.visitorDays, 100);
    assert.equal(snapshot.referrers.byFamily.internal.visitorDays, 9);
  });

  it('sums totals across days and names visitors as visitor-days', async () => {
    const { totals } = await collectUmamiSnapshot({
      transport: memoryTransport(responses(), { [ENDPOINTS.totals]: { 9: { pageviews: 500, visitors: 100, visits: 200, bounces: 80, totaltime: 12_000 } } }),
      observedAt: OBSERVED_AT,
    });
    assert.equal(totals.availability, 'available');
    assert.equal(totals.daysReported, 28);
    assert.equal(totals.pageviews, 1500);
    assert.equal(totals.visitorDays, 400);
    assert.equal(totals.visits, 600);
    assert.equal(totals.bounceRate, 0.3);
    assert.equal(totals.avgVisitSeconds, 100);
    assert.equal('visitors' in totals, false);
    assert.equal('previous' in totals, false);
  });

  it('asks for every site-wide endpoint once per UTC day of the window and skips confirmed-empty AI days', async () => {
    const transport = memoryTransport(responses());
    await collectUmamiSnapshot({ transport, observedAt: OBSERVED_AT });
    const window = deriveWindow(OBSERVED_AT);
    const sitewideEndpoints = [
      ENDPOINTS.totals,
      ENDPOINTS.channels,
      ENDPOINTS.referrers,
      ENDPOINTS.utmSources,
      ENDPOINTS.events,
      ENDPOINTS.entryPages,
      ENDPOINTS.pathPages,
    ];
    for (const endpoint of sitewideEndpoints) {
      const ranges = transport.calls.filter((call) => call.endpoint === endpoint).map((call) => call.range).sort((a, b) => a.startAt - b.startAt);
      assert.equal(ranges.length, 28, endpoint);
      assert.equal(ranges[0].startAt, window.startAt);
      assert.equal(ranges.at(-1).endAt, window.endAt);
      for (const range of ranges) assert.equal(range.endAt - range.startAt, 86_400_000);
    }
    // chatgpt.com utm_source and gemini.google.com referrer only appear on day 0
    // in the default memory fixture, so days 1..27 are confirmed empty and skipped.
    assert.equal(transport.calls.filter((call) => call.endpoint === ENDPOINTS.aiChatgptEntry).length, 1);
    assert.equal(transport.calls.filter((call) => call.endpoint === ENDPOINTS.aiGeminiEntry).length, 1);
    assert.equal(transport.calls.filter((call) => call.endpoint === ENDPOINTS.aiClaudeEntry).length, 0);
  });

  it('still queries filtered AI slices on days where the unfiltered referrer/utm endpoint failed or hit the row cap', async () => {
    const down = new Error('[seo-umami] metrics?type=utmSource failed with HTTP 524 after 3 attempts');
    const capped = Array.from({ length: 1_000 }, (_, i) => ({ x: `other-${i}.example`, y: 1 }));
    const transport = memoryTransport(responses(), {
      [ENDPOINTS.utmSources]: { 2: down, 5: capped },
    });
    await collectUmamiSnapshot({ transport, observedAt: OBSERVED_AT });
    const chatgptDays = transport.calls
      .filter((call) => call.endpoint === ENDPOINTS.aiChatgptEntry)
      .map((call) => Math.round((call.range.startAt - FIRST_DAY) / 86_400_000))
      .sort((a, b) => a - b);
    // Day 0 has chatgpt.com; day 2 failed; day 5 hit the 1000-row cap.
    assert.deepEqual(chatgptDays, [0, 2, 5]);
  });

  it('sums each value across days', async () => {
    const snapshot = await collectUmamiSnapshot({
      transport: memoryTransport(responses(), {
        [ENDPOINTS.referrers]: { 0: [{ x: 'chatgpt.com', y: 2 }], 5: [{ x: 'chatgpt.com', y: 3 }, { x: 'claude.ai', y: 1 }] },
        [ENDPOINTS.utmSources]: { 0: [] },
      }),
      observedAt: OBSERVED_AT,
    });
    assert.equal(snapshot.referrers.referrerFamilies.chatgpt.visitorDays, 5);
    assert.equal(snapshot.referrers.referrerFamilies.claude.visitorDays, 1);
    assert.equal(snapshot.referrers.domains, 2);
  });

  it('leaves a failed day out, names it, and marks the section partial', async () => {
    const snapshot = await collectUmamiSnapshot({
      transport: memoryTransport(responses(), { [ENDPOINTS.channels]: { 3: new Error('[seo-umami] metrics?type=channel failed with HTTP 524 after 3 attempts') } }),
      observedAt: OBSERVED_AT,
    });
    assert.equal(snapshot.channels.availability, 'partial');
    assert.equal(snapshot.channels.daysReported, 27);
    assert.match(snapshot.channels.reason, /missing 1 of 28 days: 2026-10-08 \(metrics\?type=channel failed with HTTP 524/);
    assert.equal(snapshot.channels.rows.find((row) => row.channel === 'direct').visitorDays, 200);
  });

  it('carries a partial source into the families derived from it', async () => {
    const down = new Error('[seo-umami] metrics?type=referrer failed with HTTP 524 after 3 attempts');
    const snapshot = await collectUmamiSnapshot({
      transport: memoryTransport(responses(), {
        [ENDPOINTS.channels]: { 3: down },
        [ENDPOINTS.referrers]: { 4: down },
      }),
      observedAt: OBSERVED_AT,
    });
    const families = snapshot.referrers.referrerFamilies;
    assert.equal(families.unknown_direct.availability, 'partial');
    assert.match(families.unknown_direct.reason, /2026-10-08/);
    assert.equal(families.chatgpt.availability, 'partial');
    assert.match(families.chatgpt.reason, /2026-10-09/);
    assert.equal(families.google_search_ai.availability, 'unavailable');
    assert.match(renderUmamiMarkdown(snapshot), /\| unknown_direct \| 200 \| channel direct; partial: missing 1 of 28 days/);
  });

  it('writes a snapshot whose referrer domains spell a secret marker', async () => {
    const snapshot = await collectUmamiSnapshot({
      transport: memoryTransport(responses({ [ENDPOINTS.referrers]: [{ x: 'password', y: 9 }, { x: 'token', y: 8 }] })),
      observedAt: OBSERVED_AT,
    });
    const serialized = JSON.stringify(snapshot, null, 2);
    assert.ok(serialized.includes('"domain": "password"'));
    assert.equal(assertNoSecrets(serialized), serialized);
    assert.equal(assertNoSecrets(renderUmamiMarkdown(snapshot)), renderUmamiMarkdown(snapshot));
  });

  it('degrades only the section whose endpoint failed', async () => {
    const down = new Error('[seo-umami] metrics?type=channel failed with HTTP 500 after 3 attempts');
    const snapshot = await collectUmamiSnapshot({
      transport: memoryTransport(responses(), { [ENDPOINTS.channels]: Object.fromEntries(Array.from({ length: 28 }, (_, day) => [day, down])) }),
      observedAt: OBSERVED_AT,
    });
    assert.equal(snapshot.channels.availability, 'unavailable');
    assert.match(snapshot.channels.reason, /HTTP 500/);
    assert.equal(snapshot.referrers.referrerFamilies.unknown_direct.visitorDays, null);
    assert.equal(snapshot.referrers.availability, 'available');
    assert.equal(snapshot.totals.availability, 'available');
    assert.match(renderUmamiMarkdown(snapshot), /Not measured: metrics\?type=channel failed/);
  });

  it('refuses to write a snapshot when every endpoint failed', async () => {
    const failed = new Error('down');
    const everyDay = Object.fromEntries(Array.from({ length: 28 }, (_, day) => [day, failed]));
    await assert.rejects(
      collectUmamiSnapshot({
        transport: memoryTransport({}, { [ENDPOINTS.totals]: everyDay, [ENDPOINTS.channels]: everyDay, [ENDPOINTS.referrers]: everyDay }),
        observedAt: OBSERVED_AT,
      }),
      /every Umami endpoint failed/,
    );
  });

  it('marks a referrer list at the row limit as partial', async () => {
    const full = Array.from({ length: 1_000 }, (_, index) => ({ x: `site${index}.example`, y: 1 }));
    const { referrers } = await collectUmamiSnapshot({ transport: memoryTransport(responses({ [ENDPOINTS.referrers]: full })), observedAt: OBSERVED_AT });
    assert.equal(referrers.availability, 'partial');
    assert.match(referrers.reason, /lower bounds/);
    assert.equal(referrers.domains, 1_000);
  });

  it('drops a day whose counts are not non-negative integers', async () => {
    const { referrers } = await collectUmamiSnapshot({
      transport: memoryTransport(responses({ [ENDPOINTS.referrers]: [{ x: 'google.com', y: -1 }, { x: 'claude.ai', y: 4 }] })),
      observedAt: OBSERVED_AT,
    });
    assert.equal(referrers.availability, 'partial');
    assert.equal(referrers.daysReported, 27);
    assert.match(referrers.reason, /2026-10-05 \(a row carries a count that is not a non-negative integer\)/);
    assert.equal(referrers.referrerFamilies.claude.visitorDays, 0);
  });

  it('classifies utm_source values onto AI families, case-insensitively and on the whole value', () => {
    const cases = {
      'chatgpt.com': 'chatgpt',
      'ChatGPT.com': 'chatgpt',
      openai: 'chatgpt',
      perplexity: 'perplexity',
      'perplexity.ai': 'perplexity',
      Claude: 'claude',
      anthropic: 'claude',
      'copilot.com': 'copilot_bing',
      bing: 'copilot_bing',
      gemini: 'other_ai_search',
      poe: 'other_ai_search',
      welcome: 'other',
      embed: 'other',
      'mcp.so': 'other',
      'fakechatgpt.com': 'other',
      'chatgpt.com.evil.example': 'other',
      '': 'other',
    };
    for (const [value, family] of Object.entries(cases)) assert.equal(utmSourceFamily(value), family, value);
  });

  it('counts a visit with no referrer and utm_source=chatgpt.com toward chatgpt', async () => {
    // No chatgpt.com referrer row at all: these visits arrived with an empty referrer.
    const withoutChatgptReferrer = REFERRERS.filter((row) => row.x !== 'chatgpt.com');
    const { referrers } = await collectUmamiSnapshot({
      transport: memoryTransport(responses({ [ENDPOINTS.referrers]: [...withoutChatgptReferrer, { x: '', y: 12 }] })),
      observedAt: OBSERVED_AT,
    });
    const { chatgpt } = referrers.referrerFamilies;
    assert.equal(chatgpt.referrerVisitorDays, 0);
    assert.equal(chatgpt.utmVisitorDays, 12);
    assert.equal(chatgpt.visitorDays, 12);
    assert.equal(chatgpt.availability, 'available');
    assert.equal(referrers.utmSources.byFamily.chatgpt.sources[0].source, 'chatgpt.com');
  });

  it('never counts welcome, embed or other non-AI utm_source values toward an AI family', async () => {
    const { referrers } = await collectUmamiSnapshot({
      transport: memoryTransport(responses({
        [ENDPOINTS.referrers]: [],
        [ENDPOINTS.utmSources]: [{ x: 'welcome', y: 500 }, { x: 'embed', y: 300 }, { x: 'mcp.so', y: 9 }, { x: 'chatgpt.com', y: 3 }],
      })),
      observedAt: OBSERVED_AT,
    });
    const families = referrers.referrerFamilies;
    assert.equal(families.chatgpt.visitorDays, 3);
    for (const family of ['perplexity', 'claude', 'copilot_bing', 'other_ai_search']) {
      assert.equal(families[family].visitorDays, 0, family);
      assert.equal(families[family].utmVisitorDays, 0, family);
    }
  });

  it('takes the larger of the referrer and utm_source counts, so a visit carrying both is not counted twice', async () => {
    const snapshot = async (referrerCount, utmCount) => (await collectUmamiSnapshot({
      transport: memoryTransport(responses({
        [ENDPOINTS.referrers]: [{ x: 'chatgpt.com', y: referrerCount }],
        [ENDPOINTS.utmSources]: [{ x: 'chatgpt.com', y: utmCount }],
      })),
      observedAt: OBSERVED_AT,
    })).referrers.referrerFamilies.chatgpt;
    const utmLarger = await snapshot(7, 12);
    assert.equal(utmLarger.visitorDays, 12);
    assert.notEqual(utmLarger.visitorDays, 19);
    assert.equal(utmLarger.basis, 'max-of-referrer-and-utm-lower-bound');
    const referrerLarger = await snapshot(20, 12);
    assert.equal(referrerLarger.visitorDays, 20);
    assert.equal(referrerLarger.referrerVisitorDays, 20);
    assert.equal(referrerLarger.utmVisitorDays, 12);
  });

  it('marks a family partial, not lower, when a utm_source day is missing', async () => {
    const down = new Error('[seo-umami] metrics?type=utmSource failed with HTTP 524 after 3 attempts');
    const { referrers } = await collectUmamiSnapshot({
      transport: memoryTransport(responses(), { [ENDPOINTS.utmSources]: { 3: down } }),
      observedAt: OBSERVED_AT,
    });
    const { chatgpt } = referrers.referrerFamilies;
    assert.equal(chatgpt.availability, 'partial');
    assert.match(chatgpt.reason, /missing 1 of 28 days: 2026-10-08 \(metrics\?type=utmSource failed with HTTP 524/);
    assert.equal(chatgpt.visitorDays, 12, 'the days that answered are still counted');
    assert.equal(referrers.utmSources.availability, 'partial');
    assert.equal(referrers.utmSources.daysReported, 27);
  });

  it('falls back to the referrer count, marked partial, when every utm_source day failed', async () => {
    const down = new Error('[seo-umami] metrics?type=utmSource failed with HTTP 500 after 3 attempts');
    const { referrers } = await collectUmamiSnapshot({
      transport: memoryTransport(responses(), { [ENDPOINTS.utmSources]: Object.fromEntries(Array.from({ length: 28 }, (_, day) => [day, down])) }),
      observedAt: OBSERVED_AT,
    });
    const { chatgpt } = referrers.referrerFamilies;
    assert.equal(referrers.utmSources.availability, 'unavailable');
    assert.equal(chatgpt.availability, 'partial');
    assert.equal(chatgpt.visitorDays, 7);
    assert.equal(chatgpt.utmVisitorDays, null);
    assert.equal(chatgpt.basis, 'referrer-only');
    assert.match(chatgpt.reason, /utm_source counts are unavailable \(metrics\?type=utmSource failed with HTTP 500/);
  });

  it('keeps the utm_source counts, marked partial, when every referrer day failed', async () => {
    const down = new Error('[seo-umami] metrics?type=referrer failed with HTTP 500 after 3 attempts');
    const { referrers } = await collectUmamiSnapshot({
      transport: memoryTransport(responses(), { [ENDPOINTS.referrers]: Object.fromEntries(Array.from({ length: 28 }, (_, day) => [day, down])) }),
      observedAt: OBSERVED_AT,
    });
    const { chatgpt } = referrers.referrerFamilies;
    assert.equal(referrers.availability, 'unavailable');
    assert.equal(chatgpt.availability, 'partial');
    assert.equal(chatgpt.visitorDays, 12);
    assert.equal(chatgpt.referrerVisitorDays, null);
    assert.equal(chatgpt.basis, 'utm-only');
    assert.match(chatgpt.reason, /referrer metrics are unavailable \(metrics\?type=referrer failed with HTTP 500/);
  });

  it('tells the scorecard the AI families are the larger of two signals, and why a utm_source shortfall happened', async () => {
    const classification = { families: [{ id: 'chatgpt', hostSuffixes: ['chatgpt.com'] }] };
    const snapshot = await collectUmamiSnapshot({ transport: memoryTransport(responses()), observedAt: OBSERVED_AT });
    const combined = toScorecardReferralExport(snapshot, { classification });
    assert.match(combined.reason, /larger of its referrer count .* and its utm_source count, never their sum/);
    assert.match(combined.reason, /chatgpt 12\b/);
    assert.doesNotMatch(combined.reason, /utm_source counts are/);

    const down = new Error('[seo-umami] metrics?type=utmSource failed with HTTP 500 after 3 attempts');
    const degraded = await collectUmamiSnapshot({
      transport: memoryTransport(responses(), { [ENDPOINTS.utmSources]: Object.fromEntries(Array.from({ length: 28 }, (_, day) => [day, down])) }),
      observedAt: OBSERVED_AT,
    });
    const fallback = toScorecardReferralExport(degraded, { classification });
    assert.match(fallback.reason, /chatgpt 7 \(partial, referrer-only\)/);
    assert.match(fallback.reason, /utm_source counts are unavailable: .*HTTP 500/);
  });

  it('reports the fixture chatgpt family at least as large as both of its inputs', async () => {
    const { snapshot } = await collect();
    const { chatgpt } = snapshot.referrers.referrerFamilies;
    assert.ok(chatgpt.visitorDays >= chatgpt.utmVisitorDays);
    assert.ok(chatgpt.visitorDays >= chatgpt.referrerVisitorDays);
    assert.equal(chatgpt.visitorDays, Math.max(chatgpt.referrerVisitorDays, chatgpt.utmVisitorDays));
    assert.ok(chatgpt.utmVisitorDays > chatgpt.referrerVisitorDays, 'the fixture mirrors production, where utm_source dominates');
  });

  it('tracks the website the browser tracker reports to', () => {
    const analytics = readFileSync(repoPath('src/services/analytics.ts'), 'utf8');
    assert.match(analytics, new RegExp(`const UMAMI_WEBSITE_ID = '${UMAMI_WEBSITE_ID}'`));
  });

  it('normalizes landing paths without leaking query strings or path-borne credentials and classifies reviewed families with an other fallback', () => {
    assert.equal(normalizeLandingPath('/pro?token=secret#pricing'), '/pro');
    assert.equal(normalizeLandingPath('tools//fear-and-greed-index/'), '/tools/fear-and-greed-index/');
    assert.equal(normalizeLandingPath('/api/brief/user_2abcXYZ/morning'), '/api');
    assert.equal(normalizeLandingPath('/api/brief/public/a1b2c3d4e5f6'), '/api');
    assert.equal(normalizeLandingPath('/nonexistent-404?token=secret'), '/unmapped');
    assert.equal(normalizeLandingPath('/unknown-share/secret-cap-999.md'), '/unmapped');
    assert.equal(normalizeLandingPath('/unknown-share/secret-cap-999.md.md'), '/unmapped');
    assert.equal(normalizeLandingPath('/unknown-share/secret-cap-999/llms.txt'), '/unmapped');
    assert.equal(normalizeLandingPath('/unknown-share/secret-cap-999.md/llms.txt'), '/unmapped');
    assert.equal(normalizeLandingPath('/unknown-share/llms.txt/llms.txt'), '/unmapped');
    assert.equal(normalizeLandingPath('/llms.txt'), '/llms.txt');
    assert.equal(normalizeLandingPath('/pricing.md'), '/pricing.md');
    assert.equal(normalizeLandingPath('/docs/mcp-overview.md'), '/docs/mcp-overview.md');
    assert.equal(classifyLandingPath('/'), 'homepage');
    assert.equal(classifyLandingPath('/fr/'), 'homepage');
    assert.equal(classifyLandingPath('/dashboard'), 'dashboard');
    assert.equal(classifyLandingPath('/pro'), 'pricing');
    assert.equal(classifyLandingPath('/monitor-the-situation/'), 'crises');
    assert.equal(classifyLandingPath('/tools/fear-and-greed-index/'), 'tools');
    assert.equal(classifyLandingPath('/docs/mcp-overview'), 'documentation');
    assert.equal(classifyLandingPath('/pricing.md'), 'markdown_twins');
    assert.equal(classifyLandingPath('/api/brief/public/a1b2c3d4e5f6'), 'developer_mcp');
    assert.equal(classifyLandingPath('/nonexistent-404?token=secret'), 'other');
    assert.equal(classifyLandingPath('/unknown-share/secret-cap-999.md'), 'other');
  });

  it('redacts path-borne brief ids/share hashes and escapes Markdown link syntax in visitor paths and events', async () => {
    const injectedPath = '/tools/[click](https://evil.example/)';
    const injectedEvent = '![img](https://evil.example/p.png)';
    const snapshot = await collectUmamiSnapshot({
      transport: memoryTransport(responses({
        [ENDPOINTS.entryPages]: [
          ...SITEWIDE_ENTRY_PAGES,
          { name: '/api/brief/user_2abcXYZ/morning', pageviews: '2', visitors: 2, visits: 2, bounces: 1, totaltime: '60' },
          { name: '/api/brief/public/a1b2c3d4e5f6', pageviews: '3', visitors: 3, visits: 3, bounces: 1, totaltime: '90' },
          { name: '/unknown-share/secret-cap-999', pageviews: '4', visitors: 4, visits: 4, bounces: 4, totaltime: '0' },
          { name: '/unknown-share/secret-md-777.md', pageviews: '1', visitors: 1, visits: 1, bounces: 1, totaltime: '0' },
          { name: injectedPath, pageviews: '6', visitors: 6, visits: 6, bounces: 6, totaltime: '0' },
        ],
        [ENDPOINTS.pathPages]: [
          ...SITEWIDE_PATH_PAGES,
          { name: '/api/brief/public/a1b2c3d4e5f6', pageviews: '5', visitors: 3, visits: 3, bounces: 0, totaltime: '120' },
        ],
        [ENDPOINTS.events]: [
          { x: 'sign-up', y: 3 },
          { x: injectedEvent, y: 2 },
        ],
        [ENDPOINTS.aiChatgptEntry]: [
          ...CHATGPT_ENTRY_PAGES,
          { name: injectedPath, pageviews: '4', visitors: 4, visits: 4, bounces: 4, totaltime: '0' },
        ],
        [ENDPOINTS.aiChatgptEvents]: [
          ...CHATGPT_EVENTS,
          { x: injectedEvent, y: 1 },
        ],
      })),
      observedAt: OBSERVED_AT,
    });
    assert.equal(snapshot.entryPages.byFamily.developer_mcp.visits, 5);
    assert.deepEqual(snapshot.entryPages.byFamily.developer_mcp.top.map((r) => r.path), ['/api']);
    assert.equal(snapshot.entryPages.byFamily.other.visits, 7);
    assert.deepEqual(snapshot.entryPages.byFamily.other.top.map((r) => r.path), ['/unmapped']);

    const json = JSON.stringify(snapshot);
    const md = renderUmamiMarkdown(snapshot);
    for (const leaked of ['user_2abcXYZ', 'a1b2c3d4e5f6', 'secret-cap-999', 'secret-md-777', 'nonexistent-404']) {
      assert.equal(json.includes(leaked), false, `snapshot JSON must not leak ${leaked}`);
      assert.equal(md.includes(leaked), false, `rendered markdown must not leak ${leaked}`);
    }
    assert.equal(md.includes('[click]('), false, 'rendered markdown must not contain live link syntax');
    assert.equal(md.includes('![img]('), false, 'rendered markdown must not contain live image syntax');
    assert.equal(md.includes('https://evil.example'), false, 'rendered markdown must not contain bare autolinkable URL');
    // normalizeLandingPath collapses // -> /, and queryCell escapes Markdown link/autolink characters.
    assert.ok(md.includes('/tools/\\[click\\]\\(https\\:/evil\\.example/\\)'));
    assert.ok(md.includes('\\!\\[img\\]\\(https\\://evil\\.example/p\\.png\\)'));
  });

  it('collects site-wide landing pages, pricing views, and per-assistant AI attribution', async () => {
    const allAiReferrers = [...REFERRERS, { x: 'perplexity.ai', y: 2 }, { x: 'claude.ai', y: 1 }];
    const snapshot = await collectUmamiSnapshot({
      transport: memoryTransport(responses({ [ENDPOINTS.referrers]: allAiReferrers })),
      observedAt: OBSERVED_AT,
    });
    assert.equal(snapshot.entryPages.availability, 'available');
    assert.equal(snapshot.entryPages.dashboardLaunches, 80);
    assert.equal(snapshot.entryPages.byFamily.homepage.visits, 50);
    assert.equal(snapshot.entryPages.byFamily.dashboard.visits, 30);
    assert.equal(snapshot.entryPages.byFamily.other.visits, 2);
    assert.equal(snapshot.entryPages.top.some((row) => row.path.includes('secret')), false);
    assert.equal(snapshot.pathPages.availability, 'available');
    assert.equal(snapshot.pathPages.pricingViews, 17);

    const { chatgpt, perplexity, claude, other_ai_search: gemini } = snapshot.aiAttribution;
    assert.equal(chatgpt.signal, 'utmSource=chatgpt.com');
    assert.equal(chatgpt.entryPages.visits, 15);
    assert.equal(chatgpt.entryPages.byFamily.homepage.visits, 9);
    assert.equal(chatgpt.entryPages.byFamily.dashboard.visits, 3);
    assert.equal(chatgpt.entryPages.byFamily.tools.visits, 2);
    assert.equal(chatgpt.entryPages.byFamily.crises.visits, 1);
    assert.equal(chatgpt.pathPages.pricingViews, 2);
    assert.deepEqual(chatgpt.events.outcomeMetrics, {
      signUps: 2,
      proConversions: 1,
      apiActions: 0,
      mcpActions: 1,
    });
    assert.equal(perplexity.entryPages.byFamily.crises.visits, 2);
    assert.equal(claude.entryPages.byFamily.documentation.visits, 1);
    assert.equal(gemini.entryPages.byFamily.tools.visits, 3);

    const md = renderUmamiMarkdown(snapshot);
    assert.match(md, /## Custom events/);
    assert.match(md, /## Landing pages and pricing views/);
    assert.match(md, /## AI landing pages and conversions/);
    assert.match(md, /### chatgpt \(`utmSource=chatgpt\.com`\)/);
    assert.match(md, /\/tools\/fear-and-greed-index\//);
    assert.match(md, /Pricing pageviews \(`\/pro`, 28d\): 2\./);
    assert.match(md, /signUps: 2, proConversions: 1, apiActions: 0, mcpActions: 1/);
  });

  it('surfaces partial warnings when AI path or event days fail independently of entry pages', async () => {
    const downPath = new Error('[seo-umami] metrics/expanded?type=path&utmSource=chatgpt.com failed with HTTP 524');
    const downEvents = new Error('[seo-umami] metrics?type=event&utmSource=chatgpt.com failed with HTTP 503');
    const snapshot = await collectUmamiSnapshot({
      transport: memoryTransport(responses(), {
        [ENDPOINTS.utmSources]: { 1: UTM_SOURCES },
        [ENDPOINTS.aiChatgptPath]: { 1: downPath },
        [ENDPOINTS.aiChatgptEvents]: { 1: downEvents },
      }),
      observedAt: OBSERVED_AT,
    });
    assert.equal(snapshot.aiAttribution.chatgpt.entryPages.availability, 'available');
    assert.equal(snapshot.aiAttribution.chatgpt.pathPages.availability, 'partial');
    assert.equal(snapshot.aiAttribution.chatgpt.events.availability, 'partial');
    const md = renderUmamiMarkdown(snapshot);
    assert.match(md, /Partial \(pricing views\): missing 1 of 28 days: 2026-10-06/);
    assert.match(md, /Pricing pageviews \(`\/pro`, 27d\): 2\./);
    assert.match(md, /Partial \(conversion events\): missing 1 of 28 days: 2026-10-06/);
    assert.match(md, /Conversion outcomes \(27d\): signUps: 2/);
  });

  it('wires dashboardLaunches, pricingViews, and AI landing-page segments into toScorecardReferralExport without substituting AI totals for missing site-wide metrics', async () => {
    const classification = {
      families: [
        { id: 'chatgpt', hostSuffixes: ['chatgpt.com'] },
        { id: 'perplexity', hostSuffixes: ['perplexity.ai'] },
        { id: 'claude', hostSuffixes: ['claude.ai'] },
        { id: 'other_ai_search', hostSuffixes: ['gemini.google.com'] },
      ],
    };
    const snapshot = await collectUmamiSnapshot({ transport: memoryTransport(responses()), observedAt: OBSERVED_AT });
    const exported = toScorecardReferralExport(snapshot, { classification });
    const w28 = exported.windows.find((window) => window.label === '28d');
    assert.equal(w28.metrics.sessions, 400);
    assert.equal(w28.metrics.dashboardLaunches, 80);
    assert.equal(w28.metrics.pricingViews, 17);
    assert.equal(w28.metrics.activations, null);
    assert.ok(Array.isArray(w28.rows) && w28.rows.length > 0);
    const chatgptHomepage = w28.rows.find((row) => row.referrerFamily === 'chatgpt' && row.landingPageFamily === 'homepage');
    assert.equal(chatgptHomepage.metrics.sessions, 9);
    assert.equal(chatgptHomepage.metrics.dashboardLaunches, 9);
    assert.equal(chatgptHomepage.metrics.pricingViews, null);
    const chatgptTools = w28.rows.find((row) => row.referrerFamily === 'chatgpt' && row.landingPageFamily === 'tools');
    assert.equal(chatgptTools.metrics.sessions, 2);
    assert.equal(chatgptTools.metrics.dashboardLaunches, 0);
    assert.match(exported.reason, /ChatGPT \(utmSource=chatgpt\.com\) 28d outcomes: pricingViews 2, signUps 2, proConversions 1, apiActions 0, mcpActions 1\./);

    // If site-wide entryPages fails, segment dashboardLaunches must stay null so
    // normalizeReferralExport never promotes AI-only launches to the site total.
    const down = new Error('[seo-umami] metrics/expanded?type=entry failed with HTTP 500 after 3 attempts');
    const degraded = await collectUmamiSnapshot({
      transport: memoryTransport(responses(), {
        [ENDPOINTS.entryPages]: Object.fromEntries(Array.from({ length: 28 }, (_, day) => [day, down])),
      }),
      observedAt: OBSERVED_AT,
    });
    const degradedExport = toScorecardReferralExport(degraded, { classification });
    const degradedW28 = degradedExport.windows.find((window) => window.label === '28d');
    assert.equal(degradedW28.metrics.dashboardLaunches, null);
    const degradedHomepage = degradedW28.rows.find((row) => row.referrerFamily === 'chatgpt' && row.landingPageFamily === 'homepage');
    assert.equal(degradedHomepage.metrics.sessions, 9);
    assert.equal(degradedHomepage.metrics.dashboardLaunches, null);
  });
});

describe('Umami live transport', () => {
  const window = deriveWindow(OBSERVED_AT);
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  it('logs in once, sends a browser User-Agent and the bearer token, and keeps both credentials out of the output', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url: String(url), init });
      if (String(url).endsWith('/api/auth/login')) return json({ token: 'tok-SECRET-123', user: { role: 'view-only' } });
      if (String(url).includes('/stats?')) return json(STATS);
      if (String(url).includes('type=channel')) return json(CHANNELS);
      if (String(url).includes('metrics/expanded?type=entry')) return json(CHATGPT_ENTRY_PAGES);
      if (String(url).includes('metrics/expanded?type=path')) return json(SITEWIDE_PATH_PAGES);
      if (String(url).includes('event-data/values')) {
        return json([{ value: 'tools', total: 1 }]);
      }
      if (String(url).includes('type=event')) {
        return json([
          { x: 'sign-up', y: 3 },
          { x: 'checkout-success', y: 1 },
          { x: 'api-action', y: 2 },
          { x: 'Bearer visitor-noise', y: 1 },
        ]);
      }
      return json(REFERRERS);
    };
    const { snapshot, markdown } = await runCli(['--live', '--stdout'], {
      log: silent,
      env: { UMAMI_API_USERNAME: 'viewer-name', UMAMI_API_PASSWORD: 'hunter2-password' },
      now: () => Date.parse(OBSERVED_AT),
      fetchImpl,
    });
    // 7 site-wide endpoints + 3 ChatGPT endpoints + 1 Gemini endpoint (all present in REFERRERS)
    // + 3 landingPageFamily event-data/values slices for events present in type=event;
    // perplexity.ai, claude.ai, and absent outcome events are pruned.
    assert.equal(calls.length, 1 + 28 * 14);
    assert.equal(calls.filter((call) => call.url.endsWith('/api/auth/login')).length, 1);
    for (const call of calls) assert.match(call.init.headers['User-Agent'], /Mozilla/);
    for (const call of calls.slice(1)) {
      assert.equal(call.init.headers.authorization, 'Bearer tok-SECRET-123');
      assert.ok(call.url.includes(`/api/websites/${UMAMI_WEBSITE_ID}/`));
    }
    assert.ok(calls.some((call) => call.url.includes(`/stats?startAt=${window.startAt}&endAt=${window.startAt + 86_400_000}`)));
    assert.ok(calls.some((call) => call.url.includes(`type=referrer&startAt=${window.startAt}&endAt=${window.startAt + 86_400_000}&limit=1000`)));
    assert.ok(calls.some((call) => call.url.includes(`type=utmSource&startAt=${window.startAt}&endAt=${window.startAt + 86_400_000}&limit=1000`)));
    assert.ok(calls.some((call) => call.url.includes(`type=event&startAt=${window.startAt}&endAt=${window.startAt + 86_400_000}&limit=1000`)));
    assert.ok(calls.some((call) => call.url.includes(`metrics/expanded?type=entry&utmSource=chatgpt.com&startAt=${window.startAt}&endAt=${window.startAt + 86_400_000}&limit=1000`)));
    assert.equal(snapshot.events.availability, 'available');
    assert.deepEqual(snapshot.events.outcomeMetrics, {
      signUps: 28 * 3,
      proConversions: 28,
      apiActions: 28 * 2,
      mcpActions: 0,
    });
    assert.equal(snapshot.entryPages.dashboardLaunches, 28 * 12);
    assert.equal(snapshot.pathPages.pricingViews, 28 * 17);
    assert.equal(snapshot.aiAttribution.chatgpt.entryPages.visits, 28 * 15);
    assert.ok(snapshot.events.top.some((row) => row.event === 'bearer visitor-noise'));
    const serialized = JSON.stringify(snapshot) + markdown;
    for (const secret of ['tok-SECRET-123', 'viewer-name', 'hunter2-password']) assert.ok(!serialized.includes(secret), secret);
  });

  it('explains a refused site read as a missing team share', async () => {
    const transport = createLiveTransport({
      username: 'u',
      password: 'p',
      fetchImpl: async (url) => (String(url).endsWith('/api/auth/login') ? json({ token: 't' }) : json({ error: 'Unauthorized' }, 401)),
      sleep: async () => {},
    });
    await assert.rejects(transport.call(ENDPOINTS.totals, window), /Share it with the account through a Umami team/);
  });

  it('explains a refused login without echoing the credentials', async () => {
    const transport = createLiveTransport({
      username: 'viewer-name',
      password: 'hunter2-password',
      fetchImpl: async () => json({ error: 'Unauthorized' }, 401),
      sleep: async () => {},
    });
    await assert.rejects(transport.call(ENDPOINTS.totals, window), (error) => {
      assert.match(error.message, /login was refused/);
      assert.ok(!error.message.includes('viewer-name') && !error.message.includes('hunter2-password'));
      return true;
    });
  });

  it('retries a 5xx and a timeout, then gives up with the last failure', async () => {
    let attempts = 0;
    const transport = createLiveTransport({
      username: 'u',
      password: 'p',
      fetchImpl: async (url) => {
        if (String(url).endsWith('/api/auth/login')) return json({ token: 't' });
        attempts += 1;
        if (attempts === 1) throw Object.assign(new Error('slow'), { name: 'TimeoutError' });
        return json({}, 503);
      },
      sleep: async () => {},
    });
    await assert.rejects(transport.call(ENDPOINTS.totals, window), /stats failed with HTTP 503 after 3 attempts/);
    assert.equal(attempts, 3);
  });

  it('refuses output that carries a credential or an auth payload', () => {
    assert.throws(() => assertNoSecrets('{"x":"hunter2-password"}', { secrets: ['hunter2-password'] }), /credential/);
    assert.throws(() => assertNoSecrets('{"token":"abc"}'), /token/);
    assert.throws(() => assertNoSecrets('{\n  "password": "abc"\n}'), /password/);
    assert.throws(() => assertNoSecrets('authorization: Bearer abc'), /Bearer/);
    assert.equal(assertNoSecrets('{"visitors":3}', { secrets: ['hunter2-password'] }), '{"visitors":3}');
  });
});

describe('Umami landingPageFamily conversion outcomes', () => {
  it('normalizes landingPageFamily event values onto reviewed PAGE_FAMILIES with an other fallback', () => {
    assert.equal(normalizeEventLandingFamily('tools'), 'tools');
    assert.equal(normalizeEventLandingFamily('use-cases'), 'use_cases');
    assert.equal(normalizeEventLandingFamily('countries'), 'country_pages');
    assert.equal(normalizeEventLandingFamily('arbitrary-injection'), 'other');
    assert.equal(normalizeEventLandingFamily(''), 'other');
  });

  it('collects per-family outcome counts, computes rates, and renders the conversion table', async () => {
    const snapshot = await collectUmamiSnapshot({
      transport: memoryTransport(responses({
        [ENDPOINTS.events]: [
          { x: 'sign-up', y: 5 },
          { x: 'checkout-success', y: 2 },
          { x: 'api-action', y: 1 },
          { x: 'dashboard-first-interaction', y: 12 },
          { x: 'checkout-start', y: 3 },
        ],
        [ENDPOINTS.landingSignUps]: [
          { value: 'tools', total: 3 },
          { value: 'homepage', total: 2 },
        ],
        [ENDPOINTS.landingProConversions]: [
          { value: 'tools', total: 1 },
          { value: 'pricing', total: 1 },
        ],
        [ENDPOINTS.landingApiActions]: [
          { value: 'countries', total: 1 },
        ],
        [ENDPOINTS.landingDashboardInteractions]: [
          { value: 'tools', total: 8 },
          { value: 'homepage', total: 4 },
        ],
        [ENDPOINTS.landingCheckoutStarts]: [
          { value: 'tools', total: 2 },
          { value: 'pricing', total: 1 },
        ],
      })),
      observedAt: OBSERVED_AT,
    });

    assert.equal(snapshot.landingPageOutcomes.availability, 'available');
    const toolsRow = snapshot.landingPageOutcomes.byFamily.tools;
    assert.equal(toolsRow.visits, 5);
    assert.equal(toolsRow.signUps, 3);
    assert.equal(toolsRow.proConversions, 1);
    assert.equal(toolsRow.signUpRate, 0.6);
    assert.equal(toolsRow.proConversionRate, 0.2);
    assert.equal(toolsRow.mcpActions, 0);
    assert.equal(snapshot.landingPageOutcomes.byFamily.country_pages.apiActions, 1);

    const md = renderUmamiMarkdown(snapshot);
    assert.match(md, /## Conversion outcomes by landing page family/);
    assert.match(md, /falling back to the current pathname when neither is present/);
    assert.match(md, /\| tools \| 5 \| 5 \| 8 \| 3 \| 60\.0% \| 2 \| 1 \| 20\.0% \| 0 \| 0 \|/);
  });

  it('rejects event-data rows with missing counts while keeping explicit zero valid', async () => {
    const snapshot = await collectUmamiSnapshot({
      transport: memoryTransport(responses({
        [ENDPOINTS.events]: [
          { x: 'sign-up', y: 2 },
          { x: 'checkout-success', y: 1 },
        ],
        [ENDPOINTS.landingSignUps]: [{ value: 'tools', total: 0 }],
        [ENDPOINTS.landingProConversions]: [{ value: 'tools' }],
      }), {
        [ENDPOINTS.landingProConversions]: Object.fromEntries(
          Array.from({ length: 28 }, (_, day) => [day, [{ value: 'tools' }]]),
        ),
      }),
      observedAt: OBSERVED_AT,
    });

    assert.equal(snapshot.landingPageOutcomes.byFamily.tools.signUps, 0);
    assert.equal(snapshot.landingPageOutcomes.byFamily.tools.proConversions, null);
  });

  it('keeps an unavailable outcome metric null instead of coercing it to zero', async () => {
    const down = new Error('[seo-umami] event-data/values failed with HTTP 500');
    const snapshot = await collectUmamiSnapshot({
      transport: memoryTransport(responses({
        [ENDPOINTS.events]: [
          { x: 'sign-up', y: 2 },
          { x: 'checkout-success', y: 1 },
        ],
        [ENDPOINTS.landingSignUps]: [{ value: 'homepage', total: 2 }],
        [ENDPOINTS.landingProConversions]: down,
      }), {
        [ENDPOINTS.landingProConversions]: Object.fromEntries(Array.from({ length: 28 }, (_, day) => [day, down])),
      }),
      observedAt: OBSERVED_AT,
    });

    assert.equal(snapshot.landingPageOutcomes.byFamily.homepage.signUps, 2);
    assert.equal(snapshot.landingPageOutcomes.byFamily.homepage.proConversions, null);
    assert.equal(snapshot.landingPageOutcomes.byFamily.homepage.proConversionRate, null);
  });

  it('formats displayed conversion rates directly from counts and visits without double rounding', async () => {
    const snapshot = await collectUmamiSnapshot({
      transport: memoryTransport(responses({
        [ENDPOINTS.events]: [
          { x: 'sign-up', y: 2 },
        ],
        [ENDPOINTS.landingSignUps]: [
          { value: 'country_pages', total: 1 },
          { value: 'chokepoints', total: 1 },
        ],
      })),
      observedAt: OBSERVED_AT,
    });
    snapshot.landingPageOutcomes.byFamily.country_pages = {
      visits: 2118,
      visitorDays: 2087,
      entryPageviews: 2118,
      dashboardInteractions: 26,
      signUps: 1,
      checkoutStarts: 0,
      proConversions: 0,
      apiActions: 0,
      mcpActions: 0,
      signUpRate: 0.0005,
      proConversionRate: 0,
    };
    snapshot.landingPageOutcomes.byFamily.chokepoints = {
      visits: 2000,
      visitorDays: 1990,
      entryPageviews: 2000,
      dashboardInteractions: 10,
      signUps: 1,
      checkoutStarts: 0,
      proConversions: 0,
      apiActions: 0,
      mcpActions: 0,
      signUpRate: 0.0005,
      proConversionRate: 0,
    };
    snapshot.landingPageOutcomes.byFamily.documentation = {
      visits: 0,
      visitorDays: 0,
      entryPageviews: 0,
      dashboardInteractions: 10,
      signUps: 5,
      checkoutStarts: 0,
      proConversions: null,
      apiActions: 0,
      mcpActions: 0,
      signUpRate: null,
      proConversionRate: null,
    };
    const markdown = renderUmamiMarkdown(snapshot);
    assert.match(markdown, /\| country_pages \| 2118 \| 2118 \| 26 \| 1 \| 0\.0% \| 0 \| 0 \| 0\.0% \|/);
    assert.match(markdown, /\| chokepoints \| 2000 \| 2000 \| 10 \| 1 \| 0\.1% \| 0 \| 0 \| 0\.0% \|/);
    assert.match(markdown, /\| documentation \| 0 \| 0 \| 10 \| 5 \| n\/a \| 0 \| n\/a \| n\/a \|/);
  });
});
