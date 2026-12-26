// The bundle freshness gate reads only the `_seed` header of a canonical value.
// Its decision must match the one a full GET gives, whatever is stored.
import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import { buildEnvelope } from '../scripts/_seed-envelope-source.mjs';

const values = new Map();
let requests = [];
let sentBytes = 0;
// Per-test override for GETRANGE; returning true means it answered.
let onGetRange = null;
let onGet = null;

const server = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const reply = (payload, status = 200) => {
    const text = JSON.stringify(payload);
    sentBytes += Buffer.byteLength(text);
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(text);
  };
  if (req.method === 'GET' && req.url.startsWith('/get/')) {
    const key = decodeURIComponent(req.url.slice('/get/'.length));
    requests.push(['GET', key]);
    if (onGet?.({ req, res, reply })) return;
    reply({ result: values.get(key) ?? null });
    return;
  }
  const [command, key, start, end] = JSON.parse(body);
  requests.push([command, key]);
  assert.equal(command, 'GETRANGE');
  if (onGetRange?.({ req, res, reply })) return;
  // Redis counts bytes, end inclusive, and answers '' for a missing key.
  reply({ result: Buffer.from(values.get(key) ?? '').subarray(start, end + 1).toString() });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
process.env.UPSTASH_REDIS_REST_URL = `http://127.0.0.1:${server.address().port}`;
process.env.UPSTASH_REDIS_REST_TOKEN = 'isolated-test-token';
const {
  ENVELOPE_HEADER_BYTES,
  parseEnvelopeHeader,
  readSectionFreshness,
  REDIS_READ_TIMEOUT_MS,
} = await import('../scripts/_bundle-runner.mjs');

after(() => {
  server.closeAllConnections();
  server.close();
});
beforeEach(() => {
  values.clear();
  requests = [];
  sentBytes = 0;
  onGetRange = null;
  onGet = null;
});

const AT = 1_798_000_000_000;
const KEY = 'fixture:data:v1';
const seed = (extra = {}) => ({
  fetchedAt: AT, recordCount: 3, sourceVersion: 'v2', schemaVersion: 1, state: 'OK', ...extra,
});
const envelope = (extra, data = { rows: 'x'.repeat(50_000) }) => JSON.stringify(buildEnvelope({ ...seed(extra), data }));

// What the gate did before header reads: every key through a full GET.
const fullRead = async (key) => {
  const raw = values.get(key);
  try { return raw ? JSON.parse(raw) : null; } catch { return null; }
};

const SECTIONS = {
  plain: { canonicalKey: KEY, seedMetaKey: 'fixture:data' },
  requireCanonical: { canonicalKey: KEY, seedMetaKey: 'fixture:data', requireCanonical: true },
  versioned: { canonicalKey: KEY, seedMetaKey: 'fixture:data', expectedSourceVersion: 'v2' },
  completion: { canonicalKey: KEY, completionMetaKey: 'seed-completion:fixture' },
  freshnessMeta: { canonicalKey: KEY, freshnessMetaKey: 'seed-meta:source', requireCanonical: true },
};

const HEADER_ONLY = {
  'a normal envelope': envelope(),
  'an old source version': envelope({ sourceVersion: 'v1' }),
  'an ERROR envelope': envelope({ state: 'ERROR', failedDatasets: ['a', 'b'], errorReason: 'HTTP 500' }),
  'content-age fields': envelope({ maxContentAgeMin: 60, newestItemAt: AT, oldestItemAt: null }),
  'the boundary text inside a header string': envelope({ errorReason: 'bad "}},"data":{ \\" reply', state: 'ERROR' }),
  'a nested data field in the header': JSON.stringify({ _seed: { a: { b: 1, data: { _seed: { fetchedAt: 5 } } }, ...seed() }, data: 'x'.repeat(5000) }),
  '_seed text repeated inside data': envelope({}, { _seed: seed({ fetchedAt: 7 }), text: '{"_seed":{"fetchedAt":9},"data":1}', pad: 'x'.repeat(5000) }),
  'a multibyte character cut by the range': envelope({}, `${'é'.repeat(3000)}`),
  'a multibyte character cut one byte later': envelope({ sourceVersion: 'v2x' }, `${'é'.repeat(3000)}`),
  'null data': envelope({}, null),
  'a small envelope': envelope({}, [1]),
};

const FULL_GET = {
  'a missing key': undefined,
  'a legacy object': JSON.stringify({ fetchedAt: AT, rows: 'x'.repeat(5000) }),
  'a legacy array': JSON.stringify(['x'.repeat(5000)]),
  'a legacy object holding a nested envelope': JSON.stringify({ rows: { _seed: seed(), data: 1 }, pad: 'x'.repeat(5000) }),
  'compressed text': 'gz64:H4sIAAAA',
  'a double-encoded envelope': JSON.stringify(envelope()),
  'data before the header': JSON.stringify({ data: 'x'.repeat(5000), _seed: seed() }),
  'a header longer than the range': envelope({ state: 'ERROR', errorReason: 'q'.repeat(3000) }),
  'a multibyte character cut inside the header': envelope({ state: 'ERROR', errorReason: 'é'.repeat(3000) }),
  'a text fetchedAt': envelope({ fetchedAt: String(AT) }),
  'a null _seed': JSON.stringify({ _seed: null, data: 'x'.repeat(5000) }),
  'a field between the header and data': JSON.stringify({ _seed: seed(), extra: 1, data: 'x'.repeat(5000) }),
  'a header without data': JSON.stringify({ _seed: seed() }),
  'whitespace in the JSON': JSON.stringify({ _seed: seed(), data: 'x'.repeat(5000) }, null, 2),
  'invalid JSON': '{"_seed":{"fetchedAt":',
};

