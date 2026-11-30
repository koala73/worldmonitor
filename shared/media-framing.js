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
