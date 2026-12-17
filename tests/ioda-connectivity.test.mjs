import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { resolveFetchDeadlineMs } from '../scripts/_seed-utils.mjs';
import {
  BAND_THRESHOLDS,
  IODA_DATASOURCES,
  IODA_WATCHLIST,
  MAX_READING_AGE_MS,
  MIN_KNOWN_POINTS,
  bandForRatio,
  buildCountryRecord,
  combineCountry,
  indexSeriesByCountry,
  pickSeries,
  rawSignalsBatchUrl,
  rawSignalsUrl,
  scoreSeries,
} from '../scripts/lib/ioda-connectivity.mjs';
import {
  IODA_ACTIVATION_KEY,
  IODA_BATCH_SIZE,
  IODA_LOCK_TTL_MS,
  IODA_PUBLISH_RESERVE_MS,
  IODA_REQUEST_TIMEOUT_MS,
  MIN_MEASURED_SHARE,
  declareRecords,
  fetchIodaConnectivity,
  markIodaActivated,
  sleepWithSignal,
  validate,
} from '../scripts/seed-ioda-connectivity.mjs';

const STEP = 1800;
const FROM = 1_800_000_000;

/** A series whose newest bin ends at `nowMs`, with `values` in time order. */
function series(values, { step = STEP, from = FROM } = {}) {
  return { datasource: 'bgp', from, step, values };
}
const endOf = (s) => (s.from + (s.values.length - 1) * s.step) * 1000;

describe('IODA band edges', () => {
  it('maps each threshold to the band at or above it', () => {
    assert.equal(bandForRatio(1.2), 'normal');
    assert.equal(bandForRatio(BAND_THRESHOLDS.degraded), 'normal');
    assert.equal(bandForRatio(0.9499), 'degraded');
    assert.equal(bandForRatio(BAND_THRESHOLDS.outage), 'degraded');
    assert.equal(bandForRatio(0.7999), 'outage');
    assert.equal(bandForRatio(BAND_THRESHOLDS.blackout), 'outage');
    assert.equal(bandForRatio(0.4999), 'blackout');
    assert.equal(bandForRatio(0), 'blackout');
  });

  it('decides on the raw ratio, so 0.9496 is degraded even though it rounds to 95%', () => {
    assert.equal(bandForRatio(0.9496), 'degraded');
  });

  it('reads a non-finite ratio as unknown', () => {
    assert.equal(bandForRatio(Number.NaN), 'unknown');
    assert.equal(bandForRatio(Number.POSITIVE_INFINITY), 'unknown');
  });
});

describe('IODA series scoring', () => {
  it('scores the median of the newest three known readings against the older median', () => {
    const s = series([...Array(20).fill(100), 40, 40, 40]);
    const score = scoreSeries(s, endOf(s));
    assert.equal(score.band, 'blackout');
    assert.equal(score.ratio, 0.4);
    assert.equal(score.baseline, 100);
    assert.equal(score.current, 40);
  });

  it('ignores one bad probe round among the newest three readings', () => {
    const s = series([...Array(20).fill(100), 100, 100, 10]);
    assert.equal(scoreSeries(s, endOf(s)).band, 'normal');
  });

  it('skips null bins: trailing nulls do not count as readings and gaps do not break the median', () => {
    const values = [...Array(20).fill(100)];
    values[5] = null;
    values[6] = null;
    const s = series([...values, 70, null, 70, 70, null, null]);
    const score = scoreSeries(s, endOf(s));
    assert.equal(score.band, 'outage');
    assert.equal(score.ratio, 0.7);
    // Timed by the newest KNOWN bin, two steps before the end of the series.
    assert.equal(score.latestAt, endOf(s) - 2 * STEP * 1000);
    assert.equal(score.points, 21);
  });

  it(`needs at least ${MIN_KNOWN_POINTS} known points`, () => {
    const short = series([...Array(MIN_KNOWN_POINTS - 1).fill(100), null, null]);
    assert.deepEqual(
      { band: scoreSeries(short, endOf(short)).band, reason: scoreSeries(short, endOf(short)).reason },
      { band: 'unknown', reason: 'too-few-points' },
    );
    const enough = series(Array(MIN_KNOWN_POINTS).fill(100));
    assert.equal(scoreSeries(enough, endOf(enough)).band, 'normal');
  });

  it('reads a newest known reading older than six hours as unknown, not normal', () => {
    const s = series(Array(30).fill(100));
    const fresh = scoreSeries(s, endOf(s) + MAX_READING_AGE_MS);
    assert.equal(fresh.band, 'normal');
    const stale = scoreSeries(s, endOf(s) + MAX_READING_AGE_MS + 1);
    assert.equal(stale.band, 'unknown');
    assert.equal(stale.reason, 'stale');
  });

  it('reads a series that went null for more than six hours as unknown', () => {
    const s = series([...Array(30).fill(100), ...Array(13).fill(null)]);
    assert.equal(scoreSeries(s, endOf(s)).reason, 'stale');
  });

  it('reads a zero baseline as unknown instead of dividing by it', () => {
    const s = series([...Array(20).fill(0), 5, 5, 5]);
    assert.equal(scoreSeries(s, endOf(s)).reason, 'zero-baseline');
  });

  it('reads a missing or malformed series as unknown', () => {
    assert.equal(scoreSeries(null, 0).band, 'unknown');
    assert.equal(scoreSeries({ from: FROM, step: 0, values: [1] }, 0).reason, 'bad-timebase');
  });
});

