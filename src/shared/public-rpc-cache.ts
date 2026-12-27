// Membership here is an ANONYMOUS-ACCESS decision, not a caching one: the
// gateway consults isPublicSharedRpcRequest() before the tier gate, so a path
// listed here is reachable with no credential whatever ENDPOINT_ENTITLEMENTS
// says. Never add a path that is (or may become) tier-gated —
// tests/public-shared-rpc-not-tier-gated.test.mts fails the build if the two
// sets ever intersect.
//
// `/api/military/v1/get-defense-industrial-base` was removed when the arms-
// supplier data became Pro (#6438): its `public=1` shape was a standing
// bypass of the new gate. The CDN shield it bought is gone with it, which is
// the accepted cost of the paywall.
//
// Readings published on the /tools/<slug>/ live data pages
// (scripts/live-pages/index.mjs). Each takes no request fields and is already
// shown to anonymous dashboard visitors; the routing middleware reads the bare
// `public=1` shape to put the current reading into the page HTML. Each is a
// Redis seed read. tests/live-topic-pages.test.mjs keeps this list equal to
// the page registry.
export const LIVE_TOPIC_RPC_PATHS = Object.freeze([
  '/api/market/v1/get-fear-greed-index',
  '/api/infrastructure/v1/list-internet-outages',
  '/api/prediction/v1/list-prediction-markets',
  '/api/economic/v1/get-national-debt',
  '/api/economic/v1/get-us-treasury-par-yield-curve',
  '/api/economic/v1/get-oil-inventories',
  '/api/intelligence/v1/list-security-advisories',
  '/api/radiation/v1/list-radiation-observations',
  '/api/seismology/v1/list-earthquakes',
]);
const LIVE_TOPIC_PUBLIC_SEARCH = 'public=1';

const PUBLIC_SHARED_RPC_PATHS = new Set([
  '/api/news/v1/list-feed-digest',
  '/api/news/v1/list-source-items',
  '/api/displacement/v1/get-displacement-summary',
  '/api/displacement/v1/get-cross-border-movements',
  '/api/displacement/v1/get-internal-displacement',
  '/api/forecast/v1/get-forecasts',
  '/api/supply-chain/v1/get-chokepoint-status',
  '/api/intelligence/v1/get-pizzint-status',
  '/api/military/v1/get-usni-fleet-report',
  '/api/infrastructure/v1/list-internet-connectivity',
  ...LIVE_TOPIC_RPC_PATHS,
]);

const NEWS_VARIANTS = new Set(['full', 'tech', 'finance', 'happy', 'commodity', 'energy']);
// The ONE list of digest languages. list-feed-digest.ts rejects any other lang
// with a 400 (#8360); a hand-copied second list would let the handler and this
// public-shape classifier drift apart.
export const NEWS_LANGUAGES = new Set([
  'en', 'bg', 'cs', 'fr', 'de', 'el', 'es', 'hr', 'hu', 'it', 'pl', 'pt', 'nl',
  'sv', 'sw', 'ru', 'uk', 'ar', 'fa', 'zh', 'ja', 'ko', 'ro', 'tr', 'th', 'vi', 'hi',
  'az',
  'be',
  'bi',
  'bn',
  'bs',
  'ca',
  'cnr',
  'crs',
  'dv',
  'da',
  'et',
  'fi',
  'hy',
  'id',
  'is',
  'ka',
  'km',
  'kk',
  'ky',
  'lt',
  'lv',
  'mk',
  'mn',
  'mt',
  'ne',
  'no',
  'sk',
  'sl',
  'so',
  'sq',
  'sr',
  'tet',
  'tg',
  'tk',
  'uz',
]);
const NEWS_QUERY_KEYS = new Set(['variant', 'lang', 'public', 'category']);
// One-category digests the dashboard asks for before its app loads
// (first-headlines-prefetch.ts): World News, its first panel. Only these are
// public, so the anonymous CDN key space grows by one entry per variant and
// language, not by one per category a caller can name.
const NEWS_PUBLIC_CATEGORIES = new Set(['politics']);
const SOURCE_ITEMS_QUERY_KEYS = new Set(['editions', 'category', 'sources', 'lang', 'public']);
const SOURCE_ITEMS_MAX_SOURCES = 24;
const SOURCE_ITEMS_MAX_SOURCE_LENGTH = 120;
const SOURCE_ITEMS_CATEGORY_RE = /^[a-z0-9-]+$/i;
// Exact raw-query contract (no leading `?`): exactly one public displacement shape,
// so the CDN key space stays at one entry. Compared against the raw search string —
// order- and encoding-sensitive by design (see stripRouterInjectedRpcEcho).
const DISPLACEMENT_PUBLIC_SEARCH = 'flow_limit=50&public=1';

