import { listWorldBankIndicators } from '../server/worldmonitor/economic/v1/list-world-bank-indicators';
import { listCryptoQuotes } from '../server/worldmonitor/market/v1/list-crypto-quotes';
import { getPhysicalPremiums } from '../server/worldmonitor/market/v1/get-physical-premiums';
import { createInfrastructureServiceRoutes } from '../src/generated/server/worldmonitor/infrastructure/v1/service_server';
import { listInternetOutages } from '../server/worldmonitor/infrastructure/v1/list-internet-outages';
import { listClimateAnomalies } from '../server/worldmonitor/climate/v1/list-climate-anomalies';
import { createCyberServiceRoutes } from '../src/generated/server/worldmonitor/cyber/v1/service_server';
import { listCyberThreats } from '../server/worldmonitor/cyber/v1/list-cyber-threats';
import { getSectorSummary } from '../server/worldmonitor/market/v1/get-sector-summary';
import { createUnrestServiceRoutes } from '../src/generated/server/worldmonitor/unrest/v1/service_server';
import { listUnrestEvents } from '../server/worldmonitor/unrest/v1/list-unrest-events';
import { createSeismologyServiceRoutes } from '../src/generated/server/worldmonitor/seismology/v1/service_server';
import { listEarthquakes } from '../server/worldmonitor/seismology/v1/list-earthquakes';
import { listSecurityAdvisories } from '../server/worldmonitor/intelligence/v1/list-security-advisories';
import { listSatellites } from '../server/worldmonitor/intelligence/v1/list-satellites';
import { listCrossSourceSignals } from '../server/worldmonitor/intelligence/v1/list-cross-source-signals';
import { getSocialVelocity } from '../server/worldmonitor/intelligence/v1/get-social-velocity';
import { createConflictServiceRoutes } from '../src/generated/server/worldmonitor/conflict/v1/service_server';
import { getHumanitarianSummary } from '../server/worldmonitor/conflict/v1/get-humanitarian-summary';
import { getBlsSeries } from '../server/worldmonitor/economic/v1/get-bls-series';
import assert from 'node:assert/strict';
import { after, before, beforeEach, it } from 'node:test';
import { createDomainGateway, serverOptions } from '../server/gateway';
import { createRedisFetch } from './helpers/fake-upstash-redis.mts';
import { issueSessionToken } from '../api/_session.js';
import { createMarketServiceRoutes } from '../src/generated/server/worldmonitor/market/v1/service_server';
import { createClimateServiceRoutes } from '../src/generated/server/worldmonitor/climate/v1/service_server';
import { createEconomicServiceRoutes } from '../src/generated/server/worldmonitor/economic/v1/service_server';
import { createIntelligenceServiceRoutes } from '../src/generated/server/worldmonitor/intelligence/v1/service_server';
import { listCryptoSectors } from '../server/worldmonitor/market/v1/list-crypto-sectors';
import { listEtfFlows } from '../server/worldmonitor/market/v1/list-etf-flows';
import { listGulfQuotes } from '../server/worldmonitor/market/v1/list-gulf-quotes';
import { listAirQualityData } from '../server/worldmonitor/climate/v1/list-air-quality-data';
import { getOilInventories } from '../server/worldmonitor/economic/v1/get-oil-inventories';
import { getPizzintStatus } from '../server/worldmonitor/intelligence/v1/get-pizzint-status';

const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;
const cache = new Map<string, unknown>();
let mode: 'hit' | 'miss' | 'http-error' | 'timeout' | 'malformed' | 'command-error' = 'miss';
let token: string;
let providerPayload: unknown;
let writes = 0;
const gateway = createDomainGateway([
  ...createInfrastructureServiceRoutes({ listInternetOutages } as never, serverOptions),
  ...createCyberServiceRoutes({ listCyberThreats } as never, serverOptions),
  ...createUnrestServiceRoutes({ listUnrestEvents } as never, serverOptions),
  ...createSeismologyServiceRoutes({ listEarthquakes } as never, serverOptions),
  ...createConflictServiceRoutes({ getHumanitarianSummary } as never, serverOptions),
  ...createMarketServiceRoutes({ listCryptoQuotes, getPhysicalPremiums, getSectorSummary, listCryptoSectors, listEtfFlows, listGulfQuotes } as never, serverOptions),
  ...createClimateServiceRoutes({ listClimateAnomalies, listAirQualityData } as never, serverOptions),
  ...createEconomicServiceRoutes({ listWorldBankIndicators, getBlsSeries, getOilInventories } as never, serverOptions),
  ...createIntelligenceServiceRoutes({ getSocialVelocity, listCrossSourceSignals, listSatellites, listSecurityAdvisories, getPizzintStatus } as never, serverOptions),
]);

