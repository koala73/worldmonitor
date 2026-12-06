import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

const originalEnv = {
  LOCAL_API_MODE: process.env.LOCAL_API_MODE,
  WORLDMONITOR_VALID_KEYS: process.env.WORLDMONITOR_VALID_KEYS,
  RESILIENCE_EDUCATION_ENABLED: process.env.RESILIENCE_EDUCATION_ENABLED,
  RESILIENCE_PILLAR_COMBINE_ENABLED: process.env.RESILIENCE_PILLAR_COMBINE_ENABLED,
};

process.env.LOCAL_API_MODE = 'tauri-sidecar';
process.env.WORLDMONITOR_VALID_KEYS = 'route-impact-test-key';
process.env.RESILIENCE_EDUCATION_ENABLED = 'true';
process.env.RESILIENCE_PILLAR_COMBINE_ENABLED = 'true';

const [{ sidecarCacheSet }, { ROUTE_IMPACT_KEY }, routeImpact, resilienceShared] = await Promise.all([
  import('../server/_shared/sidecar-cache.js'),
  import('../server/_shared/cache-keys.js'),
  import('../server/worldmonitor/supply-chain/v1/get-route-impact.js'),
  import('../server/worldmonitor/resilience/v1/_shared.js'),
]);

before(() => {
  process.env.LOCAL_API_MODE = 'tauri-sidecar';
  process.env.WORLDMONITOR_VALID_KEYS = 'route-impact-test-key';
});

after(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value == null) delete process.env[key];
    else process.env[key] = value;
  }
});

test('an outer Route Impact cache hit overlays the current education-state score', async () => {
  const request = new Request('https://worldmonitor.app/api/supply-chain/v1/get-route-impact', {
    headers: { 'X-WorldMonitor-Key': 'route-impact-test-key' },
  });
  const req = { fromIso2: 'US', toIso2: 'FR', hs2: '27' };
  sidecarCacheSet(ROUTE_IMPACT_KEY('US', 'FR', '27'), {
    laneValueUsd: 123,
    primaryExporterIso2: 'NO',
    primaryExporterShare: 0.4,
    topStrategicProducts: [],
    resilienceScore: 11,
    dependencyFlags: [],
    hs2InSeededUniverse: true,
    comtradeSource: 'bilateral-hs4',
    fetchedAt: '2026-08-11T00:00:00.000Z',
  }, 86_400);
  sidecarCacheSet(`${resilienceShared.RESILIENCE_SCORE_CACHE_PREFIX}FR`, {
    countryCode: 'FR',
    overallScore: 77,
    _formula: resilienceShared.getCurrentCacheFormula(),
    _educationState: 'education-on',
  }, 21_600);

  const active = await routeImpact.getRouteImpact({ request } as never, req);
  assert.equal(active.laneValueUsd, 123, 'slow bilateral fields still come from the outer cache');
  assert.equal(active.resilienceScore, 77, 'the pre-flip embedded score is not served');

  process.env.RESILIENCE_EDUCATION_ENABLED = 'false';
  sidecarCacheSet(`${resilienceShared.RESILIENCE_SCORE_CACHE_PREFIX}FR`, {
    countryCode: 'FR',
    overallScore: 66,
    _formula: resilienceShared.getCurrentCacheFormula(),
    _educationState: 'education-off',
  }, 21_600);
  const rolledBack = await routeImpact.getRouteImpact({ request } as never, req);
  assert.equal(rolledBack.laneValueUsd, 123);
  assert.equal(rolledBack.resilienceScore, 66, 'rollback also bypasses the stale outer score');
});

test('Route Impact rejects stale, untagged, and out-of-range resilience scores', async () => {
  process.env.RESILIENCE_EDUCATION_ENABLED = 'true';
  for (const [label, payload] of [
    ['opposite education state', {
      countryCode: 'DE',
      overallScore: 88,
      _formula: resilienceShared.getCurrentCacheFormula(),
      _educationState: 'education-off',
    }],
    ['wrong formula', {
      countryCode: 'DE',
      overallScore: 88,
      _formula: resilienceShared.getCurrentCacheFormula() === 'pc' ? 'd6' : 'pc',
      _educationState: 'education-on',
    }],
    ['untagged payload', { countryCode: 'DE', overallScore: 88 }],
    ['out-of-range score', {
      countryCode: 'DE',
      overallScore: 101,
      _formula: resilienceShared.getCurrentCacheFormula(),
      _educationState: 'education-on',
    }],
  ] as const) {
    sidecarCacheSet(`${resilienceShared.RESILIENCE_SCORE_CACHE_PREFIX}DE`, payload, 21_600);
    assert.equal(await routeImpact.readResilienceScore('DE'), 0, label);
  }
});

test('legacy partner identity is consistent in lane and top-product fields', async () => {
  sidecarCacheSet('comtrade:bilateral-hs4:JP:v1', {
    iso2: 'JP',
    products: [{
      hs4: '2804', description: 'Hydrogen, rare gases and other non-metals',
      totalValue: 1000, year: 2024,
      topExporters: [{ partnerCode: 842, partnerIso2: '', value: 392, share: 0.392 }],
    }],
    fetchedAt: '2026-09-01T00:00:00.000Z',
  }, 86_400);
  const request = new Request('https://worldmonitor.app/api/supply-chain/v1/get-route-impact', {
    headers: { 'X-WorldMonitor-Key': 'route-impact-test-key' },
  });
  const result = await routeImpact.getRouteImpact({ request } as never, { fromIso2: 'US', toIso2: 'JP', hs2: '28' });
  assert.equal(result.laneValueUsd, 392);
  assert.equal(result.primaryExporterIso2, 'US');
  assert.equal(result.topStrategicProducts[0]?.topExporterIso2, 'US');
  assert.equal(result.topStrategicProducts[0]?.topExporterShare, 0.392);
});

