import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { computePointPasses, parsePoint, pointPassesCacheKey } from '../server/worldmonitor/orbital/v1/get-point-passes.ts';
import { toCountryEvidence } from '../server/worldmonitor/orbital/v1/get-country-imagery-evidence.ts';
import { toCatalogResponse } from '../server/worldmonitor/orbital/v1/list-imaging-satellites.ts';
import { orbitalHandler } from '../server/worldmonitor/orbital/v1/handler.ts';
import { createOrbitalServiceRoutes } from '../src/generated/server/worldmonitor/orbital/v1/service_server.ts';
import { toOrbitalCatalog } from '../src/services/orbital/catalog-shape.ts';
import { PLANETARY_COMPUTER_NATURAL_COLOUR, sentinel1CoPolarisation } from '../src/services/orbital/crop-url.ts';
import { findArchiveEvidence } from '../src/services/orbital/match.ts';
import { runPassJob } from '../src/services/orbital/pass-job.ts';
import { PREMIUM_RPC_PATHS } from '../src/shared/premium-paths.ts';
import { getRequiredTier } from '../server/_shared/entitlement-check.ts';
import { ROLLUP_MAX_AGE_MS, evaluateSites, planPublication } from '../scripts/_orbital-sites.mjs';
import { WATCHED_SITES } from '../scripts/shared/orbital-watched-sites.generated.mjs';
import { ARCHIVE_RESPONSES, fakeArchiveFetch, FIXTURE_NOW } from './helpers/orbital-archive-fetch.mts';

const HOUR = 3_600_000;
const { records } = JSON.parse(readFileSync(new URL('./fixtures/orbital/celestrak-gp-2026-11-13.json', import.meta.url), 'utf8'));
const storedCatalog = {
  source: 'celestrak',
  fetchedAt: FIXTURE_NOW - HOUR,
  satellites: records.map((r: Record<string, unknown>) => ({ noradId: Number(r.NORAD_CAT_ID), name: r.OBJECT_NAME, profileId: '', elements: r })),
  ring: [],
};
const passKey = (p: { noradId: number; timeMs: number }) => `${p.noradId}:${p.timeMs}`;
const POINTS = [ARCHIVE_RESPONSES.points.denver, ARCHIVE_RESPONSES.points.dubai];

/** The browser lookup: the catalog as the RPC serves it over the wire, the worker's pass job, then browser-direct archive matching. */
async function browserLookup(point: { lat: number; lon: number }, window: { startMs: number; endMs: number }, fetch: ReturnType<typeof fakeArchiveFetch>['fetch']) {
  const wire = JSON.parse(JSON.stringify(toCatalogResponse(storedCatalog, FIXTURE_NOW)));
  const catalog = toOrbitalCatalog(wire);
  const job = await runPassJob({ point, window, nowMs: FIXTURE_NOW, satellites: catalog.satellites });
  const lookup = { point, window, nowMs: FIXTURE_NOW, catalog, passes: job!.passes, satellites: job!.satellites, computedOn: 'main-thread' as const };
  return { job: job!, evidence: await findArchiveEvidence(lookup, { fetch }) };
}

const route = (path: string) => createOrbitalServiceRoutes(orbitalHandler).find((r) => r.path === path)!.handler;