for (const [cases, expectFullGet] of [[HEADER_ONLY, false], [FULL_GET, true]]) {
  for (const [name, value] of Object.entries(cases)) {
    test(`${name}: same decision, ${expectFullGet ? 'after a full GET' : 'from the header alone'}`, async () => {
      for (const [kind, section] of Object.entries(SECTIONS)) {
        for (const companionAt of [AT, AT - 1, AT + 1]) {
          values.clear();
          if (value !== undefined) values.set(KEY, value);
          for (const key of ['seed-meta:fixture:data', 'seed-completion:fixture', 'seed-meta:source']) {
            values.set(key, JSON.stringify({ fetchedAt: companionAt, sourceVersion: 'v2' }));
          }
          requests = [];
          const actual = await readSectionFreshness({ ...section, intervalMs: 1000 });
          assert.deepEqual(
            actual,
            await readSectionFreshness({ ...section, intervalMs: 1000 }, fullRead),
            `${kind}, companion ${companionAt - AT}`,
          );
          assert.deepEqual(
            requests.filter(([, key]) => key === KEY).map(([command]) => command),
            expectFullGet ? ['GETRANGE', 'GET'] : ['GETRANGE'],
            kind,
          );
        }
      }
    });
  }
}

test('no cut of a valid envelope parses to anything but its real header', () => {
  const value = envelope({ state: 'ERROR', errorReason: 'é"},"data":{"_seed":{"fetchedAt":1}' }, { _seed: { fetchedAt: 2 }, data: 3 });
  const { _seed } = JSON.parse(value);
  const bytes = Buffer.from(value);
  let parsed = 0;
  for (let end = 0; end <= 600; end++) {
    const header = parseEnvelopeHeader(bytes.subarray(0, end).toString());
    if (header === null) continue;
    parsed++;
    assert.deepEqual(header, { _seed });
  }
  assert.ok(parsed > 0);
});

test('a large dataset costs a few hundred bytes, not the dataset', async () => {
  values.set(KEY, envelope({}, 'x'.repeat(2_000_000)));
  assert.deepEqual(await readSectionFreshness({ canonicalKey: KEY, intervalMs: 1000 }), { fetchedAt: AT });
  assert.ok(sentBytes < 2 * ENVELOPE_HEADER_BYTES, `sent ${sentBytes} bytes`);
});

test('a bundle with a failure backoff still receives the whole payload', async () => {
  values.set(KEY, envelope({}, { rows: 'x'.repeat(5000) }));
  values.set('seed-completion:fixture', JSON.stringify({ fetchedAt: AT }));
  let seen;
  await readSectionFreshness({ ...SECTIONS.completion, intervalMs: 1000 }, undefined, (_section, _seed, data) => { seen = data; });
  assert.equal(seen.rows.length, 5000);
  assert.deepEqual(requests, [['GET', KEY], ['GET', 'seed-completion:fixture']]);
});

const HEADER_FAILURES = {
  'HTTP 503': ({ reply }) => { reply({ error: 'unavailable' }, 503); return true; },
  'a refused command': ({ reply }) => { reply({ error: 'Command not allowed: GETRANGE' }, 403); return true; },
  'an error inside HTTP 200': ({ reply }) => { reply({ error: 'ERR unknown command' }); return true; },
  'a non-JSON reply': ({ res }) => { res.end('<html>'); return true; },
  'a dropped connection': ({ req }) => { req.socket.destroy(); return true; },
  'a reply cut off part way': ({ res }) => {
    res.writeHead(200, { 'Content-Length': 1000 });
    res.write('{"result":"{\\"_seed\\":{', () => res.destroy());
    return true;
  },
};
for (const [name, fail] of Object.entries(HEADER_FAILURES)) {
  test(`${name} on the header read falls back to the full GET`, async () => {
    values.set(KEY, envelope());
    onGetRange = fail;
    assert.deepEqual(await readSectionFreshness({ canonicalKey: KEY, intervalMs: 1000 }), { fetchedAt: AT });
    assert.deepEqual(requests, [['GETRANGE', KEY], ['GET', KEY]]);
  });
}

for (const [name, slow, expected] of [
  ['the header read hangs', () => { onGetRange = () => true; }, []],
  ['the header read is refused and the full GET hangs', () => {
    onGetRange = HEADER_FAILURES['a refused command'];
    onGet = () => true;
  }, [['GET', KEY]]],
]) {
  test(`${name}: one deadline covers both requests and the section reads as due`, async (t) => {
    values.set(KEY, envelope());
    slow();
    const realTimeout = AbortSignal.timeout;
    const deadlines = [];
    t.mock.method(AbortSignal, 'timeout', (ms) => {
      deadlines.push(ms);
      return realTimeout.call(AbortSignal, 200);
    });
    assert.equal(await readSectionFreshness({ canonicalKey: KEY, intervalMs: 1000 }), null);
    assert.deepEqual(deadlines, [REDIS_READ_TIMEOUT_MS]);
    assert.deepEqual(requests, [['GETRANGE', KEY], ...expected]);
  });
}
