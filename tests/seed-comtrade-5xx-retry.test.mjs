// Regression test for comtrade seeders' 5xx retry behavior.
// See Railway log 2026-04-14 bilateral-hs4: India (699) hit HTTP 503 on both
// batches with no retry → dropped silently from the snapshot. This test pins
// the retry contract.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { isTransientComtrade, fetchBilateral, recentPeriod, candidatePeriods, __setSleepForTests } from '../scripts/seed-comtrade-bilateral-hs4.mjs';
import { fetchFlows, checkCoverage, KEY_PREFIX, __setSleepForTests as __setFlowsSleep } from '../scripts/seed-trade-flows.mjs';
import { fetchImportsForReporter, __setSleepForTests as __setHhiSleep } from '../scripts/seed-recovery-import-hhi.mjs';

const ORIGINAL_FETCH = globalThis.fetch;

let fetchCalls;
let fetchResponses; // queue of { status, body } per call
let sleepCalls;

beforeEach(() => {
  fetchCalls = [];
  fetchResponses = [];
  sleepCalls = [];
  globalThis.fetch = async (url) => {
    fetchCalls.push(String(url));
    const next = fetchResponses.shift() ?? { status: 200, body: { data: [] } };
    return new Response(JSON.stringify(next.body ?? {}), { status: next.status });
  };
  // Swap the retry sleep for a no-op that records the requested delay across
  // all three seeders so tests can assert the production backoff cadence
  // without actually waiting.
  const stub = (ms) => { sleepCalls.push(ms); return Promise.resolve(); };
  __setSleepForTests(stub);
  __setFlowsSleep(stub);
  __setHhiSleep(stub);
});

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  __setSleepForTests(null);
  __setFlowsSleep(null);
  __setHhiSleep(null);
});

test('isTransientComtrade: recognizes 500/502/503/504 only', () => {
  for (const s of [500, 502, 503, 504]) {
    assert.equal(isTransientComtrade(s), true, `${s} should be transient`);
  }
  for (const s of [200, 400, 401, 403, 404, 429, 418, 499, 505]) {
    assert.equal(isTransientComtrade(s), false, `${s} should NOT be transient`);
  }
});

test('fetchBilateral: succeeds on first attempt with 200', async () => {
  fetchResponses = [
    { status: 200, body: { data: [{ cmdCode: '2709', partnerCode: '156', primaryValue: 1000, period: 2024 }] } },
  ];
  const result = await fetchBilateral('699', ['2709']);
  assert.equal(fetchCalls.length, 1, 'one fetch, no retries');
  assert.equal(result.length, 1);
  assert.equal(result[0].cmdCode, '2709');
});

test('fetchBilateral: uses the stable HS API route while metadata tracks HS2022', async () => {
  fetchResponses = [{ status: 200, body: { data: [] } }];

  await fetchBilateral('699', ['2709']);

  assert.match(new URL(fetchCalls[0]).pathname, /^\/(?:public\/v1\/preview|data\/v1\/get)\/C\/A\/HS$/);
});

test('recentPeriod: pins the safely-final year and rolls forward at the UTC year boundary', () => {
  assert.equal(recentPeriod(new Date('2026-07-02T00:00:00Z')), '2024');
  // Still the old pin one second before the UTC new year...
  assert.equal(recentPeriod(new Date('2026-12-31T23:59:59Z')), '2024');
  // ...and it rolls forward the instant the year turns. This is the cliff that
  // makes a reporter which has not yet filed the new (y-2) year come back
  // HTTP 200 with zero rows, so any period-fallback work must key off it.
  assert.equal(recentPeriod(new Date('2027-01-01T00:00:00Z')), '2025');
  // An explicit lag stays independent of the default.
  assert.equal(recentPeriod(new Date('2027-01-01T00:00:00Z'), 3), '2024');
});

