import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import {
  buildAdsbSourceMeta,
  convertToStates,
  fetchAdsbFiPoint,
  fetchAdsbLol,
  fetchAllStates,
  fetchGapFillStates,
  filterMilitaryFlights,
  parseAircraftResponse,
  renewPublishLease,
} from '../scripts/seed-military-flights.mjs';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const MIL_PAYLOAD = { now: 1_700_000_000_000, ac: [{ hex: 'ae1234', flight: 'RCH123', lat: 25, lon: 55, alt_baro: 30_000, seen: 1 }] };
const networkFailure = () => new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });

// Each entry is one fetch outcome: an Error to throw, or a function returning a
// fresh Response (bodies are single-use).
function stubFetchSequence(outcomes) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const next = outcomes[Math.min(calls.length - 1, outcomes.length - 1)];
    if (next instanceof Error) throw next;
    return next();
  };
  return calls;
}

describe('adsb.lol transient-failure retry', () => {
  it('retries a network-level fetch failure and returns the global states', async (t) => {
    process.env.WM_SEED_RETRY_DELAY_MS = '0';
    t.after(() => { delete process.env.WM_SEED_RETRY_DELAY_MS; });
    const calls = stubFetchSequence([networkFailure(), () => Response.json(MIL_PAYLOAD)]);

    const states = await fetchAdsbLol();

    assert.equal(calls.length, 2);
    assert.deepEqual(states.map((row) => row[0]), ['ae1234']);
  });

  it('retries an attempt that timed out', async (t) => {
    process.env.WM_SEED_RETRY_DELAY_MS = '0';
    t.after(() => { delete process.env.WM_SEED_RETRY_DELAY_MS; });
    const calls = stubFetchSequence([
      new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
      () => Response.json(MIL_PAYLOAD),
    ]);

    const states = await fetchAdsbLol();

    assert.equal(calls.length, 2);
    assert.equal(states.length, 1);
  });

  it('retries a 503 and succeeds on the next attempt', async (t) => {
    process.env.WM_SEED_RETRY_DELAY_MS = '0';
    t.after(() => { delete process.env.WM_SEED_RETRY_DELAY_MS; });
    const calls = stubFetchSequence([
      () => new Response('busy', { status: 503 }),
      () => Response.json(MIL_PAYLOAD),
    ]);

    const states = await fetchAdsbLol();

    assert.equal(calls.length, 2);
    assert.equal(states.length, 1);
  });

  it('fails at once on a 403 without retrying', async (t) => {
    process.env.WM_SEED_RETRY_DELAY_MS = '0';
    t.after(() => { delete process.env.WM_SEED_RETRY_DELAY_MS; });
    const calls = stubFetchSequence([() => new Response('forbidden', { status: 403 })]);

    await assert.rejects(fetchAdsbLol(), /adsb\.lol HTTP 403/);
    assert.equal(calls.length, 1);
  });

  it('does not wait out a 429 Retry-After longer than the phase allows', async (t) => {
    process.env.WM_SEED_RETRY_DELAY_MS = '0';
    t.after(() => { delete process.env.WM_SEED_RETRY_DELAY_MS; });
    const calls = stubFetchSequence([
      () => new Response('slow down', { status: 429, headers: { 'Retry-After': '120' } }),
    ]);

    await assert.rejects(fetchAdsbLol(), /adsb\.lol HTTP 429/);
    assert.equal(calls.length, 1);
  });

  it('stops after a bounded number of attempts on a persistent network failure', async (t) => {
    process.env.WM_SEED_RETRY_DELAY_MS = '0';
    t.after(() => { delete process.env.WM_SEED_RETRY_DELAY_MS; });
    const calls = stubFetchSequence([networkFailure()]);

    await assert.rejects(fetchAdsbLol(), (err) => {
      assert.match(err.message, /fetch failed/);
      assert.equal(err.cause?.code, 'ECONNRESET');
      return true;
    });
    assert.equal(calls.length, 3);
  });

  it('does not start another attempt the remaining phase budget cannot hold', async (t) => {
    process.env.WM_SEED_RETRY_DELAY_MS = '0';
    t.after(() => { delete process.env.WM_SEED_RETRY_DELAY_MS; });
    const timeouts = [];
    const realTimeout = AbortSignal.timeout;
    t.mock.method(AbortSignal, 'timeout', (ms) => { timeouts.push(ms); return realTimeout.call(AbortSignal, ms); });
    const calls = stubFetchSequence([networkFailure()]);

    await assert.rejects(fetchAdsbLol({ budgetMs: 4_000 }), /fetch failed/);
    assert.equal(calls.length, 1);
    assert.ok(timeouts[0] <= 4_000, `attempt timeout ${timeouts[0]}ms exceeds the 4000ms phase budget`);
  });

  it('shrinks each attempt timeout to the budget left and stops once it is spent', async (t) => {
    process.env.WM_SEED_RETRY_DELAY_MS = '0';
    t.after(() => { delete process.env.WM_SEED_RETRY_DELAY_MS; });
    let now = 1_800_000_000_000;
    t.mock.method(Date, 'now', () => now);
    const timeouts = [];
    const realTimeout = AbortSignal.timeout;
    t.mock.method(AbortSignal, 'timeout', (ms) => { timeouts.push(ms); return realTimeout.call(AbortSignal, ms); });
    const elapsedPerAttempt = [22_000, 12_000];
    let attempt = 0;
    globalThis.fetch = async () => {
      now += elapsedPerAttempt[attempt++] ?? 0;
      throw networkFailure();
    };

    await assert.rejects(fetchAdsbLol({ budgetMs: 40_000 }), /fetch failed/);
    assert.equal(attempt, 2, 'a third attempt started after the phase budget was spent');
    assert.deepEqual(timeouts, [20_000, 18_000]);
  });

  it('logs the network cause when adsb.lol finally fails and falls through to regional sources', async (t) => {
    process.env.WM_SEED_RETRY_DELAY_MS = '0';
    t.after(() => { delete process.env.WM_SEED_RETRY_DELAY_MS; });
    const savedWingbitsKey = process.env.WINGBITS_API_KEY;
    delete process.env.WINGBITS_API_KEY;
    t.after(() => { if (savedWingbitsKey !== undefined) process.env.WINGBITS_API_KEY = savedWingbitsKey; });
    const warnings = [];
    t.mock.method(console, 'warn', (...args) => { warnings.push(args.join(' ')); });
    t.mock.method(console, 'log', () => {});
    stubFetchSequence([networkFailure()]);

    const { fetchSources } = await fetchAllStates();

    assert.equal(fetchSources.adsbLolUsed, false);
    assert.ok(
      warnings.some((line) => line.includes('[adsb.lol]') && line.includes('fetch failed') && line.includes('ECONNRESET')),
      `no final adsb.lol warning named the cause: ${JSON.stringify(warnings)}`,
    );
  });
});