before(async () => {
  process.env.WM_SESSION_SECRET = 'synthetic-cache-session-secret-at-least-32-characters';
  token = (await issueSessionToken()).token;
});
beforeEach(() => {
  cache.clear();
  writes = 0;
  providerPayload = undefined;
  mode = 'miss';
  delete process.env.LOCAL_API_MODE;
  process.env.VERCEL_ENV = 'production';
  process.env.UPSTASH_REDIS_REST_URL = 'https://cache-redis.invalid';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'synthetic';
  const { fetchImpl } = createRedisFetch({});
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.origin === 'https://api.worldbank.org') return providerPayload === undefined ? new Response('', { status: 503 }) : Response.json(providerPayload);
    assert.equal(url.origin, 'https://cache-redis.invalid');
    if (url.pathname.startsWith('/set/') || (url.pathname === '/' && typeof init?.body === 'string' && JSON.parse(init.body)[0] === 'SET')) writes++;
    if (!url.pathname.startsWith('/get/')) return fetchImpl(input, init);
    if (mode === 'command-error') return Response.json({ error: 'ERR fixture' });
    if (mode === 'http-error') return new Response('', { status: 503 });
    if (mode === 'timeout') throw new DOMException('Fixture timeout', 'TimeoutError');
    const key = decodeURIComponent(url.pathname.slice(5));
    return Response.json({ result: mode === 'malformed' ? '{invalid' : mode === 'hit' && cache.has(key) ? JSON.stringify(cache.get(key)) : null });
  };
});
after(() => {
  globalThis.fetch = originalFetch;
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
});

function request(path: string) {
  return gateway(new Request(`https://worldmonitor.app/api/${path}`, {
    headers: { Origin: 'https://worldmonitor.app', 'X-WorldMonitor-Key': token },
  }));
}
function assertNoStore(response: Response) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(response.headers.get('CDN-Cache-Control'), null);
  assert.equal(response.headers.get('Vercel-CDN-Cache-Control'), null);
}
const cases = [
  { path: 'market/v1/list-crypto-sectors', key: 'market:crypto-sectors:v1', payload: { sectors: [{ id: 'ai', name: 'AI', change: 1 }] }, field: 'sectors' },
  { path: 'market/v1/list-etf-flows', key: 'market:etf-flows:v1', payload: { etfs: [], timestamp: '2026-09-01T00:00:00Z', rateLimited: false }, field: 'etfs' },
  { path: 'market/v1/list-gulf-quotes', key: 'market:gulf-quotes:v1', payload: { quotes: [], rateLimited: false }, field: 'quotes' },
  { path: 'climate/v1/list-air-quality-data', key: 'climate:air-quality:v1', payload: { stations: [], fetchedAt: 123 }, field: 'stations' },
  { path: 'economic/v1/get-oil-inventories', key: 'economic:crude-inventories:v1', payload: { weeks: [{ period: '2026-09-01', stocksMb: 440 }] }, field: 'crudeWeeks' },
  { path: 'intelligence/v1/get-pizzint-status', key: 'intelligence:pizzint:seed:v1', payload: { pizzint: { locations: [], defconLevel: 5 }, tensionPairs: [] }, field: 'tensionPairs' },
];
for (const entry of cases) {
  for (const failure of ['miss', 'http-error', 'timeout', 'malformed'] as const) {
    if (entry.path.includes('pizzint') && failure === 'miss') continue;
    it(`${entry.path} keeps ${failure} out of HTTP caches and recovers on the next request`, async () => {
      mode = failure;
      const response = await request(entry.path);
      assertNoStore(response);
      const body = await response.json();
      assert.deepEqual(body[entry.field], []);
      if (entry.path.includes('etf')) assert.equal(body.timestamp, '');
      if (entry.path.includes('oil-inventories')) assert.equal(body.updatedAt, '');
      mode = 'hit';
      cache.set(entry.key, entry.payload);
      const recovered = await request(entry.path);
      assert.equal(recovered.status, 200);
      assert.match(recovered.headers.get('Cache-Control') ?? '', /^private, max-age=300(?:,|$)/);
      const recoveredBody = await recovered.json();
      if (entry.field === 'crudeWeeks') assert.equal(recoveredBody.crudeWeeks[0].stocksMb, 440);
      else if (entry.field === 'tensionPairs') assert.equal(recoveredBody.pizzint.defconLevel, 5);
      else assert.deepEqual(recoveredBody[entry.field], entry.payload[entry.field]);
    });
  }
}
it('preserves a genuine PizzINT miss as a cacheable empty response', async () => {
  const response = await request('intelligence/v1/get-pizzint-status');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('Cache-Control') ?? '', /^private, max-age=300(?:,|$)/);
  assert.deepEqual(await response.json(), { tensionPairs: [] });
});
it('serves a reading the relay kept as stale with its stale marker and real updatedAt', async () => {
  mode = 'hit';
  const updatedAt = Date.now() - 6 * 60 * 60_000;
  const pizzint = { defconLevel: 4, locationsMonitored: 6, locationsOpen: 2, updatedAt, dataFreshness: 'DATA_FRESHNESS_STALE', locations: [] };
  cache.set('intelligence:pizzint:seed:v1', {
    _seed: { fetchedAt: updatedAt, recordCount: 2, sourceVersion: 'besttime-live', schemaVersion: 1, state: 'OK' },
    data: { pizzint, tensionPairs: [] },
  });
  const body = await (await request('intelligence/v1/get-pizzint-status')).json();
  assert.equal(body.pizzint.dataFreshness, 'DATA_FRESHNESS_STALE');
  assert.equal(Number(body.pizzint.updatedAt), updatedAt);
});
it('never serves legacy PizzINT tension scores as World Monitor scores', async () => {
  mode = 'hit';
  const payload = { pizzint: { locations: [], defconLevel: 5 }, tensionPairs: [{ pair: 'usa_china' }] };
  cache.set('intelligence:pizzint:seed:v1', payload);
  assert.deepEqual((await (await request('intelligence/v1/get-pizzint-status?include_gdelt=true')).json()).tensionPairs, []);
  assert.deepEqual((await (await request('intelligence/v1/get-pizzint-status?include_gdelt=false')).json()).tensionPairs, []);
});
for (const entry of cases.filter(entry => !entry.path.includes('pizzint'))) {
  it(`${entry.path} does not cache a missing Redis configuration`, async () => {
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    assertNoStore(await request(entry.path));
  });
}
for (const entry of cases.filter(entry => entry.path.startsWith('market/') || entry.path.startsWith('climate/'))) {
  it(`${entry.path} rejects a seed without its collection`, async () => {
    mode = 'hit';
    cache.set(entry.key, {});
    assertNoStore(await request(entry.path));
  });
}
it('preserves a valid empty crypto sector collection', async () => {
  mode = 'hit';
  cache.set('market:crypto-sectors:v1', { sectors: [] });
  const response = await request('market/v1/list-crypto-sectors');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('Cache-Control') ?? '', /^private, max-age=300(?:,|$)/);
  assert.deepEqual(await response.json(), { sectors: [] });
});

