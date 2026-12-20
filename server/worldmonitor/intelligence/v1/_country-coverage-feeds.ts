/**
 * The coverage half of GetCountryCoverage (#7526): the same two Google News
 * queries the country panel runs, parsed and labelled via shared rules in
 * `shared/country-coverage-rules.ts`.
 *
 * Transport differs: the browser goes through the RSS proxy, while the server
 * fetches through `fetchAndParseRss` (direct, then relay). Both end at the
 * same Google News URL and both cap a feed at 5 items.
 */

import {
  fetchAndParseRss,
  type ParsedItem,
  type ParseResult,
} from '../../news/v1/list-feed-digest';
import type { ServerFeed } from '../../news/v1/_feeds';
import { classifyByKeyword, type ThreatClassification } from '../../../../shared/threat-keyword-classifier';
import { clusterCountryTimelineIncidents } from '../../../../shared/country-timeline-events';
import type { CountryTimelineIncident } from '../../../../shared/country-timeline-events';
import { getCountryHeadlineContextTerms, getCountryHeadlineNames, isCountryHeadline, isCountryMentioned } from '../../../../shared/country-headline-match';
import {
  COUNTRY_COVERAGE_EVENT_QUERY,
  COUNTRY_COVERAGE_TIMELINE_LANES,
  buildCountryEventQueryTerms as buildEventQueryTerms,
  countryCoverageTimelineSeverity as timelineSeverity,
  countryHeadlineQuery,
  googleNewsSearchFeedUrl as googleNewsFeedUrl,
  splitGoogleNewsTitle,
} from '../../../../shared/country-coverage-rules';

export { buildEventQueryTerms, splitGoogleNewsTitle };

/**
 * The panel classifies with SITE_VARIANT, which is 'full' for the app that owns
 * the country panel. The tech variant has no country panel, so pinning 'full'
 * here cannot diverge from a variant a user could actually be looking at.
 */
const CLASSIFIER_VARIANT = 'full';

export function countryHeadlineFeed(country: string, code = ''): ServerFeed {
  return {
    name: `Country coverage: ${country}`,
    url: googleNewsFeedUrl(countryHeadlineQuery(getCountryHeadlineNames(country, code), getCountryHeadlineContextTerms(code))),
  };
}

export function countryEventFeed(country: string, searchTerms: readonly string[]): ServerFeed {
  return {
    name: `Country events: ${country}`,
    url: googleNewsFeedUrl(`(${buildEventQueryTerms(country, searchTerms)}) (${COUNTRY_COVERAGE_EVENT_QUERY}) when:7d`),
  };
}

export interface CoverageHeadline {
  title: string;
  url: string;
  source: string;
  publishedAtMs: number;
  threat: ThreatClassification;
}

export interface CoverageFetch {
  headlines: CoverageHeadline[];
  incidents: CountryTimelineIncident[];
  /** Raw parse results, so the caller can report per-feed status. */
  headlineResult: ParseResult;
  eventResult: ParseResult;
}

/**
 * Turn one parsed coverage article into a timeline incident, exactly as the
 * panel does: the threat is classified from the RAW title (rss.ts classifies
 * before normalization) while the label is the NORMALIZED title
 * (country-coverage.ts labels after it). Articles whose category has no lane
 * are dropped.
 */
function toIncident(item: ParsedItem): CountryTimelineIncident | null {
  const threat = classifyByKeyword(item.title, CLASSIFIER_VARIANT);
  const lane = COUNTRY_COVERAGE_TIMELINE_LANES[threat.category];
  if (!lane) return null;
  return {
    timestamp: item.publishedAt,
    lane,
    label: splitGoogleNewsTitle(item.title).title,
    severity: timelineSeverity(threat.level),
  };
}

/**
 * Fetch both country feeds and reduce them to the panel's pre-clustering state.
 *
 * `cutoffMs` applies the caller's window. The upstream query is pinned to
 * `when:7d`, so a narrower window only ever removes items here — it never asks
 * Google for more.
 */
export async function fetchCountryCoverageFeeds(
  country: string,
  code: string,
  searchTerms: readonly string[],
  cutoffMs: number,
  signal: AbortSignal,
  // Injectable so a test can drive the real pipeline — cutoff, country gate,
  // classifier, lane map, clustering — without a network. An ESM namespace is
  // read-only, so this cannot be stubbed from the outside.
  fetchFeed: typeof fetchAndParseRss = fetchAndParseRss,
): Promise<CoverageFetch> {
  const [headlineResult, eventResult] = await Promise.all([
    fetchFeed(countryHeadlineFeed(country, code), CLASSIFIER_VARIANT, signal),
    fetchFeed(countryEventFeed(country, searchTerms), CLASSIFIER_VARIANT, signal),
  ]);

  const headlines: CoverageHeadline[] = [];
  for (const item of headlineResult.items) {
    if (item.publishedAt < cutoffMs) continue;
    const { title, source } = splitGoogleNewsTitle(item.title);
    // The panel filters the lazy headline list with isCountryHeadline so a
    // story that merely name-drops the country cannot replace the eager list.
    if (!isCountryHeadline(title, country, code)) continue;
    headlines.push({
      title,
      url: item.link,
      source: source || item.originPublisher || item.source,
      publishedAtMs: item.publishedAt,
      threat: classifyByKeyword(item.title, CLASSIFIER_VARIANT),
    });
  }
  headlines.sort((a, b) => b.publishedAtMs - a.publishedAtMs);

  const parsed: CountryTimelineIncident[] = [];
  for (const item of eventResult.items) {
    if (item.publishedAt < cutoffMs) continue;
    const incident = toIncident(item);
    if (incident) parsed.push(incident);
  }

  // ORDER IS LOAD-BEARING: cluster FIRST, then drop clusters whose label does
  // not mention the country. The panel runs it in exactly this order —
  // fetchCountryCoverage clusters (country-coverage.ts) and country-intel.ts
  // filters the clustered result with hasCountryTerm afterwards.
  //
  // Filtering first would change the answer, not just the order. A cluster is
  // represented by its EARLIEST member, so when two outlets carry one incident
  // and only the later headline names the country, filtering first keeps that
  // later headline as its own incident while the panel drops the whole cluster
  // (its representative never mentions the country). Same snapshot, different
  // timeline.
  const incidents = clusterCountryTimelineIncidents(parsed)
    .filter(incident => isCountryMentioned(incident.label, country, code));

  return { headlines, incidents, headlineResult, eventResult };
}
