import { strict as assert } from 'node:assert';
import test, { mock } from 'node:test';
import handler from './bootstrap.js';
import { DESKTOP_KEY_LIMIT_ERROR } from '../shared/desktop-key-access.js';
import { issueSessionToken } from './_session.js';
import {
  assertPublicBootstrapCorsHeaders,
  assertPublicBootstrapSharedCacheHeaders,
} from '../tests/helpers/public-bootstrap-contract.mjs';

const ENTERPRISE_KEY = 'enterprise-bootstrap-test-key';
const USER_KEY = 'wm_0123456789abcdef0123456789abcdef01234567';

function snapshotEnv(names) {
  const values = new Map();
  for (const name of names) values.set(name, process.env[name]);
  return () => {
    for (const [name, value] of values) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}

async function withMockedBootstrapAuth({
  entitlement,
  userKeyResponse = 'valid',
  rateLimitResults,
  rateLimitStatus,
  bootstrapPipelineStatus,
  bootstrapPipelineBody,
}, fn) {
  const restoreEnv = snapshotEnv([
    'CONVEX_SITE_URL',
    'CONVEX_SERVER_SHARED_SECRET',
    'UPSTASH_REDIS_REST_URL',
    'UPSTASH_REDIS_REST_TOKEN',
    'WM_SESSION_SECRET',
    'WORLDMONITOR_VALID_KEYS',
  ]);
  const originalFetch = globalThis.fetch;
  const calls = [];

  process.env.CONVEX_SITE_URL = 'https://convex.test';
  process.env.CONVEX_SERVER_SHARED_SECRET = 'shared-secret';
  process.env.UPSTASH_REDIS_REST_URL = 'https://upstash.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'redis-token';
  process.env.WM_SESSION_SECRET = 'test-secret-for-bootstrap-auth-cache-matrix';
  process.env.WORLDMONITOR_VALID_KEYS = ENTERPRISE_KEY;

  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, init });

    if (new URL(url).hostname === 'upstash.test') {
      const commands = JSON.parse(String(init?.body || '[]'));
      if (commands[0]?.[0] === 'INCR') {
        if (rateLimitStatus) {
          return new Response(JSON.stringify({ error: 'redis unavailable' }), {
            status: rateLimitStatus,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify(rateLimitResults ?? [{ result: 1 }, { result: 1 }, { result: 60 }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (commands[0]?.[0] === 'GET' || commands[0]?.[0] === 'MGET') {
        if (bootstrapPipelineBody !== undefined) {
          return new Response(JSON.stringify(bootstrapPipelineBody), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (bootstrapPipelineStatus) {
          return new Response(JSON.stringify({ error: 'redis unavailable' }), {
            status: bootstrapPipelineStatus,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify(commands.map((cmd) => (
          cmd[0] === 'MGET' ? { result: cmd.slice(1).map(() => null) } : { result: null }
        ))), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (commands[0]?.[0] === 'SET') {
        return new Response(JSON.stringify([{ result: 'OK' }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify(commands.map(() => ({ result: JSON.stringify({ ok: true }) }))), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.endsWith('/api/internal-validate-api-key')) {
      if (userKeyResponse === 'valid') {
        // Convex validateKeyByHash wire shape: `id`, not `keyId`; the validator maps it.
        return new Response(JSON.stringify({ id: 'key_1', userId: 'user_api_owner', name: 'pipeline', keyKind: 'api' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (userKeyResponse === 'revoked') {
        return new Response(JSON.stringify(null), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: 'boom' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.endsWith('/api/internal-entitlements')) {
      return new Response(JSON.stringify(entitlement), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return originalFetch(input, init);
  };

  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv();
  }
}

const activeApiEntitlement = () => ({
  planKey: 'api_starter',
  validUntil: Date.now() + 86_400_000,
  features: {
    tier: 2,
    apiAccess: true,
    apiRateLimit: 600,
    maxDashboards: 10,
    prioritySupport: false,
    exportFormats: [],
    mcpAccess: false,
  },
});

const proOnlyEntitlement = () => ({
  planKey: 'pro_monthly',
  validUntil: Date.now() + 86_400_000,
  features: {
    tier: 1,
    apiAccess: false,
    apiRateLimit: 60,
    maxDashboards: 10,
    prioritySupport: false,
    exportFormats: [],
    mcpAccess: false,
  },
});

function makeBootstrapRequest(headers = {}) {
  return new Request('https://api.worldmonitor.app/api/bootstrap?keys=marketQuotes', {
    method: 'GET',
    headers,
  });
}

function makeBootstrapRequestWithAllowedOrigin(headers = {}) {
  return makeBootstrapRequest({
    Origin: 'https://worldmonitor.app',
    ...headers,
  });
}

function makeWeatherBootstrapRequest(headers = {}) {
  return new Request('https://api.worldmonitor.app/api/bootstrap?keys=weatherAlerts', {
    method: 'GET',
    headers,
  });
}

function makePublicWeatherBootstrapRequest(headers = {}) {
  return new Request('https://api.worldmonitor.app/api/bootstrap?keys=weatherAlerts&public=1', {
    method: 'GET',
    headers,
  });
}

function makeTierBootstrapRequest(tier = 'fast', headers = {}) {
  return new Request(`https://api.worldmonitor.app/api/bootstrap?tier=${tier}`, {
    method: 'GET',
    headers,
  });
}

function makePublicTierBootstrapRequest(tier = 'fast', headers = {}) {
  return new Request(`https://api.worldmonitor.app/api/bootstrap?tier=${tier}&public=1`, {
    method: 'GET',
    headers,
  });
}

// Both delegate to tests/helpers/public-bootstrap-contract.mjs, which
// tests/cors-preflight-live.test.mjs runs against a DEPLOYED URL. Keeping one
// definition is the point: #7308 shipped because these assertions passed against
// handler() while the edge served a different shape to real browsers.
function assertSharedCacheHeaders(resp) {
  assertPublicBootstrapSharedCacheHeaders({ assert, resp });
}

function assertPublicCorsHeaders(resp) {
  assertPublicBootstrapCorsHeaders({ assert, resp });
  // Tighter than the shared contract can be: this response is the handler's own
  // output, with no platform-appended `Vary: accept-encoding` yet, so no Vary
  // at all is the correct expectation here.
  assert.equal(resp.headers.get('vary'), null);
}

function assertNonSharedCacheHeaders(resp) {
  assert.equal(resp.headers.get('cdn-cache-control'), null);
  assert.equal(resp.headers.get('vercel-cdn-cache-control'), null);
  assert.doesNotMatch(resp.headers.get('cache-control') || '', /\b(public|s-maxage)\b/i);
}

test('no-Origin enterprise key keeps bootstrap shape but is not shared-cacheable', async () => {
  await withMockedBootstrapAuth({ entitlement: activeApiEntitlement() }, async () => {
    const resp = await handler(makeBootstrapRequest({ 'X-WorldMonitor-Key': ENTERPRISE_KEY }));

    assert.equal(resp.status, 200);
    assert.deepEqual(Object.keys(await resp.json()).sort(), ['data', 'missing']);
    assertNonSharedCacheHeaders(resp);
    assert.equal(resp.headers.get('timing-allow-origin'), null);
  });
});

test('allowed-Origin enterprise key keeps bootstrap shape but is not shared-cacheable', async () => {
  await withMockedBootstrapAuth({ entitlement: activeApiEntitlement() }, async () => {
    const resp = await handler(makeBootstrapRequestWithAllowedOrigin({ 'X-WorldMonitor-Key': ENTERPRISE_KEY }));

    assert.equal(resp.status, 200);
    assert.deepEqual(Object.keys(await resp.json()).sort(), ['data', 'missing']);
    assertNonSharedCacheHeaders(resp);
    assert.equal(resp.headers.get('timing-allow-origin'), null);
  });
});

test('weather-only bootstrap with enterprise key uses key auth cache posture', async () => {
  await withMockedBootstrapAuth({ entitlement: activeApiEntitlement() }, async () => {
    const resp = await handler(makeWeatherBootstrapRequest({ 'X-WorldMonitor-Key': ENTERPRISE_KEY }));

    assert.equal(resp.status, 200);
    assert.deepEqual(Object.keys(await resp.json()).sort(), ['data', 'missing']);
    assertNonSharedCacheHeaders(resp);
  });
});

test('no-Origin valid wm_ user key in X-WorldMonitor-Key returns bootstrap data without shared cache headers', async () => {
  await withMockedBootstrapAuth({ entitlement: activeApiEntitlement() }, async (calls) => {
    const resp = await handler(makeBootstrapRequest({ 'X-WorldMonitor-Key': USER_KEY }));

    assert.equal(resp.status, 200);
    assert.deepEqual(Object.keys(await resp.json()).sort(), ['data', 'missing']);
    assertNonSharedCacheHeaders(resp);
    assert.ok(calls.some((call) => call.url.endsWith('/api/internal-validate-api-key')));
    assert.ok(calls.some((call) => call.url.endsWith('/api/internal-entitlements')));
  });
});

test('weather-only bootstrap with wm_ user key validates user auth before returning data', async () => {
  await withMockedBootstrapAuth({ entitlement: activeApiEntitlement() }, async (calls) => {
    const resp = await handler(makeWeatherBootstrapRequest({ 'X-WorldMonitor-Key': USER_KEY }));

    assert.equal(resp.status, 200);
    assert.deepEqual(Object.keys(await resp.json()).sort(), ['data', 'missing']);
    assertNonSharedCacheHeaders(resp);
    assert.ok(calls.some((call) => call.url.endsWith('/api/internal-validate-api-key')));
    assert.ok(calls.some((call) => call.url.endsWith('/api/internal-entitlements')));
  });
});

test('allowed-Origin valid wm_ user key returns bootstrap data without shared cache headers', async () => {
  await withMockedBootstrapAuth({ entitlement: activeApiEntitlement() }, async () => {
    const resp = await handler(makeBootstrapRequestWithAllowedOrigin({ 'X-WorldMonitor-Key': USER_KEY }));

    assert.equal(resp.status, 200);
    assert.deepEqual(Object.keys(await resp.json()).sort(), ['data', 'missing']);
    assertNonSharedCacheHeaders(resp);
  });
});

test('session-authenticated bootstrap returns data without shared cache headers', async () => {
  await withMockedBootstrapAuth({ entitlement: activeApiEntitlement() }, async () => {
    const { token } = await issueSessionToken();
    const resp = await handler(makeBootstrapRequestWithAllowedOrigin({ Cookie: `wm-session=${token}` }));

    assert.equal(resp.status, 200);
    assert.deepEqual(Object.keys(await resp.json()).sort(), ['data', 'missing']);
    assertNonSharedCacheHeaders(resp);
  });
});

test('session-authenticated weather-only bootstrap is not shared-cacheable', async () => {
  await withMockedBootstrapAuth({ entitlement: activeApiEntitlement() }, async () => {
    const { token } = await issueSessionToken();
    const resp = await handler(makeWeatherBootstrapRequest({ Cookie: `wm-session=${token}` }));

    assert.equal(resp.status, 200);
    assert.deepEqual(Object.keys(await resp.json()).sort(), ['data', 'missing']);
    assertNonSharedCacheHeaders(resp);
  });
});

test('weather-only bootstrap with malformed wm_ header is rejected instead of anonymous bypass', async () => {
  await withMockedBootstrapAuth({ entitlement: activeApiEntitlement() }, async (calls) => {
    const resp = await handler(makeWeatherBootstrapRequest({ 'X-WorldMonitor-Key': 'wm_notcanonical' }));
    const body = await resp.json();

    assert.equal(resp.status, 401);
    assert.equal(resp.headers.get('cache-control'), 'no-store');
    assert.equal(body.error, 'Invalid API key');
    assert.equal(calls.length, 0);
  });
});

test('no-Origin valid wm_ user key in X-Api-Key alias returns bootstrap data', async () => {
  await withMockedBootstrapAuth({ entitlement: activeApiEntitlement() }, async () => {
    const resp = await handler(makeBootstrapRequest({ 'X-Api-Key': USER_KEY }));

    assert.equal(resp.status, 200);
    assert.deepEqual(Object.keys(await resp.json()).sort(), ['data', 'missing']);
    assertNonSharedCacheHeaders(resp);
  });
});

test('revoked wm_ user key returns generic non-cacheable 401 without leaking gateway sentinel', async () => {
  await withMockedBootstrapAuth({ entitlement: activeApiEntitlement(), userKeyResponse: 'revoked' }, async () => {
    const resp = await handler(makeBootstrapRequest({ 'X-WorldMonitor-Key': USER_KEY }));
    const body = await resp.json();

    assert.equal(resp.status, 401);
    assert.equal(resp.headers.get('cache-control'), 'no-store');
    assert.notEqual(body.error, 'User API key requires gateway validation');
    assert.doesNotMatch(JSON.stringify(body), /gateway validation|Convex|keyHash/i);
  });
});

test('billing-verification lapse on a wm_ user key exposes a machine-readable code', async () => {
  await withMockedBootstrapAuth({
    entitlement: {
      planKey: 'free',
      validUntil: 0,
      features: { apiAccess: false },
      billingStatus: 'subscription_lapsed',
    },
  }, async () => {
    const resp = await handler(makeBootstrapRequest({ 'X-WorldMonitor-Key': USER_KEY }));
    const body = await resp.json();

    assert.equal(resp.status, 403);
    assert.equal(resp.headers.get('x-billing-verification'), 'subscription_lapsed');
    assert.equal(resp.headers.get('cache-control'), 'no-store');
    assert.equal(body.error, 'API access subscription lapsed');
    assert.equal(body.code, 'subscription_lapsed');
  });
});

test('retryable billing verification on a wm_ user key keeps Retry-After and code on the wire', async () => {
  await withMockedBootstrapAuth({
    entitlement: {
      planKey: 'free',
      validUntil: 0,
      features: { apiAccess: false },
      billingStatus: 'renewal_verification_pending',
      retryAfterSeconds: 19,
    },
  }, async () => {
    const resp = await handler(makeBootstrapRequest({ 'X-WorldMonitor-Key': USER_KEY }));
    const body = await resp.json();

    assert.equal(resp.status, 503);
    assert.equal(resp.headers.get('retry-after'), '19');
    assert.equal(body.code, 'renewal_verification_pending');
  });
});

test('current API access keeps wm_ bootstrap usable while a stronger renewal is pending', async () => {
  await withMockedBootstrapAuth({
    entitlement: {
      ...activeApiEntitlement(),
      billingStatus: 'renewal_verification_pending',
      retryAfterSeconds: 19,
    },
  }, async () => {
    const resp = await handler(makeBootstrapRequest({ 'X-WorldMonitor-Key': USER_KEY }));

    assert.equal(resp.status, 200);
    assert.deepEqual(Object.keys(await resp.json()).sort(), ['data', 'missing']);
    assertNonSharedCacheHeaders(resp);
  });
});

test('malformed wm_ user key is rejected before Redis or Convex validation', async () => {
  await withMockedBootstrapAuth({ entitlement: activeApiEntitlement() }, async (calls) => {
    const resp = await handler(makeBootstrapRequest({ 'X-WorldMonitor-Key': 'wm_notcanonical' }));
    const body = await resp.json();

    assert.equal(resp.status, 401);
    assert.equal(resp.headers.get('cache-control'), 'no-store');
    assert.equal(body.error, 'Invalid API key');
    assert.equal(calls.length, 0);
  });
});

test('rate-limit Redis outage returns non-cacheable 503 before Convex validation', async () => {
  await withMockedBootstrapAuth({ entitlement: activeApiEntitlement(), rateLimitStatus: 500 }, async (calls) => {
    const resp = await handler(makeBootstrapRequest({ 'X-WorldMonitor-Key': USER_KEY }));
    const body = await resp.json();

    assert.equal(resp.status, 503);
    assert.equal(resp.headers.get('cache-control'), 'no-store');
    assert.equal(resp.headers.get('x-ratelimit-mode'), 'degraded');
    assert.equal(body.error, 'Rate-limit service temporarily unavailable');
    assert.equal(calls.some((call) => call.url.endsWith('/api/internal-validate-api-key')), false);
    assert.equal(calls.some((call) => call.url.endsWith('/api/internal-entitlements')), false);
  });
});

test('over-limit wm_ user key returns non-cacheable 429 before Convex validation', async () => {
  await withMockedBootstrapAuth({
    entitlement: activeApiEntitlement(),
    rateLimitResults: [{ result: 601 }, { result: 0 }, { result: 12 }],
  }, async (calls) => {
    const resp = await handler(makeBootstrapRequest({ 'X-WorldMonitor-Key': USER_KEY }));
    const body = await resp.json();

    assert.equal(resp.status, 429);
    assert.equal(resp.headers.get('cache-control'), 'no-store');
    assert.equal(resp.headers.get('retry-after'), '12');
    assert.equal(body.error, 'Too many requests');
    assert.equal(calls.some((call) => call.url.endsWith('/api/internal-validate-api-key')), false);
    assert.equal(calls.some((call) => call.url.endsWith('/api/internal-entitlements')), false);
  });
});

test('wm_ credential outside the supported header fallback never leaks the gateway sentinel', async () => {
  await withMockedBootstrapAuth({ entitlement: activeApiEntitlement() }, async () => {
    const resp = await handler(makeBootstrapRequest({ Cookie: `__Host-wm-pro-key=${USER_KEY}` }));
    const body = await resp.json();

    assert.equal(resp.status, 401);
    assert.equal(resp.headers.get('cache-control'), 'no-store');
    assert.notEqual(body.error, 'User API key requires gateway validation');
    assert.doesNotMatch(JSON.stringify(body), /gateway validation/i);
  });
});

test('valid wm_ user key without current API access returns non-cacheable 403', async () => {
  await withMockedBootstrapAuth({ entitlement: proOnlyEntitlement() }, async () => {
    const resp = await handler(makeBootstrapRequest({ 'X-WorldMonitor-Key': USER_KEY }));
    const body = await resp.json();

    assert.equal(resp.status, 403);
    assert.equal(resp.headers.get('cache-control'), 'no-store');
    assert.doesNotMatch(JSON.stringify(body), /Convex|keyHash/i);
  });
});

test('missing credentials remain a non-cacheable 401', async () => {
  await withMockedBootstrapAuth({ entitlement: activeApiEntitlement() }, async () => {
    const resp = await handler(makeBootstrapRequest());

    assert.equal(resp.status, 401);
    assert.equal(resp.headers.get('cache-control'), 'no-store');
  });
});

test('Convex validation outage returns a retryable non-cacheable 503, not a misleading 401', async () => {
  await withMockedBootstrapAuth({ entitlement: activeApiEntitlement(), userKeyResponse: 'error' }, async () => {
    const resp = await handler(makeBootstrapRequest({ 'X-WorldMonitor-Key': USER_KEY }));
    const body = await resp.json();

    assert.equal(resp.status, 503);
    assert.equal(resp.headers.get('cache-control'), 'no-store');
    assert.equal(resp.headers.get('retry-after'), '5');
    assert.equal(resp.headers.get('x-validation-mode'), 'degraded');
    assert.equal(body.error, 'Service temporarily unavailable');
    // A transient outage must not leak as "Invalid API key" or expose internals.
    assert.notEqual(body.error, 'Invalid API key');
    assert.doesNotMatch(JSON.stringify(body), /gateway validation|Convex|keyHash/i);
  });
});

test('key-auth response with an empty cache batch stays no-store (never shared-cacheable)', async () => {
  // The mocked GET pipeline returns no data, so getCachedJsonBatch yields an
  // all-missing bundle. Under key auth that empty 200 must be no-store and emit
  // no CDN cache headers, or a CDN could cache an authenticated empty response.
  await withMockedBootstrapAuth({ entitlement: activeApiEntitlement() }, async () => {
    const resp = await handler(makeBootstrapRequest({ 'X-WorldMonitor-Key': USER_KEY }));
    const body = await resp.json();

    assert.equal(resp.status, 200);
    assert.deepEqual(body, { data: {}, missing: ['marketQuotes'] });
    assert.equal(resp.headers.get('cache-control'), 'no-store');
    assert.equal(resp.headers.get('cdn-cache-control'), null);
  });
});

test('anonymous weather-only bootstrap serves the public payload but never enters a shared cache', async () => {
  // #5386: the bare `?keys=weatherAlerts` URL is the SAME URL a credentialed
  // caller uses, and a CDN hit precedes handler auth. While it was
  // shared-cacheable, a warm entry answered an invalid-key request with the
  // cached anonymous 200 instead of the 401 the test below asserts — the origin
  // and the edge disagreed about the same URL. The anonymous payload and its
  // ACAO:* posture are unchanged; only the shared-cache shield moves to the
  // explicitly-marked `&public=1` URL.
  await withMockedBootstrapAuth({ entitlement: activeApiEntitlement() }, async () => {
    const resp = await handler(makeWeatherBootstrapRequest());

    assert.equal(resp.status, 200);
    assert.deepEqual(Object.keys(await resp.json()).sort(), ['data', 'missing']);
    assertPublicCorsHeaders(resp);
    assert.equal(resp.headers.get('cache-control'), 'no-store');
    assertNonSharedCacheHeaders(resp);
  });
});

test('explicit public weather bootstrap is CDN-cacheable', async () => {
  await withMockedBootstrapAuth({ entitlement: activeApiEntitlement() }, async (calls) => {
    const resp = await handler(makePublicWeatherBootstrapRequest());

    assert.equal(resp.status, 200);
    assert.deepEqual(Object.keys(await resp.json()).sort(), ['data', 'missing']);
    assertPublicCorsHeaders(resp);
    assertSharedCacheHeaders(resp);
    // weatherAlerts rides the fast tier: shield at the fast s-maxage, not the
    // slow-tier default the other single-key public URLs inherit.
    assert.match(resp.headers.get('cdn-cache-control') || '', /s-maxage=600/);
    // Browser Cache-Control carries public/s-maxage here, unlike the
    // `?tier=...&public=1` siblings which deliberately keep those tokens out
    // (CF would mispin an echoed ACAO on those). Safe — and required — here
    // because this response is ACAO:* for every caller. The live sweep's
    // assertPublicCacheable() greps this header for `public`
    // (tests/live-api-cache-auth-regression.test.mjs), so the divergence is
    // load-bearing, not accidental: pin it.
    assert.match(resp.headers.get('cache-control') || '', /\bpublic\b/);
    assert.match(resp.headers.get('cache-control') || '', /s-maxage=600/);
    // Public path short-circuits before any key/entitlement validation.
    assert.equal(calls.some((call) => call.url.endsWith('/api/internal-validate-api-key')), false);
    assert.equal(calls.some((call) => call.url.endsWith('/api/internal-entitlements')), false);
  });
});

test('explicit public weather bootstrap ignores attached credentials by design', async () => {
  // The marked URL has ONE response contract for every caller, exactly like
  // `?tier=fast&public=1`: a CDN hit precedes handler auth, so a credential-
  // dependent answer here could never be honored. Callers that need their key
  // validated use the bare URL, which is no-store and always reaches the origin.
  await withMockedBootstrapAuth({ entitlement: activeApiEntitlement() }, async (calls) => {
    const resp = await handler(makePublicWeatherBootstrapRequest({ 'X-WorldMonitor-Key': 'wm_notcanonical' }));

    assert.equal(resp.status, 200);
    assertPublicCorsHeaders(resp);
    assertSharedCacheHeaders(resp);
    assert.equal(calls.some((call) => call.url.endsWith('/api/internal-validate-api-key')), false);
  });
});

test('explicit public weather bootstrap answers a VALID entitled key identically', async () => {
  // "One response contract for every caller" is the property that makes this URL
  // safe to cache at all — a CDN hit precedes auth, so if an entitled caller
  // could ever get something different here, the cache would hand that
  // difference to everyone. The invalid-key case above is only half the proof;
  // this is the half that would actually leak if the short-circuit regressed.
  await withMockedBootstrapAuth({ entitlement: activeApiEntitlement() }, async (calls) => {
    const resp = await handler(makePublicWeatherBootstrapRequest({ 'X-WorldMonitor-Key': USER_KEY }));

    assert.equal(resp.status, 200);
    assertPublicCorsHeaders(resp);
    assertSharedCacheHeaders(resp);
    assert.equal(calls.some((call) => call.url.endsWith('/api/internal-validate-api-key')), false);
    assert.equal(calls.some((call) => call.url.endsWith('/api/internal-entitlements')), false);
  });
});

test('explicit public weather bootstrap answers a session cookie identically', async () => {
  // The shape the dashboard produces if `credentials: 'omit'` is ever dropped
  // from src/services/weather.ts. It must still be the shared public response —
  // otherwise a signed-in browser could mint a session-flavoured entry at the
  // shared cache key.
  await withMockedBootstrapAuth({ entitlement: activeApiEntitlement() }, async () => {
    const { token } = await issueSessionToken();
    const resp = await handler(makePublicWeatherBootstrapRequest({ Cookie: `wm-session=${token}` }));

    assert.equal(resp.status, 200);
    assertPublicCorsHeaders(resp);
    assertSharedCacheHeaders(resp);
  });
});

test('disallowed-Origin rejection is never cacheable on a public URL', async () => {
  // The 403 is decided by the Origin header, which no cache layer here keys on.
  // On a `&public=1` URL — shared by every caller — a cacheable 403 minted by one
  // disallowed origin is a rejection a shared cache can replay to legitimate
  // callers. Assert both URL shapes.
  await withMockedBootstrapAuth({ entitlement: activeApiEntitlement() }, async () => {
    for (const req of [
      makePublicWeatherBootstrapRequest({ Origin: 'https://evil.example' }),
      makeWeatherBootstrapRequest({ Origin: 'https://evil.example' }),
    ]) {
      const resp = await handler(req);

      assert.equal(resp.status, 403);
      assert.equal(resp.headers.get('cache-control'), 'no-store', new URL(req.url).search);
      assert.equal(resp.headers.get('cdn-cache-control'), null);
    }
  });
});

test('HEAD on the public weather URL is not the public path', async () => {
  // Mirrors the tier rule: the marked public URLs are GET-only, so a HEAD falls
  // through to credentialed validation rather than minting a cacheable entry.
  await withMockedBootstrapAuth({ entitlement: activeApiEntitlement() }, async () => {
    const resp = await handler(
      new Request('https://api.worldmonitor.app/api/bootstrap?keys=weatherAlerts&public=1', { method: 'HEAD' }),
    );

    assert.equal(resp.status, 401);
    assert.equal(resp.headers.get('cache-control'), 'no-store');
  });
});

test('explicit public fast-tier bootstrap is CDN-cacheable — restores the #5249 shield', async () => {
  // The regression: dashboard boots carry an anonymous wm-session cookie, so
  // successful tier reads returned no-store and every boot re-read the full
  // registry from Upstash. A credential-less tier read serves the shared public
  // seed payload and MUST carry the CDN shared-cache shield.
  await withMockedBootstrapAuth({ entitlement: activeApiEntitlement() }, async (calls) => {
    const resp = await handler(makePublicTierBootstrapRequest('fast'));

    assert.equal(resp.status, 200);
    assert.deepEqual(Object.keys(await resp.json()).sort(), ['data', 'missing']);
    assertSharedCacheHeaders(resp);
    assertPublicCorsHeaders(resp);
    // fast tier shields at s-maxage=600; browser Cache-Control stays private
    // (max-age only — no public/s-maxage) to avoid CF ACAO mispinning.
    assert.match(resp.headers.get('cdn-cache-control') || '', /s-maxage=600/);
    assert.doesNotMatch(resp.headers.get('cache-control') || '', /\bpublic\b/);
    // Public path short-circuits before any key/entitlement validation.
    assert.equal(calls.some((call) => call.url.endsWith('/api/internal-validate-api-key')), false);
    assert.equal(calls.some((call) => call.url.endsWith('/api/internal-entitlements')), false);
  });
});

test('HEAD tier bootstrap is not the public path (no unshielded Redis read)', async () => {
  // A HEAD read must not qualify for the cacheable public-tier path, or it would
  // run the full registry Redis pipeline to build a body it cannot return.
  await withMockedBootstrapAuth({ entitlement: activeApiEntitlement() }, async (calls) => {
    const resp = await handler(
      new Request('https://api.worldmonitor.app/api/bootstrap?tier=fast&public=1', { method: 'HEAD' }),
    );

    assert.equal(resp.status, 401);
    assert.equal(resp.headers.get('cache-control'), 'no-store');
    // Rejected before any Redis GET pipeline runs.
    assert.equal(calls.some((call) => new URL(call.url).hostname === 'upstash.test'), false);
  });
});

test('explicit public slow-tier bootstrap is CDN-cacheable with the slow TTL', async () => {
  await withMockedBootstrapAuth({ entitlement: activeApiEntitlement() }, async () => {
    const resp = await handler(makePublicTierBootstrapRequest('slow'));

    assert.equal(resp.status, 200);
    assertSharedCacheHeaders(resp);
    assert.match(resp.headers.get('cdn-cache-control') || '', /s-maxage=7200/);
  });
});

test('legacy anonymous tier URL remains credentialed and non-cacheable', async () => {
  await withMockedBootstrapAuth({ entitlement: activeApiEntitlement() }, async () => {
    const resp = await handler(makeTierBootstrapRequest('fast'));

    assert.equal(resp.status, 401);
    assert.equal(resp.headers.get('cache-control'), 'no-store');
    assertNonSharedCacheHeaders(resp);
  });
});

test('explicit public tier URL keeps public semantics even when credentials are attached', async () => {
  await withMockedBootstrapAuth({ entitlement: activeApiEntitlement() }, async (calls) => {
    const resp = await handler(makePublicTierBootstrapRequest('fast', {
      'X-WorldMonitor-Key': ENTERPRISE_KEY,
    }));

    assert.equal(resp.status, 200);
    assertSharedCacheHeaders(resp);
    assertPublicCorsHeaders(resp);
    assert.equal(calls.some((call) => call.url.endsWith('/api/internal-validate-api-key')), false);
  });
});

test('public tier Redis outage returns retryable 503 without a CDN cache header', async () => {
  await withMockedBootstrapAuth({
    entitlement: activeApiEntitlement(),
    bootstrapPipelineStatus: 500,
  }, async () => {
    const resp = await handler(makePublicTierBootstrapRequest('fast'));
    const body = await resp.json();

    assert.equal(resp.status, 503);
    assert.equal(resp.headers.get('retry-after'), '5');
    assert.equal(resp.headers.get('cache-control'), 'no-store');
    assert.equal(resp.headers.get('cdn-cache-control'), null);
    assert.equal(resp.headers.get('vercel-cdn-cache-control'), null);
    assertPublicCorsHeaders(resp);
    assert.equal(body.error, 'Bootstrap service temporarily unavailable');
  });
});

for (const [label, bootstrapPipelineBody] of [
  ['truncated response', []],
  ['per-command error', [{ error: 'upstream command failed' }]],
]) {
  test(`public tier Redis ${label} returns retryable 503 without a CDN cache header`, async () => {
    await withMockedBootstrapAuth({
      entitlement: activeApiEntitlement(),
      bootstrapPipelineBody,
    }, async () => {
      const resp = await handler(makePublicTierBootstrapRequest('fast'));

      assert.equal(resp.status, 503);
      assert.equal(resp.headers.get('cache-control'), 'no-store');
      assert.equal(resp.headers.get('cdn-cache-control'), null);
      assertPublicCorsHeaders(resp);
    });
  });
}

test('session-cookie legacy tier bootstrap stays no-store', async () => {
  // The legacy tier URL remains credentialed and cannot share the explicit
  // public=1 cache entry.
  await withMockedBootstrapAuth({ entitlement: activeApiEntitlement() }, async () => {
    const { token } = await issueSessionToken();
    const resp = await handler(makeTierBootstrapRequest('fast', { Cookie: `wm-session=${token}` }));

    assert.equal(resp.status, 200);
    assertNonSharedCacheHeaders(resp);
  });
});

test('enterprise-key legacy tier bootstrap stays no-store (key auth is never shared-cacheable)', async () => {
  await withMockedBootstrapAuth({ entitlement: activeApiEntitlement() }, async () => {
    const resp = await handler(makeTierBootstrapRequest('fast', { 'X-WorldMonitor-Key': ENTERPRISE_KEY }));

    assert.equal(resp.status, 200);
    assertNonSharedCacheHeaders(resp);
  });
});

test('tier bootstrap with extra params is not treated as the public path', async () => {
  // Only the two fixed tier shapes qualify; an arbitrary extra param must fall
  // back to key auth (401 here) so we never widen the cacheable key space.
  await withMockedBootstrapAuth({ entitlement: activeApiEntitlement() }, async () => {
    const resp = await handler(
      new Request('https://api.worldmonitor.app/api/bootstrap?tier=fast&public=1&keys=marketQuotes', { method: 'GET' }),
    );

    assert.equal(resp.status, 401);
    assert.equal(resp.headers.get('cache-control'), 'no-store');
  });
});

test('unknown tier value does not qualify for the public path', async () => {
  await withMockedBootstrapAuth({ entitlement: activeApiEntitlement() }, async () => {
    const resp = await handler(makePublicTierBootstrapRequest('bogus'));

    assert.equal(resp.status, 401);
    assert.equal(resp.headers.get('cache-control'), 'no-store');
  });
});

// ── On-demand keys: the per-key public URL (#5300) ──────────────────────────
// `cyberThreats` no longer rides in the slow tier — its layer is off by default
// in every variant, so the tier was shipping 364 KB to every visitor that no
// default visitor ever read. It now has its own CDN-shielded per-key URL,
// fetched only by the clients that actually turn the layer on.

function makePublicOnDemandRequest(keys = 'cyberThreats', headers = {}) {
  return new Request(`https://api.worldmonitor.app/api/bootstrap?keys=${keys}&public=1`, {
    method: 'GET',
    headers,
  });
}

// Redis GET pipeline result for a present on-demand key. The default mock
// returns `result: null` (a miss). After #6784 a miss is no-store; tests that
// pin the publisher-sized CDN shield must seed a body.
function presentOnDemandPipelineBody(value = { records: [] }) {
  return [{ result: [JSON.stringify(value)] }];
}

test('public on-demand key URL is CDN-shielded and anonymous', async () => {
  await withMockedBootstrapAuth({
    entitlement: activeApiEntitlement(),
    bootstrapPipelineBody: presentOnDemandPipelineBody(),
  }, async () => {
    const resp = await handler(makePublicOnDemandRequest('cyberThreats'));

    assert.equal(resp.status, 200);
    assertSharedCacheHeaders(resp);
    assertPublicCorsHeaders(resp);
  });
});

test('FAST-demoted keys serve anonymously with publisher-sized shields', async () => {
  const expected = {
    correlationCards: 300,
    forecasts: 3600,
  };
  await withMockedBootstrapAuth({
    entitlement: null,
    bootstrapPipelineBody: presentOnDemandPipelineBody(),
  }, async () => {
    for (const [key, sMaxAge] of Object.entries(expected)) {
      const resp = await handler(makePublicOnDemandRequest(key));
      assert.equal(resp.status, 200, `keys=${key} must serve without credentials`);
      assertSharedCacheHeaders(resp);
      assertPublicCorsHeaders(resp);
      assert.match(
        resp.headers.get('cdn-cache-control') || '',
        new RegExp(`s-maxage=${sMaxAge}\\b`),
        `keys=${key} must use its explicit cache profile`,
      );
    }
  });
});

test('public on-demand URL keeps ONE contract even when credentials are attached', async () => {
  // A CDN hit precedes handler auth, so the response must not vary by caller —
  // same invariant the tier URLs carry (#5250).
  await withMockedBootstrapAuth({
    entitlement: activeApiEntitlement(),
    bootstrapPipelineBody: presentOnDemandPipelineBody(),
  }, async () => {
    const resp = await handler(makePublicOnDemandRequest('cyberThreats', { Cookie: 'wm-session=whatever' }));

    assert.equal(resp.status, 200);
    assertSharedCacheHeaders(resp);
  });
});

test('every Canada road key serves anonymously with a shield sized to its publisher', async () => {
  // #6763 moved canadaRoads and albertaRoads off the fast tier so they stop
  // riding a payload every visitor downloads. A TIERED key is rejected on this
  // URL — the next test proves tiered keys such as wildfires draw a 401 — so the
  // move only works if these same requests now qualify. Asserted through the
  // handler rather than by reading the registry: the registry is what the tier
  // move edits, so checking it against itself would pass either way.
  //
  // The s-maxage values are the second half of the move. Without a profile
  // these inherit the slow 7200 s shield, which outlives the 45- and 90-minute
  // freshness budgets api/health.js declares for them.
  const expected = {
    canadaRoads: 900,   // seed-provincial-511, 15min member interval
    albertaRoads: 900,  // same seeder, same interval
    manitobaRoads: 900, // same seeder, same interval
    bcOpen511: 1800,    // seed-open511, 30min member interval
    torontoRoads: 7200, // 2h publisher; the inherited slow shield already fits
  };
  await withMockedBootstrapAuth({
    entitlement: null,
    bootstrapPipelineBody: presentOnDemandPipelineBody(),
  }, async () => {
    for (const [key, sMaxAge] of Object.entries(expected)) {
      const resp = await handler(makePublicOnDemandRequest(key));
      assert.equal(resp.status, 200, `keys=${key} must serve without credentials`);
      assertSharedCacheHeaders(resp);
      assertPublicCorsHeaders(resp);
      assert.match(
        resp.headers.get('cdn-cache-control') || '',
        new RegExp(`s-maxage=${sMaxAge}\\b`),
        `keys=${key} must be CDN-shielded for ${sMaxAge}s`,
      );
    }
  });
});

test('a public on-demand miss is no-store so a recovered seeder is not hidden', async () => {
  // Default mock is Redis GET -> null, so the key is in `missing`. Caching that
  // 200 at the publisher interval would pin an empty body until the shield
  // expired, and health (which reads Redis) would never page.
  await withMockedBootstrapAuth({ entitlement: null }, async () => {
    const resp = await handler(makePublicOnDemandRequest('canadaRoads'));
    const body = await resp.json();

    assert.equal(resp.status, 200);
    assert.deepEqual(body, { data: {}, missing: ['canadaRoads'] });
    assert.equal(resp.headers.get('cache-control'), 'no-store');
    assertNonSharedCacheHeaders(resp);
    assertPublicCorsHeaders(resp);
  });
});

test('public on-demand URL does not widen into a CDN-amplification vector', async () => {
  // Every shape below must fall through to the credentialed, no-store path. A
  // multi-key or unlisted-key public URL would make the CDN key space
  // combinatorial, and each distinct miss re-reads the registry from Redis —
  // the exact amplification the public URLs exist to prevent (#5259).
  await withMockedBootstrapAuth({ entitlement: null }, async () => {
    for (const keys of [
      'cyberThreats,marketQuotes',   // multi-key
      'wildfires',                   // slow-tier key, not on-demand
      'earthquakes',                 // fast-tier key, not on-demand
      'notARealKey',                 // unknown
      '',                            // empty
    ]) {
      const resp = await handler(makePublicOnDemandRequest(keys));
      assert.equal(resp.status, 401, `keys=${keys} must not qualify for the public path`);
      assert.equal(resp.headers.get('cache-control'), 'no-store', `keys=${keys} must stay no-store`);
    }
  });
});

test('protected tester cookie names keep implicit weather bootstrap off the public cache path', async () => {
  await withMockedBootstrapAuth({ entitlement: activeApiEntitlement() }, async () => {
    for (const name of ['__Host-wm-pro-key', '__Host-wm-widget-key']) {
      const response = await handler(makeWeatherBootstrapRequest({ Cookie: `${name}=invalid-key` }));
      assert.equal(response.status, 401, name);
      assert.equal(response.headers.get('cache-control'), 'no-store', name);
      assert.equal(response.headers.get('cdn-cache-control'), null, name);
    }
  });
});

// ── IMF WEO datasets: validated before they are served ─────────────────────
// A malformed IMF snapshot used to ride the publisher-sized CDN shield, so a
// bad seed stayed cached after the seeder repaired it. A structurally broken
// dataset now goes to `missing` with no-store; a single malformed country row
// is dropped on its own and the rest of the dataset is served unchanged.
for (const [key, field] of Object.entries({ imfMacro: 'inflationPct', imfGrowth: 'realGdpGrowthPct', imfLabor: 'unemploymentPct', imfExternal: 'exportsUsd' })) {
  test(`${key} sends a structurally malformed dataset to missing with no-store`, async () => {
    for (const value of [
      {},
      [],
      { countries: {} },
      { countries: [] },
      { countries: { UA: { [field]: 1 } }, fallback: true },
      { countries: { UA: { [field]: 1 } }, error: 'offline' },
      { countries: { UA: { [field]: 1 } }, dataAvailable: false },
      { countries: { UA: { [field]: 'bad' } } },
    ]) {
      await withMockedBootstrapAuth({ entitlement: null, bootstrapPipelineBody: presentOnDemandPipelineBody(value) }, async () => {
        const response = await handler(makePublicOnDemandRequest(key));
        assert.deepEqual(await response.json(), { data: {}, missing: [key] }, JSON.stringify(value));
        assert.equal(response.headers.get('cache-control'), 'no-store');
        assertNonSharedCacheHeaders(response);
      });
    }
  });

  test(`${key} drops malformed country rows individually and serves the rest unchanged`, async () => {
    const good = { [field]: 1, year: 2026, extraField: 'kept' };
    const value = {
      countries: {
        UA: good,
        AE: { [field]: 2 },
        XX: { [field]: 'bad' },
        YY: null,
        ZZ: { [field]: '1e999' },
        QQ: { [field]: 3, year: 1776.5 },
        WW: { year: 2026 },
        lower: { [field]: 4 },
      },
      releases: { [field]: { publishedAt: '2026-08-01T00:00:00Z', updatedAt: null } },
      seededAt: '2026-09-01T00:00:00Z',
    };
    await withMockedBootstrapAuth({ entitlement: null, bootstrapPipelineBody: presentOnDemandPipelineBody(value) }, async () => {
      const response = await handler(makePublicOnDemandRequest(key));
      const body = await response.json();
      assert.deepEqual(body.missing, []);
      assert.deepEqual(body.data[key], {
        countries: { UA: good, AE: { [field]: 2 } },
        releases: { [field]: { publishedAt: '2026-08-01T00:00:00Z', updatedAt: null } },
        seededAt: '2026-09-01T00:00:00Z',
      });
      assertSharedCacheHeaders(response);
    });
  });

  test(`${key} serves a well-formed dataset exactly as seeded`, async () => {
    const repaired = { countries: { UA: { [field]: 1, year: 2026 } }, seededAt: '2026-09-01T00:00:00Z' };
    await withMockedBootstrapAuth({ entitlement: null, bootstrapPipelineBody: presentOnDemandPipelineBody(repaired) }, async () => {
      const response = await handler(makePublicOnDemandRequest(key));
      assert.deepEqual((await response.json()).data[key], repaired);
      assertSharedCacheHeaders(response);
    });
  });
}

// ── Desktop keys (plan 2026-10-25-001 U4) ───────────────────────────────────
// A desktop key, or a downgraded owner's api key within `maxDesktopKeys`, is
// served what a signed-in Pro session gets, under one per-owner daily ceiling
// plus a per-minute burst bucket (KTD4–KTD6). The Redis fake below is
// stateful so the counter can be observed across requests and keys.

const DESKTOP_KEY = 'wm_fedcba9876543210fedcba9876543210fedcba98';
const DESKTOP_KEY_2 = 'wm_0123456789abcdef0123456789abcdef01234568';
const DOWNGRADED_KEYS = [
  'wm_1111111111111111111111111111111111111111',
  'wm_2222222222222222222222222222222222222222',
  'wm_3333333333333333333333333333333333333333',
];

async function sha256HexForTest(value) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

// Every desktop scenario runs on a frozen clock (midday UTC, mid-minute) so the
// day and minute counter names the test computes and the ones the meter
// computes cannot straddle a UTC-midnight or minute boundary mid-run. Inputs
// that mean "now" are derived from the same instant, never from the real clock.
const FROZEN_NOW = Date.UTC(2026, 9, 25, 12, 0, 30);

function utcDateForTest(now = new Date(FROZEN_NOW)) {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-${String(now.getUTCDate()).padStart(2, '0')}`;
}
const desktopDayKey = (userId) => `rl:desktopkey:day:${userId}:${utcDateForTest()}`;
const desktopMinuteKey = (userId) => `rl:desktopkey:min:${userId}:${Math.floor(FROZEN_NOW / 60_000)}`;

const proDesktopEntitlement = (overrides = {}) => ({
  planKey: 'pro_monthly',
  validUntil: FROZEN_NOW + 86_400_000,
  features: {
    tier: 1,
    apiAccess: false,
    apiRateLimit: 60,
    maxDashboards: 10,
    prioritySupport: false,
    exportFormats: [],
    mcpAccess: true,
    desktopKeyAccess: true,
    maxDesktopKeys: 2,
    planLimits: { desktopKeyRequestsPerDay: 7_500, desktopKeyBurstPerMinute: 120 },
  },
  ...overrides,
});

const apiStarterEntitlement = () => ({
  ...activeApiEntitlement(),
  validUntil: FROZEN_NOW + 86_400_000,
  features: {
    ...activeApiEntitlement().features,
    desktopKeyAccess: false,
    maxDesktopKeys: 0,
    planLimits: { desktopKeyRequestsPerDay: 0, desktopKeyBurstPerMinute: 0 },
  },
});

async function withDesktopBootstrapAuth({ keys, entitlements, seed = {}, failDesktopCounter = false }, fn) {
  mock.timers.enable({ apis: ['Date'], now: FROZEN_NOW });
  const restoreEnv = snapshotEnv([
    'CONVEX_SITE_URL',
    'CONVEX_SERVER_SHARED_SECRET',
    'UPSTASH_REDIS_REST_URL',
    'UPSTASH_REDIS_REST_TOKEN',
    'WM_SESSION_SECRET',
    'WORLDMONITOR_VALID_KEYS',
    'VERCEL_ENV',
  ]);
  const originalFetch = globalThis.fetch;
  process.env.CONVEX_SITE_URL = 'https://convex.test';
  process.env.CONVEX_SERVER_SHARED_SECRET = 'shared-secret';
  process.env.UPSTASH_REDIS_REST_URL = 'https://upstash.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'redis-token';
  process.env.WM_SESSION_SECRET = 'test-secret-for-bootstrap-desktop-keys';
  process.env.WORLDMONITOR_VALID_KEYS = ENTERPRISE_KEY;
  delete process.env.VERCEL_ENV;

  const rowsByHash = new Map();
  for (const [key, row] of Object.entries(keys)) rowsByHash.set(await sha256HexForTest(key), row);
  const redis = new Map([
    [MARKET_QUOTES_REDIS_KEY, JSON.stringify(SEEDED_MARKET_QUOTES)],
    ...Object.entries(seed).map(([k, v]) => [k, String(v)]),
  ]);

  const run = (command) => {
    const [verb, key, ...args] = command;
    switch (String(verb).toUpperCase()) {
      case 'GET': return { result: redis.get(key) ?? null };
      case 'MGET': return { result: [key, ...args].map((k) => redis.get(k) ?? null) };
      case 'SET': redis.set(key, String(args[0])); return { result: 'OK' };
      case 'DEL': return { result: redis.delete(key) ? 1 : 0 };
      case 'INCR': { const next = Number(redis.get(key) ?? 0) + 1; redis.set(key, String(next)); return { result: next }; }
      case 'DECR': { const next = Number(redis.get(key) ?? 0) - 1; redis.set(key, String(next)); return { result: next }; }
      case 'EXPIRE': return { result: redis.has(key) ? 1 : 0 };
      case 'TTL': return { result: 60 };
      default: return { result: null };
    }
  };

  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (new URL(url).hostname === 'upstash.test') {
      const commands = JSON.parse(String(init?.body || '[]'));
      if (failDesktopCounter && commands.some((c) => String(c[1] ?? '').startsWith('rl:desktopkey:'))) {
        return new Response(JSON.stringify({ error: 'redis unavailable' }), { status: 503 });
      }
      return new Response(JSON.stringify(commands.map(run)), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.endsWith('/api/internal-validate-api-key')) {
      const { keyHash } = JSON.parse(String(init?.body || '{}'));
      return new Response(JSON.stringify(rowsByHash.get(keyHash) ?? null), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.endsWith('/api/internal-entitlements')) {
      const { userId } = JSON.parse(String(init?.body || '{}'));
      const value = entitlements[userId];
      if (value && value.__status) return new Response('{}', { status: value.__status });
      return new Response(JSON.stringify(value ?? null), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return originalFetch(input, init);
  };

  try {
    return await fn({ redis, rowsByHash, entitlements });
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv();
    mock.timers.reset();
  }
}

// Convex validateKeyByHash always reports `activeKeyRank` (desktop rows cannot
// predate it); rank 0 is the owner's oldest key unless a scenario says otherwise.
const desktopRow = (userId, overrides = {}) => ({ id: `key_${userId}`, userId, name: 'laptop', keyKind: 'desktop', activeKeyRank: 0, ...overrides });

// The seeded bootstrap payload every desktop scenario is served. `marketQuotes`
// is the key makeBootstrapRequest asks for; its Redis name comes from the
// shared registry (shared/bootstrap-tier-keys.js).
const MARKET_QUOTES_REDIS_KEY = 'market:stocks-bootstrap:v1';
const SEEDED_MARKET_QUOTES = { quotes: [{ symbol: 'SPY', price: 512.34, changePct: 0.42 }], updatedAt: '2026-10-25T12:00:00.000Z' };

test('AE1 (bootstrap): a desktop key is served the bootstrap payload a signed-in Pro session gets', async () => {
  await withDesktopBootstrapAuth({
    keys: { [DESKTOP_KEY]: desktopRow('pro_owner') },
    entitlements: { pro_owner: proDesktopEntitlement() },
  }, async ({ redis }) => {
    const resp = await handler(makeBootstrapRequest({ 'X-WorldMonitor-Key': DESKTOP_KEY }));
    assert.equal(resp.status, 200, await resp.clone().text());
    const body = await resp.json();
    assert.deepEqual(Object.keys(body).sort(), ['data', 'missing']);
    assert.deepEqual(body.data.marketQuotes, SEEDED_MARKET_QUOTES, 'the seeded payload is served, not an empty body');
    assert.equal(body.missing.includes('marketQuotes'), false);
    assertNonSharedCacheHeaders(resp);
    assert.equal(redis.get(desktopDayKey('pro_owner')), '1', 'the owner daily counter is charged once');
  });
});

test('AE5 (bootstrap): an owner past the daily ceiling gets 429 with Retry-After at the next UTC midnight', async () => {
  await withDesktopBootstrapAuth({
    keys: { [DESKTOP_KEY]: desktopRow('pro_owner') },
    entitlements: { pro_owner: proDesktopEntitlement() },
    seed: { [desktopDayKey('pro_owner')]: 7_500 },
  }, async ({ redis }) => {
    const resp = await handler(makeBootstrapRequest({ 'X-WorldMonitor-Key': DESKTOP_KEY }));
    assert.equal(resp.status, 429);
    const body = await resp.json();
    assert.equal(body.limit_type, 'daily');
    assert.equal(body.limit, 7_500);
    const retryAfter = Number(resp.headers.get('retry-after'));
    const now = new Date();
    const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
    const expected = Math.ceil((midnight - now.getTime()) / 1000);
    assert.ok(Math.abs(retryAfter - expected) <= 2, `Retry-After ${retryAfter} vs ${expected}`);
    assert.equal(resp.headers.get('cache-control'), 'no-store');
    assert.equal(redis.get(desktopDayKey('pro_owner')), '7500', 'a rejected request is not charged');
  });
});

test('AE5 (bootstrap): two desktop keys of one owner share the counter', async () => {
  await withDesktopBootstrapAuth({
    keys: { [DESKTOP_KEY]: desktopRow('pro_owner'), [DESKTOP_KEY_2]: desktopRow('pro_owner', { id: 'key_2', activeKeyRank: 1 }) },
    entitlements: { pro_owner: proDesktopEntitlement() },
  }, async ({ redis }) => {
    assert.equal((await handler(makeBootstrapRequest({ 'X-WorldMonitor-Key': DESKTOP_KEY }))).status, 200);
    assert.equal((await handler(makeBootstrapRequest({ 'X-WorldMonitor-Key': DESKTOP_KEY_2 }))).status, 200);
    assert.equal(redis.get(desktopDayKey('pro_owner')), '2');
  });
});

test('burst (bootstrap): the per-minute bucket rejects over the limit without spending the day', async () => {
  await withDesktopBootstrapAuth({
    keys: { [DESKTOP_KEY]: desktopRow('pro_owner') },
    entitlements: { pro_owner: proDesktopEntitlement() },
    seed: { [desktopMinuteKey('pro_owner')]: 120 },
  }, async ({ redis }) => {
    const resp = await handler(makeBootstrapRequest({ 'X-WorldMonitor-Key': DESKTOP_KEY }));
    assert.equal(resp.status, 429);
    const body = await resp.json();
    assert.equal(body.limit_type, 'per_minute');
    const retryAfter = Number(resp.headers.get('retry-after'));
    assert.ok(retryAfter >= 1 && retryAfter <= 60);
    assert.equal(redis.get(desktopDayKey('pro_owner')) ?? '0', '0');
  });
});

test('Redis counter error (bootstrap): the rate-limit-degraded 503 with Retry-After', async () => {
  await withDesktopBootstrapAuth({
    keys: { [DESKTOP_KEY]: desktopRow('pro_owner') },
    entitlements: { pro_owner: proDesktopEntitlement() },
    failDesktopCounter: true,
  }, async () => {
    const resp = await handler(makeBootstrapRequest({ 'X-WorldMonitor-Key': DESKTOP_KEY }));
    assert.equal(resp.status, 503);
    assert.equal(resp.headers.get('x-ratelimit-mode'), 'degraded');
    assert.equal(resp.headers.get('retry-after'), '5');
    assert.equal(resp.headers.get('cache-control'), 'no-store');
  });
});

test('AE4 (bootstrap): a lapsed owner gets the billing denial; renewal restores the same key', async () => {
  await withDesktopBootstrapAuth({
    keys: { [DESKTOP_KEY]: desktopRow('pro_owner') },
    entitlements: {
      pro_owner: proDesktopEntitlement({ validUntil: FROZEN_NOW - 1_000, billingStatus: 'subscription_lapsed' }),
    },
  }, async ({ redis, entitlements }) => {
    const denied = await handler(makeBootstrapRequest({ 'X-WorldMonitor-Key': DESKTOP_KEY }));
    assert.equal(denied.status, 403);
    assert.deepEqual(await denied.json(), { error: 'Subscription lapsed', code: 'subscription_lapsed' });
    assert.equal(denied.headers.get('x-billing-verification'), 'subscription_lapsed');
    assert.equal(denied.headers.get('cache-control'), 'no-store');

    entitlements.pro_owner = proDesktopEntitlement();
    redis.delete('entitlements:test:pro_owner');
    const restored = await handler(makeBootstrapRequest({ 'X-WorldMonitor-Key': DESKTOP_KEY }));
    assert.equal(restored.status, 200);
  });
});

test('AE6 (bootstrap): a downgraded owner keeps the two oldest api keys; the third is denied', async () => {
  const keys = {};
  DOWNGRADED_KEYS.forEach((key, rank) => {
    keys[key] = { id: `key_${rank}`, userId: 'downgraded', name: `server-${rank}`, keyKind: 'api', activeKeyRank: rank };
  });
  await withDesktopBootstrapAuth({
    keys,
    entitlements: { downgraded: proDesktopEntitlement() },
  }, async ({ redis }) => {
    for (const key of DOWNGRADED_KEYS.slice(0, 2)) {
      const resp = await handler(makeBootstrapRequest({ 'X-WorldMonitor-Key': key }));
      assert.equal(resp.status, 200, await resp.clone().text());
    }
    const third = await handler(makeBootstrapRequest({ 'X-WorldMonitor-Key': DOWNGRADED_KEYS[2] }));
    assert.equal(third.status, 403);
    assert.match((await third.json()).error, /desktop key limit/i);
    assert.equal(third.headers.get('cache-control'), 'no-store');
    assert.equal(redis.get(desktopDayKey('downgraded')), '2', 'desktop meter charged for the admitted keys only');
  });
});

test('R5 (bootstrap): a Pro owner with three desktop keys — ranks 0 and 1 served, rank 2 gets the one-sentence 403', async () => {
  const keys = {};
  DOWNGRADED_KEYS.forEach((key, rank) => {
    keys[key] = desktopRow('shrunk', { id: `desk_${rank}`, name: `desk-${rank}`, activeKeyRank: rank });
  });
  await withDesktopBootstrapAuth({ keys, entitlements: { shrunk: proDesktopEntitlement() } }, async ({ redis }) => {
    for (const key of DOWNGRADED_KEYS.slice(0, 2)) {
      const resp = await handler(makeBootstrapRequest({ 'X-WorldMonitor-Key': key }));
      assert.equal(resp.status, 200, await resp.clone().text());
    }
    const third = await handler(makeBootstrapRequest({ 'X-WorldMonitor-Key': DOWNGRADED_KEYS[2] }));
    assert.equal(third.status, 403);
    assert.deepEqual(await third.json(), { error: DESKTOP_KEY_LIMIT_ERROR });
    assert.equal(third.headers.get('cache-control'), 'no-store');
    assert.equal(redis.get(desktopDayKey('shrunk')), '2', 'the denied key is not metered');
  });
});

test('R5 (bootstrap): a desktop key whose rank is unknown fails closed with the Pro-required 403', async () => {
  const { activeKeyRank: _omit, ...rankless } = desktopRow('shrunk');
  await withDesktopBootstrapAuth({ keys: { [DESKTOP_KEY]: rankless }, entitlements: { shrunk: proDesktopEntitlement() } }, async () => {
    const resp = await handler(makeBootstrapRequest({ 'X-WorldMonitor-Key': DESKTOP_KEY }));
    assert.equal(resp.status, 403);
    assert.deepEqual(await resp.json(), { error: 'Pro subscription required' });
  });
});

test('R5 (bootstrap): an API-plan owner\'s desktop keys are served regardless of rank (0 slots to rank against)', async () => {
  await withDesktopBootstrapAuth({
    keys: { [DESKTOP_KEY]: desktopRow('upgraded', { activeKeyRank: 7 }) },
    entitlements: { upgraded: apiStarterEntitlement() },
  }, async () => {
    assert.equal((await handler(makeBootstrapRequest({ 'X-WorldMonitor-Key': DESKTOP_KEY }))).status, 200);
  });
});

test('AE7 (bootstrap): an API-plan owner\'s desktop key keeps Pro bootstrap access under the catalog ceiling', async () => {
  await withDesktopBootstrapAuth({
    keys: { [DESKTOP_KEY]: desktopRow('upgraded') },
    entitlements: { upgraded: apiStarterEntitlement() },
  }, async ({ redis }) => {
    const resp = await handler(makeBootstrapRequest({ 'X-WorldMonitor-Key': DESKTOP_KEY }));
    assert.equal(resp.status, 200, await resp.clone().text());
    assert.equal(redis.get(desktopDayKey('upgraded')), '1');
  });
});

test('desktop key (bootstrap): a free owner is denied with the Pro-required 403', async () => {
  await withDesktopBootstrapAuth({
    keys: { [DESKTOP_KEY]: desktopRow('free_owner') },
    entitlements: { free_owner: { planKey: 'free', validUntil: 0, features: { tier: 0, apiAccess: false, desktopKeyAccess: false } } },
  }, async () => {
    const resp = await handler(makeBootstrapRequest({ 'X-WorldMonitor-Key': DESKTOP_KEY }));
    assert.equal(resp.status, 403);
    assert.equal((await resp.json()).error, 'Pro subscription required');
  });
});

test('desktop key (bootstrap): an entitlement outage is the retryable 503', async () => {
  await withDesktopBootstrapAuth({
    keys: { [DESKTOP_KEY]: desktopRow('pro_owner') },
    entitlements: { pro_owner: { __status: 503 } },
  }, async () => {
    const resp = await handler(makeBootstrapRequest({ 'X-WorldMonitor-Key': DESKTOP_KEY }));
    assert.equal(resp.status, 503);
    assert.equal(resp.headers.get('retry-after'), '5');
    assert.equal((await resp.json()).code, 'entitlement_verification_unavailable');
  });
});

test('bootstrap batch read splits keys into 100-key raw MGETs and maps values across the chunk boundary', async () => {
  const { __getCachedJsonBatchForTests } = await import('./bootstrap.js');
  const originalFetch = globalThis.fetch;
  const oldUrl = process.env.UPSTASH_REDIS_REST_URL;
  const oldToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  process.env.UPSTASH_REDIS_REST_URL = 'https://upstash.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'redis-token';
  const keys = Array.from({ length: 105 }, (_, i) => `seed:key:${i}`);
  let pipelines = [];
  let shortChunk = false;
  globalThis.fetch = async (_input, init) => {
    const commands = JSON.parse(String(init?.body || '[]'));
    pipelines.push(commands);
    return new Response(JSON.stringify(commands.map((cmd, idx) => ({
      result: cmd.slice(1, shortChunk && idx === 1 ? -1 : undefined).map((key) => JSON.stringify({ key })),
    }))), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const values = await __getCachedJsonBatchForTests(keys);
    assert.equal(pipelines.length, 1);
    assert.deepEqual(pipelines[0].map((cmd) => [cmd[0], cmd.length - 1]), [['MGET', 100], ['MGET', 5]]);
    assert.equal(pipelines[0][1][1], 'seed:key:100', 'bootstrap reads unprefixed keys');
    assert.equal(values.size, 105);
    assert.deepEqual(values.get('seed:key:99'), { key: 'seed:key:99' });
    assert.deepEqual(values.get('seed:key:100'), { key: 'seed:key:100' });

    shortChunk = true;
    pipelines = [];
    await assert.rejects(__getCachedJsonBatchForTests(keys), /pipeline command failed/,
      'a chunk whose result count does not match its keys fails the read instead of shifting values');
  } finally {
    globalThis.fetch = originalFetch;
    if (oldUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL; else process.env.UPSTASH_REDIS_REST_URL = oldUrl;
    if (oldToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN; else process.env.UPSTASH_REDIS_REST_TOKEN = oldToken;
  }
});
