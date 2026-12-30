import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, it } from 'node:test';
import { __resetKeyPrefixCacheForTests, cachedFetchJsonWithMeta } from '../server/_shared/redis';
import { __resetRevocationMemoForTest } from '../server/_shared/digest-revocations';
import { drainResponseHeaders } from '../server/_shared/response-headers';
import { listFeedDigest } from '../server/worldmonitor/news/v1/list-feed-digest';
import { isAcceptableDigest } from '../server/worldmonitor/news/v1/_lastgood';
import { evalRedisLua } from './helpers/redis-lua.mjs';

const env = { ...process.env };
const originalFetch = globalThis.fetch;
const key = 'news:digest:v1:full:en';
const link = 'https://example.test/a';
const fixture = JSON.stringify({
  categories: {
    politics: { items: [{ title: 'São Paulo', source: 'Reuters', link }] },
    tech: { items: [{ title: 'B', source: 'AP', link: 'https://example.test/b' }] },
  },
  generatedAt: '2026-12-01T10:00:00Z', feedStatuses: { AP: 'ok' },
  coverage: { itemsServed: 2, publisherCount: 2 },
}, null, 1);
const hash = (s: string) => createHash('sha1').update(s).digest('hex');
let body: string | null;
let revoked: string[] | null;
let override: Response | undefined;
let calls: { command: string[]; signal: AbortSignal | null | undefined }[];
let instance = 0;

beforeEach(() => {
  process.env.UPSTASH_REDIS_REST_URL = `https://fixture-${++instance}.test`;
  process.env.UPSTASH_REDIS_REST_TOKEN = 'test';
  process.env.VERCEL_ENV = 'production';
  delete process.env.LOCAL_API_MODE;
  __resetKeyPrefixCacheForTests();
  body = fixture;
  revoked = [];
  calls = [];
  globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path === '/pipeline') return Response.json([{ result: revoked }]);
    const command = init?.body ? JSON.parse(String(init.body)) : ['GET', decodeURIComponent(path.slice(5))];
    calls.push({ command, signal: init?.signal });
    if (command[0] === 'GET') return Response.json({ result: body });
    if (override) return override;
    // Run the actual script. The Lua test VM only supplies redis.call.
    const shim = "redis.sha1hex=function(v) return redis.call('SHA1HEX',v) end ";
    const result = evalRedisLua(shim + command[1], [command[3]], command.slice(4), (verb: string, args: string[]) => {
      if (verb === 'SHA1HEX') return hash(args[0]!);
      assert.equal(verb, 'GET');
      assert.deepEqual(args, [command[3]]);
      return body;
    });
    return Response.json({ result });
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  process.env = { ...env };
  override = undefined;
  __resetKeyPrefixCacheForTests();
  __resetRevocationMemoForTest();
});

async function serve(category = '', lang = 'en', variant = 'full') {
  __resetRevocationMemoForTest(); // model the existing revocation memo expiring
  const request = new Request('https://example.test/');
  const result = await listFeedDigest({ request } as never, { variant, lang, category });
  return { ...result, noCache: drainResponseHeaders(request)?.['X-No-Cache'] };
}

const verbs = () => calls.map(c => c.command[0]);
const read = (fetcher = async () => ({ unpublished: true })) => cachedFetchJsonWithMeta<object>(key, 900, fetcher, 120, {
  conditionalRead: isAcceptableDigest, cachePositiveResult: false, cacheFailures: false,
});

it('checks Redis for every full English hit and filters a fresh whole body before slicing', async () => {
  const first = await serve();
  first.categories.politics!.items[0]!.title = 'mutated';
  revoked = [link];
  const filtered = await serve('politics');
  assert.equal(filtered.coverage?.itemsServed, 0);
  assert.equal(filtered.noCache, '1');
  revoked = [];
  const restored = await serve();
  assert.equal(restored.categories.politics!.items[0]!.title, 'São Paulo');
  assert.equal(restored.coverage?.itemsServed, 2);
  assert.equal(restored.noCache, undefined);
  revoked = null;
  const unavailable = await serve();
  assert.equal(unavailable.coverage?.state, 'unavailable');
  assert.equal(unavailable.noCache, '1');
  assert.deepEqual(verbs(), ['GET', 'EVAL_RO', 'EVAL_RO', 'EVAL_RO']);
  for (const { command } of calls.slice(1)) assert.deepEqual(command.slice(2), ['1', key, hash(fixture)]);
});

