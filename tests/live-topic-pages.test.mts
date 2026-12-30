import { afterEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import middleware from '../middleware';
import {
  LIVE_TOPIC_PAGES,
  liveTopicPageForPath,
  liveTopicReading,
  liveTopicRpcPath,
} from '../scripts/live-pages/index.mjs';
import { finiteNumber, liveSectionMarkers, replaceLiveSection, replaceLiveTopicHead } from '../scripts/live-pages/common.mjs';
import { debtAt } from '../scripts/live-pages/national-debt.mjs';
import weoFiscalPeriods from '../scripts/shared/weo-fiscal-periods.mjs';
import { isPublicSharedRpcRequest, LIVE_TOPIC_RPC_PATHS } from '../src/shared/public-rpc-cache.ts';
import { renderLiveTopicPage } from '../scripts/build-live-topic-pages.mjs';
import { WORLD_MONITOR_ORG } from '../scripts/build-crawlable-corpus.mjs';

const NOW = Date.parse('2026-10-18T09:00:00Z');
const HOUR = 3_600_000;

const page = (slug: string) => {
  const found = LIVE_TOPIC_PAGES.find((candidate) => candidate.slug === slug);
  assert.ok(found, slug);
  return found;
};

function category(score: number, degraded = false) {
  return { score, weight: 0.1, contribution: score / 10, degraded, inputsJson: '{}' };
}

function fearGreedPayload(seededAt = new Date(NOW - 2 * HOUR).toISOString()) {
  return {
    compositeScore: 56.8,
    compositeLabel: 'Neutral',
    previousScore: 55,
    seededAt,
    sentiment: category(34, true),
    volatility: category(60),
    positioning: category(50),
    trend: category(70),
    breadth: category(52),
    momentum: category(61),
    liquidity: category(45),
    credit: category(58),
    macro: category(40),
    crossAsset: category(66),
    vix: 19.99,
    cnnFearGreed: 18,
    cnnLabel: 'Extreme Fear',
    aaiiBull: 39,
    aaiiBear: 42,
  };
}

function debtPayload(seededAt = new Date(NOW - 2 * 24 * HOUR).toISOString()) {
  const baselineTs = Date.parse('2027-01-01T00:00:00Z');
  return {
    seededAt,
    entries: [
      { iso3: 'USA', debtUsd: 44e12, gdpUsd: 34e12, debtToGdp: 128.7, perSecondRate: 84_737, baselineTs, source: 'IMF WEO 2027' },
      { iso3: 'JPN', debtUsd: 9e12, gdpUsd: 4e12, debtToGdp: 230, perSecondRate: 5_000, baselineTs, source: 'IMF WEO 2027' },
      { iso3: 'NOR', debtUsd: 0.2e12, gdpUsd: 0.5e12, debtToGdp: 40, perSecondRate: 0, baselineTs, source: 'IMF WEO 2027' },
    ],
  };
}

function outagesPayload(fetchedAt = NOW - 20 * 60_000) {
  return {
    fetchedAt,
    outages: [
      { id: 'a', country: 'Namibia', severity: 'OUTAGE_SEVERITY_TOTAL', categories: ['Cloudflare Radar', 'POWER OUTAGE'], detectedAt: NOW - 4 * 24 * HOUR, endedAt: NOW - 3 * 24 * HOUR, description: 'Substation fault.', link: 'https://x.com/CloudflareRadar/status/1' },
      { id: 'b', country: 'Russian Federation', severity: 'OUTAGE_SEVERITY_PARTIAL', categories: ['Cloudflare Radar', 'MILITARY ACTION'], detectedAt: NOW - 11 * 24 * HOUR, endedAt: 0, description: '', link: 'javascript:alert(1)' },
    ],
  };
}

function marketsPayload(fetchedAt = NOW - 30 * 60_000) {
  return {
    fetchedAt,
    dataAvailable: true,
    markets: [
      { id: 'iran', title: 'Will the U.S. invade Iran before 2027?', yesPrice: 0.145, volume: 74_529_597, url: 'https://polymarket.com/event/iran', closesAt: Date.parse('2026-12-31T23:59:00Z'), category: '', source: 'MARKET_SOURCE_POLYMARKET' },
      { id: 'fed', title: 'Fed cut in December </script><script>alert(1)</script>', yesPrice: 0.6, volume: 2_000_000, url: 'https://evil.example/x', closesAt: 0, category: '', source: 'MARKET_SOURCE_KALSHI' },
    ],
  };
}

const DAY = 24 * HOUR;

function yieldCurvePayload(date = Date.parse('2026-10-16T00:00:00Z'), overrides: Record<string, unknown> = {}) {
  return {
    unavailable: false,
    curves: [{
      date,
      oneMonth: 4.12, oneAndAHalfMonth: 4.14, twoMonth: 4.17, threeMonth: 4.26, fourMonth: 4.32, sixMonth: 4.34,
      oneYear: 4.46, twoYear: 4.74, threeYear: 4.82, fiveYear: 4.89, sevenYear: 4.98, tenYear: 5.09, twentyYear: 5.47, thirtyYear: 5.43,
      ...overrides,
    }],
  };
}

function oilPayload() {
  return {
    // Oldest first, unlike the seed, so the record cannot rely on order.
    crudeWeeks: [
      { period: '2026-09-25', stocksMb: 425.1, weeklyChangeMb: 1.2 },
      { period: '2026-10-02', stocksMb: 424.134, weeklyChangeMb: -0.966 },
      { period: '2026-10-09', stocksMb: 415.577, weeklyChangeMb: -8.557 },
    ],
    spr: { latestStocksMb: 282.983, changeWow: 0, weeks: [{ period: '2026-10-09', stocksMb: 282.983 }, { period: '2026-10-02', stocksMb: 283.5 }] },
    natGasWeeks: [{ period: '2026-10-09', storBcf: 3567, weeklyChangeBcf: 67 }],
    euGas: { fillPct: 74.31, fillPctChange1d: 0.09, trend: 'injecting', history: [{ date: '2026-10-15', fillPct: 74.22 }, { date: '2026-10-16', fillPct: 74.31 }] },
    refinery: { inputsMbpd: 16.615, period: '2026-10-09' },
    updatedAt: new Date(NOW).toISOString(),
  };
}

describe('live topic readings', () => {
  it('reads the Fear & Greed composite with CNN and AAII beside it, and refuses a stale seed', () => {
    const record = liveTopicReading(page('fear-and-greed-index'), fearGreedPayload(), NOW);
    assert.equal(record.score, 56.8);
    assert.deepEqual(record.cnn, { score: 18, label: 'Extreme Fear' });
    assert.deepEqual(record.aaii, { bull: 39, bear: 42 });
    assert.equal(record.categories.length, 10);
    assert.equal(record.categories[0].partial, true, 'a degraded category is shown as partial, not dropped');
    assert.equal(liveTopicReading(page('fear-and-greed-index'), fearGreedPayload(new Date(NOW - 25 * HOUR).toISOString()), NOW), null);
    assert.equal(liveTopicReading(page('fear-and-greed-index'), { compositeScore: 140, compositeLabel: 'x', seededAt: new Date(NOW).toISOString() }, NOW), null);
  });

  it('extrapolates debt the way the dashboard panel does and refuses data older than 60 days', () => {
    const payload = debtPayload();
    const record = liveTopicReading(page('national-debt-clock'), payload, NOW);
    const expectedUs = 44e12 + 84_737 * ((NOW - payload.entries[0].baselineTs) / 1000);
    assert.equal(record.us.debtUsd, expectedUs);
    assert.equal(debtAt(payload.entries[2], NOW), 0.2e12, 'a surplus country does not tick');
    assert.deepEqual(record.top.map((country: { name: string }) => country.name), ['United States', 'Japan', 'Norway']);
    assert.equal(record.countryCount, 3);
    assert.equal(liveTopicReading(page('national-debt-clock'), debtPayload(new Date(NOW - 61 * 24 * HOUR).toISOString()), NOW), null);
  });

  it('explains the Treasury and IMF measures only when Treasury supplies the US figure', () => {
    const note = "US debt is Treasury's federal total public debt outstanding";
    const render = (payload: ReturnType<typeof debtPayload>) => page('national-debt-clock').renderSection(liveTopicReading(page('national-debt-clock'), payload, NOW), { live: true });
    assert.doesNotMatch(render(debtPayload()), new RegExp(note));
    const treasuryBacked = debtPayload();
    treasuryBacked.entries[0].source = 'IMF WEO 2027 + US Treasury FiscalData';
    assert.match(render(treasuryBacked), new RegExp(note));
  });

  it('lists outages newest first, marks ongoing ones and drops unsafe links', () => {
    const record = liveTopicReading(page('internet-outages'), outagesPayload(), NOW);
    assert.deepEqual(record.outages.map((outage: { country: string }) => outage.country), ['Namibia', 'Russian Federation']);
    assert.equal(record.ongoing, 1);
    assert.equal(record.outages[0].severity, 'Nationwide');
    assert.equal(record.outages[1].link, null);
    const empty = liveTopicReading(page('internet-outages'), { fetchedAt: NOW, outages: [] }, NOW);
    assert.equal(empty.total, 0, 'an empty seeded list is a real "no disruptions" reading');
  });

  it('ranks markets by volume, keeps venue links on the venue host and refuses a stale capture', () => {
    const record = liveTopicReading(page('prediction-markets'), marketsPayload(), NOW);
    assert.equal(record.markets[0].yesPct, 14.5);
    assert.equal(record.markets[1].url, null, 'a link off the venue host is dropped');
    assert.equal(liveTopicReading(page('prediction-markets'), marketsPayload(NOW - 7 * HOUR), NOW), null);
    assert.equal(liveTopicReading(page('prediction-markets'), { dataAvailable: false, markets: [] }, NOW), null);
  });

  it('lets a programming error propagate instead of publishing "no reading"', () => {
    const broken = { ...page('internet-outages'), record: () => { throw new TypeError('bug'); } };
    assert.throws(() => liveTopicReading(broken, {}, NOW), TypeError);
  });
});

describe('live topic readings never publish a missing value as a fact', () => {
  it('treats null and empty strings as absent, not zero', () => {
    assert.equal(finiteNumber(null), null);
    assert.equal(finiteNumber(''), null);
    assert.equal(finiteNumber(undefined), null);
    assert.equal(finiteNumber(0), 0);
    assert.equal(finiteNumber('12.5'), 12.5);
  });

  it('drops a VIX of 0, which the handler sends when VIX is unavailable', () => {
    const topic = page('fear-and-greed-index');
    for (const vix of [0, null]) {
      const record = liveTopicReading(topic, { ...fearGreedPayload(), vix }, NOW);
      assert.equal(record.vix, null);
      assert.doesNotMatch(topic.renderSection(record, { live: true }), />VIX</);
    }
  });

  it('drops a market without a price instead of publishing it at 0% yes', () => {
    const payload = marketsPayload();
    payload.markets[0].yesPrice = null as never;
    const record = liveTopicReading(page('prediction-markets'), payload, NOW);
    assert.deepEqual(record.markets.map((market: { title: string }) => market.title.slice(0, 3)), ['Fed']);
  });

  it('dates outages by the seeder fetch and refuses a list retained past two hours', () => {
    const topic = page('internet-outages');
    const fetchedAt = NOW - 20 * 60_000;
    assert.equal(liveTopicReading(topic, outagesPayload(fetchedAt), NOW).asOf, new Date(fetchedAt).toISOString());
    assert.equal(liveTopicReading(topic, outagesPayload(NOW - 3 * HOUR), NOW), null);
    assert.equal(liveTopicReading(topic, outagesPayload(0), NOW), null, 'an unknown fetch time is not current');
  });

  it('writes a single disruption in the singular', () => {
    const topic = page('internet-outages');
    const payload = outagesPayload();
    payload.outages = payload.outages.slice(0, 1);
    const section = topic.renderSection(liveTopicReading(topic, payload, NOW), { live: true });
    assert.match(section, /lists 1 internet disruption in 1 country /);
    assert.match(section, /, now ended\./);
    assert.doesNotMatch(section, /of them ongoing/);
  });

  it('labels market totals as every tracked market and says how many rows are shown', () => {
    const topic = page('prediction-markets');
    const payload = marketsPayload();
    payload.markets = Array.from({ length: 20 }, (_, index) => ({ ...payload.markets[0], id: `m${index}`, title: `Market ${index}`, volume: 1_000_000 + index }));
    const record = liveTopicReading(topic, payload, NOW);
    assert.equal(record.total, 20);
    assert.equal(record.markets.length, 15);
    const section = topic.renderSection(record, { live: true });
    assert.match(section, /Markets tracked/);
    assert.match(section, /Volume traded, all tracked markets/);
    assert.match(section, /The 15 most traded of 20 tracked markets/);
    assert.match(section, /tracks 20 Polymarket and Kalshi markets/);
  });

  it('reads the latest Treasury curve with both spreads and refuses a curve older than seven days', () => {
    const topic = page('treasury-yield-curve');
    const record = liveTopicReading(topic, yieldCurvePayload(), NOW);
    assert.equal(record.asOf, '2026-10-16T00:00:00.000Z');
    assert.equal(record.points.length, 14);
    assert.equal(record.tenTwoBp, 35, 'floating-point 5.09 - 4.74 rounds to whole basis points');
    assert.equal(record.tenThreeMonthBp, 83);
    assert.equal(liveTopicReading(topic, yieldCurvePayload(NOW - 8 * DAY), NOW), null);
    assert.equal(liveTopicReading(topic, { curves: [], unavailable: true }, NOW), null);
    assert.equal(liveTopicReading(topic, yieldCurvePayload(undefined, { tenYear: null }), NOW), null, 'no 10-year, no headline');
  });

  it('dates the curve by its business day, not a clock time, and calls an inversion an inversion', () => {
    const topic = page('treasury-yield-curve');
    const section = topic.renderSection(liveTopicReading(topic, yieldCurvePayload(), NOW), { live: true });
    assert.match(section, /<p data-live-answer>On Oct 16, 2026, the US Treasury par yield curve had the 10-year at 5\.09%, the 2-year at 4\.74% and the 3-month at 4\.26%\. The 10-year minus 2-year spread was \+35 basis points, so the curve was not inverted\./);
    assert.match(section, /<time data-live-updated datetime="2026-10-16">Live reading for Oct 16, 2026<\/time>/);
    assert.doesNotMatch(section, /UTC/);
    const inverted = topic.renderSection(liveTopicReading(topic, yieldCurvePayload(undefined, { twoYear: 5.3 }), NOW), { live: true });
    assert.match(inverted, /spread was -21 basis points, so the curve was inverted\./);
  });

  it('reads the newest EIA week whatever the order, and refuses a week older than 21 days', () => {
    const topic = page('crude-oil-inventories');
    const payload = oilPayload();
    const record = liveTopicReading(topic, payload, NOW);
    assert.equal(record.asOf, '2026-10-09T00:00:00.000Z');
    assert.equal(record.crudeMb, 415.6);
    assert.equal(record.crudeChangeMb, -8.557);
    assert.equal(record.sprMb, 283);
    assert.equal(record.sprChangeMb, -0.5, 'the SPR change comes from the weeks, not the handler default of 0');
    assert.deepEqual(record.weeks.map((week: { period: string }) => week.period), ['2026-10-09', '2026-10-02', '2026-09-25']);
    assert.deepEqual(record.euGas, { date: '2026-10-16T00:00:00.000Z', fillPct: 74.3 });
    assert.equal(liveTopicReading(topic, oilPayload(), Date.parse('2026-10-31T00:00:00Z')), null);
    assert.equal(liveTopicReading(topic, { crudeWeeks: [], natGasWeeks: [], updatedAt: '' }, NOW), null);
    const section = topic.renderSection(record, { live: true });
    assert.match(section, /For the week ending Oct 9, 2026, US commercial crude oil inventories were 415\.6 million barrels, down 8\.6 million barrels from the prior week, according to the EIA\. The Strategic Petroleum Reserve held 283\.0 million barrels\. US working natural gas in storage was 3,567 billion cubic feet\./);
    assert.match(section, /Live reading for Oct 9, 2026/);
    assert.match(section, /<strong>415\.6M bbl<\/strong><small>-8\.6M bbl on the week<\/small>/);
    payload.spr.weeks[1].stocksMb = 282.99;
    const flat = topic.renderSection(liveTopicReading(topic, payload, NOW), { live: true });
    assert.match(flat, /<strong>283\.0M bbl<\/strong><small>Unchanged on the week<\/small>/, 'a change that rounds to zero is not written as 0.0');
    payload.spr.weeks[1].period = '2026-09-25';
    const gap = liveTopicReading(topic, payload, NOW);
    assert.equal(gap.sprMb, 283);
    assert.equal(gap.sprChangeMb, null, 'a skipped SPR week makes the prior reading two weeks old, not "on the week"');
  });

  it('skips an EIA week dated on a day that does not exist', () => {
    const topic = page('crude-oil-inventories');
    const payload = oilPayload();
    payload.crudeWeeks.push({ ...payload.crudeWeeks[0], period: '2026-09-31' });
    const record = liveTopicReading(topic, payload, NOW);
    assert.deepEqual(record.weeks.map((week: { period: string }) => week.period), ['2026-10-09', '2026-10-02', '2026-09-25']);
  });

  it('drops an inventory section from another report week or with a zero placeholder', () => {
    const topic = page('crude-oil-inventories');
    const payload = oilPayload();
    payload.spr = { latestStocksMb: 0, changeWow: 0, weeks: [{ period: '2026-10-02', stocksMb: 283.5 }] };
    payload.natGasWeeks = [{ period: '2026-10-09', storBcf: 0, weeklyChangeBcf: 0 }];
    payload.refinery = { inputsMbpd: 16.6, period: '2026-10-02' };
    payload.euGas.history = [{ date: '2026-10-10', fillPct: 73 }];
    const record = liveTopicReading(topic, payload, NOW);
    assert.equal(record.sprMb, null, "an SPR figure from the prior week is not this week's");
    assert.equal(record.natGasBcf, null);
    assert.equal(record.refineryMbpd, null);
    assert.equal(record.euGas, null, 'EU storage older than four days is dropped');
    const section = topic.renderSection(record, { live: true });
    assert.doesNotMatch(section, /Strategic Petroleum Reserve held|natural gas in storage was|EU gas storage|agsi\.gie\.eu/);
  });
});

describe('live topic sections', () => {
  it('explains the verified fiscal periods and the calendar-year fallback for debt', () => {
    const explainer = page('national-debt-clock').explainer;
    assert.match(explainer, /<li>June 30 of the WEO-labelled year: [^<]*Egypt/);
    assert.match(explainer, /<li>March 31 of the following year: [^<]*India/);
    assert.match(explainer, /midnight UTC immediately after/);
    assert.match(explainer, /Other countries[^<]*December 31[^<]*fallback/);
    assert.match(explainer, /Singapore[^<]*blend/);
    assert.doesNotMatch(explainer, /reaching the IMF figure on December 31/);
  });

  it('names every economy in the WEO fiscal-period table on the debt explainer', () => {
    const explainer = page('national-debt-clock').explainer;
    const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    const items = [...explainer.matchAll(/<li>([^:<]+): ([^<]+)<\/li>/g)].map(([, label, names]) => ({ label, names: names.split(', ') }));
    for (const row of Object.values(weoFiscalPeriods.countries)) {
      const expected = `${months[row.endMonth - 1]} ${row.endDay} of ${row.yearLabel === 'start' ? 'the following year' : 'the WEO-labelled year'}`;
      const holders = items.filter((item) => item.names.includes(row.name));
      assert.deepEqual(holders.map((item) => item.label), [expected], row.name);
    }
  });

  it('states the reading with its date and carries matching FAQ markup that cannot close its script tag', () => {
    const topic = page('prediction-markets');
    const section = topic.renderSection(liveTopicReading(topic, marketsPayload(), NOW), { live: true });
    const answer = section.match(/<p data-live-answer>([^<]*)<\/p>/)?.[1] ?? '';
    assert.match(answer, /^As of Oct 18, 2026/);
    const ld = section.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)?.[1] ?? '';
    assert.ok(!ld.includes('</script'), 'market titles cannot end the JSON-LD script');
    const faq = JSON.parse(ld);
    assert.equal(faq.mainEntity[0].name, topic.question);
    assert.ok(section.includes('data-live-at-request'));
  });

  it('attributes the FAQ to the canonical Organization in every state, since middleware renders it outside the corpus attribution pass (#7980)', () => {
    for (const topic of LIVE_TOPIC_PAGES) {
      for (const section of [topic.renderSection(null, { live: false }), topic.renderSection(null, { live: true })]) {
        const faq = JSON.parse(section.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)?.[1] ?? '{}');
        assert.deepEqual(faq.author, WORLD_MONITOR_ORG, `${topic.slug} FAQ author`);
      }
    }
  });

  it('renders "no current reading" without a dated claim when the record is null', () => {
    for (const topic of LIVE_TOPIC_PAGES) {
      const section = topic.renderSection(null, { live: false });
      assert.ok(!section.includes('<time'), `${topic.slug} makes no dated claim without a reading`);
      assert.match(section, /No current reading/);
    }
  });

  it('replaces exactly one marked section', () => {
    const { start, end } = liveSectionMarkers('x');
    assert.equal(replaceLiveSection(`a${start}old${end}b`, 'x', 'new'), 'anewb');
    assert.equal(replaceLiveSection('no markers', 'x', 'new'), null);
    assert.equal(replaceLiveSection(`${start}1${end}${start}2${end}`, 'x', 'new'), null);
  });

  it('replaces live head tags only before </head>, ignoring body <title> tags and failing open on malformed heads', () => {
    const head = '<head><title>Old</title><meta name="description" content="Old desc"><meta property="og:title" content="Old"><meta property="og:description" content="Old desc"><meta name="twitter:title" content="Old"><meta name="twitter:description" content="Old desc"></head>';
    const body = '<body><svg><title>Fiji</title><title>Tanzania</title></svg></body>';
    const meta = { title: 'New & Live', description: 'Live desc <1>' };
    const updated = replaceLiveTopicHead(`<!doctype html><html>${head}${body}</html>`, meta);
    assert.match(updated, /<head><title>New &amp; Live<\/title><meta name="description" content="Live desc &lt;1&gt;"><meta property="og:title" content="New &amp; Live"><meta property="og:description" content="Live desc &lt;1&gt;"><meta name="twitter:title" content="New &amp; Live"><meta name="twitter:description" content="Live desc &lt;1&gt;"><\/head>/);
    assert.ok(updated.endsWith(`${body}</html>`), 'body SVG titles stay untouched');

    const noHeadClose = `<!doctype html><html>${head.replace('</head>', '')}<body><p>ok</p></body></html>`;
    assert.equal(replaceLiveTopicHead(noHeadClose, meta), noHeadClose, 'fails open without </head>');

    const dupHeadTitle = `<!doctype html><html>${head.replace('<title>Old</title>', '<title>Old</title><title>Dup</title>')}${body}</html>`;
    assert.equal(replaceLiveTopicHead(dupHeadTitle, meta), dupHeadTitle, 'fails open on duplicate <title> inside <head>');

    const missingLastMeta = `<!doctype html><html>${head.replace('<meta name="twitter:description" content="Old desc">', '')}${body}</html>`;
    assert.equal(replaceLiveTopicHead(missingLastMeta, meta), missingLastMeta, 'fails open when any required head meta tag is missing');
  });

  const pageTpl = {
    escapeHtml: (value: string) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
    absoluteUrl: (base: string, path: string) => new URL(path, base).href,
    breadcrumbLd: () => ({}),
    pageDocument: ({ body }: { body: string }) => `<!doctype html><html><body><main>${body}</main></body></html>`,
  };

  it('labels built fallback pages with a published reading eyebrow and non-live subtitle', () => {
    const debt = page('national-debt-clock');
    const debtRecord = liveTopicReading(debt, debtPayload(), NOW);
    const builtDebt = renderLiveTopicPage({ page: debt, record: debtRecord, baseUrl: 'https://www.worldmonitor.app', lastmod: '2026-10-18', tpl: pageTpl });
    assert.match(builtDebt, /<p class="eyebrow">Published reading · Oct 18, 2026<\/p>/);
    assert.doesNotMatch(builtDebt, /<p class="eyebrow">Live data<\/p>/);
    assert.doesNotMatch(builtDebt, /<p class="lede">[^<]*updated live/i);

    for (const topic of LIVE_TOPIC_PAGES) {
      const builtEmpty = renderLiveTopicPage({ page: topic, record: null, baseUrl: 'https://www.worldmonitor.app', lastmod: '2026-10-18', tpl: pageTpl });
      assert.match(builtEmpty, /<p class="eyebrow">No current reading<\/p>/, topic.slug);
      assert.doesNotMatch(builtEmpty, /<p class="eyebrow">Live data<\/p>/, topic.slug);
      assert.doesNotMatch(builtEmpty, /<p class="lede">[^<]*latest published reading/i, topic.slug);
      assert.ok(builtEmpty.includes(`<p class="lede">${pageTpl.escapeHtml(topic.description)}</p>`), topic.slug);
    }
  });

  it('drops live and right-now wording on internet-outages when zero disruptions are ongoing', () => {
    const topic = page('internet-outages');
    const endedPayload = {
      fetchedAt: NOW - 20 * 60_000,
      outages: [
        { id: 'a', country: 'Namibia', severity: 'OUTAGE_SEVERITY_TOTAL', categories: ['Cloudflare Radar', 'POWER OUTAGE'], detectedAt: NOW - 4 * DAY, endedAt: NOW - 3 * DAY, description: 'Substation fault.', link: 'https://x.com/CloudflareRadar/status/1' },
        { id: 'b', country: 'Uruguay', severity: 'OUTAGE_SEVERITY_MAJOR', categories: ['Cloudflare Radar', 'CABLE CUT'], detectedAt: NOW - 6 * DAY, endedAt: NOW - 5 * DAY, description: 'Fiber cut.', link: '' },
      ],
    };
    const record = liveTopicReading(topic, endedPayload, NOW) as { latestEndedAt: string | null };
    assert.equal(record.latestEndedAt, new Date(NOW - 3 * DAY).toISOString());

    const liveSection = topic.renderSection(record, { live: true });
    assert.doesNotMatch(liveSection, /Live reading/);
    assert.doesNotMatch(liveSection, /right now/i);
    assert.match(liveSection, /latest confirmed disruption ended on Oct 15, 2026/i);
    assert.match(liveSection, /No ongoing disruptions/);

    const built = renderLiveTopicPage({ page: topic, record, baseUrl: 'https://www.worldmonitor.app', lastmod: '2026-10-18', tpl: pageTpl });
    assert.doesNotMatch(built, /<p class="eyebrow">Live data<\/p>/);
    assert.doesNotMatch(built, /Live reading/);
    assert.doesNotMatch(built, /right now/i);
    assert.match(built, /latest confirmed disruption ended on Oct 15, 2026/i);

    assert.match(built, /<p class="lede">[^<]*Instagram or Azure, are not counted here\.<\/p>/);

    const emptyRecord = liveTopicReading(topic, { fetchedAt: NOW, outages: [] }, NOW);
    const emptyLiveSection = topic.renderSection(emptyRecord, { live: true });
    assert.doesNotMatch(emptyLiveSection, /Live reading|right now/i);
    assert.match(emptyLiveSection, /No ongoing disruptions/);

    const legacyEnded = { asOf: new Date(NOW).toISOString(), total: 1, ongoing: 0, countries: 1, oldest: new Date(NOW - 4 * DAY).toISOString(), outages: [{ country: 'Namibia', severity: 'Nationwide', cause: 'Power outage', detectedAt: new Date(NOW - 4 * DAY).toISOString(), ongoing: false, description: '', link: null }] };
    const legacyBuilt = renderLiveTopicPage({ page: topic, record: legacyEnded, baseUrl: 'https://www.worldmonitor.app', lastmod: '2026-10-18', tpl: pageTpl });
    assert.doesNotMatch(legacyBuilt, /<p class="eyebrow">Live data<\/p>/);
    assert.doesNotMatch(legacyBuilt, /Invalid Date|Live reading|right now/i);

    const overlappingPayload = {
      fetchedAt: NOW - 20 * 60_000,
      outages: [
        { id: 'a', country: 'Namibia', severity: 'OUTAGE_SEVERITY_TOTAL', categories: ['Cloudflare Radar', 'POWER OUTAGE'], detectedAt: NOW - 4 * DAY, endedAt: NOW - 3 * DAY, description: '', link: '' },
        { id: 'b', country: 'Uruguay', severity: 'OUTAGE_SEVERITY_MAJOR', categories: ['Cloudflare Radar', 'CABLE CUT'], detectedAt: NOW - 6 * DAY, endedAt: NOW - DAY, description: '', link: '' },
      ],
    };
    const overlappingSection = topic.renderSection(liveTopicReading(topic, overlappingPayload, NOW), { live: true });
    assert.match(overlappingSection, /The latest confirmed disruption ended on Oct 17, 2026: a regional disruption in Uruguay \(cable cut\)/);

    const snapshotAt = Date.UTC(2026, 11, 5, 23, 55);
    const renderAfterMidnight = Date.UTC(2026, 11, 6, 0, 5);
    const midnightPayload = {
      fetchedAt: snapshotAt,
      outages: [
        { id: 'c', country: 'Namibia', severity: 'OUTAGE_SEVERITY_TOTAL', categories: ['Cloudflare Radar', 'POWER OUTAGE'], detectedAt: Date.UTC(2026, 11, 5, 20, 0), endedAt: Date.UTC(2026, 11, 6, 0, 2), description: '', link: '' },
      ],
    };
    const midnightRecord = liveTopicReading(topic, midnightPayload, renderAfterMidnight) as { ongoing: number; latestEndedAt: string | null; outages: Array<{ endedAt: string | null; ongoing: boolean }> };
    assert.equal(midnightRecord.ongoing, 1);
    assert.equal(midnightRecord.latestEndedAt, null);
    assert.equal(midnightRecord.outages[0]?.endedAt, null);
    assert.equal(midnightRecord.outages[0]?.ongoing, true);
  });
});

