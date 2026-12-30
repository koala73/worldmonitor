import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { REDIS_OP_TIMEOUT_MS } from '../server/_shared/redis.ts';
import { lookupSanctionEntity } from '../server/worldmonitor/sanctions/v1/lookup-entity.ts';
import { buildEnvelope } from '../server/_shared/seed-envelope.ts';
import { sidecarCacheSet } from '../server/_shared/sidecar-cache.ts';

const index = [
  { id: 'SDN:1', name: 'Test Person', et: 'individual', cc: ['RU'], pr: ['SDN'], al: ['Unrelated Alias'], sl: ['SDN', 'SEMA'] },
  { id: 'CONSOLIDATED:2', name: 'Cargo Vessel', et: 'vessel', cc: ['IR'], pr: ['IRAN'], ids: ['imo:1234567'], sl: ['CONSOLIDATED'] },
];

function publication(data: unknown[] = index) {
  return buildEnvelope({ data, recordCount: data.length, fetchedAt: 1_790_000_000_000, schemaVersion: 1,
    sourceVersion: 'fixture', state: data.length ? 'OK' : 'OK_ZERO', groupId: crypto.randomUUID() });
}

const key = 'sanctions:entities:v1';

function installIndex(t: test.TestContext, raw: unknown = index, fail = false) {
  const originalFetch = globalThis.fetch;
  const originalUrl = process.env.UPSTASH_REDIS_REST_URL;
  const originalToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.screen.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
  const requests: string[] = [];
  const redis = {
    raw, fail, requests, getDelayMs: 0,
    probe: async (prefix: string) => Response.json([{ result: prefix }]),
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === 'https://redis.screen.test/pipeline') {
      const commands = JSON.parse(String(init?.body));
      const end = commands[0][3];
      requests.push('GETRANGE');
      assert.deepEqual(commands, [['GETRANGE', key, 0, end]]);
      if (redis.fail) throw new Error('Redis unavailable');
      return redis.probe(Buffer.from(JSON.stringify(redis.raw) ?? '').subarray(0, end + 1).toString());
    }
    requests.push(url === 'https://redis.screen.test/get/sanctions%3Aentities%3Av1' ? 'GET' : url);
    if (redis.fail) throw new Error('Redis unavailable');
    if (redis.getDelayMs) await new Promise(resolve => setTimeout(resolve, redis.getDelayMs));
    return Response.json({ result: redis.raw == null ? null : JSON.stringify(redis.raw) });
  }) as typeof fetch;
  t.after(async () => {
    // Expire any retained publication before the next test.
    redis.raw = null;
    redis.fail = false;
    redis.probe = async () => Response.json([{ result: '' }]);
    await lookup('IMO 1234567');
    globalThis.fetch = originalFetch;
    if (originalUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
    else process.env.UPSTASH_REDIS_REST_URL = originalUrl;
    if (originalToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
    else process.env.UPSTASH_REDIS_REST_TOKEN = originalToken;
  });
  return redis;
}

async function lookup(q: string, maxResults = 10, authority = '', signal?: AbortSignal) {
  return lookupSanctionEntity({ request: { signal } } as never, { q, maxResults, authority });
}

test('REST screens aliases and IMO against the index and never calls OpenSanctions', async t => {
  const { requests } = installIndex(t);
  const alias = await lookup('Unrelated Alias');
  assert.equal(alias.results[0]?.id, 'SDN:1');
  assert.equal(alias.source, 'CONSOLIDATED, SDN, SEMA');
  assert.equal((await lookup('IMO 1234567')).results[0]?.id, 'CONSOLIDATED:2');
  assert.deepEqual(requests, ['GET', 'GET']);
});

test('REST applies shared name normalization, returns total before limiting, and rereads the index', async t => {
  const rows = [...index, { ...index[0], id: 'SDN:3' }];
  const { requests } = installIndex(t, rows);
  const first = await lookup('  TEST person ', 1);
  assert.equal(first.results.length, 1);
  assert.equal(first.total, 2);
  assert.deepEqual((await lookup('Test Person', 50)).results.map(r => r.id), ['SDN:1', 'SDN:3']);
  assert.equal(requests.length, 2, 'new seed data must not be hidden behind a per-query cache');
});

test('REST screens US Consolidated Screening List rows and names their list in source', async t => {
  const csl = { id: 'CSL-EL:ab12', name: 'Acme Electronics', et: 'unspecified', cc: ['CN'], pr: [], sl: ['CSL-EL'] };
  installIndex(t, [...index, csl]);
  const response = await lookup('Acme Electronics');
  assert.equal(response.results[0]?.id, 'CSL-EL:ab12');
  assert.equal(response.source, 'CONSOLIDATED, CSL-EL, SDN, SEMA');
});

test('REST rejects out-of-bounds queries without reading Redis', async t => {
  const { requests } = installIndex(t);
  for (const q of ['', 'x', 'x'.repeat(201)]) assert.equal((await lookup(q)).total, 0);
  assert.equal((await lookup('Test Person', 10, 'invalid')).total, 0);
  assert.equal(requests.length, 0);
});

test('REST missing index or read failure reports unavailable source coverage', async t => {
  installIndex(t, null);
  const response = await lookup('Test Person');
  assert.deepEqual(response.results, []);
  assert.equal(response.source, 'unavailable');
});

test('REST Redis failure never makes a provider request', async t => {
  const { requests } = installIndex(t, null, true);
  const response = await lookup('Test Person');
  assert.deepEqual(response.results, []);
  assert.equal(response.source, 'unavailable');
  assert.deepEqual(requests, ['GET']);
});

test('REST empty index reports unavailable source coverage', async t => {
  installIndex(t, []);
  assert.equal((await lookup('Test Person')).source, 'unavailable');
});

test('a cached string containing null reports unavailable and the next publication recovers', async t => {
  const redis = installIndex(t, publication());
  await lookup('Test Person');
  redis.raw = 'null';
  assert.deepEqual(await lookup('Test Person'), { source: 'unavailable', total: 0, results: [] });
  redis.raw = publication();
  assert.equal((await lookup('Test Person')).total, 1);
  assert.deepEqual(redis.requests, ['GET', 'GETRANGE', 'GET', 'GET']);
});

async function stallProbe(t: test.TestContext, signal?: AbortSignal, fail = false) {
  const redis = installIndex(t, publication());
  await lookup('Test Person');
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const probe = redis.probe;
  redis.probe = async prefix => {
    redis.probe = probe;
    started.resolve();
    await release.promise;
    return fail ? Response.json([{ error: 'ERR' }]) : probe(prefix);
  };
  const active = lookup('Test Person', 10, '', signal);
  await started.promise;
  return { redis, active, resume: release.resolve };
}

test('a waiter verifies the new generation after a slow probe and successful fallback GET', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  t.mock.method(performance, 'now', () => Date.now() - 1000);
  const { redis, active, resume } = await stallProbe(t, undefined, true);
  const waiting = lookup('Unrelated Alias');
  redis.raw = publication([{ ...index[0], id: 'SDN:7' }]);
  redis.getDelayMs = REDIS_OP_TIMEOUT_MS - 1;
  t.mock.timers.tick(REDIS_OP_TIMEOUT_MS);
  resume();
  await setImmediate();
  assert.deepEqual(redis.requests, ['GET', 'GETRANGE', 'GET']);
  t.mock.timers.tick(redis.getDelayMs);
  redis.getDelayMs = 0;
  assert.equal((await active).results[0]?.id, 'SDN:7');
  assert.equal((await waiting).results[0]?.id, 'SDN:7');
  assert.deepEqual(redis.requests, ['GET', 'GETRANGE', 'GET', 'GETRANGE']);
});

