import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { PassThrough } from 'node:stream';
import { beforeEach, describe, it } from 'node:test';
import { __testing__ as healthTesting } from '../api/health.js';

import {
  DECISION_SIGNAL_PROVENANCE_FAMILY_REGISTRATIONS,
  validateDecisionSignalProvenance,
} from '../shared/decision-signal-provenance';
import {
  CROSS_STRAIT_ACTIVITY_KEY,
  CROSS_STRAIT_ACTIVITY_MAX_SERIALIZED_BYTES,
  CROSS_STRAIT_SOURCE_CONTRACTS,
  MND_MAX_DETAIL_REQUESTS_PER_RUN,
  MND_MAX_LIST_PAGES_PER_BACKFILL_RUN,
  MND_MAX_REVISION_VINTAGES_PER_DAY,
  MND_OUTBOUND_BUDGET_MS,
  MND_REFRESH_DETAIL_REQUESTS_PER_RUN,
  MND_REQUIRED_REPORTING_DAYS,
  MND_RETENTION_REPORTING_DAYS,
  REVIEWED_JAPAN_MOD_OBSERVATIONS,
  buildCrossStraitActivitySnapshot,
  calculateActivityBaselines,
  constrainCrossStraitActivitySnapshotSize,
  fetchCrossStraitActivitySnapshot,
  japanIndexCoverage,
  japanIndexPresence,
  parseJapanModIndex,
  parseTaiwanMndDetail,
  parseTaiwanMndList,
  readBoundedTextResponse,
  validateCrossStraitActivitySnapshot,
} from '../scripts/cross-strait-activity/adapters.mjs';
import {
  CROSS_STRAIT_ACTIVITY_MAX_CONTENT_AGE_MIN,
  CROSS_STRAIT_ACTIVITY_JAPAN_SOURCE_HEALTH_KEY,
  CROSS_STRAIT_ACTIVITY_TTL_SECONDS,
  crossStraitActivityContentMeta,
  fetchCrossStraitActivitySeedSnapshot,
  projectCrossStraitActivityBootstrap,
  writeSourceHealth,
} from '../scripts/seed-cross-strait-activity.mjs';
import {
  buildCrossStraitActivityPanelModel,
  isCrossStraitActivitySnapshot,
} from '../src/components/cross-strait-activity-summary';
import { withoutContentFreshness } from './helpers/cross-strait-observations.mjs';

const fixtureRoot = resolve(import.meta.dirname, 'fixtures/cross-strait-activity');
const fixture = (name: string) => readFileSync(resolve(fixtureRoot, name), 'utf8');
const retrievedAt = '2026-07-25T08:30:00.000Z';
const { proxyFetch } = createRequire(import.meta.url)('../scripts/_proxy-utils.cjs');
const usableJapanEnglishIndex = `
  <dl>
    <dd><a href="../pdf/2026/p20260724_05e.pdf">Chinese and Russian Military Activities</a></dd>
  </dl>
`;

function crossStraitFixtureFetch(
  japanResponse: () => Response | Promise<Response>,
) {
  return async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('mod.go.jp')) return japanResponse();
    if (/plaactlist/i.test(url)) return new Response(fixture('mnd-list.html'));
    return new Response(fixture('mnd-detail.html'));
  };
}

/**
 * Models the measured 2026-08-01 Japan MOD surface: the Japanese Joint Staff
 * homepage answers 200 while every English index path answers the Cloudflare
 * challenge. `requested` accumulates every URL so a test can assert the request
 * budget and that no linked PDF was ever fetched.
 */
function japanMinistryFetch(requested: string[]) {
  return async (input: string | URL | Request) => {
    const url = String(input);
    requested.push(url);
    if (url === 'https://www.mod.go.jp/js/') {
      return new Response(fixture('jmod-homepage.html'));
    }
    if (url.includes('mod.go.jp')) {
      return new Response('<html><head><title>Just a moment...</title></head></html>', {
        status: 403,
      });
    }
    if (/plaactlist/i.test(url)) return new Response(fixture('mnd-list.html'));
    return new Response(fixture('mnd-detail.html'));
  };
}

function mndListWithCount(count: number, firstId = 90_000): string {
  return `<div class="wrap-page3">${Array.from({ length: count }, (_, index) => `
    <a href="/en/News/PLAAct/${firstId + index}" class="news_list">
      <h5 class="date">2026.07.25</h5>
      <div>PLA activities in the waters and airspace around Taiwan</div>
    </a>`).join('')}
  </div>`;
}

function mndDetailWithoutPublicationMetadata(): string {
  return fixture('mnd-detail.html').replace(
    /<div class="newsInfo">[\s\S]*?<\/div>/,
    '',
  );
}

