import type { NewsItem } from '../types';
import { effectivePubDateMs } from '../services/feed-date';
import { decodeHtmlEntities } from '../utils/html-entities';

/**
 * Feeds whose items link to whatever article a user submitted, so the feed name
 * vouches for no publisher. Matches the server's link-aggregator feed hosts.
 */
export const LINK_SHARING_FEEDS: ReadonlySet<string> = new Set(['Hacker News', 'Lobsters', 'Show HN', 'YC Launches']);

export function normalizeHeadlineKey(title: string): string {
  return decodeHtmlEntities(title)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter((w) => w.length > 2)
    .slice(0, 8)
    .join(' ');
}

function fallbackHeadlineKey(title: string): string {
  return decodeHtmlEntities(title).toLowerCase().trim().replace(/\s+/g, ' ');
}

export interface DedupedHeadline {
  item: NewsItem;
  /** Every distinct feed label in the group, primary first. Labels, not publishers. */
  sources: string[];
  /** The whole group, so corroboration reads every member's digest count. */
  items: NewsItem[];
}

export type TierLookup = (item: NewsItem) => number;

/**
 * One row per story. The row shows the best copy: a fresh one before a stale
 * one when `isFresh` is given, then the lowest tier, then the newest.
 */
export function dedupeHeadlines(
  items: NewsItem[],
  tierOf?: TierLookup,
  isFresh: (item: NewsItem) => boolean = () => false,
): DedupedHeadline[] {
  const getTier: TierLookup = tierOf ?? ((it) => (typeof it.tier === 'number' ? it.tier : 4));
  const groups = new Map<string, NewsItem[]>();
  const order: string[] = [];
  for (const it of items) {
    let key = normalizeHeadlineKey(it.title);
    if (!key) key = fallbackHeadlineKey(it.title);
    if (!key) key = it.link || `__idx_${order.length}`;
    const existing = groups.get(key);
    if (existing) {
      existing.push(it);
    } else {
      groups.set(key, [it]);
      order.push(key);
    }
  }

  const out: DedupedHeadline[] = [];
  for (const key of order) {
    const group = groups.get(key);
    if (!group || group.length === 0) continue;
    const primary = [...group].sort((a, b) => {
      const freshness = Number(isFresh(b)) - Number(isFresh(a));
      if (freshness !== 0) return freshness;
      const ta = getTier(a);
      const tb = getTier(b);
      if (ta !== tb) return ta - tb;
      return effectivePubDateMs(b) - effectivePubDateMs(a);
    })[0]!;
    const sources = [primary.source];
    for (const other of group) {
      if (other.source && !sources.includes(other.source)) sources.push(other.source);
    }
    out.push({ item: primary, sources, items: group });
  }
  return out;
}
