/** The map time range shared by the 2D SVG map, the deck.gl map and the 3D globe. */
export type TimeRange = '1h' | '6h' | '24h' | '48h' | '7d' | 'all';

const HOUR_MS = 60 * 60 * 1000;

export const TIME_RANGE_MS: Record<TimeRange, number> = {
  '1h': HOUR_MS,
  '6h': 6 * HOUR_MS,
  '24h': 24 * HOUR_MS,
  '48h': 48 * HOUR_MS,
  '7d': 7 * 24 * HOUR_MS,
  all: Infinity,
};

/** Oldest event time the range shows, or null for all. */
export function timeRangeCutoff(range: TimeRange, now = Date.now()): number | null {
  const span = TIME_RANGE_MS[range];
  return Number.isFinite(span) ? now - span : null;
}

/**
 * Confirmed Cloudflare Radar outages are bounded to 28d by the seeder.
 * Keep the full 28d cache visible at the map's default 7d window (and all)
 * while still honoring explicit shorter windows (1h-48h).
 */
export function outageTimeRangeCutoff(range: TimeRange, now = Date.now()): number | null {
  if (range === '7d' || range === 'all') return null;
  return timeRangeCutoff(range, now);
}

/** Epoch ms for a date, ISO string or epoch value; null when missing or unparseable. */
export function parseTimestamp(value: Date | string | number | undefined | null): number | null {
  if (value == null) return null;
  const ts = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(ts) ? ts : null;
}

/**
 * Whether an interval [start, end] overlaps the window [cutoff, now].
 * Ongoing items (missing end or proto 0) overlap whenever start <= now.
 */
export function intervalOverlapsTimeRange(
  start: Date | string | number | null | undefined,
  end: Date | string | number | null | undefined,
  cutoff: number | null,
  now = Date.now(),
): boolean {
  if (cutoff == null) return true;
  const startMs = parseTimestamp(start);
  if (startMs == null) return true;
  if (startMs > now) return false;
  const endMs = end === 0 ? null : parseTimestamp(end);
  if (endMs == null) return true;
  return endMs >= cutoff;
}
