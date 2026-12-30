/**
 * Live data teasers for the root welcome landing page.
 *
 * Strategy: render the committed fallback (src/generated/teasers.json)
 * immediately, then upgrade each card in place when its live fetch succeeds.
 * Anonymous access uses the same free `wm-session` HttpOnly cookie the
 * dashboard mints on boot (POST /api/wm-session, ref src/services/wm-session.ts
 * in the main package). A card only earns its LIVE badge when the fetch
 * succeeded AND the response doesn't flag itself degraded/stale/rate-limited.
 *
 * The response interfaces below are hand-copied subsets of the dashboard's
 * generated proto-JSON clients (src/generated/client/worldmonitor/...) —
 * pro-test is an isolated package and must not import them directly.
 */

import fallbackJson from '../generated/teasers.json';
import { dedupeByArticleUrl } from '../../../shared/article-identity.js';
import { createTimeoutSignal } from './timeout-signal';

export interface TeaserHeadline {
  title: string;
  source: string;
  /** Article URL. A headline rendered beside a masthead must be checkable (#7608). */
  url: string;
  publishedAt: number;
}

export interface TeaserCiiScore {
  region: string;
  combinedScore: number;
  trend: string;
}

export interface TeaserChokepoint {
  name: string;
  status: string;
  disruptionScore: number;
}

export interface TeaserQuote {
  symbol: string;
  display: string;
  price: number;
  change: number;
  sparkline: number[];
}

export interface TeaserState {
  /** Capture date (YYYY-MM-DD) of the frozen snapshot behind the fallback rows. */
  capturedAt: string;
  headlines: { items: TeaserHeadline[]; live: boolean };
  cii: { items: TeaserCiiScore[]; live: boolean };
  chokepoints: { items: TeaserChokepoint[]; total: number; disrupted: number; live: boolean };
  quotes: { items: TeaserQuote[]; live: boolean };
}

const FETCH_TIMEOUT_MS = 5000;

// Mirrors AGGREGATOR_LINK_HOSTS in scripts/freeze-crawlable-live-pulse.mjs.
// pro-test is an isolated package and cannot import from scripts/, so this list
// is duplicated on purpose — keep the two in step. An aggregator redirect is an
// opaque, expiring URL: the masthead beside it is real but the link does not
// let a reader verify the story, which is the whole point of showing it (#7608).
const AGGREGATOR_LINK_HOSTS = new Set(['news.google.com']);

function articleUrl(link: string | undefined): string {
  if (!link) return '';
  try {
    const parsed = new URL(link);
    const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    return parsed.protocol === 'https:' && hostname && !AGGREGATOR_LINK_HOSTS.has(hostname)
      ? link
      : '';
  } catch {
    return '';
  }
}

interface FallbackShape {
  capturedAt: string;
  headlines: TeaserHeadline[];
  cii: TeaserCiiScore[];
  chokepoints: TeaserChokepoint[];
  chokepointDisrupted: number;
  chokepointTotal: number;
  quotes: TeaserQuote[];
}

const fallback = fallbackJson as unknown as FallbackShape;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * Render a snapshot capture date (YYYY-MM-DD) the way the crawlable corpus
 * names its dates ("Sep 4, 2026") — the homepage badge must read as the same
 * publication event, not a second date dialect (#7654).
 */
export function formatSnapshotDate(capturedAt: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(capturedAt || ''));
  if (!match) return String(capturedAt || '');
  return `${MONTHS[Number(match[2]) - 1]} ${Number(match[3])}, ${match[1]}`;
}

/**
 * The capture date of the committed pulse freeze. `build-welcome-teasers.mjs`
 * writes the same date into the homepage `lastmod` and `dateModified`, so the
 * hero's visible "As of" date reads from here and cannot trail them (#8701).
 */
export const PUBLISHED_PULSE_DATE: string = (fallbackJson as { capturedAt: string }).capturedAt;

// Locale tags whose Intl default differs from the date the copy has always
// shown: day-first English, and Latin digits in Arabic. Every locale also
// forces the Gregorian calendar, which Thai and Persian do not default to.
const HERO_DATE_LOCALES: Record<string, string> = {
  en: 'en-GB',
  ar: 'ar-u-nu-latn',
  zh: 'zh-CN',
};

/**
 * A YYYY-MM-DD capture date as a long localized date ("28 September 2026",
 * "2026年9月28日"). Read in UTC so the prerender and every browser time zone
 * print the same day.
 */
