import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { getEuPublicSafetySource } from '../shared/eu-public-safety-sources';

// Sentry WORLDMONITOR-ZR: edge frames are anonymous, so a capture without a
// fingerprint joins whatever issue shares its stack. The pre-cap report capture
// joined a group that held `Feed body too large` events from api/rss-proxy.
//
// `_sentry-common.js` reads the DSN once at import, and only outside a test
// context, so both are set before the digest module loads.
const originalEnv = process.env;
process.env = {
  ...originalEnv,
  VITE_SENTRY_DSN: 'https://testpublickey@sentry.test/12345',
  UPSTASH_REDIS_REST_URL: 'https://redis.retention.invalid',
  UPSTASH_REDIS_REST_TOKEN: 'test',
};
delete process.env.NODE_TEST_CONTEXT;
delete process.env.LOCAL_API_MODE;

const originalFetch = globalThis.fetch;
const { fetchAndParseRss } = await import('../server/worldmonitor/news/v1/list-feed-digest.ts');
const { createRedisFetch } = await import('./helpers/fake-upstash-redis.mts');

after(() => {
  globalThis.fetch = originalFetch;
  process.env = originalEnv;
});

type SentryEvent = {
  fingerprint?: string[];
  tags: Record<string, string>;
  exception: { values: Array<{ value: string }> };
};

/** Fail the Redis pipeline that carries `failingCommand` and return the one event captured. */
async function captureFailure(sourceId: string, failingCommand: 'SMEMBERS' | 'EVAL'): Promise<SentryEvent> {
  const source = getEuPublicSafetySource(sourceId)!;
  const xml = `<rss version="2.0"><channel><title>t</title><item><title>Incendie dans un entrepot</title><link>https://${new URL(source.feedUrl).hostname}/a-1</link><pubDate>${new Date(Date.now() - 60_000).toUTCString()}</pubDate></item></channel></rss>`;
  const redis = createRedisFetch({});
  const events: SentryEvent[] = [];

  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('https://sentry.test/')) {
      events.push(JSON.parse(String(init?.body).trim().split('\n').at(-1)!));
      return new Response('{}');
    }
    if (url === source.feedUrl) return new Response(xml);
    if (url.endsWith('/pipeline')) {
      const commands = JSON.parse(String(init?.body)) as unknown[][];
      if (commands.some(([op]) => op === failingCommand)) return new Response('down', { status: 503 });
      if (commands.every(([op]) => op === 'SMEMBERS')) return Response.json(commands.map(() => ({ result: [] })));
    }
    return redis.fetchImpl(url, init);
  }) as typeof globalThis.fetch;

  await fetchAndParseRss(
    { name: source.sourceId, url: source.feedUrl, lang: 'fr' },
    'full',
    new AbortController().signal,
    { awaitRetention: true },
  );
  // The capture is not awaited by the caller.
  for (let i = 0; i < 50 && events.length === 0; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(events.length, 1, 'the failed capture reports exactly one event');
  return events[0]!;
}

describe('report-retention capture fingerprint', () => {
  it('groups every Redis failure mode and source under its own issue', async () => {
    const revocation = await captureFailure('La Dépêche du Midi', 'SMEMBERS');
    const batchRead = await captureFailure('ICI (France Bleu)', 'EVAL');

    assert.match(revocation.exception.values[0]!.value, /revocation set is unreadable/);
    assert.match(batchRead.exception.values[0]!.value, /Redis report batch read failed/);
    assert.equal(revocation.tags.source, 'La Dépêche du Midi');
    assert.equal(batchRead.tags.source, 'ICI (France Bleu)');

    assert.deepEqual(revocation.fingerprint, ['report-retention', 'pre-cap-capture', 'Error']);
    assert.deepEqual(batchRead.fingerprint, revocation.fingerprint);
  });
});
