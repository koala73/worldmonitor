import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  htsFetch,
  fetchUsHtsIndex,
  retainLastGoodUsHtsKeys,
  _setHtsTransportForTesting,
  US_HTS_TTL,
  HTS_CURL_MAX_BUFFER,
} from '../scripts/seed-supply-chain-trade.mjs';
import {
  US_HTS_ACTIVATION_KEY,
  US_HTS_CATALOG_KEY,
  usHtsCoverageKey,
} from '../scripts/shared/us-hts-chapter99.mjs';
import { CHROME_UA, SEED_META_MIN_TTL_SECONDS } from '../scripts/_seed-utils.mjs';

const ORIG_FETCH = globalThis.fetch;
const REDIS = 'https://redis.test';
const HTS_META_KEY = 'seed-meta:trade:us-hts:catalog';
const RELEASE = '2026HTSRev24';
const CATALOG = {
  schema: 1,
  release: RELEASE,
  chapters: ['87', '99'],
  measures: { fl: { id: 'fl' } },
};

function jsonResponse(body, status = 200) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('htsFetch: direct Node fetch, then curl, then proxy on HTTP 403', () => {
  let curlCalls;
  let proxyCalls;

  beforeEach(() => {
    curlCalls = [];
    proxyCalls = [];
    _setHtsTransportForTesting({
      curlFetch: (...args) => {
        curlCalls.push(args);
        throw Object.assign(new Error('HTTP 403'), { status: 403 });
      },
      httpsProxyFetchRaw: async (...args) => {
        proxyCalls.push(args);
        throw Object.assign(new Error('HTTP 403'), { status: 403 });
      },
      proxyAuth: null,
    });
  });

  afterEach(() => {
    globalThis.fetch = ORIG_FETCH;
    _setHtsTransportForTesting(null);
  });

  it('returns the direct Node fetch body and never calls curl or proxy', async () => {
    const payload = [{ name: RELEASE, status: 'current' }];
    let seenHeaders;
    globalThis.fetch = async (input, init) => {
      seenHeaders = init?.headers;
      assert.equal(String(input), 'https://hts.usitc.gov/reststop/releaseList');
      return jsonResponse(payload);
    };

    const resp = await htsFetch('releaseList', 20_000);
    assert.deepEqual(await resp.json(), payload);
    assert.equal(seenHeaders['User-Agent'], CHROME_UA);
    assert.equal(curlCalls.length, 0);
    assert.equal(proxyCalls.length, 0);
  });

  it('does not fall back on a non-403 error and keeps the HTS HTTP message', async () => {
    globalThis.fetch = async () => jsonResponse('nope', 503);
    await assert.rejects(() => htsFetch('releaseList', 20_000), {
      message: 'HTS releaseList: HTTP 503',
    });
    assert.equal(curlCalls.length, 0);
  });

  it('falls back to curlFetch on HTTP 403 and logs the transport', async () => {
    globalThis.fetch = async () => jsonResponse('denied', 403);
    _setHtsTransportForTesting({
      curlFetch: (url, proxyAuth, headers, opts) => {
        curlCalls.push({ url, proxyAuth, headers, opts });
        return JSON.stringify([{ name: RELEASE, status: 'current' }]);
      },
      proxyAuth: 'user:pass@proxy.test:8000',
    });

    const logs = [];
    const origLog = console.log;
    console.log = (msg) => { logs.push(String(msg)); };
    try {
      const resp = await htsFetch('releaseList', 20_000);
      assert.equal((await resp.json())[0].name, RELEASE);
    } finally {
      console.log = origLog;
    }

    assert.equal(curlCalls.length, 1);
    assert.equal(curlCalls[0].url, 'https://hts.usitc.gov/reststop/releaseList');
    assert.equal(curlCalls[0].proxyAuth, null);
    assert.deepEqual(curlCalls[0].headers, { 'User-Agent': CHROME_UA, 'Accept-Language': '*' });
    assert.equal(curlCalls[0].opts.timeoutMs, 20_000);
    assert.equal(curlCalls[0].opts.maxBuffer, HTS_CURL_MAX_BUFFER);
    assert.ok(HTS_CURL_MAX_BUFFER > 5_300_000, 'curl buffer must fit chapter 99 notes');
    assert.equal(proxyCalls.length, 0);
    assert.ok(logs.some((line) => line.includes('US HTS fetched via curl')));
  });

  it('returns a curl body larger than Node default 1 MiB maxBuffer', async () => {
    globalThis.fetch = async () => jsonResponse('denied', 403);
    const notes = `<html>${'n'.repeat(2_000_000)}</html>`;
    _setHtsTransportForTesting({
      curlFetch: (_url, _proxyAuth, _headers, opts) => {
        curlCalls.push(opts);
        if (!opts?.maxBuffer || opts.maxBuffer < notes.length) {
          throw Object.assign(new Error('spawnSync curl ENOBUFS'), { code: 'ENOBUFS' });
        }
        return notes;
      },
      proxyAuth: 'user:pass@proxy.test:8000',
    });

    const resp = await htsFetch('getChapterNotes?doc=99', 90_000);
    assert.equal(await resp.text(), notes);
    assert.equal(curlCalls.length, 1);
    assert.equal(proxyCalls.length, 0);
  });

  it('falls back to httpsProxyFetchRaw when direct and curl both 403 and proxy auth is set', async () => {
    globalThis.fetch = async () => jsonResponse('denied', 403);
    const notes = '<html>chapter 99</html>';
    _setHtsTransportForTesting({
      curlFetch: (...args) => {
        curlCalls.push(args);
        throw Object.assign(new Error('HTTP 403'), { status: 403 });
      },
      httpsProxyFetchRaw: async (url, proxyAuth, opts) => {
        proxyCalls.push({ url, proxyAuth, opts });
        return { buffer: Buffer.from(notes, 'utf8'), contentType: 'text/html' };
      },
      proxyAuth: 'user:pass@proxy.test:8000',
    });

    const logs = [];
    const origLog = console.log;
    console.log = (msg) => { logs.push(String(msg)); };
    try {
      const resp = await htsFetch('getChapterNotes?doc=99', 90_000);
      assert.equal(await resp.text(), notes);
    } finally {
      console.log = origLog;
    }

    assert.equal(curlCalls.length, 1);
    assert.equal(proxyCalls.length, 1);
    assert.equal(proxyCalls[0].url, 'https://hts.usitc.gov/reststop/getChapterNotes?doc=99');
    assert.equal(proxyCalls[0].proxyAuth, 'user:pass@proxy.test:8000');
    assert.equal(proxyCalls[0].opts.accept, 'application/json, text/html');
    assert.equal(proxyCalls[0].opts.timeoutMs, 90_000);
    assert.ok(logs.some((line) => line.includes('US HTS fetched via proxy')));
  });

  it('does not try the proxy when curl 403s and proxy auth is unset', async () => {
    globalThis.fetch = async () => jsonResponse('denied', 403);
    await assert.rejects(() => htsFetch('exportList?from=9903.01.00', 90_000), {
      message: 'HTS exportList: HTTP 403',
    });
    assert.equal(curlCalls.length, 1);
    assert.equal(proxyCalls.length, 0);
  });

  it('preserves a proxy transport error that has no HTTP status', async () => {
    globalThis.fetch = async () => jsonResponse('denied', 403);
    for (const message of ['proxy timeout', 'connect ECONNREFUSED']) {
      curlCalls = [];
      proxyCalls = [];
      _setHtsTransportForTesting({
        curlFetch: (...args) => {
          curlCalls.push(args);
          throw Object.assign(new Error('HTTP 403'), { status: 403 });
        },
        httpsProxyFetchRaw: async (...args) => {
          proxyCalls.push(args);
          throw new Error(message);
        },
        proxyAuth: 'user:pass@proxy.test:8000',
      });

      await assert.rejects(() => htsFetch('releaseList', 20_000), { message });
      assert.equal(curlCalls.length, 1);
      assert.equal(proxyCalls.length, 1);
    }
  });
});

