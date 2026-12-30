import type { NewsItem } from '@/types';
import { SITE_VARIANT } from '@/config';
import { rssProxyUrl } from '@/utils';
import { decodeHtmlEntities } from '@/utils/html-entities';
import { withoutOwnSourceSuffix } from '@/utils/headline-title';
import { NewsServiceClient } from '@/services/generated-rpc-clients';
import { getRpcBaseUrl } from '@/services/rpc-client';
import { combineAbortSignals, createTimeoutSignal } from '@/services/timeout-signal';
import { effectivePubDateMs } from './feed-date';
import { BRIEF_ONLY_RSS_FETCH_POLICY, fetchFeed } from './rss';
import { classifyByKeyword } from './threat-classifier';
import { hasReviewedSourceType } from '../../shared/source-provenance';
import {
  clusterCountryTimelineIncidents,
  type CountryTimelineIncident,
} from '../../shared/country-timeline-events';
import {
  COUNTRY_COVERAGE_EVENT_QUERY,
  COUNTRY_COVERAGE_TIMELINE_LANES,
  buildCountryEventQueryTerms,
  countryCoverageTimelineSeverity,
  countryHeadlineQuery,
  googleNewsSearchFeedUrl,
  splitGoogleNewsTitle,
} from '../../shared/country-coverage-rules';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const COUNTRY_HEADLINE_CANDIDATES = 30;
const COUNTRY_HEADLINE_LIMIT = 5;
/** The Google News headlines wait for the pool, so a stalled read must give up. */
const COUNTRY_POOL_TIMEOUT_MS = 8_000;
const HEADLINE_PUBLISHER_ALIASES = new Map([
  ['cnn', 'CNN World'],
  ['the new york times', 'New York Times World'],
  ['new york times', 'New York Times World'],
]);

export type CountryCoverageEvent = CountryTimelineIncident;

export interface CountryCoverage {
  headlines: NewsItem[];
  timelineEvents: CountryCoverageEvent[];
}

function normalizeGoogleNewsItem(item: NewsItem): NewsItem {
  const { title, source } = splitGoogleNewsTitle(item.title);
  if (!source && title === item.title) return item;
  return {
    ...item,
    title,
    source,
  };
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  throw new DOMException('The operation was aborted.', 'AbortError');
}

let countryHeadlinesClient: InstanceType<typeof NewsServiceClient> | null = null;

function getCountryHeadlinesClient(): InstanceType<typeof NewsServiceClient> {
  countryHeadlinesClient ??= new NewsServiceClient(getRpcBaseUrl(), {
    fetch: (...args) => globalThis.fetch(...args),
  });
  return countryHeadlinesClient;
}

async function fetchCountryPoolHeadlines(countryCode: string, signal?: AbortSignal): Promise<NewsItem[]> {
  const code = countryCode.trim().toUpperCase();
  if (!code) return [];
  // The first call also loads the client, which no signal can interrupt, so race the whole call.
  const deadline = createTimeoutSignal(COUNTRY_POOL_TIMEOUT_MS);
  const bounded = signal ? combineAbortSignals([signal, deadline]) : deadline;
  const expired = new Promise<never>((_, reject) => {
    bounded.addEventListener('abort', () => reject(bounded.reason), { once: true });
  });
  try {
    const response = await Promise.race([
      getCountryHeadlinesClient().listCountryHeadlines({ countryCodes: [code] }, { signal: bounded }),
      expired,
    ]);
    if (response.state === 'unavailable') console.warn(`[country-coverage] headline pool unavailable for ${code}`);
    const items = response.countries?.[code]?.items ?? [];
    return items.map((row) => {
      const title = withoutOwnSourceSuffix(decodeHtmlEntities(row.title), row.source);
      return {
        source: row.source,
        title,
        link: row.link,
        pubDate: new Date(row.publishedAt),
        isAlert: false,
        threat: classifyByKeyword(title, SITE_VARIANT),
      };
    });
  } catch (error) {
    // Only the caller's own abort ends the request. Safari reports the deadline as an AbortError too.
    if (signal?.aborted) throw error;
    console.warn(`[country-coverage] headline pool failed for ${code}:`, error);
    return [];
  }
}

