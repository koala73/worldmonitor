// The travel-advisory LEVEL index must cover every country the register
// publishes, not just the first pageful.
//
// `intelligence:advisories:v1` carries two things with different jobs: an
// `advisories` array (a recency-ordered news list, deliberately bounded) and a
// `byCountry` map (ISO2 -> advisory level). Only `byCountry` answers "how risky
// is travel to X", and it is the sole source for GetCountryRiskResponse's
// top-level `advisoryLevel` and for the CII scorer's advisory input.
//
// Those two jobs were served by one bound. `fetchFeed` truncated every feed to
// 15 items before any of it reached `buildByCountryMap`, which is correct for
// the ~20 news-style feeds (WHO, CDC, ECDC, embassy bulletins) but wrong for
// the US State Dept feed: that is not a news feed, it is a full country
// register publishing one standing advisory per country. 219 items in, 15 kept,
// ~204 countries' levels discarded — so production served `advisoryLevel: ""`
// for Russia, Ukraine, Syria, Afghanistan and every other country outside the
// surviving handful, and the CII scorer fell back to its hardcoded table for
// all of them (`advisoryProvenance: "fallback"`, never `"live"`).
//
// The fix separates the two bounds: the index is built from everything fetched,
// the stored list stays capped per source so the payload does not grow.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { __testing__ as health } from '../api/health.js';
import { ADVISORY_REGISTER_RETENTION_MS, normalizeAdvisoryRegisterLevels } from '../shared/intelligence-snapshots.js';

import {
  MAX_ADVISORY_FEED_BYTES,
  MIN_ADVISORY_COUNTRY_COVERAGE,
  MIN_UK_DESTINATIONS,
  REGISTER_RETENTION_MS,
  advisoryAfterPublish,
  advisoryBootstrapTransform,
  advisoryPublishTransform,
  buildByCountryMap,
  capPerSource,
  fetchAll,
  validateAdvisoryReport,
  fetchFeed,
  mapFeedItems,
  parseUsLevel,
  readBoundedFeedText,
} from '../scripts/seed-security-advisories.mjs';

// The real feed descriptor: the url matters because fetchFeed refuses domains
// outside shared/rss-allowed-domains.json, so a fake host would make the test
// pass by returning [] rather than by exercising anything.
const STATE_DEPT = {
  name: 'US State Dept',
  sourceCountry: 'US',
  sourceCategory: 'travel-advisory',
  url: 'https://travel.state.gov/_res/rss/TAsTWs.xml',
  levelParser: 'us',
};

const COUNTRY_CODES = [...new Set(Object.values(JSON.parse(readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), '../scripts/shared/country-names.json'),
  'utf8',
))))];

function rssFor(items) {
  const body = items.map(i =>
    `<item><title>${i.title}</title><link>${i.link}</link><pubDate>${i.pubDate}</pubDate></item>`).join('');
  return `<?xml version="1.0"?><rss><channel>${body}</channel></rss>`;
}

/** Stubbed transport so fetchFeed's own body is the code under test. */
function stubFetch(xml) {
  return async () => ({ ok: true, status: 200, text: async () => xml });
}

// The register's real title format, verified against
// https://travel.state.gov/_res/rss/TAsTWs.xml — every item is
// "<Country> - Level N: <text>", with the level in the title and no <ta:level>.
const REGISTER = [
  ['Russia', 4, 'Do Not Travel'],
  ['Ukraine', 4, 'Do Not Travel'],
  ['Syria', 4, 'Do Not Travel'],
  ['Afghanistan', 4, 'Do Not Travel'],
  ['Iran', 4, 'Do Not Travel'],
  ['Nigeria', 3, 'Reconsider Travel'],
  ['Colombia', 3, 'Reconsider Travel'],
  ['Egypt', 3, 'Reconsider Travel'],
  ['Mexico', 2, 'Exercise Increased Caution'],
  ['France', 2, 'Exercise Increased Caution'],
  ['India', 2, 'Exercise Increased Caution'],
  ['Kenya', 2, 'Exercise Increased Caution'],
  ['Turkey', 2, 'Exercise Increased Caution'],
  ['Brazil', 2, 'Exercise Increased Caution'],
  ['Peru', 2, 'Exercise Increased Caution'],
  // Everything from here on fell past the old 15-item cut.
  ['Japan', 1, 'Exercise Normal Precautions'],
  ['Germany', 2, 'Exercise Increased Caution'],
  ['Australia', 1, 'Exercise Normal Precautions'],
  ['Canada', 1, 'Exercise Normal Precautions'],
  ['Norway', 1, 'Exercise Normal Precautions'],
  ['Portugal', 1, 'Exercise Normal Precautions'],
  ['Chile', 1, 'Exercise Normal Precautions'],
  ['Morocco', 2, 'Exercise Increased Caution'],
  ['Vietnam', 1, 'Exercise Normal Precautions'],
  ['Thailand', 1, 'Exercise Normal Precautions'],
];

