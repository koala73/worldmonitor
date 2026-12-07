// Plan-driven MCP daily quota (plan 2026-07-25-001 U3 / KTD6).
//
// Until this unit the daily cap was the hardcoded `PRO_DAILY_QUOTA_LIMIT = 50`
// for every metered caller. Pro Business (250/day) makes the cap a property of
// the PLAN, resolved from the entitlement `features.planLimits.mcpCallsPerDay`
// that `checkMcpEntitlementGate` already fetches, and threaded into
// `reserveQuota` — no second Convex round-trip on the hot path.
//
// The three-way limit contract this file pins:
//   undefined / missing / malformed  → 50 (legacy default; cost-protection
//                                     direction, request still served)
//   null                             → unlimited (no rejection branch, but the
//                                     counter still INCRs so metering is intact)
//   number                           → enforced as-is, and INTERPOLATED into the
//                                     -32029 message so a regression back to the
//                                     hardcoded constant can't hide
//
// Credential symmetry: both the `pro` (OAuth) and `user_key` doors resolve the
// SAME budget for the same subscriber. KTD6 used to pin both to a hardcoded 50
// because the catalog published an API-tier MCP allowance enforcement refused
// to honour, so the two doors could otherwise disagree. The number is gone —
// API tiers now charge their REST budget — and the symmetry is what must
// survive. The last describe block is the witness for that, and it asserts the
// doors AGREE rather than that they agree on any particular number.
//
// The shared budget is only a cap once `API_RATE_LIMIT_ENFORCE` is on. While
// REST runs in shadow the gateway serves over-allowance requests and leaves the
// increments on the shared key, so charging MCP against it would 429 the
// heaviest accounts immediately; those plans stay on their dedicated counter
// until the flag flips. Cases that describe the enforced end state set the flag
// explicitly — see tests/mcp-shared-budget-enforcement.test.mjs.
//
// Why a sibling file rather than an insert into tests/mcp.test.mjs: the quota
// surface already splits its concerns this way (mcp-quota-concurrent.test.mjs,
// mcp-quota-no-refund.test.mjs), and each of those is independently runnable at
// a fraction of the 3k-line suite's cost.

import { readFileSync } from 'node:fs';
import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { fileURLToPath } from 'node:url';

import {
  BASE_URL,
  HMAC_SECRET,
  makePipelineMock,
  makeProDeps,
  proReq,
  callBody,
} from './helpers/mcp-pro-deps.mjs';
import { MCP_QUOTA_RESERVE_SCRIPT } from '../shared/mcp-quota-reserve-script.mjs';

const originalFetch = globalThis.fetch;
const originalEnv = { ...process.env };

const USER_KEY = `wm_${'ab12'.repeat(10)}`;
const USER_KEY_USER_ID = 'user_apibusiness_abc';

/** Entitlement fixture: passes the mcpAccess gate, carries the given plan limits. */
function entitlement(planKey, planLimits, features = {}) {
  return {
    planKey,
    features: {
      tier: 1,
      mcpAccess: true,
      ...(planLimits === undefined ? {} : { planLimits }),
      ...features,
    },
    validUntil: Date.now() + 86_400_000,
  };
}

/** Catalog-shaped planLimits block; only mcpCallsPerDay is load-bearing here. */
function limits(mcpCallsPerDay) {
  return {
    apiRequestsPerDay: 0,
    apiBurstRequestsPerMinute: 0,
    mcpCallsPerDay,
    mcpBurstRequestsPerMinute: 60,
  };
}

/** An API-tier planLimits block: no MCP allowance of its own, charges REST. */
function sharedLimits(apiRequestsPerDay) {
  return {
    apiRequestsPerDay,
    apiBurstRequestsPerMinute: 60,
    mcpCallsPerDay: 'shared-api-budget',
    mcpBurstRequestsPerMinute: 60,
  };
}

