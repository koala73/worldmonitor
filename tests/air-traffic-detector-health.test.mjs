import { test } from 'node:test';
import assert from 'node:assert/strict';

const { __testing__ } = await import('../api/health.js');
const { classifyKey, STANDALONE_KEYS, SEED_META } = __testing__;
const name = 'airTrafficDetector';
const key = STANDALONE_KEYS[name];
const now = Date.parse('2026-11-30T12:00:00Z');

function classify(meta, { activated = true, until } = {}) {
  const raw = meta ? JSON.stringify(meta) : null;
  return classifyKey(name, key, { allowOnDemand: true }, {
    keyStrens: new Map(raw ? [[key, raw.length]] : []), keyErrors: new Map(), keyMetaErrors: new Map(),
    keyMetaValues: new Map(raw ? [[SEED_META[name].key, raw]] : []),
    activationStates: new Map([[name, activated]]),
    rolloutPendingUntilMs: new Map(until ? [[name, until]] : []), now,
  });
}

test('the detector heartbeat watches the key the relay writes', async () => {
  const { createRequire } = await import('node:module');
  const detector = createRequire(import.meta.url)('../scripts/shared/air-traffic-detector.cjs');
  assert.equal(key, detector.HEALTH_KEY);
  assert.equal(SEED_META[name].key, detector.HEALTH_KEY);
  assert.equal(SEED_META[name].activationKey, detector.HEALTH_ACTIVATION_KEY);
  assert.equal(SEED_META[name].minRecordCount, detector.MARKETS.length);
});

test('a detector that ran recently with every market judging is OK', () => {
  assert.equal(classify({ fetchedAt: now - 5 * 60_000, recordCount: 6, blind: [] }).status, 'OK');
});

test('a market blind for an hour warns as partial coverage, not an outage', () => {
  assert.equal(classify({ fetchedAt: now - 5 * 60_000, recordCount: 5, blind: [{ market: 'ES', bins: 12 }] }).status, 'COVERAGE_PARTIAL');
});

test('a detector that stopped running goes stale', () => {
  assert.equal(classify({ fetchedAt: now - 21 * 60_000, recordCount: 6, blind: [] }).status, 'STALE_SEED');
});

test('before its first run the detector is pending, then empty past its deadline', () => {
  assert.equal(classify(null, { activated: false, until: now + 1 }).status, 'ROLLOUT_PENDING');
  assert.equal(classify(null, { activated: false, until: now }).status, 'EMPTY');
});

function entryWithEvidence(meta) {
  const raw = JSON.stringify(meta);
  const evidence = new Map();
  const entry = classifyKey(name, key, { allowOnDemand: true }, {
    containmentEvidenceByName: evidence,
    keyStrens: new Map([[key, raw.length]]), keyErrors: new Map(), keyMetaErrors: new Map(),
    keyMetaValues: new Map([[SEED_META[name].key, raw]]),
    activationStates: new Map([[name, true]]), now,
  });
  return { entry, contained: __testing__.isContainedHealthWarning(entry, evidence.get(name), now) };
}

test('a stopped or blind detector is never contained behind its own heartbeat', () => {
  const stopped = entryWithEvidence({ fetchedAt: now - 21 * 60_000, recordCount: 6, blind: [] });
  assert.equal(stopped.entry.status, 'STALE_SEED');
  assert.equal(stopped.contained, false, 'a stopped detector counts against availability');
  const blind = entryWithEvidence({ fetchedAt: now - 5 * 60_000, recordCount: 5, blind: [{ market: 'ES', bins: 12 }] });
  assert.equal(blind.entry.status, 'COVERAGE_PARTIAL');
  assert.equal(blind.contained, false, 'a blind market counts against availability');
});

test('every market blind is critical: the detector can raise a collapse nowhere', () => {
  const allBlind = entryWithEvidence({ fetchedAt: now - 5 * 60_000, recordCount: 0, blind: [] });
  assert.equal(allBlind.entry.status, 'EMPTY_DATA');
  assert.equal(allBlind.contained, false);
});

test('a blind or stopped detector moves the overall /api/health verdict', async (t) => {
  const { default: handler } = await import('../api/health.js');
  const realEnv = { ...process.env };
  Object.assign(process.env, { UPSTASH_REDIS_REST_URL: 'https://mock-upstash.test', UPSTASH_REDIS_REST_TOKEN: 'mock-token' });
  t.after(() => {
    for (const k of ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN']) {
      if (realEnv[k] === undefined) delete process.env[k]; else process.env[k] = realEnv[k];
    }
  });
  t.mock.method(Date, 'now', () => now);
  let detectorMeta = null;
  t.mock.method(globalThis, 'fetch', async (_url, init) => new Response(JSON.stringify(JSON.parse(init.body).map(([op, k]) => {
    if (op === 'STRLEN') return { result: 256 };
    if (op === 'GET' && k === key) return { result: JSON.stringify(detectorMeta) };
    if (op === 'GET' && k.startsWith('seed-meta:')) return { result: JSON.stringify({ fetchedAt: now, recordCount: 1 }) };
    if (op === 'GET') return { result: null };
    if (op === 'LLEN') return { result: 1 };
    return { result: 'OK' };
  }))));
  const read = async () => (await handler(new Request('https://api.worldmonitor.app/api/health?compact=1'))).json();
  detectorMeta = { fetchedAt: now - 5 * 60_000, recordCount: 6, blind: [] };
  const healthy = await read();
  assert.equal(healthy.problems?.[name], undefined);
  for (const [label, meta, status] of [
    ['blind', { fetchedAt: now - 5 * 60_000, recordCount: 5, blind: [{ market: 'ES', bins: 12 }] }, 'COVERAGE_PARTIAL'],
    ['stopped', { fetchedAt: now - 21 * 60_000, recordCount: 6, blind: [] }, 'STALE_SEED'],
  ]) {
    detectorMeta = meta;
    const body = await read();
    assert.equal(body.problems[name].status, status, label);
    assert.equal(body.summary.warn, healthy.summary.warn + 1, `${label}: an uncontained warning`);
    assert.equal(body.summary.containedWarn, healthy.summary.containedWarn, label);
  }
  const zero = { warn: 0, containedWarn: 0, onDemandWarn: 0, crit: 0 };
  assert.equal(__testing__.computeOverallStatus({ ...zero, warn: 1 }, healthy.summary.total).overall, 'WARNING',
    'alone, a detector warning turns a healthy platform WARNING');
});