export function formatLocalizedDate(capturedAt: string, language: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(capturedAt || ''))) return String(capturedAt || '');
  return new Intl.DateTimeFormat(HERO_DATE_LOCALES[language] ?? language, {
    calendar: 'gregory',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(`${capturedAt}T00:00:00Z`));
}

const isDisrupted = (c: { status: string }) => c.status !== 'green';

export function getFallbackTeasers(): TeaserState {
  return {
    // The fallback rows are a frozen capture of real published data (#7608),
    // so they carry the capture date for the Published-pulse badge. A card
    // earns LIVE only when its fetch succeeds (see fetchLiveTeasers); until
    // then it is an attributable snapshot, never a sample (#7654).
    capturedAt: fallback.capturedAt,
    headlines: { items: fallback.headlines, live: false },
    cii: { items: fallback.cii, live: false },
    chokepoints: {
      items: fallback.chokepoints,
      // Both halves come from the full capture. Counting `disrupted` off
      // `fallback.chokepoints` — the five rows the card renders — published
      // "5 of 13" into the prerender against a real 7 of 13, because the
      // numerator was capped by the display slice and the denominator was not.
      total: fallback.chokepointTotal,
      disrupted: fallback.chokepointDisrupted,
      live: false,
    },
    quotes: { items: fallback.quotes, live: false },
  };
}

let sessionMinted = false;

async function mintSession(): Promise<void> {
  try {
    const resp = await fetch('/api/wm-session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      signal: createTimeoutSignal(FETCH_TIMEOUT_MS),
    });
    // fetch() resolves on 4xx/5xx too (e.g. CORS-blocked preview domains) —
    // only an OK response means the cookie actually exists, otherwise the
    // 401-retry path in fetchJson would re-mint and re-fire every request.
    if (resp.ok) sessionMinted = true;
  } catch { /* fall back to static teasers */ }
}

async function fetchJson<T>(path: string): Promise<T | null> {
  const doFetch = () => fetch(path, {
    credentials: 'include',
    headers: { Accept: 'application/json' },
    signal: createTimeoutSignal(FETCH_TIMEOUT_MS),
  });
  try {
    let resp = await doFetch();
    if (resp.status === 401 && sessionMinted) {
      // Cookie may have expired between mint and call — re-mint once.
      sessionMinted = false;
      await mintSession();
      if (!sessionMinted) return null;
      resp = await doFetch();
    }
    if (!resp.ok) return null;
    return await resp.json() as T;
  } catch {
    return null;
  }
}

interface RiskScoresResponse {
  ciiScores?: Array<{ region?: string; combinedScore?: number; trend?: string }>;
  degraded?: boolean;
  stale?: boolean;
}

async function fetchCii(): Promise<{ items: TeaserCiiScore[]; live: boolean } | null> {
  const resp = await fetchJson<RiskScoresResponse>('/api/intelligence/v1/get-risk-scores?region=');
  if (!resp || !Array.isArray(resp.ciiScores)) return null;
  const items = resp.ciiScores
    .filter(s => typeof s.region === 'string' && typeof s.combinedScore === 'number')
    .sort((a, b) => (b.combinedScore ?? 0) - (a.combinedScore ?? 0))
    .slice(0, 5)
    .map(s => ({ region: s.region as string, combinedScore: s.combinedScore as number, trend: s.trend ?? '' }));
  if (!items.length) return null;
  return { items, live: !resp.degraded && !resp.stale };
}

interface ChokepointStatusResponse {
  chokepoints?: Array<{ name?: string; status?: string; disruptionScore?: number }>;
  fetchedAt?: string;
}

// get-chokepoint-status caches for five minutes and health allows 60.
const CHOKEPOINT_FRESH_MS = 60 * 60 * 1000;

async function fetchChokepoints(): Promise<{ items: TeaserChokepoint[]; total: number; disrupted: number; live: boolean } | null> {
  const resp = await fetchJson<ChokepointStatusResponse>('/api/supply-chain/v1/get-chokepoint-status');
  if (!resp || !Array.isArray(resp.chokepoints)) return null;
  const all = resp.chokepoints
    .filter(c => typeof c.name === 'string' && typeof c.status === 'string')
    .map(c => ({ name: c.name as string, status: c.status as string, disruptionScore: c.disruptionScore ?? 0 }));
  if (!all.length) return null;
  const items = [...all].sort((a, b) => b.disruptionScore - a.disruptionScore).slice(0, 5);
  // upstreamUnavailable flags partial source coverage (any one source short for
  // any one row) on rows computed in the last five minutes; the dashboard shows
  // the same rows as current. Only an old capture keeps the published snapshot.
  const fetchedAt = Date.parse(resp.fetchedAt ?? '');
  const live = Number.isNaN(fetchedAt) || Date.now() - fetchedAt < CHOKEPOINT_FRESH_MS;
  // "N of M disrupted" must count across ALL chokepoints, not the top-5 slice.
  return { items, total: all.length, disrupted: all.filter(isDisrupted).length, live };
}

