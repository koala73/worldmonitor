import { restoreWildfireBootstrapMetadata, sanitizeBootstrapValue, withoutRevokedCyberSources } from './_bootstrap-public-payload.js';
import { validateImfDataset } from './_imf-dataset.js';
import { stripTrailingSlashes } from './_strip-trailing-slashes.js';

import {
  classifyPublicBootstrapRequest,
} from './_bootstrap-public-tier.js';
export {
  isPublicOnDemandBootstrapRequest,
  isPublicTierBootstrapRequest,
  isPublicWeatherBootstrapRequest,
} from './_bootstrap-public-tier.js';
import { getCorsHeaders, getPublicCorsHeaders, isDisallowedOrigin } from './_cors.js';
import {
  USER_API_KEY_GATEWAY_VALIDATION_ERROR,
  getHeaderApiKey,
  validateApiKey,
} from './_api-key.js';
import { jsonResponse } from './_json-response.js';
import { checkRateLimit } from './_rate-limit.js';
import {
  checkBootstrapDesktopKeyBudget,
  checkBootstrapDesktopKeyClient,
  checkBootstrapUserApiKeyRateLimit,
  isCanonicalUserApiKey,
  resolveBootstrapUserKeyAccess,
  validateBootstrapUserApiKeyPrincipal,
} from './_user-api-key.js';
// @ts-expect-error — JS module, no declaration file
import { getRedisCredentials, redisPipeline } from './_upstash-json.js';
import { unwrapEnvelope } from './_seed-envelope.js';
import {
  PUBLIC_WEATHER_BOOTSTRAP_KEY,
  bootstrapTierKeyNames,
  resolveBootstrapRegistry,
} from './_bootstrap-tier-keys.js';
import { compactNaturalEventsDashboardPayload } from './_natural-events-dashboard.js';
import { compactWildfireDashboardPayload } from './_wildfire-dashboard.js';
import {
  canadaAlertsCutoverFallbackValue,
  extraCanadaAlertsCutoverReadKeys,
} from './_canada-alerts-cutover.js';

export const config = { runtime: 'edge' };

// Iran-events domain sunset (war ended 2026-07). Default OFF: don't ship the
// domain to the client. Set IRAN_EVENTS_ENABLED=true to restore. See api/health.js.
const IRAN_EVENTS_ENABLED = (process.env.IRAN_EVENTS_ENABLED ?? 'false').toLowerCase() === 'true';

const { cacheKeys: BOOTSTRAP_CACHE_KEYS } = resolveBootstrapRegistry({
  iranEventsEnabled: IRAN_EVENTS_ENABLED,
});
const SLOW_KEYS = new Set(bootstrapTierKeyNames('slow', { iranEventsEnabled: IRAN_EVENTS_ENABLED }));
const FAST_KEYS = new Set(bootstrapTierKeyNames('fast', { iranEventsEnabled: IRAN_EVENTS_ENABLED }));

// Temporary #6659 cutover fallback. Keep the new multi-province aggregate
// authoritative, but let bootstrap clients use the Alberta sibling first and
// the abandoned legacy key second until alerts:canada:v1 has been published
// in every environment.
// R4 (#6654) fields that must never appear in a bootstrap-tier payload.
// `text` is the X post body: the first-party panel may render it (via
// /api/x-feed), but alerts, MCP, and embed/OEM partners get derived facts plus
// a permalink only. `pollState` is seed-internal cursor state.
// Kept in sync with stripXFeedRestrictedFields in scripts/publish-bootstrap-tiers.mjs.
export { stripXFeedRestrictedFields } from './_bootstrap-public-payload.js';

function bootstrapRedisReadKeys(keys) {
  const extra = extraCanadaAlertsCutoverReadKeys(keys, BOOTSTRAP_CACHE_KEYS.canadaAlerts);
  return extra.length > 0 ? [...keys, ...extra] : keys;
}

