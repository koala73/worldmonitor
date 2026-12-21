import { decodeFeedEntry } from '../../../../scripts/shared/rss-feed-codec.mjs';
import { getCachedJsonBatch } from '../../../_shared/redis';

// Short isolate-local L1 cache for already-decoded RSS feed rows.
// Matches REVOCATION_MEMO_TTL_MS (10s) and eliminates redundant Redis GETs plus
// gunzipSync + CRC32 + JSON.parse on every list-source-items request (249k/day).
const FEED_L1_TTL_MS = 15_000;
const FEED_L1_MAX_ENTRIES = 256;
const decodedFeedL1 = new Map<string, { value: unknown; expiresAt: number }>();

function isFeedL1Enabled(): boolean {
  if (process.env.WM_TEST_ENABLE_L1_CACHE === '1') return true;
  return !process.env.NODE_TEST_CONTEXT && !process.env.VITEST;
}

export function __resetFeedBatchL1ForTests(): void {
  decodedFeedL1.clear();
  pairedValidatedGen.clear();
}

const FEED_KEY_PREFIX = 'rss:feed:v11:';
const FEED_COUNTRY_KEY_PREFIX = 'rss:feed-country:v1:';
// Tracks feed+country generation pairs already validated live against Redis
// during this L1 window so confirmed empty/older country pools do not trigger
// repeated Redis refreshes while still revalidating whenever either generation
// (or country presence) changes.
const pairedValidatedGen = new Map<
  string,
  { feedParsedAt: number | null; countryParsedAt: number | null; expiresAt: number }
>();

function writeFeedL1(key: string, value: unknown, expiresAt: number): void {
  decodedFeedL1.delete(key);
  decodedFeedL1.set(key, { value, expiresAt });
  if (decodedFeedL1.size > FEED_L1_MAX_ENTRIES) {
    const oldest = decodedFeedL1.keys().next();
    if (!oldest.done) decodedFeedL1.delete(oldest.value);
  }
}

function recordPairedValidatedGen(
  feedKey: string,
  feedParsedAt: number | null,
  countryParsedAt: number | null,
  expiresAt: number,
): void {
  pairedValidatedGen.delete(feedKey);
  pairedValidatedGen.set(feedKey, { feedParsedAt, countryParsedAt, expiresAt });
  if (pairedValidatedGen.size > FEED_L1_MAX_ENTRIES) {
    const oldest = pairedValidatedGen.keys().next();
    if (!oldest.done) pairedValidatedGen.delete(oldest.value);
  }
}

function isPairedGenValidated(
  feedKey: string,
  feedParsedAt: number | null,
  countryParsedAt: number | null,
  now: number,
): boolean {
  const rec = pairedValidatedGen.get(feedKey);
  if (!rec) return false;
  if (rec.expiresAt <= now) {
    pairedValidatedGen.delete(feedKey);
    return false;
  }
  return rec.feedParsedAt === feedParsedAt && rec.countryParsedAt === countryParsedAt;
}

function getParsedAt(value: unknown): number | null {
  if (!value || typeof value !== 'object') return null;
  const parsedAt = (value as { parsedAt?: unknown }).parsedAt;
  return typeof parsedAt === 'number' ? parsedAt : null;
}