test('cancelled and expired callers leave a stalled queue immediately without reading Redis', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const { redis, active, resume } = await stallProbe(t);
  const cancelled = new AbortController();
  const expired = new AbortController();
  const live = new AbortController();
  const outcomes: string[] = [];
  const run = (signal: AbortSignal) => lookup('Test Person', 10, '', signal).then(r => outcomes.push(r.source));
  const skipped = [run(AbortSignal.abort()), run(cancelled.signal), run(expired.signal)];
  try {
    cancelled.abort();
    await setImmediate();
    assert.deepEqual(outcomes, ['unavailable', 'unavailable']);
    t.mock.timers.tick(2 * REDIS_OP_TIMEOUT_MS);
    await setImmediate();
    assert.deepEqual(outcomes, ['unavailable', 'unavailable', 'unavailable']);
    assert.deepEqual(redis.requests, ['GET', 'GETRANGE']);
    const waiting = lookup('IMO 1234567', 10, '', live.signal);
    resume();
    assert.equal((await waiting).results[0]?.id, 'CONSOLIDATED:2');
    for (const controller of [cancelled, expired, live]) {
      assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    }
    assert.deepEqual(redis.requests, ['GET', 'GETRANGE', 'GETRANGE']);
  } finally {
    resume();
    await Promise.all([active, ...skipped]);
  }
});

