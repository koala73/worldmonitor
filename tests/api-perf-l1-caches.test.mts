import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  validateUserApiKeyPrincipal,
  prefetchLiveUserKeyAndEntitlement,
  invalidateApiKeyCache,
  __resetUserApiKeyL1ForTests,
} from '../server/_shared/user-api-key.ts';
import {
  getEntitlements,
  evictEntitlementCache,
} from '../server/_shared/entitlement-check.ts';
import {
  listAcledEvents,
  __resetAcledL1ForTests,
} from '../server/worldmonitor/conflict/v1/list-acled-events.ts';
import {
  listUcdpEvents,
  __resetUcdpL1ForTests,
} from '../server/worldmonitor/conflict/v1/list-ucdp-events.ts';
import {
  listUnrestEvents,
  __resetUnrestL1ForTests,
} from '../server/worldmonitor/unrest/v1/list-unrest-events.ts';
import {
  getPizzintStatus,
  __resetPizzintL1ForTests,
} from '../server/worldmonitor/intelligence/v1/get-pizzint-status.ts';
import {
  readFeedBatch,
  feedRowsWithCountryItems,
  rssFeedCacheKey,
  rssFeedCountryCacheKey,
  __resetFeedBatchL1ForTests,
} from '../server/worldmonitor/news/v1/_rss-cache.ts';
import {
  listMilitaryBases,
  __resetMilitaryBasesL1ForTests,
} from '../server/worldmonitor/military/v1/list-military-bases.ts';
import { drainResponseHeaders } from '../server/_shared/response-headers.ts';

const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;

function resetAllL1(): void {
  __resetUserApiKeyL1ForTests();
  __resetAcledL1ForTests();
  __resetUcdpL1ForTests();
  __resetUnrestL1ForTests();
  __resetPizzintL1ForTests();
  __resetFeedBatchL1ForTests();
  __resetMilitaryBasesL1ForTests();
}

beforeEach(() => {
  resetAllL1();
  process.env.WM_TEST_ENABLE_L1_CACHE = '1';
  process.env.UPSTASH_REDIS_REST_URL = 'https://l1-perf-test.invalid';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
  process.env.VERCEL_ENV = 'production';
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetAllL1();
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
});

