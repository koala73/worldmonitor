// Handler-level contract for the 7-day Pro Daily Brief trial branch of
// GET /api/latest-brief. tests/latest-brief-digest-trial.test.mts covers the
// checkActiveDigestTrial helper on its own; these cases drive the whole handler
// so a regression in how it maps the helper's answer (200 + trialEndsAt, 503,
// 403, billingDenial precedence) fails here.

import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

const UPSTASH = 'https://upstash.test';
const CONVEX = 'https://convex.test';
const ISSUER = 'https://clerk.test';
const KID = 'latest-brief-trial-key';
const ISSUE_SLOT = '2026-04-17-0800';

const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;

process.env.UPSTASH_REDIS_REST_URL = UPSTASH;
process.env.UPSTASH_REDIS_REST_TOKEN = 'upstash-token';
process.env.BRIEF_URL_SIGNING_SECRET = 'latest-brief-trial-signing-secret-0001';
process.env.CONVEX_SITE_URL = CONVEX;
process.env.CONVEX_SERVER_SHARED_SECRET = 'convex-shared-secret';
process.env.CLERK_SECRET_KEY = 'sk_test_latest_brief_trial';
process.env.CLERK_JWT_ISSUER_DOMAIN = ISSUER;
delete process.env.CONVEX_TENANT_RELAY_SECRET;
delete process.env.LOCAL_API_MODE;
delete process.env.VERCEL_ENV;

const { default: handler } = await import('../api/latest-brief.ts');
const { __resetJwksForTests } = await import('../server/auth-session.ts');
const { BRIEF_ENVELOPE_VERSION } = await import('../shared/brief-envelope.js');

function envelope() {
  return {
    version: BRIEF_ENVELOPE_VERSION,
    issuedAt: 1_700_000_000_000,
    data: {
      user: { name: 'Reader', tz: 'UTC' },
      issue: '17.04',
      date: '2026-04-17',
      dateLong: '17 April 2026',
      digest: {
        greeting: 'Good evening.',
        lead: 'Shipping resumed today.',
        numbers: { clusters: 10, multiSource: 2, surfaced: 1 },
        threads: [{ tag: 'Energy', teaser: 'Shipping resumes.' }],
        signals: ['Whether traffic holds.'],
      },
      stories: [{
        category: 'Energy',
        country: 'IR',
        threatLevel: 'high',
        headline: 'Shipping resumes through the strait.',
        description: 'Commercial traffic resumed today.',
        source: 'Multiple wires',
        sourceUrl: 'https://example.com/story',
        clusterId: 'cluster-energy-001',
        whyMatters: 'A fifth of seaborne oil moves through this route.',
      }],
    },
  };
}

function entitlementRow(tier: number) {
  return {
    planKey: tier >= 1 ? 'pro_monthly' : 'free',
    features: {
      tier,
      apiAccess: false,
      apiRateLimit: 0,
      maxDashboards: tier >= 1 ? 10 : 3,
      prioritySupport: false,
      exportFormats: ['csv'],
      mcpAccess: false,
      embedAccess: false,
      planLimits: { dashboardAiCallsPerDay: 500 },
    },
    validUntil: Date.now() + 30 * 24 * 60 * 60 * 1000,
  };
}

let jwk: Record<string, unknown>;
let privateKey: CryptoKey;

let hasBrief = true;
let entitlementResponse: () => Response | Promise<Response>;
let trialResponse: () => Response | Promise<Response>;
let trialLookups = 0;

function installFetch(userId: string) {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === `${ISSUER}/.well-known/jwks.json`) return Response.json({ keys: [jwk] });
    if (url.startsWith(`${UPSTASH}/get/`)) {
      const key = decodeURIComponent(url.slice(`${UPSTASH}/get/`.length));
      if (hasBrief && key === `brief:latest:${userId}`) {
        return Response.json({ result: JSON.stringify({ issueSlot: ISSUE_SLOT }) });
      }
      if (hasBrief && key === `brief:${userId}:${ISSUE_SLOT}`) {
        return Response.json({ result: JSON.stringify(envelope()) });
      }
      return Response.json({ result: null });
    }
    if (url === `${CONVEX}/api/internal-entitlements`) return entitlementResponse();
    if (url === `${CONVEX}/api/internal-digest-trial`) {
      trialLookups += 1;
      return trialResponse();
    }
    if (url.startsWith('https://api.clerk.com/v1/users/')) {
      return Response.json({ public_metadata: { plan: 'free' } });
    }
    // Rate limiter, cache writes, telemetry: a 500 makes them fail open.
    return new Response('not mocked', { status: 500 });
  }) as typeof fetch;
}

