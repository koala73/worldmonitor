/**
 * The product-analytics opt-out flag. A dependency-free module so startup code
 * (Vercel Web Analytics in src/bootstrap) can read it without pulling in the
 * Umami client. The setter lives in src/services/analytics.ts.
 */
export const ANALYTICS_OPT_OUT_KEY = 'wm-analytics-opt-out';

export function isAnalyticsOptedOut(): boolean {
  try {
    return globalThis.localStorage?.getItem(ANALYTICS_OPT_OUT_KEY) === '1';
  } catch {
    return false;
  }
}