function registerItems() {
  return REGISTER.map(([country, level, text], i) => ({
    title: `${country} - Level ${level}: ${text}`,
    link: `https://travel.state.gov/content/travel/en/traveladvisories/${country.toLowerCase()}.html`,
    pubDate: new Date(Date.UTC(2026, 7, 26, 12, 0, i)).toUTCString(),
  }));
}

// A news-style feed: many items about ONE country, no per-item advisory level.
function bulletinItems(count) {
  return Array.from({ length: count }, (_, i) => ({
    title: `Security Alert: demonstration notice ${i + 1}`,
    link: `https://ua.usembassy.gov/alert-${i + 1}/`,
    pubDate: new Date(Date.UTC(2026, 7, 26, 9, 0, i)).toUTCString(),
  }));
}

describe('seed-security-advisories — advisory level index coverage', () => {
  it('parses the level out of the register title format', () => {
    // No <ta:level> element exists on this feed; the level is in the title.
    assert.equal(parseUsLevel('Russia - Level 4: Do Not Travel'), 'do-not-travel');
    assert.equal(parseUsLevel('Nigeria - Level 3: Reconsider Travel'), 'reconsider');
    assert.equal(parseUsLevel('Mexico - Level 2: Exercise Increased Caution'), 'caution');
    assert.equal(parseUsLevel('Japan - Level 1: Exercise Normal Precautions'), 'normal');
    // Duplicated suffixes appear verbatim in the live feed.
    assert.equal(parseUsLevel('Israel - Level 3: Reconsider Travel - Level 3: Reconsider Travel'), 'reconsider');
    assert.equal(parseUsLevel('China'), 'info', 'a bare country name carries no level');
  });

  it('indexes every country the register publishes, not just the first pageful', async () => {
    // Drives fetchFeed itself — the function that truncated — rather than the
    // mapping helper downstream of it. Asserting on the helper alone would
    // stay green with the cut restored, which is exactly the failure mode this
    // guard exists to prevent.
    const mapped = await fetchFeed(STATE_DEPT, stubFetch(rssFor(registerItems())));
    assert.equal(
      mapped.length, REGISTER.length,
      `fetchFeed returned ${mapped.length} of ${REGISTER.length} register entries — it is truncating the feed`,
    );
    const byCountry = buildByCountryMap(mapped);

    // The regression: a 15-item cut kept Russia but dropped Germany, and the
    // countries it kept were an accident of feed ordering, not of risk.
    assert.ok(
      Object.keys(byCountry).length >= REGISTER.length - 1,
      `expected ~${REGISTER.length} countries indexed, got ${Object.keys(byCountry).length} — ` +
        'the register is being truncated before it reaches the index',
    );
    assert.equal(byCountry.RU, 'do-not-travel');
    assert.equal(byCountry.UA, 'do-not-travel');
    assert.equal(byCountry.SY, 'do-not-travel');
    assert.equal(byCountry.AF, 'do-not-travel');
    // Past the old cut-off — these are what production was losing.
    assert.equal(byCountry.DE, 'caution');
    assert.equal(byCountry.JP, 'normal');
    assert.equal(byCountry.TH, 'normal');
  });

  it('accepts a one MiB-plus country register within the bounded response budget', async () => {
    const xml = rssFor(registerItems()).replace('</channel>', `${' '.repeat(1_100_000)}</channel>`);
    const bytes = Buffer.byteLength(xml, 'utf8');
    const mapped = await fetchFeed(STATE_DEPT, async () => ({
      ok: true,
      status: 200,
      headers: { get: (name) => name === 'content-length' ? String(bytes) : null },
      text: async () => xml,
    }));

    assert.equal(
      MAX_ADVISORY_FEED_BYTES,
      2 * 1024 * 1024,
      'feed limit must stay at the reviewed two MiB bound',
    );
    assert.ok(bytes > 1024 * 1024, 'fixture must exceed the former one MiB limit');
    assert.ok(bytes <= MAX_ADVISORY_FEED_BYTES, 'fixture must remain inside the configured limit');
    assert.equal(mapped.length, REGISTER.length);
    assert.ok(Object.keys(buildByCountryMap(mapped)).length >= REGISTER.length - 1);
  });

  it('uses the injected fetcher for every feed', async () => {
    let requestCount = 0;
    const report = await fetchAll({
      feeds: [STATE_DEPT],
      doFetch: async () => {
        requestCount += 1;
        return { ok: true, status: 200, text: async () => rssFor(registerItems()) };
      },
    });

    assert.equal(requestCount, 1);
    assert.equal(report.advisories.length, 15);
    assert.equal(report.byCountry.DE, 'caution');
  });

  it('rejects an oversized feed body before parsing it', async () => {
    let cancelled = false;
    let released = false;
    const reader = {
      async read() {
        return { done: false, value: new Uint8Array(MAX_ADVISORY_FEED_BYTES + 1) };
      },
      async cancel() { cancelled = true; },
      releaseLock() { released = true; },
    };

    await assert.rejects(
      readBoundedFeedText({ headers: { get: () => null }, body: { getReader: () => reader } }),
      /RESPONSE_TOO_LARGE/,
    );
    assert.equal(cancelled, true, 'oversized streams must be cancelled');
    assert.equal(released, true, 'stream locks must be released after rejection');
  });

  it('rejects an oversized advertised feed before reading its body', async () => {
    let cancelled = false;
    let textCalled = false;

    await assert.rejects(
      readBoundedFeedText({
        headers: { get: () => String(MAX_ADVISORY_FEED_BYTES + 1) },
        body: { cancel: async () => { cancelled = true; } },
        text: async () => { textCalled = true; return ''; },
      }),
      /RESPONSE_TOO_LARGE/,
    );
    assert.equal(cancelled, true);
    assert.equal(textCalled, false);
  });

  it('keeps the stored advisory list bounded per source', () => {
    // Coverage must not be bought with an unbounded payload: the news list
    // stays capped, only the index reads everything.
    const items = [
      ...mapFeedItems(registerItems(), STATE_DEPT),
      ...mapFeedItems(bulletinItems(40), { name: 'US Embassy Ukraine', sourceCountry: 'US', sourceCategory: 'travel-advisory', targetCountry: 'UA' }),
    ];
    const capped = capPerSource(items, 15);

    assert.ok(capped.length < items.length, 'cap must actually drop items');
    const perSource = capped.reduce((acc, a) => {
      acc[a.source] = (acc[a.source] ?? 0) + 1;
      return acc;
    }, {});
    for (const [source, n] of Object.entries(perSource)) {
      assert.ok(n <= 15, `${source} kept ${n} items, over the per-source cap`);
    }
    assert.equal(perSource['US State Dept'], 15);
    assert.equal(perSource['US Embassy Ukraine'], 15);
  });

  it('does not let a news feed inflate the country index', () => {
    // 40 bulletins about Ukraine must not become 40 index entries, and must
    // not claim a travel level the feed never stated.
    const mapped = mapFeedItems(bulletinItems(40), {
      name: 'US Embassy Ukraine', sourceCountry: 'US', sourceCategory: 'travel-advisory', targetCountry: 'UA',
    });
    assert.deepEqual(
      buildByCountryMap(mapped), {},
      'level-less bulletins carry no advisory level, so they must not enter the index',
    );
  });
});

