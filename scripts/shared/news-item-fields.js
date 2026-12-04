/**
 * Dependency-free news item field helpers shared by the browser digest loader,
 * feed date comparator, and news clustering core. Keeping these out of
 * news-clustering-core.js lets the eager dashboard bundle read pubDate / threat
 * fields without pulling in clustering, text-analysis, or syndication tables.
 */

export const PROTO_TO_THREAT_LEVEL = {
  THREAT_LEVEL_UNSPECIFIED: 'info',
  THREAT_LEVEL_LOW: 'low',
  THREAT_LEVEL_MEDIUM: 'medium',
  THREAT_LEVEL_HIGH: 'high',
  THREAT_LEVEL_CRITICAL: 'critical',
};

/** Proto threat level -> label, falling back to 'info' for unknown values. */
export function protoThreatLevelToLabel(value) {
  return PROTO_TO_THREAT_LEVEL[value] ?? 'info';
}

/**
 * Returns the timestamp a ranking/recency comparator should use for this
 * item. Items flagged `pubDateMissing: true` get 0 — they sort last in
 * "newest first" comparators and fail every positive-duration recency gate.
 */
export function effectivePubDateMs(item) {
  if (item.pubDateMissing === true) return 0;
  if (item.pubDate instanceof Date) {
    const ms = item.pubDate.getTime();
    return Number.isFinite(ms) ? ms : 0;
  }
  if (typeof item.pubDate === 'number') {
    return Number.isFinite(item.pubDate) ? item.pubDate : 0;
  }
  const ms = new Date(item.pubDate).getTime();
  return Number.isFinite(ms) ? ms : 0;
}