// No public/s-maxage: CF (in front of api.worldmonitor.app) ignores Vary: Origin and would
// pin ACAO: worldmonitor.app on cached responses, breaking CORS for preview deployments.
// Vercel CDN caching is handled by TIER_CDN_CACHE via CDN-Cache-Control below.
const TIER_CACHE = {
  slow: 'max-age=300, stale-while-revalidate=600, stale-if-error=3600',
  fast: 'max-age=60, stale-while-revalidate=120, stale-if-error=900',
};
const TIER_CDN_CACHE = {
  slow: 'public, s-maxage=7200, stale-while-revalidate=1800, stale-if-error=7200',
  fast: 'public, s-maxage=600, stale-while-revalidate=120, stale-if-error=900',
};
// An on-demand key with no entry here inherits the SLOW shield (s-maxage=7200,
// 2h). Any key published more often than that MUST declare a profile: the CDN
// would otherwise hand browsers a payload api/health.js already calls
// STALE_SEED, and the client stamps it fresh on arrival — a green freshness
// panel over data nobody re-fetched, with nothing to page on because health
// reads Redis and never sees the cached copy.
//
// Size `cdn` to the publisher's own interval, not to the freshness budget: the
// budget is 2-3x the interval to absorb a missed tick, so caching out to the
// budget guarantees the shield outlives a complete seed cycle.
// tests/bootstrap-on-demand-cache-budget.test.mts enforces the ceiling.
const ON_DEMAND_CACHE_PROFILES = {
  gridDisruptionClock: {
    browser: 'max-age=60, stale-while-revalidate=60, stale-if-error=60',
    cdn: 'public, s-maxage=300, stale-while-revalidate=60, stale-if-error=120',
  },
  ukmtoIncidents: {
    browser: 'max-age=60, stale-while-revalidate=60, stale-if-error=60',
    cdn: 'public, s-maxage=60, stale-while-revalidate=60, stale-if-error=60',
  },
  // Published every 30 minutes against a 90-minute health budget. The
  // conservative complete CDN window is 40m.
  cyberIncidents: {
    browser: 'max-age=300, stale-while-revalidate=300, stale-if-error=900',
    cdn: 'public, s-maxage=1500, stale-while-revalidate=300, stale-if-error=600',
  },
  // Correlation cards publish every 5 minutes and have a 30-minute health
  // budget. The conservative complete CDN window is 11m.
  correlationCards: {
    browser: 'max-age=60, stale-while-revalidate=60, stale-if-error=300',
    cdn: 'public, s-maxage=300, stale-while-revalidate=60, stale-if-error=300',
  },
  // Hourly publisher, 90-minute health budget. The conservative full CDN
  // serving window is 80m, so one failed refresh cannot be hidden past health.
  forecasts: {
    browser: 'max-age=300, stale-while-revalidate=300, stale-if-error=1800',
    cdn: 'public, s-maxage=3600, stale-while-revalidate=300, stale-if-error=900',
  },
  // Seeded every 15 minutes. Keep the caller-invariant public URL from
  // outliving a complete seed interval; per-group stale/unavailable states
  // remain part of the payload contract.
  chinaDecisionSignals: {
    browser: 'max-age=60, stale-while-revalidate=120, stale-if-error=900',
    cdn: 'public, s-maxage=900, stale-while-revalidate=120, stale-if-error=900',
  },
  // Both published by seed-provincial-511 on one 15min member interval against
  // a 45min health budget. They only need a profile because #6763 moved them
  // off the fast tier, where they inherited the fast shield: without this the
  // move would have traded 508 KB of universal page weight for a 2h stale
  // window on live road closures.
  canadaRoads: {
    browser: 'max-age=60, stale-while-revalidate=120, stale-if-error=900',
    cdn: 'public, s-maxage=900, stale-while-revalidate=120, stale-if-error=900',
  },
  albertaRoads: {
    browser: 'max-age=60, stale-while-revalidate=120, stale-if-error=900',
    cdn: 'public, s-maxage=900, stale-while-revalidate=120, stale-if-error=900',
  },
  manitobaRoads: {
    browser: 'max-age=60, stale-while-revalidate=120, stale-if-error=900',
    cdn: 'public, s-maxage=900, stale-while-revalidate=120, stale-if-error=900',
  },
  // seed-bundle-canada member interval 30min, 90min health budget. The default
  // 2h shield outlived the budget by half an hour (#6667).
  bcOpen511: {
    browser: 'max-age=60, stale-while-revalidate=120, stale-if-error=1800',
    cdn: 'public, s-maxage=1800, stale-while-revalidate=300, stale-if-error=1800',
  },
  // seed-bundle-market-backup member interval 15min, 45min health budget. Same
  // defect as bcOpen511: the default 2h shield was 2.6x the budget.
  marketCorrelationSeries: {
    browser: 'max-age=60, stale-while-revalidate=120, stale-if-error=900',
    cdn: 'public, s-maxage=900, stale-while-revalidate=120, stale-if-error=900',
  },
  // IMD cyclone/port/coastal/marine seeder on a 15min interval against
  // a 45min health budget (#7005). The public on-demand URL would otherwise
  // inherit the 2h slow shield and outlive health's stale declaration.
  imdCycloneMarine: {
    browser: 'max-age=60, stale-while-revalidate=120, stale-if-error=900',
    cdn: 'public, s-maxage=900, stale-while-revalidate=120, stale-if-error=900',
  },
  // FAA NMS seeder on a 5min interval against a 20min health budget.
  notamAirspace: {
    browser: 'max-age=60, stale-while-revalidate=120, stale-if-error=900',
    cdn: 'public, s-maxage=300, stale-while-revalidate=120, stale-if-error=900',
  },
  // seed-aviation aggregate, 90min health budget. Default 2h on-demand
  // shield would outlive the budget after #7046 moved this key off FAST.
  flightDelays: {
    browser: 'max-age=60, stale-while-revalidate=120, stale-if-error=1800',
    cdn: 'public, s-maxage=1800, stale-while-revalidate=300, stale-if-error=1800',
  },
  // Relay loop every 30min against a 90min health budget. It left the slow
  // tier, whose 2h shield it had inherited, for the on-demand tier.
  climateNews: {
    browser: 'max-age=60, stale-while-revalidate=120, stale-if-error=1800',
    cdn: 'public, s-maxage=1800, stale-while-revalidate=300, stale-if-error=1800',
  },
  // seed-bundle-market-backup member interval 5min, 30min health budget. Same
  // move off the slow tier as climateNews.
  hyperliquidFlow: {
    browser: 'max-age=60, stale-while-revalidate=120, stale-if-error=900',
    cdn: 'public, s-maxage=300, stale-while-revalidate=120, stale-if-error=900',
  },
  // Same 5-minute publisher cadence and 30-minute health budget as Hyperliquid.
  gmxOpenInterest: {
    browser: 'max-age=60, stale-while-revalidate=120, stale-if-error=900',
    cdn: 'public, s-maxage=300, stale-while-revalidate=120, stale-if-error=900',
  },
  // seed-live-video-resolved publishes every 6h against an 18h health budget
  // (#8545). A 30-minute shield keeps a fresh video id reaching players within
  // the hour after a refresh; the default 2h shield would hold a rotated id.
  liveVideoResolved: {
    browser: 'max-age=300, stale-while-revalidate=300, stale-if-error=1800',
    cdn: 'public, s-maxage=1800, stale-while-revalidate=300, stale-if-error=3600',
  },
  // UCDP projection publishes every 6h (360m) against a 420m health budget
  // (#12508). Bounding the complete CDN serving window to 60m (30m fresh +
  // 10m SWR + 20m SIE) keeps worst-case seed age + CDN cache within 420m.
  ucdpEvents: {
    browser: 'max-age=300, stale-while-revalidate=300, stale-if-error=900',
    cdn: 'public, s-maxage=1800, stale-while-revalidate=600, stale-if-error=1200',
  },
};