describe('point passes over REST', () => {
  it('assigns every pass the tier the browser lookup assigns for the same catalog and archive answers', async () => {
    for (const fixture of POINTS) {
      const point = { lat: fixture.lat, lon: fixture.lon };
      const rest = await computePointPasses(point, storedCatalog, FIXTURE_NOW, { fetch: fakeArchiveFetch(fixture).fetch });
      const { job, evidence } = await browserLookup(point, { startMs: rest.windowStartMs, endMs: rest.windowEndMs }, fakeArchiveFetch(fixture).fetch);
      const listed = evidence.passes.filter((p) => p.inFootprint || p.tier.kind === 'confirmed-image');
      const browserTiers = new Map(listed.map((p) => [passKey(p), p.tier.kind]));
      assert.ok(rest.passes.length > 0);
      assert.deepEqual(new Map(rest.passes.map((p) => [passKey(p), p.tier])), browserTiers);
      assert.deepEqual(rest.passes.map(passKey), listed.map(passKey), 'the same passes the pure pass job computes');
      assert.equal(rest.outOfFootprintPasses, job.passes.length - rest.passes.length);
      assert.equal(rest.archiveStatus, 'complete');
      assert.equal(rest.stale, false);
    }
  });

  it('lists a pass the archive confirms although its modelled footprint misses the point, with the geometry note', async () => {
    const fixture = ARCHIVE_RESPONSES.points.denver;
    const offSwath = { lat: fixture.lat, lon: fixture.lon + 2 };
    const rest = await computePointPasses(offSwath, storedCatalog, FIXTURE_NOW, { fetch: fakeArchiveFetch(fixture).fetch });
    const matched = new Set(rest.acquisitions.filter((a) => a.passNoradId).map((a) => passKey({ noradId: a.passNoradId, timeMs: a.passTimeMs })));
    assert.ok(matched.size > 1);
    assert.deepEqual(new Set(rest.passes.filter((p) => p.tier === 'confirmed-image').map(passKey)), matched, 'every matched pass is listed as confirmed');
    const disagreed = rest.passes.filter((p) => p.tierNote === 'geometry-disagreed');
    assert.ok(disagreed.length > 0);
    for (const pass of disagreed) assert.equal(pass.tier, 'confirmed-image');
  });

  it('returns a matched pass with the confirmed tier and its image reference', async () => {
    const fixture = ARCHIVE_RESPONSES.points.denver;
    const rest = await computePointPasses({ lat: fixture.lat, lon: fixture.lon }, storedCatalog, FIXTURE_NOW, { fetch: fakeArchiveFetch(fixture).fetch });
    const confirmed = rest.passes.filter((p) => p.tier === 'confirmed-image');
    assert.ok(confirmed.length > 0);
    for (const pass of confirmed) {
      const acquisition = rest.acquisitions.find((a) => a.key === pass.acquisitionKey);
      assert.ok(acquisition, `${pass.name} names its acquisition`);
      assert.equal(acquisition!.passNoradId, pass.noradId);
      assert.match(acquisition!.imageUrl, /^https:\/\//);
      assert.ok(acquisition!.itemIds.length > 0);
    }
  });

  it('serves Planetary Computer images in the archive\'s natural-colour rendering, not the visual asset', async () => {
    const urls: URL[] = [];
    for (const fixture of POINTS) {
      const rest = await computePointPasses({ lat: fixture.lat, lon: fixture.lon }, storedCatalog, FIXTURE_NOW, { fetch: fakeArchiveFetch(fixture).fetch });
      urls.push(...rest.acquisitions.map((a) => new URL(a.imageUrl)).filter((url) => url.hostname === 'planetarycomputer.microsoft.com'));
    }
    assert.ok(urls.length > 0, 'the fixtures return Planetary Computer acquisitions');
    for (const url of urls) {
      const render = PLANETARY_COMPUTER_NATURAL_COLOUR[url.searchParams.get('collection') ?? ''];
      assert.ok(render, `${url.searchParams.get('collection')} has a natural-colour rendering`);
      const radar = url.searchParams.get('collection') === 'sentinel-1-grd' ? [sentinel1CoPolarisation(url.searchParams.get('item') ?? '')] : [];
      assert.deepEqual(url.searchParams.getAll('assets'), [...radar, ...render.filter(([key]) => key === 'assets').map(([, value]) => value)]);
      assert.equal(url.searchParams.get('color_formula'), render.find(([key]) => key === 'color_formula')?.[1] ?? null);
      assert.ok(!url.searchParams.getAll('assets').includes('visual'), 'not the clipped visual asset');
    }
  });

  it('serves STAC acquisitions only, so no geostationary frame or fallback URL reaches REST or MCP', async () => {
    for (const fixture of POINTS) {
      const { fetch, requests } = fakeArchiveFetch(fixture);
      const rest = await computePointPasses({ lat: fixture.lat, lon: fixture.lon }, storedCatalog, FIXTURE_NOW, { fetch });
      const hosts = new Set(requests.map(({ url }) => new URL(url).hostname));
      assert.deepEqual([...hosts].sort(), ['earth-search.aws.element84.com', 'planetarycomputer.microsoft.com']);
      assert.ok(requests.every(({ url }) => !new URL(url).pathname.includes('/item/point')), 'no request puts the point in a Planetary Computer path');
      assert.deepEqual(Object.keys(rest).sort(), [
        'acquisitions', 'archiveStatus', 'catalogFetchedAt', 'computedAt', 'failedSources', 'inventoryVersion',
        'outOfFootprintPasses', 'passes', 'point', 'stale', 'unansweredProfiles', 'windowEndMs', 'windowStartMs',
      ]);
      assert.doesNotMatch(JSON.stringify(rest), /gibs\.earthdata|eumetsat|fallbacks/);
    }
  });

  it('keeps geometry tiers and names the failed sources when the archives fail', async () => {
    const fixture = ARCHIVE_RESPONSES.points.denver;
    const failing = ['earth-search.aws.element84.com', 'planetarycomputer.microsoft.com'];
    const rest = await computePointPasses({ lat: fixture.lat, lon: fixture.lon }, storedCatalog, FIXTURE_NOW, { fetch: fakeArchiveFetch(fixture, { failing }).fetch });
    const { job } = await browserLookup({ lat: fixture.lat, lon: fixture.lon }, { startMs: rest.windowStartMs, endMs: rest.windowEndMs }, fakeArchiveFetch(fixture).fetch);
    assert.equal(rest.archiveStatus, 'partial');
    assert.deepEqual(rest.failedSources.map((f) => f.archive).sort(), ['earth-search', 'planetary-computer']);
    assert.deepEqual(rest.failedSources.map((f) => f.httpStatus), [503, 503]);
    assert.deepEqual(rest.acquisitions, []);
    const geometry = new Map(job.passes.filter((p) => p.inFootprint).map((p) => [passKey(p), p.tier.kind]));
    assert.deepEqual(new Map(rest.passes.map((p) => [passKey(p), p.tier])), geometry);
    assert.ok(!rest.passes.some((p) => p.tier === 'confirmed-image'));
  });

  it('computes and caches on the 0.01-degree cell and names the point used', async () => {
    assert.deepEqual(parsePoint(new Request('https://api.worldmonitor.app/api/orbital/v1/get-point-passes?lat=0&lon=31.2')), { lat: 0, lon: 31.2 }, 'an explicit zero is the equator');
    const a = parsePoint(new Request('https://api.worldmonitor.app/api/orbital/v1/get-point-passes?lat=39.7392&lon=-104.9903'));
    const b = parsePoint(new Request('https://api.worldmonitor.app/api/orbital/v1/get-point-passes?lat=39.7449&lon=-104.9851'));
    assert.deepEqual(a, { lat: 39.74, lon: -104.99 });
    assert.deepEqual(b, a);
    assert.equal(pointPassesCacheKey(a), pointPassesCacheKey(b));
    const fixture = ARCHIVE_RESPONSES.points.denver;
    const [first, second] = await Promise.all([a, b].map((p) => computePointPasses(p, storedCatalog, FIXTURE_NOW, { fetch: fakeArchiveFetch(fixture).fetch })));
    assert.deepEqual(first, second);
    assert.deepEqual(first!.point, { lat: 39.74, lon: -104.99 });
  });

  it('never lets one request join archive work another request started', async () => {
    // An edge isolate serves many requests from one module. A request that reads an AbortSignal
    // or a fetch another request created throws "Cannot perform I/O on behalf of a different
    // request", so each request must run its own archive searches (#10768 launch 500s).
    const fake = fakeArchiveFetch(ARCHIVE_RESPONSES.points.denver);
    const realFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => fake.fetch(String(input instanceof Request ? input.url : input), init)) as typeof fetch;
    try {
      const handler = route('/api/orbital/v1/get-point-passes');
      const url = 'https://api.worldmonitor.app/api/orbital/v1/get-point-passes?lat=39.74&lon=-104.99';
      const statuses = await Promise.all([handler(new Request(url)), handler(new Request(url))].map(async (res) => (await res).status));
      assert.deepEqual(statuses, [200, 200]);
    } finally {
      globalThis.fetch = realFetch;
    }
    const searches = fake.requests.filter((r) => r.url.endsWith('/search'));
    // Planetary Computer takes one search per backend: Sentinel-2, then Sentinel-1 with Landsat.
    for (const [host, perRequest] of [['earth-search.aws.element84.com', 1], ['planetarycomputer.microsoft.com', 2]] as const) {
      assert.equal(searches.filter((r) => new URL(r.url).hostname === host).length, 2 * perRequest, `${host}: each request sends its own searches`);
    }
  });

  it('reports a missing catalog as stale with no passes', async () => {
    const fixture = ARCHIVE_RESPONSES.points.denver;
    const rest = await computePointPasses({ lat: 1, lon: 1 }, null, FIXTURE_NOW, { fetch: fakeArchiveFetch(fixture).fetch });
    assert.equal(rest.stale, true);
    assert.deepEqual(rest.passes, []);
  });

  it('answers invalid caller input with 400, never 500', async () => {
    const handler = route('/api/orbital/v1/get-point-passes');
    for (const query of ['lon=31.2', 'lat=12', '', 'lat=91&lon=0', 'lat=-90.5&lon=0', 'lat=0&lon=180.01', 'lat=abc&lon=0', 'lat=&lon=0', 'lat=Infinity&lon=0']) {
      const res = await handler(new Request(`https://api.worldmonitor.app/api/orbital/v1/get-point-passes?${query}`));
      assert.equal(res.status, 400, query);
      assert.ok(Array.isArray((await res.json()).violations), query);
    }
    const country = route('/api/orbital/v1/get-country-imagery-evidence');
    for (const query of ['', 'country_code=ukr', 'country_code=UKR', 'country_code=U1']) {
      assert.equal((await country(new Request(`https://api.worldmonitor.app/api/orbital/v1/get-country-imagery-evidence?${query}`))).status, 400, query);
    }
  });

  it('requires a Pro entitlement on both routes', () => {
    for (const path of ['/api/orbital/v1/get-point-passes', '/api/orbital/v1/get-country-imagery-evidence']) {
      assert.ok(PREMIUM_RPC_PATHS.has(path), `${path} needs a key or a Pro session`);
      assert.equal(getRequiredTier(path), 1, `${path} refuses a signed-in free account`);
    }
    assert.ok(!PREMIUM_RPC_PATHS.has('/api/orbital/v1/list-imaging-satellites'), 'the free lookup catalog stays public');
  });
});

