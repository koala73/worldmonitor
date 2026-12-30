import { acceptQuality, isKnownPublicPagePath, originNotFoundResponse } from './src/config/agent-not-found';
import {
  DOCS_PUBLIC_ORIGIN,
  DOCS_UPSTREAM_ORIGIN,
  DOCS_UPSTREAM_TIMEOUT_MS,
  filterDocsSitemapXml,
  isDocsFullDocumentRequest,
  isDocsGeneratedApiEndpointPath,
  isDocsHtmlDocumentPath,
  rewriteDocsLocaleHtml,
  shouldTransformDocsUpstreamHtml,
} from './src/config/docs-locale-seo';
import { getRootlessDocsDestination } from './src/config/docs-root-redirects';
import agentRequestPolicy from './shared/agent-request-policy.json';
import { isMcpProductionAliasPath, normalizeMcpHost } from './shared/mcp-host-policy';
import { chokepointStatusViewModel } from './scripts/crawlable-live-tools.mjs';
import {
  CHOKEPOINT_ANSWER_HEAD_ATTRIBUTE,
  chokepointAnswerHead,
  chokepointPulseRecord,
  renderChokepointLiveSection,
  replaceChokepointAnswerHead,
  replaceChokepointLiveSection,
} from './scripts/crawlable-chokepoint-live.mjs';
import { liveTopicPageForPath, liveTopicReading } from './scripts/live-pages/index.mjs';
import { liveHeaderSlug, renderLiveTopicHeader, replaceLiveSection, replaceLiveTopicHead } from './scripts/live-pages/common.mjs';
import {
  PIZZA_INDEX_PAGE_PATH,
  PIZZA_INDEX_SLUG,
  PIZZA_INDEX_STATUS_PATH,
  pizzaIndexLiveMeta,
  pizzaIndexReading,
  renderPizzaIndexSection,
  withoutExpiredPizzaIndex,
} from './scripts/live-pages/pentagon-pizza-index.mjs';
import {
  SITUATION_PAGE_PATH,
  situationMarker,
  situationReading,
  situationSections,
} from './scripts/situation-page/sections.mjs';
import { CHOKEPOINT_REGISTRY } from './src/config/chokepoint-registry';
import {
  CHOKEPOINT_HUB_LIVE_SLUG,
  CHOKEPOINT_HUB_SOURCE_SLUG,
  chokepointHubFaqs,
  chokepointHubHead,
  chokepointHubLiveRows,
  chokepointHubStatics,
  renderChokepointHubLiveSection,
  renderChokepointHubSourceLine,
  replaceChokepointHubHead,
  replaceChokepointHubLd,
} from './scripts/chokepoint-hub-live.mjs';
import { FIRST_TOUCH_REISSUE_PATH, firstTouchSetCookie, reissueFirstTouchSetCookie } from './shared/acquisition-source';
import { DASHBOARD_SEARCH_HEADER, shellBriefPanelTitle } from './shared/shell-brief';
import { variantForHost } from './shared/site-variants';
import { next, rewrite } from '@vercel/functions/middleware';

type LiveTopicPage = NonNullable<ReturnType<typeof liveTopicPageForPath>>;

const SITUATION_SECTIONS = situationSections(CHOKEPOINT_REGISTRY);

function userAgentTokenPattern(tokens: readonly string[]): RegExp {
  return new RegExp(`(?:^|[^a-z0-9-])(?:${tokens.join('|')})(?:$|[^a-z0-9-])`, 'i');
}

const AGENT_UA = userAgentTokenPattern(agentRequestPolicy.userAgents);

// Assistants that fetch a page for a person (orank `agent-ua-markdown`). They
// get the Markdown homepage when they accept any format, and HTML when their
// Accept header names text/html ahead of Markdown.
const USER_FETCHER_UA = userAgentTokenPattern(agentRequestPolicy.userFetchers);

// AI crawlers and assistant fetchers allowed to read `/api/**/*.md` twins past
// the bot gate. The shared agent list plus the tokens it does not carry; that
// list also drives the Cloudflare firewall expressions, so it is not widened
// here. Every other client meets the same gate as the twin's direct route.
const MARKDOWN_TWIN_CRAWLER_UA = userAgentTokenPattern([
  ...agentRequestPolicy.userAgents,
  'anthropic-ai',
  'Claude-User',
  'CCBot',
  'OAI-SearchBot',
]);

const BOT_UA =
  /bot|crawl|spider|slurp|archiver|wget|curl\/|python-requests|scrapy|httpclient|go-http|java\/|libwww|perl|ruby|php\/|ahrefsbot|semrushbot|mj12bot|dotbot|baiduspider|yandexbot|sogou|bytespider|petalbot|gptbot|claudebot|ccbot/i;

const SOCIAL_PREVIEW_UA =
  /twitterbot|facebookexternalhit|linkedinbot|slackbot|telegrambot|whatsapp|discordbot|redditbot/i;

const SOCIAL_PREVIEW_PATHS = new Set(['/api/story', '/api/og-story']);
const LEGACY_DASHBOARD_ROOT_QUERY_KEYS = ['lat', 'lon', 'zoom', 'view', 'timeRange', 'layers', 'c', 'country', 'chokepoint'] as const;
const UNBOUNDED_DASHBOARD_ROOT_QUERY_KEYS = ['lat', 'lon', 'zoom'] as const;