describe('internet outages scope', () => {
  it('points to Service Status for cloud outages in every reading state', () => {
    const topic = page('internet-outages');
    const ongoing = liveTopicReading(topic, outagesPayload(), NOW);
    const none = liveTopicReading(topic, { fetchedAt: NOW, outages: [] }, NOW);
    for (const record of [ongoing, none, null]) {
      assert.match(topic.renderSection(record, { live: true }), /href="https:\/\/tech\.worldmonitor\.app\/dashboard">Service Status panel/);
    }
  });
});

describe('live topic public shapes', () => {
  it('opens exactly the registry routes to anonymous reads, and only as the bare public=1 shape', () => {
    assert.deepEqual([...LIVE_TOPIC_RPC_PATHS].sort(), LIVE_TOPIC_PAGES.map(liveTopicRpcPath).sort());
    for (const topic of LIVE_TOPIC_PAGES) {
      assert.ok(isPublicSharedRpcRequest(`https://www.worldmonitor.app${topic.statusPath}`), topic.statusPath);
      assert.ok(!isPublicSharedRpcRequest(`https://www.worldmonitor.app${liveTopicRpcPath(topic)}`));
      assert.ok(!isPublicSharedRpcRequest(`https://www.worldmonitor.app${topic.statusPath}&country=US`));
      assert.equal(liveTopicPageForPath(topic.path), topic);
    }
  });
});

