/**
 * Public brief magazine endpoint.
 *
 * GET /api/brief/{userId}/{issueSlot}?t={token}
 *   -> 200 text/html (rendered magazine)
 *   -> 403 on bad token (generic message, no userId echo)
 *   -> 404 on Redis miss (minimal "expired" HTML)
 *   -> 503 if BRIEF_URL_SIGNING_SECRET is not configured
 *
 * The HMAC-signed token in `?t=` is the sole credential. The route is
 * auth-less in the Clerk sense — whoever holds a valid URL can read
 * the magazine. URLs are delivered to users via already-authenticated
 * channels (push, email, dashboard panel).
 *
 * The Redis key brief:{userId}:{issueSlot} is per-user and written by
 * the digest composer. The file/variable name still says issueDate for
 * backwards-compatible route plumbing; the value is the slot string
 * (YYYY-MM-DD-HHMM), matching the signing helpers and share API.
 */

export const config = { runtime: 'edge' };

// @ts-expect-error — JS module, no declaration file
import { getCorsHeaders, isDisallowedOrigin } from '../../_cors.js';
// @ts-expect-error — JS module, no declaration file
import { captureSilentError } from '../../_sentry-edge.js';
import { assertBriefEnvelope, renderBriefMagazine, selectBriefEnvelope } from '../../../server/_shared/brief-render.js';
import { briefLocalizedKey } from '../../../shared/brief-envelope.js';
import { briefFontPlatform } from '../../../server/_shared/brief-font-platform.js';
import { readRawJsonFromUpstash, redisPipeline } from '../../_upstash-json.js';
import { verifyBriefToken, BriefUrlError } from '../../../server/_shared/brief-url';
// @ts-expect-error — JS module, no declaration file
import { checkRateLimit } from '../../_rate-limit.js';
import { checkTierProEntitlement } from '../../../server/_shared/pro-entitlement';
import { lookupClerkPlan } from '../../../server/auth-session';
import {
  BRIEF_PUBLIC_POINTER_PREFIX,
  buildPublicBriefUrl,
  encodePublicPointer,
  publicBaseUrl,
} from '../../../server/_shared/brief-share-url';

const HTML_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'private, max-age=0, must-revalidate',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

function htmlResponse(
  req: Request,
  status: number,
  body: string,
  extraHeaders: Record<string, string> = {},
): Response {
  // HEAD must carry the same headers as GET but with an empty body
  // (RFC 7231 §4.3.2). We do this at the response-layer instead of
  // every call site to prevent drift.
  const isHead = req.method === 'HEAD';
  return new Response(isHead ? null : body, {
    status,
    headers: { ...HTML_HEADERS, ...extraHeaders },
  });
}

const ERROR_PAGE_STYLES = (
  'body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; '
  + 'font-family: Georgia, serif; background: #0a0a0a; color: #f2ede4; text-align: center; padding: 2rem; } '
  + 'h1 { font-size: clamp(28px, 5vw, 64px); margin: 0 0 1rem; font-weight: 900; letter-spacing: -0.02em; } '
  + 'p { max-width: 48ch; opacity: 0.8; line-height: 1.5; font-size: clamp(16px, 2vw, 20px); } '
  + 'a { color: inherit; text-decoration: underline; }'
);

function renderErrorPage(heading: string, body: string): string {
  return (
    '<!DOCTYPE html><html lang="en"><head>'
    + '<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
    + `<title>${heading} · WorldMonitor</title>`
    + `<style>${ERROR_PAGE_STYLES}</style>`
    + '</head><body><div>'
    + `<h1>${heading}</h1>`
    + `<p>${body}</p>`
    + '<p><a href="https://worldmonitor.app">Return to WorldMonitor</a></p>'
    + '</div></body></html>'
  );
}

const EXPIRED_PAGE = renderErrorPage(
  'This brief has expired.',
  'Briefs are kept for seven days after they are issued. Your next brief will be delivered on schedule.',
);

const FORBIDDEN_PAGE = renderErrorPage(
  'This link is no longer valid.',
  "The brief link you followed is incomplete or has been tampered with. Open the most recent notification from WorldMonitor to read today's brief.",
);

