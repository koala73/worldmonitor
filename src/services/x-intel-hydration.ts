/**
 * Tiny zero-import hydration freshness check for X Intel so `data-loader.ts`
 * can hydrate from `getHydratedData('xFeed')` synchronously before lazily
 * importing `x-intel.ts` for the live network fetch.
 */

export const X_HYDRATION_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function isUsableHydratedXFeed(
  response: { items?: unknown; updatedAt?: string | null } | undefined,
  now = Date.now(),
): boolean {
  if (!response || !Array.isArray(response.items)) return false;
  const updatedAt = Date.parse(response.updatedAt || '');
  return Number.isFinite(updatedAt) && updatedAt > 0 && now - updatedAt <= X_HYDRATION_MAX_AGE_MS;
}
