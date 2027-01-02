import type {
  CountryHeadline,
  ListCountryHeadlinesRequest,
  ListCountryHeadlinesResponse,
  ServerContext,
} from '../../../../src/generated/server/worldmonitor/news/v1/service_server';
import { readRevokedUrlSet } from '../../../_shared/digest-revocations';
import { markNoCacheResponse } from '../../../_shared/response-headers';
import { getUsageScope } from '../../../_shared/usage';
import { CODE_TOKEN_ALLOWLIST, countryMentionTerms, mentionsCountry, normalizeMentionText, type CountryMentionTerms } from '../../../../shared/country-mention.js';
import { publisherFamilyFor } from '../../../../shared/publisher-families.js';
import { isVerifiableArticleUrl } from '../../../../shared/article-url.js';
import { BACKGROUND_WRITE_TIMEOUT_MS, headlineCatalog, INDEX_WINDOW_MS, readIndex, writeIndex } from './_country-headline-index';
import { INTEL_SOURCES, isLinkAggregatorFeed, isServerFeedReachableForLanguage, VARIANT_FEEDS } from './_feeds';
import { FUTURE_DATE_TOLERANCE_MS, feedRowsWithCountryItems, readFeedBatch, resolveFeedMaxAgeMs, resolveMaxAgeMs, rssFeedCacheKey, rssFeedCountryCacheKey } from './_rss-cache';

const HEADLINE_LIMIT = 5;

function headlineFromCache(value: unknown, source: string, now: number, cutoff: number, revoked: ReadonlySet<string>): CountryHeadline | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  if (row.source !== source || typeof row.title !== 'string' || typeof row.link !== 'string') return null;
  const publisher = row.originPublisherTrusted === true
    ? (typeof row.originPublisher === 'string' ? row.originPublisher.trim() : '')
    : source;
  if (!publisher || publisher.length > 200) return null;
  const title = row.title.replace(/\s+/g, ' ').trim();
  if (!title || title.length > 1000 || title.includes('**') || row.link.length > 2048) return null;
  if (typeof row.publishedAt !== 'number' || !Number.isFinite(row.publishedAt)
    || row.publishedAt <= 0 || row.publishedAt < cutoff || row.publishedAt > now + FUTURE_DATE_TOLERANCE_MS) return null;
  try {
    const url = new URL(row.link);
    if (!isVerifiableArticleUrl(url.href) || url.username || url.password || revoked.has(row.link) || revoked.has(url.href)) return null;
    return { source: publisher, title, link: url.href, publishedAt: row.publishedAt };
  } catch {
    return null;
  }
}

type Countries = ListCountryHeadlinesResponse['countries'];

function requestedCountries(countries: Countries, codes: string[]): Countries {
  const requested: Countries = {};
  for (const code of codes) {
    const bucket = countries[code];
    if (bucket) requested[code] = bucket;
  }
  return requested;
}

function selectHeadlines(items: CountryHeadline[], submittedLinks: Set<string>, terms: CountryMentionTerms[]): Countries {
  const countries: Countries = {};
  // Exclusion scrubbing may insert spaces, but cannot invent the first
  // word of a name. Leave boundaries, casing and ambiguity to the matcher.
  const firstWord = (name: string) => name.split(' ', 1)[0]!;
  const rankings = terms.map(term => ({
    term,
    names: term.names.map(firstWord),
    demonyms: term.demonyms.map(firstWord),
    families: new Set<string>(),
    first: [] as CountryHeadline[],
    rest: [] as CountryHeadline[],
    submitted: [] as CountryHeadline[],
  }));
  const pending = new Set(rankings);
  items.sort((a, b) => b.publishedAt - a.publishedAt || a.link.localeCompare(b.link));
  // Match title first to reuse normalization. Five distinct publishers
  // fix a country's result regardless of later duplicates or submissions.
  for (const item of items) {
    if (!pending.size) break;
    const normalized = normalizeMentionText(item.title);
    for (const rank of pending) {
      const { term, names, demonyms, families, first, rest, submitted } = rank;
      if (!names.some(name => normalized.includes(name))
        && !demonyms.some(name => item.title.includes(name))
        && !CODE_TOKEN_ALLOWLIST.has(term.code)) continue;
      if (!mentionsCountry(item.title, term)) continue;
      if (submittedLinks.has(item.link)) {
        if (submitted.length < HEADLINE_LIMIT) submitted.push(item);
        continue;
      }
      const family = publisherFamilyFor(item.source);
      if (families.has(family)) {
        if (rest.length < HEADLINE_LIMIT) rest.push(item);
      } else {
        families.add(family);
        first.push(item);
        if (first.length === HEADLINE_LIMIT) pending.delete(rank);
      }
    }
  }
  for (const { term, first, rest, submitted } of rankings) {
    const selected = [...first, ...rest, ...submitted].slice(0, HEADLINE_LIMIT);
    if (selected.length) countries[term.code] = { items: selected };
  }
  return countries;
}

