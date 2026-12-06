// The news catalog: every RSS feed and intel source WorldMonitor lists is
// declared once in news-catalog.json. The browser catalog (src/config/feeds.ts)
// and the server catalog (server/worldmonitor/news/v1/_feeds.ts) are views
// built here, so a feed cannot exist for one surface without the other
// knowing. Scripts that must not execute app code read the JSON directly.
//
// Base fields are what the server fetches. `browser` overrides fields the
// browser view serves differently (null removes the field). Each placement
// carries its order per view, which drives fetch scheduling and panel order.

import catalogJson from '../scripts/shared/news-catalog.json';
import {
  INTEL_EDITION,
  browserCategoryFeeds,
  browserIntelSources,
  type BrowserCatalog,
  type BrowserCatalogFeed,
  type CatalogUrl,
} from './news-catalog-browser';
import { isServerFeedReachableForLanguage } from './news-feed-reach';

export { INTEL_EDITION };
export type { BrowserCatalog, BrowserCatalogFeed, CatalogUrl };

export interface CatalogPlacement {
  edition: string;
  category: string;
  serverOrder?: number;
  browserOrder?: number;
  /** Browser source type for this placement only (overrides the feed's). */
  type?: string;
}

export interface CatalogFeed {
  name: string;
  url: CatalogUrl;
  lang?: string;
  /** The language the headlines are written in, when `lang` (routing) does not say. */
  headlineLang?: string;
  fetchInAllLanguages?: boolean;
  strategicDefault?: boolean;
  type?: string;
  deadlinePriority?: number;
  depthUrl?: string;
  channelDated?: boolean;
  linkHosts?: string[];
  excludePathSegments?: string[];
  browser?: {
    url?: CatalogUrl;
    lang?: string | null;
    strategicDefault?: boolean | null;
  };
  notes?: string[];
  placements: CatalogPlacement[];
}

export interface CatalogCategoryNote {
  side: 'browser' | 'server';
  edition: string;
  category: string;
  note: string;
}

export interface NewsCatalog {
  version: 1;
  layout: {
    browser: Record<string, string[]>;
    server: Record<string, string[]>;
  };
  /**
   * Server categories the digest last-good gate leaves out of its category
   * count, per edition: small categories added after the gate's baseline, whose
   * every feed can fail at once without that meaning the edition regressed.
   */
  gateExempt: Record<string, string[]>;
  categoryNotes: CatalogCategoryNote[];
  feeds: CatalogFeed[];
}

export const NEWS_CATALOG = catalogJson as NewsCatalog;

export interface ServerCatalogFeed {
  name: string;
  url: string;
  lang?: string;
  headlineLang?: string;
  fetchInAllLanguages?: boolean;
  strategicDefault?: boolean;
  deadlinePriority?: number;
  depthUrl?: string;
  channelDated?: boolean;
  linkHosts?: string[];
  excludePathSegments?: string[];
}

function indexServerPlacements(catalog: NewsCatalog): Map<string, CatalogFeed[]> {
  const buckets = new Map<string, Array<{ order: number; feed: CatalogFeed }>>();
  for (const feed of catalog.feeds) {
    for (const placement of feed.placements) {
      const order = placement.serverOrder;
      if (order === undefined) continue;
      const key = `${placement.edition}|${placement.category}`;
      let bucket = buckets.get(key);
      if (!bucket) buckets.set(key, (bucket = []));
      bucket.push({ order, feed });
    }
  }
  const index = new Map<string, CatalogFeed[]>();
  for (const [key, bucket] of buckets) {
    index.set(key, bucket.sort((a, b) => a.order - b.order).map((entry) => entry.feed));
  }
  return index;
}

let placementIndex: Map<string, CatalogFeed[]> | null = null;

function serverPlacedFeeds(edition: string, category: string): CatalogFeed[] {
  placementIndex ??= indexServerPlacements(NEWS_CATALOG);
  return placementIndex.get(`${edition}|${category}`) ?? [];
}

/** Project server fetch metadata, preserving language and cross-language eligibility separately. */
function toServerFeed(feed: CatalogFeed): ServerCatalogFeed {
  if (typeof feed.url !== 'string') {
    throw new Error(`news catalog: server-placed feed "${feed.name}" needs a single URL`);
  }
  const entry: ServerCatalogFeed = { name: feed.name, url: feed.url };
  if (feed.lang !== undefined) entry.lang = feed.lang;
  if (feed.headlineLang !== undefined) entry.headlineLang = feed.headlineLang;
  if (feed.fetchInAllLanguages !== undefined) entry.fetchInAllLanguages = feed.fetchInAllLanguages;
  if (feed.strategicDefault !== undefined) entry.strategicDefault = feed.strategicDefault;
  if (feed.deadlinePriority !== undefined) entry.deadlinePriority = feed.deadlinePriority;
  if (feed.depthUrl !== undefined) entry.depthUrl = feed.depthUrl;
  if (feed.channelDated !== undefined) entry.channelDated = feed.channelDated;
  if (feed.linkHosts !== undefined) entry.linkHosts = feed.linkHosts;
  if (feed.excludePathSegments !== undefined) entry.excludePathSegments = feed.excludePathSegments;
  return entry;
}