test('fetchBilateral: requests an explicit safely-final annual period', async () => {
  fetchResponses = [{ status: 200, body: { data: [] } }];

  await fetchBilateral('699', ['2709']);

  // Assert the FRESHEST requested year, not the whole parameter: the seeder
  // sends a multi-year window on the authenticated route and a single year on
  // the public preview route (which 400s on a list), so the exact string
  // depends on whether COMTRADE_API_KEYS is present. Pinning the full value
  // would pass locally and mean something different on CI.
  const period = new URL(fetchCalls[0]).searchParams.get('period');
  assert.ok(period, 'period must always be sent — omitting it is the count=0 outage');
  assert.equal(period.split(',')[0], String(new Date().getUTCFullYear() - 2));
});

test('candidatePeriods: returns (y-2) then (y-3) for the per-reporter fallback', () => {
  assert.deepEqual(
    candidatePeriods(new Date('2026-07-02T00:00:00Z')),
    ['2024', '2023'],
  );
});

test('fetchBilateral: an explicit period argument overrides the default', async () => {
  fetchResponses = [{ status: 200, body: { data: [] } }];

  await fetchBilateral('699', ['2709'], '2023');

  assert.equal(new URL(fetchCalls[0]).searchParams.get('period'), '2023');
});

test('fetchBilateral: retries once after a single 503, succeeds on second attempt', async () => {
  fetchResponses = [
    { status: 503, body: {} },
    { status: 200, body: { data: [{ cmdCode: '2709', partnerCode: '156', primaryValue: 500, period: 2024 }] } },
  ];
  const result = await fetchBilateral('699', ['2709']);
  assert.equal(fetchCalls.length, 2, 'one initial + one retry');
  assert.equal(result.length, 1, 'data recovered on retry');
});

test('fetchBilateral: retries twice on consecutive 503s, succeeds on third', async () => {
  fetchResponses = [
    { status: 503, body: {} },
    { status: 503, body: {} },
    // Real partner code (China=156), NOT '000': groupByProduct() downstream
    // filters 0/000 partners, so a test asserting "data recovered" with '000'
    // would pass here while the user-visible seeder would still drop the row.
    { status: 200, body: { data: [{ cmdCode: '2709', partnerCode: '156', primaryValue: 999, period: 2024 }] } },
  ];
  const result = await fetchBilateral('699', ['2709']);
  assert.equal(fetchCalls.length, 3, 'initial + two retries');
  assert.equal(result.length, 1);
  assert.deepEqual(sleepCalls, [5_000, 15_000]);
});

test('fetchBilateral: rejects after 3 consecutive 5xx to preserve the whole country', async () => {
  fetchResponses = [
    { status: 503, body: {} },
    { status: 502, body: {} },
    { status: 500, body: {} },
  ];
  await assert.rejects(fetchBilateral('699', ['2709']), /HTTP 500/);
  assert.equal(fetchCalls.length, 3, 'caps at 3 attempts');
  assert.deepEqual(sleepCalls, [5_000, 15_000], 'no sleep after final attempt');
});

test('fetchBilateral: does NOT retry on 4xx (non-transient)', async () => {
  fetchResponses = [{ status: 403, body: {} }];
  await assert.rejects(fetchBilateral('699', ['2709']), /HTTP 403/);
  assert.equal(fetchCalls.length, 1, 'no retry on client error');
});

test('fetchBilateral: 429 then 503 still consumes the 5xx retries (regression for PR review)', async () => {
  // Previously the 429 branch would return immediately if its retry came back
  // 5xx, bypassing the bounded transient retries. Now the classification loop
  // reclassifies each response: 429 waits → retry hits 503 → 5s backoff → 15s
  // backoff → 200 success.
  fetchResponses = [
    { status: 429, body: {} },
    { status: 503, body: {} },
    { status: 502, body: {} },
    { status: 200, body: { data: [{ cmdCode: '2709', partnerCode: '156', primaryValue: 42, period: 2024 }] } },
  ];
  const result = await fetchBilateral('699', ['2709']);
  assert.equal(fetchCalls.length, 4, '1 initial 429 + 1 post-429 retry + 2 transient-5xx retries');
  assert.equal(result.length, 1, 'recovered after mixed 429+5xx sequence');
  // Pin the production backoff cadence so a future refactor that changes
  // these numbers has to update the test too.
  assert.deepEqual(sleepCalls, [60_000, 5_000, 15_000], '60s 429 wait, then 5s and 15s transient backoffs');
});