test('getRouteImpact returns comtradeSource=unavailable across repeated and concurrent calls when lazy fallback times out', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  };
  try {
    const request = new Request('https://worldmonitor.app/api/supply-chain/v1/get-route-impact', {
      headers: { 'X-WorldMonitor-Key': 'route-impact-test-key' },
    });
    const [first, concurrent] = await Promise.all([
      routeImpact.getRouteImpact({ request } as never, { fromIso2: 'US', toIso2: 'MK', hs2: '27' }),
      routeImpact.getRouteImpact({ request } as never, { fromIso2: 'US', toIso2: 'MK', hs2: '27' }),
    ]);
    const repeated = await routeImpact.getRouteImpact({ request } as never, { fromIso2: 'US', toIso2: 'MK', hs2: '27' });
    assert.equal(first.comtradeSource, 'unavailable');
    assert.equal(concurrent.comtradeSource, 'unavailable');
    assert.equal(repeated.comtradeSource, 'unavailable');
    assert.equal(first.laneValueUsd, 0);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('getRouteImpact treats legacy __WM_NEG__ sentinel as unavailable instead of spreading string', async () => {
  sidecarCacheSet(ROUTE_IMPACT_KEY('US', 'HN', '27'), '__WM_NEG__', 120);
  const request = new Request('https://worldmonitor.app/api/supply-chain/v1/get-route-impact', {
    headers: { 'X-WorldMonitor-Key': 'route-impact-test-key' },
  });
  const result = await routeImpact.getRouteImpact({ request } as never, { fromIso2: 'US', toIso2: 'HN', hs2: '27' });
  assert.equal(result.comtradeSource, 'unavailable');
  assert.equal(result.laneValueUsd, 0);
  assert.deepEqual(result.topStrategicProducts, []);
});

test('getRouteImpact returns comtradeSource=lazy without negative-caching when another lazy fetch holds the isolate slot', async () => {
  const origFetch = globalThis.fetch;
  let releaseBlocker!: () => void;
  const blocker = new Promise<void>((resolve) => { releaseBlocker = resolve; });
  let blockerStarted!: () => void;
  const started = new Promise<void>((resolve) => { blockerStarted = resolve; });
  let firstCall = true;
  globalThis.fetch = async () => {
    if (firstCall) {
      firstCall = false;
      blockerStarted();
      await blocker;
      return new Response(JSON.stringify({ count: 0, data: [] }), { status: 200 });
    }
    return new Response(JSON.stringify({
      count: 1,
      data: [{ partnerCode: 842, cmdCode: '2709', primaryValue: 5000, period: 2024 }],
    }), { status: 200 });
  };
  try {
    const request = new Request('https://worldmonitor.app/api/supply-chain/v1/get-route-impact', {
      headers: { 'X-WorldMonitor-Key': 'route-impact-test-key' },
    });
    const blockingCall = routeImpact.getRouteImpact({ request } as never, { fromIso2: 'US', toIso2: 'AL', hs2: '27' });
    await started;

    // While AL holds the single isolate lazy-fetch slot, a call for BO must get 'lazy'
    // and must NOT poison ROUTE_IMPACT_KEY('US', 'BO', '27') with a negative sentinel.
    const whileBusy = await routeImpact.getRouteImpact({ request } as never, { fromIso2: 'US', toIso2: 'BO', hs2: '27' });
    assert.equal(whileBusy.comtradeSource, 'lazy');

    releaseBlocker();
    await blockingCall;

    // Once the slot clears, seeding BO's canonical key lets the next call succeed immediately.
    sidecarCacheSet('comtrade:bilateral-hs4:BO:v1', {
      iso2: 'BO',
      products: [{
        hs4: '2709', description: 'Crude petroleum',
        totalValue: 5000, year: 2024,
        topExporters: [{ partnerCode: 842, partnerIso2: 'US', value: 5000, share: 1 }],
      }],
      fetchedAt: '2026-12-01T00:00:00.000Z',
    }, 86_400);
    const afterSlotClears = await routeImpact.getRouteImpact({ request } as never, { fromIso2: 'US', toIso2: 'BO', hs2: '27' });
    assert.equal(afterSlotClears.comtradeSource, 'bilateral-hs4');
    assert.equal(afterSlotClears.laneValueUsd, 5000);
  } finally {
    releaseBlocker();
    globalThis.fetch = origFetch;
  }
});

test('getCountryChokepointIndex returns empty exposures when bilateral products are unavailable', async () => {
  const { getCountryChokepointIndex } = await import('../server/worldmonitor/supply-chain/v1/get-country-chokepoint-index.js');
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  };
  try {
    const request = new Request('https://worldmonitor.app/api/supply-chain/v1/get-country-chokepoint-index', {
      headers: { 'X-WorldMonitor-Key': 'route-impact-test-key' },
    });
    const result = await getCountryChokepointIndex({ request } as never, { iso2: 'PA', hs2: '27' });
    assert.deepEqual(result.exposures, []);
    assert.equal(result.vulnerabilityIndex, 0);
    assert.equal(result.primaryChokepointId, '');
  } finally {
    globalThis.fetch = origFetch;
  }
});
