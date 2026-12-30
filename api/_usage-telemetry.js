// Edge-safe wm_api_usage emission for standalone API routes that do not pass
// through server/gateway.ts. Keep this helper in api/: root-level .js Edge
// functions cannot import server/_shared modules at runtime.

import { getClientIp, hasCloudflareTransitProof, UNKNOWN_CLIENT_IP } from './_client-ip.js';

const AXIOM_INGEST_URL = 'https://api.axiom.co/v1/datasets/wm_api_usage/ingest';
const TELEMETRY_USER_AGENT = 'worldmonitor-edge/1.0';
const MAX_HEADER_FIELD_LEN = 512;
const TELEMETRY_TIMEOUT_MS = 1_500;
const CB_WINDOW_MS = 5 * 60 * 1_000;
const CB_TRIP_FAILURE_RATIO = 0.05;
const CB_MIN_SAMPLES = 20;

const breakerSamples = [];
let breakerTripped = false;
let breakerOpenUntil = 0;
let breakerProbeInFlight = false;

function capHeader(value) {
  if (value == null) return null;
  return value.length > MAX_HEADER_FIELD_LEN ? value.slice(0, MAX_HEADER_FIELD_LEN) : value;
}

function sanitizedReferer(req) {
  const raw = req.headers.get('referer');
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return capHeader(`${url.origin}${url.pathname}`);
  } catch {
    return null;
  }
}

function requestBytes(req) {
  const parsed = Number(req.headers.get('content-length'));
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function responseBytes(res) {
  const parsed = Number(res.headers.get('content-length'));
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function originKind(req) {
  const origin = req.headers.get('origin');
  if (!origin) return null;
  try {
    return new URL(origin).host === new URL(req.url).host
      ? 'browser-same-origin'
      : 'browser-cross-origin';
  } catch {
    return 'browser-cross-origin';
  }
}

export function deriveExecutionRegion(req) {
  const requestId = req.headers.get('x-vercel-id') ?? '';
  return requestId.includes('::') ? requestId.split('::', 1)[0] : null;
}

function deriveCountry(req) {
  // cf-ipcountry is client geography only on requests proved to have
  // transited Cloudflare; otherwise it is forgeable and Vercel's peer-country
  // metadata remains the safe fallback.
  if (hasCloudflareTransitProof(req)) {
    const country = req.headers.get('cf-ipcountry');
    return (country && country !== 'T1' ? country : null) ?? req.headers.get('x-vercel-ip-country') ?? null;
  }
  return req.headers.get('x-vercel-ip-country') ?? null;
}

function recordDelivery(ok, isProbe) {
  const now = Date.now();
  if (isProbe) {
    breakerProbeInFlight = false;
    if (ok) {
      breakerSamples.length = 0;
      breakerTripped = false;
      breakerOpenUntil = 0;
    } else {
      breakerOpenUntil = now + CB_WINDOW_MS;
    }
    return;
  }
  while (breakerSamples.length > 0 && now - breakerSamples[0].ts > CB_WINDOW_MS) breakerSamples.shift();
  breakerSamples.push({ ts: now, ok });
  if (breakerSamples.length < CB_MIN_SAMPLES) {
    breakerTripped = false;
    breakerOpenUntil = 0;
    return;
  }
  breakerTripped = breakerSamples.filter((sample) => !sample.ok).length / breakerSamples.length > CB_TRIP_FAILURE_RATIO;
  breakerOpenUntil = breakerTripped ? now + CB_WINDOW_MS : 0;
}

function deliveryMode() {
  if (!breakerTripped) return 'normal';
  if (Date.now() < breakerOpenUntil || breakerProbeInFlight) return null;
  breakerProbeInFlight = true;
  return 'probe';
}

async function deliver(event) {
  if (process.env.USAGE_TELEMETRY !== '1') return;
  const token = process.env.AXIOM_API_TOKEN;
  if (!token) return;
  const mode = deliveryMode();
  if (!mode) return;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TELEMETRY_TIMEOUT_MS);
  try {
    const response = await fetch(AXIOM_INGEST_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'User-Agent': TELEMETRY_USER_AGENT,
      },
      body: JSON.stringify([event]),
      signal: controller.signal,
    });
    recordDelivery(response.ok, mode === 'probe');
  } catch {
    recordDelivery(false, mode === 'probe');
    // Observability must never alter the session-mint response path.
  } finally {
    clearTimeout(timer);
  }
}

export function __resetWmSessionTelemetryForTests() {
  breakerSamples.length = 0;
  breakerTripped = false;
  breakerOpenUntil = 0;
  breakerProbeInFlight = false;
}

/**
 * Queue one terminal mint outcome. The event intentionally contains only
 * allowlisted request metadata; never add cookies or request/response bodies.
 */
export function emitWmSessionUsage(ctx, req, res, startedAt, reason) {
  emitStandaloneAuthUsage(ctx, req, res, startedAt, reason, '/api/wm-session');
}

/**
 * Queue a token-endpoint limiter outcome. Same privacy allowlist as the
 * session mint emitter — never client secrets, authorization codes, refresh
 * tokens, or full client identifiers (#7270).
 */
export function emitOAuthTokenUsage(ctx, req, res, startedAt, reason) {
  emitStandaloneAuthUsage(ctx, req, res, startedAt, reason, '/api/oauth/token');
}

function emitStandaloneAuthUsage(ctx, req, res, startedAt, reason, route) {
  if (!ctx?.waitUntil || process.env.USAGE_TELEMETRY !== '1') return;
  try {
    const requestId = req.headers.get('x-vercel-id') ?? '';
    ctx.waitUntil(deliver({
      _time: new Date().toISOString(),
      event_type: 'request',
      request_id: requestId,
      domain: 'auth',
      route,
      method: req.method,
      status: res.status,
      duration_ms: Math.max(0, Date.now() - startedAt),
      req_bytes: requestBytes(req),
      res_bytes: responseBytes(res),
      customer_id: null,
      principal_id: null,
      auth_kind: 'anon',
      tier: 0,
      plan_key: null,
      country: deriveCountry(req),
      ip_city: req.headers.get('x-vercel-ip-city') ?? null,
      ip_region: req.headers.get('x-vercel-ip-country-region') ?? null,
      execution_region: deriveExecutionRegion(req),
      function_region: process.env.VERCEL_REGION ?? null,
      execution_plane: 'vercel-edge',
      origin_kind: originKind(req),
      cache_tier: 'no-store',
      ip: (() => {
        const ip = getClientIp(req);
        return ip === UNKNOWN_CLIENT_IP ? null : ip;
      })(),
      user_agent: capHeader(req.headers.get('user-agent')),
      ua_hash: null,
      referer: sanitizedReferer(req),
      accept_language: capHeader(req.headers.get('accept-language')),
      host: capHeader(req.headers.get('host')),
      sentry_trace_id: req.headers.get('sentry-trace') ?? null,
      reason,
    }));
  } catch {
    // Request metadata parsing must not alter the auth response path.
  }
}
