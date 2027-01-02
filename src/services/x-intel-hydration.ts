/**
 * Tiny zero-import hydration freshness check for X Intel so `data-loader.ts`
 * can hydrate from `getHydratedData('xFeed')` synchronously before lazily
 * importing `x-intel.ts` for the live network fetch.
 */

export const X_HYDRATION_MAX_AGE_MS = 24 * 60 * 60 * 1000;
// Mirrors SEED_META.xFeed.maxStaleMin in api/health.js: three missed 15-minute List slots.
export const X_FEED_MAX_STALE_MS = 45 * 60_000;

export function isUsableHydratedXFeed(
  response: { items?: unknown; updatedAt?: string | null } | undefined,
  now = Date.now(),
): boolean {
  if (!response || !Array.isArray(response.items)) return false;
  const updatedAt = Date.parse(response.updatedAt || '');
  return Number.isFinite(updatedAt) && updatedAt > 0 && now - updatedAt <= X_HYDRATION_MAX_AGE_MS;
}

export interface XFeedNoticeInput {
  degraded?: boolean;
  coverage?: { expected?: number; complete?: boolean };
  updatedAt?: string | null;
  lastHealthyAt?: string | null;
}

/**
 * Classify what the panel should say above the posts: `none` (healthy),
 * `incomplete` (some coverage missing, still fresh), or `paused` once the
 * feed has not accepted a page past its freshness limit. A feed without a last
 * update time is paused too: a relay that restarts during an outage loses it.
 */
export function xFeedStatusNotice(
  response: XFeedNoticeInput,
  now = Date.now(),
): { kind: 'none' | 'incomplete' | 'paused'; lastUpdate: string | null } {
  const degraded = response.degraded === true
    || ((response.coverage?.expected ?? 0) > 0 && response.coverage?.complete === false);
  const lastUpdateIso = response.updatedAt || response.lastHealthyAt || null;
  const lastUpdateMs = Date.parse(lastUpdateIso || '');
  const valid = Number.isFinite(lastUpdateMs) && lastUpdateMs > 0;
  const lastUpdate = valid
    ? `${new Date(lastUpdateMs).toISOString().slice(0, 16).replace('T', ' ')} UTC`
    : null;
  if (!valid || now - lastUpdateMs > X_FEED_MAX_STALE_MS) return { kind: 'paused', lastUpdate };
  if (!degraded) return { kind: 'none', lastUpdate };
  return { kind: 'incomplete', lastUpdate };
}
