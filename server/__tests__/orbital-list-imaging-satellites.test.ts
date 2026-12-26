import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { reads } = vi.hoisted(() => ({ reads: vi.fn() }));
vi.mock('../_shared/redis', () => ({ readCachedJson: reads }));

import { buildCatalog } from '../../scripts/_orbital-catalog.mjs';
import { SENSOR_INVENTORY_VERSION, SENSOR_PROFILES } from '../../shared/orbital/sensor-profiles.js';
import { ORBITAL_CATALOG_KEY } from '../_shared/cache-keys';
import {
  ORBITAL_CATALOG_MAX_STALE_MINUTES,
  toCatalogResponse,
} from '../worldmonitor/orbital/v1/list-imaging-satellites';
import { createOrbitalServiceRoutes } from '../../src/generated/server/worldmonitor/orbital/v1/service_server';
import { toOrbitalCatalog } from '../../src/services/orbital/catalog-shape';
import { computeReservoirNextPasses } from '../../src/services/orbital/reservoir-next-pass';

let listImagingSatellites: typeof import('../worldmonitor/orbital/v1/list-imaging-satellites').listImagingSatellites;
let drainResponseHeaders: typeof import('../_shared/response-headers').drainResponseHeaders;

const { records } = JSON.parse(readFileSync(
  new URL('../../tests/fixtures/orbital/celestrak-gp-2026-11-13.json', import.meta.url), 'utf8',
));
const NOW = Date.parse('2026-11-13T12:00:00Z');
const DAY = 86_400_000;
const ctx = { request: new Request('https://worldmonitor.test') } as Parameters<typeof listImagingSatellites>[0];

function seededCatalog() {
  const yesterday = buildCatalog({ records, previous: null, nowMs: NOW - DAY });
  return buildCatalog({ records, previous: yesterday, nowMs: NOW });
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.resetModules();
  ({ listImagingSatellites } = await import('../worldmonitor/orbital/v1/list-imaging-satellites'));
  ({ drainResponseHeaders } = await import('../_shared/response-headers'));
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); reads.mockReset(); });

