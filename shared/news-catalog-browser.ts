// The browser's slice of the news catalog. shared/news-catalog.ts projects the
// full catalog into this shape and scripts/generate-browser-news-catalog.mjs
// writes it to src/config/news-catalog.browser.generated.ts, so the browser
// bundle carries only what the browser serves: no server-only fields, notes or
// server placements. Feeds are pre-grouped in browser order so the bundle
// carries no placement data. This module must not import the full catalog.

export type CatalogUrl = string | Record<string, string>;

export interface BrowserCatalogFeed {
  name: string;
  url: CatalogUrl;
  type?: string;
  lang?: string;
  fetchInAllLanguages?: boolean;
  strategicDefault?: boolean;
  /**
   * The only digest language that carries this source, set whenever the
   * server restricts it to one language. It can differ from `lang`: BBC
   * Persian is `fa` on the server but unrestricted in the browser, and The
   * Hindu is browser-`en` but in every digest. Absent means every digest
   * language carries it. See digestCarriesFeed.
   */
  digestLang?: string;
}

/**
 * Whether the `language` digest carries this source in its placements: the
 * server's isServerFeedReachableForLanguage, read from the browser catalog.
 */
export function digestCarriesFeed(feed: Pick<BrowserCatalogFeed, 'digestLang'>, language: string): boolean {
  return feed.digestLang === undefined || feed.digestLang === language;
}

export interface BrowserCatalog {
  version: 3;
  /** edition → category → feeds, in browser order. Excludes intel. */
  editions: Record<string, Record<string, BrowserCatalogFeed[]>>;
  intel: BrowserCatalogFeed[];
  /** edition → categories its server digest builds (the catalog's server layout). */
  digestLayout: Record<string, string[]>;
}

/** Placement edition for intel sources; it has one category, `intel`. */
export const INTEL_EDITION = 'intel';

/** Browser view of one edition: category → feeds, in browser order. */
export function browserCategoryFeeds(catalog: BrowserCatalog, edition: string): Record<string, BrowserCatalogFeed[]> {
  const categories = catalog.editions[edition];
  if (!categories) throw new Error(`news catalog: no browser layout for edition "${edition}"`);
  return categories;
}

export function browserIntelSources(catalog: BrowserCatalog): BrowserCatalogFeed[] {
  return catalog.intel;
}

/**
 * URL-free metadata for a browser catalog feed.
 *
 * Startup code (App, panel-layout, cloud-prefs-sync, event-handlers, normal
 * digest news loading) never reads `feed.url` — URLs are only needed by the
 * desktop RSS outage fallback (`fetchCategoryFeeds`). Keeping the metadata
 * slice separate keeps ~155 kB of RSS URL strings out of the deferred App
 * graph.
 */
export interface BrowserCatalogFeedMeta {
  name: string;
  type?: string;
  lang?: string;
  fetchInAllLanguages?: boolean;
  strategicDefault?: boolean;
  digestLang?: string;
  /** Non-empty only when the feed's URL is a per-language map; used by locale boost. */
  urlLangs?: string[];
  /**
   * Optional URL-dedup token emitted ONLY for the handful of feeds where
   * deduplicating across editions by name differs from deduplicating by URL.
   * Ensures CANONICAL_FEEDS_META matches CANONICAL_FEEDS bit-for-bit.
   */
  dedupKey?: string;
}

/**
 * Compact wire encoding emitted into `src/config/news-catalog.meta.generated.ts`:
 * - plain string when only `name` is set (~80% of feeds)
 * - tuple `[name, lang, digestLang, flags, urlLangs?, type?, dedupKey?]`
 *   with `flags = (strategicDefault ? 1 : 0) | (fetchInAllLanguages ? 2 : 0)`
 *   and trailing empty fields trimmed.
 */
export type PackedBrowserFeedMeta =
  | string
  | [
    name: string,
    lang?: string | null,
    digestLang?: string | null,
    flags?: number | null,
    urlLangs?: string[] | null,
    type?: string | null,
    dedupKey?: string | null,
  ];

export interface BrowserCatalogMeta {
  version: 3;
  editions: Record<string, Record<string, PackedBrowserFeedMeta[]>>;
  intel: PackedBrowserFeedMeta[];
  digestLayout: Record<string, string[]>;
}

export function unpackBrowserFeedMeta(entry: PackedBrowserFeedMeta): BrowserCatalogFeedMeta {
  if (typeof entry === 'string') return { name: entry };
  const [name, lang, digestLang, rawFlags, urlLangs, type, dedupKey] = entry;
  const flags = rawFlags ?? 0;
  const meta: BrowserCatalogFeedMeta = { name };
  if (lang) meta.lang = lang;
  if (digestLang) meta.digestLang = digestLang;
  if (flags & 1) meta.strategicDefault = true;
  if (flags & 2) meta.fetchInAllLanguages = true;
  if (urlLangs && urlLangs.length > 0) meta.urlLangs = urlLangs;
  if (type) meta.type = type;
  if (dedupKey) meta.dedupKey = dedupKey;
  return meta;
}

/** Browser metadata view of one edition: category → feed metadata, in browser order. */
export function browserCategoryFeedMeta(
  catalog: BrowserCatalogMeta,
  edition: string,
): Record<string, BrowserCatalogFeedMeta[]> {
  const categories = catalog.editions[edition];
  if (!categories) throw new Error(`news catalog: no browser layout for edition "${edition}"`);
  return Object.fromEntries(
    Object.entries(categories).map(([category, feeds]) => [category, feeds.map(unpackBrowserFeedMeta)]),
  );
}

export function browserIntelSourceMeta(catalog: BrowserCatalogMeta): BrowserCatalogFeedMeta[] {
  return catalog.intel.map(unpackBrowserFeedMeta);
}

/**
 * Editions whose digest carries `category`, in layout order. A panel the user
 * added from another edition reads these digests instead of fetching feeds.
 */
export function digestEditionsForCategory(
  catalog: Pick<BrowserCatalog, 'digestLayout'>,
  category: string,
): string[] {
  return Object.entries(catalog.digestLayout)
    .filter(([, categories]) => categories.includes(category))
    .map(([edition]) => edition);
}