/** Cache reads return non-null so the `cache_all_null` guard can't fire first. */
function stubCacheHit() {
  globalThis.fetch = async () => new Response(
    JSON.stringify({ result: JSON.stringify({ ok: 1 }) }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function userKeyReq(body) {
  return new Request(BASE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-WorldMonitor-Key': USER_KEY },
    body: JSON.stringify(body),
  });
}

// ---------------------------------------------------------------------------
// reserveQuota — the limit contract at the unit boundary
// ---------------------------------------------------------------------------

describe('api/mcp/quota.ts — reserveQuota honours the resolved plan limit', () => {
  let reserveQuota;
  let PRO_DAILY_QUOTA_LIMIT;

  beforeEach(async () => {
    ({ reserveQuota } = await import(`../api/mcp/quota.ts?t=${Date.now()}-${Math.random()}`));
    ({ PRO_DAILY_QUOTA_LIMIT } = await import('../server/_shared/pro-mcp-token.ts'));
  });

  it('no limit argument → the legacy 50/day default still applies', async () => {
    assert.equal(PRO_DAILY_QUOTA_LIMIT, 50, 'the demoted constant is still the default');
    const pipe = makePipelineMock({ initialCount: 50 });
    const res = await reserveQuota('u1', pipe.pipeline);
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'cap-exceeded');
    assert.equal(res.floor, 50, 'floor reports the enforced limit');
  });

  it('numeric limit 250 → the 250th call reserves, the 251st is capped at 250', async () => {
    const under = makePipelineMock({ initialCount: 249 });
    const ok = await reserveQuota('u1', under.pipeline, { allowance: 'mcp', limit: 250 });
    assert.equal(ok.ok, true, '250th call must reserve');
    assert.equal(under.count, 250);

    const over = makePipelineMock({ initialCount: 250 });
    const rejected = await reserveQuota('u1', over.pipeline, { allowance: 'mcp', limit: 250 });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.reason, 'cap-exceeded');
    assert.equal(rejected.floor, 250, 'floor is the PLAN limit, not the constant');
    assert.equal(over.count, 250, 'the rejected INCR is rolled back to the floor');
  });

  it('numeric limit 250 → a call at count 50 is NOT rejected (the constant is no longer the cap)', async () => {
    const pipe = makePipelineMock({ initialCount: 50 });
    const res = await reserveQuota('u1', pipe.pipeline, { allowance: 'mcp', limit: 250 });
    assert.equal(res.ok, true, 'a Pro Business caller must sail past the old 50 cap');
    assert.equal(pipe.count, 51);
  });

  it('null limit → unlimited: never rejects, but STILL increments the counter (metering intact)', async () => {
    const pipe = makePipelineMock({ initialCount: 100_000 });
    const res = await reserveQuota('u1', pipe.pipeline, { allowance: 'mcp', limit: null });
    assert.equal(res.ok, true, 'null means unlimited — no cap-exceeded branch at any count');
    assert.equal(pipe.count, 100_001, 'unlimited must not mean unmetered');
  });

  it('malformed limits fall back to 50 (cost-protection direction, never the higher value)', async () => {
    for (const bad of [undefined, Number.NaN, Number.POSITIVE_INFINITY, -5, '250', {}]) {
      const pipe = makePipelineMock({ initialCount: 50 });
      const res = await reserveQuota('u1', pipe.pipeline, { allowance: 'mcp', limit: bad });
      assert.equal(res.ok, false, `limit ${String(bad)} must fall back to the 50 default`);
      assert.equal(res.floor, 50, `limit ${String(bad)} must not raise the cap`);
    }
  });

  it('limit 0 is honoured verbatim — a zero allowance rejects the first call', async () => {
    const pipe = makePipelineMock({ initialCount: 0 });
    const res = await reserveQuota('u1', pipe.pipeline, { allowance: 'mcp', limit: 0 });
    assert.equal(res.ok, false, '0 is a real allowance, not a missing one');
    assert.equal(res.floor, 0);
  });

  it('F4 overshoot clamp converges on the PLAN limit, not on 50', async () => {
    // Counter stuck 30 above a 250 cap (failed DECR rollbacks). One over-cap
    // call must drive it back to exactly 250 — clamping to 50 would wrongly
    // hand the user 200 free calls.
    const pipe = makePipelineMock({ initialCount: 280 });
    const res = await reserveQuota('u1', pipe.pipeline, { allowance: 'mcp', limit: 250 });
    assert.equal(res.ok, false);
    assert.equal(pipe.count, 250, 'clamp target is the resolved plan limit');
  });

  it('a lower-limit rejection does not SET the shared counter below a higher charged allowance', async () => {
    // Same user/day key: Pro Business already charged 200 of 250, then a
    // user_key (50/day) rejection must owner-rollback only — not clamp to 50.
    const pipe = makePipelineMock({ initialCount: 200, initialLimitFloor: 250 });
    const res = await reserveQuota('u1', pipe.pipeline, { allowance: 'mcp', limit: 50 });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'cap-exceeded');
    assert.equal(res.floor, 50, 'the rejecting path still reports its own limit');
    assert.equal(pipe.count, 200, 'higher-limit reservations must survive the clamp');
  });

  it('an unlimited reserve marks the floor so a later 50/day rejection cannot clamp', async () => {
    const pipe = makePipelineMock({ initialCount: 100_000 });
    const unlimited = await reserveQuota('u1', pipe.pipeline, { allowance: 'mcp', limit: null });
    assert.equal(unlimited.ok, true);
    assert.equal(pipe.limitFloor, -1);
    const rejected = await reserveQuota('u1', pipe.pipeline, { allowance: 'mcp', limit: 50 });
    assert.equal(rejected.ok, false);
    assert.equal(pipe.count, 100_001, 'unlimited metering must not be SET back to 50');
  });

  it('a successful finite reserve records the charged limit as the clamp floor', async () => {
    const pipe = makePipelineMock({ initialCount: 10 });
    const res = await reserveQuota('u1', pipe.pipeline, { allowance: 'mcp', limit: 250 });
    assert.equal(res.ok, true);
    assert.equal(pipe.limitFloor, 250);
  });

  it('concurrent overshoot rejections never clamp below the plan limit (#7272)', async () => {
    // Reachable interleaving on origin/main: counter already overshot at 52,
    // limit 50. A and B both INCR, A rollback+clamps an aggregate that still
    // includes B's live increment, then B rollbacks and the meter lands at 49.
    const pipe = makePipelineMock({ initialCount: 52 });
    const results = await Promise.all([
      reserveQuota('u1', pipe.pipeline, { allowance: 'mcp', limit: 50 }),
      reserveQuota('u1', pipe.pipeline, { allowance: 'mcp', limit: 50 }),
    ]);
    assert.ok(results.every((r) => r.ok === false && r.reason === 'cap-exceeded'));
    assert.equal(
      results[0].floor,
      50,
      'plan-driven floor must stay 50',
    );
    assert.ok(
      pipe.count >= 50,
      `counter must never fall below the limit after concurrent rejection recovery; got ${pipe.count}`,
    );
  });

  it('concurrent overshoot rejections on a 250-call plan never clamp below 250', async () => {
    const pipe = makePipelineMock({ initialCount: 252 });
    const results = await Promise.all([
      reserveQuota('u1', pipe.pipeline, { allowance: 'mcp', limit: 250 }),
      reserveQuota('u1', pipe.pipeline, { allowance: 'mcp', limit: 250 }),
    ]);
    assert.ok(results.every((r) => r.ok === false && r.reason === 'cap-exceeded' && r.floor === 250));
    assert.ok(
      pipe.count >= 250,
      `plan-driven clamp must stay at or above 250; got ${pipe.count}`,
    );
  });

  it('unlimited concurrent reserves still meter and never reject (#7272)', async () => {
    const pipe = makePipelineMock({ initialCount: 100_000 });
    const results = await Promise.all([
      reserveQuota('u1', pipe.pipeline, { allowance: 'mcp', limit: null }),
      reserveQuota('u1', pipe.pipeline, { allowance: 'mcp', limit: null }),
    ]);
    assert.ok(results.every((r) => r.ok === true));
    assert.equal(pipe.count, 100_002, 'unlimited must stay metered under concurrency');
  });

  it('EVAL/Redis failure still fail-closes before dispatch', async () => {
    const pipe = makePipelineMock({ throwOnIncr: true });
    const res = await reserveQuota('u1', pipe.pipeline, { allowance: 'mcp', limit: 50 });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'redis-unavailable');
    assert.equal(pipe.count, 0, 'a failed EVAL must not move the counter');
  });

  it('dailyQuotaFloorKey is a date-stable sibling of dailyCounterKey', async () => {
    const { dailyCounterKey, dailyQuotaFloorKey } = await import('../server/_shared/pro-mcp-token.ts');
    const date = new Date(Date.UTC(2026, 4, 10, 12, 0, 0));
    assert.equal(dailyQuotaFloorKey('u1', date), 'mcp:pro-usage-floor:u1:2026-05-10');
    assert.equal(dailyCounterKey('u1', date), 'mcp:pro-usage:u1:2026-05-10');
    assert.equal(dailyQuotaFloorKey(''), '', 'empty userId fails closed like the counter key');
  });

  it('reservation recovery is a single EVAL, not a post-rollback probe clamp', () => {
    const source = readFileSync(fileURLToPath(new URL('../api/mcp/quota.ts', import.meta.url)), 'utf8');
    assert.match(source, /RESERVE_QUOTA_SCRIPT/, 'reserveQuota must ship a Redis script');
    assert.match(source, /dailyQuotaFloorKey/, 'clamp floor must be a sibling of the daily counter');
    assert.match(MCP_QUOTA_RESERVE_SCRIPT, /redis\.call\('INCRBY', KEYS\[1\], weight\)/, 'script must increment by the call weight first');
    assert.match(MCP_QUOTA_RESERVE_SCRIPT, /redis\.call\('DECRBY', KEYS\[1\], weight\)/, 'script must owner-rollback the same weight on reject');
    assert.match(MCP_QUOTA_RESERVE_SCRIPT, /redis\.call\('GET', KEYS\[2\]/, 'script must read the charged-limit floor');
    assert.match(MCP_QUOTA_RESERVE_SCRIPT, /redis\.call\('SET'/, 'script must clamp residue atomically');
    assert.doesNotMatch(
      source,
      /postRollbackCount/,
      'the racy INCR/DECR probe clamp must not return — it undercounts concurrent rollbacks',
    );
  });

  it('keeps the Docker redis-rest proxy allowlist copy byte-identical to the reserve EVAL', () => {
    const proxy = readFileSync(fileURLToPath(new URL('../docker/redis-rest-proxy.mjs', import.meta.url)), 'utf8');
    const block = proxy.match(/const MCP_QUOTA_RESERVE_SCRIPT = (\[[\s\S]*?\])\.join\('\\n'\);/);
    assert.ok(block, 'the proxy must carry a pinned MCP quota reserve script copy');
    const proxyScript = (new Function(`return ${block[1]};`)()).join('\n');
    assert.equal(proxyScript, MCP_QUOTA_RESERVE_SCRIPT);
    const allowlist = proxy.match(/const ALLOWED_EVAL_SCRIPTS = new Set\(\[([\s\S]*?)\]\);/);
    assert.ok(allowlist?.[1]?.includes('MCP_QUOTA_RESERVE_SCRIPT'), 'the pinned quota script must be allowlisted');
  });

  it('keeps free-account allowance EVAL copies byte-identical and allowlisted', async () => {
    const { RESERVE_FREE_ACCOUNT_ALLOWANCE_SCRIPT, READ_FREE_ACCOUNT_ALLOWANCE_SCRIPT } = await import('../shared/free-account-allowance-scripts.mjs');
    const proxy = readFileSync(fileURLToPath(new URL('../docker/redis-rest-proxy.mjs', import.meta.url)), 'utf8');
    const allowlist = proxy.match(/const ALLOWED_EVAL_SCRIPTS = new Set\(\[([\s\S]*?)\]\);/);
    assert.ok(allowlist, 'the proxy must declare ALLOWED_EVAL_SCRIPTS');
    const pinned = (name) => {
      const marker = `const ${name} = `;
      const start = proxy.indexOf(marker);
      assert.notEqual(start, -1, `the proxy must carry a pinned ${name} copy`);
      const from = proxy.slice(start + marker.length);
      const end = from.indexOf(".join('\\n');");
      assert.notEqual(end, -1, `${name} must be an array joined with newlines`);
      return (new Function(`return ${from.slice(0, end)};`)()).join('\n');
    };
    assert.equal(pinned('RESERVE_FREE_ACCOUNT_ALLOWANCE_V2_SCRIPT'), RESERVE_FREE_ACCOUNT_ALLOWANCE_SCRIPT);
    assert.ok(pinned('RESERVE_FREE_ACCOUNT_ALLOWANCE_SCRIPT').length > 0, 'legacy v1 reserve script must remain pinned during rolling deploy');
    assert.equal(pinned('READ_FREE_ACCOUNT_ALLOWANCE_SCRIPT'), READ_FREE_ACCOUNT_ALLOWANCE_SCRIPT);
    assert.ok(allowlist[1].includes('RESERVE_FREE_ACCOUNT_ALLOWANCE_SCRIPT'), 'the legacy v1 reserve script must be allowlisted');
    assert.ok(allowlist[1].includes('RESERVE_FREE_ACCOUNT_ALLOWANCE_V2_SCRIPT'), 'the v2 reserve script must be allowlisted');
    assert.ok(allowlist[1].includes('READ_FREE_ACCOUNT_ALLOWANCE_SCRIPT'), 'the read script must be allowlisted');
    assert.doesNotMatch(
      readFileSync(fileURLToPath(new URL('../api/mcp/free-account-allowance.ts', import.meta.url)), 'utf8'),
      /const RESERVE_FREE_ACCOUNT_ALLOWANCE_SCRIPT = `/,
      'the reserve script must not live only in the handler — the proxy cannot see it there',
    );
  });
});

// ---------------------------------------------------------------------------
// End-to-end through mcpHandler — the pro context
// ---------------------------------------------------------------------------

describe('api/mcp.ts — plan-driven daily quota on the pro context', () => {
  let mcpHandler;

  beforeEach(async () => {
    process.env.WORLDMONITOR_VALID_KEYS = 'wm_test_key_plan_driven_quota';
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    process.env.MCP_INTERNAL_HMAC_SECRET = HMAC_SECRET;
    process.env.MCP_TELEMETRY = 'false';
    const mod = await import(`../api/mcp.ts?t=${Date.now()}-${Math.random()}`);
    mcpHandler = mod.mcpHandler;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    Object.keys(process.env).forEach((k) => {
      if (!(k in originalEnv)) delete process.env[k];
    });
    Object.assign(process.env, originalEnv);
  });

  /** Enable Upstash + a cache hit so a reserved call actually completes 200. */
  function enableSuccessPath() {
    process.env.UPSTASH_REDIS_REST_URL = 'https://stub.upstash';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'stub';
    stubCacheHit();
  }

  it('AE6: pro_business at 249 calls → the 250th succeeds and the counter lands at 250', async () => {
    enableSuccessPath();
    const { deps, pipe } = makeProDeps({
      pipelineOpts: { initialCount: 249 },
      getEntitlements: async () => entitlement('pro_business_monthly', limits(250)),
    });
    const res = await mcpHandler(proReq('POST', callBody('get_market_data')), deps);
    assert.equal(res.status, 200, 'a Pro Business caller must not be capped at 50');
    assert.equal(pipe.count, 250);
  });

  it('AE6: pro_business at 250 calls → 251st is 429 -32029 and the message interpolates 250', async () => {
    const { deps, pipe } = makeProDeps({
      pipelineOpts: { initialCount: 250 },
      getEntitlements: async () => entitlement('pro_business_annual', limits(250)),
    });
    const res = await mcpHandler(proReq('POST', callBody('get_market_data')), deps);
    assert.equal(res.status, 429);
    assert.ok(res.headers.get('Retry-After'), 'quota rejections carry Retry-After');
    const body = await res.json();
    assert.equal(body.error?.code, -32029);
    assert.match(
      body.error.message,
      /\(250\/day\)/,
      `message must quote the ENFORCED limit, got: ${body.error?.message}`,
    );
    assert.doesNotMatch(body.error.message, /\(50\/day\)/, 'the hardcoded constant must not leak into the copy');
    assert.equal(pipe.count, 250, 'rejected reservation rolled back to the floor');
  });

  it('regression: a pro entitlement is still capped at 50 with the existing message', async () => {
    const { deps, pipe } = makeProDeps({
      pipelineOpts: { initialCount: 50 },
      getEntitlements: async () => entitlement('pro_monthly', limits(50)),
    });
    const res = await mcpHandler(proReq('POST', callBody('get_market_data')), deps);
    assert.equal(res.status, 429);
    const body = await res.json();
    assert.equal(body.error?.code, -32029);
    assert.equal(
      body.error.message,
      'Daily MCP quota exceeded (50/day). Resets at next UTC midnight.',
      'Pro copy is unchanged byte-for-byte',
    );
    assert.equal(pipe.count, 50);
  });

  it('enterprise (mcpCallsPerDay: null) → unlimited: the 60th call is served and still metered', async () => {
    enableSuccessPath();
    const { deps, pipe } = makeProDeps({
      pipelineOpts: { initialCount: 59 },
      getEntitlements: async () => entitlement('enterprise', limits(null), { tier: 3 }),
    });
    const res = await mcpHandler(proReq('POST', callBody('get_market_data')), deps);
    assert.equal(res.status, 200, 'a null allowance must skip the rejection branch entirely');
    assert.equal(pipe.count, 60, 'unlimited is not unmetered — the counter still moves');
  });

  it('api_starter on the PRO context charges the shared REST budget, rejecting at it', async () => {
    // The shared budget is only a cap once REST enforcement is on; in shadow
    // the plan stays on its dedicated counter (mcp-shared-budget-enforcement).
    process.env.API_RATE_LIMIT_ENFORCE = 'true';
    const { deps, pipe } = makeProDeps({
      pipelineOpts: { initialCount: 1000 },
      getEntitlements: async () => entitlement('api_starter', sharedLimits(1000), { tier: 2 }),
    });
    const res = await mcpHandler(proReq('POST', callBody('get_market_data')), deps);
    assert.equal(res.status, 429, 'a shared-budget plan rejects at its REST allowance');
    const body = await res.json();
    assert.equal(body.error?.code, -32029);
    assert.match(body.error.message, /\(1000\/day\)/, 'the quoted limit is the budget that actually rejected');
    assert.equal(pipe.count, 1000);
  });

  it('SECURITY: an API-tier subscriber resolves the SAME budget through both credential doors', async () => {
    // The shared budget is only a cap once REST enforcement is on; in shadow
    // the plan stays on its dedicated counter (mcp-shared-budget-enforcement).
    process.env.API_RATE_LIMIT_ENFORCE = 'true';
    // The property KTD6 was actually protecting. It pinned both doors to a
    // hardcoded 50 because the catalog published an MCP number enforcement
    // refused to honour. That number is gone; the symmetry it bought is the
    // part that must survive, so assert the doors AGREE rather than that they
    // agree on 50 — the latter passes just as well with the budget deleted.
    const ent = () => entitlement('api_starter', sharedLimits(1000), { tier: 2 });
    const oauth = makeProDeps({ pipelineOpts: { initialCount: 1000 }, getEntitlements: ent });
    const oauthRes = await mcpHandler(proReq('POST', callBody('get_market_data')), oauth.deps);

    const userKey = makeProDeps({
      pipelineOpts: { initialCount: 1000 },
      getEntitlements: ent,
      validateUserApiKey: async (key) => (key === USER_KEY ? { userId: USER_KEY_USER_ID } : null),
    });
    const userKeyRes = await mcpHandler(userKeyReq(callBody('get_market_data')), userKey.deps);

    assert.equal(oauthRes.status, userKeyRes.status, 'both doors must reach the same verdict');
    assert.equal(oauthRes.status, 429);
    assert.equal(oauth.pipe.count, userKey.pipe.count, 'both doors must charge the same counter to the same depth');
  });

  it('entitlement with no planLimits → default 50: request served under the cap, no throw', async () => {
    enableSuccessPath();
    const { deps, pipe } = makeProDeps({
      pipelineOpts: { initialCount: 10 },
      getEntitlements: async () => entitlement('pro_monthly', undefined),
    });
    const res = await mcpHandler(proReq('POST', callBody('get_market_data')), deps);
    assert.equal(res.status, 200);
    assert.equal(pipe.count, 11);
  });

  it('entitlement with no planLimits → default 50 still CAPS at 51 (never fails open to unlimited)', async () => {
    const { deps } = makeProDeps({
      pipelineOpts: { initialCount: 50 },
      getEntitlements: async () => entitlement('pro_monthly', undefined),
    });
    const res = await mcpHandler(proReq('POST', callBody('get_market_data')), deps);
    assert.equal(res.status, 429, 'a legacy entitlement row must not become unlimited');
    const body = await res.json();
    assert.match(body.error.message, /\(50\/day\)/);
  });

  it('planLimits present but mcpCallsPerDay missing → default 50, request still served', async () => {
    enableSuccessPath();
    const { deps, pipe } = makeProDeps({
      pipelineOpts: { initialCount: 10 },
      getEntitlements: async () => entitlement('pro_monthly', {
        apiRequestsPerDay: 0,
        apiBurstRequestsPerMinute: 0,
        mcpBurstRequestsPerMinute: 60,
      }),
    });
    const res = await mcpHandler(proReq('POST', callBody('get_market_data')), deps);
    assert.equal(res.status, 200, 'a partial planLimits block must degrade, never throw');
    assert.equal(pipe.count, 11);
  });

  it('the entitlement gate is consulted exactly ONCE per request (no second hot-path fetch)', async () => {
    enableSuccessPath();
    let calls = 0;
    const { deps } = makeProDeps({
      getEntitlements: async () => {
        calls += 1;
        return entitlement('pro_business_monthly', limits(250));
      },
    });
    const res = await mcpHandler(proReq('POST', callBody('get_market_data')), deps);
    assert.equal(res.status, 200);
    assert.equal(calls, 1, 'the limit rides on the pre-check fetch — a second lookup is a hot-path regression');
  });
});

// ---------------------------------------------------------------------------
// KTD6 boundary — user_key keeps the hardcoded cap regardless of plan
// ---------------------------------------------------------------------------

describe('api/mcp.ts — the shared budget reaches the user_key context', () => {
  let mcpHandler;

  beforeEach(async () => {
    process.env.WORLDMONITOR_VALID_KEYS = 'wm_env_operator_key_999';
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    process.env.MCP_INTERNAL_HMAC_SECRET = HMAC_SECRET;
    process.env.MCP_TELEMETRY = 'false';
    const mod = await import(`../api/mcp.ts?t=${Date.now()}-${Math.random()}`);
    mcpHandler = mod.mcpHandler;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    Object.keys(process.env).forEach((k) => {
      if (!(k in originalEnv)) delete process.env[k];
    });
    Object.assign(process.env, originalEnv);
  });

  function apiBusinessUserKeyDeps(pipelineOpts) {
    return makeProDeps({
      pipelineOpts,
      validateUserApiKey: async (key) => (key === USER_KEY ? { userId: USER_KEY_USER_ID } : null),
      getEntitlements: async () => entitlement('api_business', sharedLimits(10_000), { tier: 2 }),
    });
  }

  it('api_business-owned user key runs to its shared REST budget, not a hardcoded 50', async () => {
    // The shared budget is only a cap once REST enforcement is on; in shadow
    // the plan stays on its dedicated counter (mcp-shared-budget-enforcement).
    process.env.API_RATE_LIMIT_ENFORCE = 'true';
    const { deps, pipe } = apiBusinessUserKeyDeps({ initialCount: 60 });
    const res = await mcpHandler(userKeyReq(callBody('get_market_data')), deps);
    assert.equal(res.status, 200, 'past the old hardcoded 50 and still inside the 10,000 budget');
    assert.equal(pipe.count, 61);
  });

  it('api_business-owned user key is rejected once the shared budget is spent', async () => {
    // The shared budget is only a cap once REST enforcement is on; in shadow
    // the plan stays on its dedicated counter (mcp-shared-budget-enforcement).
    process.env.API_RATE_LIMIT_ENFORCE = 'true';
    const { deps, pipe } = apiBusinessUserKeyDeps({ initialCount: 10_000 });
    const res = await mcpHandler(userKeyReq(callBody('get_market_data')), deps);
    assert.equal(res.status, 429);
    const body = await res.json();
    assert.equal(body.error?.code, -32029);
    assert.match(body.error.message, /\(10000\/day\)/, 'the copy reports the budget that rejected');
    assert.equal(pipe.count, 10_000);
  });

  it('api_business-owned user key at 10 calls → served (sanity: the cap, not the plan, is what rejects)', async () => {
    process.env.UPSTASH_REDIS_REST_URL = 'https://stub.upstash';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'stub';
    stubCacheHit();
    const { deps, pipe } = apiBusinessUserKeyDeps({ initialCount: 10 });
    const res = await mcpHandler(userKeyReq(callBody('get_market_data')), deps);
    assert.equal(res.status, 200);
    assert.equal(pipe.count, 11);
  });
});

// ---------------------------------------------------------------------------
// The flag-OFF cap — the state production is actually in
// ---------------------------------------------------------------------------
// Every API-tier case above sets `API_RATE_LIMIT_ENFORCE` explicitly, so the
// state the edge runs in today — flag unset — had no end-to-end coverage on
// either door. That is how a cap 20x narrower than the published one shipped:
// enforcement quietly fell back to PRO_DAILY_QUOTA_LIMIT and no test looked.
// These cases pin the SOLD number in the unset state.

describe('api/mcp.ts — API tiers enforce the sold number with REST enforcement OFF', () => {
  let mcpHandler;

  beforeEach(async () => {
    process.env.WORLDMONITOR_VALID_KEYS = 'wm_env_operator_key_999';
    delete process.env.API_RATE_LIMIT_ENFORCE;
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    process.env.MCP_INTERNAL_HMAC_SECRET = HMAC_SECRET;
    process.env.MCP_TELEMETRY = 'false';
    const mod = await import(`../api/mcp.ts?t=${Date.now()}-${Math.random()}`);
    mcpHandler = mod.mcpHandler;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    Object.keys(process.env).forEach((k) => {
      if (!(k in originalEnv)) delete process.env[k];
    });
    Object.assign(process.env, originalEnv);
  });

  /** Both credential doors for one entitlement, so neither can drift alone. */
  const DOORS = [
    { name: 'oauth', request: () => proReq('POST', callBody('get_market_data')), extra: {} },
    {
      name: 'user_key',
      request: () => userKeyReq(callBody('get_market_data')),
      extra: { validateUserApiKey: async (key) => (key === USER_KEY ? { userId: USER_KEY_USER_ID } : null) },
    },
  ];

  const PLANS = [
    { planKey: 'api_starter', sold: 1000 },
    { planKey: 'api_business', sold: 10_000 },
  ];

  function enableSuccessPath() {
    process.env.UPSTASH_REDIS_REST_URL = 'https://stub.upstash';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'stub';
    stubCacheHit();
  }

  for (const door of DOORS) {
    for (const plan of PLANS) {
      it(`${plan.planKey} via ${door.name}: the call that lands on the sold ${plan.sold} is served`, async () => {
        enableSuccessPath();
        const { deps, pipe } = makeProDeps({
          ...door.extra,
          pipelineOpts: { initialCount: plan.sold - 1 },
          getEntitlements: async () => entitlement(plan.planKey, sharedLimits(plan.sold), { tier: 2 }),
        });
        const res = await mcpHandler(door.request(), deps);
        assert.equal(res.status, 200, 'the last call of the published allowance is inside it');
        assert.equal(pipe.count, plan.sold);
      });

      it(`${plan.planKey} via ${door.name}: rejects AT the sold ${plan.sold}, quoting it`, async () => {
        const { deps, pipe } = makeProDeps({
          ...door.extra,
          pipelineOpts: { initialCount: plan.sold },
          getEntitlements: async () => entitlement(plan.planKey, sharedLimits(plan.sold), { tier: 2 }),
        });
        const res = await mcpHandler(door.request(), deps);
        assert.equal(res.status, 429);
        const body = await res.json();
        assert.equal(body.error?.code, -32029);
        assert.match(
          body.error.message,
          new RegExp(`\\(${plan.sold}/day\\)`),
          `the copy must quote the sold number, got: ${body.error?.message}`,
        );
        assert.doesNotMatch(
          body.error.message,
          /\(50\/day\)/,
          'the dedicated Pro default must never surface on an API tier',
        );
        assert.equal(pipe.count, plan.sold);
      });

      it(`${plan.planKey} via ${door.name}: call 51 is served — the 50/day default is not the cap`, async () => {
        enableSuccessPath();
        const { deps, pipe } = makeProDeps({
          ...door.extra,
          pipelineOpts: { initialCount: 50 },
          getEntitlements: async () => entitlement(plan.planKey, sharedLimits(plan.sold), { tier: 2 }),
        });
        const res = await mcpHandler(door.request(), deps);
        assert.equal(res.status, 200, 'parking API tiers on PRO_DAILY_QUOTA_LIMIT capped them here');
        assert.equal(pipe.count, 51);
      });
    }

    it(`enterprise via ${door.name}: unlimited, and still metered`, async () => {
      // No case covered an enterprise-owned credential with the flag unset at
      // all. `mcpCallsPerDay: null` is a dedicated UNLIMITED allowance, not the
      // shared marker, so it must pick up neither the weight nor a cap.
      enableSuccessPath();
      const { deps, pipe } = makeProDeps({
        ...door.extra,
        pipelineOpts: { initialCount: 100_000 },
        getEntitlements: async () => entitlement('enterprise', limits(null), { tier: 3 }),
      });
      const res = await mcpHandler(door.request(), deps);
      assert.equal(res.status, 200, 'a null allowance skips the rejection branch entirely');
      assert.equal(pipe.count, 100_001, 'unlimited is not unmetered');
    });
  }

  it('both doors reach the same verdict at the same depth on the same plan', async () => {
    const ent = () => entitlement('api_starter', sharedLimits(1000), { tier: 2 });
    const oauth = makeProDeps({ pipelineOpts: { initialCount: 1000 }, getEntitlements: ent });
    const oauthRes = await mcpHandler(proReq('POST', callBody('get_market_data')), oauth.deps);
    const userKey = makeProDeps({
      pipelineOpts: { initialCount: 1000 },
      getEntitlements: ent,
      validateUserApiKey: async (key) => (key === USER_KEY ? { userId: USER_KEY_USER_ID } : null),
    });
    const userKeyRes = await mcpHandler(userKeyReq(callBody('get_market_data')), userKey.deps);
    assert.equal(oauthRes.status, userKeyRes.status);
    assert.equal(oauthRes.status, 429);
    assert.equal(oauth.pipe.count, userKey.pipe.count);
  });

  it('shadow mode charges the DEDICATED counter, never the shared REST key', async () => {
    // The number is the REST one; the key is not. Charging `rl:apikey:day`
    // while the gateway still serves over-allowance REST requests onto it would
    // 429 the heaviest accounts from mid-morning on day one.
    enableSuccessPath();
    const { deps, pipe } = makeProDeps({
      getEntitlements: async () => entitlement('api_starter', sharedLimits(1000), { tier: 2 }),
    });
    await mcpHandler(proReq('POST', callBody('get_market_data')), deps);
    const evals = pipe.ops.flat().filter((cmd) => cmd[0] === 'EVAL' && Number(cmd[2]) === 2);
    assert.equal(evals.length, 1, 'exactly one reservation per tools/call');
    assert.match(evals[0][3], /^mcp:pro-usage:/, 'the reservation must land on the dedicated counter');
    assert.doesNotMatch(evals[0][3], /rl:apikey:day/);
  });
});