// The forecast feed the dashboard refreshes every 30 minutes. The client sends no
// filters (domain/region are empty and the generated client omits zero values), so
// the ONE public shape is the bare marker. A caller that filters by domain/region
// gets a per-caller response and must use the credentialed URL — keeping the CDN key
// space at a single entry.
//
// This refresh is why the key is expensive: getHydratedData() is one-shot, so every
// 30-minute tick fell through to this RPC, which had no CDN shield — ~17.5k uncached
// origin reads/day of a 188 KB payload (#5300).
const FORECASTS_PUBLIC_SEARCH = 'public=1';

// Chokepoint status takes no request fields, and its readings are already
// published on every /chokepoints/<slug>/ page. The routing middleware reads
// this shape to put the current reading into those pages' HTML for crawlers,
// which run no hydrate script and hold no session. Origin load stays bounded:
// the handler caches in Redis for 5 minutes behind a single-flight fetch.
const CHOKEPOINT_STATUS_PUBLIC_SEARCH = 'public=1';

// The Pentagon Pizza Index level shown in the dashboard header and on
// /blog/glossary/pentagon-pizza-index/, both open to anonymous visitors. The
// routing middleware reads this shape to put the current level into that
// page's HTML (scripts/live-pages/pentagon-pizza-index.mjs). Only the bare
// marker is public: it leaves include_gdelt false, so the read is the one
// pizza seed key and never the tension pairs.
const PIZZINT_STATUS_PUBLIC_SEARCH = 'public=1';

// The fleet report and the country reachability list are the same for every
// dashboard visitor. Only the bare marker is public, so each has one CDN entry:
// `force_refresh` and `country` stay on the credentialed URL.
const FLEET_REPORT_PUBLIC_SEARCH = 'public=1';
const INTERNET_CONNECTIVITY_PUBLIC_SEARCH = 'public=1';

function hasSingleValue(params: URLSearchParams, key: string): boolean {
  return params.getAll(key).length === 1;
}

/**
 * Vercel serves these routes through `api/<domain>/v1/[rpc].ts` and its filesystem router
 * echoes the matched segment back as `?rpc=<lastPathSegment>`. The function therefore
 * sees a query the caller never sent, which fails the exhaustive shape checks below
 * and silently 401'd every public RPC in production (#5285). `server/_shared/
 * mcp-internal-hmac.ts` strips the same echo before signing, for the same reason.
 *
 * Returns the RAW search string (no leading `?`) with the echo removed. Raw, not a
 * re-serialised URLSearchParams, because the displacement contract is an exact-string
 * compare: re-encoding would normalise `flow_limit=%35%30` into `flow_limit=50` and
 * silently widen the accepted shape.
 *
 * Strips `rpc` ONLY when it appears once and equals the final path segment — i.e. only
 * the router's own echo. A caller-appended `?rpc=<anything-else>` or a repeated echo is
 * left in place and still fails the shape check, so neither is a bypass vector nor a way
 * to mint extra CDN entries.
 */
function stripRouterInjectedRpcEcho(url: URL): string {
  const raw = url.search.startsWith('?') ? url.search.slice(1) : url.search;
  if (!raw) return '';

  const segments = url.pathname.split('/').filter(Boolean);
  const lastSegment = segments[segments.length - 1] ?? '';
  const echo = `rpc=${lastSegment}`;

  const parts = raw.split('&');
  const rpcParts = parts.filter((part) => part === 'rpc' || part.startsWith('rpc='));
  if (rpcParts.length === 0) return raw;
  if (rpcParts.length !== 1 || rpcParts[0] !== echo) return raw;

  return parts.filter((part) => part !== echo).join('&');
}

function hasOnlyKeys(params: URLSearchParams, allowed: Set<string>): boolean {
  return Array.from(params.keys()).every((key) => allowed.has(key));
}

function isNewsDigestShape(params: URLSearchParams): boolean {
  return hasOnlyKeys(params, NEWS_QUERY_KEYS)
    && hasSingleValue(params, 'variant')
    && hasSingleValue(params, 'lang')
    && NEWS_VARIANTS.has(params.get('variant') ?? '')
    && NEWS_LANGUAGES.has(params.get('lang') ?? '')
    && (!params.has('category')
      || (hasSingleValue(params, 'category') && NEWS_PUBLIC_CATEGORIES.has(params.get('category') ?? '')));
}

/**
 * Public CDN-cacheable shape for ListSourceItems: serves only public cached
 * digest feed rows for a canonical (sorted, deduplicated, untrimmable) set of
 * sources so all default visitors on the same panel share a single CDN cache
 * entry. Validates parsed `URLSearchParams` (like `isNewsDigestShape`) rather
 * than raw query string equality because Cloudflare Query String Sort on
 * `api.worldmonitor.app` reorders query parameters alphabetically and Vercel's
 * `[rpc].ts` router normalizes `+` spaces to `%20` before this check runs.
 */
