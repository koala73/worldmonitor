import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { NewsItem } from '@/types';

const rssMocks = vi.hoisted(() => ({
  fetchFeed: vi.fn(),
}));
const runtimeMocks = vi.hoisted(() => ({
  isDesktopRuntime: vi.fn(() => false),
}));
const rpcMocks = vi.hoisted(() => ({
  listCountryHeadlines: vi.fn(),
}));

vi.mock('@/services/rss', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/rss')>(),
  fetchFeed: rssMocks.fetchFeed,
}));
vi.mock('@/services/runtime', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/runtime')>(),
  isDesktopRuntime: runtimeMocks.isDesktopRuntime,
}));
vi.mock('@/services/generated-rpc-clients', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/generated-rpc-clients')>(),
  NewsServiceClient: class {
    listCountryHeadlines = rpcMocks.listCountryHeadlines;
  },
}));

import { fetchCountryCoverage } from '@/services/country-coverage';
import {
  COVERAGE_CLUSTER_WINDOW_MS,
  clusterCountryTimelineIncidents,
  reconcileCountryTimelineIncidents,
  type CountryTimelineIncident,
} from '../../shared/country-timeline-events';
import { BRIEF_ONLY_RSS_FETCH_POLICY } from '@/services/rss';

function newsItem(
  title: string,
  category: NonNullable<NewsItem['threat']>['category'],
  pubDate: Date,
): NewsItem {
  return {
    source: 'Country coverage: France',
    title,
    link: `https://example.com/${encodeURIComponent(title)}`,
    pubDate,
    isAlert: false,
    threat: {
      level: category === 'military' ? 'high' : 'medium',
      category,
      confidence: 0.9,
      source: 'keyword',
    },
  };
}