// The legacy unmarked weather URL: `?keys=weatherAlerts` with no credentials.
// Still anonymous and still serves the public payload — it is a documented
// public path (docs/api-platform.mdx) and the only bootstrap read the map embed
// could make before the marked URL existed — but it is NEVER shared-cacheable.
//
// That is the whole of #5386: this is the SAME URL a credentialed caller uses,
// and a CDN hit precedes handler auth, so while a warm public entry sat here it
// answered an invalid-key request with the cached anonymous 200 instead of the
// origin's 401. The origin and the edge disagreed about one URL. Keeping every
// response on this URL no-store means the edge never holds an entry that can
// answer for the origin, so an invalid key always reaches validateApiKey.
//
// Deliberately NOT built on the marked public classifier: this predicate is the
// pre-#5386 one, kept verbatim. It accepts HEAD and tolerates whitespace forms
// that the marked shape rejects. Reusing the strict classifier here would narrow
// which requests still reach the documented anonymous path.
export function isAnonymousWeatherBootstrapRequest(req) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;

  const url = new URL(req.url);
  const pathname = stripTrailingSlashes(url.pathname);
  if (pathname !== '/api/bootstrap') return false;

  const params = Array.from(url.searchParams.keys());
  if (params.some((key) => key !== 'keys')) return false;

  const keyParams = url.searchParams.getAll('keys');
  if (keyParams.length !== 1) return false;

  const requested = keyParams[0].split(',').map((key) => key.trim()).filter(Boolean);
  return requested.length === 1 && requested[0] === PUBLIC_WEATHER_BOOTSTRAP_KEY;
}

