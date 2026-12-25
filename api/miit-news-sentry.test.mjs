/**
 * Observes api/miit-news.js Sentry envelopes. captureSilentError is a no-op
 * under NODE_TEST_CONTEXT, and `_sentry-common.js` parses the DSN once at
 * module load, so this file owns the environment before importing the handler.
 */

delete process.env.NODE_TEST_CONTEXT;
process.env.VITE_SENTRY_DSN = 'https://testkey@127.0.0.1/4242';

import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';

const ENVELOPE_URL = 'https://127.0.0.1/api/4242/envelope/';
const NOW = Date.parse('2026-10-03T17:00:00Z');
const ARTICLE = 'https://www.miit.gov.cn/zwgk/zcwj/wjfb/tz/art/2026/art_7d2e760b4be94217b8f55caec840b30d.html';
const TITLE = '四部门关于开展2026年度享受增值税加计抵减政策的集成电路企业清单制定工作的通知';
const listing = `<li><span>2026-09-30</span><p><a href="${ARTICLE}" title="${TITLE}">${TITLE}</a></p></li>`;
const LAST_GOOD = [{ title: TITLE, link: ARTICLE, date: '2026-09-29T16:00:00.000Z' }];

const originalFetch = globalThis.fetch;
const originalRedisUrl = process.env.UPSTASH_REDIS_REST_URL;
const originalRedisToken = process.env.UPSTASH_REDIS_REST_TOKEN;

const { default: handler } = await import('./miit-news.js');

