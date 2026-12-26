import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import {
  __testing__ as digestTesting,
  listFeedDigest,
  toProtoItem,
} from '../server/worldmonitor/news/v1/list-feed-digest';
import { __resetCountryHeadlinePoolForTests, listCountryHeadlines } from '../server/worldmonitor/news/v1/list-country-headlines';
import { rssFeedCacheKey } from '../server/worldmonitor/news/v1/_rss-cache';
import { listUnrestEvents } from '../server/worldmonitor/unrest/v1/list-unrest-events';
import { getIntelTimeline } from '../server/worldmonitor/intelligence/v1/get-intel-timeline';
import { searchIntelHistory } from '../server/worldmonitor/intelligence/v1/search-intel-history';
import { __resetKeyPrefixCacheForTests } from '../server/_shared/redis';
import { __resetRevocationMemoForTest } from '../server/_shared/digest-revocations';
import { EMBED_DIMS } from '../scripts/lib/brief-dedup-consts.mjs';
import {
  classifyReadStatus,
  countMapStages,
  MISS_CLASSES,
  READ_STATUSES,
  runSyntheticReplayAudit,
} from '../scripts/lib/eu-incident-audit.mjs';

const fixture = JSON.parse(
  readFileSync(new URL('./fixtures/eu-public-safety-benchmark/replay-fixtures.json', import.meta.url), 'utf8'),
);

const deps = {
  listFeedDigest,
  toProtoItem,
  digestTesting,
  listCountryHeadlines,
  rssFeedCacheKey,
  listUnrestEvents,
  getIntelTimeline,
  searchIntelHistory,
  resetRedisPrefixCache: __resetKeyPrefixCacheForTests,
  resetRevocationMemo: __resetRevocationMemoForTest,
  resetCountryHeadlinePool: __resetCountryHeadlinePoolForTests,
  embedDims: EMBED_DIMS,
};

describe('synthetic EU map-integration replay against actual API handlers (#12531)', () => {
  it('replays all sanitized scenarios and matches stage counts, miss classes, and read statuses', async () => {
    const report = await runSyntheticReplayAudit(fixture, deps);

    assert.equal(report.reconstructionType, 'synthetic');
    assert.equal(report.originalCaseReproduced, false);
    assert.equal(report.scenarioCount, fixture.scenarios.length);

    const byId = new Map(report.scenarios.map((s) => [s.id, s]));

    for (const expected of fixture.scenarios) {
      const actual = byId.get(expected.id);
      assert.ok(actual, `scenario ${expected.id} present in report`);
      assert.equal(actual.readStatus, expected.expectedReadStatus, `${expected.id} readStatus`);
      const actualMissClasses = actual.misses.map((m) => m.missClass);
      assert.deepEqual(actualMissClasses.sort(), [...expected.expectedMissClasses].sort(), expected.id);
      for (const miss of actual.misses) {
        assert.ok(miss.evidence.length > 0, `${expected.id} miss ${miss.missClass} carries evidence`);
      }
    }

    const positive = byId.get('unrest-eu-positive-control')!;
    assert.equal(positive.stages.rawRows, 2);
    assert.equal(positive.stages.uniqueStories, 1);
    assert.equal(positive.stages.usableCoordinates, 1);
    assert.equal(positive.stages.displayedPins, 1);

    const gdeltZero = byId.get('unrest-eu-gdelt-downgrade-and-window-zero')!;
    assert.equal(gdeltZero.stages.rawRows, 2);
    assert.equal(gdeltZero.stages.uniqueStories, 1);
    assert.equal(gdeltZero.stages.usableCoordinates, 1);
    assert.equal(gdeltZero.stages.displayedPins, 0);

    const digestZero = byId.get('digest-europe-zero-pins')!;
    assert.match(digestZero.misses.find((m) => m.missClass === MISS_CLASSES.PER_FEED_OR_CATEGORY_CAP)!.evidence, /Synthetic input counters/);
    assert.equal(digestZero.stages.rawRows, 28);
    assert.equal(digestZero.stages.uniqueStories, 3);
    assert.equal(digestZero.stages.usableCoordinates, 0);
    assert.equal(digestZero.stages.displayedPins, 0);

    const headlinesZero = byId.get('country-headlines-eu-city-miss-and-cap')!;
    assert.equal(headlinesZero.stages.rawRows, 8);
    assert.equal(headlinesZero.stages.uniqueStories, 6);
    assert.equal(headlinesZero.stages.usableCoordinates, 0);
    assert.equal(headlinesZero.stages.displayedPins, 0);

    const timelineZero = byId.get('intel-timeline-eu-no-coords')!;
    assert.equal(timelineZero.stages.uniqueStories, 2);
    assert.equal(timelineZero.stages.usableCoordinates, 0);
    assert.equal(timelineZero.stages.displayedPins, 0);

    const searchZero = byId.get('intel-search-eu-no-coords')!;
    assert.equal(searchZero.stages.uniqueStories, 1);
    assert.equal(searchZero.stages.usableCoordinates, 0);
    assert.equal(searchZero.stages.displayedPins, 0);

    const regionCap = byId.get('intel-timeline-region-over-limit')!;
    assert.equal(regionCap.readStatus, READ_STATUSES.FAILED_OR_UNAVAILABLE);
    assert.equal(regionCap.misses[0]?.missClass, MISS_CLASSES.REGION_COUNTRY_LIMIT);

    for (const [failedId, emptyId] of [
      ['country-headlines-unavailable-read', 'country-headlines-valid-empty'],
      ['unrest-seed-unavailable', 'unrest-valid-empty'],
      ['intel-timeline-outage', 'intel-timeline-valid-empty'],
    ]) {
      assert.equal(byId.get(failedId)!.readStatus, READ_STATUSES.FAILED_OR_UNAVAILABLE);
      assert.equal(byId.get(emptyId)!.readStatus, READ_STATUSES.VALID_EMPTY);
    }
  });
});