const BOOTSTRAP_CREDENTIAL_COOKIES = new Set(['wm-session', '__Host-wm-pro-key', '__Host-wm-widget-key']);

function hasBootstrapCredentialCookie(req) {
  const raw = req.headers.get('Cookie') || req.headers.get('cookie') || '';
  if (!raw) return false;

  for (const part of raw.split(';')) {
    const name = part.trim().split('=', 1)[0];
    if (BOOTSTRAP_CREDENTIAL_COOKIES.has(name)) return true;
  }
  return false;
}

const NEG_SENTINEL = '__WM_NEG__';
export const compactWildfireBootstrapPayload = compactWildfireDashboardPayload;
export { compactNaturalEventsDashboardPayload };

async function getCachedJsonBatch(keys) {
  const result = new Map();
  if (keys.length === 0) return result;

  // Always read unprefixed keys — bootstrap is a read-only consumer of
  // production cache data. Preview/branch deploys don't run handlers that
  // populate prefixed keys, so prefixing would always miss. Declared
  // explicitly since #7674 made the shared pipeline helpers prefix
  // app-owned keys by default.
  const pipeline = keys.map((k) => ['GET', k]);
  const data = await redisPipeline(pipeline, 3000, true);
  if (!Array.isArray(data) || data.length !== pipeline.length) {
    throw new Error('Bootstrap Redis pipeline unavailable');
  }

  for (let i = 0; i < keys.length; i++) {
    const entry = data[i];
    if (
      !entry
      || typeof entry !== 'object'
      || !('result' in entry)
      || entry.error != null
    ) {
      throw new Error('Bootstrap Redis pipeline command failed');
    }
    const raw = entry.result;
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed === NEG_SENTINEL) continue;
        // Envelope-aware: bootstrap is a public-boundary consumer — strip _seed
        // from contract-mode canonical keys so clients never see envelope
        // metadata. Legacy bare-shape values pass through unchanged.
        const { data: payload, _seed } = unwrapEnvelope(parsed);
        result.set(keys[i], keys[i] === BOOTSTRAP_CACHE_KEYS.wildfires
          ? restoreWildfireBootstrapMetadata(payload, _seed)
          : payload);
      } catch { /* skip malformed */ }
    }
  }
  return result;
}

function authFailure(body, status, cors, extraHeaders = {}) {
  // no-store is spread last so a caller-supplied Cache-Control in extraHeaders
  // can never weaken the non-cacheable posture of an auth-failure response.
  return jsonResponse(body, status, {
    ...cors,
    ...extraHeaders,
    'Cache-Control': 'no-store',
  });
}

