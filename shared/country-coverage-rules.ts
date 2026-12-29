import type { EventCategory, ThreatLevel } from './threat-keyword-classifier';
import type {
  CountryTimelineLane,
  CountryTimelineSeverity,
} from './country-timeline-events';

export const COUNTRY_COVERAGE_EVENT_QUERY =
  'protest OR demonstration OR riot OR conflict OR attack OR military OR earthquake OR flood OR wildfire';

export const COUNTRY_COVERAGE_TIMELINE_LANES: Partial<Record<EventCategory, CountryTimelineLane>> = {
  protest: 'protest',
  conflict: 'conflict',
  terrorism: 'conflict',
  disaster: 'natural',
  environmental: 'natural',
  military: 'military',
};

export function countryCoverageTimelineSeverity(
  level: ThreatLevel | undefined,
): CountryTimelineSeverity {
  if (level === 'critical' || level === 'high' || level === 'medium') return level;
  return 'low';
}

export function googleNewsSearchFeedUrl(query: string): string {
  const feedUrl = new URL('https://news.google.com/rss/search');
  feedUrl.searchParams.set('q', query);
  feedUrl.searchParams.set('hl', 'en-US');
  feedUrl.searchParams.set('gl', 'US');
  feedUrl.searchParams.set('ceid', 'US:en');
  return feedUrl.toString();
}

/** One or more names for the same country, optionally scoped by country context terms, over the last 7 days. */
export function countryHeadlineQuery(
  names: readonly string[],
  contextTerms: readonly string[] = [],
): string {
  const quoted = names.slice(0, 6).map(name => `"${name.replace(/"/g, '')}"`);
  const nameExpr = quoted.length > 1 ? `(${quoted.join(' OR ')})` : quoted[0] ?? '';
  const context = contextTerms.slice(0, 7).map(term => `"${term.replace(/"/g, '')}"`);
  if (context.length === 0 || !nameExpr) return `${nameExpr} when:7d`;
  return `(${nameExpr} (${context.join(' OR ')})) when:7d`;
}

/**
 * Country first, then search terms, de-duplicated case-insensitively, terms of
 * 3+ characters only, capped at 6, each quoted with any embedded quote stripped.
 */
export function buildCountryEventQueryTerms(
  country: string,
  searchTerms: readonly string[],
): string {
  const uniqueTerms = new Map<string, string>();
  for (const rawTerm of [country, ...searchTerms]) {
    const term = rawTerm.trim();
    if (term.length > 2 && !uniqueTerms.has(term.toLowerCase())) {
      uniqueTerms.set(term.toLowerCase(), term);
    }
  }
  return [...uniqueTerms.values()]
    .slice(0, 6)
    .map(term => `"${term.replace(/"/g, '')}"`)
    .join(' OR ');
}

/**
 * Google News appends " - Publisher" to every title. Split on the LAST
 * occurrence so a headline that itself contains " - " keeps its own dash.
 */
export function splitGoogleNewsTitle(rawTitle: string): { title: string; source: string } {
  const publisherSeparator = rawTitle.lastIndexOf(' - ');
  if (publisherSeparator === -1) return { title: rawTitle, source: '' };
  return {
    title: rawTitle.slice(0, publisherSeparator).trim(),
    source: rawTitle.slice(publisherSeparator + 3).trim(),
  };
}