const NOW = Date.parse('2026-11-13T12:00:00Z');
const site = WATCHED_SITES.find((s: { surface: string }) => s.surface === 'land')!;
const confirmedFlag = (siteId: string, state = 'confirmed') => ({
  schema: 1,
  siteId,
  wording: 'imagery statistics changed',
  footprint: { lat: 0, lon: 0, halfSizeDeg: 0.01 },
  state,
  tracks: {
    's1:42:descending:IW': {
      state,
      confirmedBy: state === 'confirmed' ? { itemId: 'S1A_IW_GRDH_confirming', datetime: '2026-11-11T05:00:00Z' } : null,
    },
  },
  events: [],
  backfilledAt: null,
  updatedAt: NOW - HOUR,
});

async function publish(shadow: boolean, state = 'confirmed') {
  const evaluation = await evaluateSites({
    sites: [site],
    catalog: { satellites: [], fetchedAt: NOW },
    previousRecords: new Map(),
    cursor: null,
    searchArchive: async () => [],
    nowMs: NOW,
    deadlineMs: Infinity,
    change: { shadow, previousFlags: new Map(), score: async () => confirmedFlag(site.id, state), summary: () => ({ shadow }) },
  });
  return planPublication({ sites: [site], registryVersion: 'test', previousIndex: null, previousRecords: new Map(), evaluation, nowMs: NOW });
}