function mndObservationForDay(day: number, aircraft = day) {
  const date = new Date(Date.UTC(2026, 3, day, 22));
  const reportingDay = date.toISOString().slice(0, 10);
  const start = new Date(date.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const signalId = `cross-strait:taiwan-mnd:${reportingDay}:v1`;
  return {
    id: `taiwan-mnd:${reportingDay}`,
    sourceId: 'taiwan-mnd',
    observationKind: 'official_daily_claim',
    reportingDay,
    reportingPeriod: {
      start,
      end: date.toISOString(),
      timezone: 'Asia/Taipei',
      utcOffset: '+08:00',
      semantics: 'publisher-defined-06:00-to-06:00',
    },
    publicationTime: `${reportingDay}T08:00:00.000Z`,
    retrievalTime: retrievedAt,
    categories: {
      plaAircraftSorties: aircraft,
      planShips: Math.max(1, day % 9),
      officialShips: day % 5,
      medianLineCrossings: day % 11,
      adizEntries: day % 13,
    },
    originalTerminology: {
      plaAircraftSorties: 'sorties of PLA aircraft',
      planShips: 'PLAN ships',
      officialShips: 'official ships',
      medianLineCrossings: 'crossed the median line',
      adizEntries: 'entered Taiwan ADIZ',
    },
    sourceUrl: `https://www.mnd.gov.tw/en/News/PLAAct/${86000 + day}`,
    revision: { sequence: 1, state: 'original', vintageId: `fixture-${day}` },
    history: [],
    provenance: {
      contractVersion: 'decision-signal-provenance/v1',
      signalId,
      familyId: 'operational_activity_record',
      claims: {},
    },
  };
}

describe('quantified cross-Strait activity (#5575)', () => {
  beforeEach((t) => {
    const previous = process.env.PROXY_URL;
    delete process.env.PROXY_URL;
    t.after(() => {
      if (previous === undefined) delete process.env.PROXY_URL;
      else process.env.PROXY_URL = previous;
    });
  });

  it('records the admitted source and Railway transport contracts without widening collection', () => {
    assert.equal(CROSS_STRAIT_ACTIVITY_KEY, 'military:cross-strait-activity:v1');
    assert.deepEqual(Object.keys(CROSS_STRAIT_SOURCE_CONTRACTS), ['taiwanMnd', 'japanMod']);

    const mnd = CROSS_STRAIT_SOURCE_CONTRACTS.taiwanMnd;
    assert.equal(mnd.launchStatus, 'launched');
    assert.equal(mnd.preflight.environment, 'railway-production');
    assert.equal(mnd.preflight.reachable, true);
    assert.equal(mnd.redirectPolicy, 'error');
    assert.ok(mnd.maxResponseBytes <= 524_288);
    assert.ok(MND_MAX_LIST_PAGES_PER_BACKFILL_RUN <= 11);
    assert.ok(MND_MAX_DETAIL_REQUESTS_PER_RUN <= 20);

    const jmod = CROSS_STRAIT_SOURCE_CONTRACTS.japanMod;
    assert.equal(jmod.launchStatus, 'launched_reviewed_only');
    assert.equal(jmod.preflight.environment, 'railway-production');
    assert.equal(jmod.preflight.checkedAt, '2026-08-01');
    assert.equal(jmod.preflight.reachable, true);
    assert.equal(jmod.preflight.observedIndexStatus, 200);
    // The English press index stays blocked; that is why discovery moved to the
    // Japanese homepage rather than to another egress for the same URL (#5904).
    assert.equal(jmod.preflight.observedEnglishIndexStatus, 403);
    assert.equal(jmod.indexUrl, 'https://www.mod.go.jp/js/');
    assert.equal(jmod.shadowIndexUrl, 'https://www.mod.go.jp/js/press/index-en.html');
    assert.equal(jmod.transportMode, 'japanese_homepage_candidate_discovery');
    assert.equal(
      jmod.companionResolution,
      'english_index_blocked_no_derivable_companion',
    );
    assert.equal(jmod.documentAdmission, 'manual_review_required');
    // Discovery moving onto a page whose every news item links a PDF must not
    // turn into a runtime PDF fetcher; the budget is the thing that stops it.
    assert.equal(jmod.runtimePdfRequestsPerRun, 0);
    assert.equal(jmod.maxRequestsPerRun, 2);
    assert.equal(jmod.maxShadowIndexProbesPerRun, 1);
    assert.equal(jmod.shadowIndexProbeIntervalMs, 24 * 60 * 60 * 1_000);
    // The control tunnel exists to tell a target-scoped proxy policy apart from
    // a proxy-wide outage, so it must target a host we already contract with —
    // and never Japan MOD, whose refusal is the thing under test.
    assert.equal(jmod.maxProxyControlProbesPerRun, 1);
    assert.equal(jmod.proxyControlProbeHost, 'www.mnd.gov.tw');
    assert.ok(mnd.allowedHosts.includes(jmod.proxyControlProbeHost));
    assert.ok(!jmod.allowedHosts.includes(jmod.proxyControlProbeHost));
  });

  it('parses MND list links and preserves the publisher reporting window and categories', () => {
    assert.deepEqual(parseTaiwanMndList(fixture('mnd-list.html')), [
      {
        publicationDay: '2026-07-25',
        sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
      },
      {
        publicationDay: '2026-07-24',
        sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87105',
      },
      {
        publicationDay: '2026-07-23',
        sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87086',
      },
    ]);
    assert.deepEqual(parseTaiwanMndList(`
      <div class="date headline-h5 h5">2026.09.03</div>
      <a href="/en/news/plaactlist/2">
        <div class="date headline-h5 h5">2026.09.03</div>
      </a>
      <a href="/en/News/PLAAct/99999">
        <h5 class="date headline-h5 h5">2026.09.02</h5>
      </a>
    `), [{
      publicationDay: '2026-09-02',
      sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/99999',
    }]);

    const observation = parseTaiwanMndDetail(fixture('mnd-detail.html'), {
      sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
      retrievedAt,
      expectedPublicationDay: '2026-07-25',
    });
    assert.equal(observation.reportingDay, '2026-07-25');
    assert.deepEqual(observation.reportingPeriod, {
      start: '2026-07-23T22:00:00.000Z',
      end: '2026-07-24T22:00:00.000Z',
      timezone: 'Asia/Taipei',
      utcOffset: '+08:00',
      semantics: 'publisher-defined-06:00-to-06:00',
    });
    assert.deepEqual(observation.categories, {
      plaAircraftSorties: 29,
      planShips: 6,
      officialShips: 5,
      medianLineCrossings: 17,
      adizEntries: 17,
    });
    assert.equal(observation.observationKind, 'official_daily_claim');
    assert.equal(observation.originalLanguage, 'en');
    assert.deepEqual(observation.translation, { state: 'not_translated' });
    assert.equal(validateDecisionSignalProvenance(observation.provenance).ok, true);
  });

  it('accepts the official nested MND publication date inside scoped metadata', () => {
    const html = fixture('mnd-detail.html');
    assert.match(
      html,
      /<span class="body-2"><span class="en">2026\.07\.25<\/span><\/span>/,
    );

    const observation = parseTaiwanMndDetail(html, {
      sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
      retrievedAt,
      expectedPublicationDay: '2026-07-25',
    });

    assert.equal(observation.publicationTime, '2026-07-25');
    assert.equal(observation.reportingDay, '2026-07-25');
    assert.equal(validateDecisionSignalProvenance(observation.provenance).ok, true);
  });

  it('decodes malformed numeric HTML entities without crashing the source parser', () => {
    const rows = parseJapanModIndex(`
      <a href="/js/pdf/2026/p20260730_01.pdf">
        Invalid scalar &#1114112; and surrogate &#55296;
      </a>
    `);

    assert.equal(rows.length, 1);
    assert.equal(rows[0].title, 'Invalid scalar � and surrogate �');
  });

  it('strips hostile unmatched HTML tag prefixes in linear time and bounds the title', () => {
    const hostileTitle = '<'.repeat(64 * 1024);
    const startedAt = performance.now();
    const rows = parseJapanModIndex(`
      <a href="/js/pdf/2026/p20260730_01.pdf">${hostileTitle}</a>
    `);
    const elapsedMs = performance.now() - startedAt;

    // A candidate title is persisted, so an unbounded publisher (or attacker)
    // string must be truncated before it reaches the snapshot, not merely
    // decoded quickly.
    assert.equal(rows[0].title, '<'.repeat(200));
    assert.ok(elapsedMs < 1_500, `expected bounded linear decode, took ${Math.round(elapsedMs)}ms`);
  });

  it('extracts the MND report body through near-limit malformed nested tags in linear time', () => {
    const malformedTags = '<div data-broken='.repeat(8_192);
    const hostileDetail = fixture('mnd-detail.html').replace(
      '<p>1.Date:',
      `${malformedTags}<p>1.Date:`,
    );
    const startedAt = performance.now();
    const observation = parseTaiwanMndDetail(hostileDetail, {
      sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
      retrievedAt,
      expectedPublicationDay: '2026-07-25',
    });
    const elapsedMs = performance.now() - startedAt;

    assert.equal(observation.categories.plaAircraftSorties, 29);
    assert.ok(elapsedMs < 1_500, `expected bounded linear report-body scan, took ${Math.round(elapsedMs)}ms`);
  });

  it('rejects a report padded with repeated window openers in linear time', () => {
    // With no "(UTC+8)" to end on, every "6 a.m." start used to rescan the
    // rest of the body, once per later "to 6 a.m.".
    const hostileDetail = fixture('mnd-detail.html').replace(
      '<p>1.Date:',
      `<p>${'6 a.m. Jan 1 to '.repeat(4_096)}</p><p>1.Date:`,
    ).replaceAll('(UTC+8)', '(local)');
    const startedAt = performance.now();
    assert.throws(
      () => parseTaiwanMndDetail(hostileDetail, {
        sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
        retrievedAt,
        expectedPublicationDay: '2026-07-25',
      }),
      /^Error: MND_REPORTING_WINDOW_/,
    );
    const elapsedMs = performance.now() - startedAt;
    assert.ok(elapsedMs < 250, `expected a bounded window scan, took ${Math.round(elapsedMs)}ms`);
  });

  it('finds the reporting window after an earlier (UTC+8) mention', () => {
    const html = fixture('mnd-detail.html').replace(
      '<p>1.Date:',
      '<p>All times are Taiwan time (UTC+8).</p><p>1.Date:',
    );
    const observation = parseTaiwanMndDetail(html, {
      sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
      retrievedAt,
      expectedPublicationDay: '2026-07-25',
    });
    assert.equal(observation.reportingDay, '2026-07-25');
    assert.equal(observation.reportingPeriod.start, '2026-07-23T22:00:00.000Z');
  });

  it('finds the reporting window after many earlier (UTC+8) mentions', () => {
    const html = fixture('mnd-detail.html').replace(
      '<p>1.Date:',
      `<p>${'Taiwan time (UTC+8). '.repeat(12)}</p><p>1.Date:`,
    );
    const observation = parseTaiwanMndDetail(html, {
      sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
      retrievedAt,
      expectedPublicationDay: '2026-07-25',
    });
    assert.equal(observation.reportingDay, '2026-07-25');
  });

  it('rejects a report full of (UTC+8) mentions without a window in bounded time', () => {
    const hostileDetail = fixture('mnd-detail.html').replace(
      '<p>1.Date:',
      `<p>${'6 a.m. Jan 1 (UTC+8) '.repeat(4_096)}</p><p>1.Date:`,
    );
    const startedAt = performance.now();
    // The first "6 a.m. Jan 1" pairs with the real window's "to 6 a.m. Jul. 25",
    // as the full regex would pair them, and that span is rejected as invalid.
    assert.throws(
      () => parseTaiwanMndDetail(hostileDetail, {
        sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
        retrievedAt,
        expectedPublicationDay: '2026-07-25',
      }),
      /^Error: MND_REPORTING_WINDOW_/,
    );
    const elapsedMs = performance.now() - startedAt;
    assert.ok(elapsedMs < 250, `expected a bounded marker scan, took ${Math.round(elapsedMs)}ms`);
  });

  it('rejects a report with no (UTC+8) window marker', () => {
    const html = fixture('mnd-detail.html').replaceAll('(UTC+8)', '(local)');
    assert.throws(
      () => parseTaiwanMndDetail(html, {
        sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
        retrievedAt,
        expectedPublicationDay: '2026-07-25',
      }),
      /^Error: MND_REPORTING_WINDOW_MISSING$/,
    );
  });

  it('keeps deep ancestry lookups linear when near-limit closing tags do not match', () => {
    const hostileAncestry = `${'<x>'.repeat(12_000)}${'</y>'.repeat(12_000)}`;
    const hostileDetail = fixture('mnd-detail.html').replace(
      '<p>2.PLA activities',
      `<div hidden>${hostileAncestry}</div><p>2.PLA activities`,
    );
    const startedAt = performance.now();
    const observation = parseTaiwanMndDetail(hostileDetail, {
      sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
      retrievedAt,
      expectedPublicationDay: '2026-07-25',
    });
    const elapsedMs = performance.now() - startedAt;

    assert.equal(observation.categories.planShips, 6);
    assert.ok(elapsedMs < 1_500, `expected indexed ancestry lookup, took ${Math.round(elapsedMs)}ms`);
  });

  it('extracts MND list and publication dates through near-limit malformed tags in linear time', () => {
    const malformedTags = '<span data-broken='.repeat(7_000);
    const hostileList = `
      <a href="/en/News/PLAAct/87151">
        ${malformedTags}<h5 class="date">2026.07.25</h5>
      </a>
    `;
    const hostileDetail = fixture('mnd-detail.html').replace(
      '<span class="body-2">',
      `${malformedTags}<span class="body-2">`,
    );
    const startedAt = performance.now();
    const rows = parseTaiwanMndList(hostileList);
    const observation = parseTaiwanMndDetail(hostileDetail, {
      sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
      retrievedAt,
      expectedPublicationDay: '2026-07-25',
    });
    const elapsedMs = performance.now() - startedAt;

    assert.equal(rows[0]?.publicationDay, '2026-07-25');
    assert.equal(observation.publicationTime, '2026-07-25');
    assert.ok(elapsedMs < 1_500, `expected bounded linear date scans, took ${Math.round(elapsedMs)}ms`);
  });

  it('does not interpret count-like text after a quoted attribute angle bracket as an official claim', () => {
    const hostileDetail = fixture('mnd-detail.html').replace(
      '<p>2.PLA activities',
      `<div=data-note 96 PLAN ships, 85 official ships <p></p>
      <div data-note=98 PLAN ships, 87 official ships <p></p>
      <!bogus 94 PLAN ships, 83 official ships <p></p>
      <?bogus 92 PLAN ships, 81 official ships <p></p>
      <![CDATA[ 90 PLAN ships, 79 official ships <p></p>
      <?1 89 PLAN ships, 78 official ships <p></p>
      <script>88 PLAN ships, 77 official ships</script>
      <style>.fake::before { content: "86 PLAN ships, 75 official ships"; }</style>
      <template>84 PLAN ships, 73 official ships</template>
      <template><script>const marker = "</template>"; 83 PLAN ships, 72 official ships</script></template>
      <template><textarea>decoy </template> 80 PLAN ships, 69 official ships</textarea></template>
      <script/>81 PLAN ships, 70 official ships</script>
      <script>const marker = "<!--"; 79 PLAN ships, 68 official ships</script>
      <script><!--<script></script>77 PLAN ships, 66 official ships</script>
      <noscript>82 PLAN ships, 71 official ships</noscript>
      <iframe>78 PLAN ships, 67 official ships</iframe>
      <noembed>76 PLAN ships, 65 official ships</noembed>
      <noframes>74 PLAN ships, 63 official ships</noframes>
      <title>72 PLAN ships, 61 official ships</title>
      <span hidden>70 PLAN ships, 59 official ships</span>
      <div/hidden>69 PLAN ships, 58 official ships</div>
      <datalist>69 PLAN ships, 58 official ships</datalist>
      <dialog>67 PLAN ships, 56 official ships</dialog>
      <details><summary>hidden detail</summary>65 PLAN ships, 54 official ships</details>
      <details hidden><summary>64 PLAN ships, 53 official ships</summary></details>
      <details popover><summary>62 PLAN ships, 51 official ships</summary></details>
      <details><div><summary>60 PLAN ships, 49 official ships</summary></div></details>
      <details><x.foo><summary>59 PLAN ships, 48 official ships</summary></x.foo></details>
      <details><summary>outer<details open hidden>58 PLAN ships, 47 official ships</details></summary>
        56 PLAN ships, 45 official ships
      </details>
      <canvas>63 PLAN ships, 52 official ships</canvas>
      <audio>61 PLAN ships, 50 official ships</audio>
      <video>59 PLAN ships, 48 official ships</video>
      <progress>57 PLAN ships, 46 official ships</progress>
      <meter>55 PLAN ships, 44 official ships</meter>
      <rp>54 PLAN ships, 43 official ships</rp>
      <div popover>52 PLAN ships, 41 official ships</div>
      <li hidden>outer<ul><li>53 PLAN ships, 42 official ships</li></ul></li>
      <p hidden><button><div>51 PLAN ships, 40 official ships</div></button></p>
      <p hidden><svg><foreignObject><div>50 PLAN ships, 39 official ships</div></foreignObject></svg></p>
      <span hidden><table></span><span>47 PLAN ships, 36 official ships</span></table></span>
      <span hidden><div></span><span>46 PLAN ships, 35 official ships</span></div></span>
      <script>decoy</script data-note="> 68 PLAN ships, 57 official ships">
      <div data-note="ignored > 99 PLAN ships, 88 official ships, and 77 out of 77 sorties crossed the median line"></div>
      <p hidden>66 PLAN ships, 55 official ships
      <p>2.PLA activities`,
    );
    const observation = parseTaiwanMndDetail(hostileDetail, {
      sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
      retrievedAt,
      expectedPublicationDay: '2026-07-25',
    });

    assert.deepEqual(observation.categories, {
      plaAircraftSorties: 29,
      planShips: 6,
      officialShips: 5,
      medianLineCrossings: 17,
      adizEntries: 17,
    });
  });

  it('matches browser recovery when an ignored nested form is followed by a visible figure', () => {
    const hostileDetail = fixture('mnd-detail.html').replace(
      '<p>2.PLA activities',
      `<form><p hidden>decoy<form><figure>
        49 PLAN ships and 38 official ships.
      </figure></p></form>
      <p>2.PLA activities`,
    );
    const observation = parseTaiwanMndDetail(hostileDetail, {
      sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
      retrievedAt,
      expectedPublicationDay: '2026-07-25',
    });

    assert.equal(observation.categories.planShips, 49);
    assert.equal(observation.categories.officialShips, 38);
  });

  it('treats the first form as a paragraph boundary but keeps its collapsed details content hidden', () => {
    const visibleDetail = fixture('mnd-detail.html').replace(
      '<p>2.PLA activities',
      '<p hidden>decoy<form>41 PLAN ships and 30 official ships</form><p>2.PLA activities',
    );
    const visibleObservation = parseTaiwanMndDetail(visibleDetail, {
      sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
      retrievedAt,
      expectedPublicationDay: '2026-07-25',
    });
    assert.equal(visibleObservation.categories.planShips, 41);
    assert.equal(visibleObservation.categories.officialShips, 30);

    const collapsedDetail = fixture('mnd-detail.html').replace(
      '<p>2.PLA activities',
      `<details><p><form>
        <summary>39 PLAN ships and 28 official ships</summary>
      </form></details>
      <p>2.PLA activities`,
    );
    const collapsedObservation = parseTaiwanMndDetail(collapsedDetail, {
      sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
      retrievedAt,
      expectedPublicationDay: '2026-07-25',
    });
    assert.equal(collapsedObservation.categories.planShips, 6);
    assert.equal(collapsedObservation.categories.officialShips, 5);

    const templateDetail = fixture('mnd-detail.html').replace(
      '<p>2.PLA activities',
      `<form><template></form></template>
      <p hidden>decoy<form>37 PLAN ships and 26 official ships</form></p>
      </form>
      <p>2.PLA activities`,
    );
    const templateObservation = parseTaiwanMndDetail(templateDetail, {
      sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
      retrievedAt,
      expectedPublicationDay: '2026-07-25',
    });
    assert.equal(templateObservation.categories.planShips, 6);
    assert.equal(templateObservation.categories.officialShips, 5);
  });

  it('preserves the visible summary but hides the collapsed body of closed details', () => {
    const hostileDetail = fixture('mnd-detail.html')
      .replace(
        '<p>2.PLA activities',
        '<details><!-- publisher note --><p>intro<summary><p>2.PLA activities',
      )
      .replace(
        '</p>\n</div>',
        `</p></summary>
        <p>99 PLAN ships, 88 official ships</p>
        </details>
        </div>`,
      );
    const observation = parseTaiwanMndDetail(hostileDetail, {
      sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
      retrievedAt,
      expectedPublicationDay: '2026-07-25',
    });

    assert.deepEqual(observation.categories, {
      plaAircraftSorties: 29,
      planShips: 6,
      officialShips: 5,
      medianLineCrossings: 17,
      adizEntries: 17,
    });
  });

  it('does not expose an unfinished collapsed details body at end of input', () => {
    const hostileDetail = fixture('mnd-detail.html').replace(
      '<p>2.PLA activities',
      `<details><summary>collapsed</summary>
      99 PLAN ships, 88 official ships
      <p>2.PLA activities`,
    );

    assert.throws(
      () => parseTaiwanMndDetail(hostileDetail, {
        sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
        retrievedAt,
        expectedPublicationDay: '2026-07-25',
      }),
      /MND_ACTIVITY_COUNTS_MISSING/,
    );
  });

  it('recovers a visible figure after a hidden paragraph omits its end tag', () => {
    const hostileDetail = fixture('mnd-detail.html')
      .replace(
        '<p>2.PLA activities',
        '<p hidden><button>outer<button>inner</button><figure>2.PLA activities',
      )
      .replace('</p>\n</div>', '</figure>\n</div>');
    const observation = parseTaiwanMndDetail(hostileDetail, {
      sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
      retrievedAt,
      expectedPublicationDay: '2026-07-25',
    });

    assert.equal(observation.categories.planShips, 6);
    assert.equal(observation.categories.officialShips, 5);

    const genericHiddenDetail = fixture('mnd-detail.html')
      .replace(
        '<p>2.PLA activities',
        '<div hidden><button></div><figure>2.PLA activities',
      )
      .replace('</p>\n</div>', '</figure>\n</div>');
    const genericHiddenObservation = parseTaiwanMndDetail(genericHiddenDetail, {
      sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
      retrievedAt,
      expectedPublicationDay: '2026-07-25',
    });

    assert.equal(genericHiddenObservation.categories.planShips, 6);
    assert.equal(genericHiddenObservation.categories.officialShips, 5);
  });

  it('honors the browser first-wins rule for duplicate class attributes', () => {
    const hostileDetail = fixture('mnd-detail.html').replace(
      '<div class="maincontent">',
      `<div class=chrome class="maincontent">
        <p>1.Date: 6 a.m. Jul. 24 to 6 a.m. Jul. 25 (UTC+8)</p>
        <p>99 PLAN ships and 88 official ships</p>
      </div>
      <div class="maincontent">`,
    );
    const observation = parseTaiwanMndDetail(hostileDetail, {
      sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
      retrievedAt,
      expectedPublicationDay: '2026-07-25',
    });

    assert.equal(observation.categories.planShips, 6);
    assert.equal(observation.categories.officialShips, 5);
  });

  it('ignores a template report-body decoy before the published MND report', () => {
    const hostileDetail = fixture('mnd-detail.html').replace(
      '<div class="maincontent">',
      `<template>
        <div class="maincontent">
          <p>1.Date: 6 a.m. Jul. 24 to 6 a.m. Jul. 25 (UTC+8)</p>
          <p>99 sorties of PLA aircraft, 98 PLAN ships and 97 official ships were detected.
            96 out of 99 sorties crossed the median line and entered Taiwan ADIZ.</p>
        </div>
      </template>
      <div class="maincontent">`,
    );
    const observation = parseTaiwanMndDetail(hostileDetail, {
      sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
      retrievedAt,
      expectedPublicationDay: '2026-07-25',
    });

    assert.deepEqual(observation.categories, {
      plaAircraftSorties: 29,
      planShips: 6,
      officialShips: 5,
      medianLineCrossings: 17,
      adizEntries: 17,
    });
  });

  it('keeps the selected MND report open across template-local closing tags', () => {
    const hostileDetail = fixture('mnd-detail.html').replace(
      '<p>2.PLA activities',
      `<template>
        </div>
        <div>99 PLAN ships and 88 official ships</div>
      </template>
      <p>2.PLA activities`,
    );
    const observation = parseTaiwanMndDetail(hostileDetail, {
      sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
      retrievedAt,
      expectedPublicationDay: '2026-07-25',
    });

    assert.equal(observation.categories.planShips, 6);
    assert.equal(observation.categories.officialShips, 5);
  });

  it('does not interpret count-like attributes from an unfinished trailing report tag', () => {
    const hostileDetail = fixture('mnd-detail.html').replace(
      '</p>\n</div>',
      `</p>
      <div data-note=99 PLAN ships, 88 official ships, and 77 out of 77 sorties crossed the median line
      </div>`,
    );
    const observation = parseTaiwanMndDetail(hostileDetail, {
      sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
      retrievedAt,
      expectedPublicationDay: '2026-07-25',
    });

    assert.deepEqual(observation.categories, {
      plaAircraftSorties: 29,
      planShips: 6,
      officialShips: 5,
      medianLineCrossings: 17,
      adizEntries: 17,
    });
  });

  it('scans repeated unterminated list anchors in linear time and recovers at valid anchors', () => {
    // The decoy uses a canonical release path so it is rejected for being
    // unterminated, not for failing the path pattern. Each decoy anchor is
    // abandoned by the one after it: nothing enclosing it ever closes, so where
    // its body stops is unknowable. The `</div>` variant pins that the last
    // decoy — the only one a following bound could rescue — is rejected for
    // that reason and not because of where the fixture's first tag happens to
    // fall. A stray end tag closes nothing, so it must not rescue it either.
    const japanPrefix = '<a href="/js/pdf/2026/p20260103_01.pdf">x'.repeat(1_500);
    const mndPrefix = '<a href="/en/News/PLAAct/99999"><h5 class="date">2026.07.25'.repeat(1_000);
    const startedAt = performance.now();
    const japanRows = parseJapanModIndex(`${japanPrefix}${fixture('jmod-homepage.html')}`);
    const strayClosePrefixed = parseJapanModIndex(`${japanPrefix}</div>${fixture('jmod-homepage.html')}`);
    const mndRows = parseTaiwanMndList(`${mndPrefix}${fixture('mnd-list.html')}`);
    const elapsedMs = performance.now() - startedAt;

    assert.equal(japanRows.length, 9);
    assert.ok(japanRows.every((row) => !row.sourceUrl.endsWith('/p20260103_01.pdf')));
    assert.equal(strayClosePrefixed.length, 9);
    assert.ok(strayClosePrefixed.every((row) => !row.sourceUrl.endsWith('/p20260103_01.pdf')));
    assert.equal(mndRows.length, 3);
    assert.ok(mndRows.every((row) => !row.sourceUrl.endsWith('/99999')));
    assert.ok(elapsedMs < 1_500, `expected bounded linear anchor scan, took ${Math.round(elapsedMs)}ms`);
  });

  it('keeps a stray end tag from cutting a properly closed anchor short', () => {
    // `</div>` with no `<div>` open closes nothing, and `</br>` never can —
    // publishers emit both. Treating any unmatched end tag as the anchor's
    // bound would end these rows early and hand each the `<time>` text as its
    // title, discarding the `<h5>` that follows: corrupting well-formed markup
    // to accommodate the unterminated kind.
    const strayEndTag = (documentId: string, tag: string) => `
      <ul class="list-news">
        <li>
          <a href="/js/pdf/2026/${documentId}.pdf">
            <time datetime="2026-08-08">2026年08月08日</time>${tag}
            <h5>Title after the stray end tag</h5>
          </a>
        </li>
      </ul>
    `;

    for (const [documentId, tag] of [['p20260808_01', '</div>'], ['p20260808_02', '</br>']]) {
      assert.deepEqual(
        parseJapanModIndex(strayEndTag(documentId, tag))
          .map((row) => [row.publicationDay, row.title]),
        [['2026-08-08', 'Title after the stray end tag']],
        `a stray ${tag} must not bound the anchor`,
      );
    }
  });

  it('treats a self-closed non-void start tag as an element it opened', () => {
    // The `/` in `<div/>` has no effect outside foreign content, so it opens a
    // div and the first `</div>` closes that one. Skipping the push would make
    // that `</div>` match the *enclosing* div instead — read as the anchor's
    // ancestor closing — and cut the row off before its title. The enclosing
    // div is what makes this observable: without it the unmatched end tag would
    // simply be ignored, and the assertion would pass either way.
    const rows = parseJapanModIndex(`
      <div class="inner">
        <a href="/js/pdf/2026/p20260808_01.pdf">
          <div/>公表</div>
          <time datetime="2026-08-08">2026年08月08日</time>
          <h5>Title after the self-closed div</h5>
        </a>
      </div>
    `);

    assert.deepEqual(rows.map((row) => [row.publicationDay, row.title]), [
      ['2026-08-08', 'Title after the self-closed div'],
    ]);
  });

  it('stops a release at the sibling item when the publisher omits the closer too', () => {
    // A publisher that drops `</a>` can drop `</li>`. Then the only end tag is
    // the list's own `</ul>`, and without recovering the implied item close the
    // first release runs to it and reports the SIBLING's 2026-06-01 `<time>` as
    // its publication day — filed under another release's date, silently. The
    // sibling here deliberately carries no `<a>`: a second anchor would abandon
    // the first for unrelated reasons and the theft would never be observable.
    const rows = parseJapanModIndex(`
      <ul class="list-news">
        <li>
          <a href="/js/pdf/2026/p20260808_01.pdf">
            <h5>Own title</h5>
        <li>
          <time datetime="2026-06-01">2026年06月01日</time>
          <h5>Sibling with no link</h5>
        </li>
      </ul>
    `);

    assert.deepEqual(rows.map((row) => [row.documentId, row.publicationDay, row.title]), [
      // Its own filename date, not the sibling's stated one.
      ['p20260808_01', '2026-08-08', 'Own title'],
    ]);
  });

  it('keeps a list the anchor itself opened nested rather than reading it as a sibling', () => {
    // The scope half of the rule above: this `<li>` sits inside a `<ul>` the
    // anchor opened, so it is the anchor's own content, not the next release.
    // Bounding here would truncate the row before the `<h5>` carrying its title.
    const rows = parseJapanModIndex(`
      <ul class="list-news">
        <li>
          <a href="/js/pdf/2026/p20260808_01.pdf">
            <ul><li>related release</li></ul>
            <h5>Title after the nested list</h5>
        </li>
      </ul>
    `);

    assert.deepEqual(rows.map((row) => [row.documentId, row.title]), [
      ['p20260808_01', 'Title after the nested list'],
    ]);
  });

  it('does not let script text spell out the bound an unterminated anchor lacks', () => {
    // The bound now comes from an end tag, so raw-text content is a way to
    // forge one: `</li>` inside a `<script>` string is text, not a tag. The
    // scanner's raw-text handling already suppresses it, but the ancestor rule
    // is new and has to compose with that — otherwise page script could decide
    // where a release row ends, and this markup would title the row `d`.
    const rows = parseJapanModIndex(`
      <ul class="list-news">
        <li>
          <a href="/js/pdf/2026/p20260808_01.pdf">
            <script>var closer = "</li></ul>";</script>
            <time datetime="2026-08-08">2026年08月08日</time>
            <h5>Title the script did not cut off</h5>
        </li>
      </ul>
    `);

    assert.deepEqual(rows.map((row) => [row.publicationDay, row.title]), [
      ['2026-08-08', 'Title the script did not cut off'],
    ]);
  });

  it('recovers an unterminated anchor on the Taiwan MND list too', () => {
    // Both publishers share scanHtmlAnchors, so the recovery reaches MND
    // whether or not MND needs it today. Pinning it here means a future change
    // to the bound cannot quietly widen or narrow the other publisher's
    // discovery — the failure mode would otherwise surface only in production.
    const rows = parseTaiwanMndList(`
      <div class="wrap-page3">
        <a href="/en/News/PLAAct/87151" class="news_list">
          <h5 class="date">2026.07.25</h5>
          <div>PLA activities in the waters and airspace around Taiwan</div>
      </div>
    `);

    assert.deepEqual(rows, [{
      publicationDay: '2026-07-25',
      sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
    }]);
  });

  it('drops an anchor the response never closes rather than guessing its end', () => {
    // A truncated body leaves the last anchor with no bound at all. Dropping it
    // is the deliberate choice — the alternative is running the body to the end
    // of input and inventing a title from whatever the truncation left behind.
    // Pinned so the tradeoff has to be changed on purpose.
    const rows = parseJapanModIndex(`
      <ul class="list-news">
        <li>
          <a href="/js/pdf/2026/p20260807_01.pdf">
            <time datetime="2026-08-07">2026年08月07日</time>
            <h5>Complete item</h5>
        </li>
        <li>
          <a href="/js/pdf/2026/p20260808_01.pdf">
            <time datetime="2026-08-08">2026年08月08日</time>
            <h5>Truncated mid-item`);

    assert.deepEqual(rows.map((row) => row.documentId), ['p20260807_01']);
  });

  it('discovers releases from the publisher\'s unterminated news-list anchors', () => {
    // Measured 2026-08-08 against the live homepage: the publisher opens every
    // news-list `<a>` and never closes it, so `</li>` is the only thing that
    // bounds the link. Requiring an explicit `</a>` dropped all five releases
    // and produced JMOD_INDEX_EMPTY on a 200 — over both the direct and the
    // proxy path, because the content was never the problem.
    const rows = parseJapanModIndex(fixture('jmod-homepage-unterminated.html'));

    assert.deepEqual(rows, [
      {
        sourceUrl: 'https://www.mod.go.jp/js/pdf/2026/p20260808_01.pdf',
        documentId: 'p20260808_01',
        publicationDay: '2026-08-08',
        title: '令和８年熊本地震に係る災害派遣について(8.8)',
      },
      {
        sourceUrl: 'https://www.mod.go.jp/js/pdf/2026/p20260807_02.pdf',
        documentId: 'p20260807_02',
        publicationDay: '2026-08-07',
        title: '令和８年熊本地震に係る災害派遣について(8.7)',
      },
      {
        sourceUrl: 'https://www.mod.go.jp/js/pdf/2026/p20260807_01.pdf',
        documentId: 'p20260807_01',
        publicationDay: '2026-08-07',
        title: '熊本県宇城市における林野火災に係る災害派遣について(終報)',
      },
      {
        sourceUrl: 'https://www.mod.go.jp/js/pdf/2026/p20260806_02.pdf',
        documentId: 'p20260806_02',
        publicationDay: '2026-08-06',
        title: '熊本県宇城市における林野火災に係る災害派遣について',
      },
      {
        sourceUrl: 'https://www.mod.go.jp/js/pdf/2026/p20260806_01.pdf',
        documentId: 'p20260806_01',
        publicationDay: '2026-08-06',
        title: '令和８年熊本地震に係る災害派遣について(8.6)',
      },
    ]);
  });

  it('bounds an unterminated anchor at its own list item, not the next one', () => {
    // The recovery must not swallow the following sibling. `<time>` and `<h5>`
    // are read first-match-wins, so an over-capturing bound is only observable
    // where the item supplies neither: this first release carries a bare title
    // and no `<time>`, so a body running past `</li>` would hand it the
    // sibling's 2026-06-01 datetime and the sibling's text.
    const rows = parseJapanModIndex(`
      <ul class="list-news">
        <li>
          <a href="/js/pdf/2026/p20260808_01.pdf">Own title
        </li>
        <li>
          <a href="/js/pdf/2026/p20260601_01.pdf">
            <time datetime="2026-06-01">2026年06月01日</time>
            <h5>Sibling title</h5>
        </li>
      </ul>
    `);

    assert.deepEqual(rows.map((row) => [row.documentId, row.publicationDay, row.title]), [
      // Falls back to the filename date because this item states none.
      ['p20260808_01', '2026-08-08', 'Own title'],
      ['p20260601_01', '2026-06-01', 'Sibling title'],
    ]);
  });

  it('still drops an anchor a sibling anchor interrupts, even one with closed children', () => {
    // Recovery is bounded to anchors an ANCESTOR closed. A `</span>` inside the
    // body closes something the anchor itself opened and says nothing about
    // where the anchor stops, so the first release here is still abandoned when
    // the next `<a>` arrives. Pinned because the alternative — treating any
    // preceding end tag as a bound — is what would resurrect the unterminated
    // decoys the linear-time test above relies on being dropped.
    const rows = parseJapanModIndex(`
      <a href="/js/pdf/2026/p20260808_01.pdf"><span>interrupted</span>
      <a href="/js/pdf/2026/p20260601_01.pdf"><h5>Bounded by its own end tag</h5></a>
    `);

    assert.deepEqual(rows.map((row) => [row.documentId, row.title]), [
      ['p20260601_01', 'Bounded by its own end tag'],
    ]);
  });

  it('tells a nested list item apart from the one that bounds the anchor', () => {
    // The inner `</li>` closes an element the anchor itself opened and must be
    // popped; only the outer one bounds the anchor. An implementation that
    // leaves the inner `li` on the anchor's stack reads the outer `</li>` as a
    // descendant close, runs the body past its own item, and loses this row.
    // The first release states no `<time>`, so absorbing the sibling would show
    // up as its 2026-06-01 date rather than the filename's.
    const rows = parseJapanModIndex(`
      <ul class="list-news">
        <li>
          <a href="/js/pdf/2026/p20260808_01.pdf">
            <ul><li>related release</li></ul>
            <h5>Own title</h5>
        </li>
        <li>
          <a href="/js/pdf/2026/p20260601_01.pdf">
            <time datetime="2026-06-01">2026年06月01日</time>
            <h5>Sibling title</h5>
        </li>
      </ul>
    `);

    assert.deepEqual(rows.map((row) => [row.documentId, row.publicationDay, row.title]), [
      ['p20260808_01', '2026-08-08', 'Own title'],
      ['p20260601_01', '2026-06-01', 'Sibling title'],
    ]);
  });

  it('does not let a stray end tag stand in for the missing bound', () => {
    // The companion case to the closed-anchor test above: here the publisher
    // also omitted `</a>`, so the anchor genuinely needs a bound and `</br>` is
    // the first end tag to arrive. It still must not supply one — the row's
    // real bound is the `</li>` after its title, and stopping early would cost
    // the `<h5>`. Unmatched is unmatched whether or not an anchor is waiting.
    const rows = parseJapanModIndex(`
      <ul class="list-news">
        <li>
          <a href="/js/pdf/2026/p20260808_01.pdf">
            <time datetime="2026-08-08">2026年08月08日</time>
            </br>
            <h5>Title after the stray end tag</h5>
        </li>
      </ul>
    `);

    assert.deepEqual(rows.map((row) => [row.publicationDay, row.title]), [
      ['2026-08-08', 'Title after the stray end tag'],
    ]);
  });

  it('keeps source offsets stable and reads only an exact quoted href attribute', () => {
    // Both decoys are canonical-shaped release URLs, so this test still fails if
    // attribute scoping regresses — a non-matching decoy would be dropped by the
    // path pattern and pass for the wrong reason.
    const japanRows = parseJapanModIndex(`
      <!-- publisher's archived anchor should stay ignored -->
      <div data-note="<a href='/js/pdf/2026/p20260101_01.pdf'>decoy</a>"></div>
      İ<a data-note="location.href='/js/pdf/2026/p20260102_01.pdf'"
        href="/js/pdf/2026/p20260730_01.pdf">Reviewed document</a>
    `);
    const mndRows = parseTaiwanMndList(`
      <!-- publisher's archived anchor should stay ignored -->
      <div data-note="<a href='/en/News/PLAAct/88888'><h5 class='date'>2026.07.25</h5></a>"></div>
      İ<a data-note="location.href='/en/News/PLAAct/99999'"
        href="/en/News/PLAAct/87151"><h5 class="date">2026.07.25</h5></a>
    `);

    assert.deepEqual(japanRows.map((row) => row.sourceUrl), [
      'https://www.mod.go.jp/js/pdf/2026/p20260730_01.pdf',
    ]);
    assert.deepEqual(mndRows, [{
      publicationDay: '2026-07-25',
      sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
    }]);
  });

  it('ignores anchors inside template content for both official source indexes', () => {
    const japanRows = parseJapanModIndex(`
      <template>
        <a href="/js/pdf/2026/p20260101_01.pdf">Template decoy</a>
      </template>
      <a href="/js/pdf/2026/p20260730_01.pdf">Reviewed document</a>
    `);
    const mndRows = parseTaiwanMndList(`
      <template>
        <a href="/en/News/PLAAct/99999"><h5 class="date">2026.07.25</h5></a>
      </template>
      <a href="/en/News/PLAAct/87151"><h5 class="date">2026.07.25</h5></a>
    `);

    assert.deepEqual(japanRows.map((row) => row.sourceUrl), [
      'https://www.mod.go.jp/js/pdf/2026/p20260730_01.pdf',
    ]);
    assert.deepEqual(mndRows, [{
      publicationDay: '2026-07-25',
      sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
    }]);
  });

  it('skips a malformed Japan MOD document URL without aborting later rows', () => {
    const rows = parseJapanModIndex(`
      <a href="https://[invalid].pdf">Malformed document URL</a>
      <a href="/js/pdf/2026/p20260730_01.pdf">Reviewed document</a>
    `);

    assert.deepEqual(rows.map((row) => row.sourceUrl), [
      'https://www.mod.go.jp/js/pdf/2026/p20260730_01.pdf',
    ]);
  });

  it('keeps an omitted category unknown rather than inventing a zero', () => {
    const observation = parseTaiwanMndDetail(fixture('mnd-detail-omitted-category.html'), {
      sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87105',
      retrievedAt,
      expectedPublicationDay: '2026-07-24',
    });
    assert.equal(observation.categories.plaAircraftSorties, 12);
    assert.equal(observation.categories.planShips, 7);
    assert.equal(observation.categories.officialShips, null);
    assert.equal(observation.categories.medianLineCrossings, null);
    assert.equal(observation.categories.adizEntries, 8);
  });

  it('preserves an explicit zero instead of treating it as missing', () => {
    const explicitZero = fixture('mnd-detail.html').replace(
      /29 sorties of PLA aircraft,[\s\S]*?entered Taiwan’s northern, central and southwestern ADIZ\./,
      'No PLA aircraft, no PLAN ships and no official ships were detected. 0 out of 0 sorties crossed the median line and entered Taiwan ADIZ.',
    );
    const observation = parseTaiwanMndDetail(explicitZero, {
      sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
      retrievedAt,
      expectedPublicationDay: '2026-07-25',
    });
    assert.deepEqual(observation.categories, {
      plaAircraftSorties: 0,
      planShips: 0,
      officialShips: 0,
      medianLineCrossings: 0,
      adizEntries: 0,
    });
  });

  it('parses only the MND report body, never matching hostile page chrome', () => {
    const observation = parseTaiwanMndDetail(fixture('mnd-detail-hostile-chrome.html'), {
      sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
      retrievedAt,
      expectedPublicationDay: '2026-07-25',
    });
    assert.deepEqual(observation.categories, {
      plaAircraftSorties: 29,
      planShips: 6,
      officialShips: 5,
      medianLineCrossings: 17,
      adizEntries: 17,
    });
    assert.equal(observation.reportingDay, '2026-07-25');
  });

  it('cross-checks scoped, calendar-valid publication metadata against the list row and retrieval time', () => {
    const mismatched = fixture('mnd-detail.html').replace('2026.07.25', '2099.07.25');
    assert.throws(
      () => parseTaiwanMndDetail(mismatched, {
        sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
        retrievedAt,
        expectedPublicationDay: '2026-07-25',
      }),
      /MND_PUBLICATION_DATE_MISMATCH/,
    );
    const invalidCalendarDay = fixture('mnd-detail.html').replace('2026.07.25', '2026.02.31');
    assert.throws(
      () => parseTaiwanMndDetail(invalidCalendarDay, {
        sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
        retrievedAt,
        expectedPublicationDay: '2026-02-31',
      }),
      /MND_PUBLICATION_DATE_MISSING/,
    );
    const ambiguousDate = fixture('mnd-detail.html').replace(
      '2026.07.25',
      '2026.07.25 updated 2099.07.25',
    );
    assert.throws(
      () => parseTaiwanMndDetail(ambiguousDate, {
        sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
        retrievedAt,
        expectedPublicationDay: '2026-07-25',
      }),
      /MND_PUBLICATION_DATE_MISSING/,
    );
  });

  it('rejects impossible publisher-stated reporting-window calendar dates', () => {
    const impossibleWindow = fixture('mnd-detail.html')
      .replace('2026.07.25', '2026.03.01')
      .replace(
        '6 a.m. Jul. 24 (Fri.) to 6 a.m. Jul. 25 (Sat.) (UTC+8)',
        '6 a.m. Feb. 30 (Fri.) to 6 a.m. Feb. 31 (Sat.) (UTC+8)',
      );
    assert.throws(
      () => parseTaiwanMndDetail(impossibleWindow, {
        sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
        retrievedAt,
        expectedPublicationDay: '2026-03-01',
      }),
      /MND_REPORTING_WINDOW_INVALID/,
    );
  });

  it('accepts compact MND windows, singular counts, and year-rollover reporting periods', () => {
    const compact = fixture('mnd-detail.html')
      .replace(
        '6 a.m. Jul. 24 (Fri.) to 6 a.m. Jul. 25 (Sat.) (UTC+8)',
        '6a.m.Jul.24(Fri.) to 6a.m.Jul.25(Sat.)(UTC+8)',
      )
      .replace(
        /29 sorties of PLA aircraft,[\s\S]*?entered Taiwan’s northern, central and southwestern ADIZ\./,
        '1 sortie of PLA aircraft, 1 PLAN ship and 1 official ship were detected. 1 out of 1 sortie crossed the median line and entered Taiwan ADIZ.',
      );
    const compactObservation = parseTaiwanMndDetail(compact, {
      sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
      retrievedAt,
      expectedPublicationDay: '2026-07-25',
    });
    assert.deepEqual(compactObservation.categories, {
      plaAircraftSorties: 1,
      planShips: 1,
      officialShips: 1,
      medianLineCrossings: 1,
      adizEntries: 1,
    });

    const rollover = fixture('mnd-detail.html')
      .replace('2026.07.25', '2027.01.01')
      .replace(
        '6 a.m. Jul. 24 (Fri.) to 6 a.m. Jul. 25 (Sat.) (UTC+8)',
        '6 a.m. Dec. 31 to 6 a.m. Jan. 1 (UTC+8)',
      );
    const rolloverObservation = parseTaiwanMndDetail(rollover, {
      sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
      retrievedAt: '2027-01-01T08:30:00.000Z',
      expectedPublicationDay: '2027-01-01',
    });
    assert.equal(rolloverObservation.reportingPeriod.start, '2026-12-30T22:00:00.000Z');
    assert.equal(rolloverObservation.reportingPeriod.end, '2026-12-31T22:00:00.000Z');
    assert.equal(rolloverObservation.reportingDay, '2027-01-01');
  });

  it('rejects MND URLs with non-default ports before list, detail, or network use', async () => {
    const hostileList = fixture('mnd-list.html').replace(
      '/en/News/PLAAct/87151',
      'https://www.mnd.gov.tw:444/en/News/PLAAct/87151',
    );
    assert.equal(parseTaiwanMndList(hostileList).length, 2);
    assert.throws(
      () => parseTaiwanMndDetail(fixture('mnd-detail.html'), {
        sourceUrl: 'https://www.mnd.gov.tw:444/en/News/PLAAct/87151',
        retrievedAt,
        expectedPublicationDay: '2026-07-25',
      }),
      /MND_UNSAFE_SOURCE_URL/,
    );

    let called = false;
    const snapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn: async (input: string | URL | Request) => {
        called = true;
        if (String(input).includes('mod.go.jp')) return new Response(fixture('jmod-homepage.html'));
        return new Response(fixture('mnd-list.html'));
      },
      previousSnapshot: null,
      mndListUrl: 'https://www.mnd.gov.tw:444/en/news/plaactlist',
      sleepFn: async () => {},
    });
    assert.equal(called, true); // Japan's independent index still runs.
    assert.equal(snapshot.sources[0].requestCount, 0);
    assert.deepEqual(snapshot.sources[0].errorCodes, ['UNSAFE_SOURCE_URL']);
  });

  it('applies a correction to its reporting day and retains the original vintage', () => {
    const original = parseTaiwanMndDetail(fixture('mnd-detail.html'), {
      sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
      retrievedAt,
      expectedPublicationDay: '2026-07-25',
    });
    const first = buildCrossStraitActivitySnapshot({
      generatedAt: retrievedAt,
      previousSnapshot: null,
      mndOutcome: { ok: true, requestCount: 2, observations: [original] },
      japanOutcome: { ok: true, requestCount: 1, availableDocumentUrls: [] },
    });
    const corrected = parseTaiwanMndDetail(fixture('mnd-detail-corrected.html'), {
      sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
      retrievedAt: '2026-07-26T09:00:00.000Z',
      expectedPublicationDay: '2026-07-26',
    });
    const second = buildCrossStraitActivitySnapshot({
      generatedAt: '2026-07-26T09:00:00.000Z',
      previousSnapshot: first,
      mndOutcome: { ok: true, requestCount: 2, observations: [corrected] },
      japanOutcome: { ok: true, requestCount: 1, availableDocumentUrls: [] },
    });

    const current = second.observations.find((row: { sourceId: string }) => row.sourceId === 'taiwan-mnd');
    assert.ok(current);
    assert.equal(current.reportingDay, '2026-07-25');
    assert.equal(current.publicationTime, '2026-07-26');
    assert.equal(current.categories.plaAircraftSorties, 30);
    assert.equal(current.revision.sequence, 2);
    assert.equal(current.revision.state, 'corrected');
    assert.equal(current.history.length, 1);
    assert.equal(current.history[0].categories.plaAircraftSorties, 29);
    assert.equal(
      current.history[0].provenance.claims.supersession.value.state,
      'superseded',
    );
    assert.equal(validateDecisionSignalProvenance(current.provenance).ok, true);
    assert.equal(validateDecisionSignalProvenance(current.history[0].provenance).ok, true);
  });

  it('uses prior usable reporting days, exposes coverage, and never mixes Japan observations into MND baselines', () => {
    const mnd = Array.from({ length: 96 }, (_, index) => mndObservationForDay(index + 1));
    // Put two gaps into the reporting-day calendar without turning them into zeroes.
    mnd.splice(20, 1);
    mnd.splice(40, 1);
    const japan = REVIEWED_JAPAN_MOD_OBSERVATIONS.map((row) => ({ ...row }));
    const baselines = calculateActivityBaselines([...mnd, ...japan]);

    const aircraft = baselines.categories.plaAircraftSorties;
    assert.equal(aircraft.current.sourceId, 'taiwan-mnd');
    assert.equal(aircraft.windows[30].sampleSize, 30);
    assert.equal(aircraft.windows[30].state, 'sufficient');
    assert.equal(aircraft.windows[30].statistic, 'median');
    assert.equal(aircraft.windows[90].sampleSize, 90);
    assert.equal(aircraft.windows[90].state, 'sufficient');
    assert.ok(aircraft.windows[90].calendarSpanDays > 90);
    assert.ok(aircraft.windows[90].missingCalendarDays > 0);
    assert.equal(aircraft.windows[90].sourceIds.join(','), 'taiwan-mnd');

    const partial = calculateActivityBaselines(mnd.slice(0, 29));
    assert.equal(partial.categories.plaAircraftSorties.windows[30].state, 'insufficient_data');
    assert.equal(partial.categories.plaAircraftSorties.windows[30].sampleSize, 28);
    assert.equal(partial.categories.plaAircraftSorties.windows[90].state, 'insufficient_data');
  });

  it('retains a sufficient prior median when the current category is omitted', () => {
    const mnd = Array.from({ length: 91 }, (_, index) => mndObservationForDay(index + 1));
    mnd.at(-1)!.categories.officialShips = null;
    const window = calculateActivityBaselines(mnd).categories.officialShips.windows[90];
    assert.equal(window.state, 'sufficient');
    assert.equal(window.sampleSize, 90);
    assert.equal(window.value, 2);
    assert.equal(window.difference, null);
    assert.equal(window.ratio, null);
  });

  it('bounds the hydrated reporting-day and correction-vintage history', () => {
    const mnd = Array.from(
      { length: MND_RETENTION_REPORTING_DAYS + 30 },
      (_, index) => ({
        ...mndObservationForDay(index + 1),
        history: [] as Array<{ vintageId: string }>,
      }),
    );
    mnd.at(-1)!.history = Array.from(
      { length: MND_MAX_REVISION_VINTAGES_PER_DAY + 5 },
      (_, index) => ({ vintageId: `v${index}` }),
    );
    const snapshot = buildCrossStraitActivitySnapshot({
      generatedAt: retrievedAt,
      previousSnapshot: null,
      mndOutcome: { ok: true, requestCount: 1, observations: mnd },
      japanOutcome: { ok: true, requestCount: 1, availableDocumentUrls: [] },
    });
    const retainedMnd = snapshot.observations.filter(
      (row: { sourceId: string }) => row.sourceId === 'taiwan-mnd',
    );

    assert.equal(retainedMnd.length, MND_RETENTION_REPORTING_DAYS);
    assert.equal(retainedMnd[0].history.length, MND_MAX_REVISION_VINTAGES_PER_DAY);
    assert.equal(retainedMnd[0].history[0].vintageId, 'v5');
  });

  it('prunes oldest correction vintages below the canonical Redis payload ceiling', () => {
    const mnd = Array.from({ length: MND_RETENTION_REPORTING_DAYS }, (_, index) => {
      const current = mndObservationForDay(index + 1);
      return {
        ...current,
        history: Array.from({ length: MND_MAX_REVISION_VINTAGES_PER_DAY }, (_, revisionIndex) => ({
          ...structuredClone(current),
          history: [],
          revision: {
            sequence: revisionIndex + 1,
            state: revisionIndex === 0 ? 'original' : 'corrected',
            vintageId: `v-${index}-${revisionIndex}`,
          },
          auditNote: `${index}:${revisionIndex}:${'x'.repeat(1_500)}`,
        })),
      };
    });
    const snapshot = buildCrossStraitActivitySnapshot({
      generatedAt: retrievedAt,
      previousSnapshot: null,
      mndOutcome: { ok: true, requestCount: 1, observations: mnd },
      japanOutcome: { ok: true, requestCount: 1, availableDocumentUrls: [] },
    });
    const bytes = Buffer.byteLength(JSON.stringify(snapshot), 'utf8');
    const retainedHistory = snapshot.observations
      .filter((row: { sourceId: string }) => row.sourceId === 'taiwan-mnd')
      .reduce((sum: number, row: { history: unknown[] }) => sum + row.history.length, 0);

    assert.ok(bytes <= CROSS_STRAIT_ACTIVITY_MAX_SERIALIZED_BYTES);
    assert.ok(retainedHistory > 0, 'the bounded archive should retain recent correction evidence');
    assert.ok(
      retainedHistory < MND_RETENTION_REPORTING_DAYS * MND_MAX_REVISION_VINTAGES_PER_DAY,
      'the oldest vintages should be pruned when the byte budget is reached',
    );
    assert.equal(validateCrossStraitActivitySnapshot(snapshot), true);
  });

  it('prunes histories by vintage age instead of the parent report day', () => {
    const auditChunks = Array.from(
      { length: 1_200 },
      (_, index) => `${index}:${'x'.repeat(1_800)}`,
    );
    const constrained = constrainCrossStraitActivitySnapshotSize({
      observations: [
        {
          sourceId: 'taiwan-mnd',
          reportingDay: '2026-01-01',
          history: [{
            vintageId: 'recent-correction-on-old-report',
            retrievalTime: '2026-07-25T08:00:00.000Z',
            auditChunks,
          }],
        },
        {
          sourceId: 'taiwan-mnd',
          reportingDay: '2026-07-01',
          history: [{
            vintageId: 'older-vintage-on-newer-report',
            retrievalTime: '2026-07-02T08:00:00.000Z',
            auditChunks,
          }],
        },
      ],
    });
    assert.equal(constrained.observations[0].history.length, 1);
    assert.equal(constrained.observations[1].history.length, 0);
  });

  it('retains enough bounded history for categories reported only every fourth day', () => {
    const sparse = Array.from({ length: MND_RETENTION_REPORTING_DAYS + 35 }, (_, index) => {
      const observation = mndObservationForDay(index + 1);
      if ((index + 1) % 4 !== 0) observation.categories.medianLineCrossings = null;
      return observation;
    });
    const snapshot = buildCrossStraitActivitySnapshot({
      generatedAt: retrievedAt,
      previousSnapshot: null,
      mndOutcome: { ok: true, requestCount: 1, observations: sparse },
      japanOutcome: { ok: true, requestCount: 0, availableDocumentUrls: [] },
    });
    const window = snapshot.baselines.categories.medianLineCrossings.windows[90];
    assert.equal(window.state, 'sufficient');
    assert.equal(window.sampleSize, 90);
    assert.equal(window.value, 5);
  });

  it('admits only reviewed Japan MOD documents and keeps PLAN, RFN, and aircraft counts separate', () => {
    const discovered = parseJapanModIndex(fixture('jmod-homepage.html'));
    assert.equal(discovered.length, 9);
    // Discovery finds nine official releases and admits none of them: the two
    // reviewed rows are a hand-reviewed set that discovery never grows.
    assert.equal(
      discovered.some((row) => REVIEWED_JAPAN_MOD_OBSERVATIONS
        .some((reviewed) => reviewed.sourceUrl === row.sourceUrl)),
      false,
    );
    assert.deepEqual(
      REVIEWED_JAPAN_MOD_OBSERVATIONS.map((row) => row.sourceUrl),
      [
        'https://www.mod.go.jp/js/pdf/2026/p20260724_05e.pdf',
        'https://www.mod.go.jp/js/pdf/2026/p20260708_01e.pdf',
      ],
    );
    assert.deepEqual(REVIEWED_JAPAN_MOD_OBSERVATIONS[0].categories, {
      plaAircraft: null,
      planShips: 3,
      russianNavyShips: 1,
    });
    assert.deepEqual(REVIEWED_JAPAN_MOD_OBSERVATIONS[1].categories, {
      plaAircraft: 1,
      planShips: null,
      russianNavyShips: null,
    });
    assert.ok(
      REVIEWED_JAPAN_MOD_OBSERVATIONS.every(
        (row) => validateDecisionSignalProvenance(row.provenance).ok,
      ),
    );
  });

  it('marks reviewed Japan reports stale once they age past the content window', () => {
    const mnd = parseTaiwanMndDetail(fixture('mnd-detail.html'), {
      sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
      retrievedAt,
      expectedPublicationDay: '2026-07-25',
    });
    const japanFreshness = (generatedAt: string) => {
      const snapshot = buildCrossStraitActivitySnapshot({
        generatedAt,
        previousSnapshot: null,
        mndOutcome: { ok: true, requestCount: 2, observations: [mnd] },
        japanOutcome: { ok: true, requestCount: 1, availableDocumentUrls: [] },
      });
      const japan = snapshot.observations.filter((row: { sourceId: string }) => row.sourceId === 'japan-mod');
      for (const row of japan) assert.equal(validateDecisionSignalProvenance(row.provenance).ok, true);
      return {
        snapshot,
        states: Object.fromEntries(japan.map((row: { reportingDay: string; provenance: any }) => [
          row.reportingDay,
          row.provenance.claims.content_freshness.value,
        ])),
      };
    };

    const july = japanFreshness('2026-07-25T09:00:00.000Z');
    assert.equal(july.states['2026-07-21'].state, 'current');
    assert.equal(july.states['2026-07-06'].state, 'stale');

    const november = japanFreshness('2026-11-25T00:20:41.404Z');
    assert.deepEqual(november.states['2026-07-21'], {
      state: 'stale',
      assessedAt: '2026-11-25T00:20:41.404Z',
      contentAsOf: '2026-07-20T21:00:00.000Z',
    });
    assert.equal(november.states['2026-07-06'].state, 'stale');

    const model = buildCrossStraitActivityPanelModel(november.snapshot);
    assert.deepEqual(model.japan.map((row) => row.reportingLabel), [
      '2026-07-21 · 127 days old; not current activity',
      '2026-07-06 · 142 days old; not current activity',
    ]);
    assert.equal(
      buildCrossStraitActivityPanelModel(july.snapshot).japan[0].reportingLabel,
      '2026-07-21',
    );
  });

  it('enforces streamed response limits and the staged request ceiling', async () => {
    await assert.rejects(
      () => readBoundedTextResponse(new Response('unavailable', { status: 503 }), 64),
      /HTTP_503/,
    );
    await assert.rejects(
      () => readBoundedTextResponse(new Response('x'.repeat(100)), 64),
      /RESPONSE_TOO_LARGE/,
    );

    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.includes('mnd.gov.tw') && /plaactlist/i.test(url)) {
        return new Response(mndListWithCount(1, 87_151), {
          headers: { 'Content-Type': 'text/html' },
        });
      }
      if (url.includes('mnd.gov.tw')) {
        return new Response(fixture('mnd-detail.html'), { headers: { 'Content-Type': 'text/html' } });
      }
      if (url.includes('mod.go.jp')) {
        return new Response(fixture('jmod-homepage.html'), { headers: { 'Content-Type': 'text/html' } });
      }
      throw new Error(`unexpected fetch ${url}`);
    };

    const delays: number[] = [];
    const snapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn,
      now: Date.parse(retrievedAt),
      previousSnapshot: null,
      sleepFn: async (ms) => { delays.push(ms); },
    });
    const mnd = snapshot.sources.find((source: { id: string }) => source.id === 'taiwan-mnd');
    const healthWrites = new Map<string, unknown>();
    await writeSourceHealth(snapshot, async (key: string, value: unknown) => {
      healthWrites.set(key, value);
    }, async () => null);

    assert.ok(snapshot.observations.length >= 3);
    assert.equal(validateCrossStraitActivitySnapshot(snapshot), true);
    assert.equal(mnd?.transportStatus, 'fresh');
    assert.deepEqual(mnd?.errorCodes, []);
    assert.deepEqual(
      healthWrites.get('seed-meta:military:cross-strait-activity:taiwan-mnd'),
      {
        fetchedAt: Date.parse(retrievedAt),
        recordCount: snapshot.observations.filter(
          (row: { sourceId: string }) => row.sourceId === 'taiwan-mnd',
        ).length,
        sourceState: 'ok',
        stale: false,
        firstSourceFailureAt: null,
        lastSourceAttemptAt: Date.parse(retrievedAt),
        lastSourceFailureCode: null,
        consecutiveSourceFailures: 0,
      },
    );
    assert.ok(
      calls.length
        <= MND_MAX_LIST_PAGES_PER_BACKFILL_RUN + MND_MAX_DETAIL_REQUESTS_PER_RUN + 1,
    );
    assert.equal(calls.every((call) => call.init?.redirect === 'error'), true);
    assert.equal(
      calls.every((call) => new Headers(call.init?.headers).get('User-Agent')?.includes('WorldMonitor')),
      true,
    );
    assert.ok(delays.length > 0);
    assert.equal(
      delays.every((ms) => ms === CROSS_STRAIT_SOURCE_CONTRACTS.taiwanMnd.requestCadenceMs),
      true,
    );
  });

  it('retries an empty or challenge-page Japan index through the proxy while retaining reviewed rows', async () => {
    let proxyCalls = 0;
    const fetchFn = async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('mod.go.jp')) return new Response('<html><title>Access denied</title></html>');
      if (/plaactlist/i.test(url)) return new Response(fixture('mnd-list.html'));
      return new Response(fixture('mnd-detail.html'));
    };
    const snapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn,
      now: Date.parse(retrievedAt),
      previousSnapshot: null,
      sleepFn: async () => {},
      proxyUrl: 'https://proxy-user:proxy-secret@proxy.test:443',
      proxyRequestFn: async () => {
        proxyCalls += 1;
        return {
          buffer: Buffer.from(fixture('jmod-homepage.html')),
          status: 200,
          contentType: 'text/html',
        };
      },
    });
    const japan = snapshot.sources.find((source: { id: string }) => source.id === 'japan-mod');
    assert.equal(japan?.transportStatus, 'fresh');
    assert.equal(japan?.requestCount, 2);
    assert.equal(japan?.transportPath, 'proxy');
    assert.equal(japan?.fallbackReason, 'JMOD_INDEX_EMPTY');
    assert.deepEqual(japan?.errorCodes, []);
    assert.equal(proxyCalls, 1, 'empty direct content must trigger the bounded proxy fallback');
    assert.equal(isCrossStraitActivitySnapshot(snapshot), true);
    assert.ok(
      snapshot.observations
        .filter((row: { sourceId: string }) => row.sourceId === 'japan-mod')
        .every((row: { indexPresence?: string }) => row.indexPresence === 'unknown'),
      'a first-run source failure must stay explicitly unknown',
    );
    assert.equal(
      snapshot.observations.filter((row: { sourceId: string }) => row.sourceId === 'japan-mod').length,
      REVIEWED_JAPAN_MOD_OBSERVATIONS.length,
    );
  });

  it('falls back to one bounded proxy request when Railway receives HTTP 403 from Japan MOD', async () => {
    const proxyCalls: Array<{
      url: string;
      proxyConfig: Record<string, unknown>;
      options: Record<string, unknown>;
    }> = [];
    const snapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn: crossStraitFixtureFetch(
        () => new Response('Forbidden', { status: 403 }),
      ),
      now: Date.parse(retrievedAt),
      previousSnapshot: null,
      sleepFn: async () => {},
      proxyUrl: 'https://proxy-user:proxy-secret@proxy.test:443',
      proxyRequestFn: async (url, proxyConfig, options) => {
        proxyCalls.push({ url: String(url), proxyConfig, options });
        return {
          buffer: Buffer.from(fixture('jmod-homepage.html')),
          status: 200,
          contentType: 'text/html',
        };
      },
    });

    assert.equal(proxyCalls.length, 1);
    assert.equal(proxyCalls[0].url, CROSS_STRAIT_SOURCE_CONTRACTS.japanMod.indexUrl);
    assert.deepEqual(proxyCalls[0].proxyConfig, {
      host: 'proxy.test',
      port: 443,
      auth: 'proxy-user:proxy-secret',
      tls: true,
    });
    assert.equal(
      proxyCalls[0].options.maxResponseBytes,
      CROSS_STRAIT_SOURCE_CONTRACTS.japanMod.maxResponseBytes,
    );
    assert.equal(proxyCalls[0].options.method, 'GET');

    const japan = snapshot.sources.find((source: { id: string }) => source.id === 'japan-mod');
    assert.equal(japan?.transportStatus, 'fresh');
    assert.equal(japan?.requestCount, 2);
    assert.equal(japan?.transportPath, 'proxy');
    assert.equal(japan?.fallbackReason, 'HTTP_403');
    assert.deepEqual(japan?.errorCodes, []);
    assert.equal(
      CROSS_STRAIT_SOURCE_CONTRACTS.japanMod.fallbackPolicy,
      'direct_then_proxy_on_transport_or_empty_content',
    );
    assert.equal(CROSS_STRAIT_SOURCE_CONTRACTS.japanMod.maxDirectRequestsPerRun, 1);
    assert.equal(CROSS_STRAIT_SOURCE_CONTRACTS.japanMod.maxProxyRequestsPerRun, 1);
    assert.doesNotMatch(JSON.stringify(japan), /proxy-user|proxy-secret/);
  });

  it('retains last-good Japan MOD data when empty direct content and the proxy both fail', async () => {
    const previousSnapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn: crossStraitFixtureFetch(
        () => new Response(fixture('jmod-homepage.html')),
      ),
      now: Date.parse(retrievedAt),
      previousSnapshot: null,
      sleepFn: async () => {},
      proxyUrl: '',
    });
    const nextAt = '2026-07-25T11:30:00.000Z';
    const snapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn: crossStraitFixtureFetch(
        () => new Response('<html><body>Access denied</body></html>'),
      ),
      now: Date.parse(nextAt),
      previousSnapshot,
      sleepFn: async () => {},
      proxyUrl: 'https://proxy-user:proxy-secret@proxy.test:443',
      proxyRequestFn: async () => {
        throw Object.assign(
          new Error('Proxy CONNECT: HTTP/1.1 407 Proxy Authentication Required'),
          { status: 407 },
        );
      },
    });

    const japan = snapshot.sources.find((source: { id: string }) => source.id === 'japan-mod');
    assert.equal(japan?.transportStatus, 'error');
    assert.equal(japan?.requestCount, 2);
    assert.equal(japan?.transportPath, 'proxy');
    assert.equal(japan?.fallbackReason, 'JMOD_INDEX_EMPTY');
    assert.equal(japan?.proxyFailureReason, 'PROXY_AUTH_FAILED');
    assert.deepEqual(japan?.errorCodes, ['JMOD_INDEX_EMPTY', 'PROXY_AUTH_FAILED']);
    assert.equal(japan?.lastSuccessAt, retrievedAt);
    const previousJapan = previousSnapshot.sources.find(
      (source: { id: string }) => source.id === 'japan-mod',
    );
    assert.equal(
      japan?.unreviewedCandidateCount,
      previousJapan?.unreviewedCandidateCount,
    );
    const previousIndexPresence = previousSnapshot.observations
      .filter((row: { sourceId: string }) => row.sourceId === 'japan-mod')
      .map((row: { id: string; indexPresence?: string }) => [row.id, row.indexPresence]);
    const currentIndexPresence = snapshot.observations
      .filter((row: { sourceId: string }) => row.sourceId === 'japan-mod')
      .map((row: { id: string; indexPresence?: string }) => [row.id, row.indexPresence]);
    assert.deepEqual(
      currentIndexPresence,
      previousIndexPresence,
      'an empty direct index must not be published as confirmed document absence',
    );
  });

  it('retains last-good Japan MOD data and records both failures when the proxy also fails', async () => {
    const previousSnapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn: crossStraitFixtureFetch(
        () => new Response(fixture('jmod-homepage.html')),
      ),
      now: Date.parse(retrievedAt),
      previousSnapshot: null,
      sleepFn: async () => {},
      proxyUrl: '',
    });
    const nextAt = '2026-07-25T11:30:00.000Z';
    const snapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn: crossStraitFixtureFetch(
        () => new Response('Forbidden', { status: 403 }),
      ),
      now: Date.parse(nextAt),
      previousSnapshot,
      sleepFn: async () => {},
      proxyUrl: 'https://proxy-user:proxy-secret@proxy.test:443',
      proxyRequestFn: async () => {
        throw Object.assign(
          new Error('Proxy CONNECT: HTTP/1.1 407 Proxy Authentication Required'),
          { status: 407 },
        );
      },
    });

    const japan = snapshot.sources.find((source: { id: string }) => source.id === 'japan-mod');
    assert.equal(japan?.transportStatus, 'error');
    assert.equal(japan?.requestCount, 2);
    assert.equal(japan?.transportPath, 'proxy');
    assert.equal(japan?.fallbackReason, 'HTTP_403');
    assert.equal(japan?.proxyFailureReason, 'PROXY_AUTH_FAILED');
    assert.deepEqual(japan?.errorCodes, ['HTTP_403', 'PROXY_AUTH_FAILED']);
    assert.equal(japan?.lastSuccessAt, retrievedAt);
    const previousJapan = previousSnapshot.sources.find(
      (source: { id: string }) => source.id === 'japan-mod',
    );
    assert.equal(
      japan?.unreviewedCandidateCount,
      previousJapan?.unreviewedCandidateCount,
    );
    assert.equal(snapshot.status, 'degraded');
    const previousIndexPresence = previousSnapshot.observations
      .filter((row: { sourceId: string }) => row.sourceId === 'japan-mod')
      .map((row: { id: string; indexPresence?: string }) => [row.id, row.indexPresence]);
    const currentIndexPresence = snapshot.observations
      .filter((row: { sourceId: string }) => row.sourceId === 'japan-mod')
      .map((row: { id: string; indexPresence?: string }) => [row.id, row.indexPresence]);
    assert.deepEqual(
      currentIndexPresence,
      previousIndexPresence,
      'an unreadable index must not be published as confirmed document absence',
    );
  });

  it('keeps bounded proxy diagnostics when a generic failure follows the direct Japan MOD 403', async () => {
    const snapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn: crossStraitFixtureFetch(
        () => new Response('Forbidden', { status: 403 }),
      ),
      now: Date.parse(retrievedAt),
      previousSnapshot: null,
      sleepFn: async () => {},
      proxyUrl: 'https://proxy-user:proxy-secret@proxy.test:443',
      proxyRequestFn: async () => {
        throw Object.assign(
          new Error(
            `socket hang up\nProxy-Authorization: Basic cHJveHktc2VjcmV0\nvia https://proxy-user:proxy-secret@proxy.test ${'x'.repeat(500)}`,
          ),
          { code: 'ECONNRESET' },
        );
      },
    });

    const japan = snapshot.sources.find((source: { id: string }) => source.id === 'japan-mod');
    assert.equal(japan?.transportStatus, 'error');
    assert.equal(japan?.fallbackReason, 'HTTP_403');
    assert.equal(japan?.proxyFailureReason, 'SOURCE_ERROR');
    assert.deepEqual(japan?.errorCodes, ['HTTP_403', 'SOURCE_ERROR']);
    assert.deepEqual(japan?.proxyFailureDetail, {
      stage: 'request',
      httpStatus: null,
      contentType: null,
      bodyPrefix: null,
      errorCode: 'ECONNRESET',
      errorMessage: `socket hang up Proxy-Authorization: [redacted] via https://[redacted]@proxy.test ${'x'.repeat(500)}`
        .slice(0, 256),
    });
    assert.doesNotMatch(
      JSON.stringify(japan),
      /proxy-user|proxy-secret|cHJveHktc2VjcmV0/,
    );
  });

  it('keeps a proxy CONNECT 403 degraded when no control tunnel can corroborate it', async () => {
    const previousSnapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn: crossStraitFixtureFetch(
        () => new Response(fixture('jmod-homepage.html')),
      ),
      now: Date.parse(retrievedAt),
      previousSnapshot: null,
      sleepFn: async () => {},
      proxyUrl: '',
    });
    const snapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn: crossStraitFixtureFetch(
        () => new Response('Forbidden', { status: 403 }),
      ),
      now: Date.parse('2026-07-25T11:30:00.000Z'),
      previousSnapshot,
      sleepFn: async () => {},
      proxyUrl: 'https://proxy-user:proxy-secret@proxy.test:443',
      proxyRequestFn: async () => {
        throw Object.assign(
          new Error('Proxy CONNECT: HTTP/1.1 403 Forbidden'),
          { status: 403 },
        );
      },
    });

    const japan = snapshot.sources.find((source: { id: string }) => source.id === 'japan-mod');
    assert.equal(japan?.transportStatus, 'error');
    assert.equal(japan?.blockedReason, undefined);
    assert.equal(japan?.fallbackReason, 'HTTP_403');
    assert.equal(japan?.proxyFailureReason, 'PROXY_CONNECT_FORBIDDEN');
    // No probe is injected here, so the production control tunnel runs against
    // the unroutable test proxy and cannot corroborate the refusal.
    assert.equal(japan?.proxyControlProbe, 'unreachable');
    assert.deepEqual(japan?.errorCodes, ['HTTP_403', 'PROXY_CONNECT_FORBIDDEN']);
    assert.equal(snapshot.status, 'degraded');
    assert.deepEqual(japan?.proxyFailureDetail, {
      stage: 'connect',
      httpStatus: 403,
      contentType: null,
      bodyPrefix: null,
      errorCode: null,
      errorMessage: 'Proxy CONNECT: HTTP/1.1 403 Forbidden',
    });
    assert.equal(japan?.lastSuccessAt, retrievedAt);
    assert.equal(
      japan?.unreviewedCandidateCount,
      previousSnapshot.sources.find((source: { id: string }) => source.id === 'japan-mod')
        ?.unreviewedCandidateCount,
    );
    assert.deepEqual(
      withoutContentFreshness(snapshot.observations.filter((row: { sourceId: string }) => row.sourceId === 'japan-mod')),
      withoutContentFreshness(previousSnapshot.observations.filter(
        (row: { sourceId: string }) => row.sourceId === 'japan-mod',
      )),
    );
  });

  it('classifies a proxy CONNECT 403 as a target block once a control tunnel proves the proxy healthy', async () => {
    const probedHosts: string[] = [];
    const snapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn: crossStraitFixtureFetch(
        () => new Response('Forbidden', { status: 403 }),
      ),
      now: Date.parse(retrievedAt),
      previousSnapshot: null,
      sleepFn: async () => {},
      proxyUrl: 'https://proxy-user:proxy-secret@proxy.test:443',
      proxyRequestFn: async () => {
        throw Object.assign(
          new Error('Proxy CONNECT: HTTP/1.1 403 Forbidden'),
          { status: 403 },
        );
      },
      proxyConnectProbeFn: async (host: string) => {
        probedHosts.push(host);
      },
    });

    const japan = snapshot.sources.find((source: { id: string }) => source.id === 'japan-mod');
    assert.equal(japan?.transportStatus, 'error');
    assert.equal(japan?.blockedReason, 'PROXY_TARGET_FORBIDDEN');
    assert.equal(japan?.fallbackReason, 'HTTP_403');
    assert.equal(japan?.proxyFailureReason, 'PROXY_CONNECT_FORBIDDEN');
    assert.equal(japan?.proxyControlProbe, 'reachable');
    assert.deepEqual(japan?.errorCodes, ['HTTP_403', 'PROXY_CONNECT_FORBIDDEN']);
    // The control tunnel must never be opened to the blocked source itself —
    // that would prove nothing about the proxy's willingness to tunnel.
    assert.deepEqual(probedHosts, [CROSS_STRAIT_SOURCE_CONTRACTS.japanMod.proxyControlProbeHost]);
    assert.ok(!probedHosts.some((host) => host.includes('mod.go.jp')));
    // Source-facing requests stay within the documented two-leg budget; the
    // control tunnel is transport telemetry, not a Japan MOD request.
    assert.equal(japan?.requestCount, 2);
    assert.equal(japan?.lastSuccessAt, null);
    // A failing source must still date its own attempt. The per-source Redis key
    // publishes this object alone, so without lastAttemptAt an errored record is
    // identical whether the seeder ran seconds ago or died days ago — the exact
    // ambiguity that made the 2026-08-26 japan-mod proxy outage unreadable from
    // stored state (it took Railway logs to establish the seeder was still live).
    assert.equal(
      japan?.lastAttemptAt,
      snapshot.generatedAt,
      'a failing run must stamp lastAttemptAt with this run time',
    );
    assert.notEqual(japan?.lastAttemptAt, japan?.lastSuccessAt);
  });

  it('uses the configured proxy tunnel for the Japan MOD control probe', async () => {
    const connectCalls: Array<{
      host: string;
      proxyConfig: Record<string, unknown>;
      options: Record<string, unknown>;
    }> = [];
    let destroyCalls = 0;
    const snapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn: crossStraitFixtureFetch(
        () => new Response('Forbidden', { status: 403 }),
      ),
      now: Date.parse(retrievedAt),
      previousSnapshot: null,
      sleepFn: async () => {},
      proxyUrl: 'https://proxy-user:proxy-secret@proxy.test:443',
      proxyRequestFn: async () => {
        throw Object.assign(
          new Error('Proxy CONNECT: HTTP/1.1 403 Forbidden'),
          { status: 403 },
        );
      },
      proxyConnectFn: async (host, proxyConfig, options) => {
        connectCalls.push({ host, proxyConfig, options });
        return {
          destroy() {
            destroyCalls += 1;
          },
        };
      },
    });

    const japan = snapshot.sources.find((source: { id: string }) => source.id === 'japan-mod');
    assert.equal(japan?.blockedReason, 'PROXY_TARGET_FORBIDDEN');
    assert.equal(japan?.proxyControlProbe, 'reachable');
    assert.deepEqual(connectCalls, [{
      host: CROSS_STRAIT_SOURCE_CONTRACTS.japanMod.proxyControlProbeHost,
      proxyConfig: {
        host: 'proxy.test',
        port: 443,
        auth: 'proxy-user:proxy-secret',
        tls: true,
      },
      options: { timeoutMs: 20_000 },
    }]);
    assert.equal(destroyCalls, 1);
  });

  it('keeps a proxy CONNECT 403 degraded when the control tunnel is also refused', async () => {
    const snapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn: crossStraitFixtureFetch(
        () => new Response('Forbidden', { status: 403 }),
      ),
      now: Date.parse(retrievedAt),
      previousSnapshot: null,
      sleepFn: async () => {},
      proxyUrl: 'https://proxy-user:proxy-secret@proxy.test:443',
      proxyRequestFn: async () => {
        throw Object.assign(
          new Error('Proxy CONNECT: HTTP/1.1 403 Forbidden'),
          { status: 403 },
        );
      },
      proxyConnectProbeFn: async () => {
        throw Object.assign(
          new Error('Proxy CONNECT: HTTP/1.1 403 Forbidden'),
          { status: 403 },
        );
      },
    });

    const japan = snapshot.sources.find((source: { id: string }) => source.id === 'japan-mod');
    assert.equal(japan?.transportStatus, 'error');
    assert.equal(
      japan?.blockedReason,
      undefined,
      'a proxy-wide CONNECT refusal must stay operator-visible, not read as an upstream block',
    );
    assert.equal(japan?.proxyControlProbe, 'unreachable');
    assert.equal(snapshot.status, 'degraded');
  });

  it('never lets a misbehaving control probe take down the whole cross-Strait run', async () => {
    // The probe runs inside the proxy catch block and the caller awaits the
    // Japan outcome unguarded, so a probe that throws synchronously or returns
    // a non-thenable would reject the entire snapshot -- killing the healthy
    // Taiwan MND feed because a diagnostic misbehaved. Degrade, never propagate.
    for (const badProbe of [
      () => { throw new Error('probe exploded'); },
      () => 'not a promise',
      () => null,
    ] as const) {
      const snapshot = await fetchCrossStraitActivitySnapshot({
        fetchFn: crossStraitFixtureFetch(
          () => new Response('Forbidden', { status: 403 }),
        ),
        now: Date.parse(retrievedAt),
        previousSnapshot: null,
        sleepFn: async () => {},
        proxyUrl: 'https://proxy-user:proxy-secret@proxy.test:443',
        proxyRequestFn: async () => {
          throw Object.assign(
            new Error('Proxy CONNECT: HTTP/1.1 403 Forbidden'),
            { status: 403 },
          );
        },
        proxyConnectProbeFn: badProbe as unknown as (host: string) => Promise<void>,
      });

      const japan = snapshot.sources.find((source: { id: string }) => source.id === 'japan-mod');
      assert.equal(japan?.transportStatus, 'error');
      assert.equal(japan?.proxyControlProbe, 'unreachable');
      assert.equal(japan?.blockedReason, undefined);
      // The rest of the run still published -- the Taiwan MND leg is untouched
      // by a Japan-side diagnostic and its observations must survive.
      assert.ok(
        snapshot.observations.some((row: { sourceId: string }) => row.sourceId === 'taiwan-mnd'),
      );
    }
  });

  it('never opens a control tunnel for a proxy failure that is not a CONNECT refusal', async () => {
    for (const proxyError of [
      Object.assign(new Error('Proxy CONNECT: HTTP/1.1 407 Proxy Authentication Required'), { status: 407 }),
      Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
    ]) {
      let probeCalls = 0;
      const snapshot = await fetchCrossStraitActivitySnapshot({
        fetchFn: crossStraitFixtureFetch(
          () => new Response('Forbidden', { status: 403 }),
        ),
        now: Date.parse(retrievedAt),
        previousSnapshot: null,
        sleepFn: async () => {},
        proxyUrl: 'https://proxy-user:proxy-secret@proxy.test:443',
        proxyRequestFn: async () => { throw proxyError; },
        proxyConnectProbeFn: async () => { probeCalls += 1; },
      });

      const japan = snapshot.sources.find((source: { id: string }) => source.id === 'japan-mod');
      assert.equal(probeCalls, 0);
      assert.equal(japan?.blockedReason, undefined);
      assert.equal(japan?.proxyControlProbe, undefined);
    }
  });

  it('never promotes a control-verified CONNECT refusal to blocked without a direct 403', async () => {
    for (const [directResult, fallbackReason] of [
      [() => { throw new Error('network reset'); }, 'SOURCE_ERROR'],
      [() => new Response('Unavailable', { status: 500 }), 'HTTP_500'],
    ] as const) {
      const snapshot = await fetchCrossStraitActivitySnapshot({
        fetchFn: crossStraitFixtureFetch(directResult),
        now: Date.parse(retrievedAt),
        previousSnapshot: null,
        sleepFn: async () => {},
        proxyUrl: 'https://proxy-user:proxy-secret@proxy.test:443',
        proxyRequestFn: async () => {
          throw Object.assign(
            new Error('Proxy CONNECT: HTTP/1.1 403 Forbidden'),
            { status: 403 },
          );
        },
        proxyConnectProbeFn: async () => {},
      });

      const japan = snapshot.sources.find((source: { id: string }) => source.id === 'japan-mod');
      assert.equal(japan?.fallbackReason, fallbackReason);
      assert.equal(japan?.proxyControlProbe, 'reachable');
      assert.equal(
        japan?.blockedReason,
        undefined,
        'only a direct HTTP 403 evidences a source-side refusal on the direct leg',
      );
    }
  });

  it('retains reviewed Japan MOD rows when direct and proxy paths receive the Cloudflare challenge', async () => {
    const responseBody = [
      '<!DOCTYPE html><html lang="en-US"><head><title>Just a moment...</title>',
      '<meta name="robots" content="noindex,nofollow">',
      'Proxy-Authorization: Basic cHJveHktdXNlcjpwcm94eS1zZWNyZXQ=',
      'via https://proxy-user:proxy-secret@proxy.test',
      '</head></html>',
    ].join('');
    const previousSnapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn: crossStraitFixtureFetch(
        () => new Response(fixture('jmod-homepage.html')),
      ),
      now: Date.parse(retrievedAt),
      previousSnapshot: null,
      sleepFn: async () => {},
      proxyUrl: '',
    });
    const nextAt = '2026-07-25T11:30:00.000Z';
    const fetchBlockedSnapshot = (
      now: string,
      priorSnapshot: typeof previousSnapshot | null,
    ) => fetchCrossStraitActivitySnapshot({
      fetchFn: crossStraitFixtureFetch(
        () => new Response('Forbidden', { status: 403 }),
      ),
      now: Date.parse(now),
      previousSnapshot: priorSnapshot,
      sleepFn: async () => {},
      proxyUrl: 'https://proxy-user:proxy-secret@proxy.test:443',
      proxyRequestFn: async () => ({
        buffer: Buffer.from(responseBody),
        status: 403,
        contentType: 'text/html; charset=UTF-8',
      }),
    });
    const firstRunSnapshot = await fetchBlockedSnapshot(retrievedAt, null);
    const firstRunJapan = firstRunSnapshot.sources.find(
      (source: { id: string }) => source.id === 'japan-mod',
    );
    assert.equal(firstRunJapan?.lastSuccessAt, null);
    assert.ok(
      firstRunSnapshot.observations
        .filter((row: { sourceId: string }) => row.sourceId === 'japan-mod')
        .every((row: { indexPresence?: string }) => row.indexPresence === 'unknown'),
      'a first-run source failure must stay explicitly unknown',
    );
    const snapshot = await fetchBlockedSnapshot(nextAt, previousSnapshot);

    const japan = snapshot.sources.find((source: { id: string }) => source.id === 'japan-mod');
    assert.equal(japan?.transportStatus, 'error');
    assert.equal(japan?.blockedReason, 'HTTP_403');
    assert.equal(japan?.fallbackReason, 'HTTP_403');
    assert.equal(japan?.proxyFailureReason, 'HTTP_403');
    assert.equal(japan?.requestCount, 2);
    assert.equal(japan?.lastSuccessAt, retrievedAt);
    assert.deepEqual(japan?.errorCodes, ['HTTP_403']);
    // Candidates stay pinned to the retained lastSuccessAt they were discovered
    // by. A blocked run neither discovers a new one nor re-dates an old one, so
    // a retained candidate can never be mistaken for evidence of a fresh fetch.
    const previousJapanSource = previousSnapshot.sources
      .find((source: { id: string }) => source.id === 'japan-mod');
    assert.equal(previousJapanSource?.candidates?.length, 9);
    assert.deepEqual(japan?.candidates, previousJapanSource?.candidates);
    assert.equal(japan?.transportMode, 'japanese_homepage_candidate_discovery');
    assert.deepEqual(japan?.proxyFailureDetail, {
      stage: 'response',
      httpStatus: 403,
      contentType: 'text/html; charset=UTF-8',
      bodyPrefix: [
        '<!DOCTYPE html><html lang="en-US"><head><title>Just a moment...</title>',
        '<meta name="robots" content="noindex,nofollow">',
        'Proxy-Authorization: [redacted]',
      ].join(''),
      errorCode: null,
      errorMessage: 'HTTP_403',
    });
    const retainedJapanRows = snapshot.observations
      .filter((row: { sourceId: string }) => row.sourceId === 'japan-mod');
    assert.equal(retainedJapanRows.length, REVIEWED_JAPAN_MOD_OBSERVATIONS.length);
    const previousIndexPresence = previousSnapshot.observations
      .filter((row: { sourceId: string }) => row.sourceId === 'japan-mod')
      .map((row: { id: string; indexPresence?: string }) => [row.id, row.indexPresence]);
    const currentIndexPresence = retainedJapanRows
      .map((row: { id: string; indexPresence?: string }) => [row.id, row.indexPresence]);
    assert.deepEqual(
      currentIndexPresence,
      previousIndexPresence,
      'a blocked transport must retain prior index presence without refreshing success',
    );
    assert.doesNotMatch(JSON.stringify(japan), /proxy-user|proxy-secret/);
    assert.doesNotMatch(JSON.stringify(japan), /cHJveHktdXNlcjpwcm94eS1zZWNyZXQ=/);
  });

  it('recovers Japan MOD through the Japanese homepage and ties candidates to that fetch', async () => {
    const requested: string[] = [];
    const snapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn: japanMinistryFetch(requested),
      now: Date.parse(retrievedAt),
      previousSnapshot: null,
      sleepFn: async () => {},
      proxyUrl: '',
    });

    const japan = snapshot.sources.find((source: { id: string }) => source.id === 'japan-mod');
    assert.equal(japan?.transportStatus, 'fresh');
    assert.equal(japan?.transportPath, 'direct');
    assert.equal(japan?.transportMode, 'japanese_homepage_candidate_discovery');
    assert.equal(japan?.requestCount, 1);
    assert.equal(japan?.lastSuccessAt, retrievedAt);
    assert.equal(japan?.unreviewedCandidateCount, 9);

    const discoveryRequests = requested.filter((url) => url === 'https://www.mod.go.jp/js/');
    assert.equal(discoveryRequests.length, 1, 'discovery spends exactly one source request');
    assert.equal(
      requested.includes(CROSS_STRAIT_SOURCE_CONTRACTS.japanMod.indexUrl),
      true,
    );

    // The candidate an operator reviews must carry the publisher's own date,
    // title, and canonical URL, so an admitted row can be traced to this fetch.
    assert.deepEqual(
      japan?.candidates?.find(
        (row: { documentId: string }) => row.documentId === 'p20260730_01',
      ),
      {
        sourceUrl: 'https://www.mod.go.jp/js/pdf/2026/p20260730_01.pdf',
        documentId: 'p20260730_01',
        publicationDay: '2026-07-30',
        title: '中国海軍艦艇の動向について（レンハイ、ジャンカイⅡ／沖縄本島－宮古島間北西進）',
      },
    );
    assert.equal(isCrossStraitActivitySnapshot(snapshot), true);
  });

  it('enforces finite source-health and index refinement contracts at the client boundary', async () => {
    const snapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn: japanMinistryFetch([]),
      now: Date.parse(retrievedAt),
      previousSnapshot: null,
      sleepFn: async () => {},
      proxyUrl: '',
    });
    assert.equal(isCrossStraitActivitySnapshot(snapshot), true);

    const invalidTransport = structuredClone(snapshot) as unknown as {
      sources: Array<{ id: string; transportMode?: unknown }>;
    };
    const invalidTransportSource = invalidTransport.sources.find(
      (source: { id: string }) => source.id === 'japan-mod',
    );
    assert.ok(invalidTransportSource);
    invalidTransportSource.transportMode = 'arbitrary-mode';
    assert.equal(isCrossStraitActivitySnapshot(invalidTransport), false);

    const invalidCompanion = structuredClone(snapshot) as unknown as {
      sources: Array<{ id: string; companionResolution?: unknown }>;
    };
    const invalidCompanionSource = invalidCompanion.sources.find(
      (source: { id: string }) => source.id === 'japan-mod',
    );
    assert.ok(invalidCompanionSource);
    invalidCompanionSource.companionResolution = 'arbitrary-resolution';
    assert.equal(isCrossStraitActivitySnapshot(invalidCompanion), false);

    const invalidCoverage = structuredClone(snapshot) as unknown as {
      observations: Array<{ sourceId: string; indexCoverage?: unknown }>;
    };
    const invalidCoverageRow = invalidCoverage.observations.find(
      (row: { sourceId: string }) => row.sourceId === 'japan-mod',
    );
    assert.ok(invalidCoverageRow);
    invalidCoverageRow.indexCoverage = 'arbitrary-coverage';
    assert.equal(isCrossStraitActivitySnapshot(invalidCoverage), false);
  });

  it('keeps the run inside its request budget and never downloads a linked PDF', async () => {
    const requested: string[] = [];
    await fetchCrossStraitActivitySnapshot({
      fetchFn: japanMinistryFetch(requested),
      now: Date.parse(retrievedAt),
      previousSnapshot: null,
      sleepFn: async () => {},
      proxyUrl: '',
    });

    const japanRequests = requested.filter((url) => url.includes('mod.go.jp'));
    // Discovery now reads a page whose every news row links a PDF; the budget is
    // what keeps that from turning into a runtime document fetcher.
    assert.equal(
      japanRequests.some((url) => url.endsWith('.pdf')),
      false,
      'no linked PDF may be fetched at runtime',
    );
    assert.equal(
      japanRequests.filter((url) => url === CROSS_STRAIT_SOURCE_CONTRACTS.japanMod.indexUrl).length,
      1,
    );
    assert.ok(
      japanRequests.length
        <= CROSS_STRAIT_SOURCE_CONTRACTS.japanMod.maxRequestsPerRun
          + CROSS_STRAIT_SOURCE_CONTRACTS.japanMod.maxShadowIndexProbesPerRun,
    );
  });

  it('never surfaces an English-series document URL for a Japanese release', () => {
    // #5904 proposed deriving the English companion by inserting `e` before
    // `.pdf`. Measured on 2026-08-01 the English series carries its own counter:
    // p20260730_01e.pdf is a Russian-aircraft release while the Japanese
    // p20260730_01.pdf is a Chinese-Navy one, and the real counterpart is
    // p20260730_03e.pdf. Discovery must therefore never emit an English URL,
    // even when the publisher links one on the same page.
    const rows = parseJapanModIndex(`
      <ul class="list-news">
        <li><a href="/js/pdf/2026/p20260730_01.pdf">
          <time datetime="2026-07-30">2026年07月30日</time>
          <h5>中国海軍艦艇の動向について</h5></a></li>
        <li><a href="/js/pdf/2026/p20260730_01e.pdf">
          <time datetime="2026-07-30">2026年07月30日</time>
          <h5>Event Summary/Russian Military Activities</h5></a></li>
        <li><a href="/js/pdf/2026/p20260730_03e.pdf">
          <time datetime="2026-07-30">2026年07月30日</time>
          <h5>Event Summary/Chinese Military Activities</h5></a></li>
        <li><a href="/js/pdf/2023/OB.pdf">退職された皆様へ</a></li>
      </ul>
    `);

    assert.deepEqual(rows.map((row) => row.sourceUrl), [
      'https://www.mod.go.jp/js/pdf/2026/p20260730_01.pdf',
    ]);
    assert.doesNotMatch(JSON.stringify(rows), /_\d{2}e\.pdf/);
    assert.equal(
      CROSS_STRAIT_SOURCE_CONTRACTS.japanMod.companionResolution,
      'english_index_blocked_no_derivable_companion',
    );
  });

  it('reports a reviewed English document as uncovered rather than withdrawn', async () => {
    const snapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn: japanMinistryFetch([]),
      now: Date.parse(retrievedAt),
      previousSnapshot: null,
      sleepFn: async () => {},
      proxyUrl: '',
    });

    const japanRows = snapshot.observations
      .filter((row: { sourceId: string }) => row.sourceId === 'japan-mod');
    assert.equal(japanRows.length, REVIEWED_JAPAN_MOD_OBSERVATIONS.length);
    // The Japanese homepage lists only the Japanese release series, so it is no
    // evidence at all about a reviewed English document. The schema-v1 wire
    // field stays in the old enum; the refinement carries the coverage fact.
    assert.ok(
      japanRows.every(
        (row: { indexPresence?: string; indexCoverage?: string }) => (
          row.indexPresence === 'unknown'
          && row.indexCoverage === 'not_covered_by_current_index'
        ),
      ),
    );
    assert.equal(
      isCrossStraitActivitySnapshot(snapshot),
      true,
      'schema-v1 clients must accept the refined coverage field without the new enum value',
    );

  });

  it('records the blocked English index as a daily diagnostic that cannot move source state', async () => {
    const requested: string[] = [];
    const shadowUrl = CROSS_STRAIT_SOURCE_CONTRACTS.japanMod.shadowIndexUrl;
    const first = await fetchCrossStraitActivitySnapshot({
      fetchFn: japanMinistryFetch(requested),
      now: Date.parse(retrievedAt),
      previousSnapshot: null,
      sleepFn: async () => {},
      proxyUrl: '',
    });

    const firstJapan = first.sources.find((source: { id: string }) => source.id === 'japan-mod');
    assert.deepEqual(firstJapan?.shadowIndexProbe, {
      url: shadowUrl,
      checkedAt: retrievedAt,
      status: 'blocked',
      httpStatus: 403,
      errorCode: 'HTTP_403',
    });
    assert.equal(requested.filter((url) => url === shadowUrl).length, 1);
    // The diagnostic must be invisible to every field that decides health.
    assert.equal(firstJapan?.transportStatus, 'fresh');
    assert.equal(firstJapan?.requestCount, 1, 'a diagnostic is not a source request');
    assert.deepEqual(firstJapan?.errorCodes, []);
    assert.equal(firstJapan?.blockedReason, undefined);
    assert.equal(firstJapan?.lastSuccessAt, retrievedAt);

    // Three hours later — inside the interval — the probe must not spend another
    // request, and must carry its previous result forward unchanged.
    const withinInterval: string[] = [];
    const second = await fetchCrossStraitActivitySnapshot({
      fetchFn: japanMinistryFetch(withinInterval),
      now: Date.parse(retrievedAt) + 3 * 60 * 60 * 1_000,
      previousSnapshot: first,
      sleepFn: async () => {},
      proxyUrl: '',
    });
    const secondJapan = second.sources.find((source: { id: string }) => source.id === 'japan-mod');
    assert.equal(withinInterval.filter((url) => url === shadowUrl).length, 0);
    assert.deepEqual(secondJapan?.shadowIndexProbe, firstJapan?.shadowIndexProbe);

    // Past the interval it runs again, and a reopened index is what an operator
    // needs to see to restore English provenance.
    const afterInterval: string[] = [];
    const reopenedAt = Date.parse(retrievedAt) + 25 * 60 * 60 * 1_000;
    const third = await fetchCrossStraitActivitySnapshot({
      fetchFn: async (input: string | URL | Request) => {
        const url = String(input);
        afterInterval.push(url);
        if (url === shadowUrl) return new Response(usableJapanEnglishIndex);
        return japanMinistryFetch([])(input);
      },
      now: reopenedAt,
      previousSnapshot: second,
      sleepFn: async () => {},
      proxyUrl: '',
    });
    const thirdJapan = third.sources.find((source: { id: string }) => source.id === 'japan-mod');
    assert.equal(afterInterval.filter((url) => url === shadowUrl).length, 1);
    assert.deepEqual(thirdJapan?.shadowIndexProbe, {
      url: shadowUrl,
      checkedAt: new Date(reopenedAt).toISOString(),
      status: 'reachable',
      httpStatus: 200,
      errorCode: null,
    });
  });

  it('records a non-200 successful HTTP response instead of calling the English index reachable', async () => {
    const shadowUrl = CROSS_STRAIT_SOURCE_CONTRACTS.japanMod.shadowIndexUrl;
    const baseFetch = japanMinistryFetch([]);
    const snapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn: async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input) === shadowUrl) {
          return new Response(usableJapanEnglishIndex, { status: 206 });
        }
        return baseFetch(input, init);
      },
      now: Date.parse(retrievedAt),
      previousSnapshot: null,
      sleepFn: async () => {},
      proxyUrl: '',
    });

    assert.deepEqual(
      snapshot.sources.find((source: { id: string }) => source.id === 'japan-mod')?.shadowIndexProbe,
      {
        url: shadowUrl,
        checkedAt: retrievedAt,
        status: 'error',
        httpStatus: 206,
        errorCode: 'JMOD_ENGLISH_INDEX_NON_200',
      },
    );
  });

  it('records an unusable 200 English-index body instead of calling it reachable', async () => {
    const shadowUrl = CROSS_STRAIT_SOURCE_CONTRACTS.japanMod.shadowIndexUrl;
    const baseFetch = japanMinistryFetch([]);
    const snapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn: async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input) === shadowUrl) {
          return new Response('<html><head><title>Relocated</title></head><body>no index</body></html>');
        }
        return baseFetch(input, init);
      },
      now: Date.parse(retrievedAt),
      previousSnapshot: null,
      sleepFn: async () => {},
      proxyUrl: '',
    });

    assert.deepEqual(
      snapshot.sources.find((source: { id: string }) => source.id === 'japan-mod')?.shadowIndexProbe,
      {
        url: shadowUrl,
        checkedAt: retrievedAt,
        status: 'error',
        httpStatus: 200,
        errorCode: 'JMOD_ENGLISH_INDEX_UNUSABLE',
      },
    );
  });

  it('keeps the English-index probe honest in both directions on unterminated markup', async () => {
    // `isUsableJapanEnglishIndex` shares scanHtmlAnchors with candidate
    // discovery, so the ancestor-close recovery reaches the probe too. Two
    // things must hold: the probe must now read a real English release the
    // publisher left unterminated (previously dropped, so reported unusable),
    // and it must still refuse a challenge page that carries the same
    // unterminated shape but no allowlisted `_NNe.pdf` — the file's claim that
    // this probe cannot report a false green depends on the second case.
    const shadowUrl = CROSS_STRAIT_SOURCE_CONTRACTS.japanMod.shadowIndexUrl;
    const probeFor = async (body: string) => {
      const baseFetch = japanMinistryFetch([]);
      const snapshot = await fetchCrossStraitActivitySnapshot({
        fetchFn: async (input: string | URL | Request, init?: RequestInit) => (
          String(input) === shadowUrl ? new Response(body) : baseFetch(input, init)
        ),
        now: Date.parse(retrievedAt),
        previousSnapshot: null,
        sleepFn: async () => {},
        proxyUrl: '',
      });
      return snapshot.sources
        .find((source: { id: string }) => source.id === 'japan-mod')?.shadowIndexProbe;
    };

    const usable = await probeFor(`
      <ul><li><a href="../pdf/2026/p20260724_05e.pdf">
        <h5>Chinese and Russian Military Activities</h5>
      </li></ul>
    `);
    assert.equal(usable?.status, 'reachable');
    assert.equal(usable?.errorCode, null);

    const challenge = await probeFor(`
      <ul><li><a href="/cdn-cgi/challenge-platform/verify">
        <h5>Just a moment...</h5>
      </li></ul>
    `);
    assert.equal(challenge?.status, 'error');
    assert.equal(challenge?.errorCode, 'JMOD_ENGLISH_INDEX_UNUSABLE');

    // A canonical English href whose only following end tag matches nothing
    // must not count either: the anchor is never bounded, so there is no body
    // to call usable. Reading a stray end tag as the bound would turn this into
    // the probe's first false green.
    const strayBound = await probeFor('<dl><dd><a href="../pdf/2026/p20260724_05e.pdf">challenge</bogus>');
    assert.equal(strayBound?.status, 'error');
    assert.equal(strayBound?.errorCode, 'JMOD_ENGLISH_INDEX_UNUSABLE');
  });

  it('never probes the English index on a failed run and never lets it fail a recovered one', async () => {
    const shadowUrl = CROSS_STRAIT_SOURCE_CONTRACTS.japanMod.shadowIndexUrl;
    const blockedRequests: string[] = [];
    const blocked = await fetchCrossStraitActivitySnapshot({
      fetchFn: async (input: string | URL | Request) => {
        const url = String(input);
        blockedRequests.push(url);
        if (url.includes('mod.go.jp')) return new Response('Forbidden', { status: 403 });
        if (/plaactlist/i.test(url)) return new Response(fixture('mnd-list.html'));
        return new Response(fixture('mnd-detail.html'));
      },
      now: Date.parse(retrievedAt),
      previousSnapshot: null,
      sleepFn: async () => {},
      proxyUrl: '',
    });
    const blockedJapan = blocked.sources.find((source: { id: string }) => source.id === 'japan-mod');
    // A run that could not reach the homepage has no budget to spend telling us
    // the already-known-blocked index is still blocked.
    assert.equal(blockedRequests.filter((url) => url === shadowUrl).length, 0);
    assert.equal(blockedJapan?.shadowIndexProbe, undefined);
    assert.equal(blockedJapan?.transportStatus, 'error');

    // Same rule for the other failure shape: a 200 that yields no allowlisted
    // release is a discovery failure, not a success the diagnostic may follow.
    const emptyRequests: string[] = [];
    const empty = await fetchCrossStraitActivitySnapshot({
      fetchFn: async (input: string | URL | Request) => {
        const url = String(input);
        emptyRequests.push(url);
        if (url.includes('mod.go.jp')) return new Response('<html><body>relocated</body></html>');
        if (/plaactlist/i.test(url)) return new Response(fixture('mnd-list.html'));
        return new Response(fixture('mnd-detail.html'));
      },
      now: Date.parse(retrievedAt),
      previousSnapshot: null,
      sleepFn: async () => {},
      proxyUrl: '',
    });
    const emptyJapan = empty.sources.find((source: { id: string }) => source.id === 'japan-mod');
    assert.deepEqual(emptyJapan?.errorCodes, ['JMOD_INDEX_EMPTY']);
    assert.equal(emptyRequests.filter((url) => url === shadowUrl).length, 0);
    assert.equal(emptyJapan?.shadowIndexProbe, undefined);

    // A failed run must not reset the interval gate: if it did, the daily
    // diagnostic would silently become a per-run request during an outage.
    const seeded = await fetchCrossStraitActivitySnapshot({
      fetchFn: japanMinistryFetch([]),
      now: Date.parse(retrievedAt),
      previousSnapshot: null,
      sleepFn: async () => {},
      proxyUrl: '',
    });
    const outage = await fetchCrossStraitActivitySnapshot({
      fetchFn: async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('mod.go.jp')) return new Response('Forbidden', { status: 403 });
        if (/plaactlist/i.test(url)) return new Response(fixture('mnd-list.html'));
        return new Response(fixture('mnd-detail.html'));
      },
      now: Date.parse(retrievedAt) + 3 * 60 * 60 * 1_000,
      previousSnapshot: seeded,
      sleepFn: async () => {},
      proxyUrl: '',
    });
    const outageJapan = outage.sources.find((source: { id: string }) => source.id === 'japan-mod');
    const seededJapan = seeded.sources.find((source: { id: string }) => source.id === 'japan-mod');
    assert.deepEqual(outageJapan?.shadowIndexProbe, seededJapan?.shadowIndexProbe);

    // A diagnostic that throws must not turn a recovered run back into a failure.
    const recovered = await fetchCrossStraitActivitySnapshot({
      fetchFn: async (input: string | URL | Request) => {
        const url = String(input);
        if (url === shadowUrl) throw new Error('probe exploded');
        return japanMinistryFetch([])(input);
      },
      now: Date.parse(retrievedAt),
      previousSnapshot: null,
      sleepFn: async () => {},
      proxyUrl: '',
    });
    const recoveredJapan = recovered.sources
      .find((source: { id: string }) => source.id === 'japan-mod');
    assert.equal(recoveredJapan?.transportStatus, 'fresh');
    assert.equal(recoveredJapan?.lastSuccessAt, retrievedAt);
    assert.deepEqual(recoveredJapan?.errorCodes, []);
    assert.equal(recoveredJapan?.shadowIndexProbe?.status, 'error');
  });

  it('retains the source-health cursor when an invalid MND tick rejects the archive', async () => {
    const firstAt = Date.parse(retrievedAt);
    const first = await fetchCrossStraitActivitySnapshot({
      fetchFn: async (input: string | URL | Request) => {
        const url = String(input);
        if (url === CROSS_STRAIT_SOURCE_CONTRACTS.japanMod.indexUrl) {
          return new Response(fixture('jmod-homepage.html'));
        }
        if (url.includes('mod.go.jp')) return new Response('Forbidden', { status: 403 });
        return new Response('<html><body>invalid MND list</body></html>');
      },
      now: firstAt,
      previousSnapshot: null,
      sleepFn: async () => {},
      proxyUrl: '',
    });
    const firstJapan = first.sources.find((source: { id: string }) => source.id === 'japan-mod');
    assert.equal(validateCrossStraitActivitySnapshot(first), false);
    assert.equal(firstJapan?.transportStatus, 'fresh');
    assert.ok((firstJapan?.candidates?.length ?? 0) > 0);
    assert.ok(firstJapan?.shadowIndexProbe);

    const readKeys: string[] = [];
    const second = await fetchCrossStraitActivitySeedSnapshot({
      readSnapshot: async (key: string) => {
        readKeys.push(key);
        return key === CROSS_STRAIT_ACTIVITY_KEY ? null : firstJapan;
      },
      fetchSnapshot: ({ previousSnapshot, previousSourceHealth }) => fetchCrossStraitActivitySnapshot({
        fetchFn: async (input: string | URL | Request) => {
          const url = String(input);
          if (url.includes('mod.go.jp')) return new Response('Forbidden', { status: 403 });
          return new Response('<html><body>invalid MND list</body></html>');
        },
        now: firstAt + 3 * 60 * 60 * 1_000,
        previousSnapshot,
        previousSourceHealth,
        sleepFn: async () => {},
        proxyUrl: '',
      }),
      writeHealth: async () => {},
    });
    assert.deepEqual(readKeys, [
      CROSS_STRAIT_ACTIVITY_KEY,
      CROSS_STRAIT_ACTIVITY_JAPAN_SOURCE_HEALTH_KEY,
    ]);
    const secondJapan = second.sources.find((source: { id: string }) => source.id === 'japan-mod');
    assert.equal(secondJapan?.transportStatus, 'error');
    assert.equal(secondJapan?.lastSuccessAt, firstJapan?.lastSuccessAt);
    assert.deepEqual(secondJapan?.candidates, firstJapan?.candidates);
    assert.equal(secondJapan?.unreviewedCandidateCount, firstJapan?.unreviewedCandidateCount);
    assert.deepEqual(secondJapan?.shadowIndexProbe, firstJapan?.shadowIndexProbe);
  });

  it('reports a successful empty MND list response and retains last-good observations', async () => {
    const retained = Array.from(
      { length: MND_REQUIRED_REPORTING_DAYS },
      (_, index) => mndObservationForDay(index + 1),
    );
    const previousSnapshot = buildCrossStraitActivitySnapshot({
      generatedAt: retrievedAt,
      previousSnapshot: null,
      mndOutcome: { ok: true, requestCount: 0, observations: retained },
      japanOutcome: { ok: true, requestCount: 0, availableDocumentUrls: [] },
    });
    const mndRequests: string[] = [];
    const snapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn: async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('mod.go.jp')) return new Response(fixture('jmod-homepage.html'));
        mndRequests.push(url);
        return new Response('<html><body>no activity rows</body></html>');
      },
      now: Date.parse('2026-09-02T08:00:00.000Z'),
      previousSnapshot,
      sleepFn: async () => {},
      proxyUrl: '',
    });
    const mnd = snapshot.sources.find((source: { id: string }) => source.id === 'taiwan-mnd');

    assert.equal(mnd?.transportStatus, 'error');
    assert.ok(mnd?.errorCodes.includes('MND_LIST_ROWS_MISSING'));
    assert.deepEqual(mnd.requestDiagnostics.filter(row => row.purpose === 'list')
      .map(({ elapsedMs, ...failure }) => failure), [{
      path: '/en/news/plaactlist', purpose: 'list', attempt: 1,
      stage: 'parse', httpStatus: 200, errorCode: 'MND_LIST_ROWS_MISSING',
    }]);
    assert.equal(mnd.lastSuccessAt, retrievedAt);
    assert.ok(mnd?.refreshErrorCodes.includes('MND_PUBLICATION_METADATA_MISSING'));
    assert.match(mndRequests[0] ?? '', /plaactlist/i);
    assert.equal(mndRequests.length, 1 + MND_REFRESH_DETAIL_REQUESTS_PER_RUN * 2);
    assert.equal(mnd?.requestCount, mndRequests.length);
    assert.equal(
      snapshot.observations.filter((row: { sourceId: string }) => row.sourceId === 'taiwan-mnd').length,
      MND_REQUIRED_REPORTING_DAYS,
    );
  });

  it('records empty MND backfill pages without retrying or stopping pagination', async () => {
    const requested: string[] = [];
    const snapshot = await fetchCrossStraitActivitySnapshot({
      now: Date.parse(retrievedAt), proxyUrl: '', sleepFn: async () => {},
      fetchFn: async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('mod.go.jp')) return new Response(fixture('jmod-homepage.html'));
        requested.push(url);
        return new Response('<html><body>no activity rows</body></html>');
      },
    });
    const mnd = snapshot.sources.find(source => source.id === 'taiwan-mnd');
    assert.equal(requested.length, MND_MAX_LIST_PAGES_PER_BACKFILL_RUN);
    assert.equal(new Set(requested).size, requested.length);
    assert.equal(mnd.requestCount, requested.length);
    assert.deepEqual(mnd.requestDiagnostics.map(row => row.path), requested.map(url => new URL(url).pathname));
    assert.ok(mnd.requestDiagnostics.every(row => row.purpose === 'list' && row.attempt === 1
      && row.stage === 'parse' && row.httpStatus === 200 && row.errorCode === 'MND_LIST_ROWS_MISSING'
      && Number.isInteger(row.elapsedMs) && row.elapsedMs >= 0));
    assert.equal(mnd.transportStatus, 'error');
    assert.equal(mnd.lastSuccessAt, null);
  });

  it('separates the three index-presence claims by whether the index covers the series', () => {
    const discovered = new Set(['https://www.mod.go.jp/js/pdf/2026/p20260730_01.pdf']);

    // Listed by the index we actually read.
    assert.equal(
      japanIndexPresence('https://www.mod.go.jp/js/pdf/2026/p20260730_01.pdf', discovered),
      'present',
    );
    // Same series, absent from the current page: the publisher aged it off, so
    // "not observed" is a real observation.
    assert.equal(
      japanIndexPresence('https://www.mod.go.jp/js/pdf/2026/p20260728_01.pdf', discovered),
      'not_observed_in_current_index',
    );
    // A different series entirely; this index never enumerates it.
    assert.equal(
      japanIndexPresence('https://www.mod.go.jp/js/pdf/2026/p20260724_05e.pdf', discovered),
      'unknown',
    );
    assert.equal(
      japanIndexCoverage('https://www.mod.go.jp/js/pdf/2026/p20260724_05e.pdf', discovered),
      'not_covered_by_current_index',
    );
    assert.equal(japanIndexPresence('not a url', discovered), 'unknown');
    assert.equal(japanIndexCoverage('not a url', discovered), 'not_covered_by_current_index');
  });

  it('does not classify mixed direct failures and proxy 403 as a two-path block', async () => {
    for (const [directResult, fallbackReason] of [
      [() => { throw new Error('network reset'); }, 'SOURCE_ERROR'],
      [() => { throw new Error('request timeout'); }, 'TIMEOUT'],
      [() => new Response('Unavailable', { status: 500 }), 'HTTP_500'],
    ] as const) {
      const snapshot = await fetchCrossStraitActivitySnapshot({
        fetchFn: crossStraitFixtureFetch(directResult),
        now: Date.parse(retrievedAt),
        previousSnapshot: null,
        sleepFn: async () => {},
        proxyUrl: 'https://proxy-user:proxy-secret@proxy.test:443',
        proxyRequestFn: async () => {
          throw Object.assign(
            new Error('Proxy CONNECT: HTTP/1.1 403 Forbidden'),
            { status: 403 },
          );
        },
      });

      const japan = snapshot.sources.find((source: { id: string }) => source.id === 'japan-mod');
      assert.equal(japan?.transportStatus, 'error');
      assert.equal(japan?.blockedReason, undefined);
      assert.equal(japan?.fallbackReason, fallbackReason);
      assert.equal(japan?.proxyFailureReason, 'PROXY_CONNECT_FORBIDDEN');
      assert.deepEqual(japan?.errorCodes, [fallbackReason, 'PROXY_CONNECT_FORBIDDEN']);
      assert.equal(snapshot.status, 'degraded');
    }
  });

  it('records an unusable proxy response without hiding the direct Japan MOD rejection', async () => {
    const snapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn: crossStraitFixtureFetch(
        () => new Response('Forbidden', { status: 403 }),
      ),
      now: Date.parse(retrievedAt),
      previousSnapshot: null,
      sleepFn: async () => {},
      proxyUrl: 'https://proxy-user:proxy-secret@proxy.test:443',
      proxyRequestFn: async () => ({
        buffer: Buffer.from('<html><title>Proxy access denied</title></html>'),
        status: 200,
        contentType: 'text/html',
      }),
    });

    const japan = snapshot.sources.find((source: { id: string }) => source.id === 'japan-mod');
    assert.equal(japan?.transportStatus, 'error');
    assert.equal(japan?.requestCount, 2);
    assert.equal(japan?.transportPath, 'proxy');
    assert.equal(japan?.fallbackReason, 'HTTP_403');
    assert.equal(japan?.proxyFailureReason, 'JMOD_INDEX_EMPTY');
    assert.deepEqual(japan?.errorCodes, ['HTTP_403', 'JMOD_INDEX_EMPTY']);
    assert.deepEqual(japan?.proxyFailureDetail, {
      stage: 'parse',
      httpStatus: 200,
      contentType: 'text/html',
      bodyPrefix: '<html><title>Proxy access denied</title></html>',
      errorCode: 'JMOD_INDEX_EMPTY',
      errorMessage: 'JMOD_INDEX_EMPTY',
    });
  });

  it('reports a malformed configured proxy as configuration failure', async () => {
    let proxyCalls = 0;
    const snapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn: crossStraitFixtureFetch(
        () => new Response('Forbidden', { status: 403 }),
      ),
      now: Date.parse(retrievedAt),
      previousSnapshot: null,
      sleepFn: async () => {},
      proxyUrl: 'not-a-proxy',
      proxyRequestFn: async () => {
        proxyCalls += 1;
        throw new Error('must not run');
      },
    });

    const japan = snapshot.sources.find((source: { id: string }) => source.id === 'japan-mod');
    assert.equal(proxyCalls, 0);
    assert.equal(japan?.transportStatus, 'error');
    assert.equal(japan?.requestCount, 2);
    assert.equal(japan?.transportPath, 'proxy');
    assert.equal(japan?.fallbackReason, 'HTTP_403');
    assert.equal(japan?.proxyFailureReason, 'PROXY_CONFIG_INVALID');
    assert.deepEqual(japan?.errorCodes, ['HTTP_403', 'PROXY_CONFIG_INVALID']);
  });

  it('falls back to the proxy for generic Japan MOD transport failures and timeouts', async () => {
    for (const [failureMessage, fallbackReason] of [
      ['network reset', 'SOURCE_ERROR'],
      ['request timeout', 'TIMEOUT'],
    ]) {
      let proxyCalls = 0;
      const snapshot = await fetchCrossStraitActivitySnapshot({
        fetchFn: crossStraitFixtureFetch(
          () => { throw new Error(failureMessage); },
        ),
        now: Date.parse(retrievedAt),
        previousSnapshot: null,
        sleepFn: async () => {},
        proxyUrl: 'https://proxy-user:proxy-secret@proxy.test:443',
        proxyRequestFn: async () => {
          proxyCalls += 1;
          return {
            buffer: Buffer.from(fixture('jmod-homepage.html')),
            status: 200,
            contentType: 'text/html',
          };
        },
      });
      const japan = snapshot.sources.find((source: { id: string }) => source.id === 'japan-mod');
      assert.equal(proxyCalls, 1);
      assert.equal(japan?.transportStatus, 'fresh');
      assert.equal(japan?.requestCount, 2);
      assert.equal(japan?.transportPath, 'proxy');
      assert.equal(japan?.fallbackReason, fallbackReason);
    }
  });

  it('rejects an oversized Japan MOD proxy response and preserves last-good state', async () => {
    const previousSnapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn: crossStraitFixtureFetch(
        () => new Response(fixture('jmod-homepage.html')),
      ),
      now: Date.parse(retrievedAt),
      previousSnapshot: null,
      sleepFn: async () => {},
      proxyUrl: '',
    });
    const snapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn: crossStraitFixtureFetch(
        () => new Response('Forbidden', { status: 403 }),
      ),
      now: Date.parse('2026-07-25T11:30:00.000Z'),
      previousSnapshot,
      sleepFn: async () => {},
      proxyUrl: 'https://proxy-user:proxy-secret@proxy.test:443',
      proxyRequestFn: async () => ({
        buffer: Buffer.alloc(CROSS_STRAIT_SOURCE_CONTRACTS.japanMod.maxResponseBytes + 1),
        status: 200,
        contentType: 'text/html',
      }),
    });

    const japan = snapshot.sources.find((source: { id: string }) => source.id === 'japan-mod');
    assert.equal(japan?.transportStatus, 'error');
    assert.equal(japan?.requestCount, 2);
    assert.equal(japan?.transportPath, 'proxy');
    assert.equal(japan?.fallbackReason, 'HTTP_403');
    assert.equal(japan?.proxyFailureReason, 'RESPONSE_TOO_LARGE');
    assert.deepEqual(japan?.errorCodes, ['HTTP_403', 'RESPONSE_TOO_LARGE']);
    assert.equal(japan?.lastSuccessAt, retrievedAt);
  });

  it('records a rejected Japan index request as a source transport failure', async () => {
    const snapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn: crossStraitFixtureFetch(
        () => { throw new Error('network reset'); },
      ),
      now: Date.parse(retrievedAt),
      previousSnapshot: null,
      sleepFn: async () => {},
      proxyUrl: '',
    });
    const japan = snapshot.sources.find((source: { id: string }) => source.id === 'japan-mod');

    assert.equal(japan?.transportStatus, 'error');
    assert.deepEqual(japan?.errorCodes, ['SOURCE_ERROR']);
    assert.equal(japan?.requestCount, 1);
  });

  it('keeps MND outbound work inside its monotonically checked persistence-safe budget', async () => {
    let clock = 0;
    const calls: string[] = [];
    const fetchFn = async (input: string | URL | Request) => {
      calls.push(String(input));
      clock += 20_000;
      if (String(input).includes('mod.go.jp')) return new Response(fixture('jmod-homepage.html'));
      return new Response(fixture('mnd-list.html'));
    };
    const snapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn,
      previousSnapshot: null,
      now: Date.parse(retrievedAt),
      nowFn: () => clock,
      sleepFn: async (ms) => { clock += ms; },
    });
    const mndCalls = calls.filter((url) => url.includes('mnd.gov.tw'));
    assert.ok(mndCalls.length < MND_MAX_LIST_PAGES_PER_BACKFILL_RUN + MND_MAX_DETAIL_REQUESTS_PER_RUN);
    assert.ok(clock <= MND_OUTBOUND_BUDGET_MS);
    assert.equal(snapshot.sources[0].requestCount, mndCalls.length);
  });

  it('uses remaining time for required details after slow list discovery', async () => {
    const correctionDetails = new Map([21, 22, 23].map((day) => [
      `https://www.mnd.gov.tw/en/News/PLAAct/${99_000 + day}`,
      fixture('mnd-detail.html')
        .replace('2026.07.25', `2026.07.${day}`)
        .replace(
          '6 a.m. Jul. 24 (Fri.) to 6 a.m. Jul. 25 (Sat.) (UTC+8)',
          `6 a.m. Jul. ${day - 1} to 6 a.m. Jul. ${day} (UTC+8)`,
        ),
    ]));
    const previousSnapshot = buildCrossStraitActivitySnapshot({
      generatedAt: '2026-07-25T05:30:00.000Z',
      previousSnapshot: null,
      mndOutcome: {
        ok: true,
        requestCount: 0,
        observations: [...correctionDetails].map(([sourceUrl, html]) => parseTaiwanMndDetail(html, {
          sourceUrl,
          retrievedAt,
          expectedPublicationDay: `2026-07-${sourceUrl.slice(-2)}`,
        })),
      },
      japanOutcome: { ok: true, requestCount: 0, availableDocumentUrls: [] },
    });

    for (const [listDelayMs, expectedDetails] of [[14_000, 2], [16_000, 1]]) {
      let clock = 0;
      let listCalls = 0;
      const detailCalls: string[] = [];
      const snapshot = await fetchCrossStraitActivitySnapshot({
        now: Date.parse(retrievedAt),
        nowFn: () => clock,
        previousSnapshot,
        proxyUrl: '',
        sleepFn: async (ms) => { clock += ms; },
        fetchFn: async (input: string | URL | Request) => {
          const url = String(input);
          if (url.includes('mod.go.jp')) return new Response(fixture('jmod-homepage.html'));
          if (url.includes('plaactlist')) {
            listCalls += 1;
            clock += listDelayMs;
            return new Response(fixture('mnd-list.html'));
          }
          detailCalls.push(url);
          clock += 20_000;
          return new Response(correctionDetails.get(url) ?? fixture('mnd-detail.html'));
        },
      });
      const mnd = snapshot.sources.find((source: { id: string }) => source.id === 'taiwan-mnd');

      assert.equal(listCalls, MND_MAX_LIST_PAGES_PER_BACKFILL_RUN);
      assert.equal(detailCalls.length, expectedDetails);
      assert.ok(detailCalls.every((url) => !correctionDetails.has(url)));
      assert.ok(clock <= MND_OUTBOUND_BUDGET_MS);
      assert.equal(mnd?.requestCount, listCalls + detailCalls.length);
      assert.equal(mnd?.transportStatus, 'error');
      assert.equal(mnd?.lastSuccessAt, previousSnapshot.sources[0].lastSuccessAt);
      assert.ok(mnd?.errorCodes.includes('OUTBOUND_BUDGET_EXHAUSTED'));
    }
  });

  it('keeps incomplete current-list coverage hard when the outbound budget stops required work', async () => {
    let budgetCheck = 0;
    const list = mndListWithCount(MND_MAX_DETAIL_REQUESTS_PER_RUN);
    const fetchFn = async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('mod.go.jp')) return new Response(fixture('jmod-homepage.html'));
      if (url.includes('plaactlist')) return new Response(list);
      return new Response(fixture('mnd-detail.html'));
    };
    const snapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn,
      previousSnapshot: null,
      now: Date.parse(retrievedAt),
      nowFn: () => {
        budgetCheck += 1;
        return budgetCheck < 4 ? 0 : MND_OUTBOUND_BUDGET_MS;
      },
      sleepFn: async () => {},
    });
    const mnd = snapshot.sources.find((source: { id: string }) => source.id === 'taiwan-mnd');

    assert.equal(mnd?.transportStatus, 'error');
    assert.deepEqual(mnd?.errorCodes, ['OUTBOUND_BUDGET_EXHAUSTED', 'MND_CURRENT_LIST_INCOMPLETE']);
    assert.equal(
      snapshot.observations.filter((row: { sourceId: string }) => row.sourceId === 'taiwan-mnd').length,
      1,
    );
  });

  for (const failureMessage of ['request timeout', 'fetch failed']) {
  for (const failure of ['none', 'list', 'detail'] as const) {
    it(`uses MND proxy after ${failureMessage} (${failure}) and resets the route each run`, async () => {
      const direct: string[] = [];
      const proxied: string[] = [];
      const list = mndListWithCount(MND_MAX_DETAIL_REQUESTS_PER_RUN);
      const options = {
        now: Date.parse(retrievedAt), proxyUrl: '',
        mndProxyUrl: 'https://proxy-user:proxy-secret@proxy.test:443',
        sleepFn: async () => {},
        fetchFn: async (input: string | URL | Request) => {
          const url = String(input);
          if (url.includes('mod.go.jp')) return new Response(usableJapanEnglishIndex);
          direct.push(url);
          if (failure === 'list' || (failure === 'detail' && !url.includes('plaactlist'))) {
            throw new TypeError(failureMessage);
          }
          return new Response(url.includes('plaactlist') ? list : fixture('mnd-detail.html'));
        },
        proxyRequestFn: async (url: string, config, init) => {
          proxied.push(url);
          assert.equal(config.host, 'proxy.test');
          assert.equal(init.timeoutMs, 20_000);
          assert.equal(init.maxResponseBytes, CROSS_STRAIT_SOURCE_CONTRACTS.taiwanMnd.maxResponseBytes);
          assert.ok(init.signal instanceof AbortSignal);
          assert.match(init.headers['User-Agent'], /WorldMonitor/);
          return { status: 200, buffer: Buffer.from(url.includes('plaactlist') ? list : fixture('mnd-detail.html')) };
        },
      };
      for (let run = 0; run < 2; run += 1) {
        direct.length = 0;
        proxied.length = 0;
        const snapshot = await fetchCrossStraitActivitySnapshot(options);
        const mnd = snapshot.sources.find(source => source.id === 'taiwan-mnd');
        assert.equal(mnd.transportStatus, failure === 'detail' ? 'error' : 'fresh');
        assert.deepEqual(mnd.errorCodes, failure === 'detail' ? ['MND_CURRENT_LIST_INCOMPLETE'] : []);
        assert.equal(mnd.lastSuccessAt, failure === 'detail' ? null : retrievedAt);
        assert.equal(mnd.requestCount, direct.length + proxied.length);
        assert.equal(direct.length, failure === 'none' ? 21 : failure === 'list' ? 1 : 2);
        assert.equal(proxied.length, failure === 'none' ? 0 : failure === 'list' ? 21 : 19);
        assert.equal(direct[0], CROSS_STRAIT_SOURCE_CONTRACTS.taiwanMnd.listUrl);
        assert.ok([...direct, ...proxied].filter(url => !url.includes('plaactlist')).length <= MND_MAX_DETAIL_REQUESTS_PER_RUN);
        assert.equal(JSON.stringify(snapshot).includes('proxy-secret'), false);
        assert.equal(projectCrossStraitActivityBootstrap(snapshot).sources.some(source => 'requestDiagnostics' in source), false);
      }
    });
  }
  }

  it('uses direct retry when a preferred proxy later times out on an MND list page', async () => {
    const transports: string[] = [];
    const snapshot = await fetchCrossStraitActivitySnapshot({
      now: Date.parse(retrievedAt), proxyUrl: '', mndProxyUrl: 'https://proxy.test',
      sleepFn: async () => {},
      fetchFn: async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('mod.go.jp')) return new Response(usableJapanEnglishIndex);
        transports.push(`direct:${new URL(url).pathname}`);
        if (url === CROSS_STRAIT_SOURCE_CONTRACTS.taiwanMnd.listUrl) {
          throw new TypeError('fetch failed');
        }
        if (url.endsWith('/plaactlist/2')) return new Response(mndListWithCount(1, 90_100));
        return new Response(fixture('mnd-detail.html'));
      },
      proxyRequestFn: async (url: string) => {
        transports.push(`proxy:${new URL(url).pathname}`);
        if (url.endsWith('/plaactlist/2')) throw new Error('proxy timeout');
        return {
          status: 200,
          buffer: Buffer.from(url.includes('plaactlist')
            ? mndListWithCount(MND_MAX_DETAIL_REQUESTS_PER_RUN - 1)
            : fixture('mnd-detail.html')),
        };
      },
    });
    const mnd = snapshot.sources.find(source => source.id === 'taiwan-mnd');

    assert.deepEqual(transports.slice(0, 5), [
      'direct:/en/news/plaactlist',
      'proxy:/en/news/plaactlist',
      'proxy:/en/news/plaactlist/2',
      'direct:/en/news/plaactlist/2',
      'direct:/en/News/PLAAct/90000',
    ]);
    assert.equal(mnd.transportStatus, 'fresh');
    assert.equal(mnd.requestDiagnostics[1].recoveredVia, 'direct');
  });

  it('retries an MND list through the proxy when direct returns 200 with an empty body', async () => {
    // Production since 2026-12-23: MND answers Railway egress with HTTP 200 and
    // a zero-byte body, while the residential proxy receives the full list.
    const transports: string[] = [];
    const snapshot = await fetchCrossStraitActivitySnapshot({
      now: Date.parse(retrievedAt), proxyUrl: '', mndProxyUrl: 'https://proxy.test',
      sleepFn: async () => {},
      fetchFn: async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('mod.go.jp')) return new Response(usableJapanEnglishIndex);
        transports.push(`direct:${new URL(url).pathname}`);
        return new Response('', { status: 200 });
      },
      proxyRequestFn: async (url: string) => {
        transports.push(`proxy:${new URL(url).pathname}`);
        return { status: 200, buffer: Buffer.from(url.includes('plaactlist')
          ? mndListWithCount(1) : fixture('mnd-detail.html')) };
      },
    });
    const mnd = snapshot.sources.find(source => source.id === 'taiwan-mnd');

    assert.deepEqual(transports.slice(0, 2), ['direct:/en/news/plaactlist', 'proxy:/en/news/plaactlist']);
    assert.ok(transports.slice(2).every(row => row.startsWith('proxy:')));
    assert.ok(transports.includes('proxy:/en/News/PLAAct/90000'));
    assert.equal(mnd.transportStatus, 'fresh');
    assert.deepEqual(mnd.errorCodes, []);
    const { elapsedMs, ...listFailure } = mnd.requestDiagnostics[0];
    assert.deepEqual(listFailure, {
      path: '/en/news/plaactlist', purpose: 'list', attempt: 1,
      stage: 'parse', httpStatus: 200, errorCode: 'MND_LIST_ROWS_MISSING', recoveredVia: 'proxy',
    });
  });

  it('uses direct retry when a preferred proxy later times out on an MND detail', async () => {
    const transports: string[] = [];
    const secondDetailUrl = 'https://www.mnd.gov.tw/en/News/PLAAct/90001';
    const snapshot = await fetchCrossStraitActivitySnapshot({
      now: Date.parse(retrievedAt), proxyUrl: '', mndProxyUrl: 'https://proxy.test',
      sleepFn: async () => {},
      fetchFn: async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('mod.go.jp')) return new Response(usableJapanEnglishIndex);
        transports.push(`direct:${new URL(url).pathname}`);
        if (url.includes('plaactlist')) throw new Error('request timeout');
        return new Response(fixture('mnd-detail.html'));
      },
      proxyRequestFn: async (url: string) => {
        transports.push(`proxy:${new URL(url).pathname}`);
        if (url === secondDetailUrl) throw new Error('proxy timeout');
        return {
          status: 200,
          buffer: Buffer.from(url.includes('plaactlist')
            ? mndListWithCount(MND_MAX_DETAIL_REQUESTS_PER_RUN)
            : fixture('mnd-detail.html')),
        };
      },
    });
    const mnd = snapshot.sources.find(source => source.id === 'taiwan-mnd');

    assert.deepEqual(transports.slice(0, 6), [
      'direct:/en/news/plaactlist',
      'proxy:/en/news/plaactlist',
      'proxy:/en/News/PLAAct/90000',
      'proxy:/en/News/PLAAct/90001',
      'direct:/en/News/PLAAct/90001',
      'direct:/en/News/PLAAct/90002',
    ]);
    assert.equal(mnd.transportStatus, 'error');
    assert.deepEqual(mnd.errorCodes, ['MND_CURRENT_LIST_INCOMPLETE']);
    assert.equal(mnd.requestDiagnostics[1].recoveredVia, 'direct');
  });

  for (const mndProxyUrl of ['', 'not-a-proxy', 'proxy.test:99999:user:pass']) {
    it(`keeps bounded direct MND retries with proxy configuration ${JSON.stringify(mndProxyUrl)}`, async () => {
      let directCalls = 0;
      let proxyCalls = 0;
      const snapshot = await fetchCrossStraitActivitySnapshot({
        now: Date.parse(retrievedAt), proxyUrl: '', mndProxyUrl,
        sleepFn: async () => {},
        fetchFn: async (input: string | URL | Request) => {
          if (String(input).includes('mod.go.jp')) return new Response(usableJapanEnglishIndex);
          directCalls += 1;
          throw new Error('request timeout');
        },
        proxyRequestFn: async () => { proxyCalls += 1; throw new Error('must not proxy'); },
      });
      const mnd = snapshot.sources.find(source => source.id === 'taiwan-mnd');
      assert.equal(directCalls, 2);
      assert.equal(proxyCalls, 0);
      assert.equal(mnd.transportStatus, 'error');
      assert.equal(mnd.requestCount, 2);
    });
  }

  it('keeps MND on PROXY_URL rather than the Japan-specific proxy', async () => {
    process.env.PROXY_URL = 'https://mnd-proxy.test';
    const hosts: string[] = [];
    await fetchCrossStraitActivitySnapshot({
      now: Date.parse(retrievedAt), proxyUrl: 'https://japan-only.test',
      sleepFn: async () => {},
      fetchFn: async (input: string | URL | Request) => {
        if (String(input).includes('mod.go.jp')) return new Response(usableJapanEnglishIndex);
        throw new Error('request timeout');
      },
      proxyRequestFn: async (url, config) => {
        if (new URL(url).hostname === 'www.mnd.gov.tw') hosts.push(config.host);
        throw new Error('proxy timeout');
      },
    });
    assert.deepEqual(hosts, ['mnd-proxy.test']);
  });

  for (const mndListUrl of ['http://www.mnd.gov.tw/en/news/plaactlist', 'https://attacker.test/en/news/plaactlist']) {
    it(`rejects unsafe MND URL ${mndListUrl} before either transport`, async () => {
      let mndCalls = 0;
      const snapshot = await fetchCrossStraitActivitySnapshot({
        now: Date.parse(retrievedAt), proxyUrl: '', mndProxyUrl: 'https://proxy.test', mndListUrl,
        sleepFn: async () => {},
        fetchFn: async (input: string | URL | Request) => {
          if (String(input).includes('mod.go.jp')) return new Response(usableJapanEnglishIndex);
          mndCalls += 1;
          throw new Error('must not fetch');
        },
        proxyRequestFn: async () => { mndCalls += 1; throw new Error('must not proxy'); },
      });
      assert.equal(mndCalls, 0);
      assert.ok(snapshot.sources.find(source => source.id === 'taiwan-mnd').errorCodes.includes('UNSAFE_SOURCE_URL'));
    });
  }

  it('counts MND proxy backfill requests inside the existing 11-list-attempt cap', async () => {
    let listRequests = 0;
    let detailRequests = 0;
    const snapshot = await fetchCrossStraitActivitySnapshot({
      now: Date.parse(retrievedAt), proxyUrl: '', mndProxyUrl: 'https://proxy.test',
      sleepFn: async () => {},
      fetchFn: async (input: string | URL | Request) => {
        if (String(input).includes('mod.go.jp')) return new Response(usableJapanEnglishIndex);
        listRequests += 1;
        throw new Error('request timeout');
      },
      proxyRequestFn: async (url: string) => {
        if (url.includes('plaactlist')) listRequests += 1;
        else detailRequests += 1;
        return { status: 200, buffer: Buffer.from(url.includes('plaactlist')
          ? mndListWithCount(1) : fixture('mnd-detail.html')) };
      },
    });
    const mnd = snapshot.sources.find(source => source.id === 'taiwan-mnd');
    assert.equal(listRequests, MND_MAX_LIST_PAGES_PER_BACKFILL_RUN);
    assert.equal(detailRequests, 1);
    assert.equal(mnd.requestCount, listRequests + detailRequests);
    assert.equal(mnd.transportStatus, 'fresh');
    assert.equal(mnd.requestDiagnostics[0].recoveredVia, 'proxy');
  });

  it('does not select an empty MND proxy list as the preferred correction route', async () => {
    const previousSnapshot = buildCrossStraitActivitySnapshot({
      generatedAt: retrievedAt,
      mndOutcome: { ok: true, observations: [mndObservationForDay(1)] },
      japanOutcome: { ok: true, availableDocumentUrls: [] },
    });
    const direct: string[] = [];
    const proxied: string[] = [];
    const snapshot = await fetchCrossStraitActivitySnapshot({
      previousSnapshot, now: Date.parse(retrievedAt), proxyUrl: '', mndProxyUrl: 'https://proxy.test',
      sleepFn: async () => {},
      fetchFn: async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('mod.go.jp')) return new Response(usableJapanEnglishIndex);
        direct.push(url);
        if (url.includes('plaactlist')) throw new Error('request timeout');
        return new Response(fixture('mnd-detail.html'));
      },
      proxyRequestFn: async (url: string) => {
        proxied.push(url);
        return { status: 200, buffer: Buffer.from('<html>Unavailable</html>') };
      },
    });
    assert.ok(proxied.length > 0);
    assert.ok(proxied.every(url => url.includes('plaactlist')));
    assert.deepEqual(direct.slice(0, proxied.length), proxied);
    assert.ok(direct.some(url => url.endsWith('/86001')));
    const mnd = snapshot.sources.find(source => source.id === 'taiwan-mnd');
    assert.ok(mnd.errorCodes.includes('MND_LIST_ROWS_MISSING'));
    assert.ok(mnd.requestDiagnostics.every(row => row.recoveredVia === undefined));
  });

  for (const [failure, code, status] of [
    ['timeout', 'TIMEOUT'], ['metadata', 'MND_PUBLICATION_METADATA_MISSING'],
    ['redirect', 'HTTP_302', 302], ['oversized', 'RESPONSE_TOO_LARGE'],
    ['invalid', 'MND_PROXY_RESPONSE_INVALID'], ['invalid-status', 'MND_PROXY_RESPONSE_INVALID', 700],
    ['no-content-204', 'MND_PUBLICATION_METADATA_MISSING', 204],
    ['no-content-205', 'MND_PUBLICATION_METADATA_MISSING', 205],
  ] as const) {
    it(`rejects MND proxy ${failure} without selecting the invalid route or adding a third attempt`, async () => {
      const direct: string[] = [];
      const proxied: string[] = [];
      const firstUrl = 'https://www.mnd.gov.tw/en/News/PLAAct/90000';
      const snapshot = await fetchCrossStraitActivitySnapshot({
        now: Date.parse(retrievedAt), proxyUrl: '',
        mndProxyUrl: 'https://proxy-user:proxy-secret@proxy.test:443',
        sleepFn: async () => {},
        fetchFn: async (input: string | URL | Request) => {
          const url = String(input);
          if (url.includes('mod.go.jp')) return new Response(usableJapanEnglishIndex);
          direct.push(url);
          if (url === firstUrl) throw new Error('request timeout SECRET');
          return new Response(url.includes('plaactlist')
            ? mndListWithCount(MND_MAX_DETAIL_REQUESTS_PER_RUN) : fixture('mnd-detail.html'));
        },
        proxyRequestFn: async (url: string) => {
          proxied.push(url);
          if (failure === 'timeout') throw new Error('proxy timeout proxy-secret');
          let buffer: Buffer | string = Buffer.from(fixture('mnd-detail.html'));
          if (failure === 'invalid') buffer = 'not a buffer';
          else if (failure === 'metadata') buffer = Buffer.from(mndDetailWithoutPublicationMetadata());
          else if (failure === 'oversized') buffer = Buffer.alloc(CROSS_STRAIT_SOURCE_CONTRACTS.taiwanMnd.maxResponseBytes + 1);
          return {
            status: status ?? 200,
            location: 'https://attacker.test/SECRET',
            buffer,
          };
        },
      });
      const mnd = snapshot.sources.find(source => source.id === 'taiwan-mnd');
      assert.deepEqual(proxied, [firstUrl]);
      assert.equal(direct.filter(url => url === firstUrl).length, 1);
      assert.equal(mnd.requestCount, 21);
      assert.equal(mnd.transportStatus, 'error');
      assert.ok(mnd.errorCodes.includes(code), JSON.stringify(mnd.errorCodes));
      assert.equal(JSON.stringify(snapshot).includes('SECRET'), false);
      assert.equal(JSON.stringify(snapshot).includes('proxy-secret'), false);
    });
  }

  it('bounds MND proxy CONNECT and body together to one 20-second attempt', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.mock.method(AbortSignal, 'timeout', (ms: number) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException('request timeout', 'TimeoutError')), ms);
      return controller.signal;
    });
    let clock = 0;
    let connectSignal: AbortSignal | undefined;
    let proxyCalls = 0;
    let destroyed = 0;
    const body = new PassThrough();
    Object.assign(body, { headers: {}, statusCode: 200 });
    const connected = Promise.withResolvers<void>();
    const readingBody = Promise.withResolvers<void>();
    const result = fetchCrossStraitActivitySnapshot({
      now: Date.parse(retrievedAt), nowFn: () => clock, proxyUrl: '',
      mndProxyUrl: 'https://proxy.test', sleepFn: async () => {},
      fetchFn: async (input: string | URL | Request) => {
        if (String(input).includes('mod.go.jp')) return new Response(usableJapanEnglishIndex);
        throw new Error('request timeout');
      },
      proxyRequestFn: (url, config, options) => {
        proxyCalls += 1;
        return proxyFetch(url, config, {
          ...options,
          connectTunnel: async (_host, _config, { signal }) => {
            connectSignal = signal;
            connected.resolve();
            await new Promise(resolve => setTimeout(resolve, 19_000));
            return { socket: {}, destroy: () => { destroyed += 1; body.destroy(); } };
          },
          requestFn: (_options, onResponse) => Object.assign(new EventEmitter(), {
            end: () => { onResponse(body); readingBody.resolve(); },
          }),
        });
      },
    });
    await connected.promise;
    clock += 19_000;
    t.mock.timers.tick(19_000);
    await readingBody.promise;
    assert.equal(connectSignal?.aborted, false);
    clock += 1_000;
    t.mock.timers.tick(1_000);
    const snapshot = await result;
    assert.equal(connectSignal?.aborted, true);
    assert.equal(proxyCalls, 1);
    assert.equal(destroyed, 1);
    const mnd = snapshot.sources.find(source => source.id === 'taiwan-mnd');
    assert.equal(mnd.requestCount, 2);
    assert.equal(mnd.transportStatus, 'error');
    assert.deepEqual(mnd.errorCodes, ['TIMEOUT']);
    assert.equal(mnd.requestDiagnostics.at(-1).transport, 'proxy');
    assert.equal(clock, 20_000);
  });

  it('does not retry a buffered MND proxy body failure as a direct header failure', async () => {
    const direct: string[] = [];
    const proxied: string[] = [];
    const list = mndListWithCount(MND_MAX_DETAIL_REQUESTS_PER_RUN);
    const snapshot = await fetchCrossStraitActivitySnapshot({
      now: Date.parse(retrievedAt), proxyUrl: '', mndProxyUrl: 'https://proxy.test',
      sleepFn: async () => {},
      fetchFn: async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('mod.go.jp')) return new Response(usableJapanEnglishIndex);
        direct.push(url);
        throw new TypeError('fetch failed');
      },
      proxyRequestFn: (url, config, options) => {
        proxied.push(url);
        return proxyFetch(url, config, {
          ...options,
          connectTunnel: async () => ({ socket: {}, destroy: () => {} }),
          requestFn: (_options, onResponse) => Object.assign(new EventEmitter(), {
            end() {
              const body = Object.assign(new PassThrough(), { headers: {}, statusCode: 200 });
              onResponse(body);
              if (url.includes('plaactlist')) body.end(list);
              else body.destroy(Object.assign(new Error('response stream reset'), { code: 'ECONNRESET' }));
            },
          }),
        });
      },
    });
    const mnd = snapshot.sources.find(source => source.id === 'taiwan-mnd');
    assert.deepEqual(direct, [CROSS_STRAIT_SOURCE_CONTRACTS.taiwanMnd.listUrl]);
    assert.equal(proxied.length, 1 + MND_MAX_DETAIL_REQUESTS_PER_RUN);
    assert.equal(new Set(proxied).size, proxied.length);
    assert.equal(mnd.transportStatus, 'error');
    assert.equal(mnd.lastSuccessAt, null);
    assert.deepEqual(mnd.errorCodes, ['SOURCE_ERROR']);
    assert.equal(mnd.requestDiagnostics.filter(row => row.purpose === 'detail').length,
      MND_MAX_DETAIL_REQUESTS_PER_RUN);
    for (const diagnostic of mnd.requestDiagnostics.filter(row => row.purpose === 'detail')) {
      assert.equal(diagnostic.stage, 'response_body');
      assert.equal(diagnostic.httpStatus, 200);
      assert.equal(diagnostic.proxyConnectStatus, null);
      assert.equal(diagnostic.transportErrorCode, 'ECONNRESET');
    }
  });

  it('keeps unknown MND proxy failures unknown and excludes untrusted diagnostic fields', async () => {
    const secret = 'proxy-user:proxy-secret@proxy.test';
    for (const details of [undefined, {
      stage: secret, httpStatus: 999, proxyConnectStatus: '407', message: secret,
    }, {
      stage: 'proxy_connect', httpStatus: 407, proxyConnectStatus: 407, message: secret,
    }]) {
      const snapshot = await fetchCrossStraitActivitySnapshot({
        now: Date.parse(retrievedAt), proxyUrl: '', mndProxyUrl: `https://${secret}`,
        sleepFn: async () => {},
        fetchFn: async (input: string | URL | Request) => {
          if (String(input).includes('mod.go.jp')) return new Response(usableJapanEnglishIndex);
          throw new TypeError('fetch failed');
        },
        proxyRequestFn: async () => {
          throw Object.assign(new Error(secret), { proxyFailure: details });
        },
      });
      const mnd = snapshot.sources.find(source => source.id === 'taiwan-mnd');
      const diagnostic = mnd.requestDiagnostics.find(row => row.transport === 'proxy');
      assert.equal(diagnostic.stage, details?.stage === 'proxy_connect' ? 'proxy_connect' : 'unknown');
      assert.equal(diagnostic.httpStatus, null);
      assert.equal(diagnostic.proxyConnectStatus, details?.stage === 'proxy_connect' ? 407 : null);
      assert.equal(diagnostic.errorCode, 'SOURCE_ERROR');
      assert.equal(mnd.requestCount, 2);
      assert.equal(mnd.lastSuccessAt, null);
      assert.equal(JSON.stringify(snapshot).includes('proxy-secret'), false);
    }
  });

  it('retains only allowlisted native MND transport codes without changing failure policy', async (t) => {
    for (const nativeCode of ['CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'ERR_TLS_CERT_ALTNAME_INVALID',
      'EPROTO', 'ECONNRESET', 'ENOTFOUND', 'UNRECOGNIZED_SECRET', 123, undefined]) {
      const expected = typeof nativeCode === 'string' && nativeCode !== 'UNRECOGNIZED_SECRET'
        ? nativeCode : undefined;
      const snapshot = await fetchCrossStraitActivitySnapshot({
        now: Date.parse(retrievedAt), proxyUrl: '', mndProxyUrl: 'http://proxy.test',
        sleepFn: async () => {},
        fetchFn: async (input: string | URL | Request) => {
          if (String(input).includes('mod.go.jp')) return new Response(usableJapanEnglishIndex);
          throw new TypeError('fetch failed SECRET', { cause: Object.assign(new Error('SECRET'), { code: nativeCode }) });
        },
        proxyRequestFn: async () => {
          throw Object.assign(new Error('TLS failure SECRET'), {
            code: nativeCode,
            proxyFailure: { stage: 'target_tls', proxyConnectStatus: 200 },
          });
        },
      });
      const mnd = snapshot.sources.find(source => source.id === 'taiwan-mnd');
      assert.equal(mnd.requestCount, 2);
      assert.equal(mnd.lastSuccessAt, null);
      assert.equal(mnd.lastAttemptAt, retrievedAt);
      assert.deepEqual(mnd.errorCodes, ['SOURCE_ERROR']);
      assert.deepEqual(mnd.requestDiagnostics.map(row => row.transportErrorCode), [expected, expected]);
      assert.ok(mnd.requestDiagnostics.every(row => row.httpStatus === null));
      assert.equal(mnd.requestDiagnostics[1].stage, 'target_tls');
      assert.equal(mnd.requestDiagnostics[1].proxyConnectStatus, 200);
      assert.equal(JSON.stringify(snapshot).includes('SECRET'), false);
      assert.equal(JSON.stringify(projectCrossStraitActivityBootstrap(snapshot)).includes('transportErrorCode'), false);
      const stored = new Map();
      const logs: unknown[][] = [];
      const logMock = t.mock.method(console, 'warn', (...args: unknown[]) => { logs.push(args); });
      await fetchCrossStraitActivitySeedSnapshot({
        readSnapshot: async () => null, fetchSnapshot: async () => snapshot,
        writeHealth: value => writeSourceHealth(value, async (key, row) => { stored.set(key, row); }, async key => stored.get(key) ?? null),
      });
      assert.deepEqual(logs, [['[cross-strait] MND request failures', JSON.stringify({
        attemptedAt: retrievedAt, failures: mnd.requestDiagnostics,
      })]]);
      assert.deepEqual(stored.get(healthTesting.STANDALONE_KEYS.crossStraitActivityTaiwanMnd).requestDiagnostics,
        mnd.requestDiagnostics);
      logMock.mock.restore();
    }
  });

  it('does not let hostile native-code properties replace an MND failure', async () => {
    for (const property of ['code', 'cause']) {
      const failure = new Error('transport failed');
      Object.defineProperty(failure, property, { get() { throw new Error('diagnostic getter SECRET'); } });
      Object.freeze(failure);
      const snapshot = await fetchCrossStraitActivitySnapshot({
        now: Date.parse(retrievedAt), proxyUrl: '', mndProxyUrl: 'http://proxy.test',
        sleepFn: async () => {},
        fetchFn: async (input: string | URL | Request) => {
          if (String(input).includes('mod.go.jp')) return new Response(usableJapanEnglishIndex);
          throw failure;
        },
        proxyRequestFn: async () => { throw failure; },
      });
      const mnd = snapshot.sources.find(source => source.id === 'taiwan-mnd');
      assert.equal(mnd.requestCount, 2);
      assert.deepEqual(mnd.errorCodes, ['SOURCE_ERROR']);
      assert.ok(mnd.requestDiagnostics.every(row => !('transportErrorCode' in row)));
      assert.equal(failure.message, 'transport failed');
      assert.equal(JSON.stringify(snapshot).includes('SECRET'), false);
    }
  });

  it('recovers MND header failures and keeps repeated unusable coverage actionable', async () => {
    const stored = new Map();
    const writer = async (key, value) => { stored.set(key, value); };
    const reader = async key => stored.get(key) ?? null;
    const { classifyKey, healthStatusBucket, SEED_META, STANDALONE_KEYS } = healthTesting;
    const name = 'crossStraitActivityTaiwanMnd';
    const dataKey = STANDALONE_KEYS[name];
    const metaKey = SEED_META[name].key;
    let previousSnapshot = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const now = Date.parse(retrievedAt) + attempt * 30 * 60_000;
      const recovers = attempt === 0 || attempt === 3;
      const snapshot = await fetchCrossStraitActivitySnapshot({
        previousSnapshot, now, proxyUrl: '', mndProxyUrl: 'https://proxy.test',
        sleepFn: async () => {},
        fetchFn: async (input: string | URL | Request) => {
          if (String(input).includes('mod.go.jp')) return new Response(usableJapanEnglishIndex);
          throw new TypeError('fetch failed');
        },
        proxyRequestFn: async (url: string) => {
          if (!recovers) throw new Error('proxy timeout');
          return { status: 200, buffer: Buffer.from(url.includes('plaactlist')
            ? mndListWithCount(20) : fixture('mnd-detail.html')) };
        },
      });
      await writeSourceHealth(snapshot, writer, reader);
      const meta = stored.get(metaKey);
      assert.equal(meta.fetchedAt, recovers ? now : Date.parse(retrievedAt));
      assert.equal(meta.consecutiveSourceFailures, recovers ? 0 : attempt);
      assert.equal(snapshot.sources.find(source => source.id === 'taiwan-mnd')
        .requestDiagnostics[0].errorCode, 'SOURCE_ERROR');
      assert.ok(snapshot.observations.some(row => row.sourceId === 'taiwan-mnd'));
      const entry = classifyKey(name, dataKey, { allowOnDemand: true }, {
        keyStrens: new Map([[dataKey, Buffer.byteLength(JSON.stringify(stored.get(dataKey)))]]),
        keyErrors: new Map(), keyMetaErrors: new Map(),
        keyMetaValues: new Map([[metaKey, JSON.stringify(meta)]]), now,
      });
      assert.equal(entry.status, recovers ? 'OK' : 'SEED_ERROR');
      assert.equal(healthStatusBucket(entry, now), attempt === 2 ? 'warn' : 'ok');
      previousSnapshot = snapshot;
    }
  });

  for (const response of ['http-error', 'body-error', 'empty-list'] as const) {
    it(`does not retry an MND ${response} as a header transport failure`, async () => {
      let directCalls = 0;
      let proxyCalls = 0;
      const snapshot = await fetchCrossStraitActivitySnapshot({
        now: Date.parse(retrievedAt), proxyUrl: '', mndProxyUrl: 'https://proxy.test',
        sleepFn: async () => {},
        fetchFn: async (input: string | URL | Request) => {
          if (String(input).includes('mod.go.jp')) return new Response(usableJapanEnglishIndex);
          directCalls += 1;
          if (response === 'http-error') return new Response('unavailable', { status: 503 });
          if (response === 'body-error') return new Response(new ReadableStream({
            start(controller) { controller.error(new TypeError('terminated')); },
          }));
          return new Response('<html></html>');
        },
        proxyRequestFn: async () => { proxyCalls += 1; throw new Error('must not proxy'); },
      });
      const mnd = snapshot.sources.find(source => source.id === 'taiwan-mnd');
      assert.equal(directCalls, response === 'empty-list' ? MND_MAX_LIST_PAGES_PER_BACKFILL_RUN : 1);
      assert.equal(proxyCalls, 0);
      assert.equal(mnd.transportStatus, 'error');
      assert.equal(mnd.lastSuccessAt, null);
    });
  }

  for (const failure of ['metadata', 'timeout'] as const) it(`retries transient MND detail ${failure} within the detail request cap`, async () => {
    const list = mndListWithCount(MND_MAX_DETAIL_REQUESTS_PER_RUN);
    const detailCalls: string[] = [];
    const firstUrl = 'https://www.mnd.gov.tw/en/News/PLAAct/90000';
    let firstUrlAttempts = 0;
    const missingMetadata = mndDetailWithoutPublicationMetadata();
    const fetchFn = async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('mod.go.jp')) return new Response(fixture('jmod-homepage.html'));
      if (url.includes('plaactlist')) return new Response(list);
      detailCalls.push(url);
      if (url === firstUrl) {
        firstUrlAttempts += 1;
        if (firstUrlAttempts === 1) {
          if (failure === 'timeout') throw new Error('request timeout');
          return new Response(missingMetadata);
        }
      }
      return new Response(fixture('mnd-detail.html'));
    };

    const snapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn,
      now: Date.parse(retrievedAt),
      previousSnapshot: null,
      sleepFn: async () => {},
    });
    const mnd = snapshot.sources.find((source: { id: string }) => source.id === 'taiwan-mnd');

    assert.equal(firstUrlAttempts, 2);
    assert.ok(detailCalls.length <= MND_MAX_DETAIL_REQUESTS_PER_RUN);
    assert.equal(mnd?.requestCount, detailCalls.length + 1);
    assert.equal(mnd?.transportStatus, 'error');
    assert.deepEqual(mnd?.errorCodes, ['MND_CURRENT_LIST_INCOMPLETE']);
  });

  it('retries an MND list timeout once and counts the actual requests', async () => {
    let listAttempts = 0;
    let detailAttempts = 0;
    const snapshot = await fetchCrossStraitActivitySnapshot({
      mndListUrl: 'https://www.mnd.gov.tw/en/news/plaactlist?token=SECRET#SECRET',
      now: Date.parse(retrievedAt),
      proxyUrl: '',
      sleepFn: async () => {},
      fetchFn: async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('mod.go.jp')) return new Response(fixture('jmod-homepage.html'));
        if (url.includes('plaactlist')) {
          listAttempts++;
          if (listAttempts === 1) throw new Error('request timeout');
          return new Response(mndListWithCount(MND_MAX_DETAIL_REQUESTS_PER_RUN));
        }
        detailAttempts++;
        return new Response(fixture('mnd-detail.html'));
      },
    });
    const mnd = snapshot.sources.find((source: { id: string }) => source.id === 'taiwan-mnd');
    assert.equal(listAttempts, 2);
    assert.equal(mnd?.transportStatus, 'fresh');
    assert.deepEqual(mnd?.errorCodes, []);
    assert.equal(mnd?.requestCount, listAttempts + detailAttempts);
    assert.deepEqual(mnd?.requestDiagnostics?.map(({ elapsedMs, ...failure }) => failure), [{
      path: '/en/news/plaactlist', purpose: 'list', attempt: 1,
      stage: 'response_headers', httpStatus: null, errorCode: 'TIMEOUT',
    }]);
    assert.ok(detailAttempts <= MND_MAX_DETAIL_REQUESTS_PER_RUN);
    assert.equal(JSON.stringify(mnd.requestDiagnostics).includes('SECRET'), false);
  });

  for (const [failure, expectedAttempts, expectedCode] of [
    ['timeout', 2, 'TIMEOUT'], ['expired', 1, 'TIMEOUT'], ['http', 1, 'HTTP_503'],
  ] as const) {
    it(`bounds MND list ${failure} failures without hiding the source error`, async () => {
      let attempts = 0;
      let clock = 0;
      const snapshot = await fetchCrossStraitActivitySnapshot({
        now: Date.parse(retrievedAt), proxyUrl: '', nowFn: () => clock, sleepFn: async () => {},
        fetchFn: async (input: string | URL | Request) => {
          if (String(input).includes('mod.go.jp')) return new Response(fixture('jmod-homepage.html'));
          attempts += 1;
          if (failure === 'http') return new Response('Unavailable', { status: 503 });
          if (failure === 'expired') clock = MND_OUTBOUND_BUDGET_MS;
          throw new Error('request timeout');
        },
      });
      const mnd = snapshot.sources.find((source: { id: string }) => source.id === 'taiwan-mnd');
      assert.equal(attempts, expectedAttempts);
      assert.equal(mnd?.requestCount, attempts);
      assert.equal(mnd?.transportStatus, 'error');
      assert.ok(mnd?.errorCodes.includes(expectedCode));
      assert.equal(mnd?.requestDiagnostics?.length, expectedAttempts);
      assert.ok(mnd.requestDiagnostics.every(row => row.errorCode === expectedCode));
    });
  }

  it('counts list retries against the 11-attempt backfill cap', async () => {
    const listAttempts = new Map<string, number>();
    let detailAttempts = 0;
    const snapshot = await fetchCrossStraitActivitySnapshot({
      now: Date.parse(retrievedAt), proxyUrl: '', sleepFn: async () => {},
      fetchFn: async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('mod.go.jp')) return new Response(fixture('jmod-homepage.html'));
        if (url.includes('plaactlist')) {
          const attempt = (listAttempts.get(url) ?? 0) + 1;
          listAttempts.set(url, attempt);
          if (attempt === 1) throw new Error('request timeout');
          return new Response(mndListWithCount(1));
        }
        detailAttempts += 1;
        return new Response(fixture('mnd-detail.html'));
      },
    });
    const mnd = snapshot.sources.find((source: { id: string }) => source.id === 'taiwan-mnd');
    const total = [...listAttempts.values()].reduce((sum, count) => sum + count, 0);
    assert.equal(total, MND_MAX_LIST_PAGES_PER_BACKFILL_RUN);
    assert.ok([...listAttempts.values()].every(count => count <= 2));
    assert.equal(mnd?.requestCount, total + detailAttempts);
    assert.ok(mnd.requestDiagnostics.length <= MND_MAX_LIST_PAGES_PER_BACKFILL_RUN);
    assert.equal(mnd.requestDiagnostics.at(-1).path, '/en/news/plaactlist/6');
  });

  for (const purpose of ['detail', 'refresh'] as const) {
    it(`identifies MND ${purpose} body timeouts without leaking response or error text`, async (t) => {
      const previousSnapshot = buildCrossStraitActivitySnapshot({
        generatedAt: retrievedAt,
        mndOutcome: { ok: true, observations: [mndObservationForDay(1)] },
        japanOutcome: { ok: true, availableDocumentUrls: [] },
      });
      let clock = 0;
      const snapshot = await fetchCrossStraitActivitySnapshot({
        now: Date.parse(retrievedAt) + 60_000, nowFn: () => clock,
        previousSnapshot, proxyUrl: '', sleepFn: async () => {},
        fetchFn: async (input: string | URL | Request) => {
          const url = String(input);
          if (url.includes('mod.go.jp')) return new Response(fixture('jmod-homepage.html'));
          if (url.includes('plaactlist')) return new Response(mndListWithCount(purpose === 'refresh' ? 1 : 20));
          if (purpose === 'detail' ? url.endsWith('/90000') : url.includes('/86001')) {
            return new Response(new ReadableStream({
              pull(controller) {
                clock += 20_000;
                controller.error(Object.assign(new Error('timeout SECRET upstream body'), { code: 'UND_ERR_BODY_TIMEOUT' }));
              },
            }), { status: 206 });
          }
          return new Response(fixture('mnd-detail.html'));
        },
      });
      const mnd = snapshot.sources.find(source => source.id === 'taiwan-mnd');
      const failures = mnd.requestDiagnostics.filter(row => row.stage === 'response_body');
      assert.ok(failures.length > 0);
      assert.ok(failures.every(row => row.purpose === purpose && row.httpStatus === 206
        && row.errorCode === 'TIMEOUT' && Number.isInteger(row.elapsedMs) && row.elapsedMs >= 0));
      assert.ok(failures.every(row => row.attempt <= 2));
      assert.ok(failures.every(row => row.transportErrorCode === 'UND_ERR_BODY_TIMEOUT'));
      assert.ok(mnd.requestDiagnostics.length <= mnd.requestCount);
      assert.equal(JSON.stringify(mnd.requestDiagnostics).includes('SECRET'), false);
      assert.ok(snapshot.observations.some(row => row.sourceUrl.endsWith('/86001')));
      assert.equal(mnd.lastSuccessAt, purpose === 'detail' ? retrievedAt : snapshot.generatedAt);
      assert.equal(mnd.transportStatus, purpose === 'detail' ? 'error' : 'fresh');
      assert.ok((purpose === 'detail' ? mnd.errorCodes : mnd.refreshErrorCodes).includes('TIMEOUT'));
      const stored = new Map();
      const writer = async (key, value) => { stored.set(key, value); };
      const reader = async key => stored.get(key) ?? null;
      await writeSourceHealth(previousSnapshot, writer, reader);
      await writeSourceHealth(snapshot, writer, reader);
      const { classifyKey, SEED_META, STANDALONE_KEYS } = healthTesting;
      const name = 'crossStraitActivityTaiwanMnd';
      const dataKey = STANDALONE_KEYS[name];
      const metaKey = SEED_META[name].key;
      assert.deepEqual(stored.get(dataKey).requestDiagnostics, mnd.requestDiagnostics);
      assert.equal(stored.get(metaKey).fetchedAt, Date.parse(mnd.lastSuccessAt));
      const entry = classifyKey(name, dataKey, { allowOnDemand: true }, {
        keyStrens: new Map([[dataKey, Buffer.byteLength(JSON.stringify(stored.get(dataKey)))]]),
        keyErrors: new Map(), keyMetaErrors: new Map(),
        keyMetaValues: new Map([[metaKey, JSON.stringify(stored.get(metaKey))]]),
        now: Date.parse(snapshot.generatedAt),
      });
      assert.equal(entry.status, purpose === 'detail' ? 'SEED_ERROR' : 'OK');
      assert.equal(projectCrossStraitActivityBootstrap(snapshot).sources
        .some(source => 'requestDiagnostics' in source), false);
      const logs: unknown[][] = [];
      t.mock.method(console, 'warn', (...args: unknown[]) => { logs.push(args); });
      await fetchCrossStraitActivitySeedSnapshot({
        readSnapshot: async () => previousSnapshot,
        fetchSnapshot: async () => snapshot,
      });
      assert.deepEqual(logs, [['[cross-strait] MND request failures', JSON.stringify({
        attemptedAt: snapshot.generatedAt, failures: mnd.requestDiagnostics,
      })]]);
      await fetchCrossStraitActivitySeedSnapshot({
        readSnapshot: async () => snapshot,
        fetchSnapshot: async () => previousSnapshot,
      });
      assert.equal(logs.length, 1, 'a clean run does not log request failures');
    });
  }

  for (const failures of [['timeout', 'metadata'], ['metadata', 'timeout'], ['timeout', 'timeout']]) {
    it(`limits mixed MND detail failures ${failures.join('/')} to two attempts`, async () => {
      let attempts = 0;
      let proxyCalls = 0;
      const currentUrl = 'https://www.mnd.gov.tw/en/News/PLAAct/90000';
      const snapshot = await fetchCrossStraitActivitySnapshot({
        now: Date.parse(retrievedAt), proxyUrl: '', mndProxyUrl: 'https://proxy.test', sleepFn: async () => {},
        fetchFn: async (input: string | URL | Request) => {
          const url = String(input);
          if (url.includes('mod.go.jp')) return new Response(fixture('jmod-homepage.html'));
          if (url.includes('plaactlist')) return new Response(mndListWithCount(20));
          if (url === currentUrl) {
            const failure = failures[attempts++];
            if (failure === 'timeout') throw new Error('request timeout');
            if (failure === 'metadata') return new Response(mndDetailWithoutPublicationMetadata());
          }
          return new Response(fixture('mnd-detail.html'));
        },
        proxyRequestFn: async (url: string) => {
          proxyCalls += 1;
          assert.equal(url, currentUrl);
          const failure = failures[attempts++];
          if (failure === 'timeout') throw new Error('proxy timeout');
          return { status: 200, buffer: Buffer.from(mndDetailWithoutPublicationMetadata()) };
        },
      });
      const mnd = snapshot.sources.find((source: { id: string }) => source.id === 'taiwan-mnd');
      assert.equal(attempts, 2);
      assert.equal(proxyCalls, failures[0] === 'timeout' ? 1 : 0);
      assert.equal(mnd?.transportStatus, 'error');
      assert.ok(mnd?.errorCodes.includes(failures[1] === 'timeout' ? 'TIMEOUT' : 'MND_PUBLICATION_METADATA_MISSING'));
      assert.ok(mnd?.requestCount <= 21);
      assert.deepEqual(mnd?.requestDiagnostics?.filter(row => row.path.endsWith('/90000'))
        .map(({ elapsedMs, ...failure }) => failure), failures.map((failure, index) => ({
        path: '/en/News/PLAAct/90000', purpose: 'detail', attempt: index + 1,
        stage: failure === 'timeout'
          ? (index === 1 && failures[0] === 'timeout' ? 'unknown' : 'response_headers') : 'parse',
        httpStatus: failure === 'timeout' ? null : 200,
        ...(failure === 'timeout' && index === 1 && failures[0] === 'timeout' ? { proxyConnectStatus: null } : {}),
        errorCode: failure === 'timeout' ? 'TIMEOUT' : 'MND_PUBLICATION_METADATA_MISSING',
        ...(index === 1 && failures[0] === 'timeout' ? { transport: 'proxy' } : {}),
      })));
    });
  }

  for (const failure of ['metadata', 'timeout']) {
  it(`spends the detail cap on required rows before corrections after a ${failure} retry`, async () => {
    const previousSnapshot = buildCrossStraitActivitySnapshot({
      generatedAt: retrievedAt,
      previousSnapshot: null,
      mndOutcome: {
        ok: true,
        requestCount: 0,
        observations: Array.from({ length: 28 }, (_, index) => mndObservationForDay(index + 1)),
      },
      japanOutcome: { ok: true, requestCount: 0, availableDocumentUrls: [] },
    });
    const list = mndListWithCount(MND_MAX_DETAIL_REQUESTS_PER_RUN);
    const firstPrimaryUrl = 'https://www.mnd.gov.tw/en/News/PLAAct/90000';
    const detailCalls: string[] = [];
    let firstPrimaryAttempts = 0;
    const fetchFn = async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('mod.go.jp')) return new Response(fixture('jmod-homepage.html'));
      if (url.includes('plaactlist')) return new Response(list);
      detailCalls.push(url);
      if (url === firstPrimaryUrl) {
        firstPrimaryAttempts += 1;
        if (firstPrimaryAttempts === 1) {
          if (failure === 'timeout') throw new Error('request timeout');
          return new Response(mndDetailWithoutPublicationMetadata());
        }
      }
      return new Response(fixture('mnd-detail.html'));
    };

    await fetchCrossStraitActivitySnapshot({
      fetchFn,
      now: Date.parse(retrievedAt),
      previousSnapshot,
      sleepFn: async () => {},
    });

    const correctionRefreshes = detailCalls.filter((url) => /\/PLAAct\/860\d{2}$/.test(url));
    assert.equal(firstPrimaryAttempts, 2);
    assert.equal(correctionRefreshes.length, 0);
    assert.equal(detailCalls.length, MND_MAX_DETAIL_REQUESTS_PER_RUN);
  });
  }

  for (const route of ['direct', 'proxy'] as const) it(`spends wall-clock headroom on required rows with a ${route} retry`, async () => {
    const previousSnapshot = buildCrossStraitActivitySnapshot({
      generatedAt: retrievedAt,
      previousSnapshot: null,
      mndOutcome: {
        ok: true,
        requestCount: 0,
        observations: Array.from({ length: 28 }, (_, index) => mndObservationForDay(index + 1)),
      },
      japanOutcome: { ok: true, requestCount: 0, availableDocumentUrls: [] },
    });
    const list = mndListWithCount(MND_MAX_DETAIL_REQUESTS_PER_RUN);
    const firstPrimaryUrl = 'https://www.mnd.gov.tw/en/News/PLAAct/90000';
    const detailCalls: string[] = [];
    let firstPrimaryAttempts = 0;
    let clock = 0;
    const fetchFn = async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('mod.go.jp')) return new Response(fixture('jmod-homepage.html'));
      clock += 9_000;
      if (url.includes('plaactlist')) return new Response(list);
      detailCalls.push(url);
      if (url === firstPrimaryUrl) {
        firstPrimaryAttempts += 1;
        if (firstPrimaryAttempts === 1) {
          if (route === 'proxy') throw new Error('request timeout');
          return new Response(mndDetailWithoutPublicationMetadata());
        }
      }
      return new Response(fixture('mnd-detail.html'));
    };

    let proxyCalls = 0;
    await fetchCrossStraitActivitySnapshot({
      fetchFn,
      now: Date.parse(retrievedAt),
      nowFn: () => clock,
      previousSnapshot,
      sleepFn: async (ms) => { clock += ms; },
      mndProxyUrl: route === 'proxy' ? 'https://proxy.test' : '',
      proxyRequestFn: async (url: string) => {
        proxyCalls += 1;
        return { status: 200, buffer: Buffer.from(await (await fetchFn(url)).text()) };
      },
    });

    const correctionRefreshes = detailCalls.filter((url) => /\/PLAAct\/860\d{2}$/.test(url));
    assert.equal(firstPrimaryAttempts, 2);
    assert.equal(proxyCalls > 0, route === 'proxy');
    assert.equal(correctionRefreshes.length, 0);
    assert.ok(detailCalls.length <= MND_MAX_DETAIL_REQUESTS_PER_RUN);
    assert.ok(clock <= MND_OUTBOUND_BUDGET_MS);
  });

  it('continues reserved corrections when one correction cannot fit its metadata retry', async () => {
    const previousSnapshot = buildCrossStraitActivitySnapshot({
      generatedAt: retrievedAt,
      previousSnapshot: null,
      mndOutcome: {
        ok: true,
        requestCount: 0,
        observations: Array.from({ length: MND_REQUIRED_REPORTING_DAYS }, (_, index) => mndObservationForDay(index + 1)),
      },
      japanOutcome: { ok: true, requestCount: 0, availableDocumentUrls: [] },
    });
    const list = mndListWithCount(1);
    const detailCalls: string[] = [];
    let firstCorrectionUrl = '';
    let clock = 0;
    const fetchFn = async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('mod.go.jp')) return new Response(fixture('jmod-homepage.html'));
      if (url.includes('plaactlist')) return new Response(list);
      detailCalls.push(url);
      const isCorrection = /\/PLAAct\/860\d{2}$/.test(url);
      if (isCorrection && firstCorrectionUrl === '') firstCorrectionUrl = url;
      clock += isCorrection ? (url === firstCorrectionUrl ? 15_000 : 13_000) : 130_000;
      return new Response(
        url === firstCorrectionUrl
          ? mndDetailWithoutPublicationMetadata()
          : fixture('mnd-detail.html'),
      );
    };

    const snapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn,
      now: Date.parse(retrievedAt),
      nowFn: () => clock,
      previousSnapshot,
      sleepFn: async (ms) => { clock += ms; },
    });
    const mnd = snapshot.sources.find((source: { id: string }) => source.id === 'taiwan-mnd');
    const correctionRefreshes = detailCalls.filter((url) => /\/PLAAct\/860\d{2}$/.test(url));

    assert.equal(new Set(correctionRefreshes).size, MND_REFRESH_DETAIL_REQUESTS_PER_RUN);
    assert.equal(correctionRefreshes.filter((url) => url === firstCorrectionUrl).length, 1);
    assert.ok(detailCalls.length <= MND_MAX_DETAIL_REQUESTS_PER_RUN);
    assert.ok(clock <= MND_OUTBOUND_BUDGET_MS);
    assert.equal(mnd?.transportStatus, 'fresh');
    assert.deepEqual(mnd?.errorCodes, []);
    assert.ok(mnd?.refreshErrorCodes.includes('MND_PUBLICATION_METADATA_MISSING'));
    assert.ok(mnd?.refreshErrorCodes.includes('OUTBOUND_BUDGET_EXHAUSTED'));
  });

  for (const failure of ['timeout', 'budget'] as const) {
  it(`keeps complete retained current-list coverage through optional refresh ${failure}`, async () => {
    const original = parseTaiwanMndDetail(fixture('mnd-detail.html'), {
      sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/90000',
      retrievedAt,
      expectedPublicationDay: '2026-07-25',
    });
    const previousSnapshot = buildCrossStraitActivitySnapshot({
      generatedAt: retrievedAt, previousSnapshot: null,
      mndOutcome: { ok: true, observations: [original, ...Array.from(
        { length: MND_REQUIRED_REPORTING_DAYS }, (_, index) => mndObservationForDay(index + 1),
      )] },
      japanOutcome: { ok: true, availableDocumentUrls: [] },
    });
    const detailCalls: string[] = [];
    const nextRun = '2026-07-25T11:30:00.000Z';
    let clock = 0;
    const snapshot = await fetchCrossStraitActivitySnapshot({
      previousSnapshot, now: Date.parse(nextRun), nowFn: () => clock, sleepFn: async () => {},
      fetchFn: async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('mod.go.jp')) return new Response(fixture('jmod-homepage.html'));
        if (url.includes('plaactlist')) {
          if (failure === 'budget') clock = MND_OUTBOUND_BUDGET_MS;
          return new Response(mndListWithCount(1));
        }
        detailCalls.push(url);
        throw new Error('request timeout');
      },
    });
    const mnd = snapshot.sources[0];
    assert.equal(mnd.transportStatus, 'fresh');
    assert.equal(mnd.lastSuccessAt, nextRun);
    assert.deepEqual(mnd.errorCodes, []);
    assert.deepEqual(mnd.refreshErrorCodes, [failure === 'timeout' ? 'TIMEOUT' : 'OUTBOUND_BUDGET_EXHAUSTED']);
    if (failure === 'timeout') assert.equal(detailCalls[0], original.sourceUrl);
    assert.equal(new Set(detailCalls).size, failure === 'timeout' ? MND_REFRESH_DETAIL_REQUESTS_PER_RUN : 0);
    assert.ok(mnd.requestDiagnostics.every((row: { purpose: string }) => row.purpose === 'refresh'));
    assert.deepEqual(
      withoutContentFreshness(snapshot.observations),
      withoutContentFreshness(previousSnapshot.observations),
    );
  });
  }

  for (const invalid of ['changed-date', 'different-url', 'period', 'counts', 'category-keys', 'revision', 'provenance', 'publication'] as const) {
    it(`requires current detail work for retained ${invalid} evidence`, async () => {
      const original = parseTaiwanMndDetail(fixture('mnd-detail.html'), {
        sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/90000',
        retrievedAt, expectedPublicationDay: '2026-07-25',
      });
      const previousSnapshot = buildCrossStraitActivitySnapshot({
        generatedAt: retrievedAt, previousSnapshot: null,
        mndOutcome: { ok: true, observations: [original] },
        japanOutcome: { ok: true, availableDocumentUrls: [] },
      });
      const row = previousSnapshot.observations[0];
      if (invalid === 'different-url') row.sourceUrl += '1';
      if (invalid === 'period') row.reportingPeriod.end = row.reportingPeriod.start;
      if (invalid === 'counts') row.categories.planShips = -1;
      if (invalid === 'category-keys') {
        delete row.categories.planShips;
        row.categories.unknown = 1;
      }
      if (invalid === 'revision') row.revision.sequence = 0;
      if (invalid === 'provenance') row.provenance.familyId = 'unknown';
      if (invalid === 'publication') row.publicationTime = 'invalid';
      const snapshot = await fetchCrossStraitActivitySnapshot({
        previousSnapshot, now: Date.parse('2026-07-26T08:30:00.000Z'), sleepFn: async () => {},
        fetchFn: async (input: string | URL | Request) => {
          const url = String(input);
          if (url.includes('mod.go.jp')) return new Response(fixture('jmod-homepage.html'));
          if (url.includes('plaactlist')) return new Response(invalid === 'changed-date'
            ? mndListWithCount(1).replaceAll('2026.07.25', '2026.07.26') : mndListWithCount(1));
          throw new Error('request timeout');
        },
      });
      assert.equal(snapshot.sources[0].transportStatus, 'error');
      assert.equal(snapshot.sources[0].lastSuccessAt, retrievedAt);
      assert.ok(snapshot.sources[0].errorCodes.includes('TIMEOUT'));
      assert.ok(snapshot.sources[0].requestDiagnostics.some(d => d.purpose === 'detail' && d.path.endsWith('/90000')));
    });
  }

  it('fetches a required row beyond twenty covered list entries before deterministic current corrections', async () => {
    const retained = Array.from({ length: MND_REQUIRED_REPORTING_DAYS }, (_, index) => mndObservationForDay(index + 1));
    const current = retained.slice(0, 21);
    const knownList = current.map(row => `<a class="news_list" href="${row.sourceUrl}">
      <h5 class="date">${row.publicationTime.slice(0, 10).replaceAll('-', '.')}</h5></a>`).join('');
    const previousSnapshot = buildCrossStraitActivitySnapshot({
      generatedAt: retrievedAt, previousSnapshot: null,
      mndOutcome: { ok: true, observations: retained },
      japanOutcome: { ok: true, availableDocumentUrls: [] },
    });
    const run = async (now: number) => {
      const calls: string[] = [];
      const snapshot = await fetchCrossStraitActivitySnapshot({
        now, previousSnapshot, sleepFn: async () => {},
        fetchFn: async (input: string | URL | Request) => {
          const url = String(input);
          if (url.includes('mod.go.jp')) return new Response(fixture('jmod-homepage.html'));
          if (url.includes('plaactlist')) return new Response(`<div class="wrap-page3">${knownList}</div>${mndListWithCount(1)}`);
          calls.push(url);
          if (url.endsWith('/90000')) return new Response(fixture('mnd-detail.html'));
          throw new Error('request timeout');
        },
      });
      assert.equal(calls[0], 'https://www.mnd.gov.tw/en/News/PLAAct/90000');
      assert.equal(new Set(calls).size, 1 + MND_REFRESH_DETAIL_REQUESTS_PER_RUN);
      assert.equal(snapshot.sources[0].transportStatus, 'fresh');
      assert.deepEqual(snapshot.sources[0].errorCodes, []);
      const expected = current[Math.floor(now / (3 * 60 * 60_000)) % current.length].sourceUrl;
      assert.equal(calls[1], expected);
      return calls;
    };
    const now = Date.parse(retrievedAt);
    assert.deepEqual(await run(now), await run(now));
    assert.notEqual((await run(now + 3 * 60 * 60_000))[1], (await run(now))[1]);
  });

  it('continues staged backfill discovery when twenty current rows already have retained coverage', async () => {
    const retained = Array.from({ length: 20 }, (_, index) => mndObservationForDay(index + 1));
    const knownList = `<div class="wrap-page3">${retained.map(row => `<a href="${row.sourceUrl}">
      <h5 class="date">${row.publicationTime.slice(0, 10).replaceAll('-', '.')}</h5></a>`).join('')}</div>`;
    const previousSnapshot = buildCrossStraitActivitySnapshot({
      generatedAt: retrievedAt, previousSnapshot: null,
      mndOutcome: { ok: true, observations: retained },
      japanOutcome: { ok: true, availableDocumentUrls: [] },
    });
    const details: string[] = [];
    await fetchCrossStraitActivitySnapshot({
      previousSnapshot, now: Date.parse(retrievedAt), sleepFn: async () => {},
      fetchFn: async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('mod.go.jp')) return new Response(fixture('jmod-homepage.html'));
        if (url.endsWith('/plaactlist')) return new Response(knownList);
        if (url.includes('plaactlist')) return new Response(mndListWithCount(20));
        details.push(url);
        return new Response(fixture('mnd-detail.html'));
      },
    });
    assert.equal(details.length, MND_MAX_DETAIL_REQUESTS_PER_RUN);
    assert.ok(details.every(url => /\/900\d{2}$/.test(url)));
  });

  it('rotates through every historical report when a current correction uses one of three slots', async () => {
    const currentUrl = 'https://www.mnd.gov.tw/en/News/PLAAct/90000';
    const current = parseTaiwanMndDetail(fixture('mnd-detail.html'), {
      sourceUrl: currentUrl, retrievedAt, expectedPublicationDay: '2026-07-25',
    });
    const historical = [1, 2, 3].map(day => mndObservationForDay(day));
    const previousSnapshot = buildCrossStraitActivitySnapshot({
      generatedAt: retrievedAt, previousSnapshot: null,
      mndOutcome: { ok: true, observations: [current, ...historical] },
      japanOutcome: { ok: true, availableDocumentUrls: [] },
    });
    const refreshed = new Set<string>();
    for (let run = 0; run < 3; run += 1) {
      await fetchCrossStraitActivitySnapshot({
        previousSnapshot, now: Date.parse(retrievedAt) + run * 3 * 60 * 60_000, sleepFn: async () => {},
        fetchFn: async (input: string | URL | Request) => {
          const url = String(input);
          if (url.includes('mod.go.jp')) return new Response(fixture('jmod-homepage.html'));
          if (url.includes('plaactlist')) return new Response(mndListWithCount(1));
          if (url !== currentUrl) refreshed.add(url);
          throw new Error('request timeout');
        },
      });
    }
    assert.deepEqual(refreshed, new Set(historical.map(row => row.sourceUrl)));
  });

  for (const correction of ['unchanged-day', 'advanced-day'] as const) {
    it(`merges a successful current correction with ${correction} through the existing revision path`, async () => {
      const sourceUrl = 'https://www.mnd.gov.tw/en/News/PLAAct/90000';
      const original = parseTaiwanMndDetail(fixture('mnd-detail.html'), {
        sourceUrl, retrievedAt, expectedPublicationDay: '2026-07-25',
      });
      const previousSnapshot = buildCrossStraitActivitySnapshot({
        generatedAt: retrievedAt, previousSnapshot: null,
        mndOutcome: { ok: true, observations: [original] },
        japanOutcome: { ok: true, availableDocumentUrls: [] },
      });
      const corrected = fixture('mnd-detail-corrected.html');
      const snapshot = await fetchCrossStraitActivitySnapshot({
        previousSnapshot, now: Date.parse('2026-07-26T09:00:00.000Z'), sleepFn: async () => {},
        fetchFn: async (input: string | URL | Request) => {
          const url = String(input);
          if (url.includes('mod.go.jp')) return new Response(fixture('jmod-homepage.html'));
          if (url.includes('plaactlist')) return new Response(correction === 'advanced-day'
            ? mndListWithCount(1).replaceAll('2026.07.25', '2026.07.26') : mndListWithCount(1));
          return new Response(correction === 'advanced-day' ? corrected : corrected.replace('2026.07.26', '2026.07.25'));
        },
      });
      const row = snapshot.observations[0];
      assert.equal(snapshot.sources[0].transportStatus, 'fresh');
      assert.equal(row.categories.plaAircraftSorties, 30);
      assert.equal(row.reportingDay, original.reportingDay);
      assert.equal(row.revision.sequence, 2);
      assert.equal(row.history.length, 1);
      assert.equal(row.history[0].revision.vintageId, original.revision.vintageId);
      assert.equal(row.provenance.familyId, original.provenance.familyId);
    });
  }

  it('keeps current MND health fresh when an optional correction stays malformed after retry', async () => {
    const previousSnapshot = buildCrossStraitActivitySnapshot({
      generatedAt: retrievedAt,
      previousSnapshot: null,
      mndOutcome: {
        ok: true,
        requestCount: 0,
        observations: Array.from(
          { length: MND_REQUIRED_REPORTING_DAYS },
          (_, index) => mndObservationForDay(index + 1),
        ),
      },
      japanOutcome: { ok: true, requestCount: 0, availableDocumentUrls: [] },
    });
    const firstCorrectionAttempts = [];
    let firstCorrectionUrl = '';
    const fetchFn = async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('mod.go.jp')) return new Response(fixture('jmod-homepage.html'));
      if (url.includes('plaactlist')) return new Response(mndListWithCount(1));
      if (/\/PLAAct\/860\d{2}$/.test(url)) {
        if (!firstCorrectionUrl) firstCorrectionUrl = url;
        if (url === firstCorrectionUrl) firstCorrectionAttempts.push(url);
        return new Response(mndDetailWithoutPublicationMetadata());
      }
      return new Response(fixture('mnd-detail.html'));
    };

    const snapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn,
      now: Date.parse(retrievedAt),
      previousSnapshot,
      sleepFn: async () => {},
    });
    const mnd = snapshot.sources.find((source: { id: string }) => source.id === 'taiwan-mnd');

    assert.equal(firstCorrectionAttempts.length, 2);
    assert.equal(mnd?.transportStatus, 'fresh');
    assert.deepEqual(mnd?.errorCodes, []);
    assert.deepEqual(mnd?.refreshErrorCodes, ['MND_PUBLICATION_METADATA_MISSING']);
  });

  it('keeps a required current MND page hard when both metadata attempts are malformed', async () => {
    const previousSnapshot = buildCrossStraitActivitySnapshot({
      generatedAt: retrievedAt,
      previousSnapshot: null,
      mndOutcome: {
        ok: true,
        requestCount: 0,
        observations: Array.from(
          { length: MND_REQUIRED_REPORTING_DAYS },
          (_, index) => mndObservationForDay(index + 1),
        ),
      },
      japanOutcome: { ok: true, requestCount: 0, availableDocumentUrls: [] },
    });
    const previousMnd = previousSnapshot.sources.find(
      (source: { id: string }) => source.id === 'taiwan-mnd',
    );
    const currentUrl = 'https://www.mnd.gov.tw/en/News/PLAAct/90000';
    const mndRequests: string[] = [];
    const fetchFn = async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('mod.go.jp')) return new Response(fixture('jmod-homepage.html'));
      mndRequests.push(url);
      if (url.includes('plaactlist')) return new Response(mndListWithCount(1));
      if (url === currentUrl || /\/PLAAct\/860\d{2}$/.test(url)) {
        return new Response(mndDetailWithoutPublicationMetadata());
      }
      return new Response(fixture('mnd-detail.html'));
    };

    const snapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn,
      now: Date.parse(retrievedAt),
      previousSnapshot,
      sleepFn: async () => {},
    });
    const mnd = snapshot.sources.find((source: { id: string }) => source.id === 'taiwan-mnd');

    assert.equal(mndRequests.filter((url) => url === currentUrl).length, 2);
    assert.equal(mnd?.requestCount, mndRequests.length);
    assert.equal(mnd?.transportStatus, 'error');
    assert.deepEqual(mnd?.errorCodes, ['MND_PUBLICATION_METADATA_MISSING']);
    assert.equal(mnd?.lastSuccessAt, previousMnd?.lastSuccessAt);
  });

  it('keeps missing metadata hard when the detail request cap blocks its retry', async () => {
    const list = mndListWithCount(MND_MAX_DETAIL_REQUESTS_PER_RUN);
    const detailCalls: string[] = [];
    const lastUrl = `https://www.mnd.gov.tw/en/News/PLAAct/${90_000 + MND_MAX_DETAIL_REQUESTS_PER_RUN - 1}`;
    const fetchFn = async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('mod.go.jp')) return new Response(fixture('jmod-homepage.html'));
      if (url.includes('plaactlist')) return new Response(list);
      detailCalls.push(url);
      return new Response(
        url === lastUrl ? mndDetailWithoutPublicationMetadata() : fixture('mnd-detail.html'),
      );
    };

    const snapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn,
      now: Date.parse(retrievedAt),
      previousSnapshot: null,
      sleepFn: async () => {},
    });
    const mnd = snapshot.sources.find((source: { id: string }) => source.id === 'taiwan-mnd');

    assert.equal(detailCalls.length, MND_MAX_DETAIL_REQUESTS_PER_RUN);
    assert.equal(detailCalls.filter((url) => url === lastUrl).length, 1);
    assert.equal(mnd?.requestCount, MND_MAX_DETAIL_REQUESTS_PER_RUN + 1);
    assert.equal(mnd?.transportStatus, 'error');
    assert.ok(mnd?.errorCodes.includes('MND_PUBLICATION_METADATA_MISSING'));
  });

  for (const failure of ['metadata', 'timeout']) {
  it(`retains ${failure} failure when the outbound budget expires before retry`, async () => {
    const retained = Array.from(
      { length: MND_REQUIRED_REPORTING_DAYS },
      (_, index) => mndObservationForDay(index + 1),
    );
    const previousSnapshot = buildCrossStraitActivitySnapshot({
      generatedAt: retrievedAt,
      previousSnapshot: null,
      mndOutcome: { ok: true, requestCount: 0, observations: retained },
      japanOutcome: { ok: true, requestCount: 0, availableDocumentUrls: [] },
    });
    const previousMnd = previousSnapshot.sources.find(
      (source: { id: string }) => source.id === 'taiwan-mnd',
    );
    let clock = 0;
    const mndRequests: string[] = [];
    const fetchFn = async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('mod.go.jp')) return new Response(fixture('jmod-homepage.html'));
      mndRequests.push(url);
      if (url.includes('plaactlist')) return new Response(mndListWithCount(1));
      clock = MND_OUTBOUND_BUDGET_MS;
      if (failure === 'timeout') throw new Error('request timeout');
      return new Response(mndDetailWithoutPublicationMetadata());
    };

    const snapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn,
      now: Date.parse(retrievedAt),
      previousSnapshot,
      nowFn: () => clock,
      sleepFn: async () => {},
    });
    const mnd = snapshot.sources.find((source: { id: string }) => source.id === 'taiwan-mnd');

    assert.equal(mndRequests.length, 2);
    assert.equal(mnd?.requestCount, mndRequests.length);
    assert.equal(mnd?.transportStatus, 'error');
    assert.ok(mnd?.errorCodes.includes(failure === 'timeout' ? 'TIMEOUT' : 'MND_PUBLICATION_METADATA_MISSING'));
    assert.ok(mnd?.errorCodes.includes('OUTBOUND_BUDGET_EXHAUSTED'));
    assert.equal(mnd?.lastSuccessAt, previousMnd?.lastSuccessAt);
    assert.equal(
      snapshot.observations.filter((row: { sourceId: string }) => row.sourceId === 'taiwan-mnd').length,
      retained.length,
    );
  });
  }

  it('uses the full detail budget on first-run backfill when there are no rows to refresh', async () => {
    const list = mndListWithCount(MND_MAX_DETAIL_REQUESTS_PER_RUN);
    const detailCalls: string[] = [];
    const fetchFn = async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('mod.go.jp')) return new Response(fixture('jmod-homepage.html'));
      if (url.includes('plaactlist')) return new Response(list);
      detailCalls.push(url);
      return new Response(fixture('mnd-detail.html'));
    };

    const snapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn,
      now: Date.parse(retrievedAt),
      previousSnapshot: null,
      sleepFn: async () => {},
    });

    assert.equal(detailCalls.length, MND_MAX_DETAIL_REQUESTS_PER_RUN);
    assert.equal(snapshot.status, 'backfilling');
    assert.equal(snapshot.coverage.backfillComplete, false);
  });

  it('accumulates unique first-run backfill candidates across multiple list pages', async () => {
    const pageOne = mndListWithCount(MND_MAX_DETAIL_REQUESTS_PER_RUN / 2, 90_000);
    const pageTwo = mndListWithCount(MND_MAX_DETAIL_REQUESTS_PER_RUN / 2, 91_000);
    const detailCalls: string[] = [];
    const fetchFn = async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('mod.go.jp')) return new Response(fixture('jmod-homepage.html'));
      if (url.endsWith('/plaactlist')) return new Response(pageOne);
      if (url.endsWith('/plaactlist/2')) return new Response(pageTwo);
      detailCalls.push(url);
      return new Response(fixture('mnd-detail.html'));
    };

    await fetchCrossStraitActivitySnapshot({
      fetchFn,
      now: Date.parse(retrievedAt),
      previousSnapshot: null,
      sleepFn: async () => {},
    });

    assert.equal(detailCalls.length, MND_MAX_DETAIL_REQUESTS_PER_RUN);
    assert.equal(detailCalls.some((url) => url.endsWith('/90000')), true);
    assert.equal(detailCalls.some((url) => url.endsWith('/91000')), true);
  });

  it('reserves bounded, deduplicated rotating detail refreshes for older known reports', async () => {
    const previousSnapshot = buildCrossStraitActivitySnapshot({
      generatedAt: retrievedAt,
      previousSnapshot: null,
      mndOutcome: {
        ok: true,
        requestCount: 0,
        observations: Array.from({ length: 28 }, (_, index) => mndObservationForDay(index + 1)),
      },
      japanOutcome: { ok: true, requestCount: 0, availableDocumentUrls: [] },
    });
    const detailCalls: string[] = [];
    const fetchFn = async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('mod.go.jp')) return new Response(fixture('jmod-homepage.html'));
      if (url.includes('plaactlist')) return new Response(fixture('mnd-list.html'));
      detailCalls.push(url);
      return new Response(fixture('mnd-detail.html'));
    };
    await fetchCrossStraitActivitySnapshot({
      fetchFn,
      now: Date.parse(retrievedAt),
      previousSnapshot,
      sleepFn: async () => {},
    });
    const olderRefreshes = detailCalls.filter((url) => !url.endsWith('/87151') && !url.endsWith('/87105') && !url.endsWith('/87086'));
    assert.equal(new Set(detailCalls).size, detailCalls.length);
    assert.ok(olderRefreshes.length > 0);
    assert.ok(olderRefreshes.length <= MND_REFRESH_DETAIL_REQUESTS_PER_RUN);
    assert.ok(detailCalls.length <= MND_MAX_DETAIL_REQUESTS_PER_RUN);
  });

  it('accepts an advanced publication date only for a rotating correction refresh', async () => {
    const original = parseTaiwanMndDetail(fixture('mnd-detail.html'), {
      sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/99999',
      retrievedAt,
      expectedPublicationDay: '2026-07-25',
    });
    const previousSnapshot = buildCrossStraitActivitySnapshot({
      generatedAt: retrievedAt,
      previousSnapshot: null,
      mndOutcome: { ok: true, requestCount: 1, observations: [original] },
      japanOutcome: { ok: true, requestCount: 0, availableDocumentUrls: [] },
    });
    const fetchFn = async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('mod.go.jp')) return new Response(fixture('jmod-homepage.html'));
      if (url.includes('plaactlist')) return new Response(fixture('mnd-list.html'));
      if (url.endsWith('/99999')) return new Response(fixture('mnd-detail-corrected.html'));
      return new Response(fixture('mnd-detail.html'));
    };
    const correctedSnapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn,
      now: Date.parse('2026-07-26T09:00:00.000Z'),
      previousSnapshot,
      sleepFn: async () => {},
    });
    const corrected = correctedSnapshot.observations.find(
      (row: { sourceUrl?: string }) => row.sourceUrl?.endsWith('/99999'),
    );
    assert.equal(corrected?.publicationTime, '2026-07-26');
    assert.equal(corrected?.categories.plaAircraftSorties, 30);
    assert.equal(corrected?.revision.state, 'corrected');
    assert.equal(corrected?.history.length, 1);
  });

  it('rejects a rotating correction when a known URL moves to another reporting day', () => {
    const movedWindow = fixture('mnd-detail-corrected.html').replace(
      '6 a.m. Jul. 24 (Fri.) to 6 a.m. Jul. 25 (Sat.) (UTC+8)',
      '6 a.m. Jul. 25 (Sat.) to 6 a.m. Jul. 26 (Sun.) (UTC+8)',
    );
    assert.throws(
      () => parseTaiwanMndDetail(movedWindow, {
        sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/99999',
        retrievedAt: '2026-07-26T09:00:00.000Z',
        expectedPublicationDay: '2026-07-25',
        allowPublicationAdvance: true,
        expectedReportingDay: '2026-07-25',
      }),
      /MND_REPORTING_DAY_MISMATCH/,
    );
  });

  it('rejects a rediscovered page-one URL when its reporting day changes', async () => {
    const original = parseTaiwanMndDetail(fixture('mnd-detail.html'), {
      sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
      retrievedAt,
      expectedPublicationDay: '2026-07-25',
    });
    const previousSnapshot = buildCrossStraitActivitySnapshot({
      generatedAt: retrievedAt,
      previousSnapshot: null,
      mndOutcome: { ok: true, requestCount: 1, observations: [original] },
      japanOutcome: { ok: true, requestCount: 0, availableDocumentUrls: [] },
    });
    const movedWindow = fixture('mnd-detail.html').replace(
      '6 a.m. Jul. 24 (Fri.) to 6 a.m. Jul. 25 (Sat.) (UTC+8)',
      '6 a.m. Jul. 25 (Sat.) to 6 a.m. Jul. 26 (Sun.) (UTC+8)',
    );
    const fetchFn = async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('mod.go.jp')) return new Response(fixture('jmod-homepage.html'));
      if (url.includes('plaactlist')) return new Response(fixture('mnd-list.html'));
      if (url.endsWith('/87151')) return new Response(movedWindow);
      return new Response(fixture('mnd-detail.html'));
    };
    const snapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn,
      now: Date.parse('2026-07-26T09:00:00.000Z'),
      previousSnapshot,
      sleepFn: async () => {},
    });
    const knownUrlRows = snapshot.observations.filter(
      (row: { sourceUrl?: string }) => row.sourceUrl?.endsWith('/87151'),
    );
    assert.equal(knownUrlRows.length, 1);
    assert.equal(knownUrlRows[0].reportingDay, '2026-07-25');
    assert.ok(snapshot.sources[0].refreshErrorCodes.includes('MND_REPORTING_DAY_MISMATCH'));
  });

  it('publishes long-lived history with freshness anchored to the latest reporting window', () => {
    const older = mndObservationForDay(1);
    const newer = mndObservationForDay(2);
    assert.equal(CROSS_STRAIT_ACTIVITY_TTL_SECONDS, 180 * 24 * 60 * 60);
    assert.equal(CROSS_STRAIT_ACTIVITY_MAX_CONTENT_AGE_MIN, 3 * 24 * 60);
    assert.deepEqual(crossStraitActivityContentMeta({ observations: [older, newer] }), {
      newestItemAt: Date.parse(newer.reportingPeriod.end),
      oldestItemAt: Date.parse(older.reportingPeriod.end),
    });
    assert.equal(
      crossStraitActivityContentMeta({ observations: REVIEWED_JAPAN_MOD_OBSERVATIONS }),
      null,
    );
  });

  it('degrades transport when any staged MND request fails instead of hiding partial collection', async () => {
    const fetchFn = async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/plaactlist')) {
        return new Response(fixture('mnd-list.html'));
      }
      if (url.includes('/plaactlist/')) {
        throw new Error('HTTP_503');
      }
      if (url.includes('mnd.gov.tw')) {
        return new Response(fixture('mnd-detail.html'));
      }
      return new Response(fixture('jmod-homepage.html'));
    };
    const snapshot = await fetchCrossStraitActivitySnapshot({
      fetchFn,
      now: Date.parse(retrievedAt),
      previousSnapshot: null,
      sleepFn: async () => {},
    });

    assert.equal(snapshot.status, 'degraded');
    assert.equal(snapshot.sources[0].transportStatus, 'error');
    assert.ok(snapshot.sources[0].errorCodes.includes('HTTP_503'));
    assert.ok(snapshot.observations.some((row: { sourceId: string }) => row.sourceId === 'taiwan-mnd'));
  });

  it('rejects malformed retained records at the publication gate', () => {
    const observation = parseTaiwanMndDetail(fixture('mnd-detail.html'), {
      sourceUrl: 'https://www.mnd.gov.tw/en/News/PLAAct/87151',
      retrievedAt,
      expectedPublicationDay: '2026-07-25',
    });
    const snapshot = buildCrossStraitActivitySnapshot({
      generatedAt: retrievedAt,
      previousSnapshot: null,
      mndOutcome: { ok: true, requestCount: 2, observations: [observation] },
      japanOutcome: { ok: true, requestCount: 1, availableDocumentUrls: [] },
    });
    assert.equal(validateCrossStraitActivitySnapshot(snapshot), true);
    snapshot.observations[0].categories.plaAircraftSorties = -1;
    assert.equal(validateCrossStraitActivitySnapshot(snapshot), false);
  });

  it('drops malformed retained rows and preserves source success timestamps during transport failure', () => {
    const valid = mndObservationForDay(1);
    const malformed = {
      ...mndObservationForDay(2),
      sourceUrl: 'https://example.com/not-an-admitted-source',
    };
    const previousSnapshot = {
      observations: [valid, malformed],
      sources: [
        { id: 'taiwan-mnd', lastSuccessAt: '2026-07-24T08:00:00.000Z' },
        { id: 'japan-mod', lastSuccessAt: '2026-07-23T08:00:00.000Z' },
      ],
    };
    const snapshot = buildCrossStraitActivitySnapshot({
      generatedAt: retrievedAt,
      previousSnapshot,
      mndOutcome: { ok: false, requestCount: 1, observations: [], errorCodes: ['TIMEOUT'] },
      japanOutcome: { ok: false, requestCount: 1, availableDocumentUrls: [], errorCodes: ['HTTP_503'] },
    });
    const retainedMnd = snapshot.observations.filter(
      (row: { sourceId: string }) => row.sourceId === 'taiwan-mnd',
    );

    assert.deepEqual(retainedMnd.map((row: { id: string }) => row.id), [valid.id]);
    assert.equal(snapshot.sources[0].lastSuccessAt, '2026-07-24T08:00:00.000Z');
    assert.equal(snapshot.sources[1].lastSuccessAt, '2026-07-23T08:00:00.000Z');
    assert.equal(snapshot.status, 'degraded');
  });

  it('launches the shared operational-activity family only with domain fixtures', () => {
    assert.equal(
      DECISION_SIGNAL_PROVENANCE_FAMILY_REGISTRATIONS.operational_activity_record.launchStatus,
      'launched',
    );
  });
});