it('keeps a partial oil snapshot over a failed section read out of HTTP caches', async () => {
  // One errored section (SPR 503) with the other keys hitting must not look
  // like "SPR does not exist": the partial body carries a fresh updatedAt but
  // must be no-store so the slow-tier cache cannot persist the partial lie.
  const key = 'economic:crude-inventories:v1';
  cache.set(key, { weeks: [{ period: '2026-09-01', stocksMb: 440 }] });
  const sprUrl = 'https://cache-redis.invalid/get/economic%3Aspr%3Av1';
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: unknown) => {
    if (String(input) === sprUrl) return new Response('', { status: 503 });
    return (realFetch as typeof fetch)(input as never, init as never);
  }) as typeof fetch;
  try {
    mode = 'hit';
    const partial = await request('economic/v1/get-oil-inventories');
    assertNoStore(partial);
    const partialBody = await partial.json();
    assert.equal(partialBody.crudeWeeks[0].stocksMb, 440);
    assert.equal(partialBody.spr, undefined);
    // The absent section is UNKNOWN, not empty, so the snapshot must not claim
    // an as-of-now freshness the failed read cannot support. The no-store
    // header stops HTTP caches; blanking updatedAt is what tells the caller,
    // matching the two sibling failure branches in the same handler.
    assert.equal(partialBody.updatedAt, '', 'a partial snapshot must not claim a fresh timestamp');
  } finally {
    globalThis.fetch = realFetch;
  }
});

it('keeps an oil mapping exception out of HTTP caches without a fresh timestamp', async () => {
  mode = 'hit';
  cache.set('economic:crude-inventories:v1', { weeks: [null] });
  const response = await request('economic/v1/get-oil-inventories');
  assertNoStore(response);
  assert.deepEqual(await response.json(), { crudeWeeks: [], natGasWeeks: [], updatedAt: '' });
});