const UNAVAILABLE_PAGE = renderErrorPage(
  'Service temporarily unavailable.',
  'The brief service is not fully configured. Please try again shortly.',
);

const FOLLOWED_COUNTRIES_TIMEOUT_MS = 500;
// The owner-plan lookup gates only the Share button, so it gets a short budget
// on this reader-facing path and denies on timeout instead of delaying the page.
const OWNER_SHARE_CHECK_TIMEOUT_MS = 1_500;

/**
 * Whether the brief's owner may share it: the same rule as
 * POST /api/brief/share-url (checkProEntitlement), which accepts a current
 * Convex tier >= 1 or a Clerk `plan: pro` grant. This route has no session, so
 * the Clerk plan is looked up by userId, and only when the tier denies. Never
 * throws; a lookup failure or timeout answers false, which hides the button.
 */
async function ownerCanShareBrief(userId: string): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), OWNER_SHARE_CHECK_TIMEOUT_MS);
  });
  const lookup = (async () => {
    if ((await checkTierProEntitlement(userId, {})).allowed) return true;
    return (await lookupClerkPlan(userId)) === 'pro';
  })().catch(() => false);
  try {
    return await Promise.race([lookup, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Best-effort edge-runtime fetch of the recipient's followed-country
 * watchlist for U11 telemetry stamping. This intentionally differs
 * from the cron helper: it uses a much smaller latency budget and emits
 * a Sentry breadcrumb on relay-auth 401 because this route sits on the
 * reader-facing TTFB path. Never throws — every soft failure path
 * returns `[]` so the magazine still renders even when the relay is
 * unavailable. The watchlist is telemetry-only: missing relay data
 * degrades `data-followed` to "unknown encoded as false" and never
 * affects visible magazine content.
 */
async function fetchFollowedCountriesEdge(
  userId: string,
  ctx?: { waitUntil: (p: Promise<unknown>) => void },
): Promise<string[]> {
  const convexSiteUrl =
    process.env.CONVEX_SITE_URL
    ?? (process.env.CONVEX_URL ?? '').replace('.convex.cloud', '.convex.site');
  const relaySecret = process.env.CONVEX_TENANT_RELAY_SECRET ?? '';
  if (!convexSiteUrl || !relaySecret) return [];
  if (typeof userId !== 'string' || userId.length === 0) return [];
  try {
    const res = await fetch(`${convexSiteUrl}/relay/followed-countries`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${relaySecret}`,
        'User-Agent': 'worldmonitor-brief-render/1.0',
      },
      body: JSON.stringify({ userId }),
      signal: AbortSignal.timeout(FOLLOWED_COUNTRIES_TIMEOUT_MS),
    });
    if (res.status === 401) {
      const err = new Error('followed-countries relay returned 401');
      console.warn('[api/brief] followed-countries relay auth failed');
      captureSilentError(err, {
        tags: { route: 'api/brief', step: 'followed-countries-relay', status: '401' },
        fingerprint: ['api/brief', 'followed-countries-relay', err instanceof Error ? err.name : 'Error'],
        ctx,
      });
      return [];
    }
    if (!res.ok) return [];
    const data = (await res.json()) as { countries?: unknown };
    if (!data || typeof data !== 'object' || !Array.isArray(data.countries)) {
      return [];
    }
    return (data.countries as unknown[]).filter(
      (c): c is string => typeof c === 'string' && c.length > 0,
    );
  } catch {
    return [];
  }
}

export default async function handler(
  req: Request,
  ctx?: { waitUntil: (p: Promise<unknown>) => void },
): Promise<Response> {
  if (isDisallowedOrigin(req)) {
    return new Response('Origin not allowed', { status: 403 });
  }

  const cors = getCorsHeaders(req, 'GET, OPTIONS');

  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: cors });
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return new Response('Method not allowed', { status: 405, headers: { ...cors, Allow: 'GET, HEAD, OPTIONS' } });
  }

  const secret = process.env.BRIEF_URL_SIGNING_SECRET ?? '';
  const prevSecret = process.env.BRIEF_URL_SIGNING_SECRET_PREV || undefined;
  if (!secret) {
    console.error('[api/brief] BRIEF_URL_SIGNING_SECRET is not configured');
    return htmlResponse(req, 503, UNAVAILABLE_PAGE);
  }

  // Extract path params from URL. Vercel edge functions surface them
  // via the URL pathname; we parse directly to avoid a runtime dep on
  // a route-params helper that may not be available.
  const url = new URL(req.url);
  const parts = url.pathname.split('/').filter(Boolean);
  // Expect: ['api', 'brief', '{userId}', '{issueDate}']
  const [root, route, rawUserId, rawIssueDate] = parts;
  if (parts.length !== 4 || root !== 'api' || route !== 'brief' || !rawUserId || !rawIssueDate) {
    return htmlResponse(req, 404, EXPIRED_PAGE);
  }
  // A malformed percent-escape is a bad link, not a server fault.
  let userId: string;
  let issueDate: string;
  try {
    userId = decodeURIComponent(rawUserId);
    issueDate = decodeURIComponent(rawIssueDate);
  } catch {
    return htmlResponse(req, 404, EXPIRED_PAGE);
  }
  const token = url.searchParams.get('t') ?? '';

  let verified: boolean;
  try {
    verified = await verifyBriefToken(userId, issueDate, token, secret, prevSecret);
  } catch (err) {
    if (err instanceof BriefUrlError && err.code === 'missing_secret') {
      console.error('[api/brief] secret missing after handler start — env misconfigured');
      return htmlResponse(req, 503, UNAVAILABLE_PAGE);
    }
    throw err;
  }
  if (!verified) {
    return htmlResponse(req, 403, FORBIDDEN_PAGE);
  }

  // The token never expires within the envelope's week and the page is not
  // cached, so bound the renders per issue, as the carousel does.
  const limited = await checkRateLimit(req, {}, {
    scope: 'brief-magazine', identifier: `${userId}:${issueDate}`, limit: 60, window: '10 m',
  });
  if (limited) {
    const retryAfter = limited.headers.get('Retry-After');
    return htmlResponse(req, limited.status, UNAVAILABLE_PAGE, { 'Cache-Control': 'no-store', ...(retryAfter ? { 'Retry-After': retryAfter } : {}) });
  }

  // U11: start the telemetry-only watchlist lookup before the Redis
  // envelope read so relay latency overlaps the required brief fetch.
  // The promise never rejects and is bounded by FOLLOWED_COUNTRIES_TIMEOUT_MS.
  const followedCountriesPromise = fetchFollowedCountriesEdge(userId, ctx);
  // Sharing is a Pro feature (POST /api/brief/share-url answers 403
  // pro_required otherwise), and the ?t= token proves only that the reader
  // holds this link, not that the brief's owner is on Pro. Digest-trial users
  // (tier 0), brief-only free accounts and recently lapsed subscribers still
  // hold signed magazine links, so check the owner's plan before minting a
  // public link. Started early so it overlaps the envelope read.
  const shareSecret = process.env.BRIEF_SHARE_SECRET;
  const ownerCanSharePromise = shareSecret ? ownerCanShareBrief(userId) : Promise.resolve(false);

  // The helper throws on infrastructure failure (Upstash down, config
  // missing, parse failure). Only a genuine miss returns null. We must
  // distinguish those two — a reader with a valid brief deserves a
  // "service unavailable" state during outages, not a misleading
  // "expired" page.
  // The localized sibling is optional: a failed or empty read falls back
  // to the canonical English envelope and never fails the request.
  const siblingPromise = readRawJsonFromUpstash(briefLocalizedKey(userId, issueDate), 3_000, true)
    .catch(() => null);
  let envelope: unknown;
  try {
    // Seeder-owned envelope (#7674): the Railway digest composer writes the
    // per-user brief envelope key bare — read it raw in every environment.
    envelope = await readRawJsonFromUpstash(`brief:${userId}:${issueDate}`, 3_000, true);
  } catch (err) {
    console.error('[api/brief] Upstash read failed:', (err as Error).message);
    captureSilentError(err, { tags: { route: 'api/brief', step: 'envelope-read' }, fingerprint: ['api/brief', 'envelope-read', err instanceof Error ? err.name : 'Error'], ctx });
    ctx?.waitUntil(followedCountriesPromise);
    return htmlResponse(req, 503, UNAVAILABLE_PAGE);
  }
  if (!envelope) {
    ctx?.waitUntil(followedCountriesPromise);
    return htmlResponse(req, 404, EXPIRED_PAGE);
  }

  // Prepare the share URL (if BRIEF_SHARE_SECRET is set and the owner is on
  // Pro) so the Share button in the rendered magazine can navigator.share /
  // clipboard the URL without having to make an authenticated fetch at click
  // time. The HMAC token verified that this reader holds the per-user
  // magazine URL; the entitlement check above verified that the owner may
  // share it.
  //
  // If the secret isn't configured, the owner is not on Pro, or the pointer
  // write fails, we still render the magazine — the Share button just
  // hides (renderer requires options.shareUrl to emit the button).
  let shareUrl: string | undefined;
  if (shareSecret && await ownerCanSharePromise) {
    try {
      const built = await buildPublicBriefUrl({
        userId,
        issueDate,
        baseUrl: publicBaseUrl(req),
        secret: shareSecret,
      });
      // Idempotent pointer write: same hash every call, so SET just
      // refreshes the TTL. JSON-stringify so readRawJsonFromUpstash
      // (which always JSON.parses) round-trips cleanly on the public
      // route — a bare string would throw at parse and 503 there.
      const pointerKey = `${BRIEF_PUBLIC_POINTER_PREFIX}${built.hash}`;
      const pointerValue = JSON.stringify(encodePublicPointer(userId, issueDate));
      const writeResult = await redisPipeline([
        ['SET', pointerKey, pointerValue, 'EX', '604800'],
      ]);
      if (writeResult != null) {
        shareUrl = built.url;
      } else {
        console.warn('[api/brief] pointer write failed; Share button will be hidden');
      }
    } catch (err) {
      console.warn('[api/brief] share URL derive failed:', (err as Error).message);
      captureSilentError(err, { level: 'warning', tags: { route: 'api/brief', step: 'share-url-derive', severity: 'warn' }, fingerprint: ['api/brief', 'share-url-derive', err instanceof Error ? err.name : 'Error'], ctx });
    }
  }

  // Stamp source-link anchors with `data-followed` so the inline tracker
  // can emit `brief-thread-open` events with per-thread follow state.
  // Best-effort telemetry only: a relay outage, missing config, or
  // empty watchlist yields an empty list, so all stories stamp
  // `followed=false`. Visible content and story order are unchanged.
  const followedCountries = await followedCountriesPromise;
  const sibling = await siblingPromise;

  // Cast to BriefEnvelope; renderBriefMagazine runs its own
  // assertBriefEnvelope at the top and will throw on any shape
  // mismatch, which we catch below.
  let html: string;
  try {
    // Validate canonical first so a malformed canonical stays a 404 even
    // when a matching sibling would render.
    assertBriefEnvelope(envelope);
    const selectedEnvelope = selectBriefEnvelope(envelope, sibling);
    html = renderBriefMagazine(
      selectedEnvelope as Parameters<typeof renderBriefMagazine>[0],
      { shareUrl, followedCountries, fontPlatform: briefFontPlatform(req.headers.get('user-agent') ?? '') },
    );
  } catch (err) {
    // Malformed envelope in Redis (composer bug, version drift, etc.)
    // We treat this as an expired brief from the reader's perspective
    // and log the details server-side. The renderer's assertion
    // message is safe to log (no secrets, no user content).
    console.error('[api/brief] malformed envelope for brief:*:*:', (err as Error).message);
    captureSilentError(err, { tags: { route: 'api/brief', step: 'malformed-envelope' }, fingerprint: ['api/brief', 'malformed-envelope', err instanceof Error ? err.name : 'Error'], ctx });
    // Distinct log tag so ops can grep composer-bug vs Redis-miss. User
    // still sees the neutral "expired" page.
    return htmlResponse(req, 404, EXPIRED_PAGE);
  }

  // The page links a different font file set per platform (brief-font-platform.js).
  return htmlResponse(req, 200, html, { Vary: 'User-Agent' });
}
