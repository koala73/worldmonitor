import assert from 'node:assert/strict';
import { before, beforeEach, describe, it } from 'node:test';
import nodePath, { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { NEWS_LANGUAGES } from '../src/shared/public-rpc-cache';

import {
  ATTEMPT_META_TTL_S,
  LASTGOOD_MAX_AGE_MS,
  LASTGOOD_MIN_ITEM_PCT,
  nextPeak,
  LASTGOOD_TTL_S,
  REVOKED_URLS_KEY,
  attemptMetaKey,
  classifyStaleSnapshot,
  filterRevokedUrls,
  isAcceptableDigest,
  isEligibleScope,
  isStaleReason,
  lastGoodKey,
  parseAcceptedMeta,
  shouldReplaceAccepted,
} from '../server/worldmonitor/news/v1/_lastgood';

const here = dirname(fileURLToPath(import.meta.url));

const NOW = Date.UTC(2026, 7, 22, 12, 0, 0);
const ONE_ITEM = { categories: { politics: { items: [{ link: 'https://a.test/1' }] } } };
const RICHER = { categories: { politics: { items: [{ link: 'https://a.test/1' }] }, tech: { items: [{ link: 'https://b.test/1' }] } } };

describe('durable last-good policy (#7084)', () => {
  it('keys the accepted snapshot and attempt metadata by scope', () => {
    assert.equal(lastGoodKey('full', 'en'), 'news:digest:lastgood:v1:full:en');
    assert.equal(attemptMetaKey('tech', 'fr'), 'news:digest:attempt:v1:tech:fr');
    assert.notEqual(lastGoodKey('full', 'en'), lastGoodKey('full', 'fr'));
    assert.notEqual(lastGoodKey('full', 'en'), lastGoodKey('tech', 'en'));
  });

  it('accepts supported digest languages and rejects unsupported scope keys', () => {
    for (const lang of NEWS_LANGUAGES) assert.ok(isEligibleScope('full', lang), lang);
    assert.ok(!isEligibleScope('full', 'zz'));
    assert.ok(!isEligibleScope('full', 'zzz'));
    assert.ok(!isEligibleScope('full', 'english'));
    assert.ok(!isEligibleScope('../etc', 'en'));
    assert.ok(!isEligibleScope('full', 'E1'));
  });

  it('expires the accepted snapshot after six hours', () => {
    assert.equal(LASTGOOD_TTL_S, 6 * 60 * 60);
    assert.equal(LASTGOOD_MAX_AGE_MS, 6 * 60 * 60 * 1000);
    assert.ok(ATTEMPT_META_TTL_S > LASTGOOD_TTL_S, 'attempt metadata outlives the snapshot');
  });

  it('names gate-held as its own stale reason, distinct from a failed rebuild', () => {
    assert.equal(isStaleReason('empty-rebuild'), true);
    assert.equal(isStaleReason('build-error'), true);
    assert.equal(isStaleReason('gate-held'), true);
    assert.equal(isStaleReason(''), false);
    assert.equal(isStaleReason('held-incumbent'), false);
  });

  it('accepts only structurally valid digests with real content', () => {
    assert.ok(isAcceptableDigest(ONE_ITEM));
    assert.ok(isAcceptableDigest(RICHER));
    assert.ok(isAcceptableDigest({ categories: { malformed: null, ...ONE_ITEM.categories } }));
    assert.ok(!isAcceptableDigest({ categories: {} }));
    assert.ok(!isAcceptableDigest({ categories: { politics: { items: [] } } }));
    assert.ok(!isAcceptableDigest({ categories: { politics: { items: 'not-an-array' } } } as any));
    assert.ok(!isAcceptableDigest({ categories: { politics: { items: { length: 1 } } } } as any));
    assert.ok(!isAcceptableDigest({ categories: { politics: null } }));
    assert.ok(!isAcceptableDigest(null));
    assert.ok(!isAcceptableDigest(undefined));
    assert.ok(!isAcceptableDigest({}));
  });

  it('replaces when there is no accepted snapshot or it has expired', () => {
    assert.deepEqual(shouldReplaceAccepted(null, { categoryCount: 1, itemCount: 1 }, NOW), {
      replace: true,
      reason: 'no-accepted-snapshot',
    });
    const expired = { acceptedAt: NOW - LASTGOOD_MAX_AGE_MS - 1, categoryCount: 5, itemCount: 50 };
    assert.deepEqual(shouldReplaceAccepted(expired, { categoryCount: 1, itemCount: 1 }, NOW), {
      replace: true,
      reason: 'current-expired',
    });
  });

  it('does not expire at exactly the six-hour boundary -- only past it', () => {
    const atBoundary = { acceptedAt: NOW - LASTGOOD_MAX_AGE_MS, categoryCount: 4, itemCount: 40 };
    // Exactly at the bound is still live, so a narrower candidate must not win.
    assert.equal(shouldReplaceAccepted(atBoundary, { categoryCount: 1, itemCount: 1 }, NOW).replace, false);
    const justPast = { acceptedAt: NOW - LASTGOOD_MAX_AGE_MS - 1, categoryCount: 4, itemCount: 40 };
    assert.equal(shouldReplaceAccepted(justPast, { categoryCount: 1, itemCount: 1 }, NOW).replace, true);
  });

  it('a FUTURE acceptedAt is corrupt and cannot veto -- same rule as the serve path', () => {
    // classifyStaleSnapshot refuses to SERVE a future-dated row; letting the
    // same row VETO replacement would wedge an unservable snapshot in place
    // until its TTL expired.
    const corrupt = { acceptedAt: NOW + 60_000, categoryCount: 9, itemCount: 900 };
    assert.deepEqual(shouldReplaceAccepted(corrupt, { categoryCount: 1, itemCount: 1 }, NOW), {
      replace: true,
      reason: 'current-corrupt-future',
    });
  });

  it('a materially narrower candidate serves but does not displace a richer live snapshot', () => {
    const live = { acceptedAt: NOW - 60_000, categoryCount: 4, itemCount: 40 };
    assert.deepEqual(shouldReplaceAccepted(live, { categoryCount: 2, itemCount: 40 }, NOW), {
      replace: false,
      reason: 'narrower-categories:2<4',
    });
    // Equal or richer on BOTH dimensions replaces.
    assert.equal(shouldReplaceAccepted(live, { categoryCount: 4, itemCount: 40 }, NOW).replace, true);
    assert.equal(shouldReplaceAccepted(live, { categoryCount: 6, itemCount: 60 }, NOW).replace, true);
  });

  it('richness is depth as well as breadth -- same categories, far fewer items does not displace', () => {
    const live = { acceptedAt: NOW - 60_000, categoryCount: 4, itemCount: 400 };
    // Comparing categories alone let this through, so a build that produced
    // one item per category could evict a live snapshot holding hundreds.
    assert.deepEqual(shouldReplaceAccepted(live, { categoryCount: 4, itemCount: 4 }, NOW), {
      replace: false,
      reason: 'narrower-items:4<80%of400',
    });
  });

  it('ordinary drift in item count replaces -- a strict comparison froze the live digest', () => {
    // Production, 2026-09-19: `full` served a 03:58 UTC body for ~6h. Fresh builds came
    // back in 5s with 17 categories / 289 items and were each rejected against the
    // 17 / 294 incumbent, which also parked a 120s rebuild cooldown every time.
    const live = { acceptedAt: NOW - 4 * 60 * 60 * 1000, categoryCount: 17, itemCount: 294 };
    assert.deepEqual(shouldReplaceAccepted(live, { categoryCount: 17, itemCount: 289 }, NOW), {
      replace: true,
      reason: 'not-narrower',
    });
  });

  it('draws the depth line at LASTGOOD_MIN_ITEM_PCT of the incumbent, inclusive', () => {
    assert.equal(LASTGOOD_MIN_ITEM_PCT, 80);
    const live = { acceptedAt: NOW - 60_000, categoryCount: 4, itemCount: 100 };
    assert.equal(shouldReplaceAccepted(live, { categoryCount: 4, itemCount: 80 }, NOW).replace, true);
    assert.equal(shouldReplaceAccepted(live, { categoryCount: 4, itemCount: 79 }, NOW).replace, false);
    // Breadth stays strict: losing a whole category is never "drift".
    assert.equal(shouldReplaceAccepted(live, { categoryCount: 3, itemCount: 100 }, NOW).replace, false);
  });

  it('anchors the depth floor to the six-hour peak so 20% steps cannot compound', () => {
    const live = { acceptedAt: NOW - 60_000, categoryCount: 4, itemCount: 80, peakItemCount: 100, peakAt: NOW - 120_000 };
    assert.deepEqual(shouldReplaceAccepted(live, { categoryCount: 4, itemCount: 64 }, NOW), {
      replace: false,
      reason: 'narrower-items:64<80%of100',
    });
    assert.equal(shouldReplaceAccepted(live, { categoryCount: 4, itemCount: 80 }, NOW).replace, true);
    // An expired peak cannot veto: 64 is 80% of the live incumbent.
    const stalePeak = { ...live, peakAt: NOW - LASTGOOD_MAX_AGE_MS - 1 };
    assert.equal(shouldReplaceAccepted(stalePeak, { categoryCount: 4, itemCount: 64 }, NOW).replace, true);
    // Revocations shrank the incumbent after publication: the stored peak was
    // measured on items that no longer count, so only the re-measured body anchors.
    assert.equal(shouldReplaceAccepted(live, { categoryCount: 4, itemCount: 50 }, NOW, 50).replace, true);
  });

  it('carries the richer of peak and candidate into the next row', () => {
    const live = { acceptedAt: NOW - 60_000, categoryCount: 4, itemCount: 100 };
    assert.deepEqual(nextPeak(live, 80, NOW, NOW), { peakItemCount: 100, peakAt: NOW - 60_000 });
    assert.deepEqual(nextPeak(live, 120, NOW, NOW), { peakItemCount: 120, peakAt: NOW });
    assert.deepEqual(nextPeak(null, 80, NOW, NOW), { peakItemCount: 80, peakAt: NOW });
    const expired = { ...live, acceptedAt: NOW - LASTGOOD_MAX_AGE_MS - 1 };
    assert.deepEqual(nextPeak(expired, 80, NOW, NOW), { peakItemCount: 80, peakAt: NOW });
  });

  it('the Redis script and the sidecar gate share one threshold', async () => {
    const { DIGEST_LASTGOOD_PUBLISH_SCRIPT } = await import('../shared/digest-lastgood-publish-script.mjs');
    assert.match(
      DIGEST_LASTGOOD_PUBLISH_SCRIPT,
      new RegExp(`nextData\\.items \\* 100 < currentData\\.items \\* ${LASTGOOD_MIN_ITEM_PCT}\\b`),
    );
  });

  it('a malformed stored snapshot reads as "no snapshot", never as an unreplaceable one', () => {
    // Missing fields used to produce NaN comparisons that were false in both
    // directions, wedging the key until its TTL expired.
    assert.equal(parseAcceptedMeta({ categoryCount: 3 }), null);
    assert.equal(parseAcceptedMeta({ acceptedAt: 'nope', categoryCount: 3 }), null);
    assert.equal(parseAcceptedMeta(null), null);
    assert.deepEqual(parseAcceptedMeta({ acceptedAt: NOW, categoryCount: 3 }), {
      acceptedAt: NOW, categoryCount: 3, itemCount: 0,
    });
  });

  it('serves a valid snapshot inside the window and reports its age', () => {
    const ageMs = 45 * 60 * 1000;
    const verdict = classifyStaleSnapshot({ acceptedAt: NOW - ageMs, data: ONE_ITEM }, NOW);
    assert.equal(verdict.serve, true);
    assert.equal(verdict.outcome, 'stale');
    assert.equal(verdict.ageSeconds, 45 * 60);
  });

  it('does not serve a missing, expired, future-dated, or empty snapshot', () => {
    assert.equal(classifyStaleSnapshot(null, NOW).outcome, 'unavailable');
    assert.equal(
      classifyStaleSnapshot({ acceptedAt: NOW - LASTGOOD_MAX_AGE_MS - 5_000, data: ONE_ITEM }, NOW).outcome,
      'expired',
    );
    // A future acceptedAt is corrupt, not zero-age.
    assert.equal(classifyStaleSnapshot({ acceptedAt: NOW + 60_000, data: ONE_ITEM }, NOW).outcome, 'expired');
    assert.equal(
      classifyStaleSnapshot({ acceptedAt: NOW - 60_000, data: { categories: {} } }, NOW).outcome,
      'unavailable',
    );
  });

  it('applies the same revocation filter to item lists both paths share', () => {
    const items = [
      { link: 'https://a.test/1' },
      { link: 'https://b.test/2' },
      { link: undefined },
    ];
    assert.deepEqual(filterRevokedUrls(items, new Set()), { kept: items, dropped: 0 });
    const filtered = filterRevokedUrls(items, new Set(['https://a.test/1']));
    assert.deepEqual(
      filtered.kept.map((i) => i.link),
      ['https://b.test/2', undefined],
    );
    assert.equal(filtered.dropped, 1);
  });

  it('names the revocation key as a single narrow versioned set', () => {
    assert.equal(REVOKED_URLS_KEY, 'news:digest:revoked-urls:v1');
  });
});

/**
 * Executable wiring tests (#7084).
 *
 * These replace a block that asserted `assert.match(digestSource, ...)` against
 * list-feed-digest.ts read as TEXT. Those passed whether or not the code
 * worked -- deleting a `return null` while leaving its console.warn in place
 * kept them green -- so every defect in the serving path shipped past them.
 * Here the module is bundled with its Redis boundary stubbed and the functions
 * are actually invoked.
 */
describe('durable last-good wiring (#7084)', () => {
  const root = resolve(here, '..');
  type Read = { status: 'hit'; value: unknown } | { status: 'miss' } | { status: 'error'; error: unknown };

  const stub = {
    reads: new Map<string, Read>(),
    readCalls: [] as string[],
    writes: [] as Array<{ key: string; value: unknown; ttl: number }>,
    writeResult: true,
    pipeline: (async () => [{ result: [] }]) as (c: unknown[][]) => Promise<Array<{ result?: unknown; error?: string }>>,
    transaction: (async (commands: unknown[][]) => commands.map(() => ({ result: 'OK' }))) as
      (c: unknown[][]) => Promise<Array<{ result?: unknown; error?: string }>>,
    // Every runRedisPipeline invocation, recorded so tests can assert on the
    // EVAL guarded publish and on how many revocation reads a request paid.
    pipelineCalls: [] as unknown[][][],
    transactionCalls: [] as unknown[][][],
    // Lets a test drive listFeedDigest's cache-hit vs fresh-build branch.
    fetchMeta: null as null | { data: unknown; source: string; leader: boolean },
    fetchKeys: [] as string[],
    // Requests markNoCacheResponse was called for. The bundle carries its own
    // copy of _shared/response-headers, so its WeakMap is a different instance
    // from anything this file could import directly -- stub it instead.
    noCache: [] as unknown[],
    responseHeaders: new Map<unknown, Record<string, string>>(),
    // #7084: false models a deployment with no Redis configured at all, which
    // must read as "no revocation store exists" (readable), NOT as a failed
    // read — the two were conflated and blanked the endpoint on preview
    // deploys and local dev runs.
    redisConfigured: true,
    // Every captureSilentError call. Without a DSN the real reporter is a no-op, so
    // "did this reach Sentry" is only observable through a stub.
    captures: [] as Array<{ message: string; opts: any }>,
  };
  let mod: any;

  const evalCalls = () =>
    stub.pipelineCalls.flat().filter((cmd: any) => Array.isArray(cmd) && cmd[0] === 'EVAL');
  const smembersCalls = () =>
    stub.pipelineCalls.flat().filter((cmd: any) => Array.isArray(cmd) && cmd[0] === 'SMEMBERS');

  before(async () => {
    (globalThis as any).__digestRedisStub = stub;
    const shim = [
      'const s = globalThis.__digestRedisStub;',
      'export async function readCachedJson(k) { s.readCalls.push(k); return s.reads.get(k) ?? { status: "miss" }; }',
      'export async function setCachedJson(k, v, t) { s.writes.push({ key: k, value: v, ttl: t }); return s.writeResult; }',
      'export async function setCachedJsonIfAbsent() { return false; }',
      'export async function compareAndDeleteRedisKey() { return false; }',
      'export async function deleteCachedKey() { return true; }',
      'export async function cachedFetchJson() { return null; }',
      'export async function cachedFetchJsonWithMeta(k, _t, _f, _n, o) { s.fetchKeys.push(k); const r = s.fetchMeta ?? { data: null, source: "skipped", leader: false }; if (r.data && r.source === "fresh" && r.leader) await o?.onPositiveResult?.(r.data); return r; }',
      'export async function getCachedJson() { return null; }',
      'export async function getCachedJsonBatch() { return new Map(); }',
      'export async function getCachedJsonBatchByMget() { return new Map(); }',
      'export function isRedisConfigured() { return s.redisConfigured !== false; }',
      'export async function runRedisPipeline(c) { s.pipelineCalls.push(c); return s.pipeline(c); }',
      'export async function runRedisTransaction(c) { s.transactionCalls.push(c); return s.transaction(c); }',
      'export const REDIS_PIPELINE_TIMEOUT_MS = 5000;',
    ].join('\n');
    const result = await build({
      stdin: {
        contents: "export * from './server/worldmonitor/news/v1/list-feed-digest.ts'; export { createNewsServiceRoutes } from './src/generated/server/worldmonitor/news/v1/service_server.ts'; export { __resetRevocationMemoForTest } from './server/_shared/digest-revocations.ts';",
        loader: 'ts',
        resolveDir: root,
        sourcefile: 'digest-lastgood-test-entry.ts',
      },
      bundle: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      target: 'node20',
      write: false,
      plugins: [{
        name: 'stub-redis',
        setup(b: any) {
          // Resolve to an absolute path before deciding. Matching the import
          // SPELLING missed `./redis` from inside server/_shared (which is how
          // digest-revocations.ts reaches it), so that module silently bundled
          // the REAL redis client and read process.env instead of the stub.
          b.onResolve({ filter: /redis(\.ts)?$/ }, (args: any) => {
            const resolved = nodePath.resolve(args.resolveDir ?? root, args.path);
            return resolved.endsWith(nodePath.join('server', '_shared', 'redis'))
              || resolved.endsWith(nodePath.join('server', '_shared', 'redis.ts'))
              ? { path: 'redis-stub', namespace: 'redisstub' }
              : undefined;
          });
          b.onLoad({ filter: /.*/, namespace: 'redisstub' }, () => ({ contents: shim, loader: 'js' }));
          b.onResolve({ filter: /_sentry-edge(\.js)?$/ }, () => ({ path: 'sentry-stub', namespace: 'sentrystub' }));
          b.onLoad({ filter: /.*/, namespace: 'sentrystub' }, () => ({
            contents: [
              'const s = globalThis.__digestRedisStub;',
              'export function captureSilentError(err, opts) { s.captures.push({ message: String(err?.message ?? err), opts }); return Promise.resolve(); }',
              'export function captureEdgeException() { return Promise.resolve(); }',
            ].join('\n'),
            loader: 'js',
          }));
          b.onResolve({ filter: /response-headers$/ }, () => ({ path: 'headers-stub', namespace: 'headerstub' }));
          b.onLoad({ filter: /.*/, namespace: 'headerstub' }, () => ({
            contents: [
              'const s = globalThis.__digestRedisStub;',
              'export function markNoCacheResponse(req) { s.noCache.push(req); }',
              'export function setResponseHeader(req, key, value) { const cur = s.responseHeaders.get(req) ?? {}; cur[key] = value; s.responseHeaders.set(req, cur); }',
              'export function drainResponseHeaders() { return undefined; }',
            ].join('\n'),
            loader: 'js',
          }));
        },
      }],
    });
    const source = result.outputFiles[0]?.text;
    assert.ok(source, 'esbuild must emit the digest harness');
    mod = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  });

  // Each test sets its own revocations; drop the previous test's memoized read.
  beforeEach(() => mod.__resetRevocationMemoForTest());

  const reset = () => {
    stub.reads.clear();
    stub.readCalls.length = 0;
    stub.writes.length = 0;
    stub.writeResult = true;
    stub.pipeline = async () => [{ result: [] }];
    stub.pipelineCalls.length = 0;
    stub.transaction = async (commands) => commands.map(() => ({ result: 'OK' }));
    stub.transactionCalls.length = 0;
    stub.fetchMeta = null;
    stub.fetchKeys.length = 0;
    stub.redisConfigured = true;
    stub.noCache.length = 0;
    stub.responseHeaders.clear();
    stub.captures.length = 0;
    mod.__testing__.fallbackDigestCache.clear();
    mod.__testing__.lastGoodStoreTesting.activeAttempts.clear();
    mod.__testing__.lastGoodStoreTesting.recentFailedAttempts.clear();
    mod.__testing__.lastGoodStoreTesting.failureCooldowns.clear();
    mod.__testing__.lastGoodStoreTesting.gateRejectionReports.clear();
  };

  /** Minimal ServerContext — listFeedDigest only touches ctx.request headers. */
  const ctx = () => ({ request: new Request('https://x.test/api/news/v1/list-feed-digest') }) as any;

  const COVERAGE = {
    state: 'complete', attemptedAt: new Date(NOW).toISOString(), itemsServed: 1, publisherCount: 1,
    feedTotal: 1, feedCompleted: 1, categoryTotal: 1, categoryCompleted: 1, categoryStates: { politics: 'ok' },
    droppedFeedCap: 0, droppedUndated: 0, droppedFreshness: 0, droppedCategoryCap: 0,
    servedStale: false, staleAgeSeconds: 0, staleReason: '',
  };

  const body = (links: string[], coverage?: unknown, generatedAt = new Date(NOW).toISOString()) => ({
    categories: { politics: { items: links.map((l) => ({ link: l, source: 'S' })) } },
    feedStatuses: {},
    generatedAt,
    ...(coverage === undefined ? {} : { coverage }),
  });

  it('rejects malformed language scopes before any cache or feed work', async () => {
    for (const lang of ['xx', 'zz', 'english', 'en-US', 'EN', 'en\n', ' en', 'a', 'a'.repeat(10_000), '../en', 'en:other', 1, null, {}, false]) {
      reset();
      stub.fetchMeta = { data: body(['https://a/1'], COVERAGE), source: 'cache', leader: false };
      await assert.rejects(mod.listFeedDigest(ctx(), { variant: 'full', lang }), {
        name: 'ValidationError',
        violations: [{ field: 'lang', description: 'must be a lowercase two-letter language code' }],
      });
      assert.deepEqual(stub.fetchKeys, []);
      assert.deepEqual(stub.readCalls, []);
      assert.deepEqual(stub.pipelineCalls, []);
      assert.deepEqual(stub.transactionCalls, []);
      assert.deepEqual(stub.writes, []);
      assert.equal(mod.__testing__.fallbackDigestCache.size, 0);
    }
  });

  it('returns the declared HTTP validation envelope for malformed language', async () => {
    reset();
    const routes = mod.createNewsServiceRoutes({ listFeedDigest: mod.listFeedDigest });
    const route = routes.find((r: { path: string; method: string }) => r.path === '/api/news/v1/list-feed-digest' && r.method === 'GET');
    assert.ok(route);
    const response = await route.handler(new Request('https://x.test/api/news/v1/list-feed-digest?lang=english'), {});
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { violations: [{ field: 'lang', description: 'must be a lowercase two-letter language code' }] });
    assert.deepEqual(stub.fetchKeys, []);
    assert.deepEqual(stub.pipelineCalls, []);
    assert.deepEqual(stub.writes, []);
  });

  it('preserves default English and two-letter language cache scopes', async () => {
    for (const lang of [undefined, '', 'en', 'ar', 'fr', 'zh', 'ja', 'sw']) {
      reset();
      const data = body(['https://a/1'], COVERAGE);
      stub.fetchMeta = { data, source: 'cache', leader: false };
      const result = await mod.listFeedDigest(ctx(), { variant: 'unsupported', lang });
      assert.deepEqual(stub.fetchKeys, [`news:digest:v1:full:${lang || 'en'}`]);
      assert.deepEqual(result.categories, data.categories);
    }
  });

  it('keeps the warm full:en shard when other langs are sprayed past the cap', async () => {
    // The scenario the eviction policy exists for, and the one the original
    // test missed: full:en is already warm, then enough OTHER keys are written
    // to cycle the whole cache. Under the previous policy full:en was evicted
    // (recency was bumped only on rebuild, and it is the key rebuilt least
    // often), leaving degraded serving with nothing to fall back to.
    reset();
    stub.fetchMeta = { data: body(['https://a/1'], COVERAGE), source: 'cache', leader: false };
    const cache = mod.__testing__.fallbackDigestCache;
    await mod.listFeedDigest(ctx(), { variant: 'full', lang: 'en' });
    assert.ok(cache.has('full:en'), 'precondition: full:en is warm');

    for (let i = 0; i < 80; i++) {
      cache.set(`full:x${String(i).padStart(2, '0')}`, { data: body([`https://a/${i}`], COVERAGE), ts: NOW });
      if (cache.size > 50) mod.__testing__.evictOldestIsolateEntry();
    }

    assert.ok(
      cache.has('full:en'),
      'full:en must survive a spray of other shards — degraded serving depends on it',
    );
  });

  it('evicts the least-recently-used isolate entry instead of wiping the cache', async () => {
    // Fill the isolate tier to capacity, then trigger one more write: the
    // warm full:en entry must survive while the oldest key is evicted.
    reset();
    stub.fetchMeta = { data: body(['https://a/1'], COVERAGE), source: 'cache', leader: false };
    const cache = mod.__testing__.fallbackDigestCache;
    for (let i = 0; i < 50; i++) {
      cache.set(`full:l${String(i).padStart(2, '0')}`, { data: body([`https://a/${i}`], COVERAGE), ts: NOW });
    }
    assert.equal(cache.size, 50);
    await mod.listFeedDigest(ctx(), { variant: 'full', lang: 'en' });
    assert.equal(cache.size, 50);
    assert.ok(cache.has('full:en'), 'the high-traffic full:en entry must survive eviction');
  });

  it('a genuine MISS publishes through one atomic guarded write', async () => {
    reset();
    await mod.__testing__.publishAcceptedSnapshot('full', 'en', body(['https://a/1'], COVERAGE));
    const calls = evalCalls();
    assert.equal(calls.length, 1, 'the publish must be a single EVAL, not a read-decide-write pair');
    const cmd = calls[0] as string[];
    // ['EVAL', script, '3', bodyKey, revocationKey, attemptKey, ...argv] — every policy
    // input and the write are inside one atomic operation, which is what
    // closes the two-isolate lost-update race.
    assert.equal(cmd[2], '3');
    assert.equal(cmd[3], lastGoodKey('full', 'en'));
    assert.match(String(cmd[1]), /return 0/, 'the script must be able to refuse a narrower candidate');
    assert.equal(
      stub.writes.filter((w) => w.key === lastGoodKey('full', 'en')).length, 0,
      'no plain SET may bypass the guard outside sidecar mode',
    );
  });

  it('anchors acceptedAt to the CONTENT clock, not the write clock', async () => {
    reset();
    const generatedAt = new Date(NOW - 60 * 60 * 1000).toISOString();
    await mod.__testing__.publishAcceptedSnapshot('full', 'en', body(['https://a/1'], COVERAGE, generatedAt));
    const cmd = evalCalls()[0] as string[];
    // ['EVAL', script, '3', bodyKey, revokedKey, attemptKey, now, maxAge, acceptedAt, ttl, dataJson]
    assert.equal(Number(cmd[8]), Date.parse(generatedAt), 'acceptedAt rides the content clock');
  });

  it('a lost guarded write (script returns 0) is a kept snapshot, not an error', async () => {
    reset();
    stub.pipeline = async (cmds) => cmds.some((c: any) => c[0] === 'EVAL')
      ? [{ result: 0 }]
      : [{ result: [] }];
    // Must not throw and must not fall back to plain writes.
    await mod.__testing__.publishAcceptedSnapshot('full', 'en', body(['https://a/1'], COVERAGE));
    assert.equal(stub.writes.filter((w) => w.key === lastGoodKey('full', 'en')).length, 0);
  });

  it('reports a sustained gate rejection once per scope per cooldown, not once per rebuild', async () => {
    // The 120s rejection sentinel is the only backoff, so a frozen variant
    // rebuilds ~30x/hour per region. The condition is sustained; one event says it.
    reset();
    stub.pipeline = async () => [{ result: 0 }];
    const data = body(['https://a/1'], COVERAGE, new Date().toISOString());
    await mod.__testing__.publishAcceptedSnapshot('full', 'en', data, 'news:digest:v1:full:en');
    await mod.__testing__.publishAcceptedSnapshot('full', 'en', data, 'news:digest:v1:full:en');
    assert.equal(stub.captures.length, 1, 'a second rejection inside the cooldown is not re-reported');
    await mod.__testing__.publishAcceptedSnapshot('tech', 'en', data, 'news:digest:v1:tech:en');
    assert.equal(stub.captures.length, 2, 'another variant has its own cooldown');
  });

  it('a gate rejection reaches Sentry as a warning; a fully-revoked candidate does not', async () => {
    // The 2026-09-19 freeze ran ~6h with nothing alerting: the rejection was a
    // console.log, and the relay relabelled the stale replay as `build-error`.
    // With the depth floor a rejection now means a genuinely degraded build.
    reset();
    stub.pipeline = async () => [{ result: 0 }];
    await mod.__testing__.publishAcceptedSnapshot('full', 'en', body(['https://a/1'], COVERAGE));
    assert.equal(stub.captures.length, 1);
    assert.match(stub.captures[0]!.message, /rejected by the last-good acceptance gate/);
    assert.equal(stub.captures[0]!.opts.level, 'warning');
    assert.deepEqual(stub.captures[0]!.opts.fingerprint, ['digest-lastgood', 'publish-gate-rejected', 'full']);
    assert.deepEqual(stub.captures[0]!.opts.tags, {
      surface: 'news', component: 'digest-lastgood', stage: 'publish-gate', variant: 'full', lang: 'en',
    });

    reset();
    stub.pipeline = async () => [{ result: -1 }];
    await mod.__testing__.publishAcceptedSnapshot('full', 'en', body(['https://a/1'], COVERAGE));
    assert.equal(stub.captures.length, 0, 'an operator revocation is intended, not a degraded build');

    reset();
    stub.pipeline = async () => [{ result: 1 }];
    await mod.__testing__.publishAcceptedSnapshot('full', 'en', body(['https://a/1'], COVERAGE));
    assert.equal(stub.captures.length, 0);
  });

  it('reports distinct guarded-publication outcomes', async () => {
    reset();
    const logs: string[] = [];
    const warnings: string[] = [];
    const originalLog = console.log;
    const originalWarn = console.warn;
    console.log = (...args) => logs.push(args.map(String).join(' '));
    console.warn = (...args) => warnings.push(args.map(String).join(' '));
    try {
      stub.pipeline = async () => [{ result: 0 }];
      assert.equal(
        await mod.__testing__.publishAcceptedSnapshot('full', 'en', body(['https://a/1'], COVERAGE)),
        'rejected',
      );

      stub.pipeline = async () => [{ result: -1 }];
      assert.equal(
        await mod.__testing__.publishAcceptedSnapshot('full', 'en', body(['https://a/1'], COVERAGE)),
        'rejected',
      );

      stub.pipeline = async () => [{ error: 'backend unavailable' }];
      assert.equal(
        await mod.__testing__.publishAcceptedSnapshot('full', 'en', body(['https://a/1'], COVERAGE)),
        'unavailable',
      );

      stub.pipeline = async () => { throw new Error('transport failed'); };
      assert.equal(
        await mod.__testing__.publishAcceptedSnapshot('full', 'en', body(['https://a/1'], COVERAGE)),
        'unavailable',
      );
    } finally {
      console.log = originalLog;
      console.warn = originalWarn;
    }

    assert.ok(logs.some((message) => message.includes('candidate rejected by acceptance gate')));
    assert.ok(logs.some((message) => message.includes('candidate rejected after revocations')));
    assert.ok(warnings.some((message) => message.includes('publish unavailable')));
    assert.ok(warnings.some((message) => message.includes('publish failed: Error: transport failed')));
  });

  it('applies the same rich-to-narrow-to-valid publication sequence in sidecar mode', async () => {
    reset();
    const originalMode = process.env.LOCAL_API_MODE;
    process.env.LOCAL_API_MODE = 'tauri-sidecar';
    const canonicalKey = 'news:digest:v1:full:en';
    const generatedAt = new Date().toISOString();
    const rich = body(['https://a/1', 'https://a/2'], COVERAGE, generatedAt);
    const narrow = body(['https://a/3'], COVERAGE, generatedAt);
    const valid = body(['https://a/3', 'https://a/4', 'https://a/5'], COVERAGE, generatedAt);
    try {
      await mod.__testing__.publishAcceptedSnapshot('full', 'en', rich, canonicalKey);
      assert.deepEqual(stub.writes.map((write) => write.key), [lastGoodKey('full', 'en'), canonicalKey]);

      const richDurable = stub.writes[0]?.value;
      stub.reads.set(lastGoodKey('full', 'en'), { status: 'hit', value: richDurable });
      stub.reads.set(canonicalKey, { status: 'hit', value: rich });
      stub.writes.length = 0;

      await mod.__testing__.publishAcceptedSnapshot('full', 'en', narrow, canonicalKey);
      assert.equal(
        stub.writes.filter((write) => write.key === lastGoodKey('full', 'en') || write.key === canonicalKey).length,
        0,
        'a narrower candidate must not replace either sidecar key',
      );
      const attemptWrite = stub.writes.find((write) => write.key === attemptMetaKey('full', 'en'));
      assert.ok(attemptWrite, 'the rejection must record why the incumbent was held');
      assert.equal((attemptWrite.value as { outcome: string }).outcome, 'gate-held');
      assert.equal(attemptWrite.ttl, ATTEMPT_META_TTL_S);
      stub.writes.length = 0;

      await mod.__testing__.publishAcceptedSnapshot('full', 'en', valid, canonicalKey);
      assert.deepEqual(stub.writes.map((write) => write.key), [lastGoodKey('full', 'en'), canonicalKey]);
      assert.deepEqual(stub.writes[1]?.value, valid);
    } finally {
      if (originalMode === undefined) delete process.env.LOCAL_API_MODE;
      else process.env.LOCAL_API_MODE = originalMode;
    }
  });

  it('sidecar mode measures the incumbent BODY, like the Lua gate, not its stored count', async () => {
    // The Lua gate never trusts the row's itemCount; it counts the body. The
    // sidecar has no revocations (readRevokedUrlSet is empty there), so the two
    // only differ when a row's count disagrees with its body. Same answer then.
    reset();
    const originalMode = process.env.LOCAL_API_MODE;
    process.env.LOCAL_API_MODE = 'tauri-sidecar';
    const generatedAt = new Date().toISOString();
    const incumbent = body(Array.from({ length: 6 }, (_, i) => `https://old/${i}`), COVERAGE, generatedAt);
    const candidate = body(Array.from({ length: 7 }, (_, i) => `https://new/${i}`), COVERAGE, generatedAt);
    try {
      stub.reads.set(lastGoodKey('full', 'en'), {
        status: 'hit',
        value: { acceptedAt: Date.now() - 60_000, categoryCount: 1, itemCount: 10, data: incumbent },
      });
      assert.equal(await mod.__testing__.publishAcceptedSnapshot('full', 'en', candidate), 'accepted');
      const written = stub.writes[0]?.value as any;
      assert.equal(written.itemCount, 7);
      assert.equal(written.peakItemCount, 7, 'the incumbent body measures 6, so the candidate is the peak');
    } finally {
      if (originalMode === undefined) delete process.env.LOCAL_API_MODE;
      else process.env.LOCAL_API_MODE = originalMode;
    }
  });

  it('sidecar rejection fills an empty canonical key with a short rebuild cooldown', async () => {
    reset();
    const originalMode = process.env.LOCAL_API_MODE;
    process.env.LOCAL_API_MODE = 'tauri-sidecar';
    const canonicalKey = 'news:digest:v1:full:en';
    const generatedAt = new Date().toISOString();
    const rich = body(['https://a/1', 'https://a/2'], COVERAGE, generatedAt);
    const narrow = body(['https://a/3'], COVERAGE, generatedAt);
    stub.reads.set(lastGoodKey('full', 'en'), {
      status: 'hit',
      value: { acceptedAt: Date.now(), categoryCount: 1, itemCount: 2, data: rich },
    });
    try {
      await mod.__testing__.publishAcceptedSnapshot('full', 'en', narrow, canonicalKey);
      assert.equal(stub.writes[0]?.key, attemptMetaKey('full', 'en'));
      assert.equal((stub.writes[0]?.value as { outcome: string }).outcome, 'gate-held');
      assert.equal(stub.writes[0]?.ttl, ATTEMPT_META_TTL_S);
      assert.equal(stub.writes[1]?.key, canonicalKey);
      assert.equal(stub.writes[1]?.value, '__WM_NEG__');
      assert.equal(stub.writes[1]?.ttl, 120);

      stub.writes.length = 0;
      stub.writeResult = false;
      assert.equal(await mod.__testing__.publishAcceptedSnapshot('full', 'en', narrow, canonicalKey), 'unavailable');
      assert.deepEqual(stub.writes.map((write) => write.key), [attemptMetaKey('full', 'en')],
        'a failed identity write must not expose a sentinel');
    } finally {
      if (originalMode === undefined) delete process.env.LOCAL_API_MODE;
      else process.env.LOCAL_API_MODE = originalMode;
    }
  });

  it('sidecar publication stops before canonical when the durable write fails', async () => {
    reset();
    const originalMode = process.env.LOCAL_API_MODE;
    process.env.LOCAL_API_MODE = 'tauri-sidecar';
    stub.writeResult = false;
    try {
      await mod.__testing__.publishAcceptedSnapshot(
        'full',
        'en',
        body(['https://a/1'], COVERAGE, new Date().toISOString()),
        'news:digest:v1:full:en',
      );
      assert.deepEqual(stub.writes.map((write) => write.key), [lastGoodKey('full', 'en')]);
    } finally {
      if (originalMode === undefined) delete process.env.LOCAL_API_MODE;
      else process.env.LOCAL_API_MODE = originalMode;
    }
  });

  it('sidecar replaces a canonical body whose items field is malformed', async () => {
    reset();
    const originalMode = process.env.LOCAL_API_MODE;
    process.env.LOCAL_API_MODE = 'tauri-sidecar';
    const canonicalKey = 'news:digest:v1:full:en';
    stub.reads.set(canonicalKey, {
      status: 'hit',
      value: {
        categories: { politics: { items: { bad: true } }, tech: { items: [] } },
        generatedAt: new Date().toISOString(),
      },
    });
    try {
      const candidate = body(['https://a/1'], COVERAGE, new Date().toISOString());
      assert.equal(
        await mod.__testing__.publishAcceptedSnapshot('full', 'en', candidate, canonicalKey),
        'accepted',
      );
      assert.deepEqual(stub.writes.map((write) => write.key), [lastGoodKey('full', 'en'), canonicalKey]);
    } finally {
      if (originalMode === undefined) delete process.env.LOCAL_API_MODE;
      else process.env.LOCAL_API_MODE = originalMode;
    }
  });

  it('serveLastGood returns null -- never a durable claim -- when Redis is unreadable', async () => {
    reset();
    stub.reads.set(lastGoodKey('full', 'en'), { status: 'error', error: new Error('down') });
    assert.equal(await mod.__testing__.serveLastGood('full', 'en', 'build-error', new Date(NOW).toISOString()), null);
  });

  it('a replayed snapshot is marked stale and its content is not re-dated', async () => {
    reset();
    const generatedAt = new Date(NOW - 30 * 60 * 1000).toISOString();
    stub.reads.set(lastGoodKey('full', 'en'), {
      status: 'hit',
      value: {
        acceptedAt: Date.now() - 30 * 60 * 1000, categoryCount: 1, itemCount: 1,
        data: body(['https://a/1'], COVERAGE, generatedAt),
      },
    });
    const out = await mod.__testing__.serveLastGood('full', 'en', 'empty-rebuild', new Date(NOW).toISOString());
    assert.ok(out, 'a snapshot inside the window must serve');
    assert.equal(out.generatedAt, generatedAt, 'content must not be re-dated');
    assert.equal(out.coverage.state, 'stale');
    assert.equal(out.coverage.servedStale, true);
    assert.equal(out.coverage.staleReason, 'empty-rebuild');
  });

  it('a snapshot with NO coverage block still comes back marked stale', async () => {
    reset();
    stub.reads.set(lastGoodKey('full', 'en'), {
      status: 'hit',
      value: {
        acceptedAt: Date.now() - 60_000, categoryCount: 1, itemCount: 1,
        data: body(['https://a/1']), // pre-#7085 shape: no coverage at all
      },
    });
    const out = await mod.__testing__.serveLastGood('full', 'en', 'build-error', new Date(NOW).toISOString());
    assert.ok(out, 'must still serve');
    assert.equal(out.coverage.servedStale, true, 'an unmarked replay is indistinguishable from fresh');
    assert.equal(out.coverage.state, 'stale');
  });

  it('revocation applies to the stale path and the counts follow the served body', async () => {
    reset();
    stub.pipeline = async () => [{ result: ['https://a/1'] }];
    stub.reads.set(lastGoodKey('full', 'en'), {
      status: 'hit',
      value: {
        acceptedAt: Date.now() - 60_000, categoryCount: 1, itemCount: 2,
        data: body(['https://a/1', 'https://a/2'], { ...COVERAGE, itemsServed: 2 }),
      },
    });
    const out = await mod.__testing__.serveLastGood('full', 'en', 'build-error', new Date(NOW).toISOString());
    assert.deepEqual(
      out.categories.politics.items.map((i: any) => i.link), ['https://a/2'],
      'the revoked URL must be gone',
    );
    assert.equal(out.coverage.itemsServed, 1, 'counts must describe what was actually served');
  });

  it('every replay tier is stamped by the same marker, and it declares itself stale', async () => {
    // Both the durable snapshot and the warm-isolate cache go through this one
    // function, so neither tier can go out wearing its original build's state.
    const out = mod.__testing__.markFallbackCoverageStale(
      body(['https://a/1'], COVERAGE),
      new Date(NOW).toISOString(),
      { ageSeconds: 1800, reason: 'build-error' },
    );
    assert.equal(out.coverage.state, 'stale');
    assert.equal(out.coverage.servedStale, true, 'a replay is not a fresh response');
    assert.equal(out.coverage.staleAgeSeconds, 1800);
    assert.equal(out.coverage.staleReason, 'build-error');
  });

  it('a coverage-less body still comes back marked stale, with reconstructed counts', () => {
    const out = mod.__testing__.markFallbackCoverageStale(
      body(['https://a/1', 'https://a/2']), // pre-coverage shape
      new Date(NOW).toISOString(),
      { ageSeconds: 60, reason: 'empty-rebuild' },
    );
    assert.equal(out.coverage.servedStale, true, 'an unmarked replay is indistinguishable from fresh');
    assert.equal(out.coverage.state, 'stale');
    assert.equal(out.coverage.itemsServed, 2);
  });

  it('the six-hour window is one policy, shared by both replay tiers', () => {
    // The isolate tier classifies its entry through the same predicate the
    // durable tier uses, so the two cannot drift on what "six hours" means.
    const inWindow = classifyStaleSnapshot({ acceptedAt: NOW - 60_000, data: ONE_ITEM }, NOW);
    assert.equal(inWindow.serve, true);
    const past = classifyStaleSnapshot(
      { acceptedAt: NOW - (LASTGOOD_MAX_AGE_MS + 5_000), data: ONE_ITEM },
      NOW,
    );
    assert.equal(past.serve, false, 'content past the window must not be replayed');
    assert.equal(past.outcome, 'expired');
  });

  it('a CACHE HIT does not republish the snapshot', async () => {
    // The publish is a full read+write of the ~126KB snapshot, awaited before
    // the response. Running it on every request (not just on a real rebuild)
    // put that on the hot path and re-stamped acceptance for content that had
    // not changed. Without this test, deleting the source === 'fresh' gate is
    // a surviving mutant.
    reset();
    stub.fetchMeta = { data: body(['https://a/1'], COVERAGE), source: 'cache', leader: false };
    await mod.listFeedDigest(ctx(), { variant: 'full', lang: 'en' });
    assert.equal(evalCalls().length, 0, 'a cache hit has nothing new to publish');
    assert.equal(
      stub.readCalls.includes(lastGoodKey('full', 'en')),
      false,
      'healthy/cache-hit requests must not read the large last-good body',
    );
  });

  it('publishes canonical and last-good records for every accepted language on Edge and sidecar', async () => {
    const originalMode = process.env.LOCAL_API_MODE;
    try {
      for (const lang of NEWS_LANGUAGES) {
        const canonicalKey = `news:digest:v1:full:${lang}`;
        const data = body(['https://a/1'], COVERAGE, new Date().toISOString());
        delete process.env.LOCAL_API_MODE;
        reset();
        stub.pipeline = async (commands) => commands.map((command: any) => ({ result: command[0] === 'EVAL' ? 1 : [] }));
        stub.fetchMeta = { data, source: 'fresh', leader: true };
        await mod.listFeedDigest(ctx(), { variant: 'full', lang });
        assert.equal(evalCalls().length, 1, `${lang}: fresh Edge build publishes once`);
        const command = evalCalls()[0] as string[];
        assert.equal(command[3], lastGoodKey('full', lang));
        assert.equal(command[6], canonicalKey);

        reset();
        process.env.LOCAL_API_MODE = 'tauri-sidecar';
        assert.equal(await mod.__testing__.publishAcceptedSnapshot('full', lang, data, canonicalKey), 'accepted');
        assert.deepEqual(stub.writes.map(write => write.key), [lastGoodKey('full', lang), canonicalKey]);
      }
    } finally {
      if (originalMode === undefined) delete process.env.LOCAL_API_MODE;
      else process.env.LOCAL_API_MODE = originalMode;
    }
  });

  it('a real BUILD does publish the snapshot', async () => {
    reset();
    stub.fetchMeta = { data: body(['https://a/1'], COVERAGE), source: 'fresh', leader: true };
    await mod.listFeedDigest(ctx(), { variant: 'full', lang: 'en' });
    assert.equal(evalCalls().length, 1, 'a fresh build is exactly when the snapshot should be refreshed');
    const command = evalCalls()[0] as string[];
    assert.equal(command[2], '4', 'canonical and durable publication must share one atomic script');
    assert.equal(command[3], lastGoodKey('full', 'en'));
    assert.equal(command[5], attemptMetaKey('full', 'en'));
    assert.equal(command[6], 'news:digest:v1:full:en');
    assert.equal(Number(command[12]), 900);
  });

  it("writes /trust's label counts only when the gate accepts the build they describe (#9093)", async () => {
    const counts = { at: NOW, stories: 2, corroborated: 1, singlePublisher: 1, tier4Only: 0, unknown: 0 };
    const countWrites = () =>
      stub.pipelineCalls.flat().filter((cmd: any) => Array.isArray(cmd) && cmd[0] === 'SET' && cmd[1] === 'trust:label-counts:v1');
    const runWithGate = async (gateResult: number) => {
      reset();
      const data = body(['https://a/1'], COVERAGE, new Date().toISOString());
      mod.__testing__.rememberLabelCounts(data, counts);
      stub.fetchMeta = { data, source: 'fresh', leader: true };
      stub.pipeline = async (cmds) => cmds.map((c: any) => ({ result: c[0] === 'EVAL' ? gateResult : 'OK' }));
      await mod.listFeedDigest(ctx(), { variant: 'full', lang: 'en' });
    };

    await runWithGate(0);
    assert.equal(countWrites().length, 0, 'a rejected build keeps the counts of the digest still served');

    await runWithGate(1);
    assert.equal(countWrites().length, 1, 'an accepted build publishes its counts');
    assert.deepEqual(JSON.parse(String(countWrites()[0]![2])), counts);
  });

  it('writes the decision audit only when the gate accepts the build it describes', async () => {
    const audit = {
      at: NOW,
      fields: [['cap:h1', '{"k":"cap"}']] as Array<[string, string]>,
      counts: { builds: 1 },
    };
    const day = new Date(NOW).toISOString().slice(0, 10);
    const auditWrites = () =>
      stub.pipelineCalls.flat().filter((cmd: any) => Array.isArray(cmd) && String(cmd[1]).startsWith('news:decision-audit:v1:')
        || (cmd[0] === 'EVAL' && cmd[3] === `news:decision-audit:v1:full:${day}`));
    const runWithGate = async (gateResult: number) => {
      reset();
      const data = body(['https://a/1'], COVERAGE, new Date().toISOString());
      mod.__testing__.rememberDecisionAudit(data, audit);
      stub.fetchMeta = { data, source: 'fresh', leader: true };
      stub.pipeline = async (cmds) => cmds.map((c: any) => ({ result: c[0] === 'EVAL' ? gateResult : 'OK' }));
      await mod.listFeedDigest(ctx(), { variant: 'full', lang: 'en' });
    };

    await runWithGate(0);
    assert.equal(auditWrites().length, 0, 'a rejected build was never served, so it is not recorded');

    await runWithGate(1);
    // A fresh instance first reads which rows Redis already holds for the day.
    assert.deepEqual(auditWrites().map((cmd: any) => cmd[0]), ['HKEYS', 'HINCRBY', 'EXPIRE', 'EVAL']);
    assert.deepEqual((auditWrites()[3] as string[]).slice(-2), ['cap:h1', '{"k":"cap"}']);
  });

  it('a fresh instance sends only the rows Redis does not hold yet', async () => {
    reset();
    mod.__testing__.resetDecisionAudit();
    const at = Date.now();
    const day = new Date(at).toISOString().slice(0, 10);
    const data = body(['https://a/1'], COVERAGE, new Date().toISOString());
    mod.__testing__.rememberDecisionAudit(data, {
      at, fields: [['cap:stored', '{"k":"cap"}'], ['cap:new', '{"k":"cap"}']], counts: { builds: 1 },
    });
    stub.fetchMeta = { data, source: 'fresh', leader: true };
    stub.pipeline = async (cmds) => cmds.map((c: any) => {
      if (c[0] === 'HKEYS') return { result: c[1] === `news:decision-audit:v1:full:${day}` ? ['cap:stored'] : [] };
      return { result: c[0] === 'EVAL' ? 1 : [] };
    });
    await mod.listFeedDigest(ctx(), { variant: 'full', lang: 'en' });
    const rowWrite = stub.pipelineCalls.flat().find((cmd: any) => cmd[0] === 'EVAL' && cmd[3] === `news:decision-audit:v1:full:${day}`) as string[];
    assert.deepEqual(rowWrite.slice(6), ['cap:new', '{"k":"cap"}']);
  });

  it('asks Redis again on the next build when the read of stored rows failed', async () => {
    mod.__testing__.resetDecisionAudit();
    const at = Date.now();
    const build = async (stored: { result?: unknown; error?: string }) => {
      reset();
      const data = body(['https://a/1'], COVERAGE, new Date().toISOString());
      mod.__testing__.rememberDecisionAudit(data, { at, fields: [['cap:h7', '{"k":"cap"}']], counts: { builds: 1 } });
      stub.fetchMeta = { data, source: 'fresh', leader: true };
      stub.pipeline = async (cmds) => cmds.map((c: any) => (c[0] === 'HKEYS' ? stored : { result: c[0] === 'EVAL' ? 1 : [] }));
      await mod.listFeedDigest(ctx(), { variant: 'full', lang: 'en' });
      return stub.pipelineCalls.flat().filter((cmd: any) => cmd[0] === 'HKEYS').length;
    };

    assert.equal(await build({ error: 'ERR timeout' }), 1, 'a fresh instance reads what the day already holds');
    assert.equal(await build({ result: [] }), 1, 'the failed read is tried again');
    assert.equal(await build({ result: [] }), 0, 'a read that worked is not repeated');
  });

  it('sends the rows again when Redis did not confirm them', async () => {
    const audit = { at: Date.now(), fields: [['cap:h9', '{"k":"cap"}']] as Array<[string, string]>, counts: { builds: 1 } };
    const rowWrites = () => stub.pipelineCalls.flat().filter((cmd: any) => cmd[0] === 'EVAL' && String(cmd[3]).startsWith('news:decision-audit:v1:full:'));
    const build = async (rowReply: { result?: unknown; error?: string }) => {
      reset();
      const data = body(['https://a/1'], COVERAGE, new Date().toISOString());
      mod.__testing__.rememberDecisionAudit(data, audit);
      stub.fetchMeta = { data, source: 'fresh', leader: true };
      stub.pipeline = async (cmds) => cmds.map((c: any) => {
        if (c[0] !== 'EVAL') return { result: [] };
        return String(c[3]).startsWith('news:decision-audit:v1:full:') ? rowReply : { result: 1 };
      });
      await mod.listFeedDigest(ctx(), { variant: 'full', lang: 'en' });
      return rowWrites().length;
    };

    // The counters landed and the script failed.
    assert.equal(await build({ error: 'ERR Error running script' }), 1);
    assert.equal(await build({ result: 1 }), 1, 'the next build sends the same row again');
    assert.equal(await build({ result: 0 }), 0, 'a confirmed row is not sent a third time');
  });

  it('serves the accepted build when the decision audit write throws', async () => {
    reset();
    const data = body(['https://a/1'], COVERAGE, new Date().toISOString());
    mod.__testing__.rememberDecisionAudit(data, { at: NOW, fields: [['cap:h1', '{}']], counts: { builds: 1 } });
    stub.fetchMeta = { data, source: 'fresh', leader: true };
    let attempted = false;
    stub.pipeline = async (cmds) => {
      // The gate accepts the build; every other read finds nothing.
      if (!cmds.some((c: any) => String(c[1]).startsWith('news:decision-audit:v1:'))) {
        return cmds.map((c: any) => ({ result: c[0] === 'EVAL' ? 1 : [] }));
      }
      attempted = true;
      throw new Error('redis down');
    };
    const logged: unknown[][] = [];
    const originalWarn = console.warn;
    console.warn = (...args) => logged.push(args);
    let served;
    try {
      served = await mod.listFeedDigest(ctx(), { variant: 'full', lang: 'en' });
    } finally {
      console.warn = originalWarn;
    }
    assert.equal(attempted, true, 'the accepted build tried to write its audit');
    assert.equal(served, data);
    assert.deepEqual(stub.captures.map((c: any) => c.opts?.tags?.operation), ['decision-audit-write']);
    // The log line carries the message only. An Error object prints its stack, and every
    // frame of a bundled module repeats the module's whole source.
    assert.deepEqual(
      logged.filter((args) => String(args[0]).includes('decision audit write failed')),
      [['[digest] decision audit write failed:', 'redis down']],
    );
  });

  it('a publication outage defers the next build so the isolate fallback can serve', async () => {
    reset();
    stub.fetchMeta = { data: body(['https://a/1'], COVERAGE), source: 'fresh', leader: true };
    stub.pipeline = async () => [{ error: 'redis unavailable' }];
    await mod.listFeedDigest(ctx(), { variant: 'full', lang: 'en' });
    assert.equal(
      mod.__testing__.lastGoodStoreTesting.failureCooldowns.has('news:digest:v1:full:en'),
      true,
    );
  });

  it('a coalesced FOLLOWER of a build does not repeat the publication', async () => {
    // Followers awaiting the leader's in-flight build also resolve with
    // source 'fresh' — only `leader` distinguishes the one caller whose build
    // it actually was. Without the leader gate, N concurrent requests during
    // a rebuild each repeat the full ~126KB guarded write for an identical
    // body.
    reset();
    stub.fetchMeta = { data: body(['https://a/1'], COVERAGE), source: 'fresh', leader: false };
    await mod.listFeedDigest(ctx(), { variant: 'full', lang: 'en' });
    assert.equal(evalCalls().length, 0, 'only the leader has something new to publish');
  });

  it('a sentinel CACHE HIT does not record a new failed attempt', async () => {
    // A negative-sentinel hit replays a previous failure for up to 120s.
    // Recording it as a new attempt wrote a fresh attempt row on every
    // request in that window, telling operators failures were ongoing when
    // exactly one had occurred.
    reset();
    stub.fetchMeta = { data: null, source: 'cache', leader: false };
    await mod.listFeedDigest(ctx(), { variant: 'full', lang: 'en' });
    assert.equal(stub.transactionCalls.length, 0, 'a replayed sentinel is not a new attempt');
  });

  it('the leader publishes one immutable attempt identity atomically before its sentinel', async () => {
    reset();
    const startedAt = new Date(NOW - 1234).toISOString();
    const slot = mod.__testing__.beginDigestAttempt('full', 'en', startedAt);
    const follower = mod.__testing__.recoverFailedAttempt(
      'full', 'en', { at: new Date(NOW).toISOString(), reason: 'empty-rebuild' },
    );
    const leader = mod.__testing__.publishFailedAttempt(
      'full', 'en', 'news:digest:v1:full:en', slot, 'build-error', 30,
    );
    mod.__testing__.completeDigestAttempt('full', 'en', slot);
    assert.equal(Object.isFrozen(leader), true);
    assert.deepEqual(leader, { at: startedAt, reason: 'build-error' });
    assert.strictEqual(await follower, leader, 'the coalesced follower must receive the leader-owned object');
    assert.equal(stub.transactionCalls.length, 1);
    const [attemptSet, sentinelSet] = stub.transactionCalls[0] as string[][];
    assert.equal(attemptSet[0], 'SET');
    assert.equal(attemptSet[1], attemptMetaKey('full', 'en'));
    assert.deepEqual(JSON.parse(attemptSet[2]), { ts: Date.parse(startedAt), outcome: 'build-error' });
    assert.equal(sentinelSet[1], 'news:digest:v1:full:en');
    assert.equal(JSON.parse(sentinelSet[2]), '__WM_NEG__');
  });

  it('a failed leader arms the same-isolate retry gate for the sentinel TTL', () => {
    reset();
    const cacheKey = 'news:digest:v1:full:en';
    const slot = mod.__testing__.beginDigestAttempt('full', 'en', new Date(NOW).toISOString());
    mod.__testing__.publishFailedAttempt('full', 'en', cacheKey, slot, 'empty-rebuild', 120);
    const expiresAt = mod.__testing__.lastGoodStoreTesting.failureCooldowns.get(cacheKey);
    assert.equal(mod.__testing__.shouldStartDigestAttempt(cacheKey, expiresAt - 1), false);
    assert.equal(mod.__testing__.shouldStartDigestAttempt(cacheKey, expiresAt), true);
  });

  for (const tier of ['durable', 'isolate']) {
    it(`signals invalidation when the ${tier} replay filters a withdrawn URL`, async () => {
      reset();
      stub.fetchMeta = { data: null, source: 'cache', leader: false };
      stub.pipeline = async (cmds) => cmds.some((c: any) => c[0] === 'SMEMBERS')
        ? [{ result: ['https://a/1'] }] : [{ result: [] }];
      const data = body(['https://a/1', 'https://a/2'], COVERAGE);
      const acceptedAt = Date.now() - 60_000;
      if (tier === 'durable') {
        stub.reads.set(lastGoodKey('full', 'en'), {
          status: 'hit', value: { data, acceptedAt, categoryCount: 1, itemCount: 2 },
        });
      } else {
        stub.reads.set(lastGoodKey('full', 'en'), { status: 'miss' });
        mod.__testing__.fallbackDigestCache.set('full:en', { data, ts: acceptedAt });
      }
      const c = ctx();
      const out = await mod.listFeedDigest(c, { variant: 'full', lang: 'en' });
      assert.equal(out.coverage.state, 'stale');
      assert.deepEqual(out.categories.politics.items.map((item: any) => item.link), ['https://a/2']);
      assert.equal(stub.responseHeaders.get(c.request)?.['X-Digest-Reset-Cache'], '1');
      assert.equal(smembersCalls().length, 1);
    });
  }

  it('a degraded request pays for exactly ONE revocation read across both replay tiers', async () => {
    // Two serial pipeline reads (durable tier, then isolate tier) were part
    // of the worst case that pushed an already-degraded request past the 25s
    // Edge response ceiling.
    reset();
    stub.fetchMeta = { data: null, source: 'cache', leader: false };
    stub.reads.set(lastGoodKey('full', 'en'), { status: 'miss' });
    mod.__testing__.fallbackDigestCache.set('full:en', {
      data: body(['https://a/1'], COVERAGE),
      ts: Date.now() - 60_000,
    });
    const c = ctx();
    const out = await mod.listFeedDigest(c, { variant: 'full', lang: 'en' });
    assert.equal(stub.responseHeaders.get(c.request)?.['X-Digest-Reset-Cache'], undefined);
    assert.equal(out.coverage.state, 'stale', 'the isolate tier must still serve');
    assert.equal(smembersCalls().length, 1, 'one revocation read, shared by both tiers');
    assert.equal(
      stub.readCalls.filter((key) => key === lastGoodKey('full', 'en')).length,
      1,
      'degradation lazily starts one durable body read',
    );
  });

  it('replay tiers fail CLOSED when the revocation set cannot be read', async () => {
    // Replayed content is old — old enough that a revocation may postdate
    // it. Serving it unfiltered because the suppression set was unreadable
    // would honor availability over an operator's explicit pull.
    reset();
    stub.pipeline = async () => [{ error: 'ERR' }];
    stub.fetchMeta = { data: null, source: 'cache', leader: false };
    stub.reads.set(lastGoodKey('full', 'en'), {
      status: 'hit',
      value: {
        acceptedAt: Date.now() - 60_000, categoryCount: 1, itemCount: 1,
        data: body(['https://a/1'], COVERAGE),
      },
    });
    mod.__testing__.fallbackDigestCache.set('full:en', {
      data: body(['https://a/2'], COVERAGE),
      ts: Date.now() - 60_000,
    });
    const out = await mod.listFeedDigest(ctx(), { variant: 'full', lang: 'en' });
    assert.equal(out.coverage.state, 'unavailable', 'neither replay tier may serve unfiltered old content');
    assert.deepEqual(out.categories, {});
  });

  it('fully revoked isolate content is unavailable, not a valid stale response', async () => {
    // Suppression must run BEFORE the servability gate on the isolate tier
    // too: classifying the unfiltered body let a fully-revoked entry through
    // as a "valid" stale response whose every item had been pulled.
    reset();
    stub.pipeline = async (cmds) => cmds.some((c: any) => c[0] === 'SMEMBERS')
      ? [{ result: ['https://a/1'] }]
      : [{ result: [] }];
    stub.fetchMeta = { data: null, source: 'cache', leader: false };
    stub.reads.set(lastGoodKey('full', 'en'), { status: 'miss' });
    mod.__testing__.fallbackDigestCache.set('full:en', {
      data: body(['https://a/1'], COVERAGE),
      ts: Date.now() - 60_000,
    });
    const c = ctx();
    const out = await mod.listFeedDigest(c, { variant: 'full', lang: 'en' });
    assert.equal(out.coverage.state, 'unavailable');
    assert.equal(stub.responseHeaders.get(c.request)?.['X-Digest-Reset-Cache'], '1');
  });

  it('a cache hit does not re-age the isolate entry -- its clock is the content clock', async () => {
    // Stamping Date.now() on every response meant a steadily-hit digest
    // never aged out of the isolate tier, and a later replay reported its
    // age from the last request rather than from the build.
    reset();
    const generatedAt = new Date(NOW - 45 * 60 * 1000).toISOString();
    stub.fetchMeta = { data: body(['https://a/1'], COVERAGE, generatedAt), source: 'cache', leader: false };
    await mod.listFeedDigest(ctx(), { variant: 'full', lang: 'en' });
    assert.equal(
      mod.__testing__.fallbackDigestCache.get('full:en').ts,
      Date.parse(generatedAt),
      'the isolate entry must be dated by its content, not by the request that touched it',
    );
  });

  it('a malformed stored snapshot degrades the tier, never the request', async () => {
    // A null category bucket used to throw inside the servability gate; the
    // handler catch then re-ran the same degraded path against the same body
    // and the second throw escaped as a 500 with every fallback unserved.
    reset();
    stub.fetchMeta = { data: null, source: 'cache', leader: false };
    stub.reads.set(lastGoodKey('full', 'en'), {
      status: 'hit',
      value: {
        acceptedAt: Date.now() - 60_000, categoryCount: 1, itemCount: 1,
        data: { categories: { politics: null }, feedStatuses: {}, generatedAt: new Date(NOW).toISOString() },
      },
    });
    mod.__testing__.fallbackDigestCache.set('full:en', {
      data: body(['https://a/2'], COVERAGE),
      ts: Date.now() - 60_000,
    });
    const out = await mod.listFeedDigest(ctx(), { variant: 'full', lang: 'en' });
    assert.equal(out.coverage.state, 'stale', 'the isolate tier must take over from the malformed durable one');
    assert.deepEqual(
      out.categories.politics.items.map((i: any) => i.link), ['https://a/2'],
    );
  });

  it('a failed revocation read is reported unreadable, not as an empty set', async () => {
    reset();
    stub.pipeline = async () => [{ error: 'ERR' }];
    const read = await mod.__testing__.readRevokedUrlSet();
    assert.equal(read.readable, false);
    assert.equal(read.urls.size, 0);
  });

  it('a genuinely empty revocation set is readable', async () => {
    reset();
    stub.pipeline = async () => [{ result: [] }];
    assert.equal((await mod.__testing__.readRevokedUrlSet()).readable, true);
  });

  it('serves the DURABLE snapshot, not the isolate cache, when BOTH hold valid content', async () => {
    // The ordering claim ("durable snapshot first, warm isolate second") was
    // untestable before: every degraded case set the durable tier to a miss,
    // a read error, or a malformed body, so the isolate content won on its own
    // merits and swapping the two calls in serveDegraded kept the suite green.
    // This is the case that can actually tell the two tiers apart.
    reset();
    stub.fetchMeta = { data: null, source: 'cache', leader: false };
    stub.reads.set(lastGoodKey('full', 'en'), {
      status: 'hit',
      value: {
        acceptedAt: Date.now() - 60_000, categoryCount: 1, itemCount: 1,
        data: body(['https://durable/1'], COVERAGE),
      },
    });
    mod.__testing__.fallbackDigestCache.set('full:en', {
      data: body(['https://isolate/1'], COVERAGE),
      ts: Date.now() - 60_000,
    });
    const out = await mod.listFeedDigest(ctx(), { variant: 'full', lang: 'en' });
    assert.equal(out.coverage.state, 'stale');
    assert.deepEqual(
      out.categories.politics.items.map((i: any) => i.link), ['https://durable/1'],
      'the cross-isolate durable snapshot outranks this isolate own warm cache',
    );
  });

  it('degraded responses are marked no-store', async () => {
    // markNoCacheResponse is the only thing keeping a degraded body out of the
    // shared cache, and nothing asserted it -- hoisting a return above it, or
    // dropping it in a merge, shipped green.
    reset();
    stub.fetchMeta = { data: null, source: 'cache', leader: false };
    stub.reads.set(lastGoodKey('full', 'en'), { status: 'miss' });
    const c = ctx();
    await mod.listFeedDigest(c, { variant: 'full', lang: 'en' });
    assert.ok(
      stub.noCache.includes(c.request),
      'a degraded digest response must never be stored by a shared cache',
    );
  });

  it('a fresh response is marked no-store once ANY revocation is live', async () => {
    // The endpoint is the gateway `slow` tier (s-maxage=1800, CDN 3600), so
    // without this an operator SADD left the revoked item served from shared
    // caches for up to an hour after suppression went in.
    reset();
    stub.pipeline = async () => [{ result: ['https://a/2'] }];
    stub.fetchMeta = { data: body(['https://a/1', 'https://a/2'], COVERAGE), source: 'fresh', leader: true };
    const c = ctx();
    const out = await mod.listFeedDigest(c, { variant: 'full', lang: 'en' });
    assert.deepEqual(out.categories.politics.items.map((i: any) => i.link), ['https://a/1']);
    assert.ok(stub.noCache.includes(c.request), 'a live revocation must stop shared caching');
  });

  it('a fresh response with NO revocations stays cacheable', async () => {
    // Positive control for the assertion above: without this, marking every
    // response no-store would satisfy it and silently destroy the CDN hit rate.
    reset();
    stub.fetchMeta = { data: body(['https://a/1'], COVERAGE), source: 'fresh', leader: true };
    const c = ctx();
    await mod.listFeedDigest(c, { variant: 'full', lang: 'en' });
    assert.equal(stub.noCache.includes(c.request), false, 'a clean fresh response stays cacheable');
  });

  it('an UNCONFIGURED Redis reads as "no revocation store", not as a failed read', async () => {
    // runRedisPipeline returns [] for missing credentials exactly as it does
    // for a transport error. Conflating the two made every serving tier fail
    // closed, so a preview deploy or a local dev run answered every request
    // with `unavailable` even though the build had succeeded.
    reset();
    stub.redisConfigured = false;
    stub.fetchMeta = { data: body(['https://a/1'], COVERAGE), source: 'fresh', leader: true };
    const out = await mod.listFeedDigest(ctx(), { variant: 'full', lang: 'en' });
    assert.deepEqual(
      out.categories.politics.items.map((i: any) => i.link), ['https://a/1'],
      'a successful build must still be served when there is no Redis at all',
    );
    assert.notEqual(out.coverage.state, 'unavailable');
  });

  it('the guarded write is the SHARED pinned script, and the Docker proxy pins the same bytes', async () => {
    // The Docker redis-rest proxy blocklists EVAL as a class and allows
    // exactly one pinned script -- the publish gate. Its image bundles only
    // its own file, so it holds a copy; this parity check is what keeps the
    // copy honest. (Text comparison is the point here: the pinned TEXT is
    // the contract the proxy enforces.)
    const { DIGEST_LASTGOOD_PUBLISH_SCRIPT } = await import('../shared/digest-lastgood-publish-script.mjs');
    reset();
    await mod.__testing__.publishAcceptedSnapshot('full', 'en', body(['https://a/1'], COVERAGE));
    const cmd = evalCalls()[0] as string[];
    assert.equal(cmd[1], DIGEST_LASTGOOD_PUBLISH_SCRIPT, 'the server must send the shared script verbatim');
    // Structural pins only. The script's BEHAVIOUR is covered by
    // tests/digest-lastgood-script.test.mjs, which executes this exact text in
    // a Lua VM — a regex over source text cannot tell a correct gate from a
    // broken one, which is how the cjson round-trip shipped.
    assert.match(DIGEST_LASTGOOD_PUBLISH_SCRIPT, /SMEMBERS', KEYS\[2\]/);
    assert.match(DIGEST_LASTGOOD_PUBLISH_SCRIPT, /delta >= 0/);
    assert.doesNotMatch(
      DIGEST_LASTGOOD_PUBLISH_SCRIPT,
      /cjson\.encode/,
      'the body must be spliced verbatim; a cjson round trip rewrites every [] as {}',
    );

    const proxySrc = await import('node:fs').then((fs) =>
      fs.readFileSync(resolve(here, '..', 'docker', 'redis-rest-proxy.mjs'), 'utf8'));
    const block = proxySrc.match(/const DIGEST_LASTGOOD_PUBLISH_SCRIPT = (\[[\s\S]*?\])\.join\('\\n'\);/);
    assert.ok(block, 'the proxy must carry its pinned copy of the publish script');
    const proxyScript = (new Function(`return ${block![1]};`)() as string[]).join('\n');
    assert.equal(proxyScript, DIGEST_LASTGOOD_PUBLISH_SCRIPT, 'proxy copy must be byte-identical to shared/');
    assert.match(proxySrc, /isAllowedEval/, 'the proxy must gate EVAL through the pinned allowlist');
  });

  it('an EVAL-rejecting backend never falls back to racy plain writes', async () => {
    reset();
    stub.pipeline = async (cmds) => cmds.some((c: any) => c[0] === 'EVAL')
      ? [{ error: 'Command not allowed: EVAL' }]
      : [{ result: [] }];
    await mod.__testing__.publishAcceptedSnapshot('full', 'en', body(['https://a/1'], COVERAGE));
    assert.equal(
      stub.writes.filter((w) => w.key === lastGoodKey('full', 'en')).length, 0,
      'a plain body SET would restore the cross-isolate lost-update race',
    );
  });

  it('richness is measured on the SERVABLE view; the stored body stays unfiltered', async () => {
    // A candidate full of revoked items must not look richer than what it
    // can actually deliver -- but the stored body keeps every item, because
    // revocations can be lifted and serve-time filtering governs delivery.
    reset();
    const candidate = body(['https://a/1', 'https://a/2'], COVERAGE);
    await mod.__testing__.publishAcceptedSnapshot('full', 'en', candidate);
    const cmd = evalCalls()[0] as string[];
    assert.equal(cmd[4], REVOKED_URLS_KEY, 'the authoritative gate must read current revocations');
    const sent = JSON.parse(String(cmd[10]));
    assert.equal(
      sent.categories.politics.items.length, 2,
      'the stored body must keep revoked items so a lifted revocation restores them',
    );
    assert.equal(
      String(cmd[10]), JSON.stringify(candidate),
      'the body is sent as-is so the script can splice it without re-encoding',
    );
  });

  it('revocation drift remeasures incumbent and candidate under the same current view', () => {
    reset();
    const measure = mod.__testing__.lastGoodStoreTesting.measureServableRichness;
    const incumbent = body(['https://a/old-1', 'https://a/old-2', 'https://a/live'], COVERAGE);
    const candidate = body(['https://a/new-1', 'https://a/new-2'], COVERAGE);
    const currentRevocations = new Set(['https://a/old-1', 'https://a/old-2']);
    const current = measure(incumbent, currentRevocations);
    const next = measure(candidate, currentRevocations);
    assert.deepEqual(current, { categoryCount: 1, itemCount: 1, totalCategoryCount: 1 });
    assert.deepEqual(next, { categoryCount: 1, itemCount: 2, totalCategoryCount: 1 });
    assert.equal(
      shouldReplaceAccepted({ acceptedAt: Date.now(), ...current }, next, Date.now()).replace,
      true,
      'publication-time incumbent counts must not veto a richer currently servable candidate',
    );
  });

  it('an atomically fully-revoked candidate is rejected by the gate', async () => {
    reset();
    stub.pipeline = async (commands) => commands.some((command: any) => command[0] === 'EVAL')
      ? [{ result: -1 }]
      : [{ result: [] }];
    await mod.__testing__.publishAcceptedSnapshot('full', 'en', body(['https://a/1'], COVERAGE));
    assert.equal(evalCalls().length, 1, 'the atomic revocation view is authoritative');
    assert.equal(stub.writes.length, 0);
  });

  it('a sentinel replay recovers the REAL attempt identity the failing leader recorded', async () => {
    // Stamping the replaying request's own clock and a hardcoded
    // empty-rebuild fabricated both the attempt time and the reason -- a
    // build-error sentinel replayed as a brand-new empty rebuild dated now.
    reset();
    const failedAtMs = NOW - 90_000;
    stub.reads.set(attemptMetaKey('full', 'en'), {
      status: 'hit',
      value: { ts: failedAtMs, outcome: 'build-error' },
    });
    stub.reads.set(lastGoodKey('full', 'en'), {
      status: 'hit',
      value: {
        acceptedAt: Date.now() - 60_000, categoryCount: 1, itemCount: 1,
        data: body(['https://a/1'], COVERAGE),
      },
    });
    stub.fetchMeta = { data: null, source: 'cache', leader: false };
    const out = await mod.listFeedDigest(ctx(), { variant: 'full', lang: 'en' });
    assert.equal(out.coverage.state, 'stale');
    assert.equal(out.coverage.staleReason, 'build-error', 'the sentinel must not relabel the failure');
    assert.equal(
      out.coverage.attemptedAt, new Date(failedAtMs).toISOString(),
      'attemptedAt must name the leader attempt, not this replay',
    );
  });

  it('unavailable output preserves the recovered failed-attempt time and reason', async () => {
    reset();
    const failedAtMs = NOW - 45_000;
    stub.reads.set(attemptMetaKey('full', 'en'), {
      status: 'hit',
      value: { ts: failedAtMs, outcome: 'build-error' },
    });
    stub.reads.set(lastGoodKey('full', 'en'), { status: 'miss' });
    stub.fetchMeta = { data: null, source: 'cache', leader: false };
    const out = await mod.listFeedDigest(ctx(), { variant: 'full', lang: 'en' });
    assert.equal(out.coverage.state, 'unavailable');
    assert.equal(out.coverage.attemptedAt, new Date(failedAtMs).toISOString());
    assert.equal(out.coverage.staleReason, 'build-error');
  });

  it('a gate rejection writes a gate-held attempt instead of leaving a leftover failure', async () => {
    // Production 2026-09-19: the gate wrote only the 120s sentinel. The next
    // request recovered news:digest:attempt:v1:full:en, a build-error from
    // 122 minutes earlier, and reported that as why the digest was stale.
    reset();
    stub.pipeline = async () => [{ result: 0 }];
    const before = Date.now();
    await mod.__testing__.publishAcceptedSnapshot(
      'full', 'en', body(['https://a/1'], COVERAGE), 'news:digest:v1:full:en',
    );
    const after = Date.now();
    assert.equal(stub.transactionCalls.length, 0, 'no deferred write may race the atomic gate identity');
    const cmd = evalCalls()[0] as string[];
    assert.equal(cmd[2], '4');
    assert.equal(cmd[5], attemptMetaKey('full', 'en'));
    assert.equal(cmd[6], 'news:digest:v1:full:en');
    assert.ok(Number(cmd[7]) >= before && Number(cmd[7]) <= after);
    // ARGV[10] is the attempt TTL; 11 and 12 carry the gate exemptions and
    // the catalog fingerprint.
    assert.equal(cmd.at(-3), String(ATTEMPT_META_TTL_S));
    const recovered = await mod.__testing__.recoverFailedAttempt('full', 'en', { at: '', reason: 'build-error' });
    assert.equal(recovered.reason, 'gate-held');
    assert.equal(recovered.at, new Date(Number(cmd[7])).toISOString());
  });

  it('a fully-revoked candidate does not record a gate-held attempt', async () => {
    reset();
    stub.pipeline = async () => [{ result: -1 }];
    await mod.__testing__.publishAcceptedSnapshot(
      'full', 'en', body(['https://a/1'], COVERAGE), 'news:digest:v1:full:en',
    );
    assert.equal(stub.transactionCalls.length, 0, 'an operator revocation is not a held incumbent');
  });

  it('a sentinel replay after a gate hold reports gate-held, not a leftover build-error', async () => {
    reset();
    const heldAtMs = NOW - 5_000;
    stub.reads.set(attemptMetaKey('full', 'en'), {
      status: 'hit',
      value: { ts: heldAtMs, outcome: 'gate-held' },
    });
    stub.reads.set(lastGoodKey('full', 'en'), {
      status: 'hit',
      value: {
        acceptedAt: Date.now() - 60_000, categoryCount: 1, itemCount: 1,
        data: body(['https://a/1'], COVERAGE),
      },
    });
    stub.fetchMeta = { data: null, source: 'cache', leader: false };
    const out = await mod.listFeedDigest(ctx(), { variant: 'full', lang: 'en' });
    assert.equal(out.coverage.state, 'stale');
    assert.equal(out.coverage.staleReason, 'gate-held', 'the gate hold must not inherit a leftover failure');
    assert.equal(out.coverage.attemptedAt, new Date(heldAtMs).toISOString());
  });

  it('a hanging telemetry write cannot delay the absolute response fallback', async () => {
    reset();
    stub.transaction = async () => new Promise(() => {});
    const slot = mod.__testing__.beginDigestAttempt('full', 'en', new Date(NOW).toISOString());
    mod.__testing__.publishFailedAttempt(
      'full', 'en', 'news:digest:v1:full:en', slot, 'build-error', 30,
    );
    const started = Date.now();
    const result = await mod.__testing__.settleBeforeDeadline(
      new Promise(() => {}),
      started + 20,
      'unavailable',
    );
    assert.equal(result, 'unavailable');
    // Tolerant but retained (#7534 review): a timer scheduled seconds late
    // rather than at the injected 20ms still returns 'unavailable' well inside
    // the 120s suite timeout, so the assertion above cannot see it. 2s catches
    // that while sitting far above the load noise a 150ms bound was measuring.
    assert.ok(Date.now() - started < 2_000, 'the absolute deadline must bound every unresolved tail');
  });

  // The revocation read starts at t=0 and is usually long settled when a slow
  // build (a rare language on a cold isolate) finishes past the deadline.
  // Answering "unreadable" then threw the built digest away and served empty.
  it('a value that already settled is returned even when the deadline has passed', async () => {
    const settled = Promise.resolve({ urls: new Set<string>(), readable: true });
    await settled;
    const result = await mod.__testing__.settleBeforeDeadline(
      settled,
      Date.now() - 1,
      { urls: new Set<string>(), readable: false },
    );
    assert.equal(result.readable, true);
    const pending = await mod.__testing__.settleBeforeDeadline(new Promise(() => {}), Date.now() - 1, 'unavailable');
    assert.equal(pending, 'unavailable', 'a past deadline never waits on an unsettled read');
    const failed = Promise.reject(new Error('read failed'));
    await failed.catch(() => {});
    assert.equal(await mod.__testing__.settleBeforeDeadline(failed, Date.now() - 1, 'unavailable'), 'unavailable');
  });

  it('a completed build is not relabeled as failed when publication crosses the response deadline', async () => {
    reset();
    let slot = mod.__testing__.beginDigestAttempt('full', 'en', new Date(NOW).toISOString());
    slot = mod.__testing__.finishSuccessfulDigestAttempt('full', 'en', slot);

    const publication = await mod.__testing__.settleBeforeDeadline(
      new Promise(() => {}),
      Date.now() + 20,
      'unavailable',
    );
    assert.equal(publication, 'unavailable');
    assert.equal(slot, null, 'successful build completion must clear the pending leader identity');
    assert.equal(
      stub.transactionCalls.length,
      0,
      'a publication timeout must not write a build-error attempt or canonical sentinel',
    );
  });

  it('fresh and cached serving fail CLOSED when revocations are unreadable', async () => {
    reset();
    stub.pipeline = async () => [{ error: 'ERR' }];
    stub.fetchMeta = { data: body(['https://a/1'], COVERAGE), source: 'cache', leader: false };
    const out = await mod.listFeedDigest(ctx(), { variant: 'full', lang: 'en' });
    assert.deepEqual(out.categories, {}, 'no unfiltered URL may escape');
    assert.equal(out.coverage.state, 'unavailable');
    assert.equal(out.coverage.attemptedAt, COVERAGE.attemptedAt);
    assert.equal(out.coverage.staleReason, '', 'a revocation outage is not a failed-build reason');
  });

  it('non-English degraded request with no own last-good falls back to the English durable snapshot', async () => {
    reset();
    const failedAtMs = NOW - 30_000;
    stub.reads.set(attemptMetaKey('full', 'el'), {
      status: 'hit',
      value: { ts: failedAtMs, outcome: 'empty-rebuild' },
    });
    stub.reads.set(lastGoodKey('full', 'el'), { status: 'miss' });
    stub.reads.set(lastGoodKey('full', 'en'), {
      status: 'hit',
      value: {
        acceptedAt: Date.now() - 60_000, categoryCount: 1, itemCount: 1,
        data: body(['https://en-durable/1'], COVERAGE),
      },
    });
    stub.fetchMeta = { data: null, source: 'cache', leader: false };
    const c = ctx();
    const out = await mod.listFeedDigest(c, { variant: 'full', lang: 'el' });
    assert.equal(out.coverage.state, 'stale');
    assert.equal(out.coverage.servedStale, true);
    assert.equal(out.coverage.staleReason, 'empty-rebuild');
    assert.equal(out.coverage.attemptedAt, new Date(failedAtMs).toISOString());
    assert.deepEqual(out.categories.politics.items.map((i: any) => i.link), ['https://en-durable/1']);
    assert.ok(stub.noCache.includes(c.request), 'cross-language fallback must stay no-store');
    assert.equal(stub.responseHeaders.get(c.request)?.['X-Digest-Fallback-Lang'], 'en');
    assert.equal(mod.__testing__.fallbackDigestCache.has('full:el'), false, 'must not pollute the requested language isolate cache');
    assert.equal(smembersCalls().length, 1, 'one revocation read across all replay tiers');
  });

  it('non-English degraded request falls back to the English isolate entry when durable snapshots miss', async () => {
    reset();
    stub.reads.set(lastGoodKey('full', 'el'), { status: 'miss' });
    stub.reads.set(lastGoodKey('full', 'en'), { status: 'miss' });
    mod.__testing__.fallbackDigestCache.set('full:en', {
      data: body(['https://en-isolate/1'], COVERAGE),
      ts: Date.now() - 60_000,
    });
    stub.fetchMeta = { data: null, source: 'cache', leader: false };
    const c = ctx();
    const out = await mod.listFeedDigest(c, { variant: 'full', lang: 'el' });
    assert.equal(out.coverage.state, 'stale');
    assert.equal(out.coverage.servedStale, true);
    assert.equal(out.coverage.staleReason, 'empty-rebuild');
    assert.deepEqual(out.categories.politics.items.map((i: any) => i.link), ['https://en-isolate/1']);
    assert.equal(stub.responseHeaders.get(c.request)?.['X-Digest-Fallback-Lang'], 'en');
    assert.equal(smembersCalls().length, 1);
  });

  it('non-English degraded request prefers its own warm isolate copy over the English durable snapshot', async () => {
    reset();
    stub.reads.set(lastGoodKey('full', 'el'), { status: 'miss' });
    stub.reads.set(lastGoodKey('full', 'en'), {
      status: 'hit',
      value: {
        acceptedAt: Date.now() - 60_000, categoryCount: 1, itemCount: 1,
        data: body(['https://en-durable/1'], COVERAGE),
      },
    });
    mod.__testing__.fallbackDigestCache.set('full:el', {
      data: body(['https://el-isolate/1'], COVERAGE),
      ts: Date.now() - 60_000,
    });
    stub.fetchMeta = { data: null, source: 'cache', leader: false };
    const c = ctx();
    const out = await mod.listFeedDigest(c, { variant: 'full', lang: 'el' });
    assert.equal(out.coverage.state, 'stale');
    assert.deepEqual(out.categories.politics.items.map((i: any) => i.link), ['https://el-isolate/1']);
    assert.equal(stub.responseHeaders.get(c.request)?.['X-Digest-Fallback-Lang'], undefined);
    assert.equal(
      stub.readCalls.includes(lastGoodKey('full', 'en')),
      false,
      'must not read the English snapshot when the requested language isolate entry served',
    );
  });

  it('non-English fallback fails closed on unreadable revocations and suppresses revoked URLs', async () => {
    reset();
    stub.pipeline = async () => [{ error: 'ERR' }];
    stub.reads.set(lastGoodKey('full', 'el'), { status: 'miss' });
    stub.reads.set(lastGoodKey('full', 'en'), {
      status: 'hit',
      value: {
        acceptedAt: Date.now() - 60_000, categoryCount: 1, itemCount: 1,
        data: body(['https://en-durable/1'], COVERAGE),
      },
    });
    mod.__testing__.fallbackDigestCache.set('full:en', {
      data: body(['https://en-isolate/1'], COVERAGE),
      ts: Date.now() - 60_000,
    });
    stub.fetchMeta = { data: null, source: 'cache', leader: false };
    const closed = await mod.listFeedDigest(ctx(), { variant: 'full', lang: 'el' });
    assert.equal(closed.coverage.state, 'unavailable');
    assert.deepEqual(closed.categories, {});
    assert.equal(
      stub.readCalls.includes(lastGoodKey('full', 'en')),
      false,
      'must not read the English snapshot when revocations are unreadable',
    );

    reset();
    stub.pipeline = async (cmds) => cmds.some((c: any) => c[0] === 'SMEMBERS')
      ? [{ result: ['https://en-durable/revoked'] }]
      : [{ result: [] }];
    stub.reads.set(lastGoodKey('full', 'el'), { status: 'miss' });
    stub.reads.set(lastGoodKey('full', 'en'), {
      status: 'hit',
      value: {
        acceptedAt: Date.now() - 60_000, categoryCount: 1, itemCount: 2,
        data: body(['https://en-durable/revoked', 'https://en-durable/kept'], COVERAGE),
      },
    });
    stub.fetchMeta = { data: null, source: 'cache', leader: false };
    const filtered = await mod.listFeedDigest(ctx(), { variant: 'full', lang: 'el' });
    assert.equal(filtered.coverage.state, 'stale');
    assert.deepEqual(filtered.categories.politics.items.map((i: any) => i.link), ['https://en-durable/kept']);
    assert.equal(filtered.coverage.itemsServed, 1);
  });

  it('non-English degraded request returns unavailable when both own and English copies are absent', async () => {
    reset();
    stub.reads.set(lastGoodKey('full', 'el'), { status: 'miss' });
    stub.reads.set(lastGoodKey('full', 'en'), { status: 'miss' });
    stub.fetchMeta = { data: null, source: 'cache', leader: false };
    const out = await mod.listFeedDigest(ctx(), { variant: 'full', lang: 'el' });
    assert.equal(out.coverage.state, 'unavailable');
    assert.equal(out.coverage.staleReason, 'empty-rebuild');
    assert.deepEqual(out.categories, {});
  });
});
