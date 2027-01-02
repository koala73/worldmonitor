import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { raceFetchDeadline, resolveFetchDeadlineMs } from '../scripts/_seed-utils.mjs';
import {
  BAND_THRESHOLDS,
  IODA_DATASOURCES,
  IODA_WATCHLIST,
  MAX_READING_AGE_MS,
  MIN_KNOWN_POINTS,
  bandForRatio,
  buildCountryRecord,
  combineCountry,
  computeBaseline,
  indexSeriesByCountry,
  pickSeries,
  rawSignalsBatchUrl,
  rawSignalsUrl,
  scoreSeries,
} from '../scripts/lib/ioda-connectivity.mjs';
import {
  IODA_ACTIVATION_KEY,
  IODA_BASELINE_KEY,
  IODA_BASELINE_MAX_AGE_MS,
  IODA_BASELINE_RECHECK_MS,
  IODA_BASELINE_REFRESH_MS,
  IODA_LOCK_TTL_MS,
  IODA_MAX_ATTEMPTS,
  IODA_PUBLISH_RESERVE_MS,
  IODA_READINGS_BATCH_SIZE,
  IODA_REQUEST_TIMEOUT_MS,
  IODA_RETRY_DELAY_MS,
  IODA_SAVE_TIMEOUT_MS,
  MIN_MEASURED_SHARE,
  declareRecords,
  fetchIodaConnectivity as fetchIoda,
  markIodaActivated,
  saveIodaBaselines,
  sleepWithSignal,
  validate,
} from '../scripts/seed-ioda-connectivity.mjs';

const STEP = 1800;
const FROM = 1_800_000_000;

/** A series whose newest bin ends at `nowMs`, with `values` in time order. */
function series(values, { step = STEP, from = FROM } = {}) {
  return { datasource: 'bgp', from, step, values };
}
/** Score a full window against its own baseline. */
const scoreWindow = (s, nowMs) => scoreSeries(s, computeBaseline(s), nowMs);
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
    const score = scoreWindow(s, endOf(s));
    assert.equal(score.band, 'blackout');
    assert.equal(score.ratio, 0.4);
    assert.equal(score.baseline, 100);
    assert.equal(score.current, 40);
  });

  it('ignores one bad probe round among the newest three readings', () => {
    const s = series([...Array(20).fill(100), 100, 100, 10]);
    assert.equal(scoreWindow(s, endOf(s)).band, 'normal');
  });

  it('skips null bins: trailing nulls do not count as readings and gaps do not break the median', () => {
    const values = [...Array(20).fill(100)];
    values[5] = null;
    values[6] = null;
    const s = series([...values, 70, null, 70, 70, null, null]);
    const score = scoreWindow(s, endOf(s));
    assert.equal(score.band, 'outage');
    assert.equal(score.ratio, 0.7);
    // Timed by the newest KNOWN bin, two steps before the end of the series.
    assert.equal(score.latestAt, endOf(s) - 2 * STEP * 1000);
    assert.equal(score.points, 21);
  });

  it(`needs at least ${MIN_KNOWN_POINTS} known points`, () => {
    const short = series([...Array(MIN_KNOWN_POINTS - 1).fill(100), null, null]);
    assert.deepEqual(
      { band: scoreWindow(short, endOf(short)).band, reason: scoreWindow(short, endOf(short)).reason },
      { band: 'unknown', reason: 'too-few-points' },
    );
    const enough = series(Array(MIN_KNOWN_POINTS).fill(100));
    assert.equal(scoreWindow(enough, endOf(enough)).band, 'normal');
  });

  it('reads a newest known reading older than six hours as unknown, not normal', () => {
    const s = series(Array(30).fill(100));
    const fresh = scoreWindow(s, endOf(s) + MAX_READING_AGE_MS);
    assert.equal(fresh.band, 'normal');
    const stale = scoreWindow(s, endOf(s) + MAX_READING_AGE_MS + 1);
    assert.equal(stale.band, 'unknown');
    assert.equal(stale.reason, 'stale');
  });

  it('reads a series that went null for more than six hours as unknown', () => {
    const s = series([...Array(30).fill(100), ...Array(13).fill(null)]);
    assert.equal(scoreWindow(s, endOf(s)).reason, 'stale');
  });

  it('reads a zero baseline as unknown instead of dividing by it', () => {
    const s = series([...Array(20).fill(0), 5, 5, 5]);
    assert.equal(scoreWindow(s, endOf(s)).reason, 'zero-baseline');
  });

  it('reads a missing or malformed series as unknown', () => {
    assert.equal(scoreWindow(null, 0).band, 'unknown');
    assert.equal(scoreSeries({ from: FROM, step: 0, values: [1] }, 0).reason, 'bad-timebase');
  });
});

