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

    const res = await listImagingSatellites(ctx, {});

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
    const [first, second] = await Promise.all([listImagingSatellites(ctx, {}), listImagingSatellites(ctx, {})]);
    expect(first).toEqual(expected);
    first.profiles[0]!.sources.length = 0;
    first.satellites[0]!.elements!.epoch = '';
    first.ring[0]!.elements[0]!.objectName = '';
    first.ring.pop();
    expect(second).toEqual(expected);
    vi.setSystemTime(NOW + 59_999);
    expect(await listImagingSatellites(ctx, {})).toEqual(expected);
    expect(reads).toHaveBeenCalledTimes(1);

    vi.setSystemTime(NOW + 60_000);
    reads.mockResolvedValue({ status: 'hit', value: { ...catalog, fetchedAt: Date.now() } });
    expect((await listImagingSatellites(ctx, {})).fetchedAt).toBe(Date.now());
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
    await listImagingSatellites(ctx, {});
    vi.setSystemTime(NOW + 60_000);
    reads.mockResolvedValueOnce(failure);
    const other = { ...ctx, request: new Request(ctx.request.url) };
    const results = await Promise.all([listImagingSatellites(ctx, {}), listImagingSatellites(other, {})]);
    for (const result of results) {
      expect(result).toMatchObject({ satellites: [], ring: [], fetchedAt, stale: true });
      expect(result.profiles).toHaveLength(SENSOR_PROFILES.length);
    }
    expect(drainResponseHeaders(ctx.request)).toEqual({ 'X-No-Cache': '1' });
    expect(drainResponseHeaders(other.request)).toEqual({ 'X-No-Cache': '1' });
    expect(await listImagingSatellites(ctx, {})).toMatchObject({ stale: false, fetchedAt: NOW });
    expect(drainResponseHeaders(ctx.request)).toBeUndefined();
    expect(reads).toHaveBeenCalledTimes(3);
  });

  it('expires at the health limit even within the minute and never caches a stale result', async () => {
    const limit = NOW + ORBITAL_CATALOG_MAX_STALE_MINUTES * 60_000;
    const catalog = seededCatalog();
    reads.mockResolvedValue({ status: 'hit', value: catalog });
    vi.setSystemTime(limit - 1);
    expect((await listImagingSatellites(ctx, {})).stale).toBe(false);
    const crossingLimit = listImagingSatellites(ctx, {});
    vi.setSystemTime(limit + 1);
    expect((await crossingLimit).stale).toBe(true);
    const res = await listImagingSatellites(ctx, {});
    expect(res.stale).toBe(true);
    expect(res.satellites.length).toBeGreaterThan(0);
    reads.mockResolvedValue({ status: 'hit', value: { ...catalog, fetchedAt: Date.now() } });
    expect((await listImagingSatellites(ctx, {})).stale).toBe(false);
    expect(reads).toHaveBeenCalledTimes(3);
  });

  it('drops satellites the current inventory no longer profiles', async () => {
    const catalog = seededCatalog();
    const stray = { ...catalog.satellites[0], profileId: 'retired', elements: { ...catalog.satellites[0].elements, NORAD_CAT_ID: 1, OBJECT_NAME: 'NOT IMAGING' } };
    reads.mockResolvedValue({ status: 'hit', value: { ...catalog, satellites: [...catalog.satellites, stray] } });
    const res = await listImagingSatellites(ctx, {});
    expect(res.satellites.map((s) => s.noradId)).not.toContain(1);
    expect(res.satellites).toHaveLength(catalog.satellites.length);
  });

  it('uses the same freshness limit as the health check', () => {
    const health = readFileSync(new URL('../../api/health.js', import.meta.url), 'utf8');
    expect(health).toMatch(new RegExp(`orbitalCatalog:\\s*\\{[^}]*maxStaleMin: ${ORBITAL_CATALOG_MAX_STALE_MINUTES},`));
  });
});
