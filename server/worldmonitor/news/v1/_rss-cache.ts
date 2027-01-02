import { decodeFeedEntry } from '../../../../scripts/shared/rss-feed-codec.mjs';
import { getCachedJsonBatch } from '../../../_shared/redis';

// Short isolate-local L1 cache for already-decoded RSS feed rows.
// Revocations are checked separately. Avoid redundant Redis GETs plus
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
}

const FEED_COUNTRY_KEY_PREFIX = 'rss:feed-country:v1:';

function writeFeedL1(key: string, value: unknown, expiresAt: number): void {
  decodedFeedL1.delete(key);
  decodedFeedL1.set(key, { value, expiresAt });
  if (decodedFeedL1.size > FEED_L1_MAX_ENTRIES) {
    const oldest = decodedFeedL1.keys().next();
    if (!oldest.done) decodedFeedL1.delete(oldest.value);
  }
}

export async function readFeedBatch(keys: string[], onReadError?: () => void): Promise<Map<string, unknown>> {
  const result = new Map<string, unknown>();
  if (keys.length === 0) return result;

  // Paired feed + country callers (list-country-headlines, search-claim-headlines,
  // list-media-perspective) join feed and country entries by parsedAt. Bypass L1
  // whenever country keys are requested so paired reads always come from one
  // fresh Redis batch, while feed-only hot paths (list-source-items, 249k/day)
  // get the full decoded L1 cache.
  const useL1 = isFeedL1Enabled() && !keys.some((k) => k.startsWith(FEED_COUNTRY_KEY_PREFIX));
  const now = Date.now();
  const missing: string[] = [];

  for (const key of keys) {
    if (useL1) {
      const hit = decodedFeedL1.get(key);
      if (hit && hit.expiresAt > now) {
        result.set(key, hit.value);
        continue;
      }
      if (hit) decodedFeedL1.delete(key);
    }
    missing.push(key);
  }

  if (missing.length === 0) return result;

  const entries = await getCachedJsonBatch(missing, false, onReadError);
  const expiresAt = Date.now() + FEED_L1_TTL_MS;
  for (const [key, value] of entries) {
    const decoded = key.startsWith('rss:feed:') || key.startsWith(FEED_COUNTRY_KEY_PREFIX) ? decodeFeedEntry(value) : value;
    if (decoded == null) {
      // A missing optional pool is normal. A present but corrupt one must
      // not look like a successful paired read to a snapshot builder.
      if (key.startsWith(FEED_COUNTRY_KEY_PREFIX)) onReadError?.();
      continue;
    }
    result.set(key, decoded);
    if (useL1) writeFeedL1(key, decoded, expiresAt);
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
export function resolveMaxAgeMs(maxAgeHours?: number): number {
  if (Number.isInteger(maxAgeHours) && maxAgeHours! > 0) return maxAgeHours! * 60 * 60 * 1000;
  const raw = Number.parseInt(process.env.NEWS_MAX_AGE_HOURS ?? '', 10);
  const hours = Number.isInteger(raw) && raw > 0 ? raw : 96;
  return hours * 60 * 60 * 1000;
}

/** A feed's own age window when it sets `maxAgeHours`, else the shared floor. */
export function resolveFeedMaxAgeMs(feed: { maxAgeHours?: number } | undefined): number {
  return resolveMaxAgeMs(feed?.maxAgeHours);
}

// Items more than an hour ahead are clock skew or malformed publisher dates.
export const FUTURE_DATE_TOLERANCE_MS = 60 * 60 * 1000;