test('fetchBilateral: 429 once → 429 again does NOT re-wait 60s (one 429 cap)', async () => {
  fetchResponses = [
    { status: 429, body: {} },
    { status: 429, body: {} },
  ];
  await assert.rejects(fetchBilateral('699', ['2709']), /HTTP 429/);
  assert.equal(fetchCalls.length, 2, 'cap 429 retries at one wait');
  assert.deepEqual(sleepCalls, [60_000], 'only one 60s wait, no second 429 backoff');
});

// -----------------------------------------------------------------------------
// seed-trade-flows.mjs — fetchFlows
// -----------------------------------------------------------------------------

test('fetchFlows: succeeds on first 200', async () => {
  fetchResponses = [{ status: 200, body: { data: [{ period: 2024, flowCode: 'M', primaryValue: 100, partnerCode: '156' }] } }];
  const result = await fetchFlows({ code: '699', name: 'India' }, { code: '2709', desc: 'Crude' });
  assert.equal(fetchCalls.length, 1);
  assert.ok(result.length >= 1, 'returns aggregated flows');
  assert.deepEqual(sleepCalls, []);
});

test('fetchFlows: retries twice on 503s, succeeds on third', async () => {
  fetchResponses = [
    { status: 503, body: {} },
    { status: 502, body: {} },
    { status: 200, body: { data: [{ period: 2024, flowCode: 'X', primaryValue: 500, partnerCode: '156' }] } },
  ];
  const result = await fetchFlows({ code: '699', name: 'India' }, { code: '2709', desc: 'Crude' });
  assert.equal(fetchCalls.length, 3);
  assert.ok(result.length >= 1, 'recovered after transient 5xx');
  assert.deepEqual(sleepCalls, [5_000, 15_000]);
});

test('fetchFlows: waits once on 429 and then recovers', async () => {
  fetchResponses = [
    { status: 429, body: {} },
    { status: 200, body: { data: [{ period: 2024, flowCode: 'M', primaryValue: 100, partnerCode: '156' }] } },
  ];
  const result = await fetchFlows({ code: '156', name: 'China' }, { code: '8542', desc: 'Semiconductors' });
  assert.equal(fetchCalls.length, 2, 'one initial request plus one bounded rate-limit retry');
  assert.ok(result.length >= 1, 'recovers China flow data after the rate-limit wait');
  assert.deepEqual(sleepCalls, [60_000]);
});

test('fetchFlows: a second 429 fails without another wait', async () => {
  fetchResponses = [
    { status: 429, body: {} },
    { status: 429, body: {} },
  ];
  await assert.rejects(
    () => fetchFlows({ code: '156', name: 'China' }, { code: '8542', desc: 'Semiconductors' }),
    /HTTP 429/,
  );
  assert.equal(fetchCalls.length, 2, 'caps the rate-limit retry at one additional request');
  assert.deepEqual(sleepCalls, [60_000], 'waits at most once for a rate-limited pair');
});

test('fetchFlows: throws after 3 consecutive 5xx (caller catches via allSettled)', async () => {
  fetchResponses = [{ status: 503 }, { status: 502 }, { status: 500 }];
  await assert.rejects(
    () => fetchFlows({ code: '699', name: 'India' }, { code: '2709', desc: 'Crude' }),
    /HTTP 500/,
  );
  assert.equal(fetchCalls.length, 3, 'caps at 3 attempts');
  assert.deepEqual(sleepCalls, [5_000, 15_000]);
});

