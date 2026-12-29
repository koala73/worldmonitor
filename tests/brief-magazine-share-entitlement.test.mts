// The signed magazine route (GET /api/brief/{userId}/{slot}?t=) mints the
// public share link that POST /api/brief/share-url sells as a Pro feature.
// The ?t= token proves only that the reader holds the link, not that the
// brief's owner is on Pro, so the route must check the owner's plan before it
// writes the brief:public:{hash} pointer or renders the Share button.
// Digest-trial users (tier 0) and lapsed subscribers still receive signed
// magazine links, which is how the bypass was reachable.

import { after, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

const UPSTASH = 'https://upstash.test';
const CONVEX = 'https://convex.test';

const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;

process.env.UPSTASH_REDIS_REST_URL = UPSTASH;
process.env.UPSTASH_REDIS_REST_TOKEN = 'upstash-token';
process.env.BRIEF_URL_SIGNING_SECRET = 'magazine-signing-secret-for-tests-0001';
process.env.BRIEF_SHARE_SECRET = 'magazine-share-secret-for-tests-00001';
process.env.CONVEX_SITE_URL = CONVEX;
process.env.CONVEX_SERVER_SHARED_SECRET = 'convex-shared-secret';
process.env.CLERK_SECRET_KEY = 'sk_test_magazine_share';
delete process.env.CONVEX_TENANT_RELAY_SECRET;
delete process.env.LOCAL_API_MODE;
delete process.env.VERCEL_ENV;

const { default: handler } = await import('../api/brief/[userId]/[issueDate].ts');
const { signBriefToken } = await import('../server/_shared/brief-url.ts');
const { BRIEF_ENVELOPE_VERSION } = await import('../shared/brief-envelope.js');

const ISSUE_SLOT = '2026-04-17-0800';

function envelope() {
  const story = {
    category: 'Energy',
    country: 'IR',
    threatLevel: 'high',
    headline: 'Shipping resumes through the strait.',
    description: 'Commercial traffic resumed today.',
    source: 'Multiple wires',
    sourceUrl: 'https://example.com/story',
    clusterId: 'cluster-energy-001',
    whyMatters: 'A fifth of seaborne oil moves through this route.',
  };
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
      stories: [story],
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

let pipelineCommands: unknown[][] = [];
let entitlementLookups = 0;
let entitlementResponse: () => Response | Promise<Response>;
let clerkPlan: 'free' | 'pro' = 'free';
let clerkLookups = 0;

function installFetch(userId: string) {
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith(`${UPSTASH}/get/`)) {
      const key = decodeURIComponent(url.slice(`${UPSTASH}/get/`.length));
      if (key === `brief:${userId}:${ISSUE_SLOT}`) {
        return Response.json({ result: JSON.stringify(envelope()) });
      }
      return Response.json({ result: null });
    }
    if (url.startsWith(`${UPSTASH}/pipeline`)) {
      const commands = JSON.parse(String(init.body)) as unknown[][];
      pipelineCommands.push(...commands);
      // INCR/EXPIRE answer 1 so the rate limiter's fallback counter stays under budget.
      return Response.json(commands.map((command) => ({ result: command[0] === 'SET' ? 'OK' : 1 })));
    }
    if (url === `${CONVEX}/api/internal-entitlements`) {
      entitlementLookups += 1;
      return entitlementResponse();
    }
    if (url.startsWith('https://api.clerk.com/v1/users/')) {
      clerkLookups += 1;
      return Response.json({ public_metadata: { plan: clerkPlan } });
    }
    // Rate limiter scripts, cache writes and telemetry side channels. A 500
    // makes the rate limiter fail open, which is its documented outage mode.
    return new Response('not mocked', { status: 500 });
  }) as typeof fetch;
}

async function openMagazine(userId: string) {
  installFetch(userId);
  const token = await signBriefToken(userId, ISSUE_SLOT, process.env.BRIEF_URL_SIGNING_SECRET!);
  const res = await handler(new Request(
    `https://worldmonitor.app/api/brief/${userId}/${ISSUE_SLOT}?t=${token}`,
    { method: 'GET', headers: { origin: 'https://worldmonitor.app' } },
  ));
  return { res, html: await res.text() };
}

function publicPointerWrites() {
  return pipelineCommands.filter(
    (command) => command[0] === 'SET' && String(command[1]).startsWith('brief:public:'),
  );
}

describe('magazine route share link requires the owner to be on Pro', () => {
  beforeEach(() => {
    pipelineCommands = [];
    entitlementLookups = 0;
    clerkLookups = 0;
    clerkPlan = 'free';
  });

  after(() => {
    globalThis.fetch = originalFetch;
    process.env = originalEnv;
  });

  it('a tier-0 owner (digest trial or lapsed) gets no pointer and no Share button', async () => {
    entitlementResponse = () => Response.json(entitlementRow(0));
    const { res, html } = await openMagazine('user_trial_tier0');
    assert.equal(res.status, 200, 'the magazine itself still renders');
    assert.ok(entitlementLookups >= 1, 'the owner tier must be looked up');
    assert.equal(clerkLookups, 1, 'the Clerk plan is checked once the tier denies');
    assert.deepEqual(publicPointerWrites(), [], 'no brief:public:* pointer may be written');
    assert.ok(!html.includes('data-share-url'), 'the Share button must not render');
  });

  it('a Pro owner gets the pointer and the Share button', async () => {
    entitlementResponse = () => Response.json(entitlementRow(1));
    const { res, html } = await openMagazine('user_paid_tier1');
    assert.equal(res.status, 200);
    const writes = publicPointerWrites();
    assert.equal(writes.length, 1, 'exactly one brief:public:* pointer write');
    assert.equal(writes[0][4], '604800');
    assert.match(html, /data-share-url="https:\/\/[^"]+\/api\/brief\/public\/[A-Za-z0-9_-]{12}/);
    assert.equal(clerkLookups, 0, 'a tier grant needs no Clerk lookup');
  });

  it('a Clerk plan:pro grant without a Convex tier can share, as on POST /api/brief/share-url', async () => {
    entitlementResponse = () => Response.json(entitlementRow(0));
    clerkPlan = 'pro';
    const { res, html } = await openMagazine('user_clerk_role_pro');
    assert.equal(res.status, 200);
    assert.equal(publicPointerWrites().length, 1);
    assert.ok(html.includes('data-share-url'));
  });

  it('a hanging plan lookup hides sharing within its budget instead of stalling the page', async () => {
    entitlementResponse = () => new Promise<Response>(() => {});
    const started = Date.now();
    const { res, html } = await openMagazine('user_lookup_hangs');
    const elapsed = Date.now() - started;
    assert.equal(res.status, 200);
    assert.deepEqual(publicPointerWrites(), []);
    assert.ok(!html.includes('data-share-url'));
    assert.ok(elapsed < 2_500, `render waited ${elapsed}ms on the plan lookup`);
  });

  it('an entitlement lookup failure hides sharing but still renders the magazine', async () => {
    entitlementResponse = () => new Response('upstream down', { status: 503 });
    const { res, html } = await openMagazine('user_lookup_fails');
    assert.equal(res.status, 200);
    assert.deepEqual(publicPointerWrites(), []);
    assert.ok(!html.includes('data-share-url'));
  });
});