interface MarketQuotesResponse {
  quotes?: Array<{ symbol?: string; display?: string; price?: number; change?: number; sparkline?: number[] }>;
  rateLimited?: boolean;
}

interface CommodityQuotesResponse {
  quotes?: Array<{ symbol?: string; display?: string; price?: number; change?: number; sparkline?: number[] }>;
}

interface CryptoQuotesResponse {
  quotes?: Array<{ symbol?: string; name?: string; price?: number; change?: number; sparkline?: number[] }>;
}

// ^VIX is a commodities.json symbol: list-commodity-quotes serves it and
// list-market-quotes answers NOT_FOUND, which kept the market card off LIVE.
export const MARKET_QUOTE_SYMBOLS = ['^GSPC', '^IXIC'];
export const COMMODITY_QUOTE_SYMBOLS = ['^VIX', 'CL=F', 'BZ=F', 'GC=F', 'HG=F', 'NG=F', 'EURUSD=X', 'USDJPY=X'];
const CRYPTO_QUOTE_IDS = ['bitcoin', 'ethereum'];
// Exported so tests/welcome-teasers.test.mjs can pin these against the
// duplicated copies in scripts/freeze-crawlable-live-pulse.mjs (pro-test is an
// isolated package and cannot share the constants directly).
export const QUOTE_SYMBOLS = ['^GSPC', '^IXIC', '^VIX', 'BTC', 'ETH', 'CL=F', 'BZ=F', 'GC=F', 'HG=F', 'NG=F', 'EURUSD=X', 'USDJPY=X'];

export const QUOTE_LABELS: Record<string, string> = {
  '^GSPC': 'S&P 500',
  '^IXIC': 'Nasdaq',
  '^VIX': 'VIX',
  BTC: 'Bitcoin',
  ETH: 'Ethereum',
  'CL=F': 'WTI crude',
  'BZ=F': 'Brent',
  'GC=F': 'Gold',
  'HG=F': 'Copper',
  'NG=F': 'Nat gas',
  'EURUSD=X': 'EUR/USD',
  'USDJPY=X': 'USD/JPY',
};

function normalizeQuote(q: { symbol?: string; display?: string; name?: string; price?: number; change?: number; sparkline?: number[] }): TeaserQuote | null {
  if (typeof q.symbol !== 'string' || typeof q.price !== 'number' || q.price <= 0) return null;
  return {
    symbol: q.symbol,
    display: QUOTE_LABELS[q.symbol] ?? q.display ?? q.name ?? q.symbol,
    price: q.price,
    change: q.change ?? 0,
    sparkline: Array.isArray(q.sparkline) ? q.sparkline : [],
  };
}

function orderAndBackfillQuotes(liveItems: TeaserQuote[]): TeaserQuote[] {
  const bySymbol = new Map<string, TeaserQuote>();
  for (const q of fallback.quotes) bySymbol.set(q.symbol, q);
  for (const q of liveItems) bySymbol.set(q.symbol, q);
  return QUOTE_SYMBOLS
    .map(symbol => bySymbol.get(symbol))
    .filter((q): q is TeaserQuote => Boolean(q));
}

function hasCompleteLiveQuoteSet(liveItems: TeaserQuote[]): boolean {
  const liveSymbols = new Set(liveItems.map(q => q.symbol));
  return QUOTE_SYMBOLS.every(symbol => liveSymbols.has(symbol));
}

async function fetchQuotes(): Promise<{ items: TeaserQuote[]; live: boolean } | null> {
  const marketQs = MARKET_QUOTE_SYMBOLS.map(s => `symbols=${encodeURIComponent(s)}`).join('&');
  const commodityQs = COMMODITY_QUOTE_SYMBOLS.map(s => `symbols=${encodeURIComponent(s)}`).join('&');
  const cryptoQs = CRYPTO_QUOTE_IDS.map(id => `ids=${encodeURIComponent(id)}`).join('&');
  const [market, commodities, crypto] = await Promise.all([
    fetchJson<MarketQuotesResponse>(`/api/market/v1/list-market-quotes?${marketQs}`),
    fetchJson<CommodityQuotesResponse>(`/api/market/v1/list-commodity-quotes?${commodityQs}`),
    fetchJson<CryptoQuotesResponse>(`/api/market/v1/list-crypto-quotes?${cryptoQs}`),
  ]);
  const liveItems = [
    ...(market?.quotes ?? []),
    ...(commodities?.quotes ?? []),
    ...(crypto?.quotes ?? []),
  ].map(normalizeQuote).filter((q): q is TeaserQuote => Boolean(q));
  const items = orderAndBackfillQuotes(liveItems);
  if (!items.length) return null;
  const live =
    market !== null &&
    commodities !== null &&
    crypto !== null &&
    !market.rateLimited &&
    hasCompleteLiveQuoteSet(liveItems);
  return { items, live };
}