export async function fetchCountryCoverage(
  country: string,
  searchTerms: string[] = [],
  options: {
    signal?: AbortSignal;
    /** ISO-2 country code for reading the server's cached country-headline pool. */
    countryCode?: string;
    /** Names to search headlines for, when the display name is not one news uses. */
    headlineNames?: readonly string[];
    /** Country-disambiguating terms when the country name is also a common person's name. */
    headlineContextTerms?: readonly string[];
    /** Applied before the headline limit, so unrelated stories cannot fill it. */
    isCountryHeadline?: (title: string) => boolean;
  } = {},
): Promise<CountryCoverage> {
  throwIfAborted(options.signal);
  const eventTerms = buildCountryEventQueryTerms(country, searchTerms);

  const feedOptions = {
    policy: BRIEF_ONLY_RSS_FETCH_POLICY,
    signal: options.signal,
  };
  const [headlineItems, eventItems, poolHeadlines] = await Promise.all([
    fetchFeed({
      name: `Country coverage: ${country}`,
      url: rssProxyUrl(googleNewsSearchFeedUrl(countryHeadlineQuery(options.headlineNames ?? [country], options.headlineContextTerms))),
    }, { ...feedOptions, maxItems: COUNTRY_HEADLINE_CANDIDATES }),
    fetchFeed({
      name: `Country events: ${country}`,
      url: rssProxyUrl(googleNewsSearchFeedUrl(`(${eventTerms}) (${COUNTRY_COVERAGE_EVENT_QUERY}) when:7d`)),
    }, feedOptions),
    options.countryCode ? fetchCountryPoolHeadlines(options.countryCode, options.signal) : Promise.resolve([]),
  ]);
  throwIfAborted(options.signal);
  const cutoff = Date.now() - SEVEN_DAYS_MS;
  const googleHeadlines = headlineItems
    .filter(item => effectivePubDateMs(item) >= cutoff)
    .map(normalizeGoogleNewsItem)
    .filter(item => options.isCountryHeadline?.(item.title) ?? true)
    // Keyword search also returns reference pages and promotional material.
    .flatMap(item => {
      if (hasReviewedSourceType(item.source)) return [item];
      const source = HEADLINE_PUBLISHER_ALIASES.get(item.source.toLowerCase());
      return source && hasReviewedSourceType(source) ? [{ ...item, source }] : [];
    });
  const recentPoolHeadlines = poolHeadlines
    .filter(item => effectivePubDateMs(item) >= cutoff)
    .filter(item => options.isCountryHeadline?.(item.title) ?? true);
  const topGoogleHeadlines = [...googleHeadlines]
    .sort((a, b) => effectivePubDateMs(b) - effectivePubDateMs(a))
    .slice(0, COUNTRY_HEADLINE_LIMIT);
  const topPoolHeadlines = [...recentPoolHeadlines]
    .sort((a, b) => effectivePubDateMs(b) - effectivePubDateMs(a))
    .slice(0, COUNTRY_HEADLINE_LIMIT);
  const seenLinks = new Set<string>();
  const headlines = [...topPoolHeadlines, ...topGoogleHeadlines]
    .sort((a, b) => effectivePubDateMs(b) - effectivePubDateMs(a))
    .filter(item => {
      if (seenLinks.has(item.link)) return false;
      seenLinks.add(item.link);
      return true;
    });
  const timelineEvents = clusterCountryTimelineIncidents(
    eventItems
      .filter(item => effectivePubDateMs(item) >= cutoff)
      .map(normalizeGoogleNewsItem)
      .flatMap<CountryCoverageEvent>((item) => {
        const lane = item.threat ? COUNTRY_COVERAGE_TIMELINE_LANES[item.threat.category] : undefined;
        if (!lane) return [];
        return [{
          timestamp: effectivePubDateMs(item),
          lane,
          label: item.title,
          severity: countryCoverageTimelineSeverity(item.threat?.level),
        }];
      }),
  );

  return { headlines, timelineEvents };
}
