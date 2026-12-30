import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import * as portwatchSeed from '../scripts/seed-portwatch-port-activity.mjs';

const { orderColdFetchQueue } = portwatchSeed;
const DAY = 86_400_000;
// These rotation fixtures use epoch-relative cacheWrittenAt values, which are
// far past MAX_CACHE_AGE_MS and therefore outside the expiry-priority tier.
// Pin the clock so that stays a stated property of the test rather than an
// accident of `now` defaulting to the wall clock: a fixture later given a
// realistic 4-7-day-old cacheWrittenAt would silently start reordering, and
// the failure would read as a rotation bug instead of a fixture one.
const ROTATION_NOW = 60 * DAY;

describe('PortWatch activity page validation', () => {
  const row = { attributes: { portid: 'p1', date: '2026-09-09', portcalls_tanker: 1 } };
  for (const [label, body] of [
    ['missing features', {}],
    ['null envelope', null],
    ['invalid date', { features: [{ attributes: { ...row.attributes, date: 'bad' } }] }],
    ['invalid metrics', { features: [{ attributes: { ...row.attributes, portcalls_tanker: 'bad' } }] }],
    ['duplicate rows', { features: [row, row] }],
    ['null row', { features: [null] }],
  ]) {
    it(`rejects ${label} instead of publishing partial totals`, async () => {
      await assert.rejects(portwatchSeed.fetchCountryAccum('USA', {
        anchorEpochMs: Date.parse('2026-09-09T00:00:00Z'), dateField: 'date',
        fetchFn: async (url) => Response.json(new URL(url).searchParams.get('where').includes('<=')
          ? { features: [] } : body),
        proxyRetryFn: async () => assert.fail('invalid pages must not retry'),
      }), /incomplete page/);
    });
  }
});

function cachedCountry(iso2, cacheWrittenAt = 0) {
  return {
    iso2,
    prevPayload: {
      iso2,
      ports: [{ portId: `${iso2}-port` }],
      asof: '2026-07-24',
      cacheWrittenAt,
    },
  };
}

function activityResult(portAccumMap, currentWindowRowCount = portAccumMap.size) {
  return { portAccumMap, currentWindowRowCount };
}