describe('country imagery evidence over REST', () => {
  it('returns a confirmed flag with its confirming scene', async () => {
    const plan = await publish(false);
    const evidence = toCountryEvidence(site.countryCode, plan.index, plan.rollupWrites[0], NOW);
    assert.equal(evidence.stale, false);
    assert.equal(evidence.siteCount, 1);
    assert.equal(evidence.confirmedFlagCount, 1);
    assert.deepEqual(evidence.sites[0]!.confirmedFlag, {
      wording: 'imagery statistics changed',
      itemId: 'S1A_IW_GRDH_confirming',
      datetime: '2026-11-11T05:00:00Z',
      geometryKey: 's1:42:descending:IW',
      updatedAt: NOW - HOUR,
    });
  });

  it('returns no flag that is only raised', async () => {
    const plan = await publish(false, 'raised');
    const evidence = toCountryEvidence(site.countryCode, plan.index, plan.rollupWrites[0], NOW);
    assert.equal(evidence.confirmedFlagCount, 0);
    assert.equal(evidence.sites[0]!.confirmedFlag, undefined);
  });

  it('returns no flag while the change signal is in shadow', async () => {
    const plan = await publish(true);
    assert.equal(plan.flagWrites?.length, 1, 'the shadow flag exists, under its own key');
    const evidence = toCountryEvidence(site.countryCode, plan.index, plan.rollupWrites[0], NOW);
    assert.equal(evidence.siteCount, 1);
    assert.equal(evidence.confirmedFlagCount, 0);
    assert.equal(evidence.sites[0]!.confirmedFlag, undefined);
  });

  it('rejects a rollup past its freshness limit or not named by the index', async () => {
    const plan = await publish(false);
    const rollup = plan.rollupWrites[0];
    const late = toCountryEvidence(site.countryCode, plan.index, rollup, rollup.asOf + ROLLUP_MAX_AGE_MS + 1);
    assert.deepEqual({ stale: late.stale, sites: late.sites, siteCount: late.siteCount }, { stale: true, sites: [], siteCount: 1 });
    const other = toCountryEvidence(site.countryCode, plan.index, { ...rollup, revision: 'older' }, NOW);
    assert.equal(other.stale, true);
  });

  it('tells a country with no watched sites from evidence that was never seeded', async () => {
    const plan = await publish(false);
    const none = toCountryEvidence('ZZ', plan.index, null, NOW);
    assert.deepEqual({ stale: none.stale, siteCount: none.siteCount }, { stale: false, siteCount: 0 });
    const unseeded = toCountryEvidence(site.countryCode, null, null, NOW);
    assert.deepEqual({ stale: unseeded.stale, siteCount: unseeded.siteCount }, { stale: true, siteCount: 0 });
    const { [site.countryCode]: _, ...countries } = plan.index.countries;
    const pending = toCountryEvidence(site.countryCode, { ...plan.index, countries }, null, NOW);
    assert.deepEqual({ stale: pending.stale, siteCount: pending.siteCount }, { stale: true, siteCount: 0 }, 'a registry country with no records yet is not reported as unwatched');
  });
});