async function validateBootstrapAuth(req, cors) {
  const headerKey = getHeaderApiKey(req);
  // The explicit public URL must have one response contract for every request:
  // Vercel may serve it from cache before cookie/header auth reaches this code.
  const publicBootstrap = classifyPublicBootstrapRequest(req);
  if (publicBootstrap) {
    return { ok: true, kind: publicBootstrap.authKind };
  }
  if (!headerKey && !hasBootstrapCredentialCookie(req)) {
    if (isAnonymousWeatherBootstrapRequest(req)) {
      return { ok: true, kind: 'anonymous-weather' };
    }
  }

  const apiKeyResult = await validateApiKey(req);
  if (!apiKeyResult.required || apiKeyResult.valid) {
    return { ok: true, kind: apiKeyResult.kind || 'unknown' };
  }

  if (apiKeyResult.error === USER_API_KEY_GATEWAY_VALIDATION_ERROR && headerKey.startsWith('wm_')) {
    if (!isCanonicalUserApiKey(headerKey)) {
      return {
        ok: false,
        response: authFailure({ error: 'Invalid API key' }, 401, cors),
      };
    }

    const rateLimitResult = await checkBootstrapUserApiKeyRateLimit(req);
    if (!rateLimitResult.ok) {
      return {
        ok: false,
        response: authFailure(
          { error: rateLimitResult.error },
          rateLimitResult.status,
          cors,
          rateLimitResult.headers,
        ),
      };
    }

    // Propagate the validation result's status/error/headers (all generic,
    // leak-free strings) rather than hardcoding 401/403: a Convex outage surfaces
    // as a retryable 503 + Retry-After (status 503, unavailable:true) instead of
    // a misleading "Invalid API key" 401, mirroring the rate-limit path above.
    //
    // Desktop-aware (plan 2026-10-25-001, KTD3): the principal carries its
    // kind, and resolveBootstrapUserKeyAccess decides whether the owner's
    // API plan (today's path) or the desktop entitlement admits it. Bootstrap
    // serves one payload to every credentialed caller, so a desktop principal
    // gets what a signed-in Pro session gets here — under the desktop meter.
    const userKeyResult = await validateBootstrapUserApiKeyPrincipal(headerKey);
    if (!userKeyResult.ok) {
      return {
        ok: false,
        response: authFailure(
          { error: userKeyResult.error },
          userKeyResult.status,
          cors,
          userKeyResult.headers,
        ),
      };
    }

    const entitlementResult = await resolveBootstrapUserKeyAccess(userKeyResult);
    if (!entitlementResult.ok) {
      return {
        ok: false,
        response: authFailure(
          {
            error: entitlementResult.error,
            // Billing-verification denials (#4770) expose their machine-readable
            // code in the body, matching the {error, code} shape the REST
            // gateway emits for the same statuses.
            ...(entitlementResult.headers?.['X-Billing-Verification']
              ? { code: entitlementResult.reason }
              : {}),
          },
          entitlementResult.status,
          cors,
          entitlementResult.headers,
        ),
      };
    }

    if (entitlementResult.scope === 'desktop') {
      const client = checkBootstrapDesktopKeyClient(req);
      if (!client.ok) {
        return { ok: false, response: authFailure({ error: client.error }, client.status, cors) };
      }
      const budget = await checkBootstrapDesktopKeyBudget(userKeyResult.userId, entitlementResult.entitlement);
      if (!budget.ok) {
        return {
          ok: false,
          response: authFailure(budget.body ?? { error: budget.error }, budget.status, cors, budget.headers),
        };
      }
    }

    return { ok: true, kind: 'user' };
  }

  const error = apiKeyResult.error === USER_API_KEY_GATEWAY_VALIDATION_ERROR
    ? 'Invalid API key'
    : apiKeyResult.error;
  return {
    ok: false,
    response: authFailure({ error }, 401, cors),
  };
}

// Kinds that serve the shared public seed payload with no per-user variation.
// They all get ACAO:* and the retryable-outage contract; only the subset below
// is additionally allowed into a shared cache.
function isPublicBootstrapKind(authKind) {
  return authKind === 'public-weather'
    || authKind === 'anonymous-weather'
    || authKind === 'public-tier'
    || authKind === 'public-on-demand';
}

// Only the explicitly-marked `&public=1` URLs may be stored by a shared cache.
// The unmarked weather URL is public but no-store — see
// isAnonymousWeatherBootstrapRequest for why (#5386).
function isSharedCacheableBootstrapKind(authKind) {
  return authKind === 'public-weather' || authKind === 'public-tier' || authKind === 'public-on-demand';
}

