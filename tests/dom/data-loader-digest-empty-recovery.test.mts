import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppContext } from '@/app/app-context';
import type { ListFeedDigestResponse } from '@/generated/client/worldmonitor/news/v1/service_client';

const mocks = vi.hoisted(() => ({
  getCurrentLanguage: vi.fn(() => 'en'),
  preview: { value: null as ListFeedDigestResponse | null },
}));

vi.mock('@/services/i18n', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/i18n')>(),
  getCurrentLanguage: mocks.getCurrentLanguage,
}));

vi.mock('@/services/first-headlines-prefetch', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/first-headlines-prefetch')>(),
  primedFirstHeadlines: () => mocks.preview.value,
}));

function digest(itemCount = 2): ListFeedDigestResponse {
  return {
    categories: {
      politics: {
        items: Array.from({ length: itemCount }, (_, index) => ({
          source: `source-${index}`,
          title: `item-${index}`,
          link: `https://example.com/${index}`,
          publishedAt: '2026-08-25T00:00:00.000Z',
        })) as never[],
      },
    },
    feedStatuses: {},
    generatedAt: '2026-08-25T00:00:00.000Z',
    coverage: {
      state: 'complete',
      attemptedAt: '2026-08-25T00:00:00.000Z',
      itemsServed: itemCount,
      publisherCount: 1,
      feedTotal: 2,
      feedCompleted: 2,
      categoryTotal: 1,
      categoryCompleted: 1,
      categoryStates: { politics: 'ok' },
      droppedFeedCap: 0,
      droppedUndated: 0,
      droppedFreshness: 0,
      droppedCategoryCap: 0,
      servedStale: false, // pragma: allowlist secret
      staleAgeSeconds: 0,
      staleReason: '',
      itemsConsidered: itemCount,
      publishersConsidered: 1,
    },
  };
}

const loaders: Array<{ destroy(): void }> = [];

async function makeLoader() {
  const renderNews = vi.fn();
  const ctx = {
    statusPanel: { updateDigestCoverage: vi.fn(), updateFeed: vi.fn(), updateApi: vi.fn() },
    disabledSources: new Set<string>(),
    newsCategoryPanelKeys: new Map<string, string>(),
    newsPanels: { politics: { renderNews, setDeviation: vi.fn(), setSourceCoverage: vi.fn(), setRefreshDegraded: vi.fn() } },
    panels: {
      politics: { setSourceCoverage: vi.fn(), setRefreshDegraded: vi.fn() },
      intel: { setSourceCoverage: vi.fn(), setRefreshDegraded: vi.fn() },
    },
    newsByCategory: {},
    currentTimeRange: 'all',
    initialLoadComplete: false, // pragma: allowlist secret
    allNews: [],
    latestClusters: [],
    latestPredictions: [],
    latestMarkets: [],
    clustersSettled: false, // pragma: allowlist secret
    monitors: [],
    inFlight: new Set<string>(),
    isDestroyed: false, // pragma: allowlist secret
  } as unknown as AppContext;
  const { DataLoaderManager } = await import('@/app/data-loader');
  const loader = new DataLoaderManager(ctx, {
    renderCriticalBanner: () => undefined,
    refreshOpenCountryBrief: () => undefined,
  });
  loaders.push(loader);
  const internal = loader as unknown as {
    persistDigest: (key: string, data: ListFeedDigestResponse) => void;
    loadPersistedDigest: (key?: string) => Promise<ListFeedDigestResponse | null>;
    digestCacheKey: (language?: string) => string;
    lastGoodDigest: { key: string; data: ListFeedDigestResponse } | null;
    digestBreaker: { state: string; failures: number; cooldownUntil: number };
    resolveEnabledNewsCategories: () => Array<{ key: string; feeds: Array<{ name: string; url: string }>; isCustom: boolean }>;
    loadIntelNews: () => Promise<unknown[]>;
    clusterNewsForGeneration: () => Promise<{ clusters: unknown[] }>;
    beginNewsLoad: () => number;
  };
  internal.persistDigest = vi.fn();
  internal.loadPersistedDigest = vi.fn().mockResolvedValue(null);
  internal.digestCacheKey = () => `digest:${mocks.getCurrentLanguage()}`;
  internal.resolveEnabledNewsCategories = () => [{
    key: 'politics',
    feeds: [
      { name: 'source-0', url: 'https://fixture.test/rss' },
      { name: 'source-1', url: 'https://fixture.test/rss' },
    ],
    isCustom: false, // pragma: allowlist secret
  }];
  internal.loadIntelNews = async () => [];
  internal.clusterNewsForGeneration = async () => ({ clusters: [] });
  return { loader, internal, renderNews, ctx };
}