describe('PortWatch activity observation recovery', () => {
  it('keeps an explicit null max date separate from a missing aggregate row', () => {
    const parse = portwatchSeed.parseMaxDateObservation;
    assert.equal(typeof parse, 'function');

    assert.deepEqual(
      parse({ features: [{ attributes: { max_date: null } }] }),
      { status: 'observed', maxDate: null },
    );
    assert.deepEqual(
      parse({ features: [] }),
      { status: 'failed', maxDate: null },
    );
    assert.deepEqual(
      parse({ features: [{ attributes: {} }] }),
      { status: 'failed', maxDate: null },
    );
  });

  it('keeps ArcGIS string and epoch max dates as observed values', () => {
    const parse = portwatchSeed.parseMaxDateObservation;

    assert.deepEqual(
      parse({ features: [{ attributes: { max_date: '2026-08-28' } }] }),
      { status: 'observed', maxDate: '2026-08-28' },
    );
    assert.deepEqual(
      parse({ features: [{ attributes: { max_date: Date.parse('2026-08-28T00:00:00Z') } }] }),
      { status: 'observed', maxDate: '2026-08-28' },
    );
  });

  it('rejects impossible calendar dates as malformed observations', () => {
    const parse = portwatchSeed.parseMaxDateObservation;

    assert.deepEqual(
      parse({ features: [{ attributes: { max_date: '2026-02-30' } }] }),
      { status: 'failed', maxDate: null },
    );
    assert.deepEqual(
      parse({ features: [{ attributes: { max_date: '2025-02-29' } }] }),
      { status: 'failed', maxDate: null },
    );
  });

  it('retries an unverified empty country through the proxy path', async () => {
    const recover = portwatchSeed.fetchCountryActivityWithRecovery;
    assert.equal(typeof recover, 'function');
    const calls = [];
    const recovered = new Map([['bd-ctg', { portname: 'Chattogram' }]]);

    const result = await recover('BGD', {
      preflightObservation: { status: 'observed', maxDate: '2026-08-28' },
      refMap: new Map([['bd-ctg', { lat: 22.3, lon: 91.8 }]]),
      fetchAccumFn: async (_iso3, options) => {
        calls.push(options);
        return activityResult(options.forceProxy ? recovered : new Map());
      },
      sleepFn: async () => {},
    });

    assert.deepEqual(calls.map(({ forceProxy }) => forceProxy), [false, true]);
    assert.equal(result.portAccumMap, recovered);
    assert.equal(result.verifiedZero, false);
  });

  it('publishes zero only after an explicit null observation with current refs', async () => {
    const recover = portwatchSeed.fetchCountryActivityWithRecovery;
    let calls = 0;

    const result = await recover('MSR', {
      preflightObservation: { status: 'observed', maxDate: null },
      refMap: new Map([['ms-lbr', { lat: 16.7, lon: -62.2 }]]),
      fetchAccumFn: async (_iso3, options) => {
        calls += 1;
        assert.equal(options.forceProxy, false);
        return activityResult(new Map());
      },
      sleepFn: async () => {},
    });

    assert.equal(calls, 1);
    assert.equal(result.portAccumMap.size, 0);
    assert.equal(result.verifiedZero, true);
  });

  it('keeps a repeated unverified empty result visible without ageing last-good data', async () => {
    const recover = portwatchSeed.fetchCountryActivityWithRecovery;
    const forceProxyCalls = [];
    let reason;

    try {
      await recover('SOM', {
        preflightObservation: { status: 'failed', maxDate: null },
        refMap: new Map([['so-mog', { lat: 2.0, lon: 45.3 }]]),
        fetchAccumFn: async (_iso3, options) => {
          forceProxyCalls.push(options.forceProxy);
          return activityResult(new Map());
        },
        sleepFn: async () => {},
      });
      assert.fail('expected the repeated empty result to reject');
    } catch (err) {
      reason = err;
    }

    assert.deepEqual(forceProxyCalls, [false, true]);
    assert.equal(reason.refreshFailureCode, 'invalid_empty');

    const item = cachedCountry('SO', 4 * DAY);
    const state = portwatchSeed.buildRefreshFailureState(item, reason, 10 * DAY);
    assert.equal(state.cacheWrittenAt, 4 * DAY);
    assert.equal(state.refreshAttemptedAt, 10 * DAY);
    assert.equal(state.refreshFailure.code, 'invalid_empty');
  });

  it('does not verify zero without current reference ports', async () => {
    const forceProxyCalls = [];

    await assert.rejects(
      portwatchSeed.fetchCountryActivityWithRecovery('MSR', {
        preflightObservation: { status: 'observed', maxDate: null },
        refMap: new Map(),
        fetchAccumFn: async (_iso3, options) => {
          forceProxyCalls.push(options.forceProxy);
          return activityResult(new Map());
        },
        sleepFn: async () => {},
      }),
      (err) => err?.refreshFailureCode === 'invalid_empty',
    );

    assert.deepEqual(forceProxyCalls, [false, true]);
  });

  it('retries when only the previous window returned rows', async () => {
    const previousOnly = new Map([['bd-ctg', {
      portname: 'Chattogram',
      last30_calls: 0,
      last30_count: 0,
      last30_import: 0,
      last30_export: 0,
      prev30_calls: 12,
    }]]);
    const recovered = new Map([['bd-ctg', {
      ...previousOnly.get('bd-ctg'),
      last30_calls: 8,
      last30_count: 1,
    }]]);
    const forceProxyCalls = [];

    const result = await portwatchSeed.fetchCountryActivityWithRecovery('BGD', {
      preflightObservation: { status: 'observed', maxDate: '2026-08-28' },
      refMap: new Map([['bd-ctg', { lat: 22.3, lon: 91.8 }]]),
      fetchAccumFn: async (_iso3, options) => {
        forceProxyCalls.push(options.forceProxy);
        return options.forceProxy
          ? activityResult(recovered, 1)
          : activityResult(previousOnly, 0);
      },
      sleepFn: async () => {},
    });

    assert.deepEqual(forceProxyCalls, [false, true]);
    assert.equal(result.portAccumMap, recovered);
    assert.equal(result.verifiedZero, false);
  });

  it('sends both forced activity windows through the proxy transport', async () => {
    const directCalls = [];
    const proxyCalls = [];
    const controller = new AbortController();
    const result = await portwatchSeed.fetchCountryAccum('BGD', {
      signal: controller.signal,
      anchorEpochMs: Date.parse('2026-08-28T23:59:59.999Z'),
      dateField: 'date',
      forceProxy: true,
      fetchFn: async (...args) => {
        directCalls.push(args);
        throw new Error('direct transport must not run');
      },
      proxyRetryFn: async (url, reason, options) => {
        proxyCalls.push({ url, reason, options });
        const where = new URL(url).searchParams.get('where');
        return where.includes('<=')
          ? { features: [], exceededTransferLimit: false }
          : {
              features: [{
                attributes: {
                  portid: 'bd-ctg',
                  portname: 'Chattogram',
                  ISO3: 'BGD',
                  date: '2026-08-28',
                  portcalls_tanker: 8,
                  import_tanker: 3,
                  export_tanker: 2,
                },
              }],
              exceededTransferLimit: false,
            };
      },
      sleepFn: async () => {},
    });

    assert.equal(directCalls.length, 0);
    assert.equal(proxyCalls.length, 2);
    assert.ok(proxyCalls.every(({ reason }) => reason === 'unverified empty activity'));
    assert.ok(proxyCalls.every(({ options }) => options.signal instanceof AbortSignal));
    assert.equal(result.currentWindowRowCount, 1);
    assert.deepEqual([...result.portAccumMap.keys()], ['bd-ctg']);
  });

  it('rejects when the proxy also returns only previous-window rows', async () => {
    const previousOnly = new Map([['so-mog', {
      portname: 'Mogadishu',
      last30_calls: 0,
      last30_count: 0,
      last30_import: 0,
      last30_export: 0,
      prev30_calls: 4,
    }]]);

    await assert.rejects(
      portwatchSeed.fetchCountryActivityWithRecovery('SOM', {
        preflightObservation: { status: 'observed', maxDate: '2026-08-28' },
        refMap: new Map([['so-mog', { lat: 2.0, lon: 45.3 }]]),
        fetchAccumFn: async () => activityResult(previousOnly, 0),
        sleepFn: async () => {},
      }),
      (err) => err?.refreshFailureCode === 'invalid_empty',
    );
  });

  it('aborts the forced-proxy attempt signal when recovery fails', async () => {
    let forcedSignal;

    await assert.rejects(
      portwatchSeed.fetchCountryActivityWithRecovery('SOM', {
        preflightObservation: { status: 'failed', maxDate: null },
        refMap: new Map([['so-mog', { lat: 2.0, lon: 45.3 }]]),
        fetchAccumFn: async (_iso3, options) => {
          if (!options.forceProxy) return activityResult(new Map());
          forcedSignal = options.signal;
          throw new Error('forced proxy window failed');
        },
        sleepFn: async () => {},
      }),
      /forced proxy window failed/,
    );

    assert.equal(forcedSignal.aborted, true);
  });
});

