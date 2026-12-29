/**
 * The `CDN-Cache-Control` values the live sweep expects from production.
 *
 * tests/dashboard-shell.test.mts checks the dashboard value against the handler,
 * so a TTL change fails in its own PR. Without that check, only the sweep sees
 * it, and the sweep runs after the deploy.
 */

/** What vercel.json advertises for the homepage and every corpus family. */
export const CORPUS_EDGE_CACHE_CONTROL = 'public, s-maxage=600, stale-while-revalidate=60';

/** What api/dashboard-shell.ts sends for www /dashboard (#13100). */
export const DASHBOARD_EDGE_CACHE_CONTROL = 'public, s-maxage=60, stale-while-revalidate=60';