// -----------------------------------------------------------------------------
// seed-recovery-import-hhi.mjs — fetchImportsForReporter
// -----------------------------------------------------------------------------

test('fetchImportsForReporter: succeeds on first 200', async () => {
  fetchResponses = [{ status: 200, body: { data: [{ period: 2024, primaryValue: 1_000_000, partnerCode: '156' }] } }];
  const { records, status } = await fetchImportsForReporter('699', 'fake-key');
  assert.equal(fetchCalls.length, 1);
  assert.equal(status, 200);
  assert.deepEqual(records, [{ partnerCode: '156', primaryValue: 1_000_000 }]);
  assert.deepEqual(sleepCalls, []);
});

test('fetchImportsForReporter: retries twice on 503s, succeeds on third', async () => {
  fetchResponses = [
    { status: 503, body: {} },
    { status: 503, body: {} },
    { status: 200, body: { data: [{ period: 2024, primaryValue: 999, partnerCode: '156' }] } },
  ];
  const { records, status } = await fetchImportsForReporter('699', 'fake-key');
  assert.equal(fetchCalls.length, 3);
  assert.equal(status, 200);
  assert.deepEqual(records, [{ partnerCode: '156', primaryValue: 999 }]);
  assert.deepEqual(sleepCalls, [5_000, 10_000], 'import-hhi uses 10s not 15s for second retry (tighter bundle budget)');
});

test('fetchImportsForReporter: 429 + 503 share the 3-attempt retry budget (post-§U1 unified pattern)', async () => {
  // Plan 2026-04-28-003 §U1: the prior split-budget pattern (1×429 +
  // 2×5xx, up to 4 total attempts) was replaced with a unified 3-attempt
  // budget mirroring seed-recovery-reexport-share.mjs PR #3385. This
  // test pins the new contract: a 429 followed by a 5xx still gets a
  // chance on the 3rd attempt, but a 4-error sequence is not allowed
  // to recover (it would consume 4 attempts under the old design).
  fetchResponses = [
    { status: 429, body: {} },
    { status: 503, body: {} },
    { status: 200, body: { data: [{ period: 2024, primaryValue: 42, partnerCode: '156' }] } },
  ];
  const { records, status } = await fetchImportsForReporter('699', 'fake-key');
  assert.equal(fetchCalls.length, 3, 'unified 3-attempt budget: 429 → 503 → 200 = exactly 3 fetches');
  assert.equal(status, 200);
  assert.deepEqual(records, [{ partnerCode: '156', primaryValue: 42 }]);
  assert.deepEqual(
    sleepCalls,
    [5_000, 10_000],
    '429 honors the import-HHI per-key pacing floor; 5xx keeps 5_000 * attempt backoff',
  );
});

test('fetchImportsForReporter: 4 consecutive errors exhaust the 3-attempt budget without recovery', async () => {
  // Trade-off the §U1 unified pattern accepts: a 4-error sequence that
  // ENDS in success can no longer recover (the 200 in position 4 is
  // never reached). Equivalent to saying "Comtrade is genuinely broken
  // for this reporter; give up and let the seeder's resume logic try
  // again on the next cron tick." The pre-fix split budget allowed up
  // to 4 attempts, but in practice that was masking AE-style rate-limit
  // failures by appearing to succeed only when Comtrade was healthy
  // anyway.
  fetchResponses = [
    { status: 429, body: {} },
    { status: 503, body: {} },
    { status: 502, body: {} },
    { status: 200, body: { data: [{ period: 2024, primaryValue: 42, partnerCode: '156' }] } },
  ];
  const { records, status } = await fetchImportsForReporter('699', 'fake-key');
  assert.equal(fetchCalls.length, 3, '4th response (200) is never consumed under the unified budget');
  assert.equal(status, 502, 'returns the final upstream status — caller logs the actual failure mode');
  assert.deepEqual(records, [], 'no recovery path; resume logic re-tries on next cron tick');
  assert.deepEqual(sleepCalls, [5_000, 10_000]);
});