describe('country coverage', () => {
  beforeEach(() => {
    rssMocks.fetchFeed.mockReset();
    rpcMocks.listCountryHeadlines.mockReset();
    rpcMocks.listCountryHeadlines.mockResolvedValue({ countries: {} });
    runtimeMocks.isDesktopRuntime.mockReturnValue(false);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keeps reviewed reporting and omits encyclopedia and sports PR from Top News', async () => {
    vi.setSystemTime(new Date('2026-09-01T12:00:00Z'));
    const recent = new Date('2026-08-31T10:00:00Z');
    rssMocks.fetchFeed.mockImplementation(async feed => feed.name === 'Country coverage: Germany' ? [
      newsItem('Germany - Federalism, Democracy, Unity - Britannica', 'general', recent),
      newsItem('Patriots Players Take a Historic Tour of Munich, Germany - Patriots.com', 'general', recent),
      newsItem('Germany reports a rise in factory orders - Reuters', 'economic', recent),
      newsItem('Germany publishes its latest trade figures - CNN', 'economic', recent),
      newsItem('Manufacturers in Germany brace for changes - The New York Times', 'economic', recent),
    ] : []);

    const coverage = await fetchCountryCoverage('Germany');

    expect(coverage.headlines.map(({ title, source }) => ({ title, source }))).toEqual([
      { title: 'Germany reports a rise in factory orders', source: 'Reuters' },
      { title: 'Germany publishes its latest trade figures', source: 'CNN World' },
      { title: 'Manufacturers in Germany brace for changes', source: 'New York Times World' },
    ]);
  });

  it('lets no unrelated story take a headline place', async () => {
    vi.setSystemTime(new Date('2026-09-01T12:00:00Z'));
    const recent = new Date('2026-08-31T10:00:00Z');
    rssMocks.fetchFeed.mockImplementation(async feed => feed.name.startsWith('Country coverage') ? [
      ...Array.from({ length: 6 }, (_, i) => newsItem(`Michael Jordan card ${i} sells at auction - Reuters`, 'general', recent)),
      newsItem('Jordan executes three men over church attack - Reuters', 'conflict', recent),
    ] : []);
    const coverage = await fetchCountryCoverage('Jordan', [], {
      headlineNames: ['Jordan'],
      headlineContextTerms: ['Jordanian', 'Amman'],
      isCountryHeadline: title => !title.startsWith('Michael'),
    });
    expect(coverage.headlines.map(item => item.title)).toEqual(['Jordan executes three men over church attack']);
    const proxyUrl = new URL(rssMocks.fetchFeed.mock.calls[0]![0].url, 'https://worldmonitor.test');
    expect(new URL(proxyUrl.searchParams.get('url')!).searchParams.get('q')).toBe('("Jordan" ("Jordanian" OR "Amman")) when:7d');
  });

  it('loads recent country headlines and maps only timeline event categories', async () => {
    vi.setSystemTime(new Date('2026-09-01T12:00:00Z'));
    const recentMilitary = newsItem(
      'France deploys military units after security alert',
      'military',
      new Date('2026-08-31T10:00:00Z'),
    );
    const recentProtest = newsItem(
      'French unions plan a national protest',
      'protest',
      new Date('2026-08-30T09:00:00Z'),
    );
    const recentEconomic = newsItem(
      'France reports stronger quarterly growth - Reuters',
      'economic',
      new Date('2026-08-29T08:00:00Z'),
    );
    const staleConflict = newsItem(
      'France reviews an older conflict report',
      'conflict',
      new Date('2026-08-20T07:00:00Z'),
    );
    rssMocks.fetchFeed.mockImplementation(async (feed) => (
      feed.name === 'Country events: France'
        ? [recentMilitary, recentProtest, recentEconomic, staleConflict]
        : [recentEconomic, staleConflict]
    ));

    const coverage = await fetchCountryCoverage('France', ['france', 'french', 'paris']);

    expect(rssMocks.fetchFeed).toHaveBeenCalledTimes(2);
    expect(rssMocks.fetchFeed.mock.calls.map(([, options]) => options)).toEqual([
      { policy: BRIEF_ONLY_RSS_FETCH_POLICY, signal: undefined, maxItems: 30 },
      { policy: BRIEF_ONLY_RSS_FETCH_POLICY, signal: undefined },
    ]);
    const queries = rssMocks.fetchFeed.mock.calls.map(([feed]) => {
      const proxyUrl = new URL(feed.url, 'https://worldmonitor.test');
      expect(proxyUrl.pathname).toBe('/api/rss-proxy');
      const feedUrl = new URL(proxyUrl.searchParams.get('url') ?? '');
      expect(feedUrl.hostname).toBe('news.google.com');
      return feedUrl.searchParams.get('q');
    });
    expect(queries).toEqual([
      '"France" when:7d',
      '("France" OR "french" OR "paris") (protest OR demonstration OR riot OR conflict OR attack OR military OR earthquake OR flood OR wildfire) when:7d',
    ]);
    expect(coverage.headlines).toEqual([{
      ...recentEconomic,
      title: 'France reports stronger quarterly growth',
      source: 'Reuters',
    }]);
    expect(coverage.timelineEvents).toEqual([
      {
        timestamp: recentProtest.pubDate.getTime(),
        lane: 'protest',
        label: recentProtest.title,
        severity: 'medium',
      },
      {
        timestamp: recentMilitary.pubDate.getTime(),
        lane: 'military',
        label: recentMilitary.title,
        severity: 'high',
      },
    ]);
  });

  it('clusters same-lane coverage reprints of one incident', async () => {
    vi.setSystemTime(new Date('2026-09-01T12:00:00Z'));
    const first = newsItem(
      'Thousands join Paris protest after police clash',
      'protest',
      new Date('2026-08-31T08:00:00Z'),
    );
    const reprint = newsItem(
      'Crowds join Paris protest after police clash',
      'protest',
      new Date('2026-08-31T10:00:00Z'),
    );
    const laterWording = newsItem(
      'Thousands join the Paris protest after a police clash',
      'protest',
      new Date('2026-08-31T12:00:00Z'),
    );
    laterWording.threat = { ...laterWording.threat!, level: 'high' };
    const distinct = newsItem(
      'French unions plan a national protest next week',
      'protest',
      new Date('2026-08-30T09:00:00Z'),
    );
    rssMocks.fetchFeed.mockImplementation(async (feed) => (
      feed.name === 'Country events: France'
        ? [first, reprint, laterWording, distinct]
        : []
    ));

    const coverage = await fetchCountryCoverage('France');

    expect(coverage.timelineEvents).toEqual([
      {
        timestamp: distinct.pubDate.getTime(),
        lane: 'protest',
        label: distinct.title,
        severity: 'medium',
      },
      {
        timestamp: first.pubDate.getTime(),
        lane: 'protest',
        label: first.title,
        severity: 'high',
      },
    ]);
  });

  it('keeps similar coverage articles in different lanes or outside the window', () => {
    const t0 = Date.parse('2026-08-31T08:00:00Z');
    const protest: CountryTimelineIncident = {
      timestamp: t0,
      lane: 'protest',
      label: 'Thousands join Paris protest after police clash',
      severity: 'medium',
    };
    const conflict: CountryTimelineIncident = {
      timestamp: t0 + 60 * 60 * 1000,
      lane: 'conflict',
      label: 'Thousands join Paris protest after police clash',
      severity: 'high',
    };
    const laterWave: CountryTimelineIncident = {
      timestamp: t0 + COVERAGE_CLUSTER_WINDOW_MS + 1,
      lane: 'protest',
      label: 'Crowds join Paris protest after police clash',
      severity: 'low',
    };

    expect(clusterCountryTimelineIncidents([protest, conflict, laterWave])).toEqual([
      protest,
      conflict,
      laterWave,
    ]);
  });

  it('prefers one structured record over several matching coverage articles', () => {
    const t0 = Date.parse('2026-08-31T08:00:00Z');
    const articles: CountryTimelineIncident[] = [
      {
        timestamp: t0,
        lane: 'protest',
        label: 'Thousands join Paris protest after police clash',
        severity: 'medium',
      },
      {
        timestamp: t0 + 2 * 60 * 60 * 1000,
        lane: 'protest',
        label: 'Crowds join Paris protest after police clash',
        severity: 'medium',
      },
      {
        timestamp: t0 + 4 * 60 * 60 * 1000,
        lane: 'protest',
        label: 'Thousands join the Paris protest after a police clash',
        severity: 'high',
      },
    ];
    const structured: CountryTimelineIncident = {
      timestamp: t0 + 30 * 60 * 1000,
      lane: 'protest',
      label: 'Paris protest after police clash',
      severity: 'high',
    };
    const unrelated: CountryTimelineIncident = {
      timestamp: t0 + 60 * 60 * 1000,
      lane: 'military',
      label: 'France deploys military units after security alert',
      severity: 'high',
    };

    expect(reconcileCountryTimelineIncidents([...articles, unrelated], [structured])).toEqual([
      structured,
      unrelated,
    ]);
  });

  it('routes desktop country feeds through the local RSS proxy', async () => {
    runtimeMocks.isDesktopRuntime.mockReturnValue(true);
    rssMocks.fetchFeed.mockResolvedValue([]);

    await fetchCountryCoverage('France');

    expect(rssMocks.fetchFeed).toHaveBeenCalledTimes(2);
    for (const [feed, options] of rssMocks.fetchFeed.mock.calls) {
      expect(options.policy).toBe(BRIEF_ONLY_RSS_FETCH_POLICY);
      const proxyUrl = new URL(feed.url, 'https://desktop.local');
      expect(proxyUrl.pathname).toBe('/api/rss-proxy');
      expect(new URL(proxyUrl.searchParams.get('url') ?? '').hostname).toBe('news.google.com');
    }
  });

  it('forwards an abort signal and rejects a superseded country request', async () => {
    const controller = new AbortController();
    let releaseFirst!: () => void;
    const firstHold = new Promise<NewsItem[]>(resolve => {
      releaseFirst = () => resolve([]);
    });
    rssMocks.fetchFeed.mockImplementation((_feed, options) => {
      if (options?.signal?.aborted) {
        return Promise.reject(new DOMException('The operation was aborted.', 'AbortError'));
      }
      return firstHold;
    });

    const pending = fetchCountryCoverage('France', [], { signal: controller.signal });
    await vi.waitFor(() => expect(rssMocks.fetchFeed).toHaveBeenCalledTimes(2));
    for (const [, options] of rssMocks.fetchFeed.mock.calls) {
      expect(options.signal).toBe(controller.signal);
      expect(options.policy).toBe(BRIEF_ONLY_RSS_FETCH_POLICY);
    }

    controller.abort();
    releaseFirst();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('sorts headlines newest-first before applying the limit so same-day items beat older relevance hits', async () => {
    vi.setSystemTime(new Date('2026-09-01T12:00:00Z'));
    const older = Array.from({ length: 5 }, (_, i) => newsItem(
      `France older story ${i + 1} - Reuters`,
      'economic',
      new Date(`2026-08-26T0${i}:00:00Z`),
    ));
    const sameDay = newsItem(
      'France same-day breakthrough - Reuters',
      'economic',
      new Date('2026-08-31T11:30:00Z'),
    );
    rssMocks.fetchFeed.mockImplementation(async (feed) => (
      feed.name === 'Country coverage: France' ? [...older, sameDay] : []
    ));

    const coverage = await fetchCountryCoverage('France');

    expect(coverage.headlines[0]?.title).toBe('France same-day breakthrough');
    expect(coverage.headlines).toHaveLength(5);
  });

  it('merges same-day server country-headline pool items when countryCode is passed', async () => {
    vi.setSystemTime(new Date('2026-09-01T12:00:00Z'));
    const olderGoogle = newsItem(
      'Ivory Coast cocoa update - Reuters',
      'economic',
      new Date('2026-08-26T08:00:00Z'),
    );
    rssMocks.fetchFeed.mockImplementation(async (feed) => (
      feed.name === "Country coverage: Cote d'Ivoire" ? [olderGoogle] : []
    ));
    rpcMocks.listCountryHeadlines.mockResolvedValue({
      countries: {
        CI: {
          items: [
            {
              source: 'BBC',
              title: "Cote d'Ivoire launches port upgrade &#8211; talks - BBC",
              link: 'https://example.com/ci-same-day',
              publishedAt: Date.parse('2026-08-31T11:00:00Z'),
            },
          ],
        },
      },
    });

    const coverage = await fetchCountryCoverage("Cote d'Ivoire", [], { countryCode: 'CI' });

    expect(rpcMocks.listCountryHeadlines).toHaveBeenCalledWith({ countryCodes: ['CI'] }, { signal: expect.any(AbortSignal) });
    expect(coverage.headlines.map(h => h.title)).toEqual([
      "Cote d'Ivoire launches port upgrade \u2013 talks",
      'Ivory Coast cocoa update',
    ]);
    expect(coverage.headlines[0]?.source).toBe('BBC');
  });

  it('does not let 5 pool headlines crowd out distinct Google News headlines', async () => {
    vi.setSystemTime(new Date('2026-09-01T12:00:00Z'));
    const googleStory = newsItem(
      'France distinct Google News story - Reuters',
      'economic',
      new Date('2026-08-31T08:00:00Z'),
    );
    googleStory.link = 'https://example.com/google-distinct';
    rssMocks.fetchFeed.mockImplementation(async (feed) => (
      feed.name === 'Country coverage: France' ? [googleStory] : []
    ));
    rpcMocks.listCountryHeadlines.mockResolvedValue({
      countries: {
        FR: {
          items: Array.from({ length: 5 }, (_, i) => ({
            source: 'BBC',
            title: `France pool story ${i + 1}`,
            link: `https://example.com/pool-${i + 1}`,
            publishedAt: Date.parse(`2026-08-31T1${i}:00:00Z`),
          })),
        },
      },
    });

    const coverage = await fetchCountryCoverage('France', [], { countryCode: 'FR' });

    expect(coverage.headlines.some(h => h.link === 'https://example.com/google-distinct')).toBe(true);
    expect(coverage.headlines).toHaveLength(6);
  });

  describe('when the server headline pool does not answer', () => {
    const google = () => newsItem('France reports stronger quarterly growth - Reuters', 'economic', new Date('2026-08-31T08:00:00Z'));
    let warn: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      vi.setSystemTime(new Date('2026-09-01T12:00:00Z'));
      warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      rssMocks.fetchFeed.mockImplementation(async (feed) => (feed.name === 'Country coverage: France' ? [google()] : []));
    });

    it.each([
      ['a server error', new Error('503')],
      ['its own deadline (Chromium)', new DOMException('signal timed out', 'TimeoutError')],
      ['its own deadline (Safari reports AbortError)', new DOMException('Fetch is aborted', 'AbortError')],
    ])('keeps the Google News headlines after %s', async (_label, error) => {
      rpcMocks.listCountryHeadlines.mockRejectedValue(error);
      const coverage = await fetchCountryCoverage('France', [], { countryCode: 'FR', signal: new AbortController().signal });
      expect(coverage.headlines.map(item => item.title)).toEqual(['France reports stronger quarterly growth']);
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('reports a pool the server calls unavailable, and stays quiet when the country has no match', async () => {
      rpcMocks.listCountryHeadlines.mockResolvedValue({ countries: {}, state: 'unavailable' });
      await fetchCountryCoverage('France', [], { countryCode: 'FR' });
      expect(warn).toHaveBeenCalledTimes(1);
      rpcMocks.listCountryHeadlines.mockResolvedValue({ countries: {}, state: 'complete' });
      await fetchCountryCoverage('France', [], { countryCode: 'FR' });
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('rejects when the caller moved to another country', async () => {
      const controller = new AbortController();
      rpcMocks.listCountryHeadlines.mockImplementation(() => {
        controller.abort();
        return Promise.reject(new DOMException('The operation was aborted.', 'AbortError'));
      });
      await expect(fetchCountryCoverage('France', [], { countryCode: 'FR', signal: controller.signal }))
        .rejects.toMatchObject({ name: 'AbortError' });
      expect(warn).not.toHaveBeenCalled();
    });

    // The generated client is loaded on first use, so the call can stall before any request exists.
    it('gives up on a pool whose client never loads, and cancels the late request', async () => {
      const deadlines: number[] = [];
      const deadline = new AbortController();
      vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => { deadlines.push(ms); return deadline.signal; });
      rpcMocks.listCountryHeadlines.mockReturnValue(new Promise(() => {}));
      const pending = fetchCountryCoverage('France', [], { countryCode: 'FR' });
      expect(deadlines).toEqual([8_000]);
      deadline.abort(new DOMException('signal timed out', 'TimeoutError'));
      const coverage = await pending;
      expect(coverage.headlines.map(item => item.title)).toEqual(['France reports stronger quarterly growth']);
      expect(rpcMocks.listCountryHeadlines.mock.calls[0]![1].signal.aborted).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('passes the caller\'s cancellation to the pool request', async () => {
      const caller = new AbortController();
      rpcMocks.listCountryHeadlines.mockReturnValue(new Promise(() => {}));
      const pending = fetchCountryCoverage('France', [], { countryCode: 'FR', signal: caller.signal });
      const { signal } = rpcMocks.listCountryHeadlines.mock.calls[0]![1];
      expect(signal.aborted).toBe(false);
      caller.abort();
      expect(signal.aborted).toBe(true);
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      expect(warn).not.toHaveBeenCalled();
    });
  });
});