beforeEach((t) => {
  t.mock.method(Date, 'now', () => NOW);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalRedisUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
  else process.env.UPSTASH_REDIS_REST_URL = originalRedisUrl;
  if (originalRedisToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
  else process.env.UPSTASH_REDIS_REST_TOKEN = originalRedisToken;
});

function parseEnvelope(body) {
  const lines = body.split('\n');
  assert.equal(JSON.parse(lines[1]).type, 'event', 'envelope item must be an event');
  return JSON.parse(lines[2]);
}

function redisMock({ lastGood = null, cooldown = null, claim = 'auto', failClaim = Boolean(0), lostClaimCooldown = null } = {}) {
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
  const store = new Map();
  if (lastGood) store.set('miit:news-listing:last-good:v1', lastGood);
  if (cooldown) store.set('miit:news-listing:failure-cooldown:v1', cooldown);
  return (url, options) => {
    if (url.startsWith('https://redis.example/get/')) {
      const key = decodeURIComponent(url.slice('https://redis.example/get/'.length)).replace(/^.*?(miit:)/, '$1');
      const value = store.get(key);
      return Response.json({ result: value === undefined ? null : JSON.stringify(value) });
    }
    if (url === 'https://redis.example/pipeline') {
      const body = JSON.parse(options.body);
      if (failClaim && body.some((command) => command[0] === 'SET' && String(command[1]).includes('failure-cooldown'))) {
        return Response.json(body.map(() => ({ error: 'ERR' })), { status: 500 });
      }
      return Response.json(body.map((command) => {
        const key = String(command[1] ?? '').replace(/^.*?(miit:)/, '$1');
        if (command[0] === 'SET' && command.includes('NX')) {
          if (claim === 'lost' || store.has(key)) {
            if (lostClaimCooldown) store.set('miit:news-listing:failure-cooldown:v1', lostClaimCooldown);
            return { result: null };
          }
          store.set(key, JSON.parse(command[2]));
          return { result: 'OK' };
        }
        if (command[0] === 'SET') store.set(key, JSON.parse(command[2]));
        if (command[0] === 'DEL') store.delete(key);
        return { result: 'OK' };
      }));
    }
    return null;
  };
}

async function runHandler({ lastGood = null, cooldown = null, claim = 'auto', failClaim = Boolean(0), lostClaimCooldown = null, live }) {
  const envelopes = [];
  const redis = redisMock({ lastGood, cooldown, claim, failClaim, lostClaimCooldown });
  let liveFetches = 0;
  globalThis.fetch = async (url, options) => {
    if (String(url).startsWith(ENVELOPE_URL)) {
      envelopes.push(String(options?.body ?? ''));
      return new Response('', { status: 200 });
    }
    const cached = redis(url, options);
    if (cached) return cached;
    if (url === 'https://www.miit.gov.cn/') {
      liveFetches += 1;
      return live();
    }
    throw new Error(`Unexpected test fetch: ${url}`);
  };
  const response = await handler(new Request('https://example.test/api/miit-news'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  return { response, envelopes, liveFetches };
}

test('empty listing with last-good captures a warning, not an error', async () => {
  const { response, envelopes } = await runHandler({
    lastGood: LAST_GOOD,
    live: () => new Response('<html></html>'),
  });
  assert.equal(response.status, 200);
  assert.equal(envelopes.length, 1);
  const event = parseEnvelope(envelopes[0]);
  assert.equal(event.level, 'warning');
  assert.deepEqual(event.fingerprint, ['api/miit-news', 'listing', 'Error']);
  assert.match(envelopes[0], /MIIT listing has no dated official articles/);
});

test('cooldown-served last-good does not capture another Sentry event', async () => {
  const { response, envelopes, liveFetches } = await runHandler({
    lastGood: LAST_GOOD,
    cooldown: 1,
    live: () => { throw new Error('cooldown must not refetch MIIT'); },
  });
  assert.equal(response.status, 200);
  assert.equal(liveFetches, 0);
  assert.deepEqual(envelopes, []);
});

test('empty listing with no last-good still captures an error', async () => {
  const { response, envelopes } = await runHandler({
    live: () => new Response('<html></html>'),
  });
  assert.equal(response.status, 502);
  assert.equal(envelopes.length, 1);
  assert.equal(parseEnvelope(envelopes[0]).level, 'error');
  assert.deepEqual(parseEnvelope(envelopes[0]).fingerprint, ['api/miit-news', 'listing', 'Error']);
});

test('listing TimeoutError with no last-good stays a warning', async () => {
  const { response, envelopes } = await runHandler({
    live: () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); },
  });
  assert.equal(response.status, 502);
  assert.equal(envelopes.length, 1);
  assert.equal(parseEnvelope(envelopes[0]).level, 'warning');
});

test('won cooldown claim captures a warning once while serving last-good', async () => {
  const { response, envelopes } = await runHandler({
    lastGood: LAST_GOOD,
    claim: 'auto',
    live: () => new Response('<html></html>'),
  });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /<rss/);
  assert.equal(envelopes.length, 1);
  assert.equal(parseEnvelope(envelopes[0]).level, 'warning');
});

test('lost cooldown claim serves last-good without capturing Sentry', async () => {
  const { response, envelopes } = await runHandler({
    lastGood: LAST_GOOD,
    claim: 'lost',
    live: () => new Response('<html></html>'),
  });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /<rss/);
  assert.deepEqual(envelopes, []);
});

test('lost cooldown claim serves last-good with the remaining cache lifetime', async () => {
  const { response, envelopes } = await runHandler({
    lastGood: LAST_GOOD,
    claim: 'lost',
    lostClaimCooldown: { expiresAt: NOW + 45_000 },
    live: () => new Response('<html></html>'),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'public, max-age=45, s-maxage=45');
  assert.match(await response.text(), /<rss/);
  assert.deepEqual(envelopes, []);
});

test('cooldown claim Redis error fails open, serves last-good, and captures a warning', async () => {
  const { response, envelopes } = await runHandler({
    lastGood: LAST_GOOD,
    failClaim: Boolean(1),
    live: () => new Response('<html></html>'),
  });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /<rss/);
  assert.equal(envelopes.length, 1);
  assert.equal(parseEnvelope(envelopes[0]).level, 'warning');
});