export async function readFeedBatch(keys: string[]): Promise<Map<string, unknown>> {
  const result = new Map<string, unknown>();
  if (keys.length === 0) return result;

  const l1Enabled = isFeedL1Enabled();
  const now = Date.now();
  const missing: string[] = [];
  const l1HitKeys = new Set<string>();
  const requestedSet = new Set(keys);

  for (const key of keys) {
    if (l1Enabled) {
      const hit = decodedFeedL1.get(key);
      if (hit && hit.expiresAt > now) {
        result.set(key, hit.value);
        l1HitKeys.add(key);
        continue;
      }
      if (hit) decodedFeedL1.delete(key);
    }
    missing.push(key);
  }

  if (missing.length > 0) {
    const entries = await getCachedJsonBatch(missing);
    const expiresAt = Date.now() + FEED_L1_TTL_MS;
    for (const [key, value] of entries) {
      const decoded = key.startsWith('rss:feed:') ? decodeFeedEntry(value) : value;
      if (decoded == null) continue;
      result.set(key, decoded);
      if (l1Enabled) writeFeedL1(key, decoded, expiresAt);
    }
  }

  // If a caller requested paired feed + country keys and at least one came from
  // L1, verify their parsedAt timestamps match. When a feed republishes between
  // an earlier list-source-items read and a later list-country-headlines read,
  // refresh the mismatched pair together from Redis so feedRowsWithCountryItems
  // never drops valid country stories. Once a feed generation has been validated
  // live against Redis, remember it for the L1 window so confirmed empty/older
  // country pools do not trigger repeated refreshes.
  if (l1Enabled && l1HitKeys.size > 0) {
    const refreshKeys: string[] = [];
    const refreshedPairs: Array<{ feedKey: string; countryKey: string }> = [];
    const seenRefresh = new Set<string>();
    const checkNow = Date.now();
    for (const key of requestedSet) {
      if (!key.startsWith(FEED_COUNTRY_KEY_PREFIX)) continue;
      const feedKey = `${FEED_KEY_PREFIX}${key.slice(FEED_COUNTRY_KEY_PREFIX.length)}`;
      if (!requestedSet.has(feedKey)) continue;
      if (!l1HitKeys.has(feedKey) && !l1HitKeys.has(key)) continue;

      const feedEntry = result.get(feedKey);
      const countryEntry = result.get(key);
      const feedParsedAt = getParsedAt(feedEntry);
      const countryParsedAt = getParsedAt(countryEntry);
      if (isPairedGenValidated(feedKey, feedParsedAt, countryParsedAt, checkNow)) continue;

      const needsRefresh =
        (feedEntry != null && countryEntry != null && feedParsedAt !== countryParsedAt) ||
        (feedEntry == null && countryEntry != null) ||
        (feedEntry != null && countryEntry == null && !Array.isArray((feedEntry as { countryItems?: unknown }).countryItems));

      if (needsRefresh) {
        refreshedPairs.push({ feedKey, countryKey: key });
        if (!seenRefresh.has(feedKey)) {
          seenRefresh.add(feedKey);
          refreshKeys.push(feedKey);
        }
        if (!seenRefresh.has(key)) {
          seenRefresh.add(key);
          refreshKeys.push(key);
        }
      }
    }

    if (refreshKeys.length > 0) {
      const freshEntries = await getCachedJsonBatch(refreshKeys);
      const refreshExpiresAt = Date.now() + FEED_L1_TTL_MS;
      for (const key of refreshKeys) {
        const raw = freshEntries.get(key);
        // Preserve existing entries when Redis returns no value (which also
        // covers transient batch errors in getCachedJsonBatch); delete only
        // when a present payload fails to decode.
        if (raw == null) continue;
        const decoded = key.startsWith('rss:feed:') ? decodeFeedEntry(raw) : raw;
        if (decoded == null) {
          result.delete(key);
          decodedFeedL1.delete(key);
        } else {
          result.set(key, decoded);
          writeFeedL1(key, decoded, refreshExpiresAt);
        }
      }
      if (freshEntries.size > 0) {
        for (const { feedKey, countryKey } of refreshedPairs) {
          recordPairedValidatedGen(
            feedKey,
            getParsedAt(result.get(feedKey)),
            getParsedAt(result.get(countryKey)),
            refreshExpiresAt,
          );
        }
      }
    }
  }

  return result;
}

export function rssFeedCacheKey(variant: string, url: string): string {
  return `rss:feed:v11:${variant}:${url}`;
}

/**
 * The rows a full-variant parse keeps after the digest's per-feed cap, for
 * whole-catalog readers (country headlines, media perspective, claim search).
 * They live apart from rssFeedCacheKey because every digest build reads that
 * key for every feed and never uses these rows, which were three quarters of
 * its bytes.
 */
export function rssFeedCountryCacheKey(variant: string, url: string): string {
  return `rss:feed-country:v1:${variant}:${url}`;
}

/**
 * A feed's digest rows followed by its retained country rows. The country
 * entry counts only when it came from the same parse as the feed entry, so a
 * failed or newer parse never serves another parse's pool. Entries written
 * before the split carry the pool inline as `countryItems`.
 */
export function feedRowsWithCountryItems(entry: { items: unknown[] }, countryEntry: unknown): unknown[] {
  const inline = (entry as { countryItems?: unknown }).countryItems;
  if (Array.isArray(inline)) return [...entry.items, ...inline];
  const parsedAt = (entry as { parsedAt?: unknown }).parsedAt;
  if (typeof parsedAt !== 'number' || !countryEntry || typeof countryEntry !== 'object') return entry.items;
  const country = countryEntry as { parsedAt?: unknown; items?: unknown };
  return country.parsedAt === parsedAt && Array.isArray(country.items) ? [...entry.items, ...country.items] : entry.items;
}

// The 96-hour floor covers a Friday-to-Monday publishing gap. Ranking may
// de-prioritize older articles; country grounding must use the same age limit.
export function resolveMaxAgeMs(): number {
  const raw = Number.parseInt(process.env.NEWS_MAX_AGE_HOURS ?? '', 10);
  const hours = Number.isInteger(raw) && raw > 0 ? raw : 96;
  return hours * 60 * 60 * 1000;
}

// Items more than an hour ahead are clock skew or malformed publisher dates.
export const FUTURE_DATE_TOLERANCE_MS = 60 * 60 * 1000;