function browserField<K extends 'lang' | 'strategicDefault'>(feed: CatalogFeed, key: K): CatalogFeed[K] | undefined {
  const override = feed.browser?.[key];
  if (override === null) return undefined;
  return (override ?? feed[key]) as CatalogFeed[K] | undefined;
}

/**
 * The browser's slice: browser overrides resolved, browser placements only,
 * grouped edition → category in browser order. The browser bundle imports the
 * generated copy of this, not the full catalog.
 */
export function projectBrowserCatalog(catalog: NewsCatalog = NEWS_CATALOG): BrowserCatalog {
  const buckets = new Map<string, Array<{ order: number; feed: BrowserCatalogFeed }>>();
  for (const feed of catalog.feeds) {
    let browserFeed: BrowserCatalogFeed | null = null;
    for (const placement of feed.placements) {
      if (placement.browserOrder === undefined) continue;
      if (!browserFeed) {
        browserFeed = { name: feed.name, url: feed.browser?.url ?? feed.url };
        if (feed.type !== undefined) browserFeed.type = feed.type;
        const lang = browserField(feed, 'lang');
        if (lang !== undefined) browserFeed.lang = lang;
        if (feed.fetchInAllLanguages !== undefined) browserFeed.fetchInAllLanguages = feed.fetchInAllLanguages;
        const strategicDefault = browserField(feed, 'strategicDefault');
        if (strategicDefault !== undefined) browserFeed.strategicDefault = strategicDefault;
        if (feed.lang !== undefined && !feed.strategicDefault && !feed.fetchInAllLanguages) browserFeed.digestLang = feed.lang;
      }
      const placedFeed = placement.type === undefined ? browserFeed : { ...browserFeed, type: placement.type };
      const key = `${placement.edition}|${placement.category}`;
      let bucket = buckets.get(key);
      if (!bucket) buckets.set(key, (bucket = []));
      bucket.push({ order: placement.browserOrder, feed: placedFeed });
    }
  }
  const placed = (edition: string, category: string): BrowserCatalogFeed[] =>
    (buckets.get(`${edition}|${category}`) ?? []).sort((a, b) => a.order - b.order).map(({ feed }) => feed);
  const editions: BrowserCatalog['editions'] = {};
  for (const [edition, categories] of Object.entries(catalog.layout.browser)) {
    editions[edition] = Object.fromEntries(categories.map((category) => [category, placed(edition, category)]));
  }
  const digestLayout = Object.fromEntries(
    Object.entries(catalog.layout.server).map(([edition, categories]) => [edition, [...categories]]),
  );
  return { version: 3, editions, intel: placed(INTEL_EDITION, INTEL_EDITION), digestLayout };
}

let browserSlice: BrowserCatalog | null = null;

/** Server view: edition → category → feeds, in server order. Excludes intel. */
export function buildServerVariantFeeds(): Record<string, Record<string, ServerCatalogFeed[]>> {
  const out: Record<string, Record<string, ServerCatalogFeed[]>> = {};
  for (const [edition, categories] of Object.entries(NEWS_CATALOG.layout.server)) {
    const byCategory: Record<string, ServerCatalogFeed[]> = {};
    for (const category of categories) {
      byCategory[category] = serverPlacedFeeds(edition, category).map(toServerFeed);
    }
    out[edition] = byCategory;
  }
  return out;
}

export function buildServerIntelSources(): ServerCatalogFeed[] {
  return serverPlacedFeeds(INTEL_EDITION, INTEL_EDITION).map(toServerFeed);
}

/** Everything the server feed registry reads, in catalog order. */
export interface ServerNewsCatalog {
  variantFeeds: Record<string, Record<string, ServerCatalogFeed[]>>;
  intelSources: ServerCatalogFeed[];
  editions: string[];
  gateExempt: Record<string, string[]>;
}

/**
 * The server's slice. Generated into shared/news-catalog.server.generated.ts
 * so the digest bundles ship only server fetch metadata, not the catalog's
 * browser URLs, placements and notes. Claim search reads its own smaller
 * slice (buildClaimSearchFeeds) so the MCP bundle carries neither.
 */
export function buildServerCatalog(): ServerNewsCatalog {
  return {
    variantFeeds: buildServerVariantFeeds(),
    intelSources: buildServerIntelSources(),
    editions: Object.keys(NEWS_CATALOG.layout.server),
    gateExempt: NEWS_CATALOG.gateExempt,
  };
}

/** A feed claim search reads: its cache URL, source name and optional depth feed. */
export type ClaimSearchFeed = Pick<ServerCatalogFeed, 'name' | 'url' | 'depthUrl'>;