describe('IODA worse-of-two rule', () => {
  it('takes the worse of the two datasources', () => {
    assert.equal(combineCountry({ 'ping-slash24': { band: 'normal' }, bgp: { band: 'outage' } }), 'outage');
    assert.equal(combineCountry({ 'ping-slash24': { band: 'blackout' }, bgp: { band: 'degraded' } }), 'blackout');
    assert.equal(combineCountry({ 'ping-slash24': { band: 'normal' }, bgp: { band: 'normal' } }), 'normal');
  });

  it('lets an unknown datasource abstain, and reads both unknown as unknown', () => {
    assert.equal(combineCountry({ 'ping-slash24': { band: 'unknown' }, bgp: { band: 'degraded' } }), 'degraded');
    assert.equal(combineCountry({ 'ping-slash24': { band: 'unknown' }, bgp: null }), 'unknown');
  });

  it('publishes per-datasource detail with the country band', () => {
    const record = buildCountryRecord('IR', 'Iran', {
      'ping-slash24': { band: 'outage', ratio: 0.71234567, latestAt: 5, points: 40, reason: '' },
      bgp: { band: 'unknown', ratio: null, reason: 'stale', points: 40, latestAt: 1 },
    });
    assert.equal(record.band, 'outage');
    assert.equal(record.activeProbing.ratio, 0.7123);
    assert.equal(record.bgp.band, 'unknown');
    assert.equal(record.bgp.ratio, 0);
    assert.equal(record.bgp.reason, 'stale');
  });

  it('never publishes a ratio that rounds up across its band threshold', () => {
    for (const [raw, threshold] of [[0.94996, 0.95], [0.79996, 0.8], [0.49996, 0.5]]) {
      const record = buildCountryRecord('TD', 'Chad', {
        'ping-slash24': { band: bandForRatio(raw), ratio: raw, latestAt: 5, points: 40, reason: '' },
      });
      assert.ok(record.activeProbing.ratio < threshold, `${raw} published as ${record.activeProbing.ratio}`);
      assert.equal(bandForRatio(record.activeProbing.ratio), record.activeProbing.band);
    }
    const exact = buildCountryRecord('TD', 'Chad', {
      'ping-slash24': { band: 'normal', ratio: 0.95, latestAt: 5, points: 40, reason: '' },
    });
    assert.equal(exact.activeProbing.ratio, 0.95);
  });
});

describe('IODA Afghanistan shutdown fixture (2025-09-30)', () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/ioda-af-shutdown-2025-09-30.json', import.meta.url), 'utf8'));

  it('reads the nationwide shutdown as a blackout on both datasources', () => {
    const probing = scoreSeries(pickSeries(fixture, 'ping-slash24'), fixture.nowMs);
    const bgp = scoreSeries(pickSeries(fixture, 'bgp'), fixture.nowMs);
    assert.equal(probing.band, 'blackout');
    assert.equal(bgp.band, 'blackout');
    assert.ok(probing.ratio < 0.1, `active probing ratio ${probing.ratio}`);
    assert.ok(bgp.ratio < 0.2, `bgp ratio ${bgp.ratio}`);
    assert.equal(combineCountry({ 'ping-slash24': probing, bgp }), 'blackout');
  });
});