const requiredCases = [
  ['conflict/v1/get-humanitarian-summary?country_code=US', 'conflict:humanitarian:v1:US', { summary: { countryCode: 'US' } }, 'summary'],
  ['intelligence/v1/get-social-velocity', 'intelligence:social:reddit:v1', { posts: [], fetchedAt: 123 }, 'posts'],
  ['intelligence/v1/list-cross-source-signals', 'intelligence:cross-source-signals:v1', { signals: [] }, 'signals'],
  ['intelligence/v1/list-satellites', 'intelligence:satellites:tle:v1', { satellites: [] }, 'satellites'],
  ['intelligence/v1/list-security-advisories', 'intelligence:advisories:v1', { advisories: [], byCountry: {} }, 'advisories'],
  ['seismology/v1/list-earthquakes', 'seismology:earthquakes:v1', { earthquakes: [] }, 'earthquakes'],
  ['unrest/v1/list-unrest-events', 'unrest:events:v1', { events: [] }, 'events'],
  ['market/v1/get-sector-summary', 'market:sectors:v2', { sectors: [] }, 'sectors'],
  ['cyber/v1/list-cyber-threats', 'cyber:threats:v2', { threats: [] }, 'threats'],
  ['climate/v1/list-climate-anomalies', 'climate:anomalies:v2', { anomalies: [] }, 'anomalies'],
  ['infrastructure/v1/list-internet-outages', 'infra:outages:v1', { outages: [] }, 'outages'],
] as const;
function itRejectsRequiredSeedFailures(path: string, key: string, payload: unknown, assertRecovered: (body: unknown) => void) {
  for (const failure of ['miss', 'http-error', 'timeout', 'malformed', 'command-error', 'shape'] as const) {
    it(`${path} required seed rejects ${failure} and recovers with a healthy observation`, async () => {
      mode = failure === 'shape' ? 'hit' : failure;
      if (failure === 'shape') cache.set(key, {});
      const failed = await request(path);
      assert.equal(failed.status, 503);
      assert.equal(failed.headers.get('Cache-Control'), 'no-store');
      assert.equal(failed.headers.get('CDN-Cache-Control'), null);
      assert.equal(failed.headers.get('Vercel-CDN-Cache-Control'), null);
      mode = 'hit';
      cache.set(key, payload);
      const recovered = await request(path);
      assert.equal(recovered.status, 200);
      assert.notEqual(recovered.headers.get('Cache-Control'), 'no-store');
      assertRecovered(await recovered.json());
    });
  }
}
for (const [path, key, payload, field] of requiredCases) {
  itRejectsRequiredSeedFailures(path, key, payload, body => assert.deepEqual((body as Record<string, unknown>)[field], payload[field]));
}

it('list-security-advisories shares one public body for 15 minutes, 30 while the origin fails, and keeps the session read private', async () => {
  const path = 'intelligence/v1/list-security-advisories';
  const send = (search: string, headers: Record<string, string>) => gateway(new Request(`https://api.worldmonitor.app/api/${path}${search}`, { headers }));
  const browser = { Origin: 'https://www.worldmonitor.app' };
  mode = 'hit';
  cache.set('intelligence:advisories:v1', { advisories: [], byCountry: {} });

  const session = await send('', { ...browser, 'X-WorldMonitor-Key': token });
  const shared = await send('?public=1', browser);
  assert.equal(session.status, 200);
  assert.equal(shared.status, 200);
  assert.equal(await shared.text(), await session.text());
  assert.match(session.headers.get('Cache-Control') ?? '', /^private, /);
  assert.equal(session.headers.get('CDN-Cache-Control'), null);

  // The seed is hourly, so a shared copy must stay short-lived. The two stale
  // windows both start when the copy expires, so they overlap.
  const maxAge = (header: string | null, staleWindow: 'stale-while-revalidate' | 'stale-if-error') => ['s-maxage', staleWindow]
    .reduce((sum, name) => sum + Number(new RegExp(`${name}=(\\d+)`).exec(header ?? '')?.[1] ?? NaN), 0);
  // The /tools/travel-advisory-map/ middleware sends no Origin and has only Cache-Control.
  const middleware = await send('?public=1', {});
  assert.equal(middleware.headers.get('CDN-Cache-Control'), null);
  for (const header of [shared.headers.get('CDN-Cache-Control'), middleware.headers.get('Cache-Control')]) {
    assert.ok(maxAge(header, 'stale-while-revalidate') <= 900, `healthy origin: ${header}`);
    assert.ok(maxAge(header, 'stale-if-error') <= 1800, `failing origin: ${header}`);
  }

  assert.equal((await send('', browser)).status, 401);
  assert.equal((await send('?public=1&country=MX', browser)).status, 401);

  mode = 'miss';
  const failed = await send('?public=1', browser);
  assert.equal(failed.status, 503);
  assert.equal(failed.headers.get('Cache-Control'), 'no-store');
  assert.equal(failed.headers.get('CDN-Cache-Control'), null);
});