it('measures the digest feed cap independently of synthetic replay counters', () => {
  const rows = Array.from({ length: 7 }, (_, i) =>
    `<item><title>Paris transit notice ${i}</title><link>https://example.org/${i}</link><pubDate>${new Date().toUTCString()}</pubDate></item>`);
  const result = digestTesting.parseRssXml(`<rss><channel>${rows.join('')}</channel></rss>`,
    { name: 'Local', url: 'https://example.org/rss' }, 'full');
  assert.equal(result?.items.length, 5);
  assert.equal(result?.droppedFeedCap, 2);
});

it('keeps partial headline reads distinct and restores globals after setup failure', async () => {
  assert.equal(classifyReadStatus('list-country-headlines', { state: 'partial', countries: {} }), READ_STATUSES.PARTIAL);
  const now = Date.now;
  const fetch = globalThis.fetch;
  const env = { ...process.env };
  await assert.rejects(runSyntheticReplayAudit(fixture, {
    ...deps,
    digestTesting: { buildDigestFeedBatches() {
      assert.equal(process.env.NEWS_MAX_AGE_HOURS, '96');
      throw new Error('catalog unavailable');
    } },
  }), /catalog unavailable/);
  assert.equal(Date.now, now);
  assert.equal(globalThis.fetch, fetch);
  assert.deepEqual({ ...process.env }, env);
});

it('does not attribute stale, invalid or duplicate headlines to the cap or country matcher', async () => {
  const scenario = structuredClone(fixture.scenarios.find((s) => s.feedName));
  for (const row of scenario.rawFeedItems.slice(5, 7)) row.publishedAt = '2026-12-01T00:00Z';
  scenario.rawFeedItems.push(scenario.rawFeedItems[0], { ...scenario.rawFeedItems[1], link: 'invalid' });
  const report = await runSyntheticReplayAudit({ ...fixture, scenarios: [scenario] }, deps);
  assert.deepEqual(report.scenarios[0].misses.map((m) => m.missClass),
    [MISS_CLASSES.NO_COORDINATES, ...Array(4).fill(MISS_CLASSES.UNKNOWN)]);
});

it('isolates EU confidence exclusions and respects inclusive unrest time bounds and aliases', async () => {
  const base = fixture.scenarios.find((s) => s.id.includes('gdelt'));
  const row = base.seedEvents[0];
  const items = ['France', 'GB', ''].map((country, i) => ({ ...row, id: String(i), country }));
  const pinRules = fixture.syntheticIntegrationProfile.clientPinRules.strict;
  const stages = countMapStages({ rawRows: 3, items, pinRules: { ...pinRules, excludeUnverifiedConfidence: false } });
  assert.equal(stages.usableCoordinates, 3);
  assert.equal(stages.displayedPins, 1);
  const seedEvents = [base.request.start, base.request.end, '2026-12-13T09:59Z', '2026-12-13T12:01Z']
    .map((occurredAt, i) => ({ ...row, id: String(i), occurredAt }));
  const report = await runSyntheticReplayAudit({ ...fixture, scenarios: [
    { ...base, request: {}, seedEvents: items },
    { ...base, request: { ...base.request, country: 'France' }, seedEvents },
  ] }, deps);
  const [global, bounded] = report.scenarios;
  assert.match(global.misses.find((m) => m.missClass === MISS_CLASSES.CLIENT_CONFIDENCE_FILTER).evidence, /dropped 1 /);
  assert.equal(bounded.stages.uniqueStories, 2);
  assert.match(bounded.misses.find((m) => m.missClass === MISS_CLASSES.REQUEST_WINDOW_EXCLUSION).evidence, /^2 /);
});