describe('hourly travel register retention', () => {
  const START = Date.parse('2026-12-09T00:00:00Z');
  const HOUR = 60 * 60_000;
  const AU = {
    name: 'Australia DFAT Smartraveller', sourceCountry: 'AU', sourceCategory: 'travel-advisory',
    url: 'https://www.smartraveller.gov.au/countries/documents/index.rss', levelParser: 'au',
  };
  const UK = {
    name: 'UK FCDO', sourceCountry: 'UK', sourceCategory: 'travel-advisory',
    url: 'https://www.gov.uk/foreign-travel-advice.atom', register: 'uk',
  };
  const auRss = readFileSync(new URL('./fixtures/smartraveller-advisories-2026-10-23.rss', import.meta.url), 'utf8');
  const countryNames = Object.keys(JSON.parse(readFileSync(new URL('../scripts/shared/country-names.json', import.meta.url), 'utf8')));
  const usRss = rssFor(countryNames.slice(0, 400).map((name, i) => ({
    title: `${name} - Level 2: Advisory`, link: `https://travel.state.gov/${i}`, pubDate: 'Wed, 9 Dec 2026 00:00:00 GMT',
  })));
  const ukIndex = '/api/content/foreign-travel-advice';
  const rowsFor = (snapshot, source) => snapshot.registerLevels.filter((row) => row.sourceCountry === source);

  async function run(failed = [], previousRun = {}) {
    const report = await fetchAll({
      feeds: [STATE_DEPT, AU, UK],
      previous: previousRun.published,
      previousMeta: previousRun.meta,
      async doFetch(input) {
        const url = new URL(input);
        if (url.pathname === ukIndex) {
          const children = Array.from({ length: MIN_UK_DESTINATIONS }, (_, i) => ({ base_path: `/foreign-travel-advice/d${i}` }));
          return Response.json({ links: { children } });
        }
        if (url.pathname.startsWith(`${ukIndex}/`)) {
          if (url.pathname.endsWith('/d2') && failed.includes('UK')) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
          return Response.json({ details: { country: { name: 'France' }, alert_status: ['avoid_all_travel_to_whole_country'] } });
        }
        const target = url.searchParams.get('url');
        if (target === STATE_DEPT.url) return new Response(usRss);
        if (target === AU.url) return failed.includes('AU') ? new Response(null, { status: 503 }) : new Response(auRss);
        if (target === UK.url) return new Response('<feed xmlns="http://www.w3.org/2005/Atom"></feed>');
        assert.fail(`unexpected request ${url}`);
      },
    });
    const published = JSON.parse(JSON.stringify(advisoryPublishTransform(report)));
    assert.ok(validateAdvisoryReport(published), 'the surviving register clears the publication floor');
    const { freshnessMetaPatch } = await advisoryAfterPublish(report);
    // runSeed stamps seed-meta after both Redis writes, so its fetchedAt trails the report.
    const meta = { fetchedAt: Date.now() + 5_000, recordCount: published.advisories.length, ...freshnessMetaPatch };
    return { published, meta };
  }

  function healthEntry({ meta }) {
    const key = health.BOOTSTRAP_KEYS.securityAdvisories;
    return health.classifyKey('securityAdvisories', key, { allowOnDemand: false }, {
      keyStrens: new Map([[key, 1024]]), keyErrors: new Map(), keyMetaErrors: new Map(),
      keyMetaValues: new Map([['seed-meta:intelligence:advisories', JSON.stringify(meta)]]), now: Date.now(),
    });
  }

  for (const source of ['AU', 'UK']) {
    it(`keeps the last published ${source} rows through two misses and drops them at expiry`, async (t) => {
      t.mock.timers.enable({ apis: ['Date'], now: START });
      const good = await run();
      const goodRows = rowsFor(good.published, source);
      assert.ok(goodRows.length > 0);

      t.mock.timers.setTime(START + HOUR);
      const first = await run([source], good);
      assert.deepEqual(rowsFor(first.published, source), goodRows);
      assert.equal(first.meta.sourceState, 'degraded');
      assert.equal(first.meta.consecutiveSourceFailures, 1);
      assert.equal(advisoryBootstrapTransform(first.published).registerRetention, undefined);

      t.mock.timers.setTime(START + 2 * HOUR);
      const second = await run([source], first);
      assert.deepEqual(rowsFor(second.published, source), goodRows);
      assert.equal(second.meta.consecutiveSourceFailures, 2);
      assert.equal(health.healthStatusBucket(healthEntry(second), Date.now()), 'warn');

      t.mock.timers.setTime(START + 3 * HOUR);
      assert.deepEqual(rowsFor({ registerLevels: normalizeAdvisoryRegisterLevels(second.published) }, source), [], 'an old published snapshot expires at read time');
      const expired = await run([source], second);
      assert.deepEqual(rowsFor(expired.published, source), []);
      assert.equal(health.healthStatusBucket(healthEntry(expired), Date.now()), 'warn');
      assert.equal(expired.meta.consecutiveSourceFailures, 3);
    });
  }

  it('reads AU and UK rows with the same window the seeder retains them for', () => {
    assert.equal(ADVISORY_REGISTER_RETENTION_MS, REGISTER_RETENTION_MS);
  });

  it('expires AU and UK rows of a healthy snapshot that skipped publications kept alive', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: START });
    const good = await run();
    assert.equal(good.published.registerRetention, undefined);
    const read = () => normalizeAdvisoryRegisterLevels(good.published);

    t.mock.timers.setTime(START + 3 * HOUR - 60_000);
    for (const source of ['AU', 'UK']) assert.ok(rowsFor({ registerLevels: read() }, source).length > 0, source);

    t.mock.timers.setTime(START + 3 * HOUR);
    for (const source of ['AU', 'UK']) assert.deepEqual(rowsFor({ registerLevels: read() }, source), [], source);
    assert.ok(rowsFor({ registerLevels: read() }, 'US').length > 0, 'registers without retention are unaffected');
  });

  it('holds the first health alarm and counts consecutive misses per register', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: START });
    const good = await run();

    t.mock.timers.setTime(START + HOUR);
    const first = await run(['UK'], good);
    assert.equal(health.healthStatusBucket(healthEntry(first), Date.now()), 'ok');

    t.mock.timers.setTime(START + 2 * HOUR);
    const second = await run(['AU', 'UK'], first);
    assert.equal(second.meta.errorCode, 'ADVISORY_REGISTER_MISSING_AU_UK');
    assert.equal(health.healthStatusBucket(healthEntry(second), Date.now()), 'warn');

    const recoveredUk = await run(['AU'], first);
    assert.equal(health.healthStatusBucket(healthEntry(recoveredUk), Date.now()), 'ok');

    const noPriorRows = await run(['UK']);
    assert.equal(health.healthStatusBucket(healthEntry(noPriorRows), Date.now()), 'warn');

    t.mock.timers.setTime(START + 3 * HOUR);
    const missedAfterRecovery = await run(['UK'], { published: recoveredUk.published, meta: first.meta });
    assert.equal(missedAfterRecovery.meta.consecutiveSourceFailures, 1, 'older seed-meta cannot override a newer recovery');
    assert.ok(rowsFor(missedAfterRecovery.published, 'UK').length > 0);
    assert.equal(health.healthStatusBucket(healthEntry(missedAfterRecovery), Date.now()), 'ok');
  });
});

