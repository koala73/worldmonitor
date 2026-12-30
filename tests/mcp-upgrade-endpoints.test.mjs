/**
 * Unit & handler contract tests for `/api/internal/mcp-upgrade-context` and
 * `/api/internal/mcp-upgrade-checkout` + `api/internal/_mcp-oauth-nonce.ts`.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  mcpUpgradeContextHandler,
  upgradeContextRateLimitOptions,
} from '../api/internal/mcp-upgrade-context.ts';
import { mcpUpgradeCheckoutHandler } from '../api/internal/mcp-upgrade-checkout.ts';
import { isChatGptOAuthGrant } from '../api/internal/_mcp-oauth-nonce.ts';
import { OAUTH_BIND_COOKIE, hashOAuthBindValue } from '../api/oauth/_browser-binding.js';
import {
  MCP_FREE_UPGRADE_RETURN_URL,
  MCP_UPGRADE_WEB_ATTRIBUTION_SOURCE,
  mcpEligibleUserKey,
} from '../shared/mcp-attribution.ts';
import mcpOffers from '../shared/mcp-offer-plans.generated.json' with { type: 'json' };

const OFFER = mcpOffers.plans.find((p) => p.planKey === 'pro_monthly_mcp');
const USER_ID = 'user_mcp_upgrade_test';
const BIND_SECRET = 'A'.repeat(43);
const BIND_HASH = await hashOAuthBindValue(BIND_SECRET);
const originalEnv = { ...process.env };

beforeEach(() => {
  process.env.CONVEX_SITE_URL = 'https://convex.example.site';
  process.env.CONVEX_SERVER_SHARED_SECRET = 'server-secret';
  process.env.CONVEX_TENANT_RELAY_SECRET = 'relay-secret';
});

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
});

const FREE_ENT = {
  planKey: 'free',
  features: { tier: 0, mcpAccess: false, apiAccess: false, apiRateLimit: 0, maxDashboards: 3, prioritySupport: false, exportFormats: ['csv'] },
  validUntil: Date.now() + 86_400_000,
};

function makeContextDeps(overrides = {}) {
  const redis = new Map(overrides.redisEntries ?? []);
  const evicted = [];
  const funnelEvents = [];
  const deps = {
    resolveSession: async () => ({ userId: USER_ID, orgId: null, role: 'free', sessionId: 'sess_1' }),
    rateLimit: async () => null,
    getEntitlements: async () => FREE_ENT,
    evictEntitlementCache: async (uid) => { evicted.push(uid); },
    redisGet: async (key) => redis.get(key) ?? null,
    queryMcpGrantStatus: async () => ({ ok: true, hasNonChatGptMcpGrant: false }),
    now: () => Date.now(),
    backendConfigured: () => true,
    emitFunnelEvent: (ev) => { funnelEvents.push(ev); },
    ...overrides,
  };
  return { deps, evicted, funnelEvents };
}

function makeCheckoutDeps(overrides = {}) {
  const redis = new Map(overrides.redisEntries ?? []);
  const relayCalls = [];
  const checkoutEvents = [];
  const deps = {
    validateBearerToken: async () => ({
      valid: true,
      userId: USER_ID,
      sessionId: 'sess_1',
      email: 'alice@example.com',
      name: 'Alice',
    }),
    verifySessionActive: async () => 'active',
    checkRateLimit: async () => null,
    getEntitlements: async () => FREE_ENT,
    redisGet: async (key) => redis.get(key) ?? null,
    queryMcpGrantStatus: async () => ({ ok: true, hasNonChatGptMcpGrant: false }),
    fetch: async (url, init) => {
      relayCalls.push({ url: String(url), init });
      return Response.json({ checkout_url: 'https://checkout.dodopayments.com/session/cks_mcp' });
    },
    peekIdempotency: async () => ({ kind: 'disabled' }),
    beginIdempotency: async () => ({ kind: 'disabled' }),
    completeIdempotency: async (_handle, res) => res,
    emitCheckoutEvent: (ev) => { checkoutEvents.push(ev); },
    now: () => Date.now(),
    backendConfigured: () => true,
    ...overrides,
  };
  return { deps, relayCalls, checkoutEvents };
}

describe('isChatGptOAuthGrant', () => {
  it('detects ChatGPT by redirect host, CIMD client_id, and client_name while excluding Codex', () => {
    assert.equal(isChatGptOAuthGrant({ redirectHost: 'chatgpt.com' }), true);
    assert.equal(isChatGptOAuthGrant({ redirectHost: 'chat.openai.com' }), true);
    assert.equal(isChatGptOAuthGrant({ clientId: 'https://chatgpt.com/oauth/client.json' }), true);
    assert.equal(isChatGptOAuthGrant({ clientName: 'ChatGPT' }), true);
    assert.equal(isChatGptOAuthGrant({ redirectHost: 'localhost', clientName: 'OpenAI Codex CLI' }), false);
    assert.equal(isChatGptOAuthGrant({ redirectHost: 'claude.ai', clientName: 'Claude' }), false);
  });
});

describe('GET /api/internal/mcp-upgrade-context', () => {
  it('enforces GET, auth, strict same-origin no-store headers, and tighter ?fresh=1 rate policy', async () => {
    const { deps } = makeContextDeps();
    const post = await mcpUpgradeContextHandler(new Request('https://www.worldmonitor.app/api/internal/mcp-upgrade-context', { method: 'POST' }), deps);
    assert.equal(post.status, 405);
    assert.equal(post.headers.get('Access-Control-Allow-Origin'), null);
    assert.equal(post.headers.get('Cache-Control'), 'no-store');

    const unauth = await mcpUpgradeContextHandler(
      new Request('https://www.worldmonitor.app/api/internal/mcp-upgrade-context'),
      makeContextDeps({ resolveSession: async () => null }).deps,
    );
    assert.equal(unauth.status, 401);

    const normalPolicy = upgradeContextRateLimitOptions('user', USER_ID, false);
    const freshPolicy = upgradeContextRateLimitOptions('user', USER_ID, true);
    assert.equal(normalPolicy.failClosed, true);
    assert.equal(freshPolicy.failClosed, true);
    assert.ok(freshPolicy.limit < normalPolicy.limit);
  });

  it('admits free non-ChatGPT users via Redis eligible marker, Convex grant status, or bound OAuth nonce', async () => {
    // 1. Redis marker
    const r1 = makeContextDeps({ redisEntries: [[mcpEligibleUserKey(USER_ID), '1']] });
    const res1 = await mcpUpgradeContextHandler(
      new Request('https://www.worldmonitor.app/api/internal/mcp-upgrade-context?utm_content=refusal'),
      r1.deps,
    );
    assert.equal(res1.status, 200);
    assert.equal(res1.headers.get('Access-Control-Allow-Origin'), null);
    const body1 = await res1.json();
    assert.equal(body1.status, 'eligible');
    assert.equal(body1.proof, 'redis_marker');
    assert.equal(body1.offer.planKey, 'pro_monthly_mcp');
    assert.equal(body1.offer.priceFormatted, (OFFER.priceCents / 100).toFixed(2));
    assert.equal(body1.offer.standardPriceCents, 3999);
    assert.equal(body1.offer.standardPriceFormatted, '39.99');
    assert.equal(body1.offer.savingsPercent, Math.round((1 - OFFER.priceCents / 3999) * 100));
    assert.equal(r1.funnelEvents[0].verdict, 'eligible');
    assert.equal(r1.funnelEvents[0].surface, 'refusal');

    // 2. Convex /relay/mcp-grant-status
    const r2 = makeContextDeps({ queryMcpGrantStatus: async () => ({ ok: true, hasNonChatGptMcpGrant: true }) });
    const res2 = await mcpUpgradeContextHandler(
      new Request('https://www.worldmonitor.app/api/internal/mcp-upgrade-context?utm_content=allowance'),
      r2.deps,
    );
    const body2 = await res2.json();
    assert.equal(body2.status, 'eligible');
    assert.equal(body2.proof, 'mcp_grant');

    // 3. Bound non-ChatGPT OAuth nonce (pre-Authorize /mcp-grant click)
    const nonce = 'nonce_valid_claude_12345';
    const r3 = makeContextDeps({
      redisEntries: [
        [`oauth:nonce:${nonce}`, { client_id: 'cid_claude', redirect_uri: 'https://claude.ai/api/mcp/auth_callback', bind_hash: BIND_HASH }],
        ['oauth:client:cid_claude', { client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }],
      ],
    });
    const res3 = await mcpUpgradeContextHandler(
      new Request(`https://www.worldmonitor.app/api/internal/mcp-upgrade-context?nonce=${nonce}&utm_content=mcp-grant`, {
        headers: { Cookie: `${OAUTH_BIND_COOKIE}=${BIND_SECRET}` },
      }),
      r3.deps,
    );
    const body3 = await res3.json();
    assert.equal(body3.status, 'eligible');
    assert.equal(body3.proof, 'oauth_nonce');
    assert.equal(body3.nonceLive, true);
    assert.equal(body3.nonceReturnUrl, `https://worldmonitor.app/mcp-grant?nonce=${nonce}`);
    assert.equal(body3.clientName, 'Claude');
  });

  it('rejects non-MCP web visitors, spoofed nonces, hijacked nonces, and ChatGPT nonces', async () => {
    // Non-MCP visitor (AE4)
    const { deps } = makeContextDeps();
    const noMcp = await (await mcpUpgradeContextHandler(
      new Request('https://www.worldmonitor.app/api/internal/mcp-upgrade-context'),
      deps,
    )).json();
    assert.equal(noMcp.status, 'ineligible_no_mcp_connection');
    assert.equal(noMcp.offer, undefined);

    // Spoofed nonce (wrong browser binding cookie)
    const nonce = 'nonce_spoofed_12345';
    const spoofed = makeContextDeps({
      redisEntries: [
        [`oauth:nonce:${nonce}`, { client_id: 'cid_claude', redirect_uri: 'https://claude.ai/api/mcp/auth_callback', bind_hash: BIND_HASH }],
        ['oauth:client:cid_claude', { client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }],
      ],
    });
    const spoofedBody = await (await mcpUpgradeContextHandler(
      new Request(`https://www.worldmonitor.app/api/internal/mcp-upgrade-context?nonce=${nonce}`, {
        headers: { Cookie: `${OAUTH_BIND_COOKIE}=${'B'.repeat(43)}` },
      }),
      spoofed.deps,
    )).json();
    assert.equal(spoofedBody.status, 'ineligible_no_mcp_connection');

    // ChatGPT OAuth nonce -> ineligible_chatgpt
    const cgNonce = 'nonce_chatgpt_12345';
    const cg = makeContextDeps({
      redisEntries: [
        [mcpEligibleUserKey(USER_ID), '1'],
        [`oauth:nonce:${cgNonce}`, { client_id: 'cid_cg', redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect', bind_hash: BIND_HASH }],
        ['oauth:client:cid_cg', { client_name: 'ChatGPT', redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'] }],
      ],
    });
    const cgBody = await (await mcpUpgradeContextHandler(
      new Request(`https://www.worldmonitor.app/api/internal/mcp-upgrade-context?nonce=${cgNonce}`, {
        headers: { Cookie: `${OAUTH_BIND_COOKIE}=${BIND_SECRET}` },
      }),
      cg.deps,
    )).json();
    assert.equal(cgBody.status, 'ineligible_chatgpt');

    // CIMD client with non-allowlisted custom redirect URI matches mint's `!clientData.cimd` exemption
    const cimdNonce = 'nonce_cimd_client_12345';
    const cimdClientId = 'https://cursor.com/oauth/mcp-client.json';
    const cimdRedirect = 'cursor://anysphere.cursor-retrieval/oauth/callback';
    const cimd = makeContextDeps({
      redisEntries: [
        [`oauth:nonce:${cimdNonce}`, { client_id: cimdClientId, redirect_uri: cimdRedirect, bind_hash: BIND_HASH }],
        [`oauth:cimd:${cimdClientId}`, { client_id: cimdClientId, client_name: 'Cursor', redirect_uris: [cimdRedirect], cimd: true }],
      ],
    });
    const cimdBody = await (await mcpUpgradeContextHandler(
      new Request(`https://www.worldmonitor.app/api/internal/mcp-upgrade-context?nonce=${cimdNonce}`, {
        headers: { Cookie: `${OAUTH_BIND_COOKIE}=${BIND_SECRET}` },
      }),
      cimd.deps,
    )).json();
    assert.equal(cimdBody.status, 'eligible');
    assert.equal(cimdBody.proof, 'oauth_nonce');
    assert.equal(cimdBody.clientName, 'Cursor');

    // Non-CIMD client with non-allowlisted redirect URI is still rejected
    const badDcrNonce = 'nonce_bad_dcr_12345';
    const badDcr = makeContextDeps({
      redisEntries: [
        [`oauth:nonce:${badDcrNonce}`, { client_id: 'cid_evil', redirect_uri: 'https://evil.example/callback', bind_hash: BIND_HASH }],
        ['oauth:client:cid_evil', { client_name: 'Evil DCR', redirect_uris: ['https://evil.example/callback'] }],
      ],
    });
    const badDcrBody = await (await mcpUpgradeContextHandler(
      new Request(`https://www.worldmonitor.app/api/internal/mcp-upgrade-context?nonce=${badDcrNonce}`, {
        headers: { Cookie: `${OAUTH_BIND_COOKIE}=${BIND_SECRET}` },
      }),
      badDcr.deps,
    )).json();
    assert.equal(badDcrBody.status, 'ineligible_no_mcp_connection');
  });

  it('blocks paid tiers, payment_failed, and billing_verification, and evicts Redis cache on ?fresh=1 activation', async () => {
    for (const planKey of ['pro_monthly', 'pro_business_monthly', 'api_starter', 'pro_pass_30d']) {
      const ctx = makeContextDeps({
        getEntitlements: async () => ({
          planKey,
          features: { tier: planKey === 'api_starter' ? 2 : 1, mcpAccess: true, apiAccess: planKey === 'api_starter' },
          validUntil: Date.now() + 86_400_000,
        }),
      });
      const res = await mcpUpgradeContextHandler(
        new Request('https://www.worldmonitor.app/api/internal/mcp-upgrade-context?fresh=1'),
        ctx.deps,
      );
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.status, 'already_active', planKey);
      assert.equal(body.planKey, planKey);
      assert.deepEqual(ctx.evicted, [USER_ID], `${planKey} ?fresh=1 must evict entitlement cache`);
    }

    const paused = await (await mcpUpgradeContextHandler(
      new Request('https://www.worldmonitor.app/api/internal/mcp-upgrade-context'),
      makeContextDeps({
        getEntitlements: async () => ({
          planKey: 'pro_monthly',
          features: { tier: 0, mcpAccess: false },
          validUntil: 0,
          billingStatus: 'payment_failed',
        }),
      }).deps,
    )).json();
    assert.equal(paused.status, 'payment_failed');
    assert.match(paused.billingPortalUrl, /billing=portal/);

    const verifying = await mcpUpgradeContextHandler(
      new Request('https://www.worldmonitor.app/api/internal/mcp-upgrade-context'),
      makeContextDeps({
        getEntitlements: async () => ({
          planKey: 'pro_monthly',
          features: { tier: 0, mcpAccess: false },
          validUntil: 0,
          billingStatus: 'renewal_verification_pending',
          retryAfterSeconds: 7,
        }),
      }).deps,
    );
    assert.equal(verifying.status, 503);
    assert.equal(verifying.headers.get('Retry-After'), '7');
    assert.equal(verifying.headers.get('X-Billing-Verification'), 'renewal_verification_pending');
  });

  it('oauth_nonce proof never writes the durable marker; a marker from an approved grant carries eligibility to another browser', async () => {
    const nonce = 'nonce_cross_browser_12345';
    const redis = new Map([
      [`oauth:nonce:${nonce}`, { client_id: 'client_claude', redirect_uri: 'https://claude.ai/api/mcp/auth_callback', bind_hash: BIND_HASH }],
      ['oauth:client:client_claude', { client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }],
    ]);
    const writes = [];
    const deps = makeContextDeps({
      redisGet: async (k) => redis.get(k) ?? null,
      // Any marker write from this handler would be a regression: viewing
      // /mcp-upgrade with a nonce is not an approved connection.
      markMcpEligibleUser: async (uid) => { writes.push(uid); },
    }).deps;

    // Browser 1 (with the OAuth binding cookie) proves eligibility via the nonce only.
    const res1 = await mcpUpgradeContextHandler(
      new Request(`https://www.worldmonitor.app/api/internal/mcp-upgrade-context?nonce=${nonce}&utm_content=mcp-grant`, {
        headers: { Cookie: `${OAUTH_BIND_COOKIE}=${BIND_SECRET}` },
      }),
      deps,
    );
    assert.equal(res1.status, 200);
    const body1 = await res1.json();
    assert.equal(body1.status, 'eligible');
    assert.equal(body1.proof, 'oauth_nonce');
    assert.deepEqual(writes, []);
    assert.equal(redis.has(mcpEligibleUserKey(USER_ID)), false);

    // Browser 2 before any approval: no cookie, no marker -> not eligible.
    const res2 = await mcpUpgradeContextHandler(
      new Request(`https://www.worldmonitor.app/api/internal/mcp-upgrade-context?nonce=${nonce}&utm_content=mcp-grant`),
      deps,
    );
    assert.equal((await res2.json()).status, 'ineligible_no_mcp_connection');

    // The grant mint writes the marker on approval; browser 2 then passes via redis_marker.
    redis.set(mcpEligibleUserKey(USER_ID), '1');
    const res3 = await mcpUpgradeContextHandler(
      new Request(`https://www.worldmonitor.app/api/internal/mcp-upgrade-context?nonce=${nonce}&utm_content=mcp-grant`),
      deps,
    );
    assert.equal(res3.status, 200);
    const body3 = await res3.json();
    assert.equal(body3.status, 'eligible');
    assert.equal(body3.proof, 'redis_marker');
  });
});

describe('POST /api/internal/mcp-upgrade-checkout', () => {
  it('creates checkout with server-hardcoded productId, checkoutChannel=mcp, attributionSource=mcp-upgrade-web, and static returnUrl', async () => {
    const { deps, relayCalls } = makeCheckoutDeps({
      redisEntries: [[mcpEligibleUserKey(USER_ID), '1']],
    });
    const res = await mcpUpgradeCheckoutHandler(
      new Request('https://www.worldmonitor.app/api/internal/mcp-upgrade-checkout', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer clerk-jwt',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ nonce: 'should-never-enter-return-url' }),
      }),
      deps,
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), null);
    const body = await res.json();
    assert.equal(body.checkout_url, 'https://checkout.dodopayments.com/session/cks_mcp');
    assert.equal(body.planKey, 'pro_monthly_mcp');
    assert.equal(relayCalls.length, 1);
    assert.equal(relayCalls[0].url, 'https://convex.example.site/relay/create-checkout');
    const sent = JSON.parse(relayCalls[0].init.body);
    assert.deepEqual(sent, {
      userId: USER_ID,
      email: 'alice@example.com',
      name: 'Alice',
      productId: OFFER.dodoProductId,
      returnUrl: MCP_FREE_UPGRADE_RETURN_URL,
      checkoutChannel: 'mcp',
      attributionSource: MCP_UPGRADE_WEB_ATTRIBUTION_SOURCE,
    });
    assert.equal(sent.returnUrl.includes('nonce='), false, 'never leak OAuth nonce to Dodo returnUrl');
  });

  it('forwards the bound OAuth client bucket instead of the browser-supplied client', async () => {
    const nonce = 'nonce_checkout_claude_12345';
    const callback = 'https://claude.ai/api/mcp/auth_callback';
    const { deps, relayCalls } = makeCheckoutDeps({
      redisEntries: [
        [`oauth:nonce:${nonce}`, { client_id: 'cid_claude', redirect_uri: callback, bind_hash: BIND_HASH }],
        ['oauth:client:cid_claude', { client_name: 'Claude', redirect_uris: [callback] }],
      ],
    });
    const response = await mcpUpgradeCheckoutHandler(new Request('https://www.worldmonitor.app/api/internal/mcp-upgrade-checkout', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer clerk-jwt',
        'Content-Type': 'application/json',
        Cookie: `${OAUTH_BIND_COOKIE}=${BIND_SECRET}`,
      },
      body: JSON.stringify({ nonce, mcpClientSource: 'chatgpt' }),
    }), deps);
    assert.equal(response.status, 200);
    assert.equal(JSON.parse(relayCalls[0].init.body).mcpClientSource, 'claude');
  });

  it('forwards Perplexity as a first-class bucket and preserves raw client names for other clients', async () => {
    const perplexityNonce = 'nonce_checkout_perplexity_12345';
    const perplexityCallback = 'https://www.perplexity.ai/rest/connections/oauth_callback';
    const perplexity = makeCheckoutDeps({
      redisEntries: [
        [`oauth:nonce:${perplexityNonce}`, { client_id: 'cid_pplx', redirect_uri: perplexityCallback, bind_hash: BIND_HASH }],
        ['oauth:client:cid_pplx', { client_name: 'Perplexity', redirect_uris: [perplexityCallback] }],
      ],
    });
    const rPplx = await mcpUpgradeCheckoutHandler(new Request('https://www.worldmonitor.app/api/internal/mcp-upgrade-checkout', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer clerk-jwt',
        'Content-Type': 'application/json',
        Cookie: `${OAUTH_BIND_COOKIE}=${BIND_SECRET}`,
      },
      body: JSON.stringify({ nonce: perplexityNonce }),
    }), perplexity.deps);
    assert.equal(rPplx.status, 200);
    const pplxBody = JSON.parse(perplexity.relayCalls[0].init.body);
    assert.equal(pplxBody.mcpClientSource, 'perplexity');
    assert.equal(pplxBody.mcpClientName, 'Perplexity');

    const hermesNonce = 'nonce_checkout_hermes_12345';
    const hermesCallback = 'http://127.0.0.1:4312/callback';
    const hermes = makeCheckoutDeps({
      redisEntries: [
        [`oauth:nonce:${hermesNonce}`, { client_id: 'cid_hermes', redirect_uri: hermesCallback, bind_hash: BIND_HASH }],
        ['oauth:client:cid_hermes', { client_name: 'Hermes Agent', redirect_uris: [hermesCallback] }],
      ],
    });
    const rHermes = await mcpUpgradeCheckoutHandler(new Request('https://www.worldmonitor.app/api/internal/mcp-upgrade-checkout', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer clerk-jwt',
        'Content-Type': 'application/json',
        Cookie: `${OAUTH_BIND_COOKIE}=${BIND_SECRET}`,
      },
      body: JSON.stringify({ nonce: hermesNonce, mcpClientName: 'Spoofed Client' }),
    }), hermes.deps);
    assert.equal(rHermes.status, 200);
    const hermesBody = JSON.parse(hermes.relayCalls[0].init.body);
    assert.equal(hermesBody.mcpClientSource, 'other');
    assert.equal(hermesBody.mcpClientName, 'Hermes Agent');
  });

  it('rejects inactive Clerk sessions, ineligible web users, paid users, and maps Convex 409/429/503 cleanly', async () => {
    // Inactive Clerk session -> 401
    const inactive = makeCheckoutDeps({ verifySessionActive: async () => 'inactive', redisEntries: [[mcpEligibleUserKey(USER_ID), '1']] });
    const rInactive = await mcpUpgradeCheckoutHandler(
      new Request('https://www.worldmonitor.app/api/internal/mcp-upgrade-checkout', {
        method: 'POST',
        headers: { Authorization: 'Bearer jwt' },
      }),
      inactive.deps,
    );
    assert.equal(rInactive.status, 401);
    assert.equal(inactive.relayCalls.length, 0);

    // Non-MCP visitor -> 403
    const noMcp = makeCheckoutDeps();
    const rNoMcp = await mcpUpgradeCheckoutHandler(
      new Request('https://www.worldmonitor.app/api/internal/mcp-upgrade-checkout', {
        method: 'POST',
        headers: { Authorization: 'Bearer jwt' },
      }),
      noMcp.deps,
    );
    assert.equal(rNoMcp.status, 403);
    assert.equal(noMcp.relayCalls.length, 0);

    // Convex 409 subscription-less active access
    const passBlocked = makeCheckoutDeps({
      redisEntries: [[mcpEligibleUserKey(USER_ID), '1']],
      fetch: async () => Response.json(
        { error: 'ACTIVE_SUBSCRIPTION_EXISTS', message: 'Paid pass active', subscription: null, entitlementPlanKey: 'pro_pass_30d', hasBillingPortal: false },
        { status: 409 },
      ),
    });
    const rBlocked = await mcpUpgradeCheckoutHandler(
      new Request('https://www.worldmonitor.app/api/internal/mcp-upgrade-checkout', {
        method: 'POST',
        headers: { Authorization: 'Bearer jwt' },
      }),
      passBlocked.deps,
    );
    assert.equal(rBlocked.status, 409);
    const blockedBody = await rBlocked.json();
    assert.equal(blockedBody.error, 'ACTIVE_SUBSCRIPTION_EXISTS');
    assert.equal(blockedBody.subscription, null);
    assert.equal(blockedBody.hasBillingPortal, false);

    // Convex 429 rate limit
    const rateLimited = makeCheckoutDeps({
      redisEntries: [[mcpEligibleUserKey(USER_ID), '1']],
      fetch: async () => Response.json({ error: 'CHECKOUT_RATE_LIMITED' }, { status: 429, headers: { 'Retry-After': '30' } }),
    });
    const r429 = await mcpUpgradeCheckoutHandler(
      new Request('https://www.worldmonitor.app/api/internal/mcp-upgrade-checkout', {
        method: 'POST',
        headers: { Authorization: 'Bearer jwt' },
      }),
      rateLimited.deps,
    );
    assert.equal(r429.status, 429);
    assert.equal(r429.headers.get('Retry-After'), '30');

    // Server-side paid-user rejection (never reaches Convex relay)
    const paidUser = makeCheckoutDeps({
      redisEntries: [[mcpEligibleUserKey(USER_ID), '1']],
      getEntitlements: async () => ({
        planKey: 'pro_monthly',
        features: { tier: 1, mcpAccess: true, apiAccess: false },
        validUntil: Date.now() + 86_400_000,
      }),
    });
    const rPaid = await mcpUpgradeCheckoutHandler(
      new Request('https://www.worldmonitor.app/api/internal/mcp-upgrade-checkout', {
        method: 'POST',
        headers: { Authorization: 'Bearer jwt' },
      }),
      paidUser.deps,
    );
    assert.equal(rPaid.status, 409);
    assert.equal((await rPaid.json()).error, 'ACTIVE_SUBSCRIPTION_EXISTS');
    assert.equal(paidUser.relayCalls.length, 0);

    // Server-side payment_failed rejection (returns billing portal URL without calling Convex relay)
    const failedPay = makeCheckoutDeps({
      redisEntries: [[mcpEligibleUserKey(USER_ID), '1']],
      getEntitlements: async () => ({
        planKey: 'pro_monthly',
        features: { tier: 0, mcpAccess: false },
        validUntil: 0,
        billingStatus: 'payment_failed',
      }),
    });
    const rFailedPay = await mcpUpgradeCheckoutHandler(
      new Request('https://www.worldmonitor.app/api/internal/mcp-upgrade-checkout', {
        method: 'POST',
        headers: { Authorization: 'Bearer jwt' },
      }),
      failedPay.deps,
    );
    assert.equal(rFailedPay.status, 409);
    const failedPayBody = await rFailedPay.json();
    assert.equal(failedPayBody.error, 'PAYMENT_FAILED');
    assert.match(failedPayBody.billingPortalUrl, /billing=portal/);
    assert.equal(failedPay.relayCalls.length, 0);
  });

  it('enforces Idempotency-Key replay, in-flight conflict, and completion storage', async () => {
    // 1. Replay short-circuits before rate limit and Convex relay
    let rateLimitCalled = 0;
    const replayed = makeCheckoutDeps({
      redisEntries: [[mcpEligibleUserKey(USER_ID), '1']],
      checkRateLimit: async () => { rateLimitCalled += 1; return null; },
      peekIdempotency: async (opts) => {
        assert.equal(opts.idempotencyKey, 'idem-replay-1');
        assert.equal(opts.scope, `user:${USER_ID}`);
        return {
          kind: 'replay',
          response: Response.json({ checkout_url: 'https://checkout.dodopayments.com/session/replayed', planKey: 'pro_monthly_mcp' }),
        };
      },
    });
    const rReplay = await mcpUpgradeCheckoutHandler(
      new Request('https://www.worldmonitor.app/api/internal/mcp-upgrade-checkout', {
        method: 'POST',
        headers: { Authorization: 'Bearer jwt', 'Idempotency-Key': 'idem-replay-1' },
      }),
      replayed.deps,
    );
    assert.equal(rReplay.status, 200);
    assert.equal((await rReplay.json()).checkout_url, 'https://checkout.dodopayments.com/session/replayed');
    assert.equal(rateLimitCalled, 0);
    assert.equal(replayed.relayCalls.length, 0);
    assert.equal(replayed.checkoutEvents.length, 1);
    assert.equal(replayed.checkoutEvents[0].reason, 'idempotent_replay');
    assert.equal(replayed.checkoutEvents[0].status, 200);

    // 2. In-flight conflict returns 409 without calling Convex relay
    const conflicted = makeCheckoutDeps({
      redisEntries: [[mcpEligibleUserKey(USER_ID), '1']],
      peekIdempotency: async () => ({ kind: 'miss' }),
      beginIdempotency: async () => ({
        kind: 'conflict',
        response: Response.json({ error: 'idempotency_conflict' }, { status: 409, headers: { 'Retry-After': '2' } }),
      }),
    });
    const rConflict = await mcpUpgradeCheckoutHandler(
      new Request('https://www.worldmonitor.app/api/internal/mcp-upgrade-checkout?utm_content=mcp-grant', {
        method: 'POST',
        headers: { Authorization: 'Bearer jwt', 'Idempotency-Key': 'idem-conflict-1' },
      }),
      conflicted.deps,
    );
    assert.equal(rConflict.status, 409);
    assert.equal((await rConflict.json()).error, 'idempotency_conflict');
    assert.equal(conflicted.relayCalls.length, 0);
    assert.equal(conflicted.checkoutEvents.length, 1);
    assert.equal(conflicted.checkoutEvents[0].reason, 'idempotency_conflict');
    assert.equal(conflicted.checkoutEvents[0].surface, 'mcp-grant');

    // 3. Normal idempotent creation calls completeIdempotency with the handle and response
    const completed = [];
    const created = makeCheckoutDeps({
      redisEntries: [[mcpEligibleUserKey(USER_ID), '1']],
      peekIdempotency: async () => ({ kind: 'miss' }),
      beginIdempotency: async () => ({ kind: 'proceed', key: 'idem-create-1' }),
      completeIdempotency: async (handle, res) => {
        completed.push({ handle, status: res.status });
        return res;
      },
    });
    const rCreated = await mcpUpgradeCheckoutHandler(
      new Request('https://www.worldmonitor.app/api/internal/mcp-upgrade-checkout', {
        method: 'POST',
        headers: { Authorization: 'Bearer jwt', 'Idempotency-Key': 'idem-create-1' },
      }),
      created.deps,
    );
    assert.equal(rCreated.status, 200);
    assert.equal(created.relayCalls.length, 1);
    assert.equal(completed.length, 1);
    assert.equal(completed[0].handle.key, 'idem-create-1');
    assert.equal(completed[0].status, 200);
  });

  it('emits structured checkout telemetry with sanitized surface across created, ineligible, blocked, rate-limited, and unavailable outcomes', async () => {
    // 1. Created (200) forwarding body.surface
    const ok = makeCheckoutDeps({ redisEntries: [[mcpEligibleUserKey(USER_ID), '1']] });
    const rOk = await mcpUpgradeCheckoutHandler(
      new Request('https://www.worldmonitor.app/api/internal/mcp-upgrade-checkout', {
        method: 'POST',
        headers: { Authorization: 'Bearer jwt', 'Content-Type': 'application/json' },
        body: JSON.stringify({ surface: 'mcp-grant' }),
      }),
      ok.deps,
    );
    assert.equal(rOk.status, 200);
    assert.deepEqual(ok.checkoutEvents, [{
      userId: USER_ID,
      status: 200,
      reason: 'mcp_upgrade_checkout_created',
      surface: 'mcp-grant',
      planKey: 'free',
      offerPlan: 'pro_monthly_mcp',
    }]);

    // 2. Ineligible (403) with unknown surface normalized to 'other'
    const inelig = makeCheckoutDeps();
    const rInelig = await mcpUpgradeCheckoutHandler(
      new Request('https://www.worldmonitor.app/api/internal/mcp-upgrade-checkout', {
        method: 'POST',
        headers: { Authorization: 'Bearer jwt', 'Content-Type': 'application/json' },
        body: JSON.stringify({ surface: 'untrusted-utm' }),
      }),
      inelig.deps,
    );
    assert.equal(rInelig.status, 403);
    assert.equal(inelig.checkoutEvents[0].reason, 'mcp_upgrade_checkout_ineligible');
    assert.equal(inelig.checkoutEvents[0].surface, 'other');

    // 3. Blocked (409) when already active
    const blocked = makeCheckoutDeps({
      redisEntries: [[mcpEligibleUserKey(USER_ID), '1']],
      getEntitlements: async () => ({
        planKey: 'pro_monthly',
        features: { tier: 1, mcpAccess: true, apiAccess: false },
        validUntil: Date.now() + 86_400_000,
      }),
    });
    const rBlocked = await mcpUpgradeCheckoutHandler(
      new Request('https://www.worldmonitor.app/api/internal/mcp-upgrade-checkout?utm_content=refusal', {
        method: 'POST',
        headers: { Authorization: 'Bearer jwt' },
      }),
      blocked.deps,
    );
    assert.equal(rBlocked.status, 409);
    assert.equal(blocked.checkoutEvents[0].reason, 'mcp_upgrade_checkout_blocked');
    assert.equal(blocked.checkoutEvents[0].surface, 'refusal');

    // 4. Rate-limited (429) preserves utm_content query surface before body parse
    const limited = makeCheckoutDeps({
      redisEntries: [[mcpEligibleUserKey(USER_ID), '1']],
      checkRateLimit: async () => Response.json({ error: 'RATE_LIMITED' }, { status: 429 }),
    });
    const rLimited = await mcpUpgradeCheckoutHandler(
      new Request('https://www.worldmonitor.app/api/internal/mcp-upgrade-checkout?utm_content=refusal', {
        method: 'POST',
        headers: { Authorization: 'Bearer jwt' },
      }),
      limited.deps,
    );
    assert.equal(rLimited.status, 429);
    assert.equal(limited.checkoutEvents[0].reason, 'mcp_upgrade_checkout_rate_limited');
    assert.equal(limited.checkoutEvents[0].surface, 'refusal');

    // 4b. Fail-closed rate limiter outage (503) maps to unavailable, not rate-limited
    const limiterOutage = makeCheckoutDeps({
      redisEntries: [[mcpEligibleUserKey(USER_ID), '1']],
      checkRateLimit: async () => Response.json({ error: 'SERVICE_UNAVAILABLE' }, { status: 503 }),
    });
    const rLimiterOutage = await mcpUpgradeCheckoutHandler(
      new Request('https://www.worldmonitor.app/api/internal/mcp-upgrade-checkout?utm_content=refusal', {
        method: 'POST',
        headers: { Authorization: 'Bearer jwt' },
      }),
      limiterOutage.deps,
    );
    assert.equal(rLimiterOutage.status, 503);
    assert.equal(limiterOutage.checkoutEvents[0].reason, 'mcp_upgrade_checkout_unavailable');
    assert.equal(limiterOutage.checkoutEvents[0].surface, 'refusal');

    // 5. Upstream unavailable (503)
    const unavail = makeCheckoutDeps({
      redisEntries: [[mcpEligibleUserKey(USER_ID), '1']],
      fetch: async () => Response.json({ error: 'BOOM' }, { status: 500 }),
    });
    const rUnavail = await mcpUpgradeCheckoutHandler(
      new Request('https://www.worldmonitor.app/api/internal/mcp-upgrade-checkout', {
        method: 'POST',
        headers: { Authorization: 'Bearer jwt' },
      }),
      unavail.deps,
    );
    assert.equal(rUnavail.status, 503);
    assert.equal(unavail.checkoutEvents[0].reason, 'mcp_upgrade_checkout_unavailable');
  });
});

describe('static /mcp-upgrade isolation & head-meta invariants', () => {
  it('static HTML and TS bundle source contain zero hardcoded $14.99, $39.99, 63%, or pro_monthly_mcp literals', () => {
    for (const relPath of ['../mcp-upgrade.html', '../src/mcp-upgrade-main.ts']) {
      const source = readFileSync(new URL(relPath, import.meta.url), 'utf8');
      assert.doesNotMatch(source, /\$14\.99|14\.99|\$39\.99|39\.99|63%|pro_monthly_mcp/i, `${relPath} must not hardcode MCP-only offer or savings anchor`);
    }
  });

  it('vite html-variant plugin preserves standalone <title> for mcp-grant.html and mcp-upgrade.html', () => {
    const viteConfig = readFileSync(new URL('../vite.config.ts', import.meta.url), 'utf8');
    const match = viteConfig.match(/const PAGES_WITH_OWN_HEAD_META = new Set\(\[([\s\S]*?)\]\);/);
    assert.ok(match, 'PAGES_WITH_OWN_HEAD_META must exist in vite.config.ts');
    assert.match(match[1], /'mcp-grant\.html'/);
    assert.match(match[1], /'mcp-upgrade\.html'/);
  });
});
