import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// The generated client and publicRpcFetch are real here, so the test sees the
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

// First: a good read below is persisted and would replace the empty fallback.
it('keeps the empty fallback when the public read fails', async () => {
  fetchMock.mockImplementation(async () => new Response('{}', { status: 503 }));
  const { fetchInternalDisplacement } = await import('@/services/displacement');
  expect((await fetchInternalDisplacement()).operations).toEqual([]);
});

it('reads internal displacement from the shared public URL without credentials', async () => {
  const operation = {
    countryCode: 'SDN', countryName: 'Sudan', operation: 'Survey', reportingDate: '2026-07-31', roundNumber: 1, totalIdps: 5,
    reasons: [], regions: [], flows: [],
  };
  fetchMock.mockImplementation(async () => Response.json({ operations: [operation], fetchedAt: 7, dataAvailable: true }));
  const { fetchInternalDisplacement } = await import('@/services/displacement');
  expect((await fetchInternalDisplacement()).operations).toHaveLength(1);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [input, init] = fetchMock.mock.calls[0]!;
  const url = new URL(String(input), 'https://www.worldmonitor.app');
  expect(url.pathname + url.search).toBe('/api/displacement/v1/get-internal-displacement?public=1');
  expect(init?.credentials).toBe('omit');
  const headers = new Headers(init?.headers);
  for (const name of ['Authorization', 'X-WorldMonitor-Key', 'X-Api-Key', 'Cookie']) expect(headers.has(name)).toBe(false);
});
