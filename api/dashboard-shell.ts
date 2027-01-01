/**
 * GET www.worldmonitor.app/dashboard and the covered variant hosts' /dashboard
 * (middleware.ts rewrites them here)
 *
 * Serves the built dashboard page with the current World Brief in its HTML.
 * The brief is the largest text on the first screen. Fetched by the app, it
 * reached the browser just as the app replaced the boot skeleton, so it only
 * painted with the finished panel: p75 4.1 s on desktop. In the HTML it is part
 * of the first paint.
 *
 * The CDN keeps the result, so visitors rarely wait for this function. The
 * brief never holds the page back: without one in time, the built page goes
 * out unchanged, and the app paints the brief itself.
 */
import { isAcceptedInsightsSnapshot } from '../shared/insights-snapshot.js';
import { DASHBOARD_SEARCH_HEADER, SHELL_BRIEF_MARKER, shellBriefPanelTitle, shellBriefScript, shellBriefText } from '../shared/shell-brief';
import { variantDashboardFileName, variantForHost } from '../shared/site-variants';
// @ts-expect-error — JS module, no declaration file
import { captureSilentError } from './_sentry-edge.js';
import { readJsonFromUpstashWithStatus } from './_upstash-json.js';

// Near Redis, as api/chat-analyst.ts; the CDN caches the page close to visitors.
export const config = { runtime: 'edge', regions: ['iad1', 'lhr1', 'fra1', 'sfo1'] };

const INSIGHTS_KEY = 'news:insights:v1';
const BUILT_PAGE_PATH = '/dashboard.html';
const PAGE_TIMEOUT_MS = 4_000;
const BRIEF_TIMEOUT_MS = 600;
// Must pass the middleware bot gate: no BOT_UA token, at least 10 chars.
const USER_AGENT = 'Mozilla/5.0 (compatible; WorldMonitorDashboardShell/1.0)';

// Browsers always revalidate. Cloudflare keeps a page for one minute and then
// refetches it from Vercel; Vercel keeps it for one minute and serves its copy
// while it refreshes, so a visitor waits for this function only on a server
// that has no copy at all. A quiet Vercel region can therefore hand out one
// copy older than a minute before it refreshes. One minute because the seeder
// rewrites the brief about every ten minutes, and the app's fast tier (served
// from Cloudflare KV, normally at most about 3 minutes behind Redis) carries
// the same key: a page kept for ten minutes (#13100) showed one brief in the
// skeleton and a different one when the panel hydrated. A page without a
// brief is kept the same way. The page script drops a brief older than an
// hour.
const PAGE_CACHE = {
  'Cache-Control': 'public, max-age=0, must-revalidate',
  'CDN-Cache-Control': 'public, s-maxage=60, stale-while-revalidate=60',
  'Vercel-CDN-Cache-Control': 'public, s-maxage=60, stale-while-revalidate=3000',
};
const NO_STORE = {
  'Cache-Control': 'no-store',
  'CDN-Cache-Control': 'no-store',
  'Vercel-CDN-Cache-Control': 'no-store',
};

async function readBuiltPage(request: Request, pagePath: string): Promise<string> {
  const url = new URL(pagePath, request.url);
  // Skew Protection: during a release the host can already answer from the
  // other deployment. Ask for this one's page.
  const deploymentId = process.env.VERCEL_SKEW_PROTECTION_ENABLED === '1' ? process.env.VERCEL_DEPLOYMENT_ID : undefined;
  if (deploymentId) url.searchParams.set('dpl', deploymentId);
  const headers = new Headers({ accept: 'text/html', 'user-agent': USER_AGENT });
  // Previews require a Vercel sign-in, and this fetch has only the visitor's.
  if (process.env.VERCEL_ENV === 'preview') {
    for (const name of ['cookie', 'x-vercel-protection-bypass']) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
  }
  const response = await fetch(url, {
    headers,
    redirect: 'manual',
    signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
  });
  if (response.status !== 200 || !response.headers.get('content-type')?.startsWith('text/html')) {
    throw new Error(`built dashboard page returned ${response.status}`);
  }
  return response.text();
}

async function readShellBrief(panelTitle: string | null): Promise<string | null> {
  if (!panelTitle) return null;
  // raw: the seeder writes this key without a deployment prefix.
  const { value } = await readJsonFromUpstashWithStatus(INSIGHTS_KEY, BRIEF_TIMEOUT_MS, true);
  if (!isAcceptedInsightsSnapshot(value)) return null;
  const { worldBrief, generatedAt } = value as { worldBrief?: unknown; generatedAt: string };
  const text = typeof worldBrief === 'string' ? shellBriefText(worldBrief) : '';
  return text ? shellBriefScript(text, Date.parse(generatedAt), panelTitle) : null;
}

export default async function handler(
  request: Request,
  ctx?: { waitUntil: (p: Promise<unknown>) => void },
): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD', ...NO_STORE } });
  }

  const variant = variantForHost(new URL(request.url).hostname) ?? 'full';
  const pagePath = variant === 'full' ? BUILT_PAGE_PATH : `/${variantDashboardFileName(variant)}`;
  const panelTitle = shellBriefPanelTitle(variant);
  let page: string;
  let brief: string | null;
  try {
    [page, brief] = await Promise.all([readBuiltPage(request, pagePath), readShellBrief(panelTitle)]);
  } catch (error) {
    captureSilentError(error, {
      tags: { route: 'api/dashboard-shell', step: 'built-page' },
      fingerprint: ['api/dashboard-shell', 'built-page', error instanceof Error ? error.name : 'Error'],
      ctx,
    });
    const search = request.headers.get(DASHBOARD_SEARCH_HEADER) ?? '';
    const location = search.startsWith('?') ? pagePath + search : pagePath;
    return new Response(null, { status: 302, headers: { Location: location, ...NO_STORE } });
  }

  // A function, so `$&` or `$1` in a brief is not read as a replacement pattern.
  const html = brief === null ? page : page.replace(SHELL_BRIEF_MARKER, () => brief);
  const included = html !== page;
  return new Response(request.method === 'HEAD' ? null : html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'X-WM-Shell-Brief': included ? 'included' : 'none',
      ...PAGE_CACHE,
    },
  });
}