describe('PortWatch cold-fetch recovery rotation', () => {
  it('attempts all 174 countries within six 30-country runs', () => {
    const countries = Array.from({ length: 174 }, (_, index) =>
      cachedCountry(`C${String(index).padStart(3, '0')}`),
    );
    const attempted = new Set();

    for (let run = 1; run <= 6; run += 1) {
      const selected = orderColdFetchQueue(countries, undefined, { now: ROTATION_NOW }).slice(0, 30);
      const attemptedAt = run * 1_000;
      for (const item of selected) {
        attempted.add(item.iso2);
        item.prevPayload.cacheWrittenAt = attemptedAt;
        item.prevPayload.refreshAttemptedAt = attemptedAt;
      }
    }

    assert.equal(
      attempted.size,
      countries.length,
      'the scheduler must finish a durable sweep instead of reselecting recent work',
    );
  });

  it('does not let partial failures monopolize the next capped run', () => {
    const countries = Array.from({ length: 40 }, (_, index) =>
      cachedCountry(`C${String(index).padStart(2, '0')}`),
    );
    const first = orderColdFetchQueue(countries, undefined, { now: ROTATION_NOW }).slice(0, 10);
    const firstIds = new Set(first.map((item) => item.iso2));

    for (const [index, item] of first.entries()) {
      item.prevPayload.refreshAttemptedAt = 1_000;
      if (index >= 3) item.prevPayload.cacheWrittenAt = 1_000;
    }

    const second = orderColdFetchQueue(countries, undefined, { now: ROTATION_NOW }).slice(0, 10);
    assert.ok(
      second.every((item) => !firstIds.has(item.iso2)),
      'failed attempts must rotate behind countries that have not received a slot',
    );
  });
});

