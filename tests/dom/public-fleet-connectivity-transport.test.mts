import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// The generated clients and publicRpcFetch are real here, so the test sees the
// URL and credentials that reach the network.
const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.resetModules();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function expectPublicRead(path: string) {
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [input, init] = fetchMock.mock.calls[0]!;
  const url = new URL(String(input), 'https://www.worldmonitor.app');
  expect(url.pathname + url.search).toBe(`${path}?public=1`);
  expect(init?.credentials).toBe('omit');
  const headers = new Headers(init?.headers);
  for (const name of ['Authorization', 'X-WorldMonitor-Key', 'X-Api-Key', 'Cookie']) expect(headers.has(name)).toBe(false);
}

// First: a good read below is persisted and would replace the empty fallback.
it('keeps the empty fallback when either public read fails', async () => {
  fetchMock.mockImplementation(async () => new Response('{}', { status: 503 }));
  const { fetchUSNIFleetReport } = await import('@/services/usni-fleet');
  const { fetchInternetConnectivity } = await import('@/services/infrastructure');
  expect(await fetchUSNIFleetReport()).toBeNull();
  expect(await fetchInternetConnectivity()).toEqual({ countries: [], fetchedAt: 0 });
});

it('reads the fleet report from the shared public URL', async () => {
  const report = { articleUrl: '', articleDate: '2026-12-21', articleTitle: 'Fleet', vessels: [], strikeGroups: [], regions: [], parsingWarnings: [], timestamp: 1 };
  fetchMock.mockImplementation(async () => Response.json({ report, cached: true, stale: false, error: '' }));
  const { fetchUSNIFleetReport } = await import('@/services/usni-fleet');
  expect((await fetchUSNIFleetReport())?.articleTitle).toBe('Fleet');
  expectPublicRead('/api/military/v1/get-usni-fleet-report');
});

it('reads internet connectivity from the shared public URL', async () => {
  fetchMock.mockImplementation(async () => Response.json({ countries: [], fetchedAt: 7 }));
  const { fetchInternetConnectivity } = await import('@/services/infrastructure');
  expect((await fetchInternetConnectivity()).fetchedAt).toBe(7);
  expectPublicRead('/api/infrastructure/v1/list-internet-connectivity');
});