function getPublicBootstrapHeaders() {
  return {
    ...getPublicCorsHeaders(),
    'Timing-Allow-Origin': '*',
  };
}

// `tier` is the requested tier, or null for a single-key read. The on-demand
// default lives here rather than at the call site so there is ONE resolution
// path: a test that re-derived "on-demand falls back to slow" would be checking
// its own copy of the rule, which is the rule that was wrong (#6763).
function successCacheHeaders(requestedTier, authKind, cors, onDemandKey = null) {
  // Most on-demand keys carry slow-tier seed data. Keys with a faster publisher
  // cadence must override that through ON_DEMAND_CACHE_PROFILES — the slow CDN
  // shield is 2h, which outlives the freshness budget of anything seeded more
  // often than that.
  const tier = requestedTier ?? (authKind === 'public-on-demand' ? 'slow' : null);
  if (!isPublicBootstrapKind(authKind)) {
    return {
      ...cors,
      'Cache-Control': 'no-store',
    };
  }

  // Public seed payload with no per-user variation: serve with ACAO:* (no
  // Vary: Origin, no Access-Control-Allow-Credentials) so the shared CDN stores
  // ONE entry per URL instead of one per Origin, and no preview/embed origin can
  // pin an echoed ACAO onto a cached response. Safe because isDisallowedOrigin()
  // already rejected unauthorized origins at the handler entry (this is exactly
  // the contract getPublicCorsHeaders documents).
  const publicCors = getPublicBootstrapHeaders();
  if (!isSharedCacheableBootstrapKind(authKind)) {
    return {
      ...publicCors,
      'Cache-Control': 'no-store',
    };
  }
  const onDemandProfile = authKind === 'public-on-demand'
    ? ON_DEMAND_CACHE_PROFILES[onDemandKey]
    : null;
  const cacheControl = onDemandProfile?.browser
    || (tier && TIER_CACHE[tier])
    || 'public, s-maxage=600, stale-while-revalidate=120, stale-if-error=900';
  return {
    ...publicCors,
    'Cache-Control': cacheControl,
    'CDN-Cache-Control': onDemandProfile?.cdn
      || (tier && TIER_CDN_CACHE[tier])
      || TIER_CDN_CACHE.fast,
  };
}

const SESSION_BOOTSTRAP_RATE_SCOPE = 'bootstrap-session';
const SESSION_BOOTSTRAP_RATE_LIMIT = 120;