describe('PortWatch last-good and gap reporting', () => {
  it('serves only caches strictly inside the seven-day boundary', () => {
    const classify = portwatchSeed.classifyDeferredPayload;
    assert.equal(typeof classify, 'function');
    const now = 10 * DAY;

    const usable = classify(cachedCountry('US', now - 7 * DAY + 1).prevPayload, now);
    assert.equal(usable.status, 'stale');
    assert.equal(usable.payload.staleAsof, true);

    assert.deepEqual(
      classify(cachedCountry('CY', now - 7 * DAY).prevPayload, now),
      { status: 'expired', payload: null },
    );
    assert.deepEqual(classify(null, now), { status: 'missing', payload: null });
  });

  it('records a failed attempt without refreshing the last-good data age', () => {
    const buildFailure = portwatchSeed.buildRefreshFailureState;
    assert.equal(typeof buildFailure, 'function');
    const now = 10 * DAY;
    const item = cachedCountry('CY', now - 6 * DAY);
    item.prevPayload.refreshFailure = {
      code: 'timeout',
      consecutiveFailures: 1,
      lastAttemptAt: now - DAY,
    };

    const state = buildFailure(item, new Error('per-country timeout after 90s'), now);
    assert.equal(state.cacheWrittenAt, now - 6 * DAY, 'failure must not make stale data fresh');
    assert.equal(state.refreshAttemptedAt, now);
    assert.deepEqual(state.refreshFailure, {
      code: 'timeout',
      consecutiveFailures: 2,
      lastAttemptAt: now,
    });

    const report = portwatchSeed.buildCoverageReport({
      eligibleCountries: ['US', 'CY'],
      countryData: new Map([['US', cachedCountry('US', now).prevPayload]]),
      retryState: new Map([['CY', state]]),
    });
    assert.deepEqual(report.missingCountries, ['CY']);
    assert.deepEqual(report.refreshFailures, [{ iso2: 'CY', code: 'timeout' }]);
    assert.equal(report.complete, false);
  });

  it('reports a truncated reference feed against the durable country target', () => {
    const report = portwatchSeed.buildCoverageReport({
      eligibleCountries: ['US'],
      expectedCountries: ['US', 'CY'],
      countryData: new Map([['US', cachedCountry('US', 10 * DAY).prevPayload]]),
    });

    assert.equal(report.target, 174);
    assert.equal(report.referenceCountryCount, 1);
    assert.equal(report.published, 1);
    assert.equal(report.complete, false);
    assert.deepEqual(report.missingCountries, ['CY']);
    assert.equal(report.unidentifiedMissingCount, 172);
  });

  it('classifies the root cause before transport wording in composite errors', () => {
    const invalidQueryState = portwatchSeed.buildRefreshFailureState(
      cachedCountry('US'),
      new Error('ArcGIS error (via proxy after timeout): Invalid query parameters'),
      10 * DAY,
    );
    const rateLimitedState = portwatchSeed.buildRefreshFailureState(
      cachedCountry('CY'),
      new Error('Proxy timeout after upstream HTTP 429 rate limit'),
      10 * DAY,
    );

    assert.equal(invalidQueryState.refreshFailure.code, 'invalid_query');
    assert.equal(rateLimitedState.refreshFailure.code, 'rate_limited');
  });

  it('classifies proxy errors from ArcGIS errInfo while preserving the diagnostic reason', () => {
    const createProxyError = portwatchSeed.createArcgisProxyError;
    assert.equal(typeof createProxyError, 'function');

    const invalidQueryError = createProxyError('HTTP 429 rate-limited', 'Invalid query parameters');
    assert.match(invalidQueryError.message, /HTTP 429 rate-limited/);
    assert.equal(
      portwatchSeed.buildRefreshFailureState(cachedCountry('US'), invalidQueryError, 10 * DAY)
        .refreshFailure.code,
      'invalid_query',
    );

    const rateLimitedError = createProxyError('direct timeout', 'Too many requests (429)');
    assert.equal(
      portwatchSeed.buildRefreshFailureState(cachedCountry('CY'), rateLimitedError, 10 * DAY)
        .refreshFailure.code,
      'rate_limited',
    );
  });

  it('retries one ArcGIS rate-limit failure when the country still has run budget', async () => {
    const retryRateLimited = portwatchSeed.retryRateLimited;
    assert.equal(typeof retryRateLimited, 'function');
    let attempts = 0;
    let firstAttemptSignal;
    const sleepCalls = [];

    const result = await retryRateLimited(async (attemptSignal) => {
      attempts += 1;
      if (attempts === 1) {
        firstAttemptSignal = attemptSignal;
        throw new Error('ArcGIS error: Unable to perform query. Too many requests.');
      }
      assert.equal(firstAttemptSignal.aborted, true);
      return 'recovered';
    }, {
      sleepFn: async (delayMs) => {
        sleepCalls.push(delayMs);
      },
    });

    assert.equal(result, 'recovered');
    assert.equal(attempts, 2);
    assert.equal(sleepCalls.length, 1);
    // #8501 raised the cooldown from 2s, which was one token retry against an
    // ArcGIS rate-limit window measured in minutes.
    assert.equal(sleepCalls[0], 8_000);
  });

  it('does not retry unrelated ArcGIS failures', async () => {
    const retryRateLimited = portwatchSeed.retryRateLimited;
    let attempts = 0;
    const sleepCalls = [];

    await assert.rejects(
      retryRateLimited(async () => {
        attempts += 1;
        throw new Error('ArcGIS error: Invalid query parameters');
      }, {
        sleepFn: async (...args) => {
          sleepCalls.push(args);
        },
      }),
      /Invalid query parameters/,
    );

    assert.equal(attempts, 1);
    assert.equal(sleepCalls.length, 0);
  });

  // Activity pages retry invalid_query themselves. A country-level retry on top
  // would refetch the sibling window and double a failing page's requests.
  it('leaves invalid_query retries to the activity pages', async () => {
    let attempts = 0;
    const sleepCalls = [];
    await assert.rejects(portwatchSeed.fetchCountryActivityWithRecovery('PRI', {
      deadlineAt: Date.now() + 90_000,
      anchorEpochMs: Date.parse('2026-11-01T00:00:00Z'),
      dateField: 'date',
      preflightObservation: { status: 'observed', maxDate: '2026-10-30' },
      fetchAccumFn: async () => {
        attempts += 1;
        throw new Error('ArcGIS error: Invalid URL');
      },
      sleepFn: async (ms) => { sleepCalls.push(ms); },
    }), /Invalid URL/);
    assert.equal(attempts, 1);
    assert.deepEqual(sleepCalls, []);
  });

  // 2026-11-03: ArcGIS began answering about half of uncached queries with
  // `{"error":{"code":400,"message":"Invalid URL"}}` in ~2s, and the identical
  // query succeeded on the next try. None were retried, so 52 countries failed
  // per run and coverage decayed below the publish gate.
  it('retries each activity page through intermittent Invalid URL answers', async () => {
    const calls = { last30: 0, prev30: 0 };
    const sleepCalls = [];
    const result = await portwatchSeed.fetchCountryAccum('SEN', {
      deadlineAt: Date.now() + 90_000,
      anchorEpochMs: Date.parse('2026-11-01T23:59:59.999Z'),
      dateField: 'date',
      sleepFn: async (ms) => { sleepCalls.push(ms); },
      fetchFn: async (url) => {
        const window = new URL(url).searchParams.get('where').includes('<=') ? 'prev30' : 'last30';
        calls[window] += 1;
        if (calls[window] <= 3) return Response.json({ error: { code: 400, message: 'Invalid URL', details: ['Invalid URL'] } });
        return Response.json({
          features: [{ attributes: { portid: 'sn-dkr', portname: 'Dakar', ISO3: 'SEN', date: window === 'last30' ? '2026-10-30' : '2026-09-20', portcalls_tanker: 4, import_tanker: 1, export_tanker: 1 } }],
          exceededTransferLimit: false,
        });
      },
      proxyRetryFn: async () => assert.fail('an ArcGIS error body is not a proxy signal'),
    });
    assert.deepEqual(calls, { last30: 4, prev30: 4 });
    assert.equal(result.currentWindowRowCount, 1);
    assert.equal(result.portAccumMap.get('sn-dkr').last30_calls, 4);
    assert.equal(result.portAccumMap.get('sn-dkr').prev30_calls, 4);
    assert.deepEqual(sleepCalls, Array(6).fill(5_000));
  });

  it('gives up on an activity page after three Invalid URL retries', async () => {
    let calls = 0;
    await assert.rejects(portwatchSeed.fetchCountryAccum('SEN', {
      deadlineAt: Date.now() + 90_000,
      anchorEpochMs: Date.parse('2026-11-01T23:59:59.999Z'),
      dateField: 'date',
      sleepFn: async () => {},
      fetchFn: async (url) => {
        if (new URL(url).searchParams.get('where').includes('<=')) return Response.json({ features: [] });
        calls += 1;
        return Response.json({ error: { code: 400, message: 'Invalid URL' } });
      },
      proxyRetryFn: async () => assert.fail('an ArcGIS error body is not a proxy signal'),
    }), /Invalid URL/);
    assert.equal(calls, 4);
  });

  // A failed preflight forfeits the country's cache confirmation, so it spends
  // one of the run's capped cold-fetch slots instead.
  it('retries the max-date preflight through intermittent Invalid URL answers', async () => {
    let calls = 0;
    const sleepCalls = [];
    const observation = await portwatchSeed.fetchMaxDate('SEN', {
      dateField: 'date',
      sleepFn: async (ms) => { sleepCalls.push(ms); },
      fetchFn: async () => {
        calls += 1;
        return calls <= 2
          ? Response.json({ error: { code: 400, message: 'Invalid URL', details: ['Invalid URL'] } })
          : Response.json({ features: [{ attributes: { max_date: '2026-10-30' } }] });
      },
    });
    assert.deepEqual(observation, { status: 'observed', maxDate: '2026-10-30' });
    assert.equal(calls, 3);
    assert.deepEqual(sleepCalls, [1_000, 1_000]);
  });

  it('reports the preflight failed after two Invalid URL retries', async () => {
    let calls = 0;
    const observation = await portwatchSeed.fetchMaxDate('SEN', {
      dateField: 'date',
      sleepFn: async () => {},
      fetchFn: async () => {
        calls += 1;
        return Response.json({ error: { code: 400, message: 'Invalid URL' } });
      },
    });
    assert.deepEqual(observation, { status: 'failed', maxDate: null });
    assert.equal(calls, 3);
  });

  // The run deadline counts from the start of the run, so preflight retries
  // stop once the phase budget is spent instead of eating activity time.
  it('stops retrying the preflight once the preflight phase budget is spent', async () => {
    let calls = 0;
    const sleepCalls = [];
    const observation = await portwatchSeed.fetchMaxDate('SEN', {
      dateField: 'date',
      deadlineAt: Date.now() + 2_000,
      sleepFn: async (ms) => { sleepCalls.push(ms); },
      fetchFn: async () => {
        calls += 1;
        return Response.json({ error: { code: 400, message: 'Invalid URL' } });
      },
    });
    assert.deepEqual(observation, { status: 'failed', maxDate: null });
    assert.equal(calls, 1);
    assert.deepEqual(sleepCalls, []);
  });

  it('persists an Invalid URL refresh failure as invalid_query', () => {
    const state = portwatchSeed.buildRefreshFailureState(
      { iso2: 'SN', prevPayload: { iso2: 'SN' } },
      new Error('ArcGIS error: Invalid URL'),
      1,
    );
    assert.equal(state.refreshFailure.code, 'invalid_query');
  });

  it('bounds repeated rate-limit failures to one retry', async () => {
    const retryRateLimited = portwatchSeed.retryRateLimited;
    let attempts = 0;
    const sleepCalls = [];
    const delayMs = 321;

    await assert.rejects(
      retryRateLimited(async () => {
        attempts += 1;
        throw new Error('ArcGIS HTTP 429 rate-limited');
      }, {
        delayMs,
        sleepFn: async (actualDelayMs) => {
          sleepCalls.push({ actualDelayMs });
        },
      }),
      /429 rate-limited/,
    );

    assert.equal(attempts, 2);
    assert.equal(sleepCalls.length, 1);
    assert.equal(sleepCalls[0].actualDelayMs, delayMs);
  });

  it('aborts the retry cooldown when the parent run is cancelled', async () => {
    const retryRateLimited = portwatchSeed.retryRateLimited;
    const controller = new AbortController();
    let attempts = 0;

    const retrying = retryRateLimited(async () => {
      attempts += 1;
      throw new Error('ArcGIS HTTP 429 rate-limited');
    }, {
      signal: controller.signal,
      delayMs: 100,
    });
    setTimeout(() => controller.abort(new Error('run cancelled')), 0);

    await assert.rejects(retrying, /run cancelled/);
    assert.equal(attempts, 1);
  });
});