// Paths that bypass bot/script UA filtering below. Each must carry its own
// auth (API key, shared secret, or intentionally-public semantics) because
// this list disables the middleware's generic bot gate.
// - /api/version, /api/health: intentionally public, monitoring-friendly.
// - /api/seed-contract-probe: requires RELAY_SHARED_SECRET header; called by
//   UptimeRobot + ops curl. Was blocked by the curl/bot UA regex before this
//   exception landed (Vercel log 2026-04-15: "Middleware 403 Forbidden" on
//   /api/seed-contract-probe).
// - /api/internal/brief-why-matters: requires RELAY_SHARED_SECRET Bearer
//   (subtle-crypto HMAC timing-safe compare in server/_shared/internal-auth.ts).
//   Called from the Railway digest-notifications cron whose fetch() uses the
//   Node undici default UA, which is short enough to trip the "no UA or
//   suspiciously short" 403 below (Railway log 2026-04-21 post-#3248 merge:
//   every cron call returned 403 and silently fell back to legacy Gemini).
// - /api/llms.txt: static, intentionally-public agent-discovery document
//   (the section-level llms.txt for the developer/API surface, served from
//   public/api/llms.txt). It MUST bypass the bot gate — AI crawlers (ClaudeBot,
//   GPTBot, PerplexityBot, CCBot, …) are the entire audience for an llms.txt,
//   yet every one of those UAs matches BOT_UA and would otherwise 403.
// - /api/product-catalog: public read-only pricing catalog (Redis-cached,
//   keyless, advertised as service-meta in /.well-known/api-catalog). Agents
//   evaluating the product are a primary audience; an agent-journey run (#4854)
//   got 403 here and concluded the endpoint didn't exist.
// - /api/download.md: curated static markdown twin of GET /api/download.
//   Kept on the exact allowlist so a future glob refactor cannot drop the
//   sampled URL. Other GET/HEAD /api/**/*.md twins pass only for AI crawlers
//   or when their sibling is on this list (isMarkdownTwinBypass() below); a
//   twin renders its sibling, so a generic script gets the sibling's 403.
const PUBLIC_API_PATHS = new Set([
  '/api/version',
  '/api/health',
  '/api/seed-contract-probe',
  '/api/internal/brief-why-matters',
  '/api/internal/mcp',
  '/api/llms.txt',
  '/api/product-catalog',
  '/api/download.md',
  // Public, unauthenticated (security: []) GET RPCs declared in OpenAPI and
  // PUBLIC_NO_AUTH_RPC_PATHS (server/gateway.ts). Letting agents and scanners
  // reach them past the bot-UA gate exposes live 200 responses with the
  // origin's IETF RateLimit-Policy / RateLimit-Limit headers.
  '/api/scorecard/v1/list-five-factor-scorecards',
  '/api/scorecard/v1/get-five-factor-scorecard',
  '/api/scorecard/v1/get-bloc-scorecard',
  '/api/intelligence/v1/get-china-decision-signals',
  '/api/resilience/v1/get-runtime-manifest',
]);

function isMarkdownTwinBypass(pathname: string, method: string, ua: string): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false;
  if (!pathname.startsWith('/api/') || !pathname.endsWith('.md')) return false;
  if (pathname.includes('..') || pathname.includes('//')) return false;
  if (pathname.length <= '/api/.md'.length) return false;
  return PUBLIC_API_PATHS.has(pathname.slice(0, -3)) || MARKDOWN_TWIN_CRAWLER_UA.test(ua);
}

const SOCIAL_IMAGE_UA =
  /Slack-ImgProxy|Slackbot|twitterbot|facebookexternalhit|linkedinbot|telegrambot|whatsapp|discordbot|redditbot/i;

// Must match the exact route shape enforced by
// api/brief/carousel/[userId]/[issueDate]/[page].ts:
//   /api/brief/carousel/<userId>/YYYY-MM-DD-HHMM/<0|1|2>
// The issueDate segment is a per-run slot (date + HHMM in the user's
// tz) so same-day digests produce distinct carousel URLs.
// pageFromIndex() in brief-carousel-render.ts accepts only 0/1/2, so
// the trailing segment is tightly bounded.
const BRIEF_CAROUSEL_PATH_RE =
  /^\/api\/brief\/carousel\/[^/]+\/\d{4}-\d{2}-\d{2}-\d{4}\/[0-2]\/?$/;

function hasLegacyDashboardRootState(searchParams: URLSearchParams): boolean {
  return LEGACY_DASHBOARD_ROOT_QUERY_KEYS.some((key) => searchParams.has(key));
}

function hasUnboundedDashboardRootState(searchParams: URLSearchParams): boolean {
  return UNBOUNDED_DASHBOARD_ROOT_QUERY_KEYS.some((key) => searchParams.has(key));
}

/** Query keys that create duplicate index entries without changing document identity. */
const INDEX_NOISE_QUERY_KEYS = new Set([
  'ref',
  'wm_referral',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_content',
  'utm_term',
]);