export async function listCountryHeadlines(
  ctx: ServerContext,
  req: ListCountryHeadlinesRequest,
): Promise<ListCountryHeadlinesResponse> {
  const codes = [...new Set(req.countryCodes.map(code => code.trim().toUpperCase()).filter(code => /^[A-Z]{2}$/.test(code)))].slice(0, 250);
  const reachable = [...Object.values(VARIANT_FEEDS.full ?? {}).flat(), ...INTEL_SOURCES]
    .filter(feed => isServerFeedReachableForLanguage(feed, 'en'));
  // Link-sharing feeds go last, so a submitted link never claims an article from its publisher's own feed.
  const linkSharing = new Set(reachable.filter(isLinkAggregatorFeed));
  const feeds = [...reachable.filter(feed => !linkSharing.has(feed)), ...linkSharing];
  const now = Date.now();
  const response: ListCountryHeadlinesResponse = {
    countries: {}, state: 'unavailable', feedTotal: feeds.length, feedCached: 0, readAt: new Date(now).toISOString(),
  };
  if (codes.length === 0) return response;
  const maxAge = resolveMaxAgeMs();
  const catalog = process.env.LOCAL_API_MODE !== 'tauri-sidecar'
    ? headlineCatalog(feeds, linkSharing) : null;
  const key = catalog && `news:country-headlines:v1:${catalog.fingerprint}:${maxAge}`;
  const [revoked, rawIndex] = await Promise.all([
    readRevokedUrlSet({ fresh: true }),
    key ? readIndex(key, now) : Promise.resolve(null),
  ]);
  if (!revoked.readable) {
    markNoCacheResponse(ctx.request);
    return response;
  }
  // A revocation can expose a different duplicate or sixth-ranked article.
  // Only reuse snapshots for the empty set, otherwise run the full selection.
  const index = revoked.urls.size === 0 ? rawIndex : null;
  if (index && index !== 'miss') {
    response.readAt = new Date(index.readAt).toISOString();
    response.state = 'complete';
    response.feedCached = feeds.length;
    response.countries = requestedCountries(index.countries, codes);
    return response;
  }
  const keys = [...new Set(feeds.flatMap(feed => [rssFeedCacheKey('full', feed.url), rssFeedCountryCacheKey('full', feed.url)]))];
  let failed = false;
  const cached = await readFeedBatch(keys, () => { failed = true; });
  let expiresAt = now + INDEX_WINDOW_MS;
  const items: CountryHeadline[] = [];
  const seen = new Set<string>();
  const submittedLinks = new Set<string>();
  for (const feed of feeds) {
    const entry = cached.get(rssFeedCacheKey('full', feed.url));
    if (!entry || typeof entry !== 'object' || !('items' in entry) || !Array.isArray(entry.items)) continue;
    response.feedCached++;
    const pool = cached.get(rssFeedCountryCacheKey('full', feed.url)) as { items?: unknown; parsedAt?: unknown } | undefined;
    // Absent pools and older parse generations are normal. Malformed
    // metadata is not a safe basis for caching an empty country.
    if (('parsedAt' in entry && !Number.isFinite(entry.parsedAt))
      || ('countryItems' in entry && !Array.isArray(entry.countryItems))
      || (pool !== undefined && (!Array.isArray(pool?.items) || !Number.isFinite(pool?.parsedAt)))) {
      failed = true;
    }
    const rows = feedRowsWithCountryItems(entry as { items: unknown[] }, pool);
    const feedMaxAge = resolveFeedMaxAgeMs(feed);
    const cutoff = now - feedMaxAge;
    for (const value of rows) {
      // Before filtering or deduplication: even a currently ineligible row
      // can displace another article when a date boundary moves.
      const date = (value as { publishedAt?: unknown } | null)?.publishedAt;
      if (typeof date === 'number' && Number.isFinite(date) && date >= cutoff) {
        const change = date > now + FUTURE_DATE_TOLERANCE_MS
          ? Math.ceil(date - FUTURE_DATE_TOLERANCE_MS) : Math.floor(date + feedMaxAge) + 1;
        expiresAt = Math.min(expiresAt, change);
      }
      const item = headlineFromCache(value, feed.name, now, cutoff, revoked.urls);
      if (!item || seen.has(item.link)) continue;
      seen.add(item.link);
      if (linkSharing.has(feed)) submittedLinks.add(item.link);
      items.push(item);
    }
  }
  cached.clear();
  response.state = response.feedCached === feeds.length ? 'complete' : response.feedCached > 0 ? 'partial' : 'unavailable';
  if (response.state !== 'complete') markNoCacheResponse(ctx.request);
  const fill = index === 'miss' && !failed && response.state === 'complete' && expiresAt > Date.now();
  if (fill && key && catalog) {
    const waitUntil = getUsageScope()?.ctx?.waitUntil;
    if (waitUntil) {
      const requested = selectHeadlines(items, submittedLinks, codes.map(countryMentionTerms));
      const requestedSet = new Set(codes);
      const remainingTerms = catalog.terms.filter(term => !requestedSet.has(term.code));
      const snapshotBase = { ...requested };
      waitUntil(
        // Yield a macrotask so the gateway's microtask chain can serialize and
        // flush the HTTP response before ranking the remaining catalog countries.
        new Promise<void>(resolve => setTimeout(resolve, 0)).then(async () => {
          const rest = remainingTerms.length > 0
            ? selectHeadlines(items, submittedLinks, remainingTerms)
            : {};
          await writeIndex(key, { readAt: now, expiresAt, countries: { ...rest, ...snapshotBase } }, BACKGROUND_WRITE_TIMEOUT_MS);
        }).catch(() => {}),
      );
      response.countries = requested;
      return response;
    }
    const countries = selectHeadlines(items, submittedLinks, catalog.terms);
    await writeIndex(key, { readAt: now, expiresAt, countries });
    response.countries = requestedCountries(countries, codes);
    return response;
  }
  response.countries = selectHeadlines(items, submittedLinks, codes.map(countryMentionTerms));
  return response;
}
