// runSeed checks each publish by reading the canonical key back. Only presence
// matters there, so it compares STRLEN with the byte length it just wrote and
// downloads the value only when that comparison cannot prove the write.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.UPSTASH_REDIS_REST_URL = 'https://redis.test';
process.env.UPSTASH_REDIS_REST_TOKEN = 'fake-token';

const { runSeed } = await import('../scripts/_seed-utils.mjs');

const KEY = 'test:verify:v1';
const VERIFIED = '  Verified: data present in Redis';
const WARNING = `  WARNING: verification read returned null for ${KEY} (write succeeded, may be transient)`;
// Multi-byte text: Redis counts UTF-8 bytes, String.length does not.
const DATA = { items: Array.from({ length: 500 }, (_, i) => ({ id: i, title: `عنوان الخبر ${i} – "Zürich" 🌍` })) };

const originalFetch = globalThis.fetch;
const originalExit = process.exit;
const originalConsole = { log: console.log, warn: console.warn, error: console.error };
const originalRetryDelay = process.env.WM_SEED_RETRY_DELAY_MS;
const sigtermListeners = new Set(process.rawListeners('SIGTERM'));

let store;
let logs;
let verifyCalls;
let onStrlen; // Test hook: return a Response, throw, or return undefined for the real length.
let onGet;

beforeEach(() => {
  store = new Map();
  logs = [];
  verifyCalls = [];
  onStrlen = () => undefined;
  onGet = () => undefined;
  process.env.WM_SEED_RETRY_DELAY_MS = '1';
  console.log = console.warn = console.error = (...args) => { logs.push(args.join(' ')); };
  process.exit = (code) => { throw Object.assign(new Error(`__test_exit__:${code}`), { exitCode: code }); };
  globalThis.fetch = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const record = async (op, response) => {
      verifyCalls.push({ op, bytes: Buffer.byteLength(await response.clone().text()) });
      return response;
    };
    if (path === `/get/${encodeURIComponent(KEY)}`) {
      return record('GET', onGet() ?? Response.json({ result: store.get(KEY) ?? null }));
    }
    if (path.startsWith('/get/')) return Response.json({ result: store.get(decodeURIComponent(path.slice(5))) ?? null });
    const body = JSON.parse(init.body);
    if (path !== '/') return Response.json(body.map(() => ({ result: 1 })));
    const [op, ...args] = body;
    if (op === 'SET') store.set(args[0], args[1]);
    if (op === 'STRLEN') {
      let response;
      try {
        response = onStrlen();
      } catch (err) {
        verifyCalls.push({ op, bytes: 0 });
        throw err;
      }
      return record(op, response ?? Response.json({ result: Buffer.byteLength(store.get(args[0]) ?? '') }));
    }
    if (op === 'EVAL') {
      // Fenced SET: script, numkeys, lock key, target key, run id, lock ttl, payload, ttl.
      if (args[1] === 2) store.set(args[3], args[6]);
      return Response.json({ result: [1, ''] });
    }
    return Response.json({ result: op === 'SET' ? 'OK' : 1 });
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  process.exit = originalExit;
  Object.assign(console, originalConsole);
  if (originalRetryDelay === undefined) delete process.env.WM_SEED_RETRY_DELAY_MS;
  else process.env.WM_SEED_RETRY_DELAY_MS = originalRetryDelay;
  for (const listener of process.rawListeners('SIGTERM')) {
    if (!sigtermListeners.has(listener)) process.removeListener('SIGTERM', listener);
  }
});

async function seed({ data = DATA, ...opts } = {}) {
  let exitCode;
  try {
    await runSeed('test', 'verify', KEY, async () => data, {
      ttlSeconds: 600,
      sourceVersion: 'v1',
      schemaVersion: 1,
      maxStaleMin: 60,
      declareRecords: () => 1,
      ...opts,
    });
  } catch (err) {
    if (err.exitCode === undefined) throw err;
    exitCode = err.exitCode;
  }
  return { exitCode, ops: verifyCalls.map((call) => call.op), bytes: verifyCalls.reduce((sum, call) => sum + call.bytes, 0) };
}