test('fetchImportsForReporter: gives up ({records:[], status:503}) after 3 consecutive 5xx', async () => {
  fetchResponses = [{ status: 503 }, { status: 502 }, { status: 500 }];
  const { records, status } = await fetchImportsForReporter('699', 'fake-key');
  assert.deepEqual(records, []);
  assert.equal(status, 500, 'returns the final upstream status so caller can log it');
  assert.equal(fetchCalls.length, 3);
});

// -----------------------------------------------------------------------------
// seed-trade-flows — checkCoverage (publish gate)
// Regression for the India/Taiwan-style "entire reporter flatlines" case.
// 6 reporters × 5 commodities = 30 pairs. MIN_COVERAGE_RATIO = 0.70 means
// >=21 pairs pass the global gate. Losing one full reporter (5 pairs) yields
// 25/30 = 83% — which passes the global ratio but should fail per-reporter.
// -----------------------------------------------------------------------------

const FLOWS_REPORTERS = [
  { code: '842', name: 'USA' }, { code: '156', name: 'China' }, { code: '643', name: 'Russia' },
  { code: '364', name: 'Iran' }, { code: '699', name: 'India' }, { code: '490', name: 'Taiwan' },
];
const FLOWS_COMMODITIES = [
  { code: '2709', desc: 'Crude' }, { code: '7108', desc: 'Gold' },
  { code: '7112', desc: 'Rare earths' }, { code: '8542', desc: 'Semis' },
  { code: '9301', desc: 'Arms' },
];

function buildPerKey(populatedPairs /* Array<[reporterCode, commodityCode]> */) {
  const out = {};
  for (const r of FLOWS_REPORTERS) {
    for (const c of FLOWS_COMMODITIES) {
      const key = `${KEY_PREFIX}:${r.code}:${c.code}`;
      const isPop = populatedPairs.some(([rc, cc]) => rc === r.code && cc === c.code);
      out[key] = { flows: isPop ? [{ year: 2024 }] : [], fetchedAt: '2026-04-14T00:00Z' };
    }
  }
  return out;
}

test('checkCoverage: all 30/30 pairs populated → ok', () => {
  const pairs = [];
  for (const r of FLOWS_REPORTERS) for (const c of FLOWS_COMMODITIES) pairs.push([r.code, c.code]);
  const res = checkCoverage(buildPerKey(pairs), FLOWS_REPORTERS, FLOWS_COMMODITIES);
  assert.equal(res.ok, true);
  assert.equal(res.populated, 30);
});

test('checkCoverage: India flatlines (0/5 commodities) → REJECT despite 83% global coverage', () => {
  // 25/30 populated = 83% global (passes MIN_COVERAGE_RATIO 0.70) but India
  // has 0/5 per-reporter coverage. Prior gate published this silently.
  const pairs = [];
  for (const r of FLOWS_REPORTERS) {
    if (r.code === '699') continue; // India flatlines
    for (const c of FLOWS_COMMODITIES) pairs.push([r.code, c.code]);
  }
  const res = checkCoverage(buildPerKey(pairs), FLOWS_REPORTERS, FLOWS_COMMODITIES);
  assert.equal(res.ok, false, 'per-reporter gate must block full-reporter flatline');
  assert.match(res.reason, /India.*per-reporter/);
  assert.equal(res.populated, 25);
  assert.equal(Math.round(res.globalRatio * 100), 83, 'global ratio alone would have allowed this');
});