// #8424: get-bls-series reads the canonical key api/health.js vouches for. The
// per-series keys it used to read were overwritten by their own seed-meta record
// on every run from 2026-03-23, and health never looked at them.
const BLS_CANONICAL_KEY = 'bls:series:v1';
function blsObservation(month: number) {
  return { year: '2026', period: `M${String(month).padStart(2, '0')}`, periodName: `month-${month}`, value: String(month) };
}
function blsSeed() {
  return {
    series: [
      { seriesId: 'USPRIV', title: 'Total Private Nonfarm Payrolls', units: 'Thousands of Persons', observations: [6, 7, 8].map(blsObservation) },
      { seriesId: 'ECIALLCIV', title: 'Employment Cost Index - All Civilian Workers', units: 'Index (Dec 2005=100)', observations: [6].map(blsObservation) },
    ],
    fetchedAt: '2026-09-20T08:00:00.000Z',
  };
}
it('get-bls-series serves the requested series from the canonical seed, sliced to limit', async () => {
  mode = 'hit';
  cache.set(BLS_CANONICAL_KEY, blsSeed());
  const response = await request('economic/v1/get-bls-series?series_id=USPRIV&limit=2');
  assert.equal(response.status, 200);
  assert.notEqual(response.headers.get('Cache-Control'), 'no-store');
  const body = await response.json();
  assert.equal(body.series.seriesId, 'USPRIV');
  assert.equal(body.series.title, 'Total Private Nonfarm Payrolls');
  assert.deepEqual(body.series.observations, [7, 8].map(blsObservation));
});
it('get-bls-series unwraps the runSeed contract envelope the seeder writes', async () => {
  mode = 'hit';
  cache.set(BLS_CANONICAL_KEY, { _seed: { fetchedAt: 1, recordCount: 2, sourceVersion: 'fred-v1', schemaVersion: 1, state: 'ok' }, data: blsSeed() });
  const response = await request('economic/v1/get-bls-series?series_id=ECIALLCIV');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).series.seriesId, 'ECIALLCIV');
});
it('get-bls-series never consults the legacy per-series key', async () => {
  mode = 'hit';
  // What production Redis held under bls:series:USPRIV until #8424: the heartbeat, not the series.
  cache.set('bls:series:USPRIV', { fetchedAt: 1, recordCount: 1 });
  const failed = await request('economic/v1/get-bls-series?series_id=USPRIV');
  assert.equal(failed.status, 503);
  assert.equal(failed.headers.get('Cache-Control'), 'no-store');
  // A healthy legacy key is not a fallback either: one key, the one health watches.
  cache.set('bls:series:USPRIV', { series: blsSeed().series[0] });
  assert.equal((await request('economic/v1/get-bls-series?series_id=USPRIV')).status, 503);
});
it('get-bls-series treats a known series missing from a valid canonical seed as unavailable', async () => {
  mode = 'hit';
  const seed = blsSeed();
  cache.set(BLS_CANONICAL_KEY, { ...seed, series: seed.series.filter(s => s.seriesId === 'ECIALLCIV') });
  const failed = await request('economic/v1/get-bls-series?series_id=USPRIV');
  assert.equal(failed.status, 503);
  assert.equal(failed.headers.get('Cache-Control'), 'no-store');
  // The 503 names the missing series, not the healthy canonical key.
  await assert.rejects(
    getBlsSeries({} as never, { seriesId: 'USPRIV', limit: 0 }),
    (err: unknown) => err instanceof Error && /bls:series:v1 series USPRIV/.test(err.message),
  );
});
// A malformed entry is unavailable, not servable. The seeder's validate()
// refuses to publish a series without observations, and every entry it does
// publish carries seriesId/title/units, so anything narrower than that shape
// is a broken seed — serving it would answer 200 with a response missing
// fields the proto marks required.
const blsMalformedEntries: Array<readonly [string, Record<string, unknown>]> = [
  ['missing title and units', { seriesId: 'USPRIV', observations: [6].map(blsObservation) }],
  ['a non-string title', { seriesId: 'USPRIV', title: 42, units: 'Thousands of Persons', observations: [6].map(blsObservation) }],
  ['a non-string units', { seriesId: 'USPRIV', title: 'Total Private Nonfarm Payrolls', units: null, observations: [6].map(blsObservation) }],
  ['zero observations', { seriesId: 'USPRIV', title: 'Total Private Nonfarm Payrolls', units: 'Thousands of Persons', observations: [] }],
];
for (const [label, entry] of blsMalformedEntries) {
  it(`get-bls-series treats a known series with ${label} as unavailable`, async () => {
    mode = 'hit';
    const seed = blsSeed();
    cache.set(BLS_CANONICAL_KEY, { ...seed, series: [entry, ...seed.series.filter(s => s.seriesId !== 'USPRIV')] });
    const failed = await request('economic/v1/get-bls-series?series_id=USPRIV');
    assert.equal(failed.status, 503);
    assert.equal(failed.headers.get('Cache-Control'), 'no-store');
    // The sibling series in the same envelope still serves.
    const sibling = await request('economic/v1/get-bls-series?series_id=ECIALLCIV');
    assert.equal(sibling.status, 200);
    assert.equal((await sibling.json()).series.seriesId, 'ECIALLCIV');
  });
}
itRejectsRequiredSeedFailures(
  'economic/v1/get-bls-series?series_id=USPRIV',
  BLS_CANONICAL_KEY,
  blsSeed(),
  body => assert.equal((body as { series?: { seriesId?: string } }).series?.seriesId, 'USPRIV'),
);
it('cyber proto default page size returns the default page, not one threat', async () => {
  mode = 'hit';
  cache.set('cyber:threats:v2', { threats: Array.from({ length: 3 }, (_, i) => ({
    id: String(i), indicator: `192.0.2.${i + 1}`, type: 'CYBER_THREAT_TYPE_C2_SERVER',
    source: 'CYBER_THREAT_SOURCE_FEODO', indicatorType: 'CYBER_THREAT_INDICATOR_TYPE_IP',
    severity: 'CRITICALITY_LEVEL_HIGH', tags: [], firstSeenAt: 0, lastSeenAt: 0,
  })) });
  const response = await request('cyber/v1/list-cyber-threats');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).threats.length, 3);
});