describe('IODA request URL and batch indexing', () => {
  it('asks for one datasource over 28 days at 2016 points', () => {
    const url = new URL(rawSignalsUrl('IR', 'bgp', 1_800_000_000_000));
    assert.equal(url.origin + url.pathname, 'https://api.ioda.inetintel.cc.gatech.edu/v2/signals/raw/country/IR');
    assert.equal(url.searchParams.get('datasource'), 'bgp');
    assert.equal(url.searchParams.get('until'), '1800000000');
    assert.equal(url.searchParams.get('from'), String(1_800_000_000 - 28 * 86_400));
    assert.equal(url.searchParams.get('maxPoints'), '2016');
  });

  it('batches country codes comma-separated in the path', () => {
    const url = new URL(rawSignalsBatchUrl(['IR', 'SY', 'YE'], 'ping-slash24', 1_800_000_000_000));
    assert.equal(url.origin + url.pathname, 'https://api.ioda.inetintel.cc.gatech.edu/v2/signals/raw/country/IR,SY,YE');
    assert.equal(url.searchParams.get('datasource'), 'ping-slash24');
    assert.equal(url.searchParams.get('maxPoints'), '2016');
  });

  it('indexes multi-country series by uppercase entityCode and ignores other datasources', () => {
    const firstIr = { entityCode: 'ir', datasource: 'bgp', from: FROM, step: STEP, values: [1, 2] };
    const dupIr = { entityCode: 'IR', datasource: 'bgp', from: FROM, step: STEP, values: [9, 9] };
    const sy = { entityCode: 'SY', datasource: 'bgp', from: FROM, step: STEP, values: [3, 4] };
    const otherDs = { entityCode: 'YE', datasource: 'ping-slash24', from: FROM, step: STEP, values: [5, 6] };
    const byCode = indexSeriesByCountry({ data: [[firstIr, otherDs], [dupIr], [sy]] }, 'bgp');
    assert.equal(byCode.size, 2);
    assert.equal(byCode.get('IR'), firstIr);
    assert.equal(byCode.get('SY'), sy);
    assert.equal(byCode.has('YE'), false);
  });
});