function assertVerified(result) {
  assert.equal(result.exitCode, 0);
  assert.ok(logs.includes(VERIFIED), logs.join('\n'));
  assert.ok(!logs.includes(WARNING));
}

function assertNotVerified(result) {
  assert.equal(result.exitCode, 0, 'an unverified publish still exits 0');
  assert.ok(logs.includes(WARNING), logs.join('\n'));
  assert.ok(!logs.includes(VERIFIED));
}

for (const compressPayload of [false, true]) {
  test(`a stored ${compressPayload ? 'gzip' : 'JSON'} payload is verified without downloading it`, async () => {
    const result = await seed({ compressPayload });
    assertVerified(result);
    assert.deepEqual(result.ops, ['STRLEN']);
    assert.ok(result.bytes < 100, `verify downloaded ${result.bytes} bytes`);
  });
}

test('a missing key is not verified', async () => {
  const result = await seed({ afterPublish: async () => { store.delete(KEY); } });
  assertNotVerified(result);
  assert.deepEqual(result.ops, ['STRLEN', 'GET']);
});

for (const [name, value] of [
  ['an empty string', ''],
  ['JSON null', 'null'],
  ['an envelope around null', '{"_seed":{"fetchedAt":1},"data":null}'],
  ['truncated JSON', '{"_seed":{"fetchedAt":1},"data":{"items":['],
]) {
  test(`a key holding ${name} is not verified`, async () => {
    const result = await seed({ afterPublish: async () => { store.set(KEY, value); } });
    assertNotVerified(result);
    assert.deepEqual(result.ops, ['STRLEN', 'GET']);
  });
}

for (const [name, value] of [
  ['null', null],
  ['Infinity, which serializes to null', Infinity],
  ['an object whose toJSON returns null', { toJSON: () => null }],
]) {
  test(`publishing ${name} is not verified although the length matches`, async () => {
    const result = await seed({ data: { items: [] }, publishTransform: () => value });
    assertNotVerified(result);
    assert.deepEqual(result.ops, ['GET', 'GET']);
  });
}

test('a usable value of another length is verified by reading it', async () => {
  const result = await seed({ afterPublish: async () => { store.set(KEY, '{"items":[1]}'); } });
  assertVerified(result);
  assert.deepEqual(result.ops, ['STRLEN', 'GET']);
});

for (const [name, reply] of [
  ['a proxy that refuses STRLEN', () => Response.json({ error: 'Command not allowed: STRLEN' }, { status: 403 })],
  ['a WRONGTYPE error', () => Response.json({ error: 'WRONGTYPE Operation against a key holding the wrong kind of value' }, { status: 400 })],
  ['a non-numeric reply', () => Response.json({ result: 'OK' })],
]) {
  test(`${name} falls back to the full read`, async () => {
    onStrlen = reply;
    const result = await seed();
    assertVerified(result);
    assert.deepEqual(result.ops, ['STRLEN', 'GET']);
  });
}

test('a lost STRLEN reply is retried without downloading the payload', async () => {
  let calls = 0;
  onStrlen = () => {
    calls += 1;
    if (calls === 1) throw new TypeError('fetch failed');
    if (calls === 2) return new Response('busy', { status: 503 });
    return undefined;
  };
  const result = await seed();
  assertVerified(result);
  assert.deepEqual(result.ops, ['STRLEN', 'STRLEN', 'STRLEN']);
});

test('an unreachable Redis makes no more requests than two full reads did', async () => {
  onStrlen = () => { throw new TypeError('fetch failed'); };
  onGet = () => new Response('busy', { status: 503 });
  const result = await seed();
  assertNotVerified(result);
  assert.deepEqual(result.ops, ['STRLEN', 'STRLEN', 'STRLEN', 'GET', 'GET', 'GET']);
});