it('World Bank failure is 503 without cache writes and a zero-record provider response recovers', async () => {
  const path = 'economic/v1/list-world-bank-indicators?indicator_code=SP.POP.TOTL&country_code=US';
  const failed = await request(path);
  assert.equal(failed.status, 503);
  assert.equal(failed.headers.get('Cache-Control'), 'no-store');
  assert.equal(writes, 0);
  providerPayload = [{ total: 0 }, null];
  const recovered = await request(path);
  assert.equal(recovered.status, 200);
  assert.deepEqual((await recovered.json()).data, []);
});
it('World Bank serves a seeded all snapshot when the live provider is 503', async () => {
  const currentYear = new Date().getFullYear();
  mode = 'hit';
  cache.set(`economic:worldbank:v2:SP.POP.TOTL:all:5:${currentYear}`, {
    data: [{
      countryCode: 'USA',
      countryName: 'United States',
      indicatorCode: 'SP.POP.TOTL',
      indicatorName: 'Population',
      year: currentYear - 1,
      value: 1,
    }],
  });
  const response = await request('economic/v1/list-world-bank-indicators?indicator_code=SP.POP.TOTL&country_code=US');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).data[0].countryCode, 'USA');
  assert.equal(writes, 0);
});
it('default crypto missing seed is degraded and no-store', async () => {
  const response = await request('market/v1/list-crypto-quotes');
  assertNoStore(response);
  assert.equal((await response.json()).provider, 'degraded');
});
it('physical premiums Redis error is 503 and no-store', async () => {
  mode = 'http-error';
  process.env.WORLDMONITOR_VALID_KEYS = 'cache-contract-test-key';
  const response = await gateway(new Request('https://worldmonitor.app/api/market/v1/get-physical-premiums?_debug=1', { headers: { Origin: 'https://worldmonitor.app', 'X-WorldMonitor-Key': 'cache-contract-test-key' } }));
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
});

it('default crypto preserves an explicitly empty seed as healthy', async () => {
  mode = 'hit';
  cache.set('market:crypto:v1', { quotes: [] });
  const response = await request('market/v1/list-crypto-quotes');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).provider, 'seed');
  assert.notEqual(response.headers.get('Cache-Control'), 'no-store');
});

for (const [path] of requiredCases) {
  it(`${path} required seed rejects missing Redis credentials`, async () => {
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    const response = await request(path);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
  });
}
for (const payload of [{}, [{ total: null }, null], [{ total: 1 }, {}]]) {
  it(`World Bank rejects malformed provider data ${JSON.stringify(payload)} without caching`, async () => {
    providerPayload = payload;
    const response = await request('economic/v1/list-world-bank-indicators?indicator_code=SP.POP.TOTL&country_code=GB');
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(writes, 0);
  });
}

