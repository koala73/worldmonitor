import { isVerifiableArticleUrl } from './article-url.js';

/**
 * Framing labels for media perspective headlines: one model reading of each
 * headline's stance toward the subject country. scripts/seed-media-framing.mjs
 * writes them; ListMediaPerspective only reads them.
 */
export const FRAMING_LABELS = Object.freeze(['favorable', 'neutral', 'critical', 'hostile']);
export const MEDIA_FRAMING_METHOD = 'llm-headline-stance';
// Bump with any prompt change: readers ignore labels of another version, and the seeder relabels them.
export const MEDIA_FRAMING_PROMPT_VERSION = 'v1';
export const MEDIA_FRAMING_KEY_PREFIX = 'news:media-framing:v1';
export const MEDIA_FRAMING_INDEX_KEY = `${MEDIA_FRAMING_KEY_PREFIX}:index`;

const DEFAULT_FUTURE_TOLERANCE_MS = 60 * 60 * 1000;

/** One key per subject country, so a perspective build costs one read. */
export function mediaFramingKey(subject) {
  return `${MEDIA_FRAMING_KEY_PREFIX}:${subject}`;
}

/** FNV-1a 64-bit as 16 hex digits. Synchronous so edge and Node agree. */
function fnv1a64(text) {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(text)) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, '0');
}

/** Labels are keyed by article link. */
export function framingUrlHash(link) {
  return fnv1a64(link);
}

/** A label applies only to the headline text it was made for; a rewrite at the same link reads unlabeled. */
export function framingTitleHash(title) {
  return fnv1a64(title);
}

export function isFramingLabel(value) {
  return typeof value === 'string' && FRAMING_LABELS.includes(value);
}

/** Shared guard for a stored per-headline framing record across seeder retention and handler reads. */
export function isValidStoredFramingLabel(value) {
  return Boolean(
    value
    && typeof value === 'object'
    && isFramingLabel(value.framing)
    && typeof value.model === 'string'
    && value.model.trim().length > 0
    && typeof value.link === 'string'
    && typeof value.titleHash === 'string'
    && typeof value.publishedAt === 'number'
    && Number.isFinite(value.publishedAt),
  );
}

/** A cached RSS parse; a fetch that failed is cached as `items: []` with `attempt.failure` set. */
export function healthyFeedCacheEntry(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.items)) return null;
  if (value.attempt && typeof value.attempt === 'object' && value.attempt.failure) return null;
  return value;
}

/** A multi-publisher search (a Google News topic query) has no single home country to group under. */
export function isAttributableOutletProfile(profile) {
  return profile !== null && profile !== undefined && !(profile.country === 'INTL' && profile.ownershipClass === 'unreviewed');
}

/** Validates and normalizes one cached RSS row for media-perspective grouping and framing selection. */
export function parsePerspectiveFeedRow(value, source, now, cutoff, revoked, futureToleranceMs = DEFAULT_FUTURE_TOLERANCE_MS) {
  if (!value || typeof value !== 'object') return null;
  if (value.source !== source || typeof value.title !== 'string' || typeof value.link !== 'string') return null;
  const publisher = value.originPublisherTrusted === true
    ? (typeof value.originPublisher === 'string' ? value.originPublisher.trim() : '')
    : source;
  if (!publisher || publisher.length > 200) return null;
  const title = value.title.replace(/\s+/g, ' ').trim();
  if (!title || title.length > 1000 || value.link.length > 2048) return null;
  if (typeof value.publishedAt !== 'number' || !Number.isFinite(value.publishedAt)
    || value.publishedAt < cutoff || value.publishedAt > now + futureToleranceMs) return null;
  try {
    const url = new URL(value.link);
    if (!isVerifiableArticleUrl(url.href) || url.username || url.password || revoked.has(value.link) || revoked.has(url.href)) return null;
    const lang = typeof value.lang === 'string' && /^[a-z]{2}$/.test(value.lang) ? value.lang : null;
    return { publisher, title, link: url.href, publishedAt: value.publishedAt, lang };
  } catch {
    return null;
  }
}