/**
 * The one URL a crawler should be spending its budget on for this request, or
 * null when it already asked for it.
 *
 * Two collapses, applied together so a URL carrying both costs one hop:
 *
 *  - Index-noise query keys (`ref`, `wm_referral`, `utm_*`) are dropped. They
 *    change nothing about document identity (#7380).
 *  - A legacy root deep link (`/?lat=…&zoom=…&layers=…`) becomes the
 *    param-free `/dashboard`. That query is map state, and any lat/lon/zoom/
 *    layer combination is a distinct URL, so forwarding it into the redirect
 *    published an unbounded redirect space: Search Console's "Page with
 *    redirect" bucket grew 199 -> 1,271 in three months, 301 of the exported
 *    URLs being map states (#7660). `/dashboard` is already the rel=canonical
 *    for every one of them, so a crawler loses nothing by going straight there.
 *    Note this collapse reaches www only: Vercel applies vercel.json
 *    `redirects` before middleware, and the variant hosts have their own
 *    `/` -> `/dashboard` host redirect, so on those hosts robots.variant.txt
 *    is what keeps a crawler off the space (probed against production).
 * Bounded root entity links also move to `/dashboard`, retaining their state
 * in the same hop as attribution cleanup.
 *
 * Humans are deliberately excluded from the second collapse — the params are
 * what makes a shared or bookmarked legacy link open the view it encodes, and
 * they still reach `/dashboard` with the state intact below. That split is why
 * the redirect built from this must carry `Vary: User-Agent` and no-store.
 *
 * The caller gates this on BOT_UA, which is broader than "search crawler" — it
 * also matches generic HTTP clients (curl, python-requests, wget). Accepted:
 * map state only renders in a JS-executing browser, so a script fetching
 * `/?lat=…` receives the same SPA shell either way, and the user-triggered
 * assistant agents (ChatGPT-User, Claude-User, Perplexity-User) do not match
 * BOT_UA at all — they take the human branch and keep the state.
 */
function crawlerCanonicalUrl(url: URL): URL | null {
  let changed = false;
  const next = new URL(url);
  for (const key of [...next.searchParams.keys()]) {
    if (INDEX_NOISE_QUERY_KEYS.has(key) || key.toLowerCase().startsWith('utm_')) {
      next.searchParams.delete(key);
      changed = true;
    }
  }
  if (next.pathname === '/' && hasUnboundedDashboardRootState(next.searchParams)) {
    next.pathname = '/dashboard';
    for (const key of [...LEGACY_DASHBOARD_ROOT_QUERY_KEYS, 'expanded', 't', 'ts']) {
      next.searchParams.delete(key);
    }
    changed = true;
  } else if (next.pathname === '/' && hasLegacyDashboardRootState(next.searchParams)) {
    next.pathname = '/dashboard';
    changed = true;
  }
  return changed ? next : null;
}
/**
 * Headers for a 308 whose Location was chosen by User-Agent.
 *
 * `Cache-Control` alone is not enough at this edge: vercel.json gives `/` a
 * `CDN-Cache-Control` / `Vercel-CDN-Cache-Control` of `public, s-maxage=600`,
 * and those take priority over `Cache-Control` for the shared cache — so the
 * CDN could store one User-Agent's Location and replay it to the other for ten
 * minutes, silently undoing the split. Every layer that could store this
 * response has to be told not to, and `Vary` alone cannot protect a sibling
 * response that omitted it (RFC 9111).
 */
function uaConditionedRedirectHeaders(location: URL): Record<string, string> {
  return {
    Location: location.toString(),
    Vary: 'User-Agent',
    'Cache-Control': 'private, no-store',
    'CDN-Cache-Control': 'no-store',
    'Vercel-CDN-Cache-Control': 'no-store',
  };
}

/**
 * A person opening a page, as opposed to a crawler, an API or asset fetch, or
 * a speculative prefetch the person may never view.
 */
function isHumanPageNavigation(request: Request, url: URL): boolean {
  if (request.method !== 'GET') return false;
  if (BOT_UA.test(request.headers.get('user-agent') ?? '')) return false;
  const path = url.pathname;
  if (path === '/api' || path.startsWith('/api/') || path === '/mcp' || path.startsWith('/mcp/')) return false;
  // The live-page branch's own fetch of the built page carries no visitor
  // cookies; a cookie set on it would be copied onto the visitor's response.
  if (url.searchParams.has(BUILT_PAGE_PARAM)) return false;
  const purpose = `${request.headers.get('sec-purpose') ?? ''} ${request.headers.get('purpose') ?? ''}`;
  if (/prefetch/i.test(purpose)) return false;
  const dest = request.headers.get('sec-fetch-dest');
  if (dest) return dest === 'document';
  return /text\/html/i.test(request.headers.get('accept') ?? '');
}