describe('PortWatch canonical reference guard', () => {
  it('refuses to publish a shrunken canonical when the reference feed is partial', () => {
    assert.equal(portwatchSeed.shouldAdvanceCanonicalForRun({
      countryCount: 153,
      previousCountryCount: 174,
      referenceCountryCount: 153,
      capTriggered: true,
      upstreamContactCount: 30,
    }), false);
  });
});

describe('PortWatch atomic publication', () => {
  function publicationInput() {
    const now = 10 * DAY;
    return {
      countryData: new Map([['US', cachedCountry('US', now).prevPayload]]),
      retryState: new Map([['CY', {
        ...cachedCountry('CY', now - 8 * DAY).prevPayload,
        refreshAttemptedAt: now,
        refreshFailure: {
          code: 'timeout',
          consecutiveFailures: 2,
          lastAttemptAt: now,
        },
      }]]),
      countries: ['US'],
      metaPayload: {
        fetchedAt: now,
        recordCount: 1,
        coverage: {
          target: 2,
          published: 1,
          complete: false,
          missingCountries: ['CY'],
          refreshFailures: [{ iso2: 'CY', code: 'timeout' }],
        },
      },
      canonicalAdvances: true,
    };
  }

  it('commits country state, canonical, and seed-meta through one transaction', async () => {
    const publish = portwatchSeed.publishPortActivitySnapshot;
    assert.equal(typeof publish, 'function');
    const calls = [];
    const fetchFn = async (url, init) => {
      const commands = JSON.parse(init.body);
      calls.push({ url: String(url), commands });
      return new Response(JSON.stringify(commands.map(() => ({ result: 'OK' }))), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    await publish(publicationInput(), {
      fetchFn,
      credentials: { url: 'https://redis.example.test', token: 'token' },
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://redis.example.test/multi-exec');
    assert.deepEqual(
      calls[0].commands.map((command) => command[1]),
      [
        'supply_chain:portwatch-ports:v1:CY',
        'supply_chain:portwatch-ports:v1:US',
        'supply_chain:portwatch-ports:v1:_countries',
        'seed-meta:supply_chain:portwatch-ports',
        // #6060: the content-freshness activation marker commits in the SAME
        // transaction as the meta it activates. If it landed separately, a
        // partial failure could set the marker without the block, flipping
        // health out of its pending grace onto a payload that lacks the field.
        'seed-activated:supply_chain:portwatch-ports:content-freshness',
      ],
    );
  });

  it('writes failure metadata alongside recovery state without advancing canonical', async () => {
    const publish = portwatchSeed.publishPortActivitySnapshot;
    assert.equal(typeof publish, 'function');
    const calls = [];
    const fetchFn = async (_url, init) => {
      const commands = JSON.parse(init.body);
      calls.push(commands);
      return new Response(JSON.stringify(commands.map(() => ({ result: 'OK' }))), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    const input = publicationInput();
    input.countryData = new Map();
    input.countries = [];
    input.canonicalAdvances = false;
    input.metaPayload = portwatchSeed.buildPortActivityFailureMeta({ fetchedAt: 123, recordCount: 174 }, {
      coverage: input.metaPayload.coverage,
    });

    await publish(input, {
      fetchFn,
      credentials: { url: 'https://redis.example.test', token: 'token' },
    });

    assert.ok(
      calls[0].every((command) => command[1] !== 'supply_chain:portwatch-ports:v1:_countries'),
    );
    assert.deepEqual(
      calls[0].map((command) => command[1]),
      ['supply_chain:portwatch-ports:v1:CY', 'seed-meta:supply_chain:portwatch-ports'],
      'scheduler-only failure state must persist even with zero publishable countries',
    );
    const meta = JSON.parse(calls[0][1][2]);
    assert.equal(meta.sourceState, 'error');
    assert.equal(meta.fetchedAt, 123);
    assert.equal(meta.recordCount, 174);
  });

  it('fails loudly when any transaction command reports an error', async () => {
    const publish = portwatchSeed.publishPortActivitySnapshot;
    assert.equal(typeof publish, 'function');
    const fetchFn = async (_url, init) => {
      const commands = JSON.parse(init.body);
      return new Response(JSON.stringify(
        commands.map((_, index) => index === 1 ? { error: 'ERR injected' } : { result: 'OK' }),
      ), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    await assert.rejects(
      publish(publicationInput(), {
        fetchFn,
        credentials: { url: 'https://redis.example.test', token: 'token' },
      }),
      /transaction: 1\/5 commands failed/,
    );
  });

  it('rejects a shortened transaction acknowledgement', async () => {
    await assert.rejects(portwatchSeed.publishPortActivitySnapshot(publicationInput(), {
      fetchFn: async (_url, init) => Response.json(
        JSON.parse(init.body).slice(1).map(() => ({ result: 'OK' })),
      ),
      credentials: { url: 'https://redis.example.test', token: 'token' },
    }), /Redis transaction failed: invalid response/);
  });
});

describe('PortWatch activity export', () => {
  const HEADER = 'date,portid,portname,ISO3,portcalls_tanker,import_tanker,export_tanker';
  const day = (back) => new Date(Date.parse('2026-12-04T00:00:00Z') - back * DAY).toISOString().slice(0, 10).replaceAll('-', '/');
  const rows = (port, iso3) => Array.from({ length: 60 }, (_, i) => `${day(59 - i)},${port},${port},${iso3},1,0,0`);
  const read = (lines) => portwatchSeed.parseActivityExport([new TextEncoder().encode([HEADER, ...lines].join('\n'))]);
  const refs = (...ports) => new Map(ports.map((port) => [port, { lat: 1, lon: 2 }]));

  it('does not cover a single-port country whose rows were cut off', async () => {
    const lookup = await read([...rows('us1', 'USA'), ...rows('mc1', 'MCO').slice(0, -5)]);
    assert.equal(lookup('USA', refs('us1')).maxDate, '2026-12-04');
    assert.equal(lookup('MCO', refs('mc1')), null);
  });

  it('does not cover a single-port country whose full window ends before the newest day', async () => {
    const older = Array.from({ length: 60 }, (_, i) => `${day(64 - i)},mc1,mc1,MCO,1,0,0`);
    const lookup = await read([...rows('us1', 'USA'), ...older]);
    assert.equal(lookup('MCO', refs('mc1')), null);
  });

  // The real file interleaves ports, so a cut can remove any day of a window.
  it('does not cover a country with a day missing inside the window', async () => {
    const lookup = await read([...rows('us1', 'USA'), ...rows('mc1', 'MCO').toSpliced(20, 1)]);
    assert.equal(lookup('MCO', refs('mc1')), null);
  });

  for (const order of ['ascending', 'descending']) {
    it(`keeps the final window when a long history arrives ${order}`, async () => {
      const history = Array.from({ length: 400 }, (_, back) => `${day(back)},us1,us1,USA,${back < 60 ? 1 : 1000},0,0`);
      if (order === 'ascending') history.reverse();
      const acc = (await read(history))('USA', refs('us1')).portAccumMap.get('us1');
      assert.deepEqual([acc.last30_calls, acc.last30_count, acc.prev30_calls], [30, 30, 30]);
    });
  }

  it('does not cover a country with a port the reference list lacks', async () => {
    const lookup = await read([...rows('us1', 'USA'), ...rows('us2', 'USA')]);
    assert.equal(lookup('USA', refs('us1')), null);
    assert.equal(lookup('USA', refs('us1', 'us2')).portAccumMap.size, 2);
  });

  for (const date of ['2026/02/30', '2026/13/01', '2026/12/04junk']) {
    it(`rejects the export on the invalid date ${date}`, async () => {
      await assert.rejects(read([`${date},us1,us1,USA,1,0,0`]), /invalid date/);
    });
  }
});