test('an overdue caller skips its turn even when the timer has not fired, and hands off to a fresh caller', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const { redis, active, resume } = await stallProbe(t);
  const expired = lookup('Test Person');
  t.mock.timers.setTime(1000 + 2 * REDIS_OP_TIMEOUT_MS);
  redis.raw = publication([{ ...index[0], id: 'SDN:8' }]);
  const live = lookup('Test Person');
  resume();
  assert.equal((await active).results[0]?.id, 'SDN:1');
  assert.equal((await expired).source, 'unavailable');
  assert.equal((await live).results[0]?.id, 'SDN:8');
  assert.deepEqual(redis.requests, ['GET', 'GETRANGE', 'GETRANGE', 'GET']);
});

test('aborting a failed probe leaves the full reload to the next active caller', async t => {
  const controller = new AbortController();
  const { redis, active, resume } = await stallProbe(t, controller.signal, true);
  redis.raw = publication([{ ...index[0], id: 'SDN:9' }]);
  const next = lookup('Test Person');
  controller.abort();
  resume();
  assert.equal((await active).source, 'unavailable');
  assert.equal((await next).results[0]?.id, 'SDN:9');
  assert.deepEqual(redis.requests, ['GET', 'GETRANGE', 'GET']);
});

test('REST returns authorities and filters by issuing authority', async t => {
  const multi = [
    { id: 'SDN:10', name: 'Ivan Petrov', et: 'individual', cc: ['RU'], pr: ['RUSSIA-EO14024', 'EU-RUS', 'UN-TALIBAN'], sl: ['SDN', 'eu-fsf', 'un-sc'] },
    { id: 'uk-fcdo:RUS9', name: 'Ivan Petrov Shipping', et: 'entity', cc: ['RU'], pr: ['UK-RUSSIA'], sl: ['uk-fcdo'] },
  ];
  installIndex(t, multi);
  const all = await lookup('Ivan Petrov');
  assert.equal(all.total, 2);
  assert.deepEqual(all.results[0]?.authorities, ['US', 'EU', 'UN']);
  assert.deepEqual(all.results[0]?.sourceLists, ['SDN', 'eu-fsf', 'un-sc']);

  const euOnly = await lookup('Ivan Petrov', 10, 'EU');
  assert.equal(euOnly.total, 1);
  assert.equal(euOnly.results[0]?.id, 'SDN:10');

  const ukOnly = await lookup('Ivan Petrov', 10, 'uk');
  assert.equal(ukOnly.total, 1);
  assert.equal(ukOnly.results[0]?.id, 'uk-fcdo:RUS9');
  assert.deepEqual(ukOnly.results[0]?.authorities, ['UK']);
});

test('every warm lookup proves the exact header through the array boundary and screens independently', async t => {
  const value = publication();
  const redis = installIndex(t, value);
  const prefixes: string[] = [];
  redis.probe = async prefix => {
    prefixes.push(prefix);
    return Response.json([{ result: prefix }]);
  };
  const first = await lookup('Unrelated Alias');
  first.results[0]!.countryCodes.length = first.results[0]!.sourceLists.length = first.results[0]!.programs.length = 0;
  assert.equal((await lookup('IMO 1234567')).results[0]?.id, 'CONSOLIDATED:2');
  const hit = await lookup('Test Person', 1, 'US');
  assert.equal(hit.source, 'CONSOLIDATED, SDN, SEMA');
  assert.deepEqual(hit.results[0]?.countryCodes, ['RU']);
  assert.deepEqual(hit.results[0]?.programs, ['SDN']);
  assert.deepEqual(hit.results[0]?.sourceLists, ['SDN', 'SEMA']);
  const header = `{"_seed":${JSON.stringify(value._seed)},"data":[`;
  assert.deepEqual(prefixes, [header, header]);
  assert.deepEqual(redis.requests, ['GET', 'GETRANGE', 'GETRANGE']);
});