// The previous fix addressed the CAUSE (truncation discarding levels) but left
// the OUTCOME unguarded, so the same symptom returned: on 2026-09-03 production
// again served `advisoryLevel: ""` for every country, with the CII falling back
// to its hardcoded table. `validate` only required `advisories.length > 0`, and
// the ~20 health/news feeds (WHO, CDC, ECDC) alone satisfy that while
// contributing nothing to `byCountry` — every one of their items is `level:
// 'info'`, which buildByCountryMap skips. So a travel-advisory feed outage
// published a payload with an empty level index and passed validation.
//
// Guard the outcome: the index is the whole point of the key, so a report
// without one must fail the seed and let the previous value live out its TTL.
describe('advisory report validation fails closed on an empty level index', () => {
  const newsItem = { title: 'WHO update', level: 'info', country: 'FR' };
  const levelItem = { title: 'Syria advisory', level: 'do-not-travel', country: 'SY' };

  it('rejects a report whose byCountry index is empty', () => {
    assert.equal(
      validateAdvisoryReport({ advisories: [newsItem], byCountry: {} }),
      false,
      'news-only feeds satisfy advisories.length but publish no travel levels',
    );
    assert.equal(validateAdvisoryReport({ advisories: [newsItem] }), false, 'missing byCountry');
    assert.equal(validateAdvisoryReport({ advisories: [], byCountry: { SY: 'do-not-travel' } }), false);
    assert.equal(validateAdvisoryReport(null), false);
  });

  it('rejects a degraded but nonempty level index', () => {
    assert.equal(
      validateAdvisoryReport({
        advisories: [newsItem, levelItem],
        byCountry: { SY: 'do-not-travel' },
      }),
      false,
      'one surviving travel level must not replace a complete country index',
    );
  });

  it('accepts a report that carries both a news list and a level index', () => {
    const byCountry = Object.fromEntries(
      COUNTRY_CODES.slice(0, MIN_ADVISORY_COUNTRY_COVERAGE).map((country) => [
        country,
        'caution',
      ]),
    );
    assert.equal(
      validateAdvisoryReport({
        advisories: [newsItem, levelItem],
        byCountry,
      }),
      true,
    );
  });

  it('is the validator the seed actually runs', () => {
    const source = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), '../scripts/seed-security-advisories.mjs'),
      'utf8',
    );
    assert.match(
      source,
      /validateFn:\s*validateAdvisoryReport/,
      'runSeed must be wired to the exported validator, not a second private copy',
    );
  });
});