function failDigestTwice(fetch: ReturnType<typeof vi.fn>): void {
  fetch
    .mockRejectedValueOnce(new DOMException('signal timed out', 'TimeoutError'))
    .mockRejectedValueOnce(new TypeError('Failed to fetch'));
}

describe('empty news panels recover after two failed digest loads', () => {
  beforeEach(() => {
    mocks.preview.value = null;
    mocks.getCurrentLanguage.mockReset();
    mocks.getCurrentLanguage.mockReturnValue('en');
    vi.stubGlobal('fetch', vi.fn());
    vi.spyOn(Math, 'random').mockReturnValue(0);
    vi.useFakeTimers();
  });

  afterEach(() => {
    for (const loader of loaders) loader.destroy();
    loaders.length = 0;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('loads news on a fresh manager before recovery arms a listener', async () => {
    const { loader, renderNews } = await makeLoader();
    const fetch = vi.mocked(globalThis.fetch);
    fetch.mockResolvedValueOnce(Response.json(digest(2)));
    const remove = window.removeEventListener.bind(window);
    window.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions) => {
      if (typeof listener !== 'function') {
        throw new TypeError("Failed to execute 'removeEventListener' on 'EventTarget': parameter 2 is not of type 'Object'.");
      }
      return remove(type, listener, options);
    }) as typeof window.removeEventListener;

    try {
      await expect(loader.loadNews()).resolves.toBeUndefined();
      expect(fetch).toHaveBeenCalled();
      expect(renderNews).toHaveBeenLastCalledWith([
        expect.objectContaining({ title: 'item-0' }),
        expect.objectContaining({ title: 'item-1' }),
      ]);
    } finally {
      window.removeEventListener = remove;
    }
  });

  it('retries once after a jittered 30s delay, probes past the open breaker, and fills the panels', async () => {
    const { loader, internal, renderNews } = await makeLoader();
    const fetch = vi.mocked(globalThis.fetch);
    failDigestTwice(fetch);
    const recovered = digest(2);
    fetch.mockResolvedValueOnce(Response.json(recovered));

    await loader.loadNews();

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(internal.digestBreaker.state).toBe('open');
    expect(renderNews).toHaveBeenLastCalledWith([]);

    await vi.advanceTimersByTimeAsync(29_999);
    expect(fetch).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1);
    await vi.runOnlyPendingTimersAsync();

    expect(fetch).toHaveBeenCalledTimes(3);
    expect(renderNews).toHaveBeenLastCalledWith([
      expect.objectContaining({ title: 'item-0' }),
      expect.objectContaining({ title: 'item-1' }),
    ]);
    expect(internal.digestBreaker.state).toBe('closed');
  });

  it('uses the browser online event to recover sooner and drops the timer and listener', async () => {
    const { loader, renderNews } = await makeLoader();
    const fetch = vi.mocked(globalThis.fetch);
    failDigestTwice(fetch);
    fetch.mockResolvedValueOnce(Response.json(digest(1)));
    const remove = vi.spyOn(window, 'removeEventListener');

    await loader.loadNews();
    expect(fetch).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetch).toHaveBeenCalledTimes(2);

    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 20; i++) await Promise.resolve();

    expect(fetch).toHaveBeenCalledTimes(3);
    expect(renderNews).toHaveBeenLastCalledWith([expect.objectContaining({ title: 'item-0' })]);
    expect(remove).toHaveBeenCalledWith('online', expect.any(Function));

    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('does not schedule another recovery after the single probe fails', async () => {
    const { loader, internal } = await makeLoader();
    const fetch = vi.mocked(globalThis.fetch);
    failDigestTwice(fetch);
    fetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));

    await loader.loadNews();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(internal.digestBreaker.state).toBe('open');

    await vi.advanceTimersByTimeAsync(30_000);
    await vi.runOnlyPendingTimersAsync();
    expect(fetch).toHaveBeenCalledTimes(3);

    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.runOnlyPendingTimersAsync();
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('does not schedule empty-panel recovery when a saved copy is already on screen', async () => {
    const { loader, internal, renderNews } = await makeLoader();
    const saved = digest(2);
    internal.lastGoodDigest = { key: 'digest:en', data: saved };
    const fetch = vi.mocked(globalThis.fetch);
    fetch.mockRejectedValueOnce(new DOMException('signal timed out', 'TimeoutError'));

    await loader.loadNews();

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(renderNews).toHaveBeenLastCalledWith([
      expect.objectContaining({ title: 'item-0' }),
      expect.objectContaining({ title: 'item-1' }),
    ]);

    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.runOnlyPendingTimersAsync();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('cancels a pending recovery when a newer news load starts', async () => {
    const { loader, internal } = await makeLoader();
    const fetch = vi.mocked(globalThis.fetch);
    failDigestTwice(fetch);

    await loader.loadNews();
    expect(fetch).toHaveBeenCalledTimes(2);

    internal.beginNewsLoad();
    fetch.mockRejectedValue(new TypeError('Failed to fetch'));
    await vi.advanceTimersByTimeAsync(60_000);
    window.dispatchEvent(new Event('online'));
    await vi.runOnlyPendingTimersAsync();

    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('cancels a pending recovery when the language cache key changes', async () => {
    const { loader } = await makeLoader();
    const fetch = vi.mocked(globalThis.fetch);
    failDigestTwice(fetch);

    await loader.loadNews();
    expect(fetch).toHaveBeenCalledTimes(2);

    mocks.getCurrentLanguage.mockReturnValue('fr');
    await vi.advanceTimersByTimeAsync(60_000);
    window.dispatchEvent(new Event('online'));
    await vi.runOnlyPendingTimersAsync();

    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('cancels a pending recovery on destroy so a later timer cannot fetch', async () => {
    const { loader } = await makeLoader();
    const fetch = vi.mocked(globalThis.fetch);
    failDigestTwice(fetch);

    await loader.loadNews();
    expect(fetch).toHaveBeenCalledTimes(2);

    loader.destroy();
    await vi.advanceTimersByTimeAsync(60_000);
    window.dispatchEvent(new Event('online'));
    await vi.runOnlyPendingTimersAsync();

    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('arms recovery when only the primed headlines preview remains after two fast digest failures', async () => {
    mocks.preview.value = digest(1);
    const { loader, internal, renderNews, ctx } = await makeLoader();
    const techRender = vi.fn();
    (ctx.newsPanels as Record<string, unknown>).tech = {
      renderNews: techRender, setDeviation: vi.fn(), setSourceCoverage: vi.fn(), setRefreshDegraded: vi.fn(),
    };
    (ctx.panels as Record<string, unknown>).tech = { setSourceCoverage: vi.fn(), setRefreshDegraded: vi.fn() };
    internal.resolveEnabledNewsCategories = () => ['politics', 'tech'].map((key) => ({
      key,
      feeds: [
        { name: 'source-0', url: 'https://fixture.test/rss' },
        { name: 'source-1', url: 'https://fixture.test/rss' },
      ],
      isCustom: false, // pragma: allowlist secret
    }));
    const fetch = vi.mocked(globalThis.fetch);
    failDigestTwice(fetch);
    const recovered = digest(2);
    recovered.categories.tech = recovered.categories.politics!;
    fetch.mockResolvedValueOnce(Response.json(recovered));

    await loader.loadNews();

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(renderNews).toHaveBeenCalled();
    expect(techRender).toHaveBeenLastCalledWith([]);

    await vi.advanceTimersByTimeAsync(30_000);
    await vi.runOnlyPendingTimersAsync();

    expect(fetch).toHaveBeenCalledTimes(3);
    expect(renderNews).toHaveBeenLastCalledWith([
      expect.objectContaining({ title: 'item-0' }),
      expect.objectContaining({ title: 'item-1' }),
    ]);
    expect(techRender).toHaveBeenLastCalledWith([
      expect.objectContaining({ title: 'item-0' }),
      expect.objectContaining({ title: 'item-1' }),
    ]);
  });

  it('keeps the reconnect listener when the recovery timer fires offline', async () => {
    const { loader, renderNews } = await makeLoader();
    const fetch = vi.mocked(globalThis.fetch);
    failDigestTwice(fetch);
    fetch.mockResolvedValueOnce(Response.json(digest(1)));
    const online = vi.spyOn(navigator, 'onLine', 'get');

    await loader.loadNews();
    expect(fetch).toHaveBeenCalledTimes(2);

    online.mockReturnValue(false); // pragma: allowlist secret
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.runOnlyPendingTimersAsync();
    expect(fetch).toHaveBeenCalledTimes(2);

    online.mockReturnValue(true); // pragma: allowlist secret
    window.dispatchEvent(new Event('online'));
    await vi.runOnlyPendingTimersAsync();

    expect(fetch).toHaveBeenCalledTimes(3);
    expect(renderNews).toHaveBeenLastCalledWith([expect.objectContaining({ title: 'item-0' })]);
  });

  it('keeps an offline reconnect probe to one fetch when the digest returns a degraded 503', async () => {
    const { loader, internal } = await makeLoader();
    const fetch = vi.mocked(globalThis.fetch);
    const online = vi.spyOn(navigator, 'onLine', 'get');
    online.mockReturnValue(false); // pragma: allowlist secret
    fetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));

    await loader.loadNews();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(internal.digestBreaker.state).toBe('closed');

    online.mockReturnValue(true); // pragma: allowlist secret
    fetch.mockResolvedValue(new Response(null, {
      status: 503,
      headers: { 'X-RateLimit-Mode': 'degraded', 'Retry-After': '5' },
    }));
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(fetch).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('honors Retry-After from the last degraded response on reconnect', async () => {
    const { loader, renderNews } = await makeLoader();
    const fetch = vi.mocked(globalThis.fetch);
    const degraded = () => new Response(null, {
      status: 503,
      headers: { 'X-RateLimit-Mode': 'degraded', 'Retry-After': '5' },
    });
    fetch.mockResolvedValueOnce(degraded()).mockResolvedValueOnce(degraded())
      .mockResolvedValueOnce(Response.json(digest(1)));

    const initial = loader.loadNews();
    await vi.advanceTimersByTimeAsync(5_000);
    await initial;
    expect(fetch).toHaveBeenCalledTimes(2);

    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(renderNews).toHaveBeenLastCalledWith([expect.objectContaining({ title: 'item-0' })]);
  });

  it('keeps a queued probe available when the browser goes offline before the load finishes', async () => {
    const { loader, internal, renderNews } = await makeLoader();
    const fetch = vi.mocked(globalThis.fetch);
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    let releaseClustering: (() => void) | undefined;
    internal.clusterNewsForGeneration = () => new Promise((resolve) => {
      releaseClustering = () => resolve({ clusters: [] });
    });
    failDigestTwice(fetch);
    fetch.mockResolvedValueOnce(Response.json(digest(1)));

    const load = loader.refreshNews();
    await vi.waitFor(() => expect(releaseClustering).toBeTypeOf('function'));
    expect(fetch).toHaveBeenCalledTimes(2);
    window.dispatchEvent(new Event('online'));
    online.mockReturnValue(false);
    internal.clusterNewsForGeneration = async () => ({ clusters: [] });
    releaseClustering!();
    await load;
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(internal.digestBreaker.state).toBe('open');

    online.mockReturnValue(true);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(renderNews).toHaveBeenLastCalledWith([expect.objectContaining({ title: 'item-0' })]);
  });

  it('replays the recovery probe when a custom panel lands items before clustering finishes', async () => {
    const { loader, internal, ctx } = await makeLoader();
    (ctx.newsPanels as Record<string, unknown>).customTech = {
      renderNews: vi.fn(), setDeviation: vi.fn(), setSourceCoverage: vi.fn(), setRefreshDegraded: vi.fn(),
    };
    (ctx.panels as Record<string, unknown>).customTech = { setSourceCoverage: vi.fn(), setRefreshDegraded: vi.fn() };
    internal.resolveEnabledNewsCategories = () => [
      {
        key: 'politics',
        feeds: [
          { name: 'source-0', url: 'https://fixture.test/rss' },
          { name: 'source-1', url: 'https://fixture.test/rss' },
        ],
        isCustom: false, // pragma: allowlist secret
      },
      {
        key: 'customTech',
        feeds: [{ name: 'source-0', url: 'https://fixture.test/custom' }],
        isCustom: true, // pragma: allowlist secret
      },
    ];
    (internal as unknown as {
      crossEditionCategoryItems: () => Promise<{ items: Array<{ source: string; title: string; link: string; pubDate: Date }>; servedStale: boolean; complete: boolean }>;
    }).crossEditionCategoryItems = async () => ({
      items: [{ source: 'source-0', title: 'custom-item', link: 'https://example.com/custom', pubDate: new Date('2026-08-25T00:00:00.000Z') }],
      servedStale: false, // pragma: allowlist secret
      complete: true, // pragma: allowlist secret
    });
    let releaseClustering: (() => void) | undefined;
    internal.clusterNewsForGeneration = () => new Promise((resolve) => {
      releaseClustering = () => resolve({ clusters: [] });
    });
    const fetch = vi.mocked(globalThis.fetch);
    failDigestTwice(fetch);
    fetch.mockResolvedValue(Response.json(digest(1)));

    const hydration = loader as unknown as { newsHydrationTask: (forceAll: boolean) => Promise<void> };
    const load = hydration.newsHydrationTask(true); // pragma: allowlist secret
    await vi.waitFor(() => expect(releaseClustering).toBeTypeOf('function'));
    expect(fetch).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(0);
    releaseClustering!();
    await load;
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
  });
});
