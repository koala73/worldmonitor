// A purge of the relay-owned `product-catalog:v3` key (DELETE /api/product-catalog,
// run after every price change) leaves `seed-meta:product-catalog` fresh. The boot
// guard and the 6-hour interval both key on that meta, so without a presence watch
// the key stayed missing for up to six hours and /api/seed-contract-probe answered
// 503 the whole time (2027-01-01: purge at 10:45Z, probe red until the 16:05Z tick).
//
// ais-relay.cjs cannot be imported (top-level server.listen), so the real function
// bodies are extracted and run against fakes, as in the boot-seed guard tests.

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const here = dirname(fileURLToPath(import.meta.url));
const relaySource = readFileSync(resolve(here, '../scripts/ais-relay.cjs'), 'utf8');

function extractNamedFunction(src, name) {
  const match = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\([^)]*\\)`).exec(src);
  assert.ok(match, `missing function: ${name}`);
  const open = src.indexOf('{', match.index);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(match.index, i + 1);
  }
  throw new Error(`unbalanced braces for ${name}`);
}

function buildReseed({ get }) {
  const text = extractNamedFunction(relaySource, 'reseedDodoPricesIfMissing');
  let seeds = 0;
  const logs = [];
  const fakeConsole = { log: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')) };
  const factory = new Function(
    'UPSTASH_ENABLED', 'DODO_PRICE_API_KEY', 'DODO_PRICE_REDIS_KEY', 'upstashGet', 'seedDodoPrices', 'console',
    `return (${text});`,
  );
  const fn = factory(true, 'key', 'product-catalog:v3', get, async () => { seeds++; }, fakeConsole);
  return { fn, logs, get seeds() { return seeds; } };
}

test('a purged catalog key is reseeded even though seed-meta is fresh', async () => {
  const keys = [];
  const h = buildReseed({ get: async (key) => { keys.push(key); return null; } });
  await h.fn();
  assert.deepEqual(keys, ['product-catalog:v3']);
  assert.equal(h.seeds, 1);
});

test('a present catalog key costs no Dodo call', async () => {
  const h = buildReseed({ get: async () => ({ _seed: { fetchedAt: 1 }, data: { tiers: [] } }) });
  await h.fn();
  assert.equal(h.seeds, 0);
});

test('a failed Redis read does not reseed, so a Redis blip never fans out to Dodo', async () => {
  const h = buildReseed({ get: async (_key, onFailure) => { onFailure('timeout'); return null; } });
  await h.fn();
  assert.equal(h.seeds, 0);
});