interface FeedDigestResponse {
  categories?: Record<string, { items?: Array<{ title?: string; source?: string; link?: string; publishedAt?: number; importanceScore?: number }> }>;
  generatedAt?: string;
}

const DIGEST_FRESH_MS = 30 * 60 * 1000;

async function fetchHeadlines(): Promise<{ items: TeaserHeadline[]; live: boolean } | null> {
  // The story matcher is ~10 KB that only this post-hydration fetch needs, so
  // it loads beside the digest request instead of on the welcome first paint.
  // A failed or stalled chunk load keeps the published snapshot; the wait is
  // bounded like the API requests so one slow download cannot hold back the
  // other cards in fetchLiveTeasers' Promise.all.
  let stall: ReturnType<typeof setTimeout> | undefined;
  const storyDedupe = Promise.race([
    import('../../../shared/story-dedupe.js').catch(() => null),
    new Promise<null>(resolve => { stall = setTimeout(() => resolve(null), FETCH_TIMEOUT_MS); }),
  ]).finally(() => clearTimeout(stall));
  const resp = await fetchJson<FeedDigestResponse>('/api/news/v1/list-feed-digest?variant=full&lang=en');
  if (!resp || !resp.categories) return null;
  const dedupe = await storyDedupe;
  if (!dedupe) return null;
  const all = Object.values(resp.categories)
    .flatMap(c => c?.items ?? [])
    .filter(i => typeof i.title === 'string' && i.title.length > 0);
  if (!all.length) return null;
  const ranked = all
    // Same three-level ordering as selectFrozenHeadlines in
    // scripts/freeze-crawlable-live-pulse.mjs. Sorting on importance alone
    // leaves ties to array order, so a tie at the fourth slot could swap which
    // headline the live fetch shows versus the frozen row it replaces.
    .sort((a, b) => (
      (b.importanceScore ?? 0) - (a.importanceScore ?? 0)
      || (b.publishedAt ?? 0) - (a.publishedAt ?? 0)
      || (a.title ?? '').localeCompare(b.title ?? '')
    ));
  // One row per article, then one row per story (#11190), both before the cap,
  // matching selectFrozenHeadlines so hydration does not change the strip.
  const items = dedupe.takeDistinctStories(dedupeByArticleUrl(ranked, i => i.link), i => i.title, 4).rows
    .map(i => ({
      title: i.title as string,
      source: i.source ?? '',
      // Anything not a verifiable https article URL degrades to plain text
      // rather than becoming a live href (LiveStrip renders a <span> for '').
      url: articleUrl(i.link),
      publishedAt: i.publishedAt ?? 0,
    }));
  // The digest response carries no degraded/stale booleans — its freshness
  // signal is generatedAt. Only claim LIVE when the digest is recent; an
  // unparseable/missing timestamp keeps the badge (matches the other
  // fetchers, which only demote on explicit signals).
  const generated = resp.generatedAt ? Date.parse(resp.generatedAt) : Number.NaN;
  const live = Number.isNaN(generated) || Date.now() - generated < DIGEST_FRESH_MS;
  return { items, live };
}

/**
 * Fetch all four teasers, merging successes over the committed fallback.
 * Never throws; cards whose fetch failed keep their fallback values with
 * live=false so the UI shows the Published-pulse snapshot instead of LIVE.
 * The capture date always travels with the state — live cards and snapshot
 * cards alike answer "as of when" from the same field.
 */
export async function fetchLiveTeasers(): Promise<TeaserState> {
  const state = getFallbackTeasers();
  await mintSession();
  const [headlines, cii, chokepoints, quotes] = await Promise.all([
    fetchHeadlines(),
    fetchCii(),
    fetchChokepoints(),
    fetchQuotes(),
  ]);
  if (headlines?.live) state.headlines = headlines;
  if (cii?.live) state.cii = cii;
  if (chokepoints?.live) state.chokepoints = chokepoints;
  if (quotes?.live) state.quotes = quotes;
  return state;
}
