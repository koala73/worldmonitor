// Signed-in standalone routes charge a per-user budget after the local JWT
// check and before any other outbound call: the Clerk plan lookup, Convex,
// or a Redis read. The token here has no `plan` claim, so a route that
// resolved the plan first would call Clerk before the limiter.
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

const ISSUER = 'https://clerk.test';
const REDIS = 'https://redis.test';
const ORIGIN = 'https://worldmonitor.app';
const ENV = {
  CLERK_JWT_ISSUER_DOMAIN: ISSUER,
  UPSTASH_REDIS_REST_URL: REDIS,
  UPSTASH_REDIS_REST_TOKEN: 'tok',
  BRIEF_URL_SIGNING_SECRET: 'brief-secret',
  BRIEF_SHARE_SECRET: 'share-secret',
  CONVEX_SITE_URL: 'https://convex.test',
  CONVEX_SERVER_SHARED_SECRET: 'convex-secret',
  CLERK_SECRET_KEY: 'sk_test_admission',
  CONVEX_TENANT_RELAY_SECRET: 'relay-secret',
};
const saved = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
Object.assign(process.env, ENV);

const { __resetJwksForTests } = await import('../server/auth-session.ts');
// @ts-expect-error — JS module, no declaration file
const { __resetRateLimitForTest } = await import('../api/_rate-limit.js');

const ROUTES = [
  { file: 'me/entitlement', scope: 'me-entitlement', method: 'GET' },
  { file: 'me/ensure-user', scope: 'me-ensure-user', method: 'POST', body: { localeTag: 'en-US', localePrimary: 'en' } },
  { file: 'referral/me', scope: 'referral-me', method: 'GET' },
  { file: 'latest-brief', scope: 'latest-brief', method: 'GET' },
  { file: 'brief/share-url', scope: 'brief-share-url', method: 'POST', body: {} },
  { file: 'invalidate-user-api-key-cache', scope: 'invalidate-user-api-key-cache', method: 'POST', body: { keyHash: 'a'.repeat(64) } },
  { file: 'user/mcp-quota', scope: 'mcp-quota', method: 'GET' },
  { file: 'user/mcp-revoke', scope: 'mcp-revoke', method: 'POST', body: { tokenId: 'tok_1' } },
  { file: 'internal/mcp-grant-context', scope: 'mcp-grant-context', method: 'GET', query: '?nonce=n1', failClosed: true },
];

const originalFetch = globalThis.fetch;
let signingKey: CryptoKey;
let userCount = 0;
let userId = '';
let jwk: Record<string, unknown> = {};
let limiterMode: 'allow' | 'deny' | 'outage' = 'allow';
let limiterBodies: string[] = [];
let backend: string[] = [];

before(async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  signingKey = privateKey;
  jwk = { ...(await exportJWK(publicKey)), alg: 'RS256', kid: 'k1', use: 'sig' };
});

beforeEach(() => {
  __resetJwksForTests();
  __resetRateLimitForTest();
  limiterMode = 'allow';
  limiterBodies = [];
  backend = [];
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === `${ISSUER}/.well-known/jwks.json`) return Response.json({ keys: [jwk] });
    const body = typeof init?.body === 'string' ? init.body : '';
    if (url.startsWith(REDIS) && body.includes('"rl:')) {
      limiterBodies.push(body);
      if (limiterMode === 'outage') throw new Error('limiter unavailable');
      // Sliding-window reply is [remainingTokens, effectiveLimit]; success = remaining >= 0.
      const result = limiterMode === 'deny' ? [-1, 20] : [19, 20];
      const parsed = JSON.parse(body);
      return Array.isArray(parsed[0]) ? Response.json(parsed.map(() => ({ result }))) : Response.json({ result });
    }
    backend.push(url);
    return Response.json({ result: null });
  };
});