describe('live topic pages through the middleware', () => {
  const topic = page('fear-and-greed-index');
  const pageUrl = `https://www.worldmonitor.app${topic.path}`;
  const builtUrl = `${pageUrl}?wm-built=1`;
  const builtHtml = `<!doctype html><html><body><main><h1>${topic.h1}</h1>
${topic.renderSection(null, { live: false })}
</main></body></html>`;

  afterEach(() => mock.restoreAll());

  function stubFetch(statusResponse: () => Response) {
    const calls: string[] = [];
    mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      calls.push(url);
      if (url === builtUrl) {
        return new Response(builtHtml, { status: 200, headers: { 'content-type': 'text/html', 'cache-control': 'public, max-age=3600', etag: 'W/"b"' } });
      }
      if (url.includes(liveTopicRpcPath(topic))) return statusResponse();
      throw new Error(`unexpected fetch ${url}`);
    });
    return calls;
  }

  function request(method = 'GET') {
    return new Request(pageUrl, { method, headers: { accept: 'text/html', 'user-agent': 'Mozilla/5.0 (compatible; OAI-SearchBot/1.0)' } });
  }

  it('serves the current reading with the short cache policy', async () => {
    const calls = stubFetch(() => Response.json(fearGreedPayload(new Date(Date.now() - HOUR).toISOString())));
    const response = await middleware(request());
    assert.ok(response instanceof Response);
    const html = await response.text();
    assert.equal(response.headers.get('x-wm-live-page'), topic.slug);
    assert.equal(response.headers.get('cache-control'), 'public, max-age=300, must-revalidate');
    assert.equal(response.headers.get('etag'), null);
    assert.match(html, /World Monitor Fear &amp; Greed Index reads 56\.8 out of 100/);
    const statusCall = calls.find((url) => url.includes(liveTopicRpcPath(topic)));
    assert.equal(new URL(statusCall!).search, '?public=1');
  });

  it('keeps the built page when the reading is stale or the read fails', async () => {
    stubFetch(() => Response.json(fearGreedPayload(new Date(Date.now() - 30 * HOUR).toISOString())));
    let response = await middleware(request());
    assert.equal(await response!.text(), builtHtml);
    assert.equal(response!.headers.get('x-wm-live-page'), null);
    mock.restoreAll();
    stubFetch(() => new Response('nope', { status: 503 }));
    response = await middleware(request());
    assert.equal(await response!.text(), builtHtml);
    assert.equal(response!.headers.get('cache-control'), 'public, max-age=300, must-revalidate');
  });

  it('leaves HEAD and the built-page fetch alone', async () => {
    stubFetch(() => Response.json(fearGreedPayload()));
    assert.equal(await middleware(request('HEAD')), undefined);
    assert.equal(await middleware(new Request(builtUrl, { headers: { accept: 'text/html' } })), undefined);
  });

  it('swaps the page eyebrow and subtitle to live copy on a fresh read, and keeps published copy on fallback', async () => {
    const debt = page('national-debt-clock');
    const debtUrl = `https://www.worldmonitor.app${debt.path}`;
    const debtBuiltUrl = `${debtUrl}?wm-built=1`;
    const tpl = {
      escapeHtml: (value: string) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
      absoluteUrl: (base: string, path: string) => new URL(path, base).href,
      breadcrumbLd: () => ({}),
      pageDocument: ({ body }: { body: string }) => `<!doctype html><html><body><main>${body}</main></body></html>`,
    };
    const frozenRecord = liveTopicReading(debt, debtPayload(), NOW);
    const builtPage = renderLiveTopicPage({ page: debt, record: frozenRecord, baseUrl: 'https://www.worldmonitor.app', lastmod: '2026-10-18', tpl });

    mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === debtBuiltUrl) return new Response(builtPage, { status: 200, headers: { 'content-type': 'text/html' } });
      if (url.includes(liveTopicRpcPath(debt))) return Response.json(debtPayload(new Date(Date.now() - HOUR).toISOString()));
      throw new Error(`unexpected fetch ${url}`);
    });
    const liveResponse = await middleware(new Request(debtUrl, { headers: { accept: 'text/html', 'user-agent': 'Mozilla/5.0 (compatible; OAI-SearchBot/1.0)' } }));
    const liveHtml = await liveResponse!.text();
    assert.match(liveHtml, /<p class="eyebrow">Live data<\/p>/);
    assert.match(liveHtml, /<p class="lede">[^<]*updated live\.<\/p>/);

    mock.restoreAll();
    mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === debtBuiltUrl) return new Response(builtPage, { status: 200, headers: { 'content-type': 'text/html' } });
      if (url.includes(liveTopicRpcPath(debt))) return new Response('nope', { status: 503 });
      throw new Error(`unexpected fetch ${url}`);
    });
    const fallbackResponse = await middleware(new Request(debtUrl, { headers: { accept: 'text/html', 'user-agent': 'Mozilla/5.0 (compatible; OAI-SearchBot/1.0)' } }));
    const fallbackHtml = await fallbackResponse!.text();
    assert.match(fallbackHtml, /<p class="eyebrow">Published reading · Oct 18, 2026<\/p>/);
    assert.doesNotMatch(fallbackHtml, /<p class="eyebrow">Live data<\/p>/);
    assert.doesNotMatch(fallbackHtml, /<p class="lede">[^<]*updated live/i);
  });

  it('serves internet-outages with ended-disruption copy when middleware fetches zero ongoing outages', async () => {
    const outages = page('internet-outages');
    const outagesUrl = `https://www.worldmonitor.app${outages.path}`;
    const outagesBuiltUrl = `${outagesUrl}?wm-built=1`;
    const tpl = {
      escapeHtml: (value: string) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
      absoluteUrl: (base: string, path: string) => new URL(path, base).href,
      breadcrumbLd: () => ({}),
      pageDocument: ({ title, body }: { title: string; body: string }) => `<!doctype html><html><head><title>${title}</title><meta name="description" content="built"><meta property="og:title" content="built"><meta property="og:description" content="built"><meta name="twitter:title" content="built"><meta name="twitter:description" content="built"></head><body><main>${body}</main></body></html>`,
    };
    const builtPage = renderLiveTopicPage({ page: outages, record: null, baseUrl: 'https://www.worldmonitor.app', lastmod: '2026-10-18', tpl });
    const endedAt = Date.now() - 2 * DAY;
    const livePayload = {
      fetchedAt: Date.now() - 10 * 60_000,
      outages: [
        { id: 'a', country: 'Namibia', severity: 'OUTAGE_SEVERITY_TOTAL', categories: ['Cloudflare Radar', 'POWER OUTAGE'], detectedAt: endedAt - DAY, endedAt, description: 'Substation fault.', link: '' },
      ],
    };
    mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === outagesBuiltUrl) return new Response(builtPage, { status: 200, headers: { 'content-type': 'text/html' } });
      if (url.includes(liveTopicRpcPath(outages))) return Response.json(livePayload);
      throw new Error(`unexpected fetch ${url}`);
    });
    const response = await middleware(new Request(outagesUrl, { headers: { accept: 'text/html', 'user-agent': 'Mozilla/5.0 (compatible; OAI-SearchBot/1.0)' } }));
    const html = await response!.text();
    assert.doesNotMatch(html, /<p class="eyebrow">Live data<\/p>/);
    assert.doesNotMatch(html, /Live reading/);
    assert.doesNotMatch(html, /right now/i);
    assert.match(html, /latest confirmed disruption ended on /i);
    assert.match(html, /<title>Internet Outages by Country &amp; Network: None Ongoing<\/title>/);
    assert.match(html, /<meta name="description" content="Cloudflare Radar lists no ongoing country or network outage\.[^"]*are not counted\./);
  });

  it('stamps live title and description on fear-and-greed and national-debt when fresh, keeping meta lengths bounded', async () => {
    const fg = page('fear-and-greed-index');
    const fgUrl = `https://www.worldmonitor.app${fg.path}`;
    const fgBuiltUrl = `${fgUrl}?wm-built=1`;
    const headTpl = {
      escapeHtml: (value: string) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
      absoluteUrl: (base: string, path: string) => new URL(path, base).href,
      breadcrumbLd: () => ({}),
      pageDocument: ({ title, description, body }: { title: string; description: string; body: string }) =>
        `<!doctype html><html><head><title>${headTpl.escapeHtml(title)}</title><meta name="description" content="${headTpl.escapeHtml(description)}"><meta property="og:title" content="${headTpl.escapeHtml(title)}"><meta property="og:description" content="${headTpl.escapeHtml(description)}"><meta name="twitter:title" content="${headTpl.escapeHtml(title)}"><meta name="twitter:description" content="${headTpl.escapeHtml(description)}"></head><body><main>${body}</main></body></html>`,
    };
    const builtFg = renderLiveTopicPage({ page: fg, record: null, baseUrl: 'https://www.worldmonitor.app', lastmod: '2026-10-18', tpl: headTpl });
    assert.match(builtFg, /data-wm-content-link[^>]+data-umami-event="corpus-product-cta-click"/);
    assert.match(builtFg, /href="https:\/\/www\.worldmonitor\.app\/pro\?[^"]*wm_content_destination=pro[^"]*#pricing"/);
    mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === fgBuiltUrl) return new Response(builtFg, { status: 200, headers: { 'content-type': 'text/html' } });
      if (url.includes(liveTopicRpcPath(fg))) {
        return Response.json(fearGreedPayload(new Date(Date.now() - 30 * 60_000).toISOString()));
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    const res = await middleware(new Request(fgUrl, { headers: { accept: 'text/html', 'user-agent': 'Mozilla/5.0 Chrome/131.0.0.0' } }));
    const html = await res!.text();
    const decodeEntities = (value: string) => value
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');
    const rawTitle = html.match(/<title>([^<]+)<\/title>/)?.[1] ?? '';
    const rawDesc = html.match(/<meta name="description" content="([^"]+)"/)?.[1] ?? '';
    assert.match(rawTitle, /^Fear &amp; Greed Index Today: CNN 18 \(Extreme Fear\), WM 56\.8$/);
    const title = decodeEntities(rawTitle);
    const desc = decodeEntities(rawDesc);
    assert.ok(title.length <= 60, `live title length ${title.length}`);
    assert.match(desc, /CNN reads 18 \(Extreme Fear\)/);
    assert.ok(desc.length >= 120 && desc.length <= 160, `live desc length ${desc.length}`);
    assert.equal(html.match(/<meta property="og:title" content="([^"]+)"/)?.[1], rawTitle);
    assert.equal(html.match(/<meta property="og:description" content="([^"]+)"/)?.[1], rawDesc);
    assert.equal(html.match(/<meta name="twitter:title" content="([^"]+)"/)?.[1], rawTitle);
    assert.equal(html.match(/<meta name="twitter:description" content="([^"]+)"/)?.[1], rawDesc);

    const fgLiveMeta = (fg as { liveMeta?: (record: unknown) => { title: string; description: string } | null }).liveMeta!;
    const unroundedVixMeta = fgLiveMeta(fg.record({
      ...fearGreedPayload(new Date(NOW - 30 * 60_000).toISOString()),
      compositeLabel: 'Extreme Greed',
      cnnFearGreed: 85.44,
      cnnLabel: 'Extreme Greed',
      vix: 22.459999084472656,
    }, NOW))!;
    assert.ok(unroundedVixMeta.title.length <= 60, `unrounded title length ${unroundedVixMeta.title.length}`);
    assert.match(unroundedVixMeta.title, /^Fear & Greed Index Today: CNN 85\.4 \(Extreme Greed\), WM 56\.8$/);
    assert.match(unroundedVixMeta.description, /VIX 22\.46\. Live 10-category breakdown & AAII survey\.$/);
    assert.ok(unroundedVixMeta.description.length >= 120 && unroundedVixMeta.description.length <= 160);

    const noCnnMeta = fgLiveMeta(fg.record({
      ...fearGreedPayload(new Date(NOW - 30 * 60_000).toISOString()),
      cnnFearGreed: 0,
      cnnLabel: '',
      vix: 0,
    }, NOW))!;
    assert.equal(noCnnMeta.title, 'Fear & Greed Index: 56.8 (Neutral) | World Monitor');
    assert.ok(noCnnMeta.title.length <= 60);
    assert.ok(noCnnMeta.description.length >= 120 && noCnnMeta.description.length <= 160, `no-CNN desc length ${noCnnMeta.description.length}`);

    const longCnnLabelMeta = fgLiveMeta({
      asOf: new Date(NOW).toISOString(),
      score: 56.8,
      label: 'Neutral',
      cnn: { score: 18.5, label: 'Very Extreme Fear' },
      vix: null,
    })!;
    assert.match(longCnnLabelMeta.title, /^Fear & Greed Today: CNN 18\.5 \(Very Extreme Fear\), WM 56\.8$/);
    assert.ok(longCnnLabelMeta.title.length <= 60);

    const debt = page('national-debt-clock');
    const debtLiveMeta = (debt as { liveMeta?: (record: unknown) => { title: string; description: string } | null }).liveMeta;
    const imfDebtMeta = debtLiveMeta?.(debt.record(debtPayload(new Date(Date.now() - 2 * 3_600_000).toISOString()), NOW));
    assert.ok(imfDebtMeta, 'nationalDebtPage exposes liveMeta');
    assert.match(imfDebtMeta!.title, /^US National Debt Clock: \$43\.\d{2}T Today \| World Monitor$/);
    assert.ok(imfDebtMeta!.title.length <= 60, `debt title length ${imfDebtMeta!.title.length}`);
    assert.match(imfDebtMeta!.description, /^US government debt right now: \$43\.\d+ trillion \(128\.7% of GDP\)/);
    assert.ok(imfDebtMeta!.description.length <= 160, `debt desc length ${imfDebtMeta!.description.length}`);

    const treasuryPayload = debtPayload(new Date(Date.now() - 2 * 3_600_000).toISOString());
    treasuryPayload.entries[0].source = 'IMF WEO 2027 + US Treasury FiscalData';
    const treasuryDebtMeta = debtLiveMeta?.(debt.record(treasuryPayload, NOW));
    assert.match(treasuryDebtMeta!.description, /^US federal debt right now: \$43\.\d+ trillion, growing/);
    assert.doesNotMatch(treasuryDebtMeta!.description, /% of GDP/);
    assert.ok(treasuryDebtMeta!.description.length <= 160, `treasury debt desc length ${treasuryDebtMeta!.description.length}`);

    assert.match(html, /role="img" aria-label="Fear &amp; Greed spectrum: World Monitor 56\.8/);

    const outagesPage = page('internet-outages');
    const outagesLiveMeta = (outagesPage as { liveMeta?: (record: unknown) => { title: string; description: string } | null }).liveMeta!;
    const activeOutagesMeta = outagesLiveMeta(outagesPage.record(outagesPayload(NOW - 20 * 60_000), NOW))!;
    assert.match(activeOutagesMeta.title, /^Live Internet Outages: 1 Ongoing \(1 Country\)$/);
    assert.match(activeOutagesMeta.description, /across 1 country, led by Russian Federation/);
    assert.doesNotMatch(activeOutagesMeta.description, /Namibia/);
    assert.ok(activeOutagesMeta.title.length <= 60);
    assert.ok(activeOutagesMeta.description.length <= 160);
    const endedOnlyPayload = {
      fetchedAt: NOW - 20 * 60_000,
      outages: [outagesPayload(NOW - 20 * 60_000).outages[0]],
    };
    const zeroOutagesMeta = outagesLiveMeta(outagesPage.record(endedOnlyPayload, NOW))!;
    assert.equal(zeroOutagesMeta.title, 'Internet Outages by Country & Network: None Ongoing');
    assert.equal(
      zeroOutagesMeta.description,
      'Cloudflare Radar lists no ongoing country or network outage. App and cloud outages (Instagram, Azure) are not counted. Latest ended Oct 15, 2026 (Namibia).',
    );
    const longCountryMeta = outagesLiveMeta(outagesPage.record({
      ...endedOnlyPayload,
      outages: [{ ...endedOnlyPayload.outages[0], country: 'Saint Vincent and the Grenadines' }],
    }, NOW))!;
    assert.match(longCountryMeta.description, /are not counted\. Latest ended Oct 15, 2026\.$/, 'drops the country rather than cutting the sentence');
    const noOutagesMeta = outagesLiveMeta(outagesPage.record({ fetchedAt: NOW, outages: [] }, NOW))!;
    assert.match(noOutagesMeta.description, /are not counted\.$/);
    for (const meta of [zeroOutagesMeta, longCountryMeta, noOutagesMeta]) {
      assert.ok(meta.title.length <= 60);
      assert.ok(meta.description.length <= 160, `zero-state description length ${meta.description.length}`);
      assert.doesNotMatch(`${meta.title} ${meta.description}`, /\b(?:live|right now)\b/i);
    }

    const marketsPage = page('prediction-markets');
    const marketsLiveMeta = (marketsPage as { liveMeta?: (record: unknown) => { title: string; description: string } | null }).liveMeta!;
    const marketsMeta = marketsLiveMeta(marketsPage.record(marketsPayload(NOW - 30 * 60_000), NOW))!;
    assert.match(marketsMeta.title, /^Prediction Markets: 2 Live Odds \| World Monitor$/);
    assert.ok(marketsMeta.title.length <= 60);
    assert.ok(marketsMeta.description.length <= 160);
    assert.match(marketsMeta.description, /14\.5% yes/);
  });

  it('publishes live readings and liveMeta for radiation-monitor and earthquake-tracker, failing closed when stale or empty', () => {
    const rad = page('radiation-monitor');
    assert.equal(liveTopicReading(rad, { fetchedAt: NOW, dataAvailable: false, observations: [] }, NOW), null);
    assert.equal(
      liveTopicReading(rad, {
        fetchedAt: NOW - 3 * HOUR,
        dataAvailable: true,
        observations: [{ locationName: 'Denver, CO', value: 95, observedAt: NOW - 10 * 60_000 }],
      }, NOW),
      null,
    );
    assert.equal(
      liveTopicReading(rad, {
        fetchedAt: NOW - 10 * 60_000,
        dataAvailable: true,
        observations: [{ locationName: 'Historical Safecast', value: 110, observedAt: NOW - 20 * 24 * HOUR, freshness: 'RADIATION_FRESHNESS_HISTORICAL' }],
      }, NOW),
      null,
      'refuses to claim live status when all underlying sensor readings are historical (>14d)',
    );
    const radRecord = liveTopicReading(rad, {
      fetchedAt: NOW - 15 * 60_000,
      dataAvailable: true,
      // Seeder-realistic totals: 10 EPA anchors, 12 Safecast anchors, shared
      // anchors counted under both networks.
      epaCount: 10,
      safecastCount: 12,
      anomalyCount: 1,
      elevatedCount: 1,
      spikeCount: 0,
      corroboratedCount: 0,
      observations: [
        {
          locationName: 'Station Alpha',
          country: 'United States',
          source: 'RADIATION_SOURCE_EPA_RADNET',
          contributingSources: ['RADIATION_SOURCE_EPA_RADNET'],
          unit: 'nSv/h',
          value: 95.0,
          observedAt: NOW - 20 * 60_000,
          freshness: 'RADIATION_FRESHNESS_LIVE',
          severity: 'RADIATION_SEVERITY_ELEVATED',
          zScore: 3.4,
          zScoreAvailable: true,
        },
        {
          locationName: 'Station Normal High',
          country: 'Japan',
          source: 'RADIATION_SOURCE_SAFECAST',
          contributingSources: ['RADIATION_SOURCE_SAFECAST'],
          unit: 'nSv/h',
          value: 142.5,
          observedAt: NOW - 7 * HOUR,
          freshness: 'RADIATION_FRESHNESS_LIVE',
          severity: 'RADIATION_SEVERITY_NORMAL',
          zScore: 0.2,
          zScoreAvailable: true,
        },
      ],
    }, NOW);
    const radHtml = rad.renderSection(radRecord, { live: true });
    assert.match(radHtml, /2 locations in the United States and Japan from EPA RadNet and Safecast within the last 14 days/);
    assert.match(radHtml, /1 EPA RadNet · 1 Safecast · 1 in last 6h/);
    assert.match(radHtml, /Highest-priority station: Station Alpha, United States at 95\.0 nSv\/h/);
    assert.match(radHtml, /Highest reading in the last 14 days: Station Normal High \(142\.5 nSv\/h\)/);
    assert.match(radHtml, /Station Alpha, United States<\/td><td>95\.0 nSv\/h<\/td><td>Elevated · Live \(&lt;=6h\)/);
    assert.match(radHtml, /Station Normal High, Japan<\/td><td>142\.5 nSv\/h<\/td><td>Normal · Recent \(&lt;=14d\)/);
    assert.match(radHtml, /\+3\.4σ/);
    assert.match((rad as { explainer: string }).explainer, /nanosieverts per hour \(nSv\/h\)/);
    assert.doesNotMatch((rad as { explainer: string }).explainer, /microsieverts/);
    const radMeta = (rad as { liveMeta?: (record: unknown) => { title: string; description: string } | null }).liveMeta!(radRecord)!;
    assert.equal(radMeta.title, 'Live Radiation Monitor: 1 Elevated (2 Locations)');
    assert.match(radMeta.description, /^Live: 1 elevated reading in the last 6 hours .*Top alert: Station Alpha \(95\.0 nSv\/h\)\.$/);
    assert.ok(radMeta.title.length <= 60);
    assert.ok(radMeta.description.length <= 160);

    const eq = page('earthquake-tracker');
    assert.equal(liveTopicReading(eq, { earthquakes: [] }, NOW), null);
    assert.equal(
      liveTopicReading(eq, { earthquakes: [{ place: 'Old', magnitude: 5.5, occurredAt: NOW - 25 * HOUR }] }, NOW),
      null,
    );
    const eqRecord = liveTopicReading(eq, {
      earthquakes: [
        {
          place: '40 km E of Test Basin',
          magnitude: 5.8,
          depthKm: 11.2,
          occurredAt: NOW - 30 * 60_000,
          sourceUrl: 'https://earthquake.usgs.gov/earthquakes/eventpage/us123',
          nearTestSite: true,
          testSiteName: 'Punggye-ri Nuclear Test Site',
          concernLevel: 'elevated',
        },
        {
          place: '20 km S of Coastal Trench',
          magnitude: 6.2,
          depthKm: 35,
          occurredAt: NOW - 3 * HOUR,
          sourceUrl: 'javascript:alert(1)',
          nearTestSite: false,
        },
        {
          place: '15 km W of Tofino, BC',
          magnitude: 4.8,
          depthKm: 20,
          occurredAt: NOW - 5 * HOUR,
          source: 'nrcan',
          sourceUrl: 'https://www.earthquakescanada.nrcan.gc.ca/stndon/NEDB-BNDS/bulletin-en.php',
          nearTestSite: false,
        },
        {
          place: 'Southern Greece',
          magnitude: 4.6,
          depthKm: 8,
          occurredAt: NOW - 6 * HOUR,
          source: 'emsc',
          sourceUrl: 'https://www.seismicportal.eu/eventdetails.html?unid=20261115_0000100',
          nearTestSite: false,
        },
      ],
    }, NOW);
    const eqHtml = eq.renderSection(eqRecord, { live: true });
    assert.match(eqHtml, /4 M4\.5\+ earthquakes in the last 24 hours, strongest M6\.2/);
    assert.match(eqHtml, /M6\.2 — 20 km S of Coastal Trench/);
    assert.match(eqHtml, /Near Punggye-ri Nuclear Test Site \(elevated\)/);
    assert.match(eqHtml, />Earthquakes Canada<\/a>/);
    assert.match(eqHtml, /eventdetails\.html\?unid=20261115_0000100" rel="nofollow">EMSC<\/a>/);
    assert.doesNotMatch(eqHtml, /javascript:alert/);
    const eqMeta = (eq as { liveMeta?: (record: unknown) => { title: string; description: string } | null }).liveMeta!(eqRecord)!;
    assert.match(eqMeta.title, /Peak M6\.2/);
    assert.ok(eqMeta.title.length <= 60);
    assert.ok(eqMeta.description.length <= 160);
  });

  it('scopes radiation claims to what the seeder records and never calls 6h-14d readings live (#12381 review)', () => {
    const rad = page('radiation-monitor');
    const radLiveMeta = (rad as { liveMeta?: (record: unknown) => { title: string; description: string } | null }).liveMeta!;
    const row = (overrides: Record<string, unknown>) => ({
      country: 'United States',
      source: 'RADIATION_SOURCE_EPA_RADNET',
      contributingSources: ['RADIATION_SOURCE_EPA_RADNET', 'RADIATION_SOURCE_SAFECAST'],
      unit: 'nSv/h',
      severity: 'RADIATION_SEVERITY_NORMAL',
      zScoreAvailable: true,
      ...overrides,
    });
    // Producer-realistic shape: one row per anchor (12 anchors), per-network
    // counts that overlap, and the seeder's own anomaly/corroboration tallies.
    const base = {
      fetchedAt: NOW - 10 * 60_000,
      dataAvailable: true,
      epaCount: 2,
      safecastCount: 3,
      anomalyCount: 0,
      elevatedCount: 0,
      spikeCount: 0,
      corroboratedCount: 2,
    };

    // Every reading 7h-13d old, no anomalies: no live/now wording anywhere.
    const recentOnly = liveTopicReading(rad, {
      ...base,
      observations: [
        row({ locationName: 'Chicago', value: 88, observedAt: NOW - 7 * HOUR, zScore: 0.4, corroborated: true }),
        row({ locationName: 'Boston', value: 91, observedAt: NOW - 3 * 24 * HOUR, zScore: 0.1, corroborated: true }),
        row({ locationName: 'Tokyo', country: 'Japan', source: 'RADIATION_SOURCE_SAFECAST', contributingSources: ['RADIATION_SOURCE_SAFECAST'], value: 60, observedAt: NOW - 13 * 24 * HOUR, zScore: -0.2 }),
      ],
    }, NOW);
    assert.ok(recentOnly, 'a 14-day reading set still publishes');
    const recentMeta = radLiveMeta(recentOnly)!;
    assert.doesNotMatch(`${recentMeta.title} ${recentMeta.description}`, /\b(?:live|now|right now|current)\b/i);
    assert.ok(recentMeta.title.length <= 60, recentMeta.title);
    assert.ok(recentMeta.description.length <= 160, recentMeta.description);
    const recentHtml = rad.renderSection(recentOnly, { live: true });
    assert.doesNotMatch(recentHtml, /worldwide/i);
    assert.match(recentHtml, /3 locations in the United States and Japan/);
    assert.doesNotMatch(recentHtml, /Highest current/);

    // A historical (>14d) row with the strongest severity sorts first in the
    // payload but must never lead the answer or the meta.
    const mixed = liveTopicReading(rad, {
      ...base,
      anomalyCount: 1,
      elevatedCount: 1,
      observations: [
        row({ locationName: 'Old Fukushima', country: 'Japan', source: 'RADIATION_SOURCE_SAFECAST', value: 300, observedAt: NOW - 20 * 24 * HOUR, severity: 'RADIATION_SEVERITY_SPIKE', zScore: 9 }),
        row({ locationName: 'Seattle', value: 140, observedAt: NOW - 30 * 60_000, severity: 'RADIATION_SEVERITY_ELEVATED', zScore: 3.1, corroborated: false }),
        row({ locationName: 'Houston', value: 80, observedAt: NOW - 2 * HOUR, zScore: 0.3, corroborated: true }),
      ],
    }, NOW);
    const mixedHtml = rad.renderSection(mixed, { live: true });
    assert.match(mixedHtml, /Highest-priority station: Seattle/);
    assert.doesNotMatch(mixedHtml, /Highest-priority station: Old Fukushima/);
    const mixedMeta = radLiveMeta(mixed)!;
    assert.match(mixedMeta.title, /^Live Radiation Monitor: 1 Elevated/);
    assert.match(mixedMeta.description, /Seattle/);
    assert.doesNotMatch(mixedMeta.description, /Old Fukushima/);
    // Corroboration counts only anomalous rows a second network agrees with.
    assert.match(mixedHtml, /within the last 14 days, with 1 anomalous reading \(1 elevated, 0 spikes, 0 corroborated\)/);

    // An anomaly measured 2 days ago is reported, but not as live.
    const recentAnomaly = liveTopicReading(rad, {
      ...base,
      anomalyCount: 1,
      elevatedCount: 1,
      observations: [
        row({ locationName: 'Denver', value: 150, observedAt: NOW - 2 * 24 * HOUR, severity: 'RADIATION_SEVERITY_ELEVATED', zScore: 3.4 }),
        row({ locationName: 'Albany', value: 70, observedAt: NOW - 1 * HOUR, zScore: 0 }),
      ],
    }, NOW);
    const recentAnomalyMeta = radLiveMeta(recentAnomaly)!;
    assert.doesNotMatch(`${recentAnomalyMeta.title} ${recentAnomalyMeta.description}`, /\b(?:live|now)\b/i);
    assert.match(recentAnomalyMeta.title, /1 Elevated in 14 Days/);
    assert.match(recentAnomalyMeta.description, /Denver/);

    const explainer = (rad as { explainer: string }).explainer;
    assert.match(explainer, /agrees with it/);
    assert.doesNotMatch(explainer, /tracks the same station anchor/);
    for (const text of [rad.title, rad.description, (rad as { publishedDescription: string }).publishedDescription, rad.question]) {
      assert.doesNotMatch(text, /worldwide|world map|anywhere in the world/i, text);
    }
  });

  it('names only countries and networks with a reading in the last 14 days (#12395)', () => {
    const rad = page('radiation-monitor');
    const radLiveMeta = (rad as { liveMeta?: (record: unknown) => { title: string; description: string } | null }).liveMeta!;
    const epaRow = (locationName: string, ageMs: number) => ({
      locationName,
      country: 'United States',
      source: 'RADIATION_SOURCE_EPA_RADNET',
      contributingSources: ['RADIATION_SOURCE_EPA_RADNET'],
      unit: 'nSv/h',
      value: 70,
      observedAt: NOW - ageMs,
      severity: 'RADIATION_SEVERITY_NORMAL',
      zScore: 0.1,
      zScoreAvailable: true,
    });
    // Production shape on 2026-12-12: EPA rows are live, and Safecast's only
    // row is Fukushima from 2026-01-27 (HISTORICAL, ~319 days old).
    const fukushima = {
      locationName: 'Fukushima',
      country: 'Japan',
      source: 'RADIATION_SOURCE_SAFECAST',
      contributingSources: ['RADIATION_SOURCE_SAFECAST'],
      unit: 'nSv/h',
      value: 120,
      observedAt: NOW - 319 * 24 * HOUR,
      freshness: 'RADIATION_FRESHNESS_HISTORICAL',
      severity: 'RADIATION_SEVERITY_NORMAL',
      zScoreAvailable: false,
    };
    const record = liveTopicReading(rad, {
      fetchedAt: NOW - 10 * 60_000,
      dataAvailable: true,
      observations: [epaRow('Boston', 1 * HOUR), epaRow('Honolulu', 25 * HOUR), fukushima],
    }, NOW);
    const html = rad.renderSection(record, { live: true });
    const answer = html.match(/World Monitor reads[^<]*/)?.[0] ?? '';
    assert.match(answer, /2 locations in the United States from EPA RadNet within the last 14 days/, answer);
    assert.doesNotMatch(answer.split('more monitored location')[0], /Japan|Safecast/, answer);
    assert.match(answer, /1 more monitored location \(Fukushima, Japan\) has no reading in the last 14 days/, answer);
    assert.match(html, /2 EPA RadNet · 0 Safecast · 1 in last 6h/);
    const meta = radLiveMeta(record)!;
    assert.doesNotMatch(`${meta.title} ${meta.description}`, /Japan|Safecast/, `${meta.title} | ${meta.description}`);
    assert.match(meta.title, /\(2 Locations\)/);
    assert.match(meta.description, /2 EPA RadNet locations in the US/);
    // The historical row still appears in the table with its age label.
    assert.match(html, /Fukushima, Japan<\/td>/);

    // Positive control: a current Safecast reading in Japan is named.
    const withTokyo = liveTopicReading(rad, {
      fetchedAt: NOW - 10 * 60_000,
      dataAvailable: true,
      observations: [
        epaRow('Boston', 1 * HOUR),
        { ...fukushima, locationName: 'Tokyo', observedAt: NOW - 2 * HOUR, freshness: 'RADIATION_FRESHNESS_LIVE' },
      ],
    }, NOW);
    const tokyoHtml = rad.renderSection(withTokyo, { live: true });
    assert.match(tokyoHtml, /2 locations in the United States and Japan from EPA RadNet and Safecast within the last 14 days/);
    assert.match(radLiveMeta(withTokyo)!.description, /EPA RadNet & Safecast locations in the US and Japan/);

    // The seeder lists every network at an anchor in contributingSources but
    // keeps only the primary reading's time, so a Safecast reading merged
    // under a current EPA reading may be months old. Only the primary source
    // has a known age, so only it counts toward the network claims.
    const mergedOld = liveTopicReading(rad, {
      fetchedAt: NOW - 10 * 60_000,
      dataAvailable: true,
      observations: [
        { ...epaRow('Boston', 1 * HOUR), contributingSources: ['RADIATION_SOURCE_EPA_RADNET', 'RADIATION_SOURCE_SAFECAST'] },
        { ...epaRow('Chicago', 2 * HOUR), contributingSources: ['RADIATION_SOURCE_EPA_RADNET', 'RADIATION_SOURCE_SAFECAST'] },
      ],
    }, NOW);
    const mergedHtml = rad.renderSection(mergedOld, { live: true });
    assert.match(mergedHtml, /2 locations in the United States from EPA RadNet within the last 14 days/);
    assert.match(mergedHtml, /2 EPA RadNet · 0 Safecast · 2 in last 6h/);
    const mergedMeta = radLiveMeta(mergedOld)!;
    assert.doesNotMatch(`${mergedMeta.title} ${mergedMeta.description}`, /Safecast/);

    // Static copy is built before any reading exists, so it names no
    // coverage that depends on Safecast's sparse archive.
    for (const text of [rad.title, rad.description, (rad as { publishedDescription: string }).publishedDescription, rad.question]) {
      assert.doesNotMatch(text, /Japan/, text);
    }
  });

  it('counts earthquake "today" claims over the last 24 hours, not the 7-day feed (#12381 review)', () => {
    const eq = page('earthquake-tracker');
    const eqLiveMeta = (eq as { liveMeta?: (record: unknown) => { title: string; description: string } | null }).liveMeta!;
    const record = liveTopicReading(eq, {
      earthquakes: [
        { place: 'Recent Ridge', magnitude: 5.1, depthKm: 10, occurredAt: NOW - 1 * HOUR, nearTestSite: false },
        { place: 'Second Today', magnitude: 4.7, depthKm: 30, occurredAt: NOW - 20 * HOUR, nearTestSite: false },
        { place: 'Six Days Ago Trench', magnitude: 7.1, depthKm: 25, occurredAt: NOW - 6 * 24 * HOUR, nearTestSite: false },
        { place: 'Three Days Ago Arc', magnitude: 6.3, depthKm: 40, occurredAt: NOW - 3 * 24 * HOUR, nearTestSite: false },
      ],
    }, NOW);
    const meta = eqLiveMeta(record)!;
    assert.match(meta.title, /\b2\b/);
    assert.match(meta.title, /Peak M5\.1/);
    assert.doesNotMatch(`${meta.title} ${meta.description}`, /M7\.1|Six Days Ago/);
    assert.match(meta.description, /past 7 days/i);
    assert.match(meta.description, /4 M4\.5\+/);
    assert.ok(meta.title.length <= 60, meta.title);
    assert.ok(meta.description.length <= 160, meta.description);
    const html = eq.renderSection(record, { live: true });
    assert.match(html, /2 M4\.5\+ earthquakes in the last 24 hours/);
    assert.match(html, /Strongest in the past 7 days: M7\.1/);
    assert.doesNotMatch(html, /Strongest recent/);

    // The seed applies its 7-day window when written, not when read: an event
    // that has aged past 7 days since the last seed run must drop out.
    const aged = liveTopicReading(eq, {
      earthquakes: [
        { place: 'Fresh Ridge', magnitude: 5.0, depthKm: 10, occurredAt: NOW - 1 * HOUR, nearTestSite: false },
        { place: 'Expired Trench', magnitude: 7.4, depthKm: 25, occurredAt: NOW - 7 * 24 * HOUR - 60_000, nearTestSite: true, testSiteName: 'Old Site' },
      ],
    }, NOW);
    const agedHtml = eq.renderSection(aged, { live: true });
    assert.doesNotMatch(agedHtml, /Expired Trench|M7\.4/);
    assert.match(agedHtml, /Over the past 7 days World Monitor lists 1 \(/);
    assert.match(agedHtml, /None of the past 7 days of events occurred within 100 km/);
  });
});

