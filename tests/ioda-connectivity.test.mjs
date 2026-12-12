import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  BAND_THRESHOLDS,
  MAX_READING_AGE_MS,
  MIN_KNOWN_POINTS,
  bandForRatio,
  buildCountryRecord,
  combineCountry,
  pickSeries,
  rawSignalsUrl,
  scoreSeries,
} from '../scripts/lib/ioda-connectivity.mjs';
import {
  MIN_MEASURED_SHARE,
  declareRecords,
  IODA_ACTIVATION_KEY,
  IODA_PUBLISH_RESERVE_MS,
  fetchIodaConnectivity,
  markIodaActivated,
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

describe('IODA request URL', () => {
  it('asks for one datasource over 28 days at 2016 points', () => {
    const url = new URL(rawSignalsUrl('IR', 'bgp', 1_800_000_000_000));
    assert.equal(url.origin + url.pathname, 'https://api.ioda.inetintel.cc.gatech.edu/v2/signals/raw/country/IR');
    assert.equal(url.searchParams.get('datasource'), 'bgp');
    assert.equal(url.searchParams.get('until'), '1800000000');
    assert.equal(url.searchParams.get('from'), String(1_800_000_000 - 28 * 86_400));
    assert.equal(url.searchParams.get('maxPoints'), '2016');
  });
});

describe('IODA seeder fetch', () => {
  const NOW = (FROM + 40 * STEP) * 1000;
  const body = (datasource, values) => ({
    data: [[{ datasource, from: FROM, step: STEP, values }]],
    error: null,
  });
  const okResponse = (payload) => ({ ok: true, status: 200, json: async () => payload });

  function fakeFetch(plan) {
    return async (url) => {
      const u = new URL(url);
      const code = u.pathname.split('/').pop();
      const datasource = u.searchParams.get('datasource');
      const entry = plan[code]?.[datasource];
      if (entry === 'fail') return { ok: false, status: 503, json: async () => ({}) };
      return okResponse(body(datasource, entry ?? Array(41).fill(100)));
    };
  }

  it('scores each country and marks a failed request unknown rather than normal', async () => {
    const result = await fetchIodaConnectivity({
      nowMs: NOW,
      watchlist: [['IR', 'Iran'], ['SY', 'Syria'], ['YE', 'Yemen']],
      fetchImpl: fakeFetch({
        IR: { bgp: [...Array(38).fill(100), 30, 30, 30] },
        SY: { 'ping-slash24': 'fail' },
        YE: { 'ping-slash24': 'fail', bgp: 'fail' },
      }),
    });
    const byCode = Object.fromEntries(result.countries.map((c) => [c.countryCode, c]));
    assert.equal(byCode.IR.band, 'blackout');
    assert.equal(byCode.IR.activeProbing.band, 'normal');
    assert.equal(byCode.SY.band, 'normal');
    assert.equal(byCode.SY.activeProbing.reason, 'fetch-failed');
    assert.equal(byCode.YE.band, 'unknown');
    assert.equal(result.measuredCount, 2);
    assert.equal(declareRecords(result), 2);
    assert.ok(validate(result));
    assert.deepEqual(result.countries.map((c) => c.countryCode), ['IR', 'SY', 'YE']);
  });

  it(`refuses to publish when fewer than ${MIN_MEASURED_SHARE * 100}% of countries were measured`, async () => {
    await assert.rejects(
      fetchIodaConnectivity({
        nowMs: NOW,
        watchlist: [['IR', 'Iran'], ['SY', 'Syria'], ['YE', 'Yemen']],
        fetchImpl: fakeFetch({
          SY: { 'ping-slash24': 'fail', bgp: 'fail' },
          YE: { 'ping-slash24': 'fail', bgp: 'fail' },
        }),
      }),
      /only 1\/3 countries measured/,
    );
  });

  // An IODA outage keeps last-good and is not our fault: runSeed may exit 0
  // while last-good is fresh instead of painting every 30-minute tick CRASHED.
  it('marks a coverage shortfall as an upstream outage runSeed can ride out', async () => {
    const error = await fetchIodaConnectivity({
      nowMs: NOW,
      watchlist: [['SY', 'Syria'], ['YE', 'Yemen']],
      fetchImpl: fakeFetch({
        SY: { 'ping-slash24': 'fail', bgp: 'fail' },
        YE: { 'ping-slash24': 'fail', bgp: 'fail' },
      }),
    }).then(() => null, (err) => err);
    assert.ok(error, 'the shortfall must reject');
    assert.equal(error.preservableFetchFailure, true);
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
  // fetch race, which exits 75 and paints the cron CRASHED. The sweep must
  // stop before the deadline and keep what it measured.
  describe('run deadline', () => {
    // Settles only when its signal aborts, like a request IODA never answers.
    const hangs = (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    });

    it('aborts hung requests in time and publishes the countries it measured', async () => {
      const started = Date.now();
      const result = await fetchIodaConnectivity({
        nowMs: NOW,
        concurrency: 1,
        watchlist: [['IR', 'Iran'], ['SY', 'Syria'], ['YE', 'Yemen']],
        fetchDeadlineAtMs: started + IODA_PUBLISH_RESERVE_MS + 300,
        fetchImpl: async (url, init) => (new URL(url).pathname.endsWith('/YE')
          ? hangs(url, init)
          : okResponse(body(new URL(url).searchParams.get('datasource'), Array(41).fill(100)))),
      });
      assert.ok(Date.now() - started < 2_000, 'the sweep must end at the budget, not at the 20s request timeout');
      const ye = result.countries.find((c) => c.countryCode === 'YE');
      assert.equal(ye.band, 'unknown');
      assert.equal(ye.activeProbing.reason, 'fetch-failed');
      assert.equal(ye.bgp.reason, 'fetch-failed');
      assert.equal(result.measuredCount, 2);
    });

    it('rides out on last-good without retrying when the budget leaves too few countries', async () => {
      let calls = 0;
      const started = Date.now();
      const error = await fetchIodaConnectivity({
        nowMs: NOW,
        watchlist: [['IR', 'Iran'], ['SY', 'Syria']],
        fetchDeadlineAtMs: started + IODA_PUBLISH_RESERVE_MS + 200,
        fetchImpl: (url, init) => { calls += 1; return hangs(url, init); },
      }).then(() => null, (err) => err);
      assert.ok(error, 'the shortfall must reject');
      assert.ok(Date.now() - started < 2_000);
      assert.equal(error.preservableFetchFailure, true);
      assert.equal(error.nonRetryable, true, 'a retry would start a sweep with no time left');
      assert.ok(calls <= 2, `requests after the budget ran out: ${calls}`);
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
        watchlist: [['IR', 'Iran']],
        fetchDeadlineAtMs: Date.now() + IODA_PUBLISH_RESERVE_MS - 1,
        fetchImpl: async () => { calls += 1; return okResponse({}); },
      }).then(() => null, (err) => err);
      assert.equal(calls, 0);
      assert.equal(error?.preservableFetchFailure, true);
    });
  });

  it('treats an IODA error body as a failed request', async () => {
    const result = await fetchIodaConnectivity({
      nowMs: NOW,
      watchlist: [['IR', 'Iran'], ['SY', 'Syria']],
      fetchImpl: async (url) => (new URL(url).pathname.endsWith('/SY')
        ? okResponse({ data: [], error: 'bad request' })
        : okResponse(body(new URL(url).searchParams.get('datasource'), Array(41).fill(100)))),
    });
    const sy = result.countries.find((c) => c.countryCode === 'SY');
    assert.equal(sy.band, 'unknown');
    assert.equal(sy.bgp.reason, 'fetch-failed');
  });
});