async function requestLatestBrief(userId: string) {
  installFetch(userId);
  __resetJwksForTests();
  const jwt = await new SignJWT({ plan: 'free' })
    .setProtectedHeader({ alg: 'RS256', kid: KID })
    .setIssuer(ISSUER)
    .setSubject(userId)
    .setAudience('convex')
    .setExpirationTime('5m')
    .sign(privateKey);
  const res = await handler(new Request('https://worldmonitor.app/api/latest-brief', {
    method: 'GET',
    headers: { authorization: `Bearer ${jwt}`, origin: 'https://worldmonitor.app' },
  }));
  return { res, body: await res.json() as Record<string, unknown> };
}

let userSeq = 0;
// Fresh user per case: the entitlement layer keeps per-user negative caches.
const nextUser = (label: string) => `user_trial_${label}_${++userSeq}`;

describe('api/latest-brief digest-trial branch (handler)', () => {
  before(async () => {
    const keys = await generateKeyPair('RS256');
    privateKey = keys.privateKey as CryptoKey;
    jwk = { ...(await exportJWK(keys.publicKey)), alg: 'RS256', kid: KID, use: 'sig' };
  });

  beforeEach(() => {
    hasBrief = true;
    trialLookups = 0;
    entitlementResponse = () => Response.json(entitlementRow(0));
    trialResponse = () => Response.json({ active: false, endsAt: null });
  });

  after(() => {
    globalThis.fetch = originalFetch;
    __resetJwksForTests();
    process.env = originalEnv;
  });

  it('serves the ready brief with trialEndsAt to a free user with an active trial', async () => {
    const endsAt = Date.now() + 3 * 24 * 60 * 60 * 1000;
    trialResponse = () => Response.json({ active: true, endsAt });
    const { res, body } = await requestLatestBrief(nextUser('ready'));
    assert.equal(res.status, 200);
    assert.equal(body.status, 'ready');
    assert.equal(body.issueSlot, ISSUE_SLOT);
    assert.equal(body.trialEndsAt, endsAt);
    assert.equal(trialLookups, 1);
  });

  it('returns composing with trialEndsAt when the trial user has no brief yet', async () => {
    const endsAt = Date.now() + 6 * 24 * 60 * 60 * 1000;
    hasBrief = false;
    trialResponse = () => Response.json({ active: true, endsAt });
    const { res, body } = await requestLatestBrief(nextUser('composing'));
    assert.equal(res.status, 200);
    assert.equal(body.status, 'composing');
    assert.equal(body.trialEndsAt, endsAt);
  });

  it('keeps 403 pro_required for a confirmed free user without an active trial', async () => {
    trialResponse = () => Response.json({ active: false, endsAt: Date.now() - 1_000 });
    const { res, body } = await requestLatestBrief(nextUser('inactive'));
    assert.equal(res.status, 403);
    assert.equal(body.error, 'pro_required');
    assert.equal(body.trialEndsAt, undefined);
  });

  it('returns a retryable 503 (never 403) when the trial lookup fails', async () => {
    trialResponse = () => new Response('boom', { status: 500 });
    const failed = await requestLatestBrief(nextUser('lookup500'));
    assert.equal(failed.res.status, 503);
    assert.deepEqual(failed.body, { error: 'service_unavailable' });

    trialResponse = () => { throw new TypeError('fetch failed'); };
    const thrown = await requestLatestBrief(nextUser('lookupthrow'));
    assert.equal(thrown.res.status, 503);
    assert.deepEqual(thrown.body, { error: 'service_unavailable' });
  });

  it('returns the billing denial before any trial lookup when entitlement cannot be verified', async () => {
    entitlementResponse = () => new Response('convex down', { status: 503 });
    trialResponse = () => Response.json({ active: true, endsAt: Date.now() + 60_000 });
    const { res, body } = await requestLatestBrief(nextUser('billingdenial'));
    assert.equal(res.status, 503);
    assert.notEqual(body.error, 'service_unavailable', 'must be the entitlement-verification denial, not the trial 503');
    assert.equal(trialLookups, 0, 'the trial endpoint must not be called when billingDenial is set');
  });

  it('serves a paid Pro user without a trial lookup or trialEndsAt', async () => {
    entitlementResponse = () => Response.json(entitlementRow(1));
    const { res, body } = await requestLatestBrief(nextUser('pro'));
    assert.equal(res.status, 200);
    assert.equal(body.status, 'ready');
    assert.equal(body.trialEndsAt, undefined);
    assert.equal(trialLookups, 0);
  });
});
