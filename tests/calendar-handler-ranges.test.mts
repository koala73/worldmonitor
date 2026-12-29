import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildEnvelope } from '../server/_shared/seed-envelope.ts';
import { buildEconomicCalendarResponse, getEconomicCalendar } from '../server/worldmonitor/economic/v1/get-economic-calendar.ts';
import { buildEarningsCalendarResponse } from '../server/worldmonitor/market/v1/list-earnings-calendar.ts';
import { addLocalDays, localYmd } from '../src/utils/local-date.ts';

describe('calendar handler ranges', () => {
  it('filters economic events inclusively and echoes the effective request bounds', () => {
    const response = buildEconomicCalendarResponse({
      events: [
        { event: 'old', country: 'US', date: '2026-08-20', impact: '', actual: '', estimate: '', previous: '', unit: '', releaseAt: 0 },
        { event: 'first', country: 'US', date: '2026-08-21', impact: '', actual: '', estimate: '', previous: '', unit: '', releaseAt: 0 },
        { event: 'last', country: 'US', date: '2026-08-22', impact: '', actual: '', estimate: '', previous: '', unit: '', releaseAt: 0 },
      ],
      fromDate: '2026-08-20',
      toDate: '2026-08-22',
      total: 3,
      unavailable: false,
      asOf: '2026-08-21T12:00:00.000Z',
    }, { fromDate: '2026-08-21', toDate: '2026-08-22' });

    assert.deepEqual(response.events.map((event) => event.event), ['first', 'last']);
    assert.equal(response.asOf, '2026-08-21T12:00:00.000Z');
    assert.deepEqual(
      { fromDate: response.fromDate, toDate: response.toDate, total: response.total, unavailable: response.unavailable },
      { fromDate: '2026-08-21', toDate: '2026-08-22', total: 2, unavailable: false },
    );
  });

  it('serves only GDP actuals confirmed by the seed after publication', async (t) => {
    const date = '2026-12-23';
    const releaseAt = Date.parse(date + 'T13:30:00Z');
    const gdp = { event: 'GDP', country: 'US', date, releaseAt, actual: '4.6', previous: '2.4', estimate: '', unit: '%', impact: 'high' };
    const cpi = { ...gdp, event: 'CPI' };
    const data = { events: [gdp, cpi], fromDate: date, toDate: date, total: 2, unavailable: false };
    const envelope = (sourceVersion: string, fetchedAt = releaseAt, state: 'OK' | 'ERROR' = 'OK') => buildEnvelope({
      sourceVersion, fetchedAt, state, data, recordCount: 2, schemaVersion: 1,
    });

    const fixtureEnv = {
      UPSTASH_REDIS_REST_URL: 'https://calendar-redis.invalid',
      UPSTASH_REDIS_REST_TOKEN: 'calendar-fixture',
      LOCAL_API_MODE: '',
    };
    const savedEnv = Object.fromEntries(Object.keys(fixtureEnv).map((key) => [key, process.env[key]]));
    Object.assign(process.env, fixtureEnv);
    t.after(() => {
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    let snapshot: unknown;
    t.mock.method(globalThis, 'fetch', async (input: string) => {
      assert.equal(decodeURIComponent(input), 'https://calendar-redis.invalid/get/economic:econ-calendar:v1');
      return Response.json({ result: JSON.stringify(snapshot) });
    });
    t.mock.timers.enable({ apis: ['Date'], now: releaseAt });
    const ctx = { request: new Request('https://calendar-fixture.invalid'), pathParams: {}, headers: {} };
    const readCalendar = () => getEconomicCalendar(ctx, { fromDate: date, toDate: date });
    const assertScheduled = async (expectedReleaseAt = releaseAt) => {
      const result = await readCalendar();
      assert.equal(result.unavailable, false);
      assert.deepEqual(result.events, [{ ...gdp, releaseAt: expectedReleaseAt, actual: '', previous: '' }, cpi]);
    };

    for (snapshot of [
      data,
      envelope('fred-v1'),
      envelope('fred-bea-gdp-v1', releaseAt - 1),
      envelope('fred-bea-gdp-v1', releaseAt, 'ERROR'),
    ]) await assertScheduled();

    snapshot = { ...envelope('fred-bea-gdp-v1'), data: { ...data, events: [{ ...gdp, releaseAt: 0 }, cpi] } };
    await assertScheduled(0);

    snapshot = envelope('fred-bea-gdp-v1');
    t.mock.timers.setTime(releaseAt - 1);
    await assertScheduled();
    t.mock.timers.setTime(releaseAt);
    assert.deepEqual((await readCalendar()).events, [gdp, cpi]);
  });

  it('returns an available empty earnings window instead of claiming source failure', () => {
    const response = buildEarningsCalendarResponse({
      earnings: [{
        symbol: 'WM', company: 'World Monitor', date: '2026-08-20', hour: '',
        epsEstimate: 1, revenueEstimate: 2, epsActual: 0, revenueActual: 0,
        hasActuals: false, surpriseDirection: '',
      }],
    }, { fromDate: '2026-08-21', toDate: '2026-08-22' });

    assert.deepEqual(response.earnings, []);
    assert.deepEqual(
      { fromDate: response.fromDate, toDate: response.toDate, total: response.total, unavailable: response.unavailable },
      { fromDate: '2026-08-21', toDate: '2026-08-22', total: 0, unavailable: false },
    );
  });

  it('advances local calendar days across fall-back DST without losing a date', () => {
    const previousTz = process.env.TZ;
    process.env.TZ = 'America/New_York';
    try {
      const start = new Date('2026-10-15T04:30:00.000Z');
      assert.equal(localYmd(start), '2026-10-15');
      assert.equal(localYmd(addLocalDays(start, 30)), '2026-11-14');
    } finally {
      if (previousTz === undefined) delete process.env.TZ;
      else process.env.TZ = previousTz;
    }
  });
});
