// App-serving hosts only; sibling vendor hosts do not inherit browser trust.
// Keep aligned with convex/payments/returnUrlOrigin.ts and CORS parity tests.
const APP_ORIGIN_PATTERN = /^https:\/\/(?:(?:www|app|api|tech|finance|commodity|happy|energy)\.)?worldmonitor\.app$/;
const MAX_ORIGIN_BYTES = 300;
const ORIGIN_ENCODER = new TextEncoder();

export function isHostedAppOrigin(origin) {
  return typeof origin === 'string' && APP_ORIGIN_PATTERN.test(origin);
}

const ALLOWED_ORIGIN_PATTERNS = [
  APP_ORIGIN_PATTERN,
  /^https?:\/\/tauri\.localhost(:\d+)?$/,
  /^https?:\/\/[a-z0-9-]+\.tauri\.localhost(:\d+)?$/i,
  /^tauri:\/\/localhost$/,
  /^asset:\/\/localhost$/,
  // Only allow bare localhost/127.0.0.1 in non-production (matches server/cors.ts)
  ...(process.env.NODE_ENV === 'production' ? [] : [
    /^https?:\/\/localhost(:\d+)?$/,
    /^https?:\/\/127\.0\.0\.1(:\d+)?$/,
  ]),
];

const ALLOWED_HEADERS = [
  'Content-Type',
  'Authorization',
  'X-WorldMonitor-Key',
  'X-WorldMonitor-Voter-Kind',
  'X-Api-Key',
  'X-Widget-Key',
  'X-Pro-Key',
  'Idempotency-Key',
  'Mcp-Session-Id',
  'MCP-Protocol-Version',
  // MCP 2026-07-28 request metadata headers (mirrored method / tool, prompt or resource name).
  'Mcp-Method',
  'Mcp-Name',
  'Last-Event-ID',
].join(', ');

const EXPOSED_HEADERS = [
  'Allow',
  'Mcp-Session-Id',
  'WWW-Authenticate',
  'Retry-After',
  'Idempotency-Key',
  'Idempotent-Replayed',
  // Poll URL on a gateway 202 Accepted async job (#4810). The Worker stamps
  // this list over every api.worldmonitor.app response, so it must be here
  // for browser agents to read it, not only in server/cors.ts.
  'Location',
  // Billing-verification denials (server/_shared/entitlement-check.ts) carry
  // the reason here alongside `Retry-After`. Docs advertise the header
  // (docs/usage-errors.mdx) but it was not exposed, so a cross-origin browser
  // client — the Tauri desktop shell, widget embeds, anything on
  // api.worldmonitor.app — could not read it and had to parse `code` from the
  // body to tell a retryable verification blip from a terminal lapse (#5622).
  'X-Billing-Verification',
  // IETF RateLimit fields (draft-ietf-httpapi-ratelimit-headers): RateLimit-Policy
  // + RateLimit-Limit are advertised on every API response (vercel.json); the
  // combined RateLimit member and RateLimit-Remaining/Reset appear on a 429.
  // Exposed so browser-context agents can read them cross-origin and self-throttle.
  'RateLimit',
  'RateLimit-Policy',
  'RateLimit-Limit',
  'RateLimit-Remaining',
  'RateLimit-Reset',
  // Legacy X-RateLimit-* retained for back-compat with existing consumers.
  'X-RateLimit-Limit',
  'X-RateLimit-Remaining',
  'X-RateLimit-Reset',
  // Fail-open limiter degradation (oauth/token, wm-session, gateway). Mode is
  // not part of the Limit/Remaining/Reset triplet; omitting it left
  // `response.headers.get('X-RateLimit-Mode')` null for cross-origin JS
  // even though the header is on the wire (#7270).
  'X-RateLimit-Mode',
  // api/mcp-proxy marks the 504 it relays for a remote MCP server timeout so
  // premium-fetch's origin-5xx canary can skip it (WORLDMONITOR-17A).
  'X-Wm-Upstream-Timeout',
  'X-WorldMonitor-Bbox',
  'X-WorldMonitor-Bbox-Missing',
  'X-WorldMonitor-Bbox-Invalid',
  'X-Military-Bbox',
  'X-Digest-Fallback-Lang',
  'X-Digest-Reset-Cache',
  'CF-Ray',
  // RFC 9745 / RFC 8594 lifecycle signals. Link rel="deprecation" is present
  // on current responses for policy discovery; Deprecation and Sunset appear
  // only when a surface is actually deprecated.
  'Link',
  'Deprecation',
  'Sunset',
].join(', ');

function stripTrailingDnsDots(hostname) {
  let end = hostname.length;
  while (end > 0 && hostname[end - 1] === '.') end--;
  return hostname.slice(0, end);
}

/**
 * Browsers occasionally emit the FQDN form of a hostname (trailing DNS dot),
 * e.g. `https://tech.worldmonitor.app.`. Allowlist patterns are anchored at `$`,
 * so that form would otherwise be refused even though it is first-party (#6411).
 * Normalize only for matching; callers still echo the raw Origin into ACAO
 * because browsers compare ACAO to the request Origin byte-for-byte.
 */