/**
 * The feeds claim search (/verify, verify_claim) reads: every full-edition
 * server feed and intel source an English digest fetches, one per URL (at its
 * first position, with its last placement's fields), in server order. Generated into
 * shared/news-catalog.claim-search.generated.ts so the MCP bundle carries
 * these three fields instead of the whole server catalog.
 */
export function buildClaimSearchFeeds(): ClaimSearchFeed[] {
  const feeds = [...Object.values(buildServerVariantFeeds().full ?? {}).flat(), ...buildServerIntelSources()]
    .filter((feed) => isServerFeedReachableForLanguage(feed, 'en'));
  const byUrl = new Map<string, ClaimSearchFeed>();
  for (const { name, url, depthUrl } of feeds) {
    byUrl.set(url, depthUrl === undefined ? { name, url } : { name, url, depthUrl });
  }
  return [...byUrl.values()];
}

export interface DigestWarmCell {
  edition: string;
  lang: string;
}

/**
 * The warm cell language that owns fetching this feed. Feeds reachable from
 * every language (no `lang`, `strategicDefault`, or `fetchInAllLanguages`) are
 * already fetched by `(edition, 'en')`, so they do not need their own
 * per-language warm cell.
 */
export function warmCellLanguage(
  feed: Pick<ServerCatalogFeed, 'lang' | 'strategicDefault' | 'fetchInAllLanguages'>,
): string {
  return !feed.lang || feed.strategicDefault || feed.fetchInAllLanguages ? 'en' : feed.lang;
}

/**
 * Every (edition, language) digest that is the only build fetching some feed:
 * an edition paired with each language that owns at least one server feed not
 * already fetched by `(edition, 'en')` (intel feeds build with `full`). A
 * feed's rows are written only when a digest that includes it builds, so the
 * relay's warm cycle requests each of these whether or not any reader does.
 * Editions in server layout order, languages sorted with English first.
 */
export function buildDigestWarmCells(): DigestWarmCell[] {
  const variantFeeds = buildServerVariantFeeds();
  const cells: DigestWarmCell[] = [];
  for (const edition of Object.keys(NEWS_CATALOG.layout.server)) {
    const feeds = Object.values(variantFeeds[edition] ?? {}).flat();
    if (edition === 'full') feeds.push(...buildServerIntelSources());
    const langs = [...new Set(feeds.map(warmCellLanguage))]
      .sort((a, b) => (a === 'en' ? -1 : b === 'en' ? 1 : a.localeCompare(b)));
    for (const lang of langs) cells.push({ edition, lang });
  }
  return cells;
}

export interface NewsPoolCell extends DigestWarmCell {
  /**
   * Content languages of the feeds owned by this cell. Feeds fetched in every
   * language (no `lang`, `strategicDefault`, or `fetchInAllLanguages`) are
   * counted under `en`, their owning cell, whatever language they publish in.
   */
  contentLanguages: string[];
}

export interface NewsPoolLayout {
  /** Edition → digest category keys, in server layout order. */
  editions: Record<string, string[]>;
  /** Every content language some cell carries, English first. */
  languages: string[];
  cells: NewsPoolCell[];
}

const englishFirst = (a: string, b: string) => (a === 'en' ? -1 : b === 'en' ? 1 : a.localeCompare(b));

/**
 * What ListNewsPool can read: the digest cells with the content languages
 * each one carries, the editions and their category keys (the full digest
 * also carries intel sources under `INTEL_EDITION`), and every language
 * available. `contentLanguage` maps a source name to the language it
 * publishes in (its outlet profile). Generated into
 * shared/news-pool-layout.generated.ts so MCP tools validate against it
 * without bundling the catalog.
 */
export function buildNewsPoolLayout(contentLanguage: (sourceName: string) => string): NewsPoolLayout {
  const variantFeeds = buildServerVariantFeeds();
  const cells = buildDigestWarmCells().map((cell) => {
    const feeds = Object.values(variantFeeds[cell.edition] ?? {}).flat();
    if (cell.edition === 'full') feeds.push(...buildServerIntelSources());
    const own = feeds.filter((feed) => warmCellLanguage(feed) === cell.lang);
    const contentLanguages = [...new Set(own.map((feed) => contentLanguage(feed.name)))].sort(englishFirst);
    return { ...cell, contentLanguages };
  });
  const editions: Record<string, string[]> = {};
  for (const [edition, categories] of Object.entries(NEWS_CATALOG.layout.server)) {
    editions[edition] = edition === 'full' ? [...categories, INTEL_EDITION] : [...categories];
  }
  const languages = [...new Set(cells.flatMap((cell) => cell.contentLanguages))].sort(englishFirst);
  return { editions, languages, cells };
}

/** Browser view of one edition: category → feeds, in browser order. */
export function buildBrowserCategoryFeeds(edition: string): Record<string, BrowserCatalogFeed[]> {
  return browserCategoryFeeds((browserSlice ??= projectBrowserCatalog()), edition);
}

export function buildBrowserIntelSources(): BrowserCatalogFeed[] {
  return browserIntelSources((browserSlice ??= projectBrowserCatalog()));
}
