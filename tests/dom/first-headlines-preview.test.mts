/**
 * The data loader shows the primed World News category (first-headlines-
 * prefetch.ts) in the real panel while the full digest is still loading, and
 * never mistakes it for a loaded digest.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppContext } from '@/app/app-context';
import type { ListFeedDigestResponse } from '@/generated/client/worldmonitor/news/v1/service_client';

const mocks = vi.hoisted(() => ({
  preview: { value: null as unknown },
}));

vi.mock('@/services/analysis-worker', () => ({
  analysisWorker: { clusterNews: vi.fn(), analyzeCorrelations: vi.fn() },
}));
vi.mock('@/services/first-headlines-prefetch', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/first-headlines-prefetch')>(),
  primedFirstHeadlines: () => mocks.preview.value,
}));

const { DataLoaderManager, withFirstHeadlinesPreview } = await import('@/app/data-loader');

type Selection = { digest: ListFeedDigestResponse; servedStale: boolean } | null;

interface LoaderInternals {
  digestFirstPaintGraceMs: number;
  loadPersistedDigest(key?: string): Promise<ListFeedDigestResponse | null>;
  persistDigest(key: string, data: ListFeedDigestResponse): void;
  tryFetchDigest(): Promise<Selection>;
  resolveEnabledNewsCategories(): Array<{ key: string; feeds: Array<{ name: string; url: string }>; isCustom: boolean }>;
  loadIntelNews(): Promise<unknown[]>;
  clusterNewsForGeneration(): Promise<{ clusters: unknown[] }>;
  shouldHydrateNews(forceAll: boolean): boolean;
  loadNews(): Promise<void>;
}

const digest = (categories: Record<string, string[]>, generatedAt = '2026-12-07T10:00:00.000Z'): ListFeedDigestResponse => ({
  categories: Object.fromEntries(Object.entries(categories).map(([key, titles]) => [key, {
    items: titles.map((title, i) => ({
      source: 'BBC World',
      title,
      link: `https://example.com/${key}/${i}`,
      publishedAt: Date.UTC(2026, 11, 7, 9, 0, i),
    })),
  }])),
  feedStatuses: {},
  generatedAt,
}) as unknown as ListFeedDigestResponse;

const titlesOf = (d: ListFeedDigestResponse | null, key: string) => d?.categories[key]?.items.map((item) => item.title);

describe('withFirstHeadlinesPreview', () => {
  const preview = digest({ politics: ['fresh'] });

  it('returns the saved digest untouched without a preview', () => {
    const saved = digest({ politics: ['old'] }, 'earlier');
    expect(withFirstHeadlinesPreview(saved, null)).toBe(saved);
    expect(withFirstHeadlinesPreview(null, null)).toBeNull();
  });

  it('returns the preview itself on a first visit, so the caller can tell it from a landed digest', () => {
    expect(withFirstHeadlinesPreview(null, preview)).toBe(preview);
  });

  it('lays the fresher category over a saved digest and keeps the rest of it', () => {
    const saved = digest({ politics: ['old'], tech: ['kept'] }, 'earlier');
    const merged = withFirstHeadlinesPreview(saved, preview)!;
    expect(merged).not.toBe(preview);
    expect(titlesOf(merged, 'politics')).toEqual(['fresh']);
    expect(titlesOf(merged, 'tech')).toEqual(['kept']);
    expect(merged.generatedAt).toBe('earlier');
    expect(titlesOf(saved, 'politics')).toEqual(['old']);
  });
});

describe('a news load that starts from the primed headlines', () => {
  function makeLoader(fetchDigest: () => Promise<Selection>) {
    const politics = { renderNews: vi.fn(), renderFilteredEmpty: vi.fn(), setRefreshDegraded: vi.fn(), setDeviation: vi.fn(), showError: vi.fn() };
    const tech = { renderNews: vi.fn(), renderFilteredEmpty: vi.fn(), setRefreshDegraded: vi.fn(), setDeviation: vi.fn(), showError: vi.fn() };
    const panels = { politics, tech };
    const ctx = {
      statusPanel: { updateDigestCoverage: vi.fn(), updateFeed: vi.fn(), updateApi: vi.fn() },
      disabledSources: new Set<string>(),
      newsCategoryPanelKeys: new Map<string, string>(),
      newsPanels: panels,
      panels,
      panelSettings: {},
      newsByCategory: {},
      currentTimeRange: 'all',
      initialLoadComplete: false,
      allNews: [],
      latestClusters: [],
      latestPredictions: [],
      latestMarkets: [],
      clustersSettled: false,
      monitors: [],
      inFlight: new Set<string>(),
    } as unknown as AppContext;
    const loader = new DataLoaderManager(ctx, { renderCriticalBanner: () => undefined, refreshOpenCountryBrief: () => undefined });
    const internal = loader as unknown as LoaderInternals;
    internal.persistDigest = vi.fn();
    internal.loadPersistedDigest = vi.fn().mockResolvedValue(null);
    internal.tryFetchDigest = fetchDigest;
    internal.resolveEnabledNewsCategories = () => ['politics', 'tech'].map((key) => ({
      key, feeds: [{ name: 'BBC World', url: 'https://feeds.example/bbc' }], isCustom: false,
    }));
    internal.loadIntelNews = async () => [];
    internal.clusterNewsForGeneration = async () => ({ clusters: [] });
    return { internal, politics, tech, ctx };
  }
  const renderedTitles = (panel: { renderNews: ReturnType<typeof vi.fn> }) =>
    panel.renderNews.mock.calls.map((call) => (call[0] as Array<{ title: string }>).map((item) => item.title));
  const lastRendered = (panel: { renderNews: ReturnType<typeof vi.fn> }) => renderedTitles(panel).slice(-1)[0];

  beforeEach(() => {
    mocks.preview.value = digest({ politics: ['primed headline'] });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })));
    // The loader warns about each missing digest and the absent IndexedDB.
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  it('shows the primed headlines while the digest is in flight, then the digest', async () => {
    let deliver!: (selection: Selection) => void;
    const { internal, politics, tech } = makeLoader(() => new Promise((resolve) => { deliver = resolve; }));
    internal.digestFirstPaintGraceMs = 0;

    const load = internal.loadNews();
    await vi.waitFor(() => expect(renderedTitles(politics)).toEqual([['primed headline']]));
    expect(tech.renderNews).not.toHaveBeenCalled();

    deliver({ digest: digest({ politics: ['live headline'], tech: ['live tech'] }), servedStale: false });
    await load;

    expect(lastRendered(politics)).toEqual(['live headline']);
    expect(lastRendered(tech)).toEqual(['live tech']);
    expect(internal.shouldHydrateNews(false), 'a landed digest must not be reloaded').toBe(false);
  });

  it('stays retryable when the digest fails at once and the primed headlines are all it has', async () => {
    const { internal, politics } = makeLoader(async () => null);

    await internal.loadNews();

    expect(renderedTitles(politics)).toContainEqual(['primed headline']);
    expect(internal.shouldHydrateNews(false), 'the preview must not count as a loaded digest').toBe(true);
  });

  it('stays retryable when the digest fails after the primed headlines were shown', async () => {
    let deliver!: (selection: Selection) => void;
    const { internal, politics } = makeLoader(() => new Promise((resolve) => { deliver = resolve; }));
    internal.digestFirstPaintGraceMs = 0;

    const load = internal.loadNews();
    await vi.waitFor(() => expect(renderedTitles(politics)).toEqual([['primed headline']]));
    deliver(null);
    await load;

    expect(lastRendered(politics), 'the headlines stay on screen through the outage').toEqual(['primed headline']);
    expect(internal.shouldHydrateNews(false), 'stale preview rows must not count as a loaded digest').toBe(true);
  });

  it('keeps the existing behaviour without primed headlines', async () => {
    mocks.preview.value = null;
    const { internal, politics } = makeLoader(async () => ({ digest: digest({ politics: ['live headline'], tech: [] }), servedStale: false }));

    await internal.loadNews();

    expect(renderedTitles(politics)).toEqual([['live headline']]);
    expect(internal.shouldHydrateNews(false)).toBe(false);
  });
});