function isListSourceItemsShape(params: URLSearchParams): boolean {
  if (!hasOnlyKeys(params, SOURCE_ITEMS_QUERY_KEYS)) return false;
  if (!hasSingleValue(params, 'category') || !hasSingleValue(params, 'lang')) return false;
  const category = params.get('category') ?? '';
  if (category.length === 0 || category.length > 64 || !SOURCE_ITEMS_CATEGORY_RE.test(category)) return false;
  if (!NEWS_LANGUAGES.has(params.get('lang') ?? '')) return false;

  const editions = params.getAll('editions');
  if (editions.length === 0 || editions.length > NEWS_VARIANTS.size) return false;
  const seenEditions = new Set<string>();
  for (const edition of editions) {
    if (!NEWS_VARIANTS.has(edition) || seenEditions.has(edition)) return false;
    seenEditions.add(edition);
  }

  const sources = params.getAll('sources');
  if (sources.length === 0 || sources.length > SOURCE_ITEMS_MAX_SOURCES) return false;
  for (let i = 0; i < sources.length; i++) {
    const source = sources[i]!;
    if (source.length === 0 || source.length > SOURCE_ITEMS_MAX_SOURCE_LENGTH) return false;
    // canonicalQuery() trims each source; a padded name would return the same
    // body under a new key.
    if (source !== source.trim()) return false;
    // Canonical sorted, deduplicated order keeps the CDN key space collapsed.
    if (i > 0 && !(sources[i - 1]! < source)) return false;
  }

  return true;
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 1 && value.charCodeAt(end - 1) === 47) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

export function isPublicSharedRpcRequest(urlLike: string | URL, method = 'GET'): boolean {
  const normalizedMethod = method.toUpperCase();
  if (normalizedMethod !== 'GET' && normalizedMethod !== 'HEAD') return false;

  let url: URL;
  try {
    url = urlLike instanceof URL
      ? urlLike
      : new URL(urlLike, 'https://worldmonitor.invalid');
  } catch {
    return false;
  }

  const pathname = stripTrailingSlashes(url.pathname);
  if (!PUBLIC_SHARED_RPC_PATHS.has(pathname)) return false;

  // Shape-check the caller's query, not the router's echo of the path segment.
  const search = stripRouterInjectedRpcEcho(url);
  const params = new URLSearchParams(search);
  if (!hasSingleValue(params, 'public') || params.get('public') !== '1') return false;

  if (pathname === '/api/news/v1/list-feed-digest') return isNewsDigestShape(params);
  if (pathname === '/api/news/v1/list-source-items') return isListSourceItemsShape(params);
  // Unfiltered reads only: country_code and route stay on the credentialed URL.
  if (pathname === '/api/displacement/v1/get-cross-border-movements'
    || pathname === '/api/displacement/v1/get-internal-displacement') return search === 'public=1';
  if (pathname === '/api/forecast/v1/get-forecasts') return search === FORECASTS_PUBLIC_SEARCH;
  if (pathname === '/api/supply-chain/v1/get-chokepoint-status') return search === CHOKEPOINT_STATUS_PUBLIC_SEARCH;
  if (pathname === '/api/intelligence/v1/get-pizzint-status') return search === PIZZINT_STATUS_PUBLIC_SEARCH;
  if (pathname === '/api/military/v1/get-usni-fleet-report') return search === FLEET_REPORT_PUBLIC_SEARCH;
  if (pathname === '/api/infrastructure/v1/list-internet-connectivity') return search === INTERNET_CONNECTIVITY_PUBLIC_SEARCH;
  if (LIVE_TOPIC_RPC_PATHS.includes(pathname)) return search === LIVE_TOPIC_PUBLIC_SEARCH;
  return search === DISPLACEMENT_PUBLIC_SEARCH;
}

export function addPublicSharedRpcMarker(urlLike: string | URL): string {
  const original = String(urlLike);
  const relative = original.startsWith('/');
  const base = typeof location === 'undefined' ? 'https://worldmonitor.invalid' : location.href;
  const url = new URL(original, base);

  if (!PUBLIC_SHARED_RPC_PATHS.has(url.pathname)) {
    throw new Error(`not an allowlisted public RPC: ${url.pathname}`);
  }
  url.searchParams.set('public', '1');
  if (!isPublicSharedRpcRequest(url)) {
    throw new Error(`not an allowlisted public RPC shape: ${url.pathname}${url.search}`);
  }

  return relative ? `${url.pathname}${url.search}${url.hash}` : url.toString();
}
