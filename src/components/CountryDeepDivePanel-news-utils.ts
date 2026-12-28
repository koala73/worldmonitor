import type { NewsItem } from '../types';
import { effectivePubDateMs } from '../services/feed-date';
import { decodeHtmlEntities } from '../utils/html-entities';

/**
 * Feeds whose items link to whatever article a user submitted, so the feed name
 * vouches for no publisher. Matches the server's link-aggregator feed hosts.
 */
export const LINK_SHARING_FEEDS: ReadonlySet<string> = new Set(['Hacker News', 'Lobsters', 'Show HN', 'YC Launches']);

/** Two letters in a row of a script other than Latin. A lone Greek one ("COVID β") does not count. */
const OTHER_SCRIPT_WORD = /(?:[^\P{L}\p{scx=Latin}\p{scx=Common}]\p{M}*){2}/u;
/** Every letter with its marks, and every digit. */
const TITLE_CHARACTER = /[a-z]|\p{N}|[^\P{L}\p{scx=Latin}\p{scx=Common}]\p{M}*/gu;
/**
 * Vowel signs, hamzas and stretching, which Arabic and Hebrew headlines can
 * leave out, and entities that a feed escaped twice (`&lt;` after decoding).
 */
const OPTIONAL_PARTS = /[\u0591-\u05c7\u0640\u064b-\u065f\u0670]|&(?:[a-z]+|#\d+|#x[\da-f]+);/g;

/**
 * The panel picks headlines by the country's Latin name, so in a Korean or
 * Russian one that name can be the only a-z word. There the whole title follows
 * the a-z words, without spaces and punctuation. It can only tell headlines
 * apart, never make two keys equal.
 */
export function normalizeHeadlineKey(title: string): string {
  const text = decodeHtmlEntities(title)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '');
  const latinWords = (text.match(/[a-z0-9]{3,}/g) ?? []).slice(0, 8).join(' ');
  if (!latinWords || !OTHER_SCRIPT_WORD.test(text)) return latinWords;
  const wholeTitle = text.replace(OPTIONAL_PARTS, '').match(TITLE_CHARACTER) ?? [];
  return `${latinWords} ${wholeTitle.join('')}`;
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