describe('retainLastGoodUsHtsKeys: a USITC outage cannot expire the last good catalog', () => {
  let pipelines;
  let sets;
  let store;
  const ORIG_URL = process.env.UPSTASH_REDIS_REST_URL;
  const ORIG_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;

  beforeEach(() => {
    process.env.UPSTASH_REDIS_REST_URL = REDIS;
    process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
    pipelines = [];
    sets = [];
    store = new Map();
    globalThis.fetch = async (input, init) => {
      const href = String(input);
      if (href.startsWith(`${REDIS}/get/`)) {
        const value = store.get(decodeURIComponent(href.slice(`${REDIS}/get/`.length)));
        return new Response(JSON.stringify({ result: value === undefined ? null : JSON.stringify(value) }), { status: 200 });
      }
      if (href === `${REDIS}/pipeline`) {
        const body = JSON.parse(String(init.body));
        pipelines.push(body);
        return new Response(JSON.stringify(body.map(() => ({ result: 1 }))), { status: 200 });
      }
      if (href === REDIS || href.startsWith(`${REDIS}/`)) {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
        if (Array.isArray(body) && body[0] === 'SET') sets.push(body);
        return new Response(JSON.stringify({ result: 'OK' }), { status: 200 });
      }
      throw new Error(`unexpected fetch ${href}`);
    };
  });

  afterEach(() => {
    globalThis.fetch = ORIG_FETCH;
    _setHtsTransportForTesting(null);
    if (ORIG_URL === undefined) delete process.env.UPSTASH_REDIS_REST_URL; else process.env.UPSTASH_REDIS_REST_URL = ORIG_URL;
    if (ORIG_TOKEN === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN; else process.env.UPSTASH_REDIS_REST_TOKEN = ORIG_TOKEN;
  });

  function seedLastGood() {
    store.set(US_HTS_CATALOG_KEY, CATALOG);
    store.set(HTS_META_KEY, { fetchedAt: Date.now() - 86_400_000, recordCount: 134 });
    store.set(usHtsCoverageKey(RELEASE, '87'), { '8703.23': [['fl', 'in']] });
    store.set(usHtsCoverageKey(RELEASE, '99'), { '9903.88': [['fl', 'in']] });
    store.set(US_HTS_ACTIVATION_KEY, '1');
  }

  it('extends catalog, seed-meta, and coverage shards without rewriting payloads', async () => {
    seedLastGood();
    const before = JSON.stringify(store.get(US_HTS_CATALOG_KEY));

    await retainLastGoodUsHtsKeys();

    assert.deepEqual(pipelines.flat(), [
      ['EXPIRE', US_HTS_CATALOG_KEY, US_HTS_TTL],
      ['EXPIRE', usHtsCoverageKey(RELEASE, '87'), US_HTS_TTL],
      ['EXPIRE', usHtsCoverageKey(RELEASE, '99'), US_HTS_TTL],
      ['EXPIRE', HTS_META_KEY, SEED_META_MIN_TTL_SECONDS],
    ]);
    assert.equal(JSON.stringify(store.get(US_HTS_CATALOG_KEY)), before);
    assert.equal(sets.length, 0, 'retention must not overwrite last-good data');
    assert.ok(!pipelines.flat().some((cmd) => cmd[1] === US_HTS_ACTIVATION_KEY),
      'activation marker stays durable and must not receive a TTL');
  });

  it('extends nothing when the catalog is already gone', async () => {
    await retainLastGoodUsHtsKeys();
    assert.deepEqual(pipelines, []);
  });

  it('never throws when Redis is unreachable', async () => {
    globalThis.fetch = async () => { throw new Error('network down'); };
    await retainLastGoodUsHtsKeys();
  });

  it('all transports failing still retains last-good keys without overwriting them', async () => {
    seedLastGood();
    const beforeCatalog = JSON.stringify(store.get(US_HTS_CATALOG_KEY));
    const beforeShard = JSON.stringify(store.get(usHtsCoverageKey(RELEASE, '87')));

    globalThis.fetch = async (input, init) => {
      const href = String(input);
      if (href.startsWith('https://hts.usitc.gov/')) return jsonResponse('denied', 403);
      if (href.startsWith(`${REDIS}/get/`)) {
        const value = store.get(decodeURIComponent(href.slice(`${REDIS}/get/`.length)));
        return new Response(JSON.stringify({ result: value === undefined ? null : JSON.stringify(value) }), { status: 200 });
      }
      if (href === `${REDIS}/pipeline`) {
        const body = JSON.parse(String(init.body));
        pipelines.push(body);
        return new Response(JSON.stringify(body.map(() => ({ result: 1 }))), { status: 200 });
      }
      if (href === REDIS || href.startsWith(`${REDIS}/`)) {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
        if (Array.isArray(body) && body[0] === 'SET') sets.push(body);
        return new Response(JSON.stringify({ result: 'OK' }), { status: 200 });
      }
      throw new Error(`unexpected fetch ${href}`);
    };
    _setHtsTransportForTesting({
      curlFetch: () => { throw Object.assign(new Error('HTTP 403'), { status: 403 }); },
      httpsProxyFetchRaw: async () => { throw Object.assign(new Error('HTTP 403'), { status: 403 }); },
      proxyAuth: 'user:pass@proxy.test:8000',
    });

    await assert.rejects(() => fetchUsHtsIndex(), { message: 'HTS releaseList: HTTP 403' });
    await retainLastGoodUsHtsKeys();

    assert.ok(pipelines.length > 0, 'failed fetch must still extend last-good TTLs');
    assert.equal(JSON.stringify(store.get(US_HTS_CATALOG_KEY)), beforeCatalog);
    assert.equal(JSON.stringify(store.get(usHtsCoverageKey(RELEASE, '87'))), beforeShard);
    assert.equal(sets.length, 0);
  });
});

describe('US HTS seeder source: fetchAll retains last-good keys on failure', () => {
  it('calls retainLastGoodUsHtsKeys before fetches and after fetch or publish failure', () => {
    const src = readFileSync(resolve(import.meta.dirname, '../scripts/seed-supply-chain-trade.mjs'), 'utf8');
    assert.match(src, /await retainLastGoodTradeKeys\(\);\n  await retainLastGoodUsHtsKeys\(\);/);
    assert.match(src, /US HTS duties failed:[\s\S]*await retainLastGoodUsHtsKeys\(\);/);
    assert.match(src, /US HTS publish failed:[\s\S]*await retainLastGoodUsHtsKeys\(\);/);
    assert.doesNotMatch(src, /WorldMonitor\/1\.0/);
  });
});