describe('ADSBExchange-compatible military provider normalization', () => {
  it('requires the documented ac array instead of silently treating schema drift as empty', () => {
    assert.throws(
      () => parseAircraftResponse({ aircraft: [] }, 'adsb.fi'),
      /unexpected response shape.*expected ac array/,
    );
  });

  it('parses adsb.fi v3 from ac', async () => {
    globalThis.fetch = async () => Response.json({
      now: 1_700_000_000_000,
      ac: [{ hex: '123456', lat: 25, lon: 55 }],
    });

    const parsed = await fetchAdsbFiPoint(25, 55, 250);
    assert.equal(parsed.aircraft.length, 1);
    assert.equal(parsed.aircraft[0].hex, '123456');
    assert.equal(parsed.responseNowMs, 1_700_000_000_000);
  });

  it('derives observation timestamps from response now plus seen ages and emits booleans', () => {
    const states = [];
    const added = convertToStates([{
      hex: '123456',
      flight: '',
      lat: 25,
      lon: 55,
      alt_baro: 'ground',
      seen: 2.5,
      seen_pos: 4,
      dbFlags: 1,
    }], 'adsb.fi', new Set(), states, 1_700_000_000_000);

    assert.equal(added, 1);
    assert.equal(states[0][3], 1_699_999_996);
    assert.equal(states[0][4], 1_699_999_997.5);
    assert.equal(states[0][8], true);
  });

  it('admits dbFlags military rows even without a callsign or known military hex range', () => {
    const states = [];
    convertToStates([{
      hex: '123456',
      flight: '',
      lat: 25,
      lon: 55,
      alt_baro: 20_000,
      seen: 1,
      dbFlags: 1,
      t: 'C17',
      desc: 'C-17 Globemaster military transport',
    }], 'adsb.fi', new Set(), states, 1_700_000_000_000);

    const { flights, audit } = filterMilitaryFlights(states);
    assert.equal(flights.length, 1);
    assert.equal(flights[0].admissionReason, 'authoritative_military_source');
    assert.equal(flights[0].aircraftType, 'transport');
    assert.equal(flights[0].sourceMeta.source, 'adsb.fi');
    assert.equal(audit.sourceCoverage.authoritativeMilitary, 1);
  });

  it('treats adsb.lol /v2/mil itself as authoritative when dbFlags is absent', () => {
    const meta = buildAdsbSourceMeta({ hex: '123456' }, 'adsb.lol');
    assert.equal(meta.authoritativeMilitary, true);
  });

  it('paces optional point queries at one second and stops at the total budget', async () => {
    const callTimes = [];
    let clock = 0;
    globalThis.fetch = async () => {
      callTimes.push(clock);
      return Response.json({ now: 1_700_000_000_000, ac: [] });
    };

    await fetchGapFillStates(new Set(), [], {
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
      requestTimeoutMs: 500,
      staggerMs: 1_000,
      totalBudgetMs: 2_500,
    });

    assert.deepEqual(callTimes, [0, 1_000, 2_000]);
    assert.equal(clock, 2_500, 'the optional provider loop exceeded its configured wall-clock budget');
  });
});

describe('military publish lease', () => {
  function stubRedis(t, reply) {
    const savedUrl = process.env.UPSTASH_REDIS_REST_URL;
    const savedToken = process.env.UPSTASH_REDIS_REST_TOKEN;
    process.env.UPSTASH_REDIS_REST_URL = 'https://redis.test';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
    t.after(() => {
      if (savedUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL; else process.env.UPSTASH_REDIS_REST_URL = savedUrl;
      if (savedToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN; else process.env.UPSTASH_REDIS_REST_TOKEN = savedToken;
    });
    const commands = [];
    globalThis.fetch = async (_url, init) => {
      commands.push(JSON.parse(init.body));
      return Response.json(reply);
    };
    return commands;
  }

  it('renews the seed lock for a full lease before publishing', async (t) => {
    const commands = stubRedis(t, { result: [1, ''] });

    assert.equal(await renewPublishLease('run-1'), true);
    assert.equal(commands.length, 1);
    const [verb, , , lockKey, runId, ttlMs] = commands[0];
    assert.equal(verb, 'EVAL');
    assert.equal(lockKey, 'seed-lock:military:flights');
    assert.equal(runId, 'run-1');
    assert.equal(ttlMs, 120_000);
  });

  it('reports a lost lock so the run skips publishing over the new holder', async (t) => {
    stubRedis(t, { result: [0, 'run-2'] });
    t.mock.method(console, 'warn', () => {});

    assert.equal(await renewPublishLease('run-1'), false);
  });
});