function withSetCookie(response: Response, setCookie: string): Response {
  // Copied rather than mutated: Response.redirect() and fetch() responses
  // have immutable headers.
  const headers = new Headers(response.headers);
  headers.append('set-cookie', setCookie);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

// A synchronous routing result stays synchronous.
export default function middleware(request: Request) {
  if (request.method === 'POST' && new URL(request.url).pathname === FIRST_TOUCH_REISSUE_PATH) {
    return reissueFirstTouch(request);
  }
  const response = route(request);
  return response instanceof Promise
    ? response.then((resolved) => withFirstTouch(request, resolved))
    : withFirstTouch(request, response);
}

function reissueFirstTouch(request: Request): Response {
  const headers = new Headers({ 'cache-control': 'no-store' });
  const setCookie = BOT_UA.test(request.headers.get('user-agent') ?? '') ? null : reissueFirstTouchSetCookie({
    url: request.url,
    cookieHeader: request.headers.get('cookie'),
    now: Date.now(),
  });
  if (setCookie) headers.set('set-cookie', setCookie);
  return new Response(null, { status: 204, headers });
}

/**
 * Record the first touch on a response Cloudflare never stores: a URL with a
 * query string, such as a campaign link. Cloudflare does not store a response
 * that sets a cookie, and its rule (scripts/cloudflare-cache-rule.mjs) claims
 * only URLs with no query, so every other page must leave here without one
 * (#12752). Those pages record the visit in their own script, which also covers
 * a page served from the cache, where this code never runs.
 */
function withFirstTouch(request: Request, response: Response | undefined): Response | undefined {
  const url = new URL(request.url);
  if (!url.search) return response;
  if (!isHumanPageNavigation(request, url)) return response;
  const setCookie = firstTouchSetCookie({
    url: request.url,
    cookieHeader: request.headers.get('cookie'),
    referrer: request.headers.get('referer'),
    now: Date.now(),
  });
  if (!setCookie) return response;
  return response ? withSetCookie(response, setCookie) : next({ headers: { 'set-cookie': setCookie } });
}

function route(request: Request) {
  const url = new URL(request.url);
  const ua = request.headers.get('user-agent') ?? '';
  const path = url.pathname;
  const host = normalizeMcpHost(request.headers.get('host') ?? url.hostname);
  const aliasMcpRequest = isMcpProductionAliasPath(url.hostname, path)
    || isMcpProductionAliasPath(request.headers.get('host') ?? '', path);

  // Product MCP aliases (retired, or served like api.) are owned by the MCP
  // handler. Let every policy request reach it so it either serves the
  // transport or returns the protocol-shaped migration response and emits one
  // bounded migration event. This bypass must precede generic crawler/API bot
  // gates, which otherwise turn direct alias transport calls into a 403.
  // The handler repeats the policy because dotted well-known paths bypass this
  // middleware matcher.
  if (aliasMcpRequest) return;

  // Bots indexing ?ref= / utm_* dashboard URLs as distinct pages (#7380), and
  // map-state deep links as an unbounded redirect space (#7660). Humans still
  // receive both so referral-capture, analytics, and shared map views keep
  // working; crawlers are 308'd to the clean canonical document URL.
  if (
    (request.method === 'GET' || request.method === 'HEAD') &&
    !path.startsWith('/api/') &&
    BOT_UA.test(ua)
  ) {
    const cleaned = crawlerCanonicalUrl(url);
    if (cleaned) {
      // Built by hand rather than via Response.redirect() so the response can
      // carry Vary + no-store. This redirect is decided by User-Agent; a 308
      // is cacheable by default (RFC 9110 §15.4.9). Without those headers a
      // crawler can warm the tagged URL and a shared edge cache can replay
      // the clean Location to a human, stripping `ref` before referral capture
      // or dropping the map state out of a shared link (#7660).
      return new Response(null, { status: 308, headers: uaConditionedRedirectHeaders(cleaned) });
    }
  }

  // Preserve the complete state and attribution in a person's legacy link.
  // Crawlers have already reached /dashboard through crawlerCanonicalUrl(),
  // retaining bounded entity state but collapsing coordinate combinations.
  //
  // Built by hand rather than via Response.redirect() so it can carry Vary. The
  // same request URL now yields two different Locations depending on the
  // User-Agent, and a 308 is cacheable by default (RFC 9110 §15.4.9): a shared
  // cache that stored this one without Vary would replay `/dashboard?<map
  // state>` to the crawler the branch above exists to keep off that URL. This
  // is the rule docs/solutions/integration-issues/mcp-crawler-get-and-method-
  // aware-canonical-redirects.md states: cacheable(response) implies Vary
  // covers every header the branch read.
  if (path === '/' && hasLegacyDashboardRootState(url.searchParams)) {
    const dashboardUrl = url;
    dashboardUrl.pathname = '/dashboard';
    return new Response(null, { status: 308, headers: uaConditionedRedirectHeaders(dashboardUrl) });
  }

  const accept = request.headers.get('accept');
  const markdownQuality = acceptQuality(accept, 'text/markdown') ?? 0;
  const wantsHomepageMarkdown = /(?:^|,)\s*text\/markdown\s*(?:;|,|$)/i.test(accept ?? '') &&
    markdownQuality > 0 && markdownQuality >= (acceptQuality(accept, 'text/html', true) ?? 0);
  // Wildcards count for both types (RFC 9110 §12.5.1): `*/*` alone ties and
  // picks Markdown, while `text/markdown;q=0` refuses it whatever else follows.
  const fetcherMarkdownQuality = accept ? (acceptQuality(accept, 'text/markdown', true) ?? 0) : 1;
  const userFetcherWantsMarkdown = USER_FETCHER_UA.test(ua) && fetcherMarkdownQuality > 0 &&
    fetcherMarkdownQuality >= (acceptQuality(accept, 'text/html', true) ?? 0);

  if (
    path === '/' &&
    (host === 'www.worldmonitor.app' || host === 'worldmonitor.app') &&
    (request.method === 'GET' || request.method === 'HEAD') &&
    url.searchParams.get('mode') !== 'agent' &&
    (AGENT_UA.test(ua) || userFetcherWantsMarkdown || wantsHomepageMarkdown)
  ) {
    return new Response(null, {
      headers: {
        'x-middleware-rewrite': new URL('/pro/home.md', url).toString(),
        'Content-Type': 'text/markdown; charset=utf-8',
        Vary: 'User-Agent, Accept',
        'Cache-Control': 'private, no-store',
        'CDN-Cache-Control': 'no-store',
        'Vercel-CDN-Cache-Control': 'no-store',
      },
    });
  }

  if (request.method === 'GET' || request.method === 'HEAD') {
    const docsDestination = getRootlessDocsDestination(path);
    if (docsDestination) {
      const canonicalUrl = new URL(docsDestination);
      canonicalUrl.search = url.search;
      return Response.redirect(canonicalUrl.toString(), 308);
    }
  }

  // Every upstream docs response goes through the cookie filter. The two
  // first-party MCP routes keep their explicit rewrites in vercel.json.
  if (path === '/docs/' || path === '/docs/mcp' || path === '/docs/mcp/server-card') return;
  if (path.startsWith('/docs/')) return proxyDocs(request, url, host);

  if (request.method === 'GET' || request.method === 'HEAD') {
    // Real HTTP 404 for unknown pages. Agents get markdown (orank
    // `agent-friendly-404`); browsers that send Accept: text/html get HTML.
    // A rewrite to a static file would 200. Files with extensions skip this
    // matcher and fall through to public/404.html.
    if (!isKnownPublicPagePath(path)) {
      return originNotFoundResponse(path, request);
    }

    // The query stays out of the rewritten URL, which is the CDN cache key:
    // every map state shares one cached page, and the app reads the query from
    // the address bar. A header carries it for the one answer that needs it, the
    // redirect to the static page.
    const dashboardVariant = variantForHost(host);
    if (
      path === '/dashboard' &&
      (host === 'www.worldmonitor.app' ||
        (dashboardVariant !== null && shellBriefPanelTitle(dashboardVariant) !== null) ||
        process.env.VERCEL_ENV === 'preview')
    ) {
      const headers = new Headers(request.headers);
      headers.set(DASHBOARD_SEARCH_HEADER, url.search);
      return rewrite(new URL('/api/dashboard-shell', url), { request: { headers } });
    }

    if (isLiveHtmlRequest(request, url)) {
      if (CHOKEPOINT_PAGE_PATH.test(url.pathname)) return liveChokepointPage(url);
      if (url.pathname === CHOKEPOINT_HUB_PATH) return liveChokepointHubPage(url);
      if (url.pathname === SITUATION_PAGE_PATH) return liveSituationPage(url);
      if (url.pathname === PIZZA_INDEX_PAGE_PATH) return livePizzaIndexPage(url);
      const topic = liveTopicPageForPath(url.pathname);
      if (topic) return liveTopicPage(url, topic);
    }
  }

  // Only apply bot filtering to /api/* paths.
  //
  // /favico/* is deliberately NOT gated: it serves public static brand
  // assets (favicons, app icons, the email logo) that must be retrievable
  // by ANY client — browsers, email clients and their image proxies, link
  // unfurlers, preview scrapers. Bot-gating it broke the logo in
  // transactional emails when a client/proxy fetched with a script-like UA
  // (the same reason Cloudflare's "Block API Bots" rule was narrowed to
  // /api/* only). /favico/* is also removed from the matcher below so the
  // middleware never runs on it.
  if (!path.startsWith('/api/')) {
    return;
  }

  // Allow social preview/image bots on OG image assets.
  //
  // Image-returning API routes that don't end in `.png` also need
  // an explicit carve-out — otherwise server-side fetches from
  // Slack / Telegram / Discord / LinkedIn / WhatsApp / Facebook /
  // Twitter / Reddit all trip the BOT_UA gate below. Telegram
  // surfaces it as error 400 "WEBPAGE_CURL_FAILED" on sendMediaGroup;
  // the others silently drop the preview image.
  //
  // Only the brief carousel route shape is allowlisted — a strict
  // regex (same shape enforced by the handler) prevents a future
  // /api/brief/carousel/admin or similar sibling from accidentally
  // inheriting this bypass. HMAC token in the URL is the real auth;
  // this allowlist is defence-in-depth for any well-shaped request
  // whose UA happens to be in SOCIAL_IMAGE_UA.
  if (
    path.endsWith('.png') ||
    BRIEF_CAROUSEL_PATH_RE.test(path)
  ) {
    if (SOCIAL_IMAGE_UA.test(ua)) {
      return;
    }
  }

  // Allow social preview bots on exact OG routes only
  if (SOCIAL_PREVIEW_UA.test(ua) && SOCIAL_PREVIEW_PATHS.has(path)) {
    return;
  }

  // Public endpoints bypass all bot filtering
  if (PUBLIC_API_PATHS.has(path) || isMarkdownTwinBypass(path, request.method, ua)) {
    return;
  }

  // Authenticated Pro API clients bypass UA filtering. This is a cheap
  // edge heuristic, not auth — real validation (SHA-256 hash vs Convex
  // userApiKeys + entitlement) happens in server/gateway.ts. To keep the
  // bot-UA shield meaningful, require the `wm_` prefix plus 40–64 lowercase
  // hex chars. User keys are 40 hex chars; enterprise keys may be longer.
  // A random scraper would still have to guess this format, and spoofed-but-
  // well-shaped keys still 401 at the gateway.
  const WM_KEY_SHAPE = /^wm_[a-f0-9]{40,64}$/;
  const apiKey =
    request.headers.get('x-worldmonitor-key') ??
    request.headers.get('x-api-key') ??
    '';
  if (WM_KEY_SHAPE.test(apiKey)) {
    return;
  }

  if (BOT_UA.test(ua) || !ua || ua.length < 10) {
    return Response.json(agentRequestPolicy.blockedResponse, {
      status: 403,
      headers: {
        'Cache-Control': 'no-store',
        'CDN-Cache-Control': 'no-store',
        'RateLimit-Policy': '"default";q=600;w=60',
        'RateLimit-Limit': '600',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }
}

function docsResponseHeaders(upstream: Response, host: string, pathname = ''): Headers {
  const headers = new Headers(upstream.headers);
  // Keep vendor cookies and routing directives out of the app response.
  for (const name of upstream.headers.keys()) {
    if (name === 'set-cookie' || name.startsWith('x-middleware-') || name.startsWith('x-vercel-')) {
      headers.delete(name);
    }
  }
  const existingRobots = headers.get('x-robots-tag');
  if (host !== new URL(DOCS_PUBLIC_ORIGIN).hostname) {
    headers.set('x-robots-tag', existingRobots ? `noindex, ${existingRobots}` : 'noindex');
  } else if (isDocsGeneratedApiEndpointPath(pathname)) {
    const directive = 'noindex, follow';
    headers.set('x-robots-tag', existingRobots ? `${directive}, ${existingRobots}` : directive);
  }
  const varyParts = new Set(
    (headers.get('vary') ?? '').split(',').map((part) => part.trim().toLowerCase()).filter(Boolean),
  );
  for (const name of ['host', 'accept', 'rsc', 'next-router-state-tree', 'next-router-prefetch', 'next-router-segment-prefetch', 'next-url']) {
    varyParts.add(name);
  }
  headers.set('vary', [...varyParts].join(', '));
  return headers;
}

// Chokepoint pages are built from a weekly pulse snapshot. Crawlers run no
// hydrate script, so an answer engine asking "is Hormuz open right now?" read
// that week-old capture. Full-document GETs get the built page with its live
// section re-rendered from the current public reading; any failure serves the
// built page unchanged.
const CHOKEPOINT_PAGE_PATH = /^\/chokepoints\/[a-z0-9-]+\/$/;
// The hub table, its FAQ answers and their JSON-LD state the same weekly pulse.
const CHOKEPOINT_HUB_PATH = '/chokepoints/';
// The inner fetch of the built page uses this query marker so it skips this
// branch. A URL rather than a header keeps the built and live variants under
// different cache keys; a shared cache never answers a page request with the
// built copy. A client that sends it only receives the built page.
const BUILT_PAGE_PARAM = 'wm-built';
const LIVE_PAGE_FETCH_TIMEOUT_MS = 4_000;
// The reading refreshes every few minutes; the built page's hour-long browser
// cache would hold it for an hour.
const LIVE_PAGE_CACHE_CONTROL = 'public, max-age=300, must-revalidate';
const LIVE_PAGE_CDN_CACHE_CONTROL = 'public, s-maxage=300, stale-while-revalidate=60';
// Must pass the /api/* bot gate below: no BOT_UA token, at least 10 chars.
const LIVE_PAGE_USER_AGENT = 'Mozilla/5.0 (compatible; WorldMonitorLivePages/1.0)';
const CHOKEPOINT_STATUS_PUBLIC_PATH = '/api/supply-chain/v1/get-chokepoint-status?public=1';

function decodeAttribute(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function sectionAttribute(html: string, name: string): string | null {
  const match = html.match(new RegExp(`<section[^>]*\\sdata-live-chokepoint\\b[^>]*\\s${name}="([^"]*)"`));
  return match ? decodeAttribute(match[1] ?? '') : null;
}

const passThroughToOrigin = () => new Response(null, { headers: { 'x-middleware-next': '1' } });

function isLiveHtmlRequest(request: Request, url: URL): boolean {
  if (request.method !== 'GET' || url.searchParams.has(BUILT_PAGE_PARAM)) return false;
  const accept = request.headers.get('accept');
  return !accept || (acceptQuality(accept, 'text/html', true) ?? 0) > 0;
}

async function fetchPublicReading(url: URL, statusPath: string): Promise<unknown> {
  const status = await fetch(new URL(statusPath, url), {
    headers: { accept: 'application/json', 'user-agent': LIVE_PAGE_USER_AGENT },
    signal: AbortSignal.timeout(LIVE_PAGE_FETCH_TIMEOUT_MS),
  });
  if (!status.ok) throw new Error(`public reading ${status.status}`);
  return status.json();
}

/**
 * Serves the built page with its live section re-rendered by `render`, which
 * returns the new HTML or null to keep the built reading. Any failure serves
 * the built page; a missing built page falls through to the origin.
 */
async function liveHtmlPage(url: URL, kind: string, render: (html: string) => Promise<string | null>): Promise<Response> {
  let page: Response;
  let html: string;
  const builtUrl = new URL(url.pathname, url);
  builtUrl.searchParams.set(BUILT_PAGE_PARAM, '1');
  try {
    page = await fetch(builtUrl, {
      headers: { accept: 'text/html', 'user-agent': LIVE_PAGE_USER_AGENT },
      redirect: 'manual',
      signal: AbortSignal.timeout(LIVE_PAGE_FETCH_TIMEOUT_MS),
    });
    if (page.status !== 200) return passThroughToOrigin();
    html = await page.text();
  } catch {
    return passThroughToOrigin();
  }

  const headers = new Headers(page.headers);
  // fetch() already decoded the body; framing headers do not describe the new string.
  for (const name of ['content-encoding', 'content-length', 'transfer-encoding', 'connection']) {
    headers.delete(name);
  }
  // Also on the fallback, so a browser re-asks once the reading recovers.
  headers.set('cache-control', LIVE_PAGE_CACHE_CONTROL);
  headers.set('cdn-cache-control', LIVE_PAGE_CDN_CACHE_CONTROL);
  headers.set('vercel-cdn-cache-control', LIVE_PAGE_CDN_CACHE_CONTROL);
  const builtPage = () => new Response(html, { status: 200, headers });

  try {
    const live = await render(html);
    if (live === null) return builtPage();
    headers.set('x-wm-live-page', kind);
    // The built file's validators describe a different body.
    headers.delete('etag');
    headers.delete('last-modified');
    return new Response(live, { status: 200, headers });
  } catch {
    return builtPage();
  }
}

function liveChokepointPage(url: URL): Promise<Response> {
  return liveHtmlPage(url, 'chokepoint', async (html) => {
    const id = sectionAttribute(html, 'data-chokepoint-id');
    const displayName = sectionAttribute(html, 'data-chokepoint-name');
    if (!id || !displayName) return null;
    // Missing row, stale snapshot, or out-of-range score: the view model throws
    // rather than return a reading it cannot vouch for.
    const view = chokepointStatusViewModel(await fetchPublicReading(url, CHOKEPOINT_STATUS_PUBLIC_PATH), id);
    const pulse = chokepointPulseRecord(view);
    const answerHead = sectionAttribute(html, CHOKEPOINT_ANSWER_HEAD_ATTRIBUTE) === 'true';
    // The built head states the built reading. When the live reading cannot
    // fill the head, the built page is served whole so head and answer agree.
    const head = answerHead ? chokepointAnswerHead({ displayName, pulse }) : null;
    if (answerHead && head === null) return null;
    const section = renderChokepointLiveSection({
      chokepoint: { id, displayName },
      pulse,
      live: true,
      answerHead,
    });
    const live = replaceChokepointLiveSection(html, section);
    if (live === null || head === null) return live;
    return replaceChokepointAnswerHead(live, { ...head, dateModified: pulse.asOf.slice(0, 10) });
  });
}

/**
 * /chokepoints/ with every place that states the reading re-rendered from the
 * current public reading: FAQ answers, status table, source line, FAQPage and
 * ItemList JSON-LD. All or nothing: a missing or unpublishable row, or a page
 * whose markers or JSON-LD nodes are not where the build puts them, serves
 * the built page whole.
 */
function liveChokepointHubPage(url: URL): Promise<Response> {
  return liveHtmlPage(url, CHOKEPOINT_HUB_LIVE_SLUG, async (html) => {
    const idForName = new Map(CHOKEPOINT_REGISTRY.map((entry) => [entry.displayName, entry.id]));
    const statics = chokepointHubStatics(html, (displayName) => idForName.get(displayName));
    // Every registry waterway exactly once, or the built page stays.
    if (statics.length !== idForName.size || new Set(statics.map((entry) => entry.id).filter(Boolean)).size !== idForName.size) return null;
    const rows = chokepointHubLiveRows(await fetchPublicReading(url, CHOKEPOINT_STATUS_PUBLIC_PATH), statics);
    const asOf = rows.map((row) => row.asOf).sort().reverse()[0]!;
    let next = replaceLiveSection(html, CHOKEPOINT_HUB_LIVE_SLUG, renderChokepointHubLiveSection(rows, { live: true }));
    if (next === null) return null;
    const sourceMatch = next.match(/<p class="source" data-snapshot-source="([^"]*) ([^" ]*)">Sources: World Monitor weekly pulse snapshot/);
    if (!sourceMatch) return null;
    next = replaceLiveSection(next, CHOKEPOINT_HUB_SOURCE_SLUG, renderChokepointHubSourceLine({
      live: true,
      asOf,
      snapshotPath: decodeAttribute(sourceMatch[1] ?? ''),
      registryPath: decodeAttribute(sourceMatch[2] ?? ''),
    }));
    if (next === null) return null;
    const head = chokepointHubHead({ count: rows.length, live: true });
    next = replaceChokepointHubHead(next, head);
    if (next === null) return null;
    return replaceChokepointHubLd(next, rows, chokepointHubFaqs(rows, { live: true }), { description: head.description });
  });
}

function liveTopicPage(url: URL, topic: LiveTopicPage): Promise<Response> {
  return liveHtmlPage(url, topic.slug, async (html) => {
    const record = liveTopicReading(topic, await fetchPublicReading(url, topic.statusPath));
    // An unpublishable reading (stale, empty) keeps the built page's dated one.
    if (record === null) return null;
    const next = replaceLiveSection(html, topic.slug, topic.renderSection(record, { live: true }));
    if (next === null) return null;
    const withHeader = replaceLiveSection(next, liveHeaderSlug(topic.slug), renderLiveTopicHeader(topic, record, { live: true })) ?? next;
    const meta = topic.liveMeta?.(record) ?? null;
    return meta ? replaceLiveTopicHead(withHeader, meta) : withHeader;
  });
}

/**
 * The glossary page's level section. The blog build ships the last published
 * reading, dated; this swaps in the current level. No current level (expired
 * seed, closed-only poll, failed read) keeps the built section, unless its
 * published reading has aged out since the build.
 */
function livePizzaIndexPage(url: URL): Promise<Response> {
  return liveHtmlPage(url, PIZZA_INDEX_SLUG, async (html) => {
    let view: ReturnType<typeof pizzaIndexReading> = null;
    try {
      view = pizzaIndexReading(await fetchPublicReading(url, PIZZA_INDEX_STATUS_PATH));
    } catch {
      view = null;
    }
    if (view === null) return withoutExpiredPizzaIndex(html);
    const next = replaceLiveSection(html, PIZZA_INDEX_SLUG, renderPizzaIndexSection(view));
    if (next === null) return null;
    // Stamp the live level into the title/meta too; fail-open inside
    // replaceLiveTopicHead if the built head tags do not match.
    const meta = pizzaIndexLiveMeta(view);
    return meta ? replaceLiveTopicHead(next, meta) : next;
  });
}

/**
 * /monitor-the-situation/ carries several live sections, each from its own
 * public reading. They are fetched together and swapped one by one, so a
 * source that fails or reports a stale reading leaves its built section in
 * place while the others go live. Nothing is swapped when no section can be.
 */
function liveSituationPage(url: URL): Promise<Response> {
  return liveHtmlPage(url, 'situation', async (html) => {
    const sections = await Promise.allSettled(SITUATION_SECTIONS.map(async (section) => {
      const reading = situationReading(section, await fetchPublicReading(url, section.statusPath));
      return reading === null ? null : {
        marker: situationMarker(section),
        html: section.renderSection(reading, { live: true }),
      };
    }));
    let next = html;
    let swapped = false;
    sections.forEach((result) => {
      if (result.status !== 'fulfilled' || result.value === null) return;
      const replaced = replaceLiveSection(next, result.value.marker, result.value.html);
      if (replaced === null) return;
      next = replaced;
      swapped = true;
    });
    return swapped ? next : null;
  });
}

async function proxyDocs(request: Request, url: URL, host: string): Promise<Response> {
  const upstreamUrl = `${DOCS_UPSTREAM_ORIGIN}${url.pathname}${url.search}`;
  const forwardHeaders = new Headers({ 'accept-encoding': 'identity' });
  const isDocsSitemap = url.pathname === '/docs/sitemap.xml';
  for (const name of [
    'accept', 'accept-language', 'user-agent', 'content-type',
    ...(isDocsSitemap ? [] : ['if-none-match', 'if-modified-since', 'range', 'if-range']),
    'rsc', 'next-router-state-tree', 'next-router-prefetch', 'next-router-segment-prefetch',
    'next-url', 'next-action', 'origin',
  ]) {
    const value = request.headers.get(name);
    if (value) forwardHeaders.set(name, value);
  }
  if (!forwardHeaders.has('user-agent')) {
    forwardHeaders.set('user-agent', 'WorldMonitorDocsProxy/1.0');
  }

  // The deadline covers the headers and any body this middleware reads itself.
  // A streamed body is passed through after that and ends with the platform's
  // own middleware deadline, so a slow asset is not cut off midway.
  const deadline = new AbortController();
  const timer = setTimeout(
    () => deadline.abort(new DOMException('Docs upstream timed out', 'TimeoutError')),
    DOCS_UPSTREAM_TIMEOUT_MS,
  );
  try {
    const options: RequestInit & { duplex?: 'half' } = {
      method: request.method,
      headers: forwardHeaders,
      redirect: 'manual',
      signal: deadline.signal,
    };
    if (request.body) {
      options.body = request.body;
      options.duplex = 'half';
    }
    const upstream = await fetch(upstreamUrl, options);
    const headers = docsResponseHeaders(upstream, host, url.pathname);
    headers.delete('connection');
    headers.delete('transfer-encoding');

    const rewriteHtml = upstream.status === 200 && request.method === 'GET'
      && isDocsHtmlDocumentPath(url.pathname) && isDocsFullDocumentRequest(request)
      && shouldTransformDocsUpstreamHtml(url.pathname, headers.get('content-type'));
    const rewriteSitemap = upstream.status === 200 && request.method === 'GET'
      && url.pathname === '/docs/sitemap.xml'
      && (headers.get('content-type') ?? '').toLowerCase().includes('xml');

    if (rewriteHtml || rewriteSitemap || (upstream.body && headers.has('content-encoding'))) {
      // Fetch already decoded the body. Do not advertise the upstream framing
      // after decoding or rewriting the document.
      headers.delete('content-encoding');
      headers.delete('content-length');
    }
    const body = rewriteHtml
      ? rewriteDocsLocaleHtml(await upstream.text(), url.pathname)
      : rewriteSitemap
        ? filterDocsSitemapXml(await upstream.text())
        : upstream.body;
    if (rewriteHtml) headers.set('x-wm-docs-locale-seo', '1');

    return new Response(body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers,
    });
  } catch {
    return new Response('Docs upstream unavailable', { status: 502 });
  } finally {
    clearTimeout(timer);
  }
}

export const config = {
  matcher: [
    '/mcp',
    '/mcp/claude',
    '/api/:path*',
    '/docs/:path*',
    '/((?!api(?:/|$)|mcp(?:/|$)|.*\\.[^/]+$).*)',
  ],
};