describe('API perf isolate L1 caches & live-Redis pipelines', () => {
  it('pipelines live Redis key+entitlement prefetch and immediately honors Redis revocation & permission removal', async () => {
    const validKey = 'wm_' + '1'.repeat(40);
    let keyRevokedInRedis = false;
    let entDowngradedInRedis = false;
    let pipelineCalls = 0;
    let getCalls = 0;

    const makeEnt = (apiAccess: boolean) => ({
      planKey: apiAccess ? 'api_business' : 'free',
      features: {
        tier: apiAccess ? 2 : 0,
        apiAccess,
        apiRateLimit: apiAccess ? 300 : 0,
        maxDashboards: 10,
        prioritySupport: apiAccess,
        exportFormats: ['json'],
        mcpAccess: apiAccess,
        embedAccess: apiAccess,
        desktopKeyAccess: apiAccess,
        travelRiskAssessment: apiAccess,
        planLimits: { dashboardAiCallsPerDay: 500, mcpCallsPerDay: 'shared-api-budget' },
      },
      validUntil: Date.now() + 60_000,
    });

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = decodeURIComponent(String(input));
      if (url.includes('/del/')) return Response.json({ result: 1 });
      if (url.endsWith('/pipeline')) {
        pipelineCalls += 1;
        const cmds = JSON.parse(String(init?.body)) as string[][];
        assert.equal(cmds.length, 2);
        assert.equal(cmds[0]?.[0], 'GET');
        assert.equal(cmds[1]?.[0], 'GET');
        return Response.json([
          {
            result: keyRevokedInRedis
              ? null
              : JSON.stringify({
                  v: 2,
                  userId: 'user_l1_1',
                  keyId: 'key_l1_1',
                  keyKind: 'api',
                  activeKeyRank: 0,
                }),
          },
          { result: JSON.stringify(makeEnt(!entDowngradedInRedis)) },
        ]);
      }
      getCalls += 1;
      if (url.includes('entitlements:')) {
        return Response.json({ result: JSON.stringify(makeEnt(!entDowngradedInRedis)) });
      }
      return Response.json({
        result: keyRevokedInRedis
          ? null
          : JSON.stringify({
              v: 2,
              userId: 'user_l1_1',
              keyId: 'key_l1_1',
              keyKind: 'api',
              activeKeyRank: 0,
            }),
      });
    }) as typeof fetch;

    const entKeyFn = (uid: string) => `entitlements:test:${uid}`;

    // Cold/unknown key never speculates against Redis
    const coldPrefetch = await prefetchLiveUserKeyAndEntitlement(validKey, entKeyFn);
    assert.equal(coldPrefetch, null);
    assert.equal(pipelineCalls, 0);

    // First validation populates only the non-authoritative keyHash -> userId routing hint
    const first = await validateUserApiKeyPrincipal(validKey);
    assert.equal(first?.userId, 'user_l1_1');
    assert.equal(getCalls, 1);

    // Warm key pipelines BOTH live Redis GETs in 1 round-trip
    const liveHit = await prefetchLiveUserKeyAndEntitlement(validKey, entKeyFn);
    assert.equal(liveHit?.principal.userId, 'user_l1_1');
    assert.equal((liveHit?.rawEntitlement as { features?: { apiAccess?: boolean } })?.features?.apiAccess, true);
    assert.equal(pipelineCalls, 1);

    // Permission removal in shared Redis is observed IMMEDIATELY (0ms stale window)
    entDowngradedInRedis = true;
    const afterDowngrade = await prefetchLiveUserKeyAndEntitlement(validKey, entKeyFn);
    assert.equal((afterDowngrade?.rawEntitlement as { features?: { apiAccess?: boolean } })?.features?.apiAccess, false);
    const liveEnt = await getEntitlements('user_l1_1');
    assert.equal(liveEnt?.features.apiAccess, false);

    // Key revocation in shared Redis is observed IMMEDIATELY (0ms stale window) and evicts the hint
    keyRevokedInRedis = true;
    const afterRevoke = await prefetchLiveUserKeyAndEntitlement(validKey, entKeyFn);
    assert.equal(afterRevoke, null);
    // Hint was evicted, so a follow-up prefetch makes ZERO Redis calls
    const pipesBefore = pipelineCalls;
    const afterEvict = await prefetchLiveUserKeyAndEntitlement(validKey, entKeyFn);
    assert.equal(afterEvict, null);
    assert.equal(pipelineCalls, pipesBefore);

    await invalidateApiKeyCache(first!.keyHash);
    await evictEntitlementCache('user_l1_1');
  });

  it('indexes ACLED, UCDP, and Unrest seeds once in L1 and serves country filters without extra Redis reads', async () => {
    const now = Date.now();
    let acledCalls = 0;
    let ucdpCalls = 0;
    let unrestCalls = 0;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = decodeURIComponent(String(input));
      if (url.includes('conflict:acled:v1:all:0:0')) {
        acledCalls += 1;
        return Response.json({
          result: JSON.stringify({
            events: [
              { id: 'a1', country: 'Ukraine', location: { latitude: 50, longitude: 30 }, occurredAt: now - 1000 },
              { id: 'a2', country: 'Sudan', location: { latitude: 15, longitude: 32 }, occurredAt: now - 1000 },
            ],
            pagination: { totalCount: 2 },
          }),
        });
      }
      if (url.includes('conflict:ucdp-events:v1')) {
        ucdpCalls += 1;
        return Response.json({
          result: JSON.stringify({
            candidateVersion: '26.1',
            events: [
              { id: 'u1', country: 'Ukraine' },
              { id: 'u2', country: 'Sudan' },
            ],
          }),
        });
      }
      if (url.includes('unrest:events:v1')) {
        unrestCalls += 1;
        return Response.json({
          result: JSON.stringify({
            events: [
              {
                id: 'r1', title: 't1', summary: 's1', city: 'Kyiv', country: 'Ukraine', region: 'europe',
                eventType: 'UNREST_EVENT_TYPE_PROTEST', severity: 'SEVERITY_LEVEL_LOW',
                sourceType: 'UNREST_SOURCE_TYPE_ACLED', confidence: 'CONFIDENCE_LEVEL_HIGH',
                occurredAt: now - 2000, fatalities: 0, sources: ['ACLED'], tags: [], actors: [], sourceUrls: [],
              },
              {
                id: 'r2', title: 't2', summary: 's2', city: 'Khartoum', country: 'Sudan', region: 'africa',
                eventType: 'UNREST_EVENT_TYPE_RIOT', severity: 'SEVERITY_LEVEL_HIGH',
                sourceType: 'UNREST_SOURCE_TYPE_ACLED', confidence: 'CONFIDENCE_LEVEL_HIGH',
                occurredAt: now - 1000, fatalities: 0, sources: ['ACLED'], tags: [], actors: [], sourceUrls: [],
              },
            ],
          }),
        });
      }
      return Response.json({ result: null });
    }) as typeof fetch;

    const mkCtx = () => ({ request: new Request('https://www.worldmonitor.app/test'), pathParams: {}, headers: {} });

    const aUa = await listAcledEvents(mkCtx(), { country: 'Ukraine', start: 0, end: 0, pageSize: 0, cursor: '' });
    const aSd = await listAcledEvents(mkCtx(), { country: 'Sudan', start: 0, end: 0, pageSize: 0, cursor: '' });
    assert.deepEqual(aUa.events.map((e) => e.id), ['a1']);
    assert.deepEqual(aSd.events.map((e) => e.id), ['a2']);
    assert.equal(acledCalls, 1);

    const uUa = await listUcdpEvents(mkCtx(), { country: 'UA', start: 0, end: 0, pageSize: 0, cursor: '' });
    const uSd = await listUcdpEvents(mkCtx(), { country: 'SD', start: 0, end: 0, pageSize: 0, cursor: '' });
    assert.deepEqual(uUa.events.map((e) => e.id), ['u1']);
    assert.deepEqual(uSd.events.map((e) => e.id), ['u2']);
    assert.equal(ucdpCalls, 1);

    const rAll = await listUnrestEvents(mkCtx(), { country: '', start: 0, end: 0, pageSize: 0, cursor: '', minSeverity: 'SEVERITY_LEVEL_UNSPECIFIED', neLat: 0, neLon: 0, swLat: 0, swLon: 0 });
    const rUa = await listUnrestEvents(mkCtx(), { country: 'Ukraine', start: 0, end: 0, pageSize: 0, cursor: '', minSeverity: 'SEVERITY_LEVEL_UNSPECIFIED', neLat: 0, neLon: 0, swLat: 0, swLon: 0 });
    assert.deepEqual(rAll.events.map((e) => e.id), ['r2', 'r1']); // sorted by severity DESC
    assert.deepEqual(rUa.events.map((e) => e.id), ['r1']);
    assert.equal(unrestCalls, 1);
  });

  it('caches PizzINT GDELT responses in freshness-bounded L1 and preserves X-No-Cache on L1 hits', async () => {
    const now = Date.now();
    let getCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      getCalls += 1;
      const url = decodeURIComponent(String(input));
      if (url.includes('intelligence:pizzint:seed:v1')) {
        return Response.json({
          result: JSON.stringify({ pizzint: { defconLevel: 4, defconLabel: 'ELEVATED', aggregateActivity: 50, activeSpikes: 1, locationsMonitored: 1, locationsOpen: 1, updatedAt: now, dataFreshness: 'DATA_FRESHNESS_FRESH', locations: [] } }),
        });
      }
      if (url.includes('gdelt:bulk:dyad-scores:v1')) {
        return Response.json({
          result: JSON.stringify({ updatedAt: now, tensionPairs: [{ id: 'usa_russia', countries: ['US', 'RU'], label: 'US–Russia', score: 65, trend: 'TREND_DIRECTION_STABLE', changePercent: 1.2, region: 'global' }] }),
        });
      }
      if (url.includes('intelligence:tension-evidence:v1')) {
        return Response.json({ result: JSON.stringify({ updatedAt: now, live: {} }) });
      }
      return Response.json({ result: null });
    }) as typeof fetch;

    const req1 = new Request('https://www.worldmonitor.app/api/intelligence/v1/get-pizzint-status?include_gdelt=true');
    const res1 = await getPizzintStatus({ request: req1, pathParams: {}, headers: {} }, { includeGdelt: true });
    assert.equal(res1.tensionPairs.length, 1);
    assert.equal(drainResponseHeaders(req1)?.['X-No-Cache'], '1');
    assert.equal(getCalls, 3);

    // Second request hits L1 (0 extra Redis calls) AND still sets X-No-Cache
    const req2 = new Request('https://www.worldmonitor.app/api/intelligence/v1/get-pizzint-status?include_gdelt=true');
    const res2 = await getPizzintStatus({ request: req2, pathParams: {}, headers: {} }, { includeGdelt: true });
    assert.equal(res2.tensionPairs.length, 1);
    assert.equal(drainResponseHeaders(req2)?.['X-No-Cache'], '1');
    assert.equal(getCalls, 3);
  });

  it('pipelines GET+GEOSEARCH in listMilitaryBases, caps large viewports out of L1, retries on stale active version, and isolates versioned metadata', async () => {
    let pipeCalls = 0;
    let activeCalls = 0;
    let activeVersion = 'v1';
    let v1Deleted = false;
    let returnOversized = false;

    const oversizedBases = Array.from({ length: 600 }, (_, i) => `big_${i}`);

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = decodeURIComponent(String(input));
      if (url.includes('military:bases:active')) {
        activeCalls += 1;
        return Response.json({ result: JSON.stringify(activeVersion) });
      }
      if (url.endsWith('/pipeline')) {
        pipeCalls += 1;
        const cmds = JSON.parse(String(init?.body)) as string[][];
        if (cmds[0]?.[0] === 'GET' && cmds[1]?.[0] === 'GEOSEARCH') {
          const geoKey = cmds[1][1] ?? '';
          if (returnOversized) {
            return Response.json([{ result: null }, { result: oversizedBases }]);
          }
          if (geoKey.endsWith(':v1') && v1Deleted) {
            return Response.json([{ result: null }, { result: [] }]);
          }
          if (geoKey.endsWith(':v2')) {
            return Response.json([{ result: null }, { result: ['b2'] }]);
          }
          return Response.json([{ result: null }, { result: ['b1'] }]);
        }
        if (cmds[0]?.[0] === 'HMGET') {
          const metaKey = cmds[0][1] ?? '';
          const fields = cmds[0].slice(2);
          if (returnOversized) {
            return Response.json([
              {
                result: fields.map((id, i) =>
                  JSON.stringify({ id, name: `Big ${i}`, lat: 48, lon: 31, kind: 'base', countryIso2: 'UA', type: 'us-nato', tier: 1 }),
                ),
              },
            ]);
          }
          if (metaKey.endsWith(':v2')) {
            return Response.json([{ result: [JSON.stringify({ id: 'b2', name: 'Base 2 (v2)', lat: 48, lon: 31, kind: 'base', countryIso2: 'UA', type: 'us-nato', tier: 1 })] }]);
          }
          return Response.json([{ result: [JSON.stringify({ id: 'b1', name: 'Base 1 (v1)', lat: 48, lon: 31, kind: 'base', countryIso2: 'UA', type: 'us-nato', tier: 1 })] }]);
        }
      }
      return Response.json({ result: 'OK' });
    }) as typeof fetch;

    const mkCtx = () => ({ request: new Request('https://www.worldmonitor.app/api/military/v1/list-military-bases'), pathParams: {}, headers: {} });
    const req = { swLat: 45, swLon: 28, neLat: 52, neLon: 35, zoom: 6, type: '', kind: '', country: '' };
    const r1 = await listMilitaryBases(mkCtx(), req);
    assert.equal(r1.bases.length, 1);
    assert.equal(r1.bases[0]?.id, 'b1');
    assert.equal(activeCalls, 1);
    assert.equal(pipeCalls, 2);

    // Second identical request hits bboxResultL1 (0 extra Redis calls)
    const r2 = await listMilitaryBases(mkCtx(), req);
    assert.equal(r2.bases.length, 1);
    assert.equal(activeCalls, 1);
    assert.equal(pipeCalls, 2);

    // Seeder publishes v2 and cleans up v1 while activeVersionL1 still holds v1:
    // a new viewport gets empty GEOSEARCH on v1, refreshes active version, and serves v2!
    activeVersion = 'v2';
    v1Deleted = true;
    const reqNewView = { swLat: 40, swLon: 20, neLat: 44, neLon: 25, zoom: 6, type: '', kind: '', country: '' };
    const rV2 = await listMilitaryBases(mkCtx(), reqNewView);
    assert.equal(rV2.bases.length, 1);
    assert.equal(rV2.bases[0]?.id, 'b2');
    assert.equal(activeCalls, 2);

    // Oversized zoom>=8 response (>500 entries) is served accurately but NOT retained in bboxResultL1
    returnOversized = true;
    const reqWide = { swLat: -60, swLon: -170, neLat: 70, neLon: 170, zoom: 9, type: '', kind: '', country: '' };
    const pipeBeforeWide = pipeCalls;
    const w1 = await listMilitaryBases(mkCtx(), reqWide);
    assert.equal(w1.bases.length, 600);
    const pipeAfterFirstWide = pipeCalls;
    assert.ok(pipeAfterFirstWide > pipeBeforeWide);
    const w2 = await listMilitaryBases(mkCtx(), reqWide);
    assert.equal(w2.bases.length, 600);
    // Second wide call did NOT hit bboxResultL1 (ran Redis pipeline again, proving large snapshots aren't pinned in heap)
    assert.ok(pipeCalls > pipeAfterFirstWide);
  });

  it('caches decoded RSS feeds in L1 and refreshes paired feed+country keys on parsedAt mismatch', async () => {
    const feedUrl = 'https://example.com/rss';
    const feedKey = rssFeedCacheKey('full', feedUrl);
    const countryKey = rssFeedCountryCacheKey('full', feedUrl);
    let parsedAt = 1_000;
    let mgetCalls = 0;

    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      mgetCalls += 1;
      const pipeline = JSON.parse(String(init?.body)) as string[][];
      return Response.json(
        pipeline.map(([, k = '']) => ({
          result: k.includes('rss:feed-country:')
            ? JSON.stringify({ parsedAt, items: [{ title: `Country story @${parsedAt}` }] })
            : JSON.stringify({ parsedAt, items: [{ title: `Feed story @${parsedAt}` }] }),
        })),
      );
    }) as typeof fetch;

    // 1. list-source-items warms rss:feed:v11 at parsedAt=1000
    const first = await readFeedBatch([feedKey]);
    assert.equal((first.get(feedKey) as { parsedAt: number }).parsedAt, 1_000);
    assert.equal(mgetCalls, 1);

    // 2. Warm single-key read hits L1 (0 Redis calls)
    const warm = await readFeedBatch([feedKey]);
    assert.equal((warm.get(feedKey) as { parsedAt: number }).parsedAt, 1_000);
    assert.equal(mgetCalls, 1);

    // 3. Producer republishes at parsedAt=2000; list-country-headlines reads BOTH keys together.
    //    readFeedBatch detects parsedAt 1000 !== 2000 and refreshes the pair together from Redis!
    parsedAt = 2_000;
    const paired = await readFeedBatch([feedKey, countryKey]);
    const feedEntry = paired.get(feedKey) as { parsedAt: number; items: unknown[] };
    const countryEntry = paired.get(countryKey) as { parsedAt: number; items: unknown[] };
    assert.equal(feedEntry.parsedAt, 2_000);
    assert.equal(countryEntry.parsedAt, 2_000);
    const merged = feedRowsWithCountryItems(feedEntry, countryEntry);
    assert.equal(merged.length, 2);

    // 4. Subsequent paired read hits L1 cleanly with 0 extra Redis calls
    const mgetBefore = mgetCalls;
    const pairedWarm = await readFeedBatch([feedKey, countryKey]);
    assert.equal(mgetCalls, mgetBefore);
    assert.equal(
      feedRowsWithCountryItems(
        pairedWarm.get(feedKey) as { items: unknown[] },
        pairedWarm.get(countryKey),
      ).length,
      2,
    );
  });
});
