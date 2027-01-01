import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleHealth, __testing__ } from '../api/health.js';

const {
  ACTIVATION_MARKERS, BOOTSTRAP_KEYS, STANDALONE_KEYS, SEED_META,
  CHINA_COVERAGE_SUMMARY_KEY, FRED_RATES_ROLLOUT_DEADLINE_KEY, dataLenCommand,
} = __testing__;
const now = Date.parse('2031-04-12T09:30:00Z');
const metaKeys = new Set(Object.values(SEED_META).map(config => config.key));
const fredUntil = now + 60_000;
const regionalUntil = now + 120_000;

async function sweep(t, failedKeys = new Set()) {
  t.mock.property(process, 'env', {
    ...process.env, VERCEL_ENV: 'production', VERCEL: '0',
    UPSTASH_REDIS_REST_URL: 'https://mock-upstash.test',
    UPSTASH_REDIS_REST_TOKEN: 'mock-token', WORLDMONITOR_VALID_KEYS: 'health-test-key',
  });
  t.mock.method(console, 'log', () => {});
  const absent = new Set(['fredRatesSeeder', 'regionalEnergyCammesa'].flatMap(name =>
    [STANDALONE_KEYS[name], SEED_META[name].key, ACTIVATION_MARKERS[name]]));
  const recordCounts = new Map([[SEED_META.forecastFredDcoilwtico.key, 41], [SEED_META.gscpi.key, 43]]);
  const sweeps = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const commands = JSON.parse(init.body);
    if (commands.some(([op]) => op === 'STRLEN')) sweeps.push(commands);
    const results = commands.map(command => {
      const [op, key] = command;
      if (op === 'STRLEN' || op === 'LLEN') return { result: absent.has(key) ? 0 : 128 };
      if (op === 'EXISTS' || op === 'HEXISTS') return { result: absent.has(key) ? 0 : 1 };
      // A deadline read is either a GET or a lease-protected EVAL. A fenced SET still returns OK.
      if (op === 'GET' || (op === 'EVAL' && command[6] !== 'SET')) {
        const deadlineKey = op === 'GET' ? key : command[4];
        if (deadlineKey === FRED_RATES_ROLLOUT_DEADLINE_KEY) return { result: String(fredUntil) };
        if (deadlineKey === `health:rollout-deadline:${STANDALONE_KEYS.regionalEnergyCammesa}`) return { result: String(regionalUntil) };
      }
      if (op !== 'GET') return { result: 'OK' };
      if (absent.has(key)) return { result: null };
      if (failedKeys.has(key) || key === CHINA_COVERAGE_SUMMARY_KEY || key === STANDALONE_KEYS.ciiStructuralPrior) {
        return { error: 'ERR read failed' };
      }
      if (key === STANDALONE_KEYS.educationAttainment) {
        return { result: JSON.stringify({ countries: { US: { value: 50, year: 2025 } } }) };
      }
      if (key === STANDALONE_KEYS.ciiEconomicStress) {
        const inflation = { status: 'fresh', value: 2, observedAt: new Date(now).toISOString(), expiresAt: now + 60_000 };
        return { result: JSON.stringify({ countries: { US: { members: { inflation } } } }) };
      }
      if (metaKeys.has(key)) {
        const recordCount = recordCounts.get(key) ?? 42;
        return { result: JSON.stringify({ fetchedAt: now - 30 * 60_000, recordCount, sourceState: 'ok' }) };
      }
      return { result: null };
    });
    return Response.json(results);
  });
  const response = await handleHealth(new Request('https://api.worldmonitor.app/api/health', {
    headers: { 'x-worldmonitor-key': 'health-test-key' },
  }), undefined, { now });
  assert.equal(response.status, 200);
  assert.equal(sweeps.length, 1);
  return { commands: sweeps[0], checks: (await response.json()).checks };
}

test('one ordered GET per metadata key keeps per-check thresholds and subsequent results aligned', async t => {
  // The live token aliases currently have identical budgets.
  t.mock.property(SEED_META.aiTokens, 'maxStaleMin', 15);
  const { commands, checks } = await sweep(t);
  const dataKeys = [...Object.values(BOOTSTRAP_KEYS), ...Object.values(STANDALONE_KEYS)];
  assert.deepEqual(commands.slice(0, dataKeys.length), dataKeys.map(dataLenCommand));
  const start = commands.findIndex(([op]) => op === 'GET');
  const end = commands.findIndex(([op]) => op === 'EXISTS');
  assert.deepEqual(commands.slice(start, end), [...metaKeys].map(key => ['GET', key]));
  assert.equal(checks.defiTokens.status, 'OK');
  assert.equal(checks.aiTokens.status, 'STALE_SEED');
  assert.equal(checks.otherTokens.status, 'OK');
  assert.equal(checks.chinaCoverage.reason, 'SUMMARY_READ_FAILED');
  assert.equal(checks.educationAttainment.rankableRecordCount, 1);
  assert.equal(checks.scorecardFiveFactor.readModelReady, true);
  assert.equal(checks.fredRatesSeeder.rolloutPendingUntil, new Date(fredUntil).toISOString());
  assert.equal(checks.regionalEnergyCammesa.rolloutPendingUntil, new Date(regionalUntil).toISOString());
  assert.equal(checks.ciiStructuralPrior.status, 'REDIS_PARTIAL');
  assert.equal(checks.ciiEconomicStress.measuredCount, 1);
});

test('a shared GET error reaches all aliases and leaves adjacent metadata intact', async t => {
  const { checks } = await sweep(t, new Set([SEED_META.ecbEstr.key]));
  assert.equal(checks.forecastFredDcoilwtico.records, 41);
  for (const name of ['ecbEstr', 'ecbEuribor3m', 'ecbEuribor6m', 'ecbEuribor1y']) {
    assert.equal(checks[name].status, 'REDIS_PARTIAL', name);
  }
  assert.equal(checks.gscpi.records, 43);
});
