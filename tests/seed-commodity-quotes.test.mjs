import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

// The entry point starts runSeed immediately and exits. Capture its registration
// without loading credentials or starting the worker.
const source = readFileSync(new URL('../scripts/seed-commodity-quotes.mjs', import.meta.url), 'utf8');

test('commodity seed publishes only the canonical quotes and awaits optional gold independently', async () => {
  const writes = [];
  let goldAvailable = true;
  let failWrite = false;
  let seed;
  runInNewContext(source.slice(source.indexOf('const CANONICAL_KEY')).replace('export function', 'function'), {
    commodityConfig: { commodities: [{ symbol: 'GC=F' }, { symbol: 'SI=F' }] },
    process: { env: {} }, getRedisCredentials: () => ({}), createSparklineHistoryCache: () => ({}),
    sleep: async () => {}, previousSessionClose: () => 99,
    fetchYahooQuoteChart: async symbol => symbol === 'GC=F' ? { symbol, price: 100 } : null,
    fetchYahooJson: async () => goldAvailable ? { chart: { result: [{ meta: { regularMarketPrice: 100 } }] } } : null,
    runSeed: async (domain, resource, key, fetch, options) => { seed = { domain, resource, key, fetch, options }; },
    writeExtraKey: async key => writes.push(key),
    writeExtraKeyWithMeta: async (key, _data, ttl, count, metaKey) => {
      await new Promise(resolve => setImmediate(resolve));
      writes.push([key, ttl, count]);
      if (failWrite) throw new Error('gold write failed');
      writes.push(metaKey);
    },
  });
  const { domain, resource, key, fetch, options } = seed;
  assert.deepEqual([domain, resource, key, options.ttlSeconds], ['market', 'commodities', 'market:commodities-bootstrap:v1', 1800]);
  assert.equal(options.extraKeys, undefined);
  const data = await fetch();
  assert.deepEqual(structuredClone(data), { quotes: [{ symbol: 'GC=F', price: 100, name: 'GC=F', display: 'GC=F' }] });
  assert.equal(options.declareRecords(data), 1);
  await options.afterPublish(data);
  assert.deepEqual(writes.splice(0), [['market:gold-extended:v1', 1800, 4], 'seed-meta:market:gold-extended']);
  failWrite = true;
  await options.afterPublish(data);
  assert.deepEqual(writes.splice(0), [['market:gold-extended:v1', 1800, 4]]);
  goldAvailable = false;
  await options.afterPublish(data);
  assert.deepEqual(writes, []);
});