after(() => {
  globalThis.fetch = originalFetch;
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

// A fresh user per call, because the Clerk plan answer is cached per user.
async function call(route: (typeof ROUTES)[number], rawBody?: string): Promise<Response> {
  userId = `user_${++userCount}`;
  const jwt = await new SignJWT({})
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(ISSUER)
    .setSubject(userId)
    .setAudience('convex')
    .setExpirationTime('5m')
    .sign(signingKey);
  const { default: handler } = await import(`../api/${route.file}.ts`);
  const req = new Request(`${ORIGIN}/api/${route.file}${route.query ?? ''}`, {
    method: route.method,
    headers: { authorization: `Bearer ${jwt}`, origin: ORIGIN, 'content-type': 'application/json' },
    ...(route.body ? { body: rawBody ?? JSON.stringify(route.body) } : {}),
  });
  return handler(req, { waitUntil() {} });
}

for (const route of ROUTES) {
  describe(`api/${route.file}`, () => {
    it('charges its own per-user scope', async () => {
      const response = await call(route);
      assert.notEqual(response.status, 429);
      assert.ok(backend.length > 0, 'an admitted caller reaches the route\'s Clerk, Convex or Redis work');
      assert.ok(limiterBodies.some((b) => b.includes(`rl:${route.scope}`) && b.includes(`user:${userId}`)), limiterBodies.join('\n'));
    });

    it('a caller over the budget gets a 429 and no Clerk, Convex or Redis call runs', async () => {
      limiterMode = 'deny';
      const response = await call(route);
      assert.equal(response.status, 429);
      assert.ok(response.headers.get('Retry-After'));
      assert.deepEqual(backend, []);
    });

    if (route.failClosed) {
      it('a limiter outage fails closed before any backend call', async () => {
        limiterMode = 'outage';
        const response = await call(route);
        assert.equal(response.status, 503);
        assert.deepEqual(backend, []);
      });
    } else {
      it('a limiter outage lets the caller through', async () => {
        limiterMode = 'outage';
        const response = await call(route);
        assert.notEqual(response.status, 429);
        assert.equal(response.headers.get('X-RateLimit-Mode'), null);
        assert.ok(backend.length > 0, 'a fail-open outage still reaches the route\'s work');
      });
    }
  });
}

describe('api/me/entitlement plan hint', () => {
  const route = ROUTES.find((r) => r.file === 'me/entitlement')!;
  const monthly = { planKey: 'pro_monthly', features: { tier: 1 }, validUntil: Date.now() + 60_000 };

  for (const hint of [undefined, 0, monthly.validUntil]) {
    it(`refreshes only unclassified Monthly cache rows (hint ${hint})`, async () => {
      const fetchRoute = globalThis.fetch;
      let reads = 0;
      let cacheReads = 0;
      globalThis.fetch = async (input, init) => {
        const url = String(input);
        if (url === `https://api.clerk.com/v1/users/${userId}`) {
          return Response.json({ public_metadata: { plan: 'pro' } });
        }
        if (url.startsWith(`${REDIS}/get/entitlements`)) {
          cacheReads++;
          return Response.json({ result: JSON.stringify({
            ...monthly, monthlySubscriptionUntil: hint,
            features: { tier: 1, embedAccess: false, mcpAccess: false, planLimits: { dashboardAiCallsPerDay: 10 } },
          }) });
        }
        if (url === `${ENV.CONVEX_SITE_URL}/api/internal-entitlements`) {
          reads++;
          return Response.json({ ...monthly, monthlySubscriptionUntil: monthly.validUntil });
        }
        return fetchRoute(input, init);
      };
      const response = await call(route);
      assert.deepEqual(await response.json(), hint === 0 ? { isPro: true } : { isPro: true, planKey: 'pro_monthly' });
      assert.ok(cacheReads > 0);
      assert.equal(reads, hint === undefined ? 1 : 0);
    });
  }

  it('verifies Annual despite a cached lapse and a free Clerk role', async () => {
    const fetchRoute = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url === `https://api.clerk.com/v1/users/${userId}`) return Response.json({ public_metadata: { plan: 'free' } });
      if (url.startsWith(`${REDIS}/get/entitlements`)) {
        return Response.json({ result: JSON.stringify({
          ...monthly, validUntil: 0, billingStatus: 'subscription_lapsed', features: { tier: 0, embedAccess: false },
        }) });
      }
      if (url === `${ENV.CONVEX_SITE_URL}/api/internal-entitlements`) return Response.json({ ...monthly, planKey: 'pro_annual' });
      return fetchRoute(input, init);
    };
    const response = await call({ ...route, query: '?verify=annual' });
    assert.deepEqual(await response.json(), { isPro: true, planKey: 'pro_annual' });
  });

  it('reads Convex once without calling Clerk when Convex already grants Pro', async () => {
    const fetchRoute = globalThis.fetch;
    let clerkCalls = 0;
    let convexCalls = 0;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url === `https://api.clerk.com/v1/users/${userId}`) {
        clerkCalls++;
        return Response.json({ public_metadata: { plan: 'pro' } });
      }
      if (url === `${ENV.CONVEX_SITE_URL}/api/internal-entitlements`) {
        convexCalls++;
        return Response.json({ ...monthly, planKey: 'pro_annual' });
      }
      return fetchRoute(input, init);
    };
    const response = await call({ ...route, query: '?verify=annual' });
    assert.deepEqual(await response.json(), { isPro: true, planKey: 'pro_annual' });
    assert.equal(convexCalls, 1);
    assert.equal(clerkCalls, 0);
    assert.ok(limiterBodies.some((b) => b.includes('rl:me-entitlement-verify-annual')));
    assert.ok(!backend.some(url => url.includes('entitlements')));
  });

  it('bounds ?verify=annual with a stricter fail-closed rate limit', async () => {
    limiterMode = 'outage';
    const outageResp = await call({ ...route, query: '?verify=annual' });
    assert.equal(outageResp.status, 503);
    assert.deepEqual(backend, []);

    limiterMode = 'deny';
    const denyResp = await call({ ...route, query: '?verify=annual' });
    assert.equal(denyResp.status, 429);
    assert.deepEqual(backend, []);
  });

  for (const [name, clerkPro, entitlement, expected] of [
    ['pass only', false, monthly, { isPro: true }],
    ['ended subscription', false, { ...monthly, monthlySubscriptionUntil: 1 }, { isPro: true }],
    ['monthly', false, { ...monthly, monthlySubscriptionUntil: monthly.validUntil }, { isPro: true, planKey: 'pro_monthly' }],
    ['annual', false, { ...monthly, planKey: 'pro_annual' }, { isPro: true, planKey: 'pro_annual' }],
    ['free', false, null, { isPro: false }],
    ['Clerk only', true, null, { isPro: true }],
    ['expired (Clerk fallback)', true, { ...monthly, validUntil: 1 }, { isPro: true }],
    ['paused (Clerk fallback)', true, { ...monthly, billingStatus: 'payment_failed' }, { isPro: true }],
    ['lapsed (Clerk fallback)', true, { ...monthly, billingStatus: 'subscription_lapsed' }, { isPro: true }],
    ['unverified (Clerk fallback)', true, { ...monthly, verificationUnavailable: true }, { isPro: true }],
    ['expired (no Clerk Pro)', false, { ...monthly, planKey: 'pro_annual', validUntil: 1 }, { isPro: false }],
    ['paused (no Clerk Pro)', false, { ...monthly, planKey: 'pro_annual', billingStatus: 'payment_failed' }, { isPro: false }],
    ['lapsed (no Clerk Pro)', false, { ...monthly, planKey: 'pro_annual', billingStatus: 'subscription_lapsed' }, { isPro: false }],
    ['unverified (no Clerk Pro)', false, { ...monthly, planKey: 'pro_annual', verificationUnavailable: true }, { isPro: false }],
    ['enterprise', false, { ...monthly, planKey: 'enterprise' }, { isPro: true }],
    ['contract member', false, { ...monthly, account: { id: 'private' } }, { isPro: true }],
    ['unpaid tier', true, { ...monthly, features: { tier: 0 } }, { isPro: true }],
  ] as const) {
    it(name, async () => {
      const fetchRoute = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        if (String(input) === `https://api.clerk.com/v1/users/${userId}`) {
          return Response.json({ public_metadata: { plan: clerkPro ? 'pro' : 'free' } });
        }
        if (String(input) === `${ENV.CONVEX_SITE_URL}/api/internal-entitlements`) {
          return Response.json(JSON.parse(String(init?.body)).userId === userId ? entitlement : null);
        }
        return fetchRoute(input, init);
      };
      const response = await call(route);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), expected);
    });
  }
});

describe('api/invalidate-user-api-key-cache body validation', () => {
  const route = ROUTES.find((r) => r.file === 'invalidate-user-api-key-cache')!;

  for (const rawBody of ['null', '["' + 'a'.repeat(64) + '"]', '42']) {
    it(`answers 422 for the non-object JSON body ${rawBody.slice(0, 8)}`, async () => {
      const response = await call(route, rawBody);
      assert.equal(response.status, 422);
      assert.deepEqual(await response.json(), { error: 'Invalid JSON body' });
      assert.ok(!backend.some((url) => url.startsWith(ENV.CONVEX_SITE_URL)), 'no ownership lookup for an invalid body');
    });
  }
});