describe('IODA short-window readings', () => {
  // IODA answers one day at a 5 or 10 minute step and 28 days at 30 minutes.
  it('averages finer readings into 30-minute bins, so three readings still span 90 minutes', () => {
    const s = series([
      ...Array(6).fill(100),
      90, 100, 110, 80, 80, 110, 10, 20, 30,
    ], { step: 600 });
    const score = scoreSeries(s, { baseline: 100, points: 1344 }, endOf(s));
    assert.equal(score.current, 90);
    assert.equal(score.band, 'degraded');
    assert.equal(score.points, 1344);
    // Timed by the newest sample, not by the start of its bin.
    assert.equal(score.latestAt, endOf(s));
    assert.equal(scoreSeries(s, { baseline: 100, points: 1344 }, endOf(s) + MAX_READING_AGE_MS).band, 'degraded');
  });

  it('does not call one bad half hour an outage', () => {
    const s = series([...Array(12).fill(100), 0, 0, 0], { step: 600 });
    assert.equal(scoreSeries(s, { baseline: 100, points: 1344 }, endOf(s)).band, 'normal');
  });

  it('reads a day with no known reading as stale, and fewer than three bins as too few', () => {
    const saved = { baseline: 100, points: 1344 };
    assert.equal(scoreSeries(series(Array(48).fill(null)), saved, endOf(series(Array(48)))).reason, 'stale');
    const two = series([...Array(46).fill(null), 10, 10]);
    assert.equal(scoreSeries(two, saved, endOf(two)).reason, 'too-few-points');
  });

  it('reads a missing baseline as fetch-failed, not normal', () => {
    const s = series(Array(48).fill(100));
    assert.equal(scoreSeries(s, undefined, endOf(s)).reason, 'fetch-failed');
  });

  // A feed that stays stalled for weeks loses its saved baselines too. Its
  // readings must still read stale, or the seeder stops counting the feed as
  // stalled and keeps last-good again.
  it('reads old or empty readings as stale even without a usable baseline', () => {
    const old = series(Array(48).fill(100));
    const empty = series(Array(48).fill(null));
    for (const saved of [undefined, { baseline: null, points: 3 }]) {
      assert.equal(scoreSeries(old, saved, endOf(old) + MAX_READING_AGE_MS + 1).reason, 'stale');
      assert.equal(scoreSeries(empty, saved, endOf(empty)).reason, 'stale');
    }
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
    const probing = scoreWindow(pickSeries(fixture, 'ping-slash24'), fixture.nowMs);
    const bgp = scoreWindow(pickSeries(fixture, 'bgp'), fixture.nowMs);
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
  /** Saved baselines of 100 for every watchlist country, `ageMs` old. */
  const savedBaselines = (ageMs = 0, entry = {}) => Object.fromEntries(IODA_DATASOURCES.map((ds) => [
    ds,
    Object.fromEntries(IODA_WATCHLIST.map(([code]) => [
      code, { baseline: 100, points: 1344, at: NOW - ageMs, dueAt: NOW - ageMs + IODA_BASELINE_REFRESH_MS, ...entry },
    ])),
  ]));
  /** With fresh saved baselines, so only the readings requests run. */
  const fetchIodaConnectivity = (options) => fetchIoda({ loadBaselines: async () => savedBaselines(), ...options });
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
      const days = (Number(u.searchParams.get('until')) - Number(u.searchParams.get('from'))) / 86_400;
      calls.push({ codes, datasource, days });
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
  const enforcingEntityCap = (inner) => async (url) => {
    const u = new URL(url);
    const days = (Number(u.searchParams.get('until')) - Number(u.searchParams.get('from'))) / 86_400;
    if (u.pathname.split('/').pop().split(',').length > 20 && days > 7) {
      return {
        ok: false,
        status: 400,
        json: async () => ({ error: 'time range must not exceed 7 days when querying more than 20 entities', data: null }),
      };
    }
    return inner(url);
  };

  it('fetches baselines in batches IODA accepts on the first run, and saves them', async () => {
    const inner = fakeBatchFetch();
    let saved;
    const result = await fetchIoda({
      nowMs: NOW,
      retryDelayMs: 0,
      fetchImpl: enforcingEntityCap(async (url) => {
        const response = await inner(url);
        const { days, codes, datasource } = inner.calls.at(-1);
        return days === 28 ? okResponse(batchBody(datasource, codes.map((code) => [code, Array(41).fill(200)]))) : response;
      }),
      saveBaselines: async (value) => { saved = value; },
    });
    assert.equal(result.measuredCount, IODA_WATCHLIST.length);
    assert.deepEqual(inner.calls.map((c) => c.days), [1, 1, 28, 28, 28, 28, 28, 28]);
    for (const datasource of IODA_DATASOURCES) {
      assert.deepEqual(
        inner.calls.filter((c) => c.datasource === datasource && c.days === 28).flatMap((c) => c.codes).sort(),
        IODA_WATCHLIST.map(([code]) => code).sort(),
      );
      assert.deepEqual(saved[datasource].IR, { baseline: 200, points: 41, at: NOW, dueAt: NOW + IODA_BASELINE_REFRESH_MS });
    }
    assert.equal(result.countries[0].bgp.ratio, 0.5);
  });

  it('asks only for the last day, once per datasource, while saved baselines are fresh', async () => {
    const fetchImpl = fakeBatchFetch({ IR: { bgp: Array(41).fill(40) } });
    const result = await fetchIoda({
      nowMs: NOW,
      fetchImpl,
      loadBaselines: async () => savedBaselines(IODA_BASELINE_REFRESH_MS - 1),
      saveBaselines: async () => assert.fail('nothing to save'),
    });
    assert.deepEqual(fetchImpl.calls.map((c) => [c.datasource, c.days, c.codes.length]), [
      ['ping-slash24', 1, IODA_WATCHLIST.length],
      ['bgp', 1, IODA_WATCHLIST.length],
    ]);
    // The whole day reads 40, so only the saved baseline can show the outage.
    assert.equal(result.countries.find((c) => c.countryCode === 'IR').bgp.band, 'blackout');
  });

  it('refreshes day-old baselines, and scores on the saved ones when the refresh fails', async () => {
    const run = async (ageMs, historyStatus) => {
      const calls = [];
      const inner = fakeBatchFetch();
      let saved = null;
      const outcome = await fetchIoda({
        nowMs: NOW,
        retryDelayMs: 0,
        maxAttempts: 1,
        loadBaselines: async () => savedBaselines(ageMs),
        saveBaselines: async (value) => { saved = value; },
        fetchImpl: async (url) => {
          const response = await inner(url);
          const { days } = inner.calls.at(-1);
          calls.push(days);
          return days === 28 && historyStatus ? { ok: false, status: historyStatus, json: async () => ({}) } : response;
        },
      }).then((value) => value, (err) => err);
      return { calls, saved, outcome };
    };
    const refreshed = await run(IODA_BASELINE_REFRESH_MS, 0);
    assert.equal(refreshed.calls.filter((d) => d === 28).length, 6);
    assert.equal(refreshed.saved.bgp.IR.at, NOW);

    const failed = await run(IODA_BASELINE_MAX_AGE_MS, 503);
    assert.equal(failed.outcome.measuredCount, IODA_WATCHLIST.length);
    assert.equal(failed.saved, null);

    const expired = await run(IODA_BASELINE_MAX_AGE_MS + 1, 503);
    assert.match(expired.outcome.message, /only 0\/49 countries measured/);
    assert.equal(expired.outcome.preservableFetchFailure, true);
  });

  it('keeps a usable baseline through a gap in IODA history, and rechecks an unusable one sooner', async () => {
    const watchlist = [['IR', 'Iran'], ['SY', 'Syria']];
    let saved;
    const run = (loadBaselines, fetchImpl) => fetchIoda({
      nowMs: NOW, retryDelayMs: 0, watchlist, fetchImpl, loadBaselines, saveBaselines: async (value) => { saved = value; },
    });
    const ageMs = IODA_BASELINE_REFRESH_MS;
    const sparse = { SY: { bgp: [...Array(36).fill(null), 100, 100, 100, 100, 100] } };
    const result = await run(async () => savedBaselines(ageMs), fakeBatchFetch(sparse));
    assert.deepEqual(saved.bgp.SY, { baseline: 100, points: 1344, at: NOW - ageMs, dueAt: NOW + IODA_BASELINE_RECHECK_MS });
    assert.equal(result.countries[1].bgp.band, 'normal');

    const first = await run(async () => null, fakeBatchFetch(sparse));
    assert.equal(saved.bgp.SY.baseline, null);
    assert.equal(first.countries[1].bgp.reason, 'too-few-points');

    assert.equal(saved.bgp.SY.dueAt, NOW + IODA_BASELINE_RECHECK_MS);

    // A zero median cannot be scored against, so it counts as unusable too.
    const zeroed = { SY: { bgp: [...Array(36).fill(0), 100, 100, 100, 100, 100] } };
    const kept = await run(async () => savedBaselines(ageMs), fakeBatchFetch(zeroed));
    assert.deepEqual(saved.bgp.SY, { baseline: 100, points: 1344, at: NOW - ageMs, dueAt: NOW + IODA_BASELINE_RECHECK_MS });
    assert.equal(kept.countries[1].bgp.band, 'normal');

    const zeroFirst = await run(async () => null, fakeBatchFetch(zeroed));
    assert.equal(saved.bgp.SY.dueAt, NOW + IODA_BASELINE_RECHECK_MS);
    assert.equal(zeroFirst.countries[1].bgp.reason, 'zero-baseline');
  });

  it('saves refreshed baselines even when the run falls short, and publishes when the save fails', async () => {
    let saved;
    const inner = fakeBatchFetch();
    const error = await fetchIoda({
      nowMs: NOW,
      retryDelayMs: 0,
      maxAttempts: 1,
      saveBaselines: async (value) => { saved = value; },
      fetchImpl: async (url) => {
        const response = await inner(url);
        const { days, codes } = inner.calls.at(-1);
        return days === 28 && codes[0] !== 'AF' ? { ok: false, status: 503, json: async () => ({}) } : response;
      },
    }).then(() => null, (err) => err);
    assert.match(error.message, /only 20\/49 countries measured/);
    assert.equal(Object.keys(saved.bgp).length, 20);

    const result = await fetchIoda({
      nowMs: NOW,
      fetchImpl: fakeBatchFetch(),
      saveBaselines: async () => { throw new Error('redis down'); },
    });
    assert.equal(result.measuredCount, IODA_WATCHLIST.length);
  });

  it('starts each run at a different baseline batch, so a failing one cannot hold up the rest forever', async () => {
    const firstBatches = new Set();
    for (let tick = 0; tick < 6; tick += 1) {
      const fetchImpl = fakeBatchFetch();
      // Runs are 30 minutes apart; the readings stay fresh for all six.
      await fetchIoda({ nowMs: NOW + tick * STEP * 1000, fetchImpl });
      const first = fetchImpl.calls.find((c) => c.days === 28);
      firstBatches.add(`${first.datasource} ${first.codes[0]}`);
    }
    assert.equal(firstBatches.size, 6);
  });

  it('publishes the readings when a baseline save hangs', async () => {
    const result = await raceFetchDeadline(fetchIoda({
      nowMs: NOW,
      fetchImpl: fakeBatchFetch(),
      saveTimeoutMs: 20,
      saveBaselines: () => new Promise(() => {}),
    }), 5_000, 'test');
    assert.equal(result.measuredCount, IODA_WATCHLIST.length);
    assert.ok(IODA_SAVE_TIMEOUT_MS < IODA_PUBLISH_RESERVE_MS);
  });

  it('saves baselines only while the run still holds the seed lock', async (t) => {
    const env = { UPSTASH_REDIS_REST_URL: 'https://redis.test', UPSTASH_REDIS_REST_TOKEN: 'token' };
    for (const [name, value] of Object.entries(env)) {
      const before = process.env[name];
      process.env[name] = value;
      t.after(() => { if (before === undefined) delete process.env[name]; else process.env[name] = before; });
    }
    let lockHolder = 'run-1';
    const stored = new Map();
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      const [command, , , lockKey, key, runId, , payload] = JSON.parse(init.body);
      assert.equal(command, 'EVAL', 'the save must go through the lock check');
      assert.equal(lockKey, 'seed-lock:infra:ioda-connectivity');
      const held = runId === lockHolder;
      if (held) stored.set(key, payload);
      return new Response(JSON.stringify({ result: held ? [1, ''] : [0, lockHolder] }));
    });
    await saveIodaBaselines({ bgp: {} }, 'run-1');
    assert.equal(stored.get(IODA_BASELINE_KEY), '{"bgp":{}}');

    lockHolder = 'run-2';
    await assert.rejects(saveIodaBaselines({ bgp: { IR: {} } }, 'run-1'), { name: 'SeedLockLostError' });
    assert.equal(stored.get(IODA_BASELINE_KEY), '{"bgp":{}}');
  });

  it('leaves the baseline refresh to a later run while readings are failing', async () => {
    const fetchImpl = fakeBatchFetch({ bgp: 'fail' });
    await assert.rejects(fetchIoda({
      nowMs: NOW,
      retryDelayMs: 0,
      fetchImpl,
      loadBaselines: async () => savedBaselines(IODA_BASELINE_REFRESH_MS),
    }));
    assert.deepEqual([...new Set(fetchImpl.calls.map((c) => c.days))], [1]);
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

  // 2027-01-01 19:50Z: IODA stopped updating BGP for every country while active
  // probing stayed current. Every bgp batch answered 200 with the series, but
  // the newest known bin aged past six hours, so each bgp signal read stale.
  // Last-good could not help (its BGP readings were expiring too), and keeping
  // it froze the fresh active-probing readings until health went stale.
  it('publishes fresh active probing when IODA stops updating BGP, and logs the stalled feed', async (t) => {
    const warnings = [];
    t.mock.method(console, 'warn', (line) => { warnings.push(line); });
    const stalledBgp = [...Array(27).fill(100), ...Array(14).fill(null)];
    const watchlist = [['IR', 'Iran'], ['SY', 'Syria'], ['YE', 'Yemen']];
    const result = await fetchIodaConnectivity({
      nowMs: NOW,
      retryDelayMs: 0,
      watchlist,
      fetchImpl: fakeBatchFetch(Object.fromEntries(watchlist.map(([code]) => [code, { bgp: stalledBgp }]))),
    });
    assert.equal(result.measuredCount, 3);
    for (const country of result.countries) {
      assert.equal(country.activeProbing.band, 'normal');
      assert.equal(country.bgp.band, 'unknown');
      assert.equal(country.bgp.reason, 'stale');
    }
    assert.ok(validate(result));
    assert.ok(
      warnings.some((line) => /IODA bgp: no reading in the last 6h for 3\/3 countries \(newest 7\.0h old\)/.test(line)),
      `expected a stalled-feed warning, got ${JSON.stringify(warnings)}`,
    );
  });

  it('still keeps last-good when a datasource is missing rather than stalled', async () => {
    const stalledBgp = [...Array(27).fill(100), ...Array(14).fill(null)];
    const error = await fetchIodaConnectivity({
      nowMs: NOW,
      retryDelayMs: 0,
      watchlist: [['IR', 'Iran'], ['SY', 'Syria'], ['YE', 'Yemen']],
      fetchImpl: fakeBatchFetch({
        IR: { bgp: stalledBgp },
        SY: { bgp: 'omit' },
        YE: { bgp: 'omit' },
      }),
    }).then(() => null, (err) => err);
    assert.ok(error, 'series IODA did not return are a fetch gap, not a stalled feed');
    assert.match(error.message, /incomplete datasource coverage \(bgp 0\/3\)/);
  });

  it('counts only stale signals toward a stalled feed, not no-series or too-few-points', async () => {
    // Two of three series pass the batch guard, so coverage sees stale,
    // too-few-points and no-series side by side. Only the stale one counts.
    const error = await fetchIodaConnectivity({
      nowMs: NOW,
      retryDelayMs: 0,
      watchlist: [['IR', 'Iran'], ['SY', 'Syria'], ['YE', 'Yemen']],
      fetchImpl: fakeBatchFetch({
        IR: { bgp: [...Array(27).fill(100), ...Array(14).fill(null)] },
        SY: { bgp: [...Array(39).fill(null), 100, 100] },
        YE: { bgp: 'omit' },
      }),
    }).then((result) => result, (err) => err);
    assert.ok(error instanceof Error, 'one stale signal out of three is not enough coverage');
    assert.match(error.message, /incomplete datasource coverage \(bgp 1\/3\) \(0 failed requests\)/);
  });

  it('validate() accepts a datasource IODA stopped updating, not one that failed to fetch', () => {
    const normal = { band: 'normal', ratio: 1, latestAt: NOW, points: 41, reason: '' };
    const stale = { band: 'unknown', ratio: 0, latestAt: NOW - 7 * 3_600_000, points: 41, reason: 'stale' };
    const failed = { band: 'unknown', ratio: 0, latestAt: 0, points: 0, reason: 'fetch-failed' };
    const countries = (bgp) => [
      { countryCode: 'IR', countryName: 'Iran', band: 'normal', activeProbing: normal, bgp },
      { countryCode: 'SY', countryName: 'Syria', band: 'normal', activeProbing: normal, bgp },
    ];
    assert.equal(validate({ countries: countries(stale) }), true);
    assert.equal(validate({ countries: countries(failed) }), false);
    assert.equal(validate({
      countries: [
        { countryCode: 'IR', countryName: 'Iran', band: 'unknown', activeProbing: stale, bgp: stale },
        { countryCode: 'SY', countryName: 'Syria', band: 'unknown', activeProbing: stale, bgp: stale },
      ],
    }), false, 'both feeds stalled is nothing measured');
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
      readingsBatchSize: 2,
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

    it('fits both attempts at every readings request inside runSeed\'s fetch deadline', () => {
      const requests = Math.ceil(IODA_WATCHLIST.length / IODA_READINGS_BATCH_SIZE) * IODA_DATASOURCES.length;
      const worstCaseMs = requests * IODA_MAX_ATTEMPTS * IODA_REQUEST_TIMEOUT_MS + (IODA_MAX_ATTEMPTS - 1) * IODA_RETRY_DELAY_MS;
      const sweepBudgetMs = resolveFetchDeadlineMs({ lockTtlMs: IODA_LOCK_TTL_MS }) - IODA_PUBLISH_RESERVE_MS;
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

    it('ends the sweep instead of waiting when the backoff does not fit the run budget', async () => {
      let calls = 0;
      const sleeps = [];
      const error = await fetchIodaConnectivity({
        nowMs: NOW,
        retryDelayMs: 10_000,
        watchlist: [['IR', 'Iran'], ['SY', 'Syria']],
        fetchDeadlineAtMs: Date.now() + IODA_PUBLISH_RESERVE_MS + 5_000,
        // Wakes early, as a timer due at the same moment as the budget can.
        sleepImpl: async (ms) => { sleeps.push(ms); },
        fetchImpl: async () => {
          calls += 1;
          return { ok: false, status: 503, json: async () => ({}) };
        },
      }).then(() => null, (err) => err);
      assert.equal(calls, 2, 'pass 2 must not start');
      assert.deepEqual(sleeps, []);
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
        readingsBatchSize: 2,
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
        readingsBatchSize: 2,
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
      assert.match(source, /\(\{ fetchDeadlineAtMs, runId \}\) => fetchIodaConnectivity\(\{\s+fetchDeadlineAtMs,/,
        'without the deadline the sweep has no budget and can outrun the fetch race again');
      assert.match(source, /readCanonicalValue\(IODA_BASELINE_KEY, \{ strict: true \}\)/,
        'a failed read must not look like a first run and overwrite saved baselines');
      assert.match(source, /saveBaselines: \(baselines\) => saveIodaBaselines\(baselines, runId\)/);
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
