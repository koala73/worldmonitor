import type { Feed } from '@/types';
import { SITE_VARIANT } from './variant';
import { rssProxyUrl } from '@/utils';
import { mergeCanonicalFeeds } from './feed-resolution';
import {
  browserCategoryFeeds,
  browserIntelSources,
  type BrowserCatalogFeed,
} from '../../shared/news-catalog-browser';
import { BROWSER_NEWS_CATALOG as BROWSER_CATALOG } from './news-catalog.browser.generated';

// Re-export all URL-free metadata, policy lists, and helpers from feeds-meta.ts
// so callers that only need names/categories/defaults can import '@/config/feeds-meta'
// without pulling ~155 kB of RSS URL strings into the deferred App graph.
export * from './feeds-meta';

// Feeds are declared once in shared/news-catalog.json; these maps are its
// browser view with URLs attached, built from the generated browser slice so
// the bundle carries no server-only fields. Absolute URLs go through the RSS
// proxy; same-origin API routes (e.g. /api/miit-news) are fetched as-is.
const proxyCatalogUrl = (url: string): string => (/^https?:\/\//.test(url) ? rssProxyUrl(url) : url);

function proxied(feed: BrowserCatalogFeed): Feed {
  const url = typeof feed.url === 'string'
    ? proxyCatalogUrl(feed.url)
    : Object.fromEntries(Object.entries(feed.url).map(([lang, href]) => [lang, proxyCatalogUrl(href)]));
  return { ...feed, url };
}

function browserFeeds(edition: string): Record<string, Feed[]> {
  return Object.fromEntries(
    Object.entries(browserCategoryFeeds(BROWSER_CATALOG, edition)).map(([category, feeds]) => [category, feeds.map(proxied)]),
  );
}

// Exported for the geographic coverage audit (scripts/geo-coverage-health.mjs,
// #5957) — the full-variant news catalog is the reference set the audit counts.
export const FULL_FEEDS: Record<string, Feed[]> = browserFeeds('full');

// Tech/AI variant feeds
const TECH_FEEDS: Record<string, Feed[]> = browserFeeds('tech');

// Finance/Trading variant feeds (all free RSS / Google News proxies)
const FINANCE_FEEDS: Record<string, Feed[]> = browserFeeds('finance');

const HAPPY_FEEDS: Record<string, Feed[]> = browserFeeds('happy');

// Commodity variant feeds
const COMMODITY_FEEDS: Record<string, Feed[]> = browserFeeds('commodity');

// Energy variant feeds — energy.worldmonitor.app
const ENERGY_FEEDS: Record<string, Feed[]> = browserFeeds('energy');

// Variant-aware exports
export const FEEDS = SITE_VARIANT === 'tech'
  ? TECH_FEEDS
  : SITE_VARIANT === 'finance'
    ? FINANCE_FEEDS
    : SITE_VARIANT === 'happy'
      ? HAPPY_FEEDS
      : SITE_VARIANT === 'commodity'
        ? COMMODITY_FEEDS
        : SITE_VARIANT === 'energy'
          ? ENERGY_FEEDS
          : FULL_FEEDS;

// On-demand categories are in the canonical registry so an enabled matching
// panel can resolve feeds, but they are NOT part of any variant FEEDS preset.
export const ON_DEMAND_FEEDS: Record<string, Feed[]> = browserFeeds('ondemand');

export const CANONICAL_FEEDS: Record<string, Feed[]> = mergeCanonicalFeeds([
  FULL_FEEDS,
  TECH_FEEDS,
  FINANCE_FEEDS,
  COMMODITY_FEEDS,
  ENERGY_FEEDS,
  HAPPY_FEEDS,
  ON_DEMAND_FEEDS,
]);

export const INTEL_SOURCES: Feed[] = browserIntelSources(BROWSER_CATALOG).map(proxied);