describe('IODA seeder fetch', () => {
  const NOW = (FROM + 40 * STEP) * 1000;
  const batchBody = (datasource, entries) => ({
    data: entries.map(([entityCode, values]) => [{ entityCode, datasource, from: FROM, step: STEP, values }]),
    error: null,
  });
  const okResponse = (payload) => ({ ok: true, status: 200, json: async () => payload });

  function fakeBatchFetch(plan = {}) {
    const calls = [];
    const fetchImpl = async (url) => {
      const u = new URL(url);
      const codes = decodeURIComponent(u.pathname.split('/').pop()).split(',');
      const datasource = u.searchParams.get('datasource');
      calls.push({ codes, datasource });
      const dsPlan = plan[datasource];
      if (dsPlan === 'fail') return { ok: false, status: 503, json: async () => ({}) };
      if (typeof dsPlan === 'number') return { ok: false, status: dsPlan, json: async () => ({}) };
      if (dsPlan === 'error-body') return okResponse({ data: [], error: 'bad request' });
      const entries = [];
      for (const code of codes) {
        const entry = plan[code]?.[datasource];
        if (entry === 'omit') continue;
        entries.push([code, entry ?? Array(41).fill(100)]);
      }
      return okResponse(batchBody(datasource, entries));
    };
    fetchImpl.calls = calls;
    return fetchImpl;
  }

  // IODA answers 400 to any request for more than 20 entities over more than
  // 7 days (enforced since 2026-12-16). The baseline needs 28 days.
  it('keeps every full-watchlist request inside the IODA entity cap for a 28-day window', async () => {
    const accepting = fakeBatchFetch();
    const fetchImpl = async (url) => {
      const u = new URL(url);
      const codes = u.pathname.split('/').pop().split(',');
      const days = (Number(u.searchParams.get('until')) - Number(u.searchParams.get('from'))) / 86_400;
      assert.equal(days, 28);
      if (codes.length > 20) {
        return {
          ok: false,
          status: 400,
          json: async () => ({ error: 'time range must not exceed 7 days when querying more than 20 entities', data: null }),
        };
      }
      return accepting(url);
    };
    const result = await fetchIodaConnectivity({ nowMs: NOW, retryDelayMs: 0, fetchImpl });
    assert.equal(result.measuredCount, IODA_WATCHLIST.length);
    for (const datasource of IODA_DATASOURCES) {
      assert.deepEqual(
        accepting.calls.filter((c) => c.datasource === datasource).flatMap((c) => c.codes),
        IODA_WATCHLIST.map(([code]) => code),
        `${datasource} must request every watchlist country exactly once`,
      );
    }
  });

  it('logs the reason IODA gives for a rejected request, and survives a non-JSON error page', async (t) => {
    const warnings = [];
    t.mock.method(console, 'warn', (line) => { warnings.push(String(line)); });
    const run = (json) => fetchIodaConnectivity({
      nowMs: NOW,
      retryDelayMs: 0,
      watchlist: [['IR', 'Iran'], ['SY', 'Syria']],
      fetchImpl: async () => ({ ok: false, status: 400, json }),
    }).then(() => null, (err) => err);

    assert.equal((await run(async () => ({ error: 'time range must not exceed 7 days' })))?.preservableFetchFailure, true);
    assert.match(warnings[0], /HTTP 400: "time range must not exceed 7 days"/);

    warnings.length = 0;
    await run(async () => ({ error: 'bad\n=== Done (1ms) ===' }));
    assert.ok(!warnings[0].includes('\n'), 'upstream text must not be able to start its own log line');

    warnings.length = 0;
    assert.equal((await run(async () => { throw new SyntaxError('Unexpected token <'); }))?.preservableFetchFailure, true);
    assert.match(warnings[0], /HTTP 400$/);
  });

  it('scores each country, keeps watchlist order, and marks omitted countries no-series', async () => {
    const result = await fetchIodaConnectivity({
      nowMs: NOW,
      retryDelayMs: 0,
      watchlist: [['IR', 'Iran'], ['MM', 'Myanmar'], ['SY', 'Syria'], ['YE', 'Yemen']],
      fetchImpl: fakeBatchFetch({
        IR: { bgp: [...Array(38).fill(100), 30, 30, 30] },
        SY: { 'ping-slash24': 'omit' },
        YE: { 'ping-slash24': 'omit', bgp: 'omit' },
      }),
    });
    const byCode = Object.fromEntries(result.countries.map((c) => [c.countryCode, c]));
    assert.equal(byCode.IR.band, 'blackout');
    assert.equal(byCode.IR.activeProbing.band, 'normal');
    assert.equal(byCode.MM.band, 'normal');
    assert.equal(byCode.SY.band, 'normal');
    assert.equal(byCode.SY.activeProbing.reason, 'no-series');
    assert.equal(byCode.YE.band, 'unknown');
    assert.equal(byCode.YE.activeProbing.reason, 'no-series');
    assert.equal(byCode.YE.bgp.reason, 'no-series');
    assert.equal(result.measuredCount, 3);
    assert.equal(declareRecords(result), 3);
    assert.ok(validate(result));
    assert.deepEqual(result.countries.map((c) => c.countryCode), ['IR', 'MM', 'SY', 'YE']);
  });

  it('gives both datasources a first turn before retrying a failed datasource, without refetching the winner', async () => {
    const seen = [];
    let pingAttempts = 0;
    const result = await fetchIodaConnectivity({
      nowMs: NOW,
      retryDelayMs: 0,
      watchlist: [['IR', 'Iran'], ['SY', 'Syria']],
      fetchImpl: async (url) => {
        const ds = new URL(url).searchParams.get('datasource');
        seen.push(ds);
        if (ds === 'ping-slash24' && ++pingAttempts === 1) {
          return { ok: false, status: 503, json: async () => ({}) };
        }
        return okResponse(batchBody(ds, [['IR', Array(41).fill(100)], ['SY', Array(41).fill(100)]]));
      },
    });
    assert.deepEqual(seen, ['ping-slash24', 'bgp', 'ping-slash24']);
    assert.equal(result.measuredCount, 2);
    assert.equal(result.countries[0].activeProbing.band, 'normal');
    assert.equal(result.countries[0].bgp.band, 'normal');
  });

  it('retries an empty or materially incomplete HTTP 200 batch and preserves last-good if coverage stays degraded', async () => {
    const seen = [];
    let pingAttempts = 0;
    const recovered = await fetchIodaConnectivity({
      nowMs: NOW,
      retryDelayMs: 0,
      watchlist: [['IR', 'Iran'], ['SY', 'Syria'], ['YE', 'Yemen']],
      fetchImpl: async (url) => {
        const ds = new URL(url).searchParams.get('datasource');
        seen.push(ds);
        if (ds === 'ping-slash24' && ++pingAttempts === 1) {
          return okResponse({ data: [], error: null });
        }
        return okResponse(batchBody(ds, [
          ['IR', Array(41).fill(100)],
          ['SY', Array(41).fill(100)],
          ['YE', Array(41).fill(100)],
        ]));
      },
    });
    assert.deepEqual(seen, ['ping-slash24', 'bgp', 'ping-slash24']);
    assert.equal(recovered.measuredCount, 3);
    assert.equal(recovered.countries[0].activeProbing.band, 'normal');

    const failedCalls = [];
    const error = await fetchIodaConnectivity({
      nowMs: NOW,
      retryDelayMs: 0,
      watchlist: [['IR', 'Iran'], ['SY', 'Syria'], ['YE', 'Yemen']],
      fetchImpl: async (url) => {
        const ds = new URL(url).searchParams.get('datasource');
        failedCalls.push(ds);
        if (ds === 'ping-slash24') return okResponse({ data: [], error: null });
        return okResponse(batchBody(ds, [
          ['IR', Array(41).fill(100)],
          ['SY', Array(41).fill(100)],
          ['YE', Array(41).fill(100)],
        ]));
      },
    }).then(() => null, (err) => err);
    assert.deepEqual(failedCalls, ['ping-slash24', 'bgp', 'ping-slash24']);
    assert.ok(error, 'a persistently empty datasource must preserve last-good rather than overwrite outages with single-feed normal');
    assert.match(error.message, /incomplete datasource coverage \(ping-slash24 0\/3\)/);
    assert.equal(error.preservableFetchFailure, true);
    assert.equal(error.nonRetryable, true);
  });

  it('rejects degraded all-unknown or single-datasource payloads in validate()', () => {
    const normal = { band: 'normal', ratio: 1, latestAt: NOW, points: 41, reason: '' };
    const unknown = { band: 'unknown', ratio: 0, latestAt: 0, points: 0, reason: 'fetch-failed' };
    assert.equal(validate({ countries: [] }), false);
    assert.equal(validate({
      countries: [
        { countryCode: 'IR', countryName: 'Iran', band: 'normal', activeProbing: unknown, bgp: normal },
        { countryCode: 'SY', countryName: 'Syria', band: 'normal', activeProbing: unknown, bgp: normal },
      ],
    }), false);
    assert.equal(validate({
      countries: [
        { countryCode: 'IR', countryName: 'Iran', band: 'normal', activeProbing: normal, bgp: normal },
        { countryCode: 'SY', countryName: 'Syria', band: 'unknown', activeProbing: unknown, bgp: unknown },
      ],
    }), true);
  });

  it('retries HTTP 408 timeouts and skips retries on permanent 4xx and non-200 2xx responses', async () => {
    let pingAttempts = 0;
    const seen = [];
    const result408 = await fetchIodaConnectivity({
      nowMs: NOW,
      retryDelayMs: 0,
      watchlist: [['IR', 'Iran'], ['SY', 'Syria']],
      fetchImpl: async (url) => {
        const ds = new URL(url).searchParams.get('datasource');
        seen.push(ds);
        if (ds === 'ping-slash24' && ++pingAttempts === 1) {
          return { ok: false, status: 408, json: async () => ({}) };
        }
        return okResponse(batchBody(ds, [['IR', Array(41).fill(100)], ['SY', Array(41).fill(100)]]));
      },
    });
    assert.deepEqual(seen, ['ping-slash24', 'bgp', 'ping-slash24']);
    assert.equal(result408.countries[0].activeProbing.band, 'normal');

    for (const status of [400, 202]) {
      const fetchImpl = fakeBatchFetch({ 'ping-slash24': status });
      const error = await fetchIodaConnectivity({
        nowMs: NOW,
        retryDelayMs: 0,
        watchlist: [['IR', 'Iran'], ['SY', 'Syria']],
        fetchImpl,
      }).then(() => null, (err) => err);
      assert.deepEqual(fetchImpl.calls.map((c) => c.datasource), ['ping-slash24', 'bgp']);
      assert.equal(error?.preservableFetchFailure, true);
      assert.match(error?.message ?? '', /incomplete datasource coverage \(ping-slash24 0\/2\)/);
    }
  });

  it('honors Retry-After on HTTP 429 (including >60s cooldowns that fit the budget) and skips futile retries', async () => {
    const futileCalls = [];
    const error = await fetchIodaConnectivity({
      nowMs: NOW,
      retryDelayMs: 0,
      watchlist: [['IR', 'Iran'], ['SY', 'Syria']],
      fetchDeadlineAtMs: Date.now() + IODA_PUBLISH_RESERVE_MS + 5_000,
      fetchImpl: async (url) => {
        const ds = new URL(url).searchParams.get('datasource');
        futileCalls.push(ds);
        if (ds === 'ping-slash24') {
          return { ok: false, status: 429, headers: { 'Retry-After': '120' }, json: async () => ({}) };
        }
        return okResponse(batchBody(ds, [['IR', Array(41).fill(100)], ['SY', Array(41).fill(100)]]));
      },
    }).then(() => null, (err) => err);
    assert.deepEqual(futileCalls, ['ping-slash24', 'bgp'], 'futile 120s Retry-After inside 5s budget must not retry');
    assert.equal(error?.preservableFetchFailure, true);

    const recordedSleeps = [];
    let pingAttempts = 0;
    const recovered = await fetchIodaConnectivity({
      nowMs: NOW,
      retryDelayMs: 2_000,
      watchlist: [['IR', 'Iran'], ['SY', 'Syria']],
      fetchDeadlineAtMs: Date.now() + IODA_PUBLISH_RESERVE_MS + 300_000,
      sleepImpl: async (ms) => { recordedSleeps.push(ms); },
      fetchImpl: async (url) => {
        const ds = new URL(url).searchParams.get('datasource');
        if (ds === 'ping-slash24' && ++pingAttempts === 1) {
          return { ok: false, status: 429, headers: { 'Retry-After': '120' }, json: async () => ({}) };
        }
        return okResponse(batchBody(ds, [['IR', Array(41).fill(100)], ['SY', Array(41).fill(100)]]));
      },
    });
    assert.equal(pingAttempts, 2);
    assert.equal(recovered.measuredCount, 2);
    assert.equal(recordedSleeps.length, 1);
    assert.ok(
      recordedSleeps[0] > 110_000 && recordedSleeps[0] <= 120_000,
      `expected full ~120s cooldown rather than 60s cap, got ${recordedSleeps[0]}ms`,
    );
  });

  it('falls back to pickSeries for a single-country payload that omits entityCode', async () => {
    const result = await fetchIodaConnectivity({
      nowMs: NOW,
      retryDelayMs: 0,
      watchlist: [['IR', 'Iran']],
      fetchImpl: async (url) => {
        const ds = new URL(url).searchParams.get('datasource');
        return okResponse({ data: [[{ datasource: ds, from: FROM, step: STEP, values: Array(41).fill(100) }]], error: null });
      },
    });
    assert.equal(result.measuredCount, 1);
    assert.equal(result.countries[0].activeProbing.band, 'normal');
    assert.equal(result.countries[0].bgp.band, 'normal');
  });

  it('chunks larger watchlists by batchSize in chunk-first order and preserves watchlist order', async () => {
    const fetchImpl = fakeBatchFetch({
      SY: { bgp: [...Array(38).fill(100), 60, 60, 60] },
    });
    const result = await fetchIodaConnectivity({
      nowMs: NOW,
      batchSize: 2,
      retryDelayMs: 0,
      watchlist: [['IR', 'Iran'], ['SY', 'Syria'], ['YE', 'Yemen']],
      fetchImpl,
    });
    assert.equal(fetchImpl.calls.length, 4);
    assert.deepEqual(fetchImpl.calls.map((c) => [c.datasource, c.codes]), [
      ['ping-slash24', ['IR', 'SY']],
      ['bgp', ['IR', 'SY']],
      ['ping-slash24', ['YE']],
      ['bgp', ['YE']],
    ]);
    assert.deepEqual(result.countries.map((c) => c.countryCode), ['IR', 'SY', 'YE']);
    assert.equal(result.countries[1].band, 'outage');
  });

  it(`refuses to publish when fewer than ${MIN_MEASURED_SHARE * 100}% of countries were measured`, async () => {
    await assert.rejects(
      fetchIodaConnectivity({
        nowMs: NOW,
        retryDelayMs: 0,
        watchlist: [['IR', 'Iran'], ['SY', 'Syria'], ['YE', 'Yemen']],
        fetchImpl: fakeBatchFetch({
          SY: { 'ping-slash24': 'omit', bgp: 'omit' },
          YE: { 'ping-slash24': 'omit', bgp: 'omit' },
        }),
      }),
      /only 0\/3 countries measured/,
    );
  });

  // An IODA outage keeps last-good and is not our fault: runSeed may exit 0
  // while last-good is fresh instead of painting every 30-minute tick CRASHED.
  it('marks a coverage shortfall as an upstream outage runSeed can ride out', async () => {
    const error = await fetchIodaConnectivity({
      nowMs: NOW,
      retryDelayMs: 0,
      watchlist: [['SY', 'Syria'], ['YE', 'Yemen']],
      fetchImpl: fakeBatchFetch({
        'ping-slash24': 'fail',
        bgp: 'fail',
      }),
    }).then(() => null, (err) => err);
    assert.ok(error, 'the shortfall must reject');
    assert.equal(error.preservableFetchFailure, true);
    assert.equal(error.nonRetryable, true);
    const source = readFileSync(new URL('../scripts/seed-ioda-connectivity.mjs', import.meta.url), 'utf8');
    assert.match(source, /allowPreservedFetchFailure: true/);
  });

  it('retries the activation marker and fails the run if it never lands', async () => {
    const calls = [];
    let failures = 1;
    const flaky = async (_url, _token, command) => {
      calls.push(command);
      if (failures-- > 0) throw new Error('redis blip');
      return 'OK';
    };
    await markIodaActivated('u', 't', { command: flaky, delayMs: 0 });
    assert.deepEqual(calls.at(-1), ['SET', IODA_ACTIVATION_KEY, '1']);
    assert.equal(calls.length, 2);

    const down = async () => { throw new Error('redis down'); };
    await assert.rejects(markIodaActivated('u', 't', { command: down, delayMs: 0 }), /redis down/,
      'a swallowed failure would leave health soft after the payload expires');
  });

  // A slow IODA spell once ran 98 requests at 20s each past runSeed's 360s
  // fetch race, which exits 75 and paints the cron CRASHED. The batched sweep
  // must fit every retry pass inside the budget and stop cleanly at the reserve.
  describe('run deadline and retry backoff', () => {
    // Settles only when its signal aborts, like a request IODA never answers.
    const hangs = (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    });

    // Not every attempt fits: 6 requests x 2 attempts x 80s is past the budget,
    // and the budget abort handles that. What must fit is enough first-pass
    // requests, each at its full timeout, to publish on both datasources.
    it('fits a publishable first pass inside the sweep budget even when every request takes its full timeout', () => {
      const minCountries = Math.ceil(IODA_WATCHLIST.length * MIN_MEASURED_SHARE);
      const chunksToPublish = Math.ceil(minCountries / IODA_BATCH_SIZE);
      const worstCaseMs = chunksToPublish * IODA_DATASOURCES.length * IODA_REQUEST_TIMEOUT_MS;
      const fetchDeadlineMs = resolveFetchDeadlineMs({ lockTtlMs: IODA_LOCK_TTL_MS });
      const sweepBudgetMs = fetchDeadlineMs - IODA_PUBLISH_RESERVE_MS;
      assert.ok(worstCaseMs < sweepBudgetMs, `worst-case ${worstCaseMs}ms must stay under ${sweepBudgetMs}ms budget`);
    });

    it('waits retryDelayMs on positive backoff and succeeds on pass 2', async () => {
      let pingAttempts = 0;
      const started = Date.now();
      const result = await fetchIodaConnectivity({
        nowMs: NOW,
        retryDelayMs: 30,
        watchlist: [['IR', 'Iran'], ['SY', 'Syria']],
        fetchImpl: async (url) => {
          const ds = new URL(url).searchParams.get('datasource');
          if (ds === 'ping-slash24' && ++pingAttempts === 1) {
            return { ok: false, status: 503, json: async () => ({}) };
          }
          return okResponse(batchBody(ds, [['IR', Array(41).fill(100)], ['SY', Array(41).fill(100)]]));
        },
      });
      assert.ok(Date.now() - started >= 20, 'positive retryDelayMs must actually sleep before pass 2');
      assert.equal(pingAttempts, 2);
      assert.equal(result.measuredCount, 2);
    });

    it('wakes sleepWithSignal immediately on abort even when substantial sleep time remains', async () => {
      const immediateStart = Date.now();
      await sleepWithSignal(10_000, AbortSignal.abort(new Error('already aborted')));
      assert.ok(Date.now() - immediateStart < 200, 'already-aborted signal must resolve immediately');

      const controller = new AbortController();
      const started = Date.now();
      const abortTimer = setTimeout(() => controller.abort(new Error('stop')), 30);
      try {
        await sleepWithSignal(10_000, controller.signal);
      } finally {
        clearTimeout(abortTimer);
      }
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 1_000, `abort must wake 10s sleep early, elapsed=${elapsed}ms`);
    });

    it('stops before pass 2 without retrying once the run budget expires during backoff', async () => {
      let calls = 0;
      const started = Date.now();
      const error = await fetchIodaConnectivity({
        nowMs: NOW,
        retryDelayMs: 10_000,
        watchlist: [['IR', 'Iran'], ['SY', 'Syria']],
        fetchDeadlineAtMs: started + IODA_PUBLISH_RESERVE_MS + 80,
        fetchImpl: async () => {
          calls += 1;
          return { ok: false, status: 503, json: async () => ({}) };
        },
      }).then(() => null, (err) => err);
      assert.ok(error, 'shortfall after aborted backoff must reject');
      assert.ok(Date.now() - started < 1_000, 'sleepWithSignal must wake on budget abort rather than sleeping 10s');
      assert.equal(calls, 2, 'pass 2 must not fire once budget aborts during backoff');
      assert.equal(error.preservableFetchFailure, true);
      assert.equal(error.nonRetryable, true);
    });

    it('retries after a per-request requestTimeoutMs abort and recovers on pass 2', async () => {
      let pingAttempts = 0;
      const result = await fetchIodaConnectivity({
        nowMs: NOW,
        requestTimeoutMs: 30,
        retryDelayMs: 0,
        watchlist: [['IR', 'Iran'], ['SY', 'Syria']],
        fetchImpl: async (url, init) => {
          const ds = new URL(url).searchParams.get('datasource');
          if (ds === 'ping-slash24' && ++pingAttempts === 1) return hangs(url, init);
          return okResponse(batchBody(ds, [['IR', Array(41).fill(100)], ['SY', Array(41).fill(100)]]));
        },
      });
      assert.equal(pingAttempts, 2);
      assert.equal(result.measuredCount, 2);
      assert.equal(result.countries[0].activeProbing.band, 'normal');
    });

    it('aborts hung requests in time and publishes chunks already measured on both datasources', async () => {
      const started = Date.now();
      const result = await fetchIodaConnectivity({
        nowMs: NOW,
        batchSize: 2,
        retryDelayMs: 0,
        watchlist: [['IR', 'Iran'], ['SY', 'Syria'], ['YE', 'Yemen']],
        fetchDeadlineAtMs: started + IODA_PUBLISH_RESERVE_MS + 200,
        fetchImpl: async (url, init) => {
          const u = new URL(url);
          if (u.pathname.endsWith('/YE')) return hangs(url, init);
          const ds = u.searchParams.get('datasource');
          return okResponse(batchBody(ds, [['IR', Array(41).fill(100)], ['SY', Array(41).fill(100)]]));
        },
      });
      assert.ok(Date.now() - started < 2_000, 'the sweep must end at the budget, not at the 80s request timeout');
      assert.equal(result.measuredCount, 2);
      const ye = result.countries.find((c) => c.countryCode === 'YE');
      assert.equal(ye.band, 'unknown');
      assert.equal(ye.activeProbing.reason, 'fetch-failed');
      assert.equal(ye.bgp.reason, 'fetch-failed');
    });

    it('does not let a stalled error body spend the budget of the requests behind it', async () => {
      const started = Date.now();
      const result = await fetchIodaConnectivity({
        nowMs: NOW,
        batchSize: 2,
        retryDelayMs: 0,
        errorBodyTimeoutMs: 20,
        watchlist: [['YE', 'Yemen'], ['ZW', 'Zimbabwe'], ['IR', 'Iran'], ['SY', 'Syria']],
        fetchDeadlineAtMs: started + IODA_PUBLISH_RESERVE_MS + 1_000,
        fetchImpl: async (url, init) => {
          const u = new URL(url);
          if (u.pathname.endsWith('/YE,ZW')) return { ok: false, status: 400, json: () => hangs(url, init) };
          return okResponse(batchBody(u.searchParams.get('datasource'), [['IR', Array(41).fill(100)], ['SY', Array(41).fill(100)]]));
        },
      });
      assert.equal(result.measuredCount, 2);
      assert.ok(Date.now() - started < 900);
    });

    it('rides out on last-good without retrying when the budget leaves too few countries', async () => {
      let calls = 0;
      const started = Date.now();
      const error = await fetchIodaConnectivity({
        nowMs: NOW,
        retryDelayMs: 0,
        watchlist: [['IR', 'Iran'], ['SY', 'Syria']],
        fetchDeadlineAtMs: started + IODA_PUBLISH_RESERVE_MS + 150,
        fetchImpl: (url, init) => { calls += 1; return hangs(url, init); },
      }).then(() => null, (err) => err);
      assert.ok(error, 'the shortfall must reject');
      assert.ok(Date.now() - started < 2_000);
      assert.equal(error.preservableFetchFailure, true);
      assert.equal(error.nonRetryable, true, 'a retry would start a sweep with no time left');
      assert.match(error.message, /1 skipped at the run budget/);
      assert.equal(calls, 1, `requests after the budget ran out: ${calls}`);
    });

    it('runs the production sweep against runSeed\'s fetch deadline', () => {
      const source = readFileSync(new URL('../scripts/seed-ioda-connectivity.mjs', import.meta.url), 'utf8');
      assert.match(source, /\(\{ fetchDeadlineAtMs \}\) => fetchIodaConnectivity\(\{ fetchDeadlineAtMs \}\)/,
        'without the deadline the sweep has no budget and can outrun the fetch race again');
    });

    it('sends no request once the budget is spent', async () => {
      let calls = 0;
      const error = await fetchIodaConnectivity({
        nowMs: NOW,
        retryDelayMs: 0,
        watchlist: [['IR', 'Iran']],
        fetchDeadlineAtMs: Date.now() + IODA_PUBLISH_RESERVE_MS - 1,
        fetchImpl: async () => { calls += 1; return okResponse({}); },
      }).then(() => null, (err) => err);
      assert.equal(calls, 0);
      assert.equal(error?.preservableFetchFailure, true);
      assert.match(error?.message ?? '', /2 skipped at the run budget/);
    });
  });

  it('treats an IODA error body as a failed request and retries it', async () => {
    const fetchImpl = fakeBatchFetch({ bgp: 'error-body' });
    const error = await fetchIodaConnectivity({
      nowMs: NOW,
      retryDelayMs: 0,
      watchlist: [['IR', 'Iran'], ['SY', 'Syria']],
      fetchImpl,
    }).then(() => null, (err) => err);
    assert.deepEqual(fetchImpl.calls.map((c) => c.datasource), ['ping-slash24', 'bgp', 'bgp']);
    assert.equal(error?.preservableFetchFailure, true);
    assert.match(error?.message ?? '', /incomplete datasource coverage \(bgp 0\/2\)/);
  });
});
