import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  validateUserApiKeyPrincipal,
  peekCachedUserApiKeyPrincipal,
  invalidateApiKeyCache,
  __resetUserApiKeyL1ForTests,
} from '../server/_shared/user-api-key.ts';
import {
  getEntitlements,
  evictEntitlementCache,
  __resetEntitlementL1ForTests,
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
  __resetEntitlementL1ForTests();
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

describe('API perf isolate L1 caches & pipelines', () => {
  it('caches validated positive user API keys and evicts on invalidateApiKeyCache', async () => {
    const validKey = 'wm_' + '1'.repeat(40);
    let redisCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      redisCalls += 1;
      const url = String(input);
      if (url.includes('/del/')) return Response.json({ result: 1 });
      return Response.json({
        result: JSON.stringify({
          v: 2,
          userId: 'user_l1_1',
          keyId: 'key_l1_1',
          keyKind: 'api',
          activeKeyRank: 0,
        }),
      });
    }) as typeof fetch;

    assert.equal(peekCachedUserApiKeyPrincipal(validKey), null);
    const first = await validateUserApiKeyPrincipal(validKey);
    assert.equal(first?.userId, 'user_l1_1');
    assert.equal(redisCalls, 1);

    // Warm L1 hit requires zero Redis calls
    const peeked = peekCachedUserApiKeyPrincipal(validKey);
    assert.equal(peeked?.userId, 'user_l1_1');
    const second = await validateUserApiKeyPrincipal(validKey);
    assert.equal(second?.userId, 'user_l1_1');
    assert.equal(redisCalls, 1);

    // Invalidation clears L1 immediately
    await invalidateApiKeyCache(first!.keyHash);
    assert.equal(peekCachedUserApiKeyPrincipal(validKey), null);
  });

  it('caches confirmed positive entitlements and respects bypassCache & evictEntitlementCache', async () => {
    let redisCalls = 0;
    const validRow = {
      planKey: 'api_business',
      features: {
        tier: 2,
        apiAccess: true,
        apiRateLimit: 300,
        maxDashboards: 10,
        prioritySupport: true,
        exportFormats: ['json'],
        mcpAccess: true,
        embedAccess: true,
        desktopKeyAccess: true,
        travelRiskAssessment: true,
        planLimits: { dashboardAiCallsPerDay: 500, mcpCallsPerDay: 'shared-api-budget' },
      },
      validUntil: Date.now() + 60_000,
    };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      redisCalls += 1;
      if (String(input).includes('/del/')) return Response.json({ result: 1 });
      return Response.json({ result: JSON.stringify(validRow) });
    }) as typeof fetch;

    const first = await getEntitlements('user_ent_l1');
    assert.equal(first?.planKey, 'api_business');
    assert.equal(redisCalls, 1);

    // Warm L1 hit
    const second = await getEntitlements('user_ent_l1');
    assert.equal(second?.planKey, 'api_business');
    assert.equal(redisCalls, 1);

    // bypassCache skips L1
    process.env.CONVEX_SITE_URL = 'https://convex-l1.invalid';
    process.env.CONVEX_SERVER_SHARED_SECRET = 'secret';
    await getEntitlements('user_ent_l1', { bypassCache: true });
    assert.equal(redisCalls, 2);

    // evictEntitlementCache clears L1
    await evictEntitlementCache('user_ent_l1');
    assert.equal(redisCalls, 3);
    await getEntitlements('user_ent_l1');
    assert.equal(redisCalls, 4);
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

  it('pipelines GET+GEOSEARCH in listMilitaryBases and caches base metadata + bbox results in L1', async () => {
    let pipeCalls = 0;
    let activeCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = decodeURIComponent(String(input));
      if (url.includes('military:bases:active')) {
        activeCalls += 1;
        return Response.json({ result: JSON.stringify('v1') });
      }
      if (url.endsWith('/pipeline')) {
        pipeCalls += 1;
        const cmds = JSON.parse(String(init?.body)) as string[][];
        if (cmds[0]?.[0] === 'GET' && cmds[1]?.[0] === 'GEOSEARCH') {
          return Response.json([{ result: null }, { result: ['b1'] }]);
        }
        if (cmds[0]?.[0] === 'HMGET') {
          return Response.json([{ result: [JSON.stringify({ id: 'b1', name: 'Base 1', lat: 48, lon: 31, kind: 'base', countryIso2: 'UA', type: 'us-nato', tier: 1 })] }]);
        }
      }
      return Response.json({ result: 'OK' });
    }) as typeof fetch;

    const mkCtx = () => ({ request: new Request('https://www.worldmonitor.app/api/military/v1/list-military-bases'), pathParams: {}, headers: {} });
    const req = { swLat: 45, swLon: 28, neLat: 52, neLon: 35, zoom: 6, type: '', kind: '', country: '' };
    const r1 = await listMilitaryBases(mkCtx(), req);
    assert.equal(r1.bases.length, 1);
    assert.equal(activeCalls, 1);
    assert.equal(pipeCalls, 2); // 1 pipeline for GET+GEOSEARCH, 1 pipeline for HMGET

    // Second identical request hits bboxResultL1 (0 extra Redis calls)
    const r2 = await listMilitaryBases(mkCtx(), req);
    assert.equal(r2.bases.length, 1);
    assert.equal(activeCalls, 1);
    assert.equal(pipeCalls, 2);
  });

  it('caches decoded RSS feeds in readFeedBatch and fetches only missing keys', async () => {
    let batchCalls = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      batchCalls += 1;
      const cmds = JSON.parse(String(init?.body)) as string[][];
      return Response.json(
        cmds.map(([, key]) => ({
          result: JSON.stringify({ parsedAt: Date.now(), items: [{ title: `item-${key}`, link: `https://x/${key}`, publishedAt: Date.now() }] }),
        })),
      );
    }) as typeof fetch;

    const first = await readFeedBatch(['rss:feed:v11:full:a', 'rss:feed:v11:full:b']);
    assert.equal(first.size, 2);
    assert.equal(batchCalls, 1);

    // Partial hit: 'a' comes from L1, only 'c' goes to Redis
    const second = await readFeedBatch(['rss:feed:v11:full:a', 'rss:feed:v11:full:c']);
    assert.equal(second.size, 2);
    assert.equal(batchCalls, 2);

    // Full hit: 0 Redis calls
    const third = await readFeedBatch(['rss:feed:v11:full:a', 'rss:feed:v11:full:b', 'rss:feed:v11:full:c']);
    assert.equal(third.size, 3);
    assert.equal(batchCalls, 2);
  });
});
