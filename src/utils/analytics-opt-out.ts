/**
 * The product-analytics opt-out flag. A dependency-free module so startup code
 * (Vercel Web Analytics in src/bootstrap) can read it without pulling in the
 * Umami client. The setter lives in src/services/analytics.ts.
 */
import { safeStorageGet } from './safe-storage';

export const ANALYTICS_OPT_OUT_KEY = 'wm-analytics-opt-out';

export function isAnalyticsOptedOut(): boolean {
  return safeStorageGet(ANALYTICS_OPT_OUT_KEY) === '1';
}