export default async function handler(req, ctx) {
  // no-store because this rejection is decided by the Origin header, which no
  // cache layer here keys on (CF ignores Vary — see TIER_CACHE above). Without
  // it, a 403 minted by one disallowed origin is an ordinary cacheable response
  // on a `&public=1` URL that every other caller shares, and a shared cache is
  // free to replay it to legitimate ones. Same reasoning as the split below:
  // anything whose answer depends on the request must never be cacheable.
  if (isDisallowedOrigin(req))
    return new Response('Forbidden', { status: 403, headers: { 'Cache-Control': 'no-store' } });

  const cors = getCorsHeaders(req);
  if (req.method === 'OPTIONS')
    return new Response(null, { status: 204, headers: cors });

  const auth = await validateBootstrapAuth(req, cors);
  if (!auth.ok) return auth.response;
  // Anonymous wms_ sessions are free to mint and their reads are no-store, so
  // every request is a full Redis read plus egress. Give them a per-address
  // budget well above a dashboard boot; wm_ user keys have their own limiter.
  if (auth.kind === 'session') {
    const limited = await checkRateLimit(req, cors, {
      ctx,
      scope: SESSION_BOOTSTRAP_RATE_SCOPE,
      limit: SESSION_BOOTSTRAP_RATE_LIMIT,
      window: '60 s',
    });
    if (limited) return limited;
  }

  const url = new URL(req.url);
  const tier = url.searchParams.get('tier');
  let registry;
  if (tier === 'slow' || tier === 'fast') {
    const tierSet = tier === 'slow' ? SLOW_KEYS : FAST_KEYS;
    registry = Object.fromEntries(Object.entries(BOOTSTRAP_CACHE_KEYS).filter(([k]) => tierSet.has(k)));
  } else {
    const requested = url.searchParams.get('keys')?.split(',').filter(Boolean);
    const requestedSet = requested ? new Set(requested) : null;
    registry = requestedSet
      ? Object.fromEntries(Object.entries(BOOTSTRAP_CACHE_KEYS).filter(([k]) => requestedSet.has(k)))
      : BOOTSTRAP_CACHE_KEYS;
  }

  const keys = Object.values(registry);
  const names = Object.keys(registry);

  let cached;
  try {
    cached = await getCachedJsonBatch(bootstrapRedisReadKeys(keys));
  } catch {
    const isPublic = isPublicBootstrapKind(auth.kind);
    if (isPublic) {
      // Infrastructure failure is not an empty registry. Make it retryable and
      // omit every CDN cache header so the outage response cannot replace a
      // healthy public snapshot at the shared cache key.
      return jsonResponse(
        { error: 'Bootstrap service temporarily unavailable' },
        503,
        {
          ...getPublicBootstrapHeaders(),
          'Cache-Control': 'no-store',
          'Retry-After': '5',
        },
      );
    }
    return jsonResponse({ data: {}, missing: names }, 200, { ...cors, 'Cache-Control': 'no-store' });
  }

  const data = {};
  const missing = [];
  for (let i = 0; i < names.length; i++) {
    const raw = keys[i] === BOOTSTRAP_CACHE_KEYS.canadaAlerts
      && !cached.has(BOOTSTRAP_CACHE_KEYS.canadaAlerts)
      ? canadaAlertsCutoverFallbackValue(cached)
      : cached.get(keys[i]);
    const val = raw === undefined ? undefined : validateImfDataset(names[i], raw);
    if (val !== undefined) {
      data[names[i]] = sanitizeBootstrapValue(names[i], val);
    } else {
      missing.push(names[i]);
    }
  }

  if (data.cyberIncidents !== undefined) {
    const revoked = await readRevokedDigestUrls();
    if (revoked) {
      data.cyberIncidents = withoutRevokedCyberSources(data.cyberIncidents, revoked);
    } else {
      // A suppression list that cannot be read must not be assumed empty.
      delete data.cyberIncidents;
      missing.push('cyberIncidents');
    }
  }

  // The browser runtime sends API requests with credentials so session and
  // entitlement cookies can ride along. Credentialed requests cannot consume
  // ACAO: * responses, even for public bootstrap data.
  const onDemandKey = auth.kind === 'public-on-demand' && names.length === 1
    ? names[0]
    : null;
  // A public on-demand miss is an empty body, not a payload. Caching it at the
  // publisher interval would hide a recovered seeder until the shield expires
  // (#6784): health probes Redis, so nothing pages, and the client stamps the
  // empty hit as a fresh read.
  const cacheHeaders = onDemandKey && missing.includes(onDemandKey)
    ? { ...getPublicBootstrapHeaders(), 'Cache-Control': 'no-store' }
    : successCacheHeaders(tier, auth.kind, cors, onDemandKey);
  return jsonResponse(
    { data, missing },
    200,
    cacheHeaders,
  );
}

const REVOKED_DIGEST_URLS_KEY = 'news:digest:revoked-urls:v1';

/** The operator's revoked digest URLs; null when Redis holds the set but the read failed. */
async function readRevokedDigestUrls() {
  if (process.env.LOCAL_API_MODE === 'tauri-sidecar' || !getRedisCredentials()) return new Set();
  const entries = await redisPipeline([['SMEMBERS', REVOKED_DIGEST_URLS_KEY]], 3000, true);
  const result = entries?.[0]?.result;
  return Array.isArray(result) ? new Set(result.filter(url => typeof url === 'string')) : null;
}

export const __testing__ = {
  // The real resolver, so the CDN-shield guard in
  // tests/bootstrap-on-demand-cache-budget.test.mts calls the same code the
  // handler does instead of restating the fallback chain.
  successCacheHeaders,
};