it('serves bounded dyad scores independently of a missing pizza payload', async () => {
  mode = 'hit';
  const pair = { id: 'usa_russia', countries: ['US', 'RU'], label: 'US–Russia', score: 50,
    trend: 'TREND_DIRECTION_STABLE', changePercent: 0, region: 'global' };
  cache.set('gdelt:bulk:dyad-tension:v1', { updatedAt: Date.now(), tensionPairs: [pair, { ...pair, score: 101 }] });
  const response = await request('intelligence/v1/get-pizzint-status?include_gdelt=true');
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.pizzint, undefined);
  assert.deepEqual(body.tensionPairs, [{ ...pair, evidence: [] }]);
  assertNoStore(response);
  const pizzaOnly = await request('intelligence/v1/get-pizzint-status?include_gdelt=false');
  assert.deepEqual((await pizzaOnly.json()).tensionPairs, []);
});

it('does not discard tensions when only the pizza Redis read fails', async () => {
  mode = 'hit';
  const pair = { id: 'usa_russia', countries: ['US', 'RU'], label: 'US–Russia', score: 50,
    trend: 'TREND_DIRECTION_STABLE', changePercent: 0, region: 'global' };
  cache.set('gdelt:bulk:dyad-tension:v1', { updatedAt: Date.now(), tensionPairs: [pair] });
  const redisFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => decodeURIComponent(String(input)).includes('intelligence:pizzint:seed:v1')
    ? new Response('', { status: 503 }) : redisFetch(input, init);
  const response = await request('intelligence/v1/get-pizzint-status?include_gdelt=true');
  assertNoStore(response);
  assert.deepEqual((await response.json()).tensionPairs, [{ ...pair, evidence: [] }]);
});

it('withholds stale dyad scores while preserving pizza data', async () => {
  mode = 'hit';
  cache.set('intelligence:pizzint:seed:v1', { pizzint: { locations: [], defconLevel: 5 } });
  cache.set('gdelt:bulk:dyad-tension:v1', { updatedAt: Date.now() - 46 * 60_000,
    tensionPairs: [{ id: 'usa_russia', score: 50, changePercent: 0 }] });
  const response = await request('intelligence/v1/get-pizzint-status?include_gdelt=true');
  const body = await response.json();
  assert.equal(body.pizzint.defconLevel, 5);
  assert.deepEqual(body.tensionPairs, []);
});

const usaIran = { id: 'usa_iran', countries: ['US', 'IR'], label: 'US–Iran', score: 60,
  trend: 'TREND_DIRECTION_RISING', changePercent: 12, region: 'middle_east' };
const aircraft = { channel: 'military_aircraft', value: 9, baseline: 2.21, countries: ['US'], airports: [],
  notable: true, observedAt: 1_792_927_824_832 };
const closure = { channel: 'airports', value: 1, baseline: null, countries: [],
  airports: [{ name: 'Tehran Imam Khomeini', status: 'closed' }], notable: true, observedAt: 1_792_926_076_895 };

it('reads fresh scores without fetching the history and falls back when scores expire', async () => {
  mode = 'hit';
  const scores = 'gdelt:bulk:dyad-scores:v1';
  const history = 'gdelt:bulk:dyad-tension:v1';
  const path = 'intelligence/v1/get-pizzint-status?include_gdelt=true';
  const reads: string[] = [];
  const redisFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    reads.push(decodeURIComponent(String(input)));
    return redisFetch(input, init);
  };
  cache.set(history, { updatedAt: Date.now(), tensionPairs: [usaIran] });
  cache.set(scores, { updatedAt: Date.now(), tensionPairs: [] });
  assert.deepEqual((await (await request(path)).json()).tensionPairs, []);
  assert.ok(reads.some(url => url.includes(scores)));
  assert.ok(!reads.some(url => url.includes(history)));
  cache.set(scores, { updatedAt: Date.now() - 46 * 60_000, tensionPairs: [] });
  assert.deepEqual((await (await request(path)).json()).tensionPairs, [{ ...usaIran, evidence: [] }]);
});

