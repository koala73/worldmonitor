import { after, before, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const handlerSrc = readFileSync('server/worldmonitor/sanctions/v1/list-sanctions-pressure.ts', 'utf8');
const seedSrc = readFileSync('scripts/seed-sanctions-pressure.mjs', 'utf8');
const healthSrc = readFileSync('api/health.js', 'utf8');
const seedHealthSrc = readFileSync('api/seed-health.js', 'utf8');

const protoSrc = readFileSync('proto/worldmonitor/sanctions/v1/list_sanctions_pressure.proto', 'utf8');
const clientGenSrc = readFileSync('src/generated/client/worldmonitor/sanctions/v1/service_client.ts', 'utf8');
const serverGenSrc = readFileSync('src/generated/server/worldmonitor/sanctions/v1/service_server.ts', 'utf8');
const serviceSrc = readFileSync('src/services/sanctions-pressure.ts', 'utf8');
const serviceOpenApiJson = JSON.parse(readFileSync('docs/api/SanctionsService.openapi.json', 'utf8'));
const serviceOpenApiYaml = readFileSync('docs/api/SanctionsService.openapi.yaml', 'utf8');
const unifiedOpenApiYaml = readFileSync('docs/api/worldmonitor.openapi.yaml', 'utf8');

describe('sanctions pressure SEMA contract', () => {
  it('uses the previously-unassigned protobuf tags 12 and 13', () => {
    assert.match(protoSrc, /int32\s+sema_count\s*=\s*12;/);
    assert.match(protoSrc, /optional\s+string\s+sema_error\s*=\s*13;/);
  });

  it('generates typed SEMA fields for both client and server bindings', () => {
    for (const generated of [clientGenSrc, serverGenSrc]) {
      const response = generated.match(/export interface ListSanctionsPressureResponse \{[^}]*\}/)?.[0];
      assert.ok(response, 'generated sanctions response interface must exist');
      assert.match(response, /semaCount:\s*number;/);
      assert.match(response, /semaError\?:\s*string;/);
    }
  });

  it('exposes SEMA fields in service JSON/YAML and unified OpenAPI', () => {
    const schemas = serviceOpenApiJson.components?.schemas ?? {};
    const response = Object.entries(schemas)
      .find(([name]) => name.endsWith('ListSanctionsPressureResponse'))?.[1];
    assert.ok(response, 'service OpenAPI response schema must exist');
    assert.equal(response.properties?.semaCount?.type, 'integer');
    assert.equal(response.properties?.semaError?.type, 'string');
    assert.match(serviceOpenApiYaml, /semaCount:\s*\n\s*type:\s*integer/);
    assert.match(serviceOpenApiYaml, /semaError:\s*\n\s*type:\s*string/);
    assert.match(unifiedOpenApiYaml, /semaCount:\s*\n\s*type:\s*integer/);
    assert.match(unifiedOpenApiYaml, /semaError:\s*\n\s*type:\s*string/);
  });

  it('uses generated fields directly instead of response-extension casts', () => {
    assert.doesNotMatch(serviceSrc, /ListSanctionsPressureResponse\s*&\s*\{\s*sema(?:Count|Error)/);
  });
});

// ---------------------------------------------------------------------------
// Gold standard: handler must be Redis-read-only (no XML parsing, no live fetch)
// ---------------------------------------------------------------------------
describe('handler: gold standard compliance', () => {
  it('handler does not import XMLParser (no live OFAC fetch at edge)', () => {
    assert.ok(
      !handlerSrc.includes('XMLParser'),
      'handler must not import XMLParser: Vercel reads Redis only, Railway makes all external API calls',
    );
  });

  it('handler does not define OFAC_SOURCES (no direct OFAC HTTP from edge)', () => {
    assert.ok(
      !handlerSrc.includes('OFAC_SOURCES'),
      'handler must not define OFAC_SOURCES: all OFAC fetching belongs in the Railway seed script',
    );
  });

  it('handler uses getCachedJson for Redis read', () => {
    assert.match(
      handlerSrc,
      /getCachedJson\(REDIS_CACHE_KEY/,
      'handler must read from Redis via getCachedJson',
    );
  });
});

// ---------------------------------------------------------------------------
// _state must not leak to API clients
// ---------------------------------------------------------------------------
describe('handler: _state stripping', () => {
  it('handler destructures _state before spreading data', () => {
    assert.match(
      handlerSrc,
      /_state.*_discarded/s,
      'handler must destructure _state out to prevent leaking seed internals to API clients',
    );
  });

  it('seed stores the full ID baseline separately under STATE_KEY', () => {
    assert.match(
      seedSrc,
      /extraKeys.*STATE_KEY/s,
      'extraKeys must reference STATE_KEY to write _state separately from canonical payload',
    );
  });

  it('seed writes country counts only through afterPublish metadata path', () => {
    const extraKeysBlock = seedSrc.match(/extraKeys:\s*\[([\s\S]*?)\]/)?.[1];
    assert.ok(extraKeysBlock, 'seed must declare its extraKeys contract');
    assert.doesNotMatch(
      extraKeysBlock,
      /COUNTRY_COUNTS_KEY/,
      'COUNTRY_COUNTS_KEY must not be duplicated in extraKeys; afterPublish writes it with seed-meta for health',
    );
    assert.match(
      seedSrc,
      /writeExtraKeyWithMeta\(\s*COUNTRY_COUNTS_KEY/s,
      'afterPublish must keep writing COUNTRY_COUNTS_KEY with freshness metadata',
    );
  });

  it('preserves every afterPublish companion key and its seed metadata on failed runs', () => {
    const preserveBlock = seedSrc.match(/preserveKeys:\s*\[([\s\S]*?)\]/)?.[1];
    assert.ok(preserveBlock, 'seed must declare afterPublish companion keys for runSeed preservation');
    for (const key of [
      'ENTITY_INDEX_KEY',
      'ENTITY_INDEX_META_KEY',
      'COUNTRY_COUNTS_KEY',
      'COUNTRY_COUNTS_META_KEY',
    ]) {
      assert.match(preserveBlock, new RegExp(`\\b${key}\\b`),
        `${key} must retain last-good data or metadata when OFAC fetches fail`);
    }
  });
});

// ---------------------------------------------------------------------------
// Seed: sequential fetch to avoid OOM on Railway 512MB
// ---------------------------------------------------------------------------
describe('seed: memory safety', () => {
  it('seed fetches OFAC sources sequentially (not Promise.all)', () => {
    const fnStart = seedSrc.indexOf('async function fetchSanctionsPressure()');
    const fnEnd = seedSrc.indexOf('\nfunction validate(');
    const fnBody = seedSrc.slice(fnStart, fnEnd);
    assert.ok(
      !fnBody.includes('Promise.all(OFAC_SOURCES'),
      'seed must not fetch both OFAC XML files concurrently: combined parse can exceed 512MB heap limit',
    );
  });
});

// ---------------------------------------------------------------------------
// Seed: DEFAULT_RECENT_LIMIT must not exceed handler MAX_ITEMS_LIMIT
// ---------------------------------------------------------------------------
describe('sanctions seed: DEFAULT_RECENT_LIMIT vs MAX_ITEMS_LIMIT', () => {
  it('seed DEFAULT_RECENT_LIMIT does not exceed handler MAX_ITEMS_LIMIT (60)', () => {
    const match = seedSrc.match(/const DEFAULT_RECENT_LIMIT\s*=\s*(\d+)/);
    assert.ok(match, 'DEFAULT_RECENT_LIMIT must be defined in seed script');
    const seedLimit = Number(match[1]);
    const handlerMatch = handlerSrc.match(/const MAX_ITEMS_LIMIT\s*=\s*(\d+)/);
    assert.ok(handlerMatch, 'MAX_ITEMS_LIMIT must be defined in handler');
    const handlerLimit = Number(handlerMatch[1]);
    assert.ok(
      seedLimit <= handlerLimit,
      `DEFAULT_RECENT_LIMIT (${seedLimit}) must not exceed MAX_ITEMS_LIMIT (${handlerLimit}): entries above the handler limit are never served`,
    );
  });
});

describe('sanctions seed: production freshness contract', () => {
  function maxStaleMin(name) {
    const match = healthSrc.match(new RegExp(`${name}:\\s*\\{[^}]*maxStaleMin:\\s*(\\d+)`));
    assert.ok(match, `${name}.maxStaleMin must be declared`);
    return Number(match[1]);
  }

  it('co-produced pressure and entity keys alarm on the same two-missed-run boundary', () => {
    assert.equal(maxStaleMin('sanctionsPressure'), 720);
    assert.equal(maxStaleMin('sanctionsEntities'), 720);
    const seedHealthEntity = seedHealthSrc.match(/'sanctions:entities':\s*\{[^}]*intervalMin:\s*(\d+)/);
    assert.ok(seedHealthEntity, '/api/seed-health must register the sanctions entity companion');
    assert.equal(Number(seedHealthEntity[1]), 360,
      '/api/seed-health must use the same 6h producer cadence as sanctions pressure');
  });

  it('keeps data alive beyond both paired freshness alarms', () => {
    const ttlMatch = seedSrc.match(/const CACHE_TTL\s*=\s*(\d+)\s*\*\s*60\s*\*\s*60/);
    assert.ok(ttlMatch, 'sanctions CACHE_TTL must stay expressed in whole hours');
    const ttlMinutes = Number(ttlMatch[1]) * 60;

    assert.ok(ttlMinutes > maxStaleMin('sanctionsPressure'),
      'canonical pressure data must still exist when STALE_SEED first alarms');
    assert.ok(ttlMinutes > maxStaleMin('sanctionsEntities'),
      'entity data must still exist when STALE_SEED first alarms');
  });

  it('gives the serial recovery ladder a deadline above its two-source worst case', () => {
    function optionMs(name) {
      const match = seedSrc.match(new RegExp(`${name}:\\s*(\\d[\\d_]*)`));
      assert.ok(match, `${name} must be explicit for the OFAC recovery budget`);
      return Number(match[1].replaceAll('_', ''));
    }

    assert.match(seedSrc, /fetchPhaseTimeoutMs: FETCH_PHASE_TIMEOUT_MS,/);
    const fetchPhaseTimeoutMs = Number(seedSrc.match(/const FETCH_PHASE_TIMEOUT_MS = (\d[\d_]*);/)[1].replaceAll('_', ''));
    const lockTtlMs = optionMs('lockTtlMs');
    assert.ok(fetchPhaseTimeoutMs >= 7 * 60 * 1000,
      'the two serial OFAC source ladders need at least a seven-minute fetch budget');
    assert.ok(lockTtlMs > fetchPhaseTimeoutMs,
      'the lock must outlive the explicit fetch deadline during slow recovery');
  });
});

const REDIS_KEY = 'sanctions:pressure:v1';
const ENTERPRISE_KEY = 'wm-sanctions-contract-test';
const originalFetch = globalThis.fetch;
const originalEnv = Object.fromEntries([
  'UPSTASH_REDIS_REST_URL',
  'UPSTASH_REDIS_REST_TOKEN',
  'VERCEL_ENV',
  'WORLDMONITOR_VALID_KEYS',
].map((key) => [key, process.env[key]]));
const cacheStore = new Map();
let bootstrapPayload;
let listSanctionsPressure;

function entry(name = 'Kept OFAC designation') {
  return {
    id: 'SDN:9',
    name,
    entityType: 'SANCTIONS_ENTITY_TYPE_ENTITY',
    countryCodes: ['CA'],
    countryNames: ['Canada'],
    programs: ['SDN'],
    sourceLists: ['SDN'],
    effectiveAt: '1700000000000',
    isNew: false,
    note: '',
  };
}

function cachedPayload(overrides = {}) {
  return {
    entries: [entry()],
    countries: [],
    programs: [],
    fetchedAt: '1700000000000',
    datasetDate: '1699000000000',
    totalCount: 1,
    sdnCount: 1,
    consolidatedCount: 0,
    semaCount: 3,
    newEntryCount: 0,
    vesselCount: 0,
    aircraftCount: 0,
    ...overrides,
  };
}

before(async () => {
  process.env.UPSTASH_REDIS_REST_URL = 'https://stub-upstash.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'stub-token';
  process.env.VERCEL_ENV = 'production';
  process.env.WORLDMONITOR_VALID_KEYS = ENTERPRISE_KEY;

  mock.method(globalThis, 'fetch', async (url, init) => {
    const urlString = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
    const redisGet = urlString.match(/\/get\/([^/?#]+)$/);
    if (redisGet) {
      const key = decodeURIComponent(redisGet[1]);
      return new Response(JSON.stringify({
        result: cacheStore.has(key) ? JSON.stringify(cacheStore.get(key)) : null,
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (urlString.includes('/api/bootstrap?keys=sanctionsPressure')) {
      return new Response(JSON.stringify({ data: { sanctionsPressure: bootstrapPayload } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return originalFetch(url, init);
  });

  ({ listSanctionsPressure } = await import('../server/worldmonitor/sanctions/v1/list-sanctions-pressure.ts'));
});

beforeEach(() => {
  cacheStore.clear();
  bootstrapPayload = undefined;
});

after(() => {
  mock.restoreAll();
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value == null) delete process.env[key];
    else process.env[key] = value;
  }
  delete globalThis[FRONTEND_STATE_KEY];
});

function premiumContext() {
  const request = new Request('https://worldmonitor.test/api/sanctions/v1/list-sanctions-pressure', {
    headers: { 'X-WorldMonitor-Key': ENTERPRISE_KEY },
  });
  return { request, pathParams: {}, headers: {} };
}

describe('listSanctionsPressure typed SEMA behavior', () => {
  it('returns a healthy SEMA count without an error', async () => {
    cacheStore.set(REDIS_KEY, cachedPayload());
    const response = await listSanctionsPressure(premiumContext(), { maxItems: 25 });

    assert.equal(response.semaCount, 3);
    assert.equal(response.semaError, undefined);
    assert.equal(response.entries[0]?.name, 'Kept OFAC designation');
  });

  it('keeps OFAC visible and returns typed degradation when SEMA failed', async () => {
    cacheStore.set(REDIS_KEY, cachedPayload({ semaCount: 0, semaError: 'SEMA HTTP 503' }));
    const response = await listSanctionsPressure(premiumContext(), { maxItems: 25 });

    assert.equal(response.totalCount, 1);
    assert.equal(response.entries[0]?.sourceLists[0], 'SDN');
    assert.equal(response.semaCount, 0);
    assert.equal(response.semaError, 'SEMA HTTP 503');
  });

  it('normalizes an old cached payload to protobuf defaults', async () => {
    const oldPayload = cachedPayload();
    delete oldPayload.semaCount;
    cacheStore.set(REDIS_KEY, oldPayload);

    const response = await listSanctionsPressure(premiumContext(), { maxItems: 25 });
    assert.equal(response.semaCount, 0);
    assert.equal(response.semaError, undefined);
  });

  it('returns typed defaults for an empty cache', async () => {
    const empty = await listSanctionsPressure(premiumContext(), { maxItems: 25 });
    assert.equal(empty.semaCount, 0);
    assert.equal(empty.semaError, undefined);
  });

  it('moves the legacy XX row outside the country list without changing totals', async () => {
    const unknown = { countryCode: 'XX', countryName: 'Unknown', entryCount: 4, newEntryCount: 0, vesselCount: 3, aircraftCount: 1 };
    const russia = { countryCode: 'RU', countryName: 'Russia', entryCount: 2, newEntryCount: 0, vesselCount: 1, aircraftCount: 0 };
    cacheStore.set(REDIS_KEY, cachedPayload({ countries: [unknown, russia], totalCount: 6, vesselCount: 4, aircraftCount: 1 }));
    const response = await listSanctionsPressure(premiumContext(), { maxItems: 25 });
    assert.deepEqual(response.countries, [russia]);
    assert.deepEqual(response.unattributed, { entryCount: 4, vesselCount: 3, aircraftCount: 1 });
    assert.equal(response.totalCount, 6);
    assert.equal(response.vesselCount, 4);
    assert.equal(response.aircraftCount, 1);
  });

  it('serves vessel flag registries apart from countries, and none for older snapshots', async () => {
    const panama = { countryCode: 'PA', countryName: 'Panama', vesselCount: 276, newVesselCount: 2 };
    cacheStore.set(REDIS_KEY, cachedPayload({ flagRegistries: [panama] }));
    assert.deepEqual((await listSanctionsPressure(premiumContext(), { maxItems: 25 })).flagRegistries,
      [{ ...panama, aircraftCount: 0, newAircraftCount: 0 }]);
    cacheStore.set(REDIS_KEY, cachedPayload());
    assert.deepEqual((await listSanctionsPressure(premiumContext(), { maxItems: 25 })).flagRegistries, []);
  });

  // The same seed is served anonymously by /api/bootstrap, so the RPC is free
  // too: a Pro gate here only hid the data from API callers.
  it('serves anonymous callers the same payload as credentialed callers', async () => {
    cacheStore.set(REDIS_KEY, cachedPayload());
    const anonymousRequest = new Request('https://worldmonitor.test/api/sanctions/v1/list-sanctions-pressure');
    const anonymous = await listSanctionsPressure(
      { request: anonymousRequest, pathParams: {}, headers: {} },
      { maxItems: 25 },
    );
    assert.deepEqual(anonymous, await listSanctionsPressure(premiumContext(), { maxItems: 25 }));
    assert.equal(anonymous.entries.length, 1);
  });

  it('returns the unavailable sentinel for a published all-source expiry', async () => {
    cacheStore.set(REDIS_KEY, cachedPayload({ totalCount: 0, entries: [], semaCount: 0, semaError: 'SEMA_INGEST_FAILED' }));
    const response = await listSanctionsPressure(premiumContext(), { maxItems: 25 });
    assert.equal(response.totalCount, 0);
    assert.equal(response.fetchedAt, '0');
    assert.deepEqual(response.entries, []);
  });

  it('serializes both SEMA fields over the generated RPC route', async () => {
    cacheStore.set(REDIS_KEY, cachedPayload({
      semaCount: 0, semaError: 'SEMA parse failed',
      _state: { schemaVersion: 1, population: 'top-12-first-iso2-display-v1', comparison: { from: '1699000000000' } },
    }));
    const { createSanctionsServiceRoutes } = await import('../src/generated/server/worldmonitor/sanctions/v1/service_server.ts');
    const [route] = createSanctionsServiceRoutes({
      listSanctionsPressure,
      lookupSanctionEntity: async () => ({ results: [], total: 0, source: '' }),
    });
    const response = await route.handler(new Request(
      'https://worldmonitor.test/api/sanctions/v1/list-sanctions-pressure?max_items=25',
      { headers: { 'X-WorldMonitor-Key': ENTERPRISE_KEY } },
    ));
    const body = await response.json();

    assert.equal(body.semaCount, 0);
    assert.equal(body.semaError, 'SEMA parse failed');
    assert.equal(body.entries[0]?.sourceLists[0], 'SDN');
    assert.equal(Object.hasOwn(body, '_state'), false);
    assert.equal(Object.hasOwn(body, 'pressureMetadata'), false);
  });
});

const FRONTEND_STATE_KEY = '__wmSanctionsContractTestState';
let bundleSequence = 0;

async function loadSanctionsService(state) {
  globalThis[FRONTEND_STATE_KEY] = state;
  const stubs = new Map([
    ['utils-stub', `
      export function createCircuitBreaker() {
        return {
          async execute(fn, fallback, options) {
            try {
              const result = await fn();
              globalThis.${FRONTEND_STATE_KEY}.cacheable = options?.shouldCache?.(result);
              return result;
            } catch { return fallback; }
          },
          recordSuccess() {},
          clearCache() { globalThis.${FRONTEND_STATE_KEY}.cleared = true; },
        };
      }
    `],
    ['rpc-client-stub', `export function getRpcBaseUrl() { return 'https://worldmonitor.test'; }`],
    ['premium-fetch-stub', `export async function premiumFetch() { throw new Error('unused test stub'); }`],
    ['bootstrap-stub', `
      export function getHydratedData() {
        return structuredClone(globalThis.${FRONTEND_STATE_KEY}.hydrated);
      }
    `],
    ['panel-gating-stub', `
      export function hasPremiumAccess() { return globalThis.${FRONTEND_STATE_KEY}.premium; }
    `],
    ['runtime-stub', `export function toApiUrl(path) { return 'https://worldmonitor.test' + path; }`],
    ['generated-clients-stub', `
      export class SanctionsServiceClient {
        async listSanctionsPressure() {
          return structuredClone(globalThis.${FRONTEND_STATE_KEY}.rpcResponse);
        }
      }
    `],
  ]);
  const aliases = new Map([
    ['@/utils/circuit-breaker', 'utils-stub'],
    ['@/services/rpc-client', 'rpc-client-stub'],
    ['@/services/premium-fetch', 'premium-fetch-stub'],
    ['@/services/bootstrap', 'bootstrap-stub'],
    ['@/services/panel-gating', 'panel-gating-stub'],
    ['@/services/runtime', 'runtime-stub'],
    ['@/services/generated-rpc-clients', 'generated-clients-stub'],
  ]);
  const result = await build({
    entryPoints: [resolve(root, 'src/services/sanctions-pressure.ts')],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    write: false,
    plugins: [{
      name: 'sanctions-contract-test-stubs',
      setup(buildApi) {
        buildApi.onResolve({ filter: /.*/ }, (args) => {
          const target = aliases.get(args.path);
          return target ? { path: target, namespace: 'stub' } : null;
        });
        buildApi.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
          contents: stubs.get(args.path),
          loader: 'ts',
        }));
      },
    }],
  });
  const source = `${result.outputFiles[0].text}\n// test bundle ${bundleSequence++}`;
  return import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
}

describe('sanctions frontend normalization parity', () => {
  it('clears previous client data and refuses to cache the all-source expiry sentinel', async () => {
    cacheStore.set(REDIS_KEY, cachedPayload({ totalCount: 0, entries: [], semaCount: 0, semaError: 'SEMA_INGEST_FAILED' }));
    const rpcResponse = await listSanctionsPressure(premiumContext(), { maxItems: 25 });
    const state = { hydrated: undefined, premium: true, rpcResponse };
    const service = await loadSanctionsService(state);
    const result = await service.fetchSanctionsPressure();
    assert.equal(result.totalCount, 0);
    assert.deepEqual(result.entries, []);
    assert.equal(state.cleared, true);
    assert.equal(state.cacheable, false);
    assert.equal(service.getLatestSanctionsPressure(), result);
  });

  it('normalizes old hydrated cache data to absent-error defaults', async () => {
    const oldPayload = cachedPayload();
    delete oldPayload.semaCount;
    const service = await loadSanctionsService({
      hydrated: oldPayload,
      premium: true,
      rpcResponse: undefined,
    });

    const result = await service.fetchSanctionsPressure();
    assert.equal(result.semaCount, 0);
    assert.equal(result.semaError, null);
    assert.equal(result.entries[0]?.name, 'Kept OFAC designation');
  });

  it('normalizes bootstrap and RPC SEMA failure payloads identically', async () => {
    const payload = cachedPayload({ semaCount: 0, semaError: 'SEMA unavailable' });
    bootstrapPayload = payload;
    const bootstrapService = await loadSanctionsService({
      hydrated: undefined,
      premium: false,
      rpcResponse: undefined,
    });
    const rpcService = await loadSanctionsService({
      hydrated: undefined,
      premium: true,
      rpcResponse: payload,
    });

    const bootstrapResult = await bootstrapService.fetchSanctionsPressure();
    const rpcResult = await rpcService.fetchSanctionsPressure();
    assert.deepEqual(bootstrapResult, rpcResult);
    assert.equal(rpcResult.semaCount, 0);
    assert.equal(rpcResult.semaError, 'SEMA unavailable');
    assert.equal(rpcResult.entries[0]?.sourceLists[0], 'SDN');
  });
});

it('lists vessel flag registries in their own section, not under countries', async () => {
  const stubs = new Map([
    ['./Panel', 'export class Panel { showLoading() {} setCount() {} setSafeContent(value) { this.rendered = value; } }'],
    ['@/services/i18n', 'export function getLocale() { return "en-US"; } export function t(key) { return key; }'],
  ]);
  const result = await build({
    entryPoints: [resolve(root, 'src/components/SanctionsPressurePanel.ts')],
    bundle: true, format: 'esm', platform: 'browser', target: 'es2022', write: false,
    plugins: [{ name: 'sanctions-panel-host', setup(api) {
      api.onResolve({ filter: /.*/ }, args => stubs.has(args.path) ? { path: args.path, namespace: 'stub' } : null);
      api.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({ contents: stubs.get(args.path), loader: 'ts' }));
    } }],
  });
  const { SanctionsPressurePanel } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
  const panel = new SanctionsPressurePanel();
  const base = {
    totalCount: 3, newEntryCount: 0, semaCount: 0, semaError: null, vesselCount: 2, aircraftCount: 0,
    fetchedAt: new Date(0), datasetDate: null, entries: [], programs: [],
    countries: [{ countryCode: 'RU', countryName: 'Russia', entryCount: 1, newEntryCount: 0, vesselCount: 0, aircraftCount: 0 }],
  };
  panel.setData({ ...base, regulationTargets: [
    { countryCode: 'BY', countryName: 'Belarus', entryCount: 500, newEntryCount: 2, vesselCount: 0, aircraftCount: 0 },
  ], flagRegistries: [
    { countryCode: 'PA', countryName: 'Panama', vesselCount: 2, newVesselCount: 0, aircraftCount: 0, newAircraftCount: 0 },
    { countryCode: 'AW', countryName: 'Aruba', vesselCount: 0, newVesselCount: 0, aircraftCount: 1, newAircraftCount: 1 },
  ] });
  const html = String(panel.rendered);
  const countries = html.indexOf('components.sanctionsPressure.sections.countries');
  const registries = html.indexOf('components.sanctionsPressure.sections.flagRegistries');
  assert.ok(countries >= 0 && registries > countries, 'registries render as a section after countries');
  assert.doesNotMatch(html.slice(countries, registries), /Panama/);
  assert.match(html.slice(registries), /Panama[\s\S]*🚢 2/);
  assert.match(html.slice(registries), /Aruba[\s\S]*pills\.newCount[\s\S]*✈ 1/, 'aircraft registries render beside vessel flags');
  const targets = html.indexOf('components.sanctionsPressure.sections.regulationTargets');
  assert.ok(targets > registries);
  assert.doesNotMatch(html.slice(countries, targets), /Belarus/);
  assert.match(html.slice(targets), /targetExplanation[\s\S]*Belarus/);

  panel.setData({ ...base, flagRegistries: [] });
  assert.doesNotMatch(String(panel.rendered), /sections\.flagRegistries/, 'older snapshots without registries hide the section');
  assert.doesNotMatch(String(panel.rendered), /sections\.regulationTargets/, 'older snapshots hide missing targets');
});

it('renders zero-record sanctions data as unavailable', async () => {
  const unavailable = JSON.parse(readFileSync('src/locales/en.json', 'utf8')).components.sanctionsPressure.unavailable;
  globalThis[FRONTEND_STATE_KEY] = { unavailable };
  const stubs = new Map([
    ['./Panel', 'export class Panel { showLoading() {} setCount() {} setSafeContent(value) { this.rendered = value; } }'],
    ['@/services/i18n', `export function getLocale() { return 'en-US'; } export function t(key) { return key === 'components.sanctionsPressure.unavailable' ? globalThis.${FRONTEND_STATE_KEY}.unavailable : key; }`],
  ]);
  const result = await build({
    entryPoints: [resolve(root, 'src/components/SanctionsPressurePanel.ts')],
    bundle: true, format: 'esm', platform: 'browser', target: 'es2022', write: false,
    plugins: [{ name: 'sanctions-panel-host', setup(api) {
      api.onResolve({ filter: /.*/ }, args => stubs.has(args.path) ? { path: args.path, namespace: 'stub' } : null);
      api.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({ contents: stubs.get(args.path), loader: 'ts' }));
    } }],
  });
  const { SanctionsPressurePanel } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
  const panel = new SanctionsPressurePanel();
  panel.setData({ totalCount: 0, entries: [], countries: [], programs: [] });
  assert.equal(String(panel.rendered), `<div class="economic-empty">${unavailable}</div>`);
  assert.match(unavailable, /unavailable/i);
});

it('renders issuing authority badges and filters designations by authority', async () => {
  const listeners = [];
  const stubs = new Map([
    ['./Panel', `export class Panel {
      constructor() { this.content = { addEventListener: (_type, fn) => globalThis.__sanctionsPanelListeners.push(fn) }; }
      showLoading() {} setCount() {} setSafeContent(value) { this.rendered = value; }
    }`],
    ['@/services/i18n', 'export function getLocale() { return "en-US"; } export function t(key) { return key; }'],
  ]);
  globalThis.__sanctionsPanelListeners = listeners;
  const result = await build({
    entryPoints: [resolve(root, 'src/components/SanctionsPressurePanel.ts')],
    bundle: true, format: 'esm', platform: 'browser', target: 'es2022', write: false,
    plugins: [{ name: 'sanctions-panel-auth', setup(api) {
      api.onResolve({ filter: /.*/ }, args => stubs.has(args.path) ? { path: args.path, namespace: 'stub' } : null);
      api.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({ contents: stubs.get(args.path), loader: 'ts' }));
    } }],
  });
  const { SanctionsPressurePanel } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
  const panel = new SanctionsPressurePanel();
  panel.setData({
    totalCount: 2, newEntryCount: 1, semaCount: 0, semaError: null, vesselCount: 0, aircraftCount: 0,
    fetchedAt: new Date(0), datasetDate: null, countries: [], flagRegistries: [], regulationTargets: [], programs: [],
    entries: [
      { id: 'eu-fsf:1', name: 'EU Target Co', entityType: 'entity', countryCodes: ['RU'], countryNames: ['Russia'], programs: ['EU-RUS'], sourceLists: ['eu-fsf'], authorities: ['EU'], effectiveAt: null, isNew: true, note: '' },
      { id: 'uk-fcdo:2', name: 'UK Target Co', entityType: 'entity', countryCodes: ['IR'], countryNames: ['Iran'], programs: ['UK-IRAN'], sourceLists: ['uk-fcdo'], authorities: ['UK'], effectiveAt: null, isNew: false, note: '' },
    ],
  });
  const allHtml = String(panel.rendered);
  assert.match(allHtml, /sanctions-pill-authority">EU<\/span>/);
  assert.match(allHtml, /sanctions-pill-authority">UK<\/span>/);
  assert.match(allHtml, /EU Target Co/);
  assert.match(allHtml, /UK Target Co/);

  listeners[0]({ target: { closest: () => ({ dataset: { sanctionsAuthority: 'EU' } }) } });
  const euHtml = String(panel.rendered);
  assert.match(euHtml, /EU Target Co/);
  assert.doesNotMatch(euHtml, /UK Target Co/);
});