it('replaces changed bytes in one trip and isolates namespace, language and variant', async () => {
  await serve();
  body = fixture.replace('São Paulo', 'Rollover');
  assert.equal((await serve()).categories.politics!.items[0]!.title, 'Rollover');
  await serve();
  assert.equal(calls[2]!.command[4], hash(body));
  await serve('', 'fr');
  await serve('', 'en', 'tech');
  process.env.VERCEL_ENV = 'preview';
  process.env.VERCEL_GIT_COMMIT_SHA = 'abcdef123';
  __resetKeyPrefixCacheForTests();
  await serve();
  await serve();
  assert.deepEqual(verbs(), ['GET', 'EVAL_RO', 'EVAL_RO', 'GET', 'GET', 'GET', 'EVAL_RO']);
  assert.equal(calls.at(-1)!.command[3], 'preview:abcdef12:' + key);
});

it('preserves negative hits, then rebuilds once on DEL/expiry without remembering an unpublished build', async () => {
  await read();
  body = JSON.stringify('__WM_NEG__');
  assert.deepEqual(await read(), { data: null, source: 'cache', leader: false });
  body = fixture;
  await read();
  body = null;
  let builds = 0;
  const build = async () => {
    builds++;
    await new Promise(resolve => setImmediate(resolve));
    return { unpublished: true };
  };
  const results = await Promise.all([read(build), read(build)]);
  assert.equal(builds, 1);
  assert.ok(results.every(r => r.source === 'fresh'));
  assert.equal((await read()).source, 'fresh');
  assert.deepEqual(verbs(), ['GET', 'EVAL_RO', 'GET', 'EVAL_RO', 'EVAL_RO', 'GET']);
});

it('uses the original timeout for a fallback GET and never treats an error or malformed marker as a hit', async () => {
  for (const reply of [{ error: 'unsupported' }, { result: 1, error: 'failed' }, { result: [1] }]) {
    body = fixture;
    await read();
    override = Response.json(reply);
    body = null;
    assert.equal((await read()).source, 'fresh');
    assert.deepEqual(verbs().slice(-2), ['EVAL_RO', 'GET']);
    assert.ok(calls.at(-1)!.signal);
    assert.equal(calls.at(-2)!.signal, calls.at(-1)!.signal);
    override = undefined;
  }
});

it('does not retain oversized UTF-8 values or send scripts to the Docker proxy or sidecar', async () => {
  body = fixture.replace('São Paulo', '界'.repeat(180_000));
  await read();
  await read();
  process.env.UPSTASH_REDIS_REST_URL = 'http://redis-rest:80';
  body = fixture;
  await read();
  await read();
  process.env.LOCAL_API_MODE = 'tauri-sidecar';
  assert.equal((await read()).source, 'fresh');
  assert.deepEqual(verbs(), ['GET', 'GET', 'GET', 'GET']);
});

it('cannot use a marker after timeout or start a second timeout for GET', async t => {
  await read();
  const controller = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => controller.signal);
  controller.abort();
  assert.equal((await read()).source, 'fresh');
  assert.deepEqual(verbs(), ['GET', 'EVAL_RO']);
});

it('evaluates conditionalRead on unwrapped seed envelopes and declines retention without throwing on non-matching hits', async () => {
  const enveloped = JSON.stringify({
    _seed: { fetchedAt: 1_700_000_000_000, sourceVersion: 'test', recordCount: 2, schemaVersion: 1, state: 'OK' },
    data: JSON.parse(fixture),
  });
  body = enveloped;
  const first = await read();
  assert.equal(first.source, 'cache');
  assert.equal((first.data as { coverage?: { itemsServed?: number } })?.coverage?.itemsServed, 2);
  const second = await read();
  assert.equal(second.source, 'cache');
  assert.deepEqual(verbs(), ['GET', 'EVAL_RO']);

  // Non-matching payload still returns a cache hit without throwing a Vercel-only error, and is not retained.
  body = JSON.stringify({ categories: {} });
  const rejected = await read();
  assert.equal(rejected.source, 'cache');
  assert.deepEqual(rejected.data, { categories: {} });
  const afterRejected = await read();
  assert.equal(afterRejected.source, 'cache');
  assert.deepEqual(verbs(), ['GET', 'EVAL_RO', 'EVAL_RO', 'GET']);
});

it('suppresses EVAL_RO during cooldown after a command-unsupported error instead of oscillating', async () => {
  await read();
  override = Response.json({ error: "ERR unknown command 'EVAL_RO'" });
  const fallback = await read();
  assert.equal(fallback.source, 'cache');
  override = undefined;
  assert.equal((await read()).source, 'cache');
  assert.equal((await read()).source, 'cache');
  assert.deepEqual(verbs(), ['GET', 'EVAL_RO', 'GET', 'GET', 'GET']);
});