it('falls back when compact scores expire while evidence is in flight', async (t) => {
  mode = 'hit';
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  cache.set('gdelt:bulk:dyad-scores:v1', { updatedAt: now - 45 * 60_000 + 100, tensionPairs: [] });
  cache.set('gdelt:bulk:dyad-tension:v1', { updatedAt: now, tensionPairs: [usaIran] });
  const redisFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (decodeURIComponent(String(input)).includes('intelligence:tension-evidence:v1')) {
      await new Promise(resolve => setImmediate(resolve));
      now += 200;
    }
    return redisFetch(input, init);
  };
  const response = await request('intelligence/v1/get-pizzint-status?include_gdelt=true');
  assert.deepEqual((await response.json()).tensionPairs, [{ ...usaIran, evidence: [] }]);
});

it('uses history when the compact score read fails', async () => {
  mode = 'hit';
  cache.set('gdelt:bulk:dyad-tension:v1', { updatedAt: Date.now(), tensionPairs: [usaIran] });
  const redisFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => decodeURIComponent(String(input)).includes('gdelt:bulk:dyad-scores:v1')
    ? new Response('', { status: 503 }) : redisFetch(input, init);
  const response = await request('intelligence/v1/get-pizzint-status?include_gdelt=true');
  assertNoStore(response);
  assert.deepEqual((await response.json()).tensionPairs, [{ ...usaIran, evidence: [] }]);
});

it('attaches only valid notable evidence to fresh tension rows', async () => {
  mode = 'hit';
  cache.set('gdelt:bulk:dyad-scores:v1', { updatedAt: Date.now(), tensionPairs: [usaIran] });
  cache.set('intelligence:tension-evidence:v1', { updatedAt: Date.now() - 10 * 60_000, days: {}, live: {
    usa_iran: [
      aircraft,
      closure,
      { channel: 'sanctions', value: 4, baseline: 3, countries: ['IR'], airports: [], notable: false, observedAt: 1 },
      { ...aircraft, channel: 'oil_price' },
      { ...aircraft, value: -1 },
      { ...closure, airports: [{ name: 'Tehran', status: 'open' }] },
      { ...aircraft, countries: ['usa'] },
    ],
  } });
  const body = await (await request('intelligence/v1/get-pizzint-status?include_gdelt=true')).json();
  const { notable: _aircraftFlag, ...aircraftEvidence } = aircraft;
  const { notable: _closureFlag, baseline: _noBaseline, ...closureEvidence } = closure;
  assert.deepEqual(body.tensionPairs, [{ ...usaIran, evidence: [aircraftEvidence, closureEvidence] }]);
});

for (const [name, stored] of [
  ['older than 45 minutes', () => ({ updatedAt: Date.now() - 46 * 60_000, days: {}, live: { usa_iran: [aircraft] } })],
  ['from the future', () => ({ updatedAt: Date.now() + 60 * 60_000, days: {}, live: { usa_iran: [aircraft] } })],
  ['malformed', () => ({ updatedAt: Date.now(), live: [aircraft] })],
] as const) {
  it(`serves tension rows without evidence that is ${name}`, async () => {
    mode = 'hit';
    cache.set('gdelt:bulk:dyad-tension:v1', { updatedAt: Date.now(), tensionPairs: [usaIran] });
    cache.set('intelligence:tension-evidence:v1', stored());
    const body = await (await request('intelligence/v1/get-pizzint-status?include_gdelt=true')).json();
    assert.deepEqual(body.tensionPairs, [{ ...usaIran, evidence: [] }]);
  });
}

it('serves tension rows when the evidence read fails', async () => {
  mode = 'hit';
  cache.set('intelligence:pizzint:seed:v1', { pizzint: { locations: [], defconLevel: 5 } });
  cache.set('gdelt:bulk:dyad-tension:v1', { updatedAt: Date.now(), tensionPairs: [usaIran] });
  const redisFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => decodeURIComponent(String(input)).includes('intelligence:tension-evidence:v1')
    ? new Response('', { status: 503 }) : redisFetch(input, init);
  const body = await (await request('intelligence/v1/get-pizzint-status?include_gdelt=true')).json();
  assert.equal(body.pizzint.defconLevel, 5);
  assert.deepEqual(body.tensionPairs, [{ ...usaIran, evidence: [] }]);
});

it('does not read the evidence for the pizza-only request', async () => {
  mode = 'hit';
  const keysRead: string[] = [];
  const redisFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    keysRead.push(decodeURIComponent(String(input)));
    return redisFetch(input, init);
  };
  await request('intelligence/v1/get-pizzint-status?include_gdelt=false');
  assert.ok(keysRead.length > 0);
  assert.ok(keysRead.every(url => !url.includes('intelligence:tension-evidence:v1')));
  assert.ok(keysRead.every(url => !url.includes('gdelt:bulk:dyad-')));
});
