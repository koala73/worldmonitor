import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The generated client, the RPC base URL and publicRpcFetch are real here;
// intelligence-availability-client.test.mts mocks the client and so cannot see
// which URL or credentials reach the network.
vi.mock('@/services/bootstrap', () => ({ getHydratedData: () => undefined }));
vi.mock('@/services/data-freshness', () => ({ dataFreshness: { recordUpdate() {}, recordError() {} } }));

const MINUTE = 60_000;
const advisory = { title: 'Travel update', link: 'https://example.com/advice', pubDate: '2026-09-15T00:00:00Z', source: 'FCDO', sourceCountry: 'UK', level: 'caution', country: 'UA' };
const byCountry = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`C${String(i).padStart(3, '0')}`, 'normal']));
const healthy = () => Response.json({ advisories: [advisory], byCountry, registerLevels: [], fetchedAt: 1 });

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-09-15T00:00:00Z'));
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('security advisories transport', () => {
  it('reads the shared public URL once, without credentials', async () => {
    fetchMock.mockImplementation(async () => healthy());
    const { loadAdvisoriesFromServer } = await import('@/services/security-advisories');

    const result = await loadAdvisoriesFromServer();
    await loadAdvisoriesFromServer();

    expect(result.ok).toBe(true);
    expect(result.advisories).toEqual([{ ...advisory, pubDate: new Date(advisory.pubDate) }]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [input, init] = fetchMock.mock.calls[0]!;
    const url = new URL(String(input), 'https://www.worldmonitor.app');
    expect(url.pathname + url.search).toBe('/api/intelligence/v1/list-security-advisories?public=1');
    expect(init?.credentials).toBe('omit');
    const headers = new Headers(init?.headers);
    for (const name of ['Authorization', 'X-WorldMonitor-Key', 'X-Api-Key', 'Cookie']) expect(headers.has(name)).toBe(false);
  });

  it('ends a stalled read after 30 s and keeps the last-good advisories', async () => {
    fetchMock.mockImplementation(async () => healthy());
    const { loadAdvisoriesFromServer } = await import('@/services/security-advisories');
    const good = await loadAdvisoriesFromServer();

    vi.setSystemTime(Date.now() + 16 * MINUTE);
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    fetchMock.mockImplementation((_input, init) => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason));
    }));
    const stalled = loadAdvisoriesFromServer();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(timeout).toHaveBeenCalledWith(30_000);
    deadline.abort(new DOMException('signal timed out', 'TimeoutError'));

    expect(await stalled).toEqual({ ok: false, advisories: good.advisories });
  });

  it('reports a failed or truncated read, then recovers', async () => {
    const { loadAdvisoriesFromServer } = await import('@/services/security-advisories');
    for (const failure of [
      async () => new Response('{}', { status: 503 }),
      async () => new Response('{"advisories":[{"tit', { status: 200 }),
      async () => { throw new TypeError('Failed to fetch'); },
    ]) {
      fetchMock.mockImplementationOnce(failure);
      expect(await loadAdvisoriesFromServer()).toEqual({ ok: false, advisories: [] });
    }
    fetchMock.mockImplementation(async () => healthy());
    expect((await loadAdvisoriesFromServer()).ok).toBe(true);
  });
});