function originForAllowlistMatch(origin) {
  if (!origin) return '';
  try {
    const url = new URL(origin);
    const host = stripTrailingDnsDots(url.hostname);
    if (!host || host === url.hostname) return origin;
    url.hostname = host;
    return url.origin;
  } catch {
    return origin;
  }
}

/**
 * Google Translate rewrites `https://www.worldmonitor.app` to
 * `https://www-worldmonitor-app.translate.goog` (`.` → `-`, and literal `-` →
 * `--`). Suffix-matching the encoded label would admit
 * `evil--worldmonitor-app.translate.goog` (`evil-worldmonitor.app`). Decode
 * first, then require the reconstructed host to be an enumerated app host (#6411 review).
 */
function isWorldMonitorGoogleTranslateOrigin(origin) {
  try {
    const url = new URL(origin);
    if (url.protocol !== 'https:' || url.port !== '') return false;
    const host = stripTrailingDnsDots(url.hostname);
    const suffix = '.translate.goog';
    if (!host.endsWith(suffix)) return false;
    const encoded = host.slice(0, -suffix.length);
    if (!encoded || encoded.includes('.')) return false;
    const decoded = encoded.replace(/--/g, '\0').replace(/-/g, '.').replace(/\0/g, '-');
    return APP_ORIGIN_PATTERN.test(`https://${decoded}`);
  } catch {
    return false;
  }
}

/**
 * A Vercel preview deployment trusts only its own hostnames: the deployment
 * URL (VERCEL_URL) and the git-branch alias (VERCEL_BRANCH_URL). Never match
 * previews by name pattern: `<project>.vercel.app` goes to whichever Vercel
 * account claims the project name first, so `worldmonitor-*-eliewm.vercel.app`
 * is registrable by anyone. Read at call time; production never matches.
 * Keep in sync with server/cors.ts.
 */
function isOwnPreviewDeploymentOrigin(origin) {
  if (process.env.VERCEL_ENV !== 'preview') return false;
  return [process.env.VERCEL_URL, process.env.VERCEL_BRANCH_URL]
    .some((host) => Boolean(host) && origin === `https://${host}`);
}

function isAllowedOrigin(origin) {
  if (!origin || origin.length > MAX_ORIGIN_BYTES
    || ORIGIN_ENCODER.encode(origin).byteLength > MAX_ORIGIN_BYTES) return false;
  if (isWorldMonitorGoogleTranslateOrigin(origin)) return true;
  const candidate = originForAllowlistMatch(origin);
  if (isOwnPreviewDeploymentOrigin(candidate)) return true;
  return ALLOWED_ORIGIN_PATTERNS.some((pattern) => pattern.test(candidate));
}

export function getCorsHeaders(req, methods = 'GET, OPTIONS') {
  const origin = req.headers.get('origin') || '';
  const allowOrigin = isAllowedOrigin(origin) ? origin : 'https://worldmonitor.app';
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Methods': methods,
    'Access-Control-Allow-Headers': ALLOWED_HEADERS,
    'Access-Control-Expose-Headers': EXPOSED_HEADERS,
    'Access-Control-Max-Age': '3600',
    'Vary': 'Origin',
  };
}

/**
 * CORS headers for an explicit origin refusal.
 *
 * `getCorsHeaders` falls back to `https://worldmonitor.app` for disallowed
 * origins, which makes a 403 opaque to the calling browser (same class of blind
 * spot as WORLDMONITOR-WG: the client cannot tell "refused" from "never
 * arrived"). Echo the request Origin with credentials so a credentials:include
 * fetch can read the status. Safe only for refusal bodies — never use this for
 * successful authenticated responses (#6411).
 *
 * Preflight (OPTIONS) for disallowed origins must also use these headers (or
 * the browser never sends the POST). On api.worldmonitor.app the Cloudflare
 * Worker mirrors this: echo on OPTIONS / denial statuses, allowlist on success.
 */
export function getOriginDeniedCorsHeaders(req, methods = 'GET, OPTIONS') {
  const origin = req.headers.get('origin') || '';
  return {
    'Access-Control-Allow-Origin': origin || 'https://worldmonitor.app',
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Methods': methods,
    'Access-Control-Allow-Headers': ALLOWED_HEADERS,
    'Access-Control-Expose-Headers': EXPOSED_HEADERS,
    'Access-Control-Max-Age': '3600',
    'Vary': 'Origin',
  };
}

/**
 * CORS headers for public cacheable responses (seeded data, no per-user variation).
 * Uses ACAO: * so Vercel edge stores ONE cache entry per URL instead of one per
 * unique Origin. Eliminates Vary: Origin cache fragmentation that multiplies
 * origin hits by the number of distinct client origins.
 *
 * Safe to use when isDisallowedOrigin() has already blocked unauthorized origins.
 */
export function getPublicCorsHeaders(methods = 'GET, OPTIONS') {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': methods,
    'Access-Control-Allow-Headers': ALLOWED_HEADERS,
    'Access-Control-Expose-Headers': EXPOSED_HEADERS,
    'Access-Control-Max-Age': '3600',
  };
}

export function isDisallowedOrigin(req) {
  const origin = req.headers.get('origin');
  if (!origin) return false;
  return !isAllowedOrigin(origin);
}