test('same timestamp and count reload from the actual GET even if another publication wins during the probe', async t => {
  const redis = installIndex(t, publication());
  await lookup('Test Person');
  const replace = (id: string) => publication([{ ...index[0], id }, index[1]]);
  redis.raw = replace('SDN:2');
  const probe = redis.probe;
  redis.probe = async prefix => {
    redis.raw = replace('SDN:3');
    redis.probe = probe;
    return probe(prefix);
  };
  const hits = await Promise.all([lookup('Test Person'), lookup('Unrelated Alias')]);
  assert.deepEqual(hits.map(hit => hit.results[0]?.id), ['SDN:3', 'SDN:3']);
  assert.deepEqual(redis.requests, ['GET', 'GETRANGE', 'GET', 'GETRANGE']);
});

test('a delayed proof belongs only to the request that read it', async t => {
  const { redis, active, resume } = await stallProbe(t);
  redis.raw = publication([{ ...index[0], id: 'SDN:4' }, index[1]]);
  const later = lookup('Test Person');
  resume();
  assert.equal((await active).results[0]?.id, 'SDN:1');
  assert.equal((await later).results[0]?.id, 'SDN:4');
  assert.deepEqual(redis.requests, ['GET', 'GETRANGE', 'GETRANGE', 'GET']);
});

test('empty, expired, failed and legacy reads cannot revive a previous generation', async t => {
  const redis = installIndex(t, publication());
  await lookup('Test Person');
  redis.raw = publication([]);
  assert.equal((await lookup('Test Person')).source, 'unavailable');
  redis.raw = null;
  assert.equal((await lookup('Test Person')).source, 'unavailable');
  redis.raw = publication();
  assert.equal((await lookup('Test Person')).total, 1);
  redis.fail = true;
  assert.equal((await lookup('Test Person')).source, 'unavailable');
  redis.fail = false;
  redis.raw = publication();
  assert.equal((await lookup('Test Person')).total, 1);
  redis.raw = [index[1]];
  assert.equal((await lookup('Test Person')).total, 0);
  redis.raw = index;
  assert.equal((await lookup('Test Person')).total, 1);
  assert.deepEqual(redis.requests, ['GET', 'GETRANGE', 'GET', 'GETRANGE', 'GET', 'GET',
    'GETRANGE', 'GET', 'GET', 'GETRANGE', 'GET', 'GET']);
});

test('malformed and failed probes always fall back to a fresh full read', async t => {
  const value = publication();
  const redis = installIndex(t, value);
  await lookup('Test Person');
  for (const bad of [null, ['invalid'], [{ result: '' }], [{ result: 'truncated' }], { error: 'timeout' }]) {
    redis.probe = async prefix => Response.json(bad ?? [{ result: prefix, error: 'ERR' }]);
    redis.requests.length = 0;
    assert.equal((await lookup('Test Person')).total, 1);
    assert.deepEqual(redis.requests, ['GETRANGE', 'GET']);
  }
  redis.probe = async prefix => Response.json([{ result: prefix }]);
  redis.raw = { ...value, data: {} };
  assert.equal((await lookup('Test Person')).source, 'unavailable');
  assert.deepEqual(redis.requests.slice(-2), ['GETRANGE', 'GET']);
});

test('malformed or oversized generations are never retained and valid rows still screen', async t => {
  const redis = installIndex(t);
  for (const raw of [publication([...index, null]), publication([{ ...index[0], extra: 'future' }]),
    publication([{ ...index[0], pr: ['x'.repeat(7_000_001)] }]),
    ...[{ recordCount: 99 }, { groupId: '' }, { state: 'ERROR' }].map(patch => {
      const value = publication();
      Object.assign(value._seed, patch);
      return value;
    })]) {
    redis.raw = raw;
    redis.requests.length = 0;
    assert.equal((await lookup('Test Person')).total, 1);
    assert.equal((await lookup('Test Person')).total, 1);
    assert.deepEqual(redis.requests, ['GET', 'GET']);
  }
});

test('sidecar reads the local value every time without contacting Redis', async t => {
  const { requests } = installIndex(t);
  const original = process.env.LOCAL_API_MODE;
  t.after(() => {
    if (original === undefined) delete process.env.LOCAL_API_MODE;
    else process.env.LOCAL_API_MODE = original;
  });
  process.env.LOCAL_API_MODE = 'tauri-sidecar';
  sidecarCacheSet(key, publication(), 60);
  assert.equal((await lookup('Test Person')).total, 1);
  sidecarCacheSet(key, [index[1]], 60);
  assert.equal((await lookup('Test Person')).total, 0);
  assert.deepEqual(requests, []);
});
