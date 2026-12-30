// Edge function copy — canonical version at server/_shared/relay.ts
import { getCorsHeaders, getPublicCorsHeaders, isDisallowedOrigin } from './_cors.js';
import { validateApiKey } from './_api-key.js';
import { checkRateLimit } from './_rate-limit.js';
import { jsonResponse } from './_json-response.js';
import { captureSilentError } from './_sentry-edge.js';
import { anyAbortSignal } from './_abort-signal.js';

export function getRelayBaseUrl() {
  const relayUrl = process.env.WS_RELAY_URL;
  if (!relayUrl) return null;
  return relayUrl.replace('wss://', 'https://').replace('ws://', 'http://').replace(/\/$/, '');
}

export function getRelayHeaders(baseHeaders = {}) {
  const headers = { ...baseHeaders };
  const relaySecret = process.env.RELAY_SHARED_SECRET || '';
  if (relaySecret) {
    const relayHeader = (process.env.RELAY_AUTH_HEADER || 'x-relay-key').toLowerCase();
    headers[relayHeader] = relaySecret;
    if (relayHeader !== 'authorization') {
      headers.Authorization = `Bearer ${relaySecret}`;
    }
  }
  return headers;
}

export async function fetchWithTimeout(url, options, timeoutMs = 15000) {
  // Keep the deadline alive through body consumption after headers arrive.
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = options?.signal ? anyAbortSignal([options.signal, deadline]) : deadline;
  return fetch(url, { ...options, signal });
}

/** Build the final relay response — wraps non-JSON errors in a JSON envelope
 *  so the client can always parse the body (guards against Cloudflare HTML 502s).
 *  Exported so that standalone handlers (e.g. telegram-feed.js) can reuse it. */
export function buildRelayResponse(response, body, headers) {
  const ct = (response.headers.get('content-type') || '').toLowerCase();
  // Treat any JSON-compatible type as JSON: application/json, application/problem+json,
  // application/vnd.api+json, application/ld+json, etc.
  const isNonJsonError = !response.ok && !ct.includes('/json') && !ct.includes('+json');
  if (isNonJsonError) {
    console.warn(`[relay] Wrapping non-JSON ${response.status} upstream error (ct: ${ct || 'none'}); body preview: ${String(body).slice(0, 120)}`);
  }
  return new Response(
    isNonJsonError ? JSON.stringify({ error: `Upstream error: HTTP ${response.status}`, status: response.status }) : body,
    {
      status: response.status,
      headers: {
        'Content-Type': isNonJsonError ? 'application/json' : (response.headers.get('content-type') || 'application/json'),
        ...headers,
      },
    },
  );
}

export function createRelayHandler(cfg) {
  return async function handler(req) {
    const corsHeaders = {
      ...getCorsHeaders(req, 'GET, OPTIONS'),
      ...(cfg.publicCors ? { 'Cache-Control': 'no-store' } : {}),
    };

    if (isDisallowedOrigin(req)) {
      return jsonResponse({ error: 'Origin not allowed' }, 403, corsHeaders);
    }

    if (req.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }
    if (req.method !== 'GET') {
      return jsonResponse({ error: 'Method not allowed' }, 405, { ...corsHeaders, Allow: 'GET, OPTIONS' });
    }

    if (cfg.requireApiKey) {
      const keyCheck = await validateApiKey(req);
      if (keyCheck.required && !keyCheck.valid) {
        return jsonResponse({ error: keyCheck.error }, 401, corsHeaders);
      }
    }

    if (cfg.requireRateLimit) {
      const rateLimitResponse = await checkRateLimit(req, corsHeaders);
      if (rateLimitResponse) return rateLimitResponse;
    }

    const relayBaseUrl = getRelayBaseUrl();
    if (!relayBaseUrl) {
      if (cfg.fallback) return cfg.fallback(req, corsHeaders);
      return jsonResponse({ error: 'WS_RELAY_URL is not configured' }, 503, corsHeaders);
    }

    try {
      const requestUrl = new URL(req.url);
      const path = typeof cfg.buildRelayPath === 'function'
        ? cfg.buildRelayPath(req, requestUrl)
        : cfg.relayPath;
      const search = cfg.forwardSearch !== false ? (requestUrl.search || '') : '';
      const relayUrl = `${relayBaseUrl}${path}${search}`;

      const baseReqHeaders = cfg.requestHeaders || { Accept: 'application/json' };
      const hasUserAgent = Object.keys(baseReqHeaders).some((k) => k.toLowerCase() === 'user-agent');
      const reqHeaders = hasUserAgent
        ? baseReqHeaders
        : { 'User-Agent': 'worldmonitor-edge/1.0', ...baseReqHeaders };
      const response = await fetchWithTimeout(relayUrl, {
        headers: getRelayHeaders(reqHeaders),
      }, cfg.timeout || 15000);

      if (cfg.onlyOk && !response.ok && cfg.fallback) {
        await response.body?.cancel().catch(() => {});
        return cfg.fallback(req, corsHeaders);
      }

      const extraHeaders = cfg.extraHeaders ? cfg.extraHeaders(response) : {};
      const body = await response.text();
      const isSuccess = response.status >= 200 && response.status < 300;
      const cacheHeaders = cfg.cacheHeaders ? cfg.cacheHeaders(isSuccess) : {};

      const responseCors = cfg.publicCors && isSuccess ? getPublicCorsHeaders('GET, OPTIONS') : corsHeaders;
      return buildRelayResponse(response, body, { ...cacheHeaders, ...extraHeaders, ...responseCors });
    } catch (error) {
      if (cfg.fallback) return cfg.fallback(req, corsHeaders);
      const isTimeout = error?.name === 'AbortError' || error?.name === 'TimeoutError';
      // No `details` in the body: the message can carry relay transport detail
      // (undici cause chains, the internal WS_RELAY_URL) and the client has no
      // use for it. Record it server-side instead — the same posture, and the
      // same reasoning, as api/telegram-feed.js's relay catch. Without this the
      // routes that pass no `cfg.fallback` (api/opensky.js, api/polymarket.js)
      // answer a relay outage with a bare 502/504 and leave no trace anywhere.
      const route = cfg.relayPath || 'api/_relay';
      console.warn(`[relay] ${route} request failed:`, error?.message || String(error));
      // Timeouts capture at `warning`: fetchWithTimeout aborts on cfg.timeout,
      // so those 504s are relay latency rather than product defects.
      void captureSilentError(error, {
        tags: { route, step: 'relay-fetch' },
        fingerprint: ['api/_relay', 'relay-fetch', error instanceof Error ? error.name : 'Error'],
        ...(isTimeout ? { level: 'warning', extra: { timeout_ms: cfg.timeout || 15000 } } : {}),
      });
      return jsonResponse({
        error: isTimeout ? 'Relay timeout' : 'Relay request failed',
      }, isTimeout ? 504 : 502, corsHeaders);
    }
  };
}
