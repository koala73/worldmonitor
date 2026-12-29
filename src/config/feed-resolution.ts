import type { Feed } from '@/types';

export interface ResolvableFeed {
  name: string;
  url?: Feed['url'];
  dedupKey?: string;
}

/** Stable dedup key for a feed — handles full Feed (with URL) and URL-free FeedMeta. */
function feedKey(feed: ResolvableFeed): string {
  if (feed.dedupKey !== undefined) return `\0d:${feed.dedupKey}`;
  if (feed.url !== undefined) {
    return `\0u:${typeof feed.url === 'string' ? feed.url : JSON.stringify(feed.url)}`;
  }
  return `\0n:${feed.name}`;
}

/**
 * Merge multiple variant feed maps into one canonical category→feeds map.
 * For category keys present in more than one variant, feeds are unioned and
 * deduped by URL (first occurrence wins, so earlier maps in the list take
 * precedence for shared keys).
 */
export function mergeCanonicalFeeds<T extends ResolvableFeed = Feed>(
  variantMaps: Array<Record<string, T[]>>,
): Record<string, T[]> {
  const merged: Record<string, T[]> = {};
  for (const map of variantMaps) {
    for (const [category, feeds] of Object.entries(map)) {
      if (!Array.isArray(feeds)) continue;
      const bucket = merged[category] ?? (merged[category] = []);
      const seen = new Set(bucket.map(feedKey));
      for (const feed of feeds) {
        const key = feedKey(feed);
        if (!seen.has(key)) {
          bucket.push(feed);
          seen.add(key);
        }
      }
    }
  }
  return merged;
}

export interface ResolvedCategory<T extends ResolvableFeed = Feed> {
  key: string;
  feeds: T[];
  /**
   * `true` when the category is NOT part of the active variant's preset — it
   * comes from a user-customized panel. The server digest is built per-variant
   * and won't carry it, so it must be loaded via direct client-side fetch.
   */
  isCustom: boolean;
}

/**
 * Resolve every news category that should be loaded for the current session:
 * the active variant's preset categories, PLUS any extra categories required
 * by enabled news panels the preset doesn't cover (user customization).
 *
 * @param presetFeeds      the active variant's `FEEDS` map
 * @param canonicalFeeds   merged map covering every category across all variants
 * @param enabledPanelKeys feed-category keys of the news panels the user has
 *                         ENABLED. Pass `enabledNewsCategoryKeys(...)` — NOT
 *                         `Object.keys(ctx.newsPanels)`, which includes disabled
 *                         cross-variant panels and would fan out RSS fetches
 *                         for every user.
 */
export function resolveNewsCategories<T extends ResolvableFeed = Feed>(
  presetFeeds: Record<string, T[]>,
  canonicalFeeds: Record<string, T[]>,
  enabledPanelKeys: Iterable<string>,
): ResolvedCategory<T>[] {
  const resolved: ResolvedCategory<T>[] = [];
  const presetKeys = new Set<string>();

  for (const [key, feeds] of Object.entries(presetFeeds)) {
    if (Array.isArray(feeds) && feeds.length > 0) {
      resolved.push({ key, feeds, isCustom: false });
      presetKeys.add(key);
    }
  }

  const seenCustom = new Set<string>();
  for (const key of enabledPanelKeys) {
    if (presetKeys.has(key) || seenCustom.has(key)) continue;
    const feeds = canonicalFeeds[key];
    if (Array.isArray(feeds) && feeds.length > 0) {
      resolved.push({ key, feeds, isCustom: true });
      seenCustom.add(key);
    }
  }

  return resolved;
}

/**
 * The feed-category keys whose news panel the user actually has ENABLED.
 *
 * `newsCategoryPanelKeys` is the registry panel-layout fills as it registers
 * NewsPanels: `categoryKey → the panel key that NewsPanel actually took`. It is
 * the single source of truth for "this category has somewhere to render", and
 * reading it is what keeps two failure modes out:
 *
 *  • A category key claimed by a NON-news panel never enters the registry, so
 *    that data panel's own `enabled: true` cannot promote the category into the
 *    work-list. `commodities` (CommoditiesPanel prices), `supply-chain`
 *    (SupplyChainPanel) and `live-news` (LiveNewsPanel 24/7 video) all own their
 *    key on every variant while ALSO being CANONICAL_FEEDS categories — reading
 *    `panelSettings[key]` directly fetched 19 feeds per load with no panel to
 *    render them into (#5376).
 *  • A category whose NewsPanel was remapped to `${key}-news` because a data
 *    panel already occupied `key` (`markets`/`crypto`/`economic` in the full
 *    variant) is registered under the remapped key, so enablement is read from
 *    the news panel's settings entry and never from the data panel's.
 *
 * Enablement is still read at call time, because panel-layout registers a
 * NewsPanel for every category present in `panelSettings` — including the
 * cross-variant ones seeded `enabled: false` — so a user can enable one
 * mid-session without a reload.
 */
export function enabledNewsCategoryKeys(
  newsCategoryPanelKeys: Iterable<readonly [string, string]>,
  panelSettings: Record<string, { enabled?: boolean } | undefined>,
): string[] {
  const result = new Set<string>();
  for (const [categoryKey, panelKey] of newsCategoryPanelKeys) {
    if (panelSettings[panelKey]?.enabled === true) result.add(categoryKey);
  }
  return [...result];
}
