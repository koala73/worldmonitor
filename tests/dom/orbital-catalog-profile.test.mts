import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { scanned } = vi.hoisted(() => ({ scanned: vi.fn(async (_input: { satellites: { name: string }[] }) => new Map()) }));
vi.mock('@/services/orbital/pass-client', () => ({ getOrbitalPassClient: () => ({ reservoirNextPasses: scanned }) }));

const fetchMock = vi.fn<typeof fetch>();
let catalog: typeof import('@/services/orbital/catalog');

const omm = (noradCatId: number, objectName: string) => ({ noradCatId, objectName, epoch: '2026-11-13T00:00:00' });
const icesat = { noradId: 43613, name: 'ICESAT-2', profileId: 'icesat-2', elements: omm(43613, 'ICESAT-2') };
const sentinel = { noradId: 40697, name: 'SENTINEL-2A', profileId: 'sentinel-2', elements: omm(40697, 'SENTINEL-2A') };
const answer = (url: unknown) => new Response(JSON.stringify({
  inventoryVersion: '1', profiles: [], ring: [], fetchedAt: 1, source: '', stale: false,
  satellites: String(url).includes('profile_id=') ? [icesat] : [icesat, sentinel],
}));
const urls = () => fetchMock.mock.calls.map(([url]) => String(url).replace(/^.*\/api\//, '/api/'));
const FULL = '/api/orbital/v1/list-imaging-satellites';
const SLIM = `${FULL}?profile_id=icesat-2`;

beforeEach(async () => {
  vi.resetModules();
  fetchMock.mockReset().mockImplementation(async (url) => answer(url));
  vi.stubGlobal('fetch', fetchMock);
  catalog = await import('@/services/orbital/catalog');
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('imaging catalog cache', () => {
  it('never serves the ICESat-2 copy to a caller of the whole catalog', async () => {
    const [a, b] = await Promise.all([catalog.loadIcesat2Catalog(), catalog.loadIcesat2Catalog()]);
    expect(a).toBe(b);
    expect(a.satellites.map((s) => s.name)).toEqual(['ICESAT-2']);
    expect((await catalog.loadOrbitalCatalog()).satellites).toHaveLength(2);
    expect(urls()).toEqual([SLIM, FULL]);
  });

  it('is what the reservoir next-pass scan downloads', async () => {
    const { loadReservoirNextPasses } = await import('@/services/climate/reservoir-context-loader');
    await loadReservoirNextPasses([]);
    expect(scanned.mock.calls[0]![0].satellites.map((s) => s.name)).toEqual(['ICESAT-2']);
    expect(urls()).toEqual([SLIM]);
  });

  it('reuses the whole catalog when it is loaded or loading', async () => {
    const [full, reused] = await Promise.all([catalog.loadOrbitalCatalog(), catalog.loadIcesat2Catalog()]);
    expect(reused).toBe(full);
    expect(await catalog.loadIcesat2Catalog()).toBe(full);
    expect(urls()).toEqual([FULL]);
  });

  it('refetches after the thirty-minute lifetime', async () => {
    await catalog.loadIcesat2Catalog(0);
    await catalog.loadIcesat2Catalog(30 * 60_000 - 1);
    await catalog.loadIcesat2Catalog(30 * 60_000);
    expect(urls()).toEqual([SLIM, SLIM]);
  });

  it('forgets a dropped connection, an error status and a timeout, so the next call retries', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(catalog.loadIcesat2Catalog()).rejects.toThrow('Failed to fetch');
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 503 }));
    await expect(catalog.loadIcesat2Catalog()).rejects.toThrow();
    vi.useFakeTimers();
    fetchMock.mockImplementationOnce(() => new Promise(() => {}));
    const slow = expect(catalog.loadIcesat2Catalog()).rejects.toThrow('timed out after 15000 ms');
    await vi.advanceTimersByTimeAsync(15_000);
    await slow;
    expect((await catalog.loadIcesat2Catalog()).satellites).toHaveLength(1);
    expect(urls()).toEqual([SLIM, SLIM, SLIM, SLIM]);
  });

  it('reads an older API that ignores the filter and sends everything', async () => {
    fetchMock.mockImplementationOnce(async () => answer(FULL));
    const loaded = await catalog.loadIcesat2Catalog();
    expect(loaded.satellites.filter((s) => s.profileId === 'icesat-2')).toHaveLength(1);
  });
});