describe('listImagingSatellites', () => {
  it('serves current elements, the daily ring and the catalog fetch time from the seeded key', async () => {
    const catalog = seededCatalog();
    reads.mockResolvedValue({ status: 'hit', value: catalog });

    const res = await listImagingSatellites(ctx, { profileId: '' });

    expect(reads).toHaveBeenCalledWith(ORBITAL_CATALOG_KEY, true);
    expect(res.stale).toBe(false);
    expect(res.fetchedAt).toBe(NOW);
    expect(res.source).toBe(catalog.source);
    expect(res.inventoryVersion).toBe(SENSOR_INVENTORY_VERSION);
    expect(res.profiles.map((p) => p.id)).toEqual(SENSOR_PROFILES.map((p) => p.id));
    expect(res.satellites).toHaveLength(catalog.satellites.length);
    const sentinel = res.satellites.find((s) => s.name === 'SENTINEL-2A');
    expect(sentinel).toMatchObject({ noradId: 40697, profileId: 'sentinel-2' });
    expect(sentinel?.elements).toMatchObject({ noradCatId: 40697, objectName: 'SENTINEL-2A' });
    expect(sentinel?.elements?.meanMotion).toBeGreaterThan(14);
    expect(sentinel?.elements?.epoch).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(res.ring.map((d) => [d.day, d.fetchedAt])).toEqual([
      ['2026-11-12', NOW - DAY],
      ['2026-11-13', NOW],
    ]);
    expect(res.ring[1]?.elements).toHaveLength(res.satellites.length);
    expect(drainResponseHeaders(ctx.request)).toBeUndefined();
  });

  it('shares one read across concurrent and warm requests without sharing mutable payloads', async () => {
    const catalog = seededCatalog();
    const expected = toCatalogResponse(catalog, NOW);
    reads.mockResolvedValue({ status: 'hit', value: catalog });
    const [first, second] = await Promise.all([listImagingSatellites(ctx, { profileId: '' }), listImagingSatellites(ctx, { profileId: '' })]);
    expect(first).toEqual(expected);
    first.profiles[0]!.sources.length = 0;
    first.satellites[0]!.elements!.epoch = '';
    first.ring[0]!.elements[0]!.objectName = '';
    first.ring.pop();
    expect(second).toEqual(expected);
    vi.setSystemTime(NOW + 59_999);
    expect(await listImagingSatellites(ctx, { profileId: '' })).toEqual(expected);
    expect(reads).toHaveBeenCalledTimes(1);

    vi.setSystemTime(NOW + 60_000);
    reads.mockResolvedValue({ status: 'hit', value: { ...catalog, fetchedAt: Date.now() } });
    expect((await listImagingSatellites(ctx, { profileId: '' })).fetchedAt).toBe(Date.now());
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['missing', { status: 'miss' }, 0],
    ['unreadable', { status: 'error', error: new Error('timeout') }, 0],
    ['malformed', { status: 'hit', value: { satellites: 'nope' } }, 0],
    ['empty', { status: 'hit', value: { fetchedAt: NOW, satellites: [] } }, NOW],
  ])('marks every %s fallback no-store and reads again on recovery', async (_, failure, fetchedAt) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    reads.mockResolvedValue({ status: 'hit', value: seededCatalog() });
    await listImagingSatellites(ctx, { profileId: '' });
    vi.setSystemTime(NOW + 60_000);
    reads.mockResolvedValueOnce(failure);
    const other = { ...ctx, request: new Request(ctx.request.url) };
    const results = await Promise.all([listImagingSatellites(ctx, { profileId: '' }), listImagingSatellites(other, { profileId: '' })]);
    for (const result of results) {
      expect(result).toMatchObject({ satellites: [], ring: [], fetchedAt, stale: true });
      expect(result.profiles).toHaveLength(SENSOR_PROFILES.length);
    }
    expect(drainResponseHeaders(ctx.request)).toEqual({ 'X-No-Cache': '1' });
    expect(drainResponseHeaders(other.request)).toEqual({ 'X-No-Cache': '1' });
    expect(await listImagingSatellites(ctx, { profileId: '' })).toMatchObject({ stale: false, fetchedAt: NOW });
    expect(drainResponseHeaders(ctx.request)).toBeUndefined();
    expect(reads).toHaveBeenCalledTimes(3);
  });

  it('expires at the health limit even within the minute and never caches a stale result', async () => {
    const limit = NOW + ORBITAL_CATALOG_MAX_STALE_MINUTES * 60_000;
    const catalog = seededCatalog();
    reads.mockResolvedValue({ status: 'hit', value: catalog });
    vi.setSystemTime(limit - 1);
    expect((await listImagingSatellites(ctx, { profileId: '' })).stale).toBe(false);
    const crossingLimit = listImagingSatellites(ctx, { profileId: '' });
    vi.setSystemTime(limit + 1);
    expect((await crossingLimit).stale).toBe(true);
    const res = await listImagingSatellites(ctx, { profileId: '' });
    expect(res.stale).toBe(true);
    expect(res.satellites.length).toBeGreaterThan(0);
    reads.mockResolvedValue({ status: 'hit', value: { ...catalog, fetchedAt: Date.now() } });
    expect((await listImagingSatellites(ctx, { profileId: '' })).stale).toBe(false);
    expect(reads).toHaveBeenCalledTimes(3);
  });

  it('drops satellites the current inventory no longer profiles', async () => {
    const catalog = seededCatalog();
    const stray = { ...catalog.satellites[0], profileId: 'retired', elements: { ...catalog.satellites[0].elements, NORAD_CAT_ID: 1, OBJECT_NAME: 'NOT IMAGING' } };
    reads.mockResolvedValue({ status: 'hit', value: { ...catalog, satellites: [...catalog.satellites, stray] } });
    const res = await listImagingSatellites(ctx, { profileId: '' });
    expect(res.satellites.map((s) => s.noradId)).not.toContain(1);
    expect(res.satellites).toHaveLength(catalog.satellites.length);
  });

  it('narrows to one profile without changing the reservoir passes or the shared catalog', async () => {
    // The captured fixture predates the ICESat-2 profile, so add one record on its 92-degree orbit.
    const icesat2 = { ...records[0], OBJECT_NAME: 'ICESAT-2', NORAD_CAT_ID: 43613, INCLINATION: 92, MEAN_MOTION: 15.28, ECCENTRICITY: 0.0003 };
    const withIcesat2 = [...records, icesat2];
    const catalog = buildCatalog({ records: withIcesat2, previous: buildCatalog({ records: structuredClone(withIcesat2), previous: null, nowMs: NOW - DAY }), nowMs: NOW });
    // An earlier ring day holding the newest ICESat-2 epoch: dropping the ring would change the answer.
    const icesat = catalog.ring[0].elements.find((e: { OBJECT_NAME: string }) => e.OBJECT_NAME === 'ICESAT-2');
    icesat.EPOCH = '2026-11-13T11:00:00';
    const currentEpoch = catalog.satellites.find((s: { profileId: string }) => s.profileId === 'icesat-2').elements.EPOCH;
    expect(Date.parse(`${currentEpoch}Z`)).toBeLessThan(Date.parse(`${icesat.EPOCH}Z`));
    reads.mockResolvedValue({ status: 'hit', value: catalog });
    const [slim, full] = await Promise.all([
      listImagingSatellites(ctx, { profileId: 'icesat-2' }),
      listImagingSatellites(ctx, { profileId: '' }),
    ]);

    expect(full).toEqual(toCatalogResponse(catalog, NOW));
    expect(slim.satellites.map((s) => s.name)).toEqual(['ICESAT-2']);
    expect(slim.profiles.map((p) => p.id)).toEqual(['icesat-2']);
    expect(slim.ring.map((d) => [d.day, d.elements.length])).toEqual([['2026-11-12', 1], ['2026-11-13', 1]]);
    expect(slim).toMatchObject({ fetchedAt: NOW, stale: false, source: full.source, inventoryVersion: full.inventoryVersion });

    const fullShape = toOrbitalCatalog(full);
    const slimShape = toOrbitalCatalog(slim);
    expect(slimShape.satellites).toEqual(fullShape.satellites.filter((s) => s.profileId === 'icesat-2'));
    const { reservoirs } = JSON.parse(readFileSync(new URL('../../scripts/data/strategic-reservoirs.json', import.meta.url), 'utf8'));
    const passes = computeReservoirNextPasses(slimShape, reservoirs, NOW);
    expect(passes?.size).toBe(reservoirs.length);
    expect(passes).toEqual(computeReservoirNextPasses(fullShape, reservoirs, NOW));
    expect(reads).toHaveBeenCalledTimes(1);
    expect(drainResponseHeaders(ctx.request)).toBeUndefined();
  });

  it('answers an unknown profile with empty lists, cached like any other fresh answer', async () => {
    reads.mockResolvedValue({ status: 'hit', value: seededCatalog() });
    expect(await listImagingSatellites(ctx, { profileId: 'nope' })).toMatchObject({ profiles: [], satellites: [], ring: [], stale: false });
    expect(drainResponseHeaders(ctx.request)).toBeUndefined();
  });

  it('reads profile_id from the query and serves the whole catalog without it', async () => {
    reads.mockResolvedValue({ status: 'hit', value: seededCatalog() });
    const route = createOrbitalServiceRoutes({ listImagingSatellites } as never).find((r) => r.path.endsWith('/list-imaging-satellites'))!;
    const get = async (query: string) => (await route.handler(new Request(`${ctx.request.url}${route.path}${query}`))).json();
    const full = await get('');
    const one = await get('?profile_id=sentinel-2');
    expect(one.satellites.map((s: { profileId: string }) => s.profileId)).toEqual(one.satellites.map(() => 'sentinel-2'));
    expect(one.satellites.length).toBeGreaterThan(0);
    expect(one.satellites.length).toBeLessThan(full.satellites.length);
  });

  it('uses the same freshness limit as the health check', () => {
    const health = readFileSync(new URL('../../api/health.js', import.meta.url), 'utf8');
    expect(health).toMatch(new RegExp(`orbitalCatalog:\\s*\\{[^}]*maxStaleMin: ${ORBITAL_CATALOG_MAX_STALE_MINUTES},`));
  });
});