describe('live topic modules in the middleware bundle', () => {
  // Vercel's middleware bundler rejects import attributes
  // (`with { type: 'json' }`): "Expected ";" but found "with"" failed the
  // #9367 preview build, while Node and tsx load them fine.
  it('uses no import attributes anywhere in the middleware import graph', () => {
    const root = resolve(import.meta.dirname, '..');
    const seen = new Set<string>();
    const pending = [join(root, 'middleware.ts')];
    while (pending.length > 0) {
      const file = pending.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      const source = readFileSync(file, 'utf8');
      assert.doesNotMatch(source, /\bfrom\s+['"][^'"]+['"]\s+(?:with|assert)\s*\{/, `${file.slice(root.length + 1)} uses an import attribute`);
      for (const [, specifier] of source.matchAll(/\bfrom\s+['"](\.{1,2}\/[^'"]+)['"]/g)) {
        const target = [specifier, `${specifier}.ts`, `${specifier}/index.ts`]
          .map((candidate) => join(dirname(file), candidate))
          .find((candidate) => existsSync(candidate) && statSync(candidate).isFile() && !candidate.endsWith('.json'));
        if (target) pending.push(target);
      }
    }
    assert.ok([...seen].some((file) => file.endsWith('national-debt.mjs')), 'the walk reaches the topic modules');
  });
});
