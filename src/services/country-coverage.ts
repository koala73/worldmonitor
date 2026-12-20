import type { NewsItem } from '@/types';
import { rssProxyUrl } from '@/utils';
import { effectivePubDateMs } from './feed-date';
import { BRIEF_ONLY_RSS_FETCH_POLICY, fetchFeed } from './rss';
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

export async function fetchCountryCoverage(
  country: string,
  searchTerms: string[] = [],
  options: {
    signal?: AbortSignal;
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
  const [headlineItems, eventItems] = await Promise.all([
    fetchFeed({
      name: `Country coverage: ${country}`,
      url: rssProxyUrl(googleNewsSearchFeedUrl(countryHeadlineQuery(options.headlineNames ?? [country], options.headlineContextTerms))),
    }, { ...feedOptions, maxItems: COUNTRY_HEADLINE_CANDIDATES }),
    fetchFeed({
      name: `Country events: ${country}`,
      url: rssProxyUrl(googleNewsSearchFeedUrl(`(${eventTerms}) (${COUNTRY_COVERAGE_EVENT_QUERY}) when:7d`)),
    }, feedOptions),
  ]);
  throwIfAborted(options.signal);
  const cutoff = Date.now() - SEVEN_DAYS_MS;
  const headlines = headlineItems
    .filter(item => effectivePubDateMs(item) >= cutoff)
    .map(normalizeGoogleNewsItem)
    .filter(item => options.isCountryHeadline?.(item.title) ?? true)
    // Keyword search also returns reference pages and promotional material.
    .flatMap(item => {
      if (hasReviewedSourceType(item.source)) return [item];
      const source = HEADLINE_PUBLISHER_ALIASES.get(item.source.toLowerCase());
      return source && hasReviewedSourceType(source) ? [{ ...item, source }] : [];
    })
    .slice(0, COUNTRY_HEADLINE_LIMIT);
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