test('checkCoverage: Taiwan flatlines → REJECT by reporter name', () => {
  const pairs = [];
  for (const r of FLOWS_REPORTERS) {
    if (r.code === '490') continue; // Taiwan
    for (const c of FLOWS_COMMODITIES) pairs.push([r.code, c.code]);
  }
  const res = checkCoverage(buildPerKey(pairs), FLOWS_REPORTERS, FLOWS_COMMODITIES);
  assert.equal(res.ok, false);
  assert.match(res.reason, /Taiwan/);
});

test('checkCoverage: each reporter missing 3/5 commodities → global 12/30 = 40% → REJECT global', () => {
  // Failure mode: broad upstream outage. Global ratio catches this.
  const pairs = [];
  for (const r of FLOWS_REPORTERS) pairs.push([r.code, FLOWS_COMMODITIES[0].code], [r.code, FLOWS_COMMODITIES[1].code]);
  const res = checkCoverage(buildPerKey(pairs), FLOWS_REPORTERS, FLOWS_COMMODITIES);
  assert.equal(res.ok, false);
  assert.match(res.reason, /below global floor/);
});

test('checkCoverage: each reporter has 4/5 (global 80%) → passes both gates', () => {
  const pairs = [];
  for (const r of FLOWS_REPORTERS) for (const c of FLOWS_COMMODITIES.slice(0, 4)) pairs.push([r.code, c.code]);
  // 6 × 4 = 24/30 = 80% global (≥70%), each reporter 4/5 = 80% (≥40%)
  const res = checkCoverage(buildPerKey(pairs), FLOWS_REPORTERS, FLOWS_COMMODITIES);
  assert.equal(res.ok, true, `expected ok, got: ${res.reason}`);
});

test('checkCoverage: per-reporter breakdown includes every reporter', () => {
  const res = checkCoverage(buildPerKey([]), FLOWS_REPORTERS, FLOWS_COMMODITIES);
  assert.equal(res.perReporter.length, FLOWS_REPORTERS.length);
  assert.ok(res.perReporter.every((r) => r.populated === 0 && r.total === 5));
});

test('fetchBilateral: retries once on TimeoutError and succeeds on second attempt', async () => {
  let attempt = 0;
  globalThis.fetch = async (url) => {
    fetchCalls.push(String(url));
    attempt++;
    if (attempt === 1) {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    }
    return new Response(JSON.stringify({ data: [{ cmdCode: '2709', partnerCode: '156', primaryValue: 500, period: 2024 }] }), { status: 200 });
  };

  const result = await fetchBilateral('807', ['2709']);
  assert.equal(fetchCalls.length, 2, 'one initial timeout + one retry');
  assert.deepEqual(sleepCalls, [5_000], 'waits 5s before timeout retry');
  assert.equal(result.length, 1);
});

test('fetchBilateral: propagates TimeoutError after exhausting the single retry', async () => {
  globalThis.fetch = async (url) => {
    fetchCalls.push(String(url));
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  };

  await assert.rejects(
    () => fetchBilateral('807', ['2709']),
    (err) => err instanceof Error && err.name === 'TimeoutError',
  );
  assert.equal(fetchCalls.length, 2, 'one initial attempt + one retry');
});

test('fetchBilateral: retries once when resp.json() throws TimeoutError after headers arrive', async () => {
  let attempt = 0;
  globalThis.fetch = async (url) => {
    fetchCalls.push(String(url));
    attempt++;
    if (attempt === 1) {
      return {
        ok: true,
        status: 200,
        json: async () => { throw new DOMException('Body read timed out', 'TimeoutError'); },
      };
    }
    return new Response(JSON.stringify({ data: [{ cmdCode: '2709', partnerCode: '156', primaryValue: 500, period: 2024 }] }), { status: 200 });
  };

  const result = await fetchBilateral('807', ['2709']);
  assert.equal(fetchCalls.length, 2, 'one body-timeout attempt + one retry');
  assert.deepEqual(sleepCalls, [5_000], 'waits 5s before timeout retry');
  assert.equal(result.length, 1);
});
