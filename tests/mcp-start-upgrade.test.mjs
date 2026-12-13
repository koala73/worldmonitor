/**
 * #9144 — `start_upgrade` and the denial hints that point at it.
 *
 * An agent that hits a free-allowance or quota denial must be able to hand the
 * user a personal checkout link without spending the allowance it just ran
 * out of, and the denial must say which plan to ask for. The checkout itself
 * is the same Convex relay /api/create-checkout uses, so the refusals that
 * matter here are the relay's: already subscribed, payment pending, rate
 * limited.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mcpHandler } from '../api/mcp/handler.ts';
import {
  MCP_CHECKOUT_PLANS,
  checkoutProductIdForPlan,
  recommendedPlanFor,
  relayApiStarterSwitchPreview,
  relayMcpCheckout,
} from '../api/mcp/checkout.ts';
import { buildMcpStructuredDenial } from '../api/mcp/upgrade.ts';
import {
  MCP_ATTRIBUTION_SOURCE,
  MCP_FREE_UPGRADE_RETURN_URL,
  MCP_UPGRADE_URL,
  mcpFreeUpgradeUrl,
} from '../shared/mcp-attribution.ts';
import { TOOL_REGISTRY, isQuotaExemptMetadataTool, toolAccess } from '../api/mcp/registry/index.ts';
import { PRODUCT_CATALOG } from '../convex/config/productCatalog.ts';
import { BASE_URL, HMAC_SECRET, PRO_USER_ID, callBody, makeProDeps, proReq } from './helpers/mcp-pro-deps.mjs';

// A client that keeps checkout. Claude and ChatGPT clients do not
// (tests/mcp-chatgpt-commerce-policy.test.mjs).
const CHECKOUT_CLIENT_UA = 'mcp-client/1.0';

const originalEnv = { ...process.env };
beforeEach(() => {
  process.env.MCP_INTERNAL_HMAC_SECRET = HMAC_SECRET;
  process.env.MCP_TELEMETRY = 'false';
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
});
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
});

const entitlement = (planKey, extra = {}) => ({
  planKey,
  features: {
    tier: planKey === 'free' ? 0 : 1,
    mcpAccess: planKey !== 'free',
    planLimits: { mcpCallsPerDay: planKey === 'free' ? 0 : 50 },
  },
  validUntil: Date.now() + 86_400_000,
  ...extra,
});

function fixture({ planKey = 'pro_monthly', outcome = { kind: 'created', checkoutUrl: 'https://checkout.dodopayments.com/session/cks_test' }, kind = 'pro', pipelineOpts, markMcpEligibleUser } = {}) {
  const checkouts = [];
  const { deps, pipe } = makeProDeps({
    ...(kind === 'user_key' ? { resolveBearerToContext: async () => ({ kind, userId: PRO_USER_ID }) } : {}),
    ...(kind === 'env_key' ? { resolveBearerToContext: async () => ({ kind, apiKey: 'operator-key' }) } : {}),
    getEntitlements: async () => entitlement(planKey),
    pipelineOpts,
  });
  if (markMcpEligibleUser) deps.markMcpEligibleUser = markMcpEligibleUser;
  deps.createCheckout = async (input) => {
    checkouts.push(input);
    if (outcome instanceof Error) throw outcome;
    return outcome;
  };
  return { deps, pipe, checkouts };
}

async function invoke(deps, body) {
  const response = await mcpHandler(proReq('POST', body), deps);
  return { response, body: await response.json() };
}

const upgrade = (args) => callBody('start_upgrade', args);
const SELF_SERVE = Object.values(PRODUCT_CATALOG)
  .filter((entry) => entry.selfServe && entry.currentForCheckout && !entry.pass)
  .map((entry) => entry.planKey);
const FREE_ACCOUNT_CACHE_TOOL = TOOL_REGISTRY.find((tool) => tool._execute === undefined && toolAccess(tool) === 'free-account' && tool.inputSchema.required.length === 0);
const SUBSCRIPTION_TOOL = TOOL_REGISTRY.find((tool) => toolAccess(tool) === 'subscription' && tool.inputSchema.required.length === 0);

describe('plan mapping', () => {
  it('accepts exactly the self-serve plans sold today, each bound to its catalog product', () => {
    assert.deepEqual([...MCP_CHECKOUT_PLANS].sort(), [...SELF_SERVE].sort());
    for (const plan of SELF_SERVE) assert.equal(checkoutProductIdForPlan(plan), PRODUCT_CATALOG[plan].dodoProductId);
    for (const plan of ['free', 'enterprise', 'pro', '', 'PRO_MONTHLY']) assert.equal(checkoutProductIdForPlan(plan), undefined, plan);
  });

  it('recommends one step up the same product line, and nothing above the top', () => {
    const expected = {
      free: 'pro_monthly_mcp',
      pro_monthly_mcp: 'pro_business_monthly',
      pro_monthly: 'pro_business_monthly',
      pro_annual: 'pro_business_monthly',
      api_starter: 'api_business',
      api_starter_annual: 'api_business',
      pro_business_monthly: undefined,
      pro_business_annual: undefined,
      api_business: undefined,
      api_business_annual: undefined,
      enterprise: undefined,
    };
    for (const [planKey, next] of Object.entries(expected)) assert.equal(recommendedPlanFor(planKey), next, planKey);
    // A row without a recognised plan key is not assumed to be free: offering
    // Pro to an unidentified paid caller would be a downgrade.
    for (const planKey of [undefined, 'pro', 'legacy_plan']) assert.equal(recommendedPlanFor(planKey), undefined, String(planKey));
    for (const next of Object.values(expected)) if (next) assert.ok(MCP_CHECKOUT_PLANS.includes(next));
  });
});

describe('denial checkout hints', () => {
  it('names the plan and tool on the three upgradeable denials for a free account', () => {
    for (const reason of ['allowance-exhausted', 'upgrade-required', 'quota-exceeded']) {
      const { data } = buildMcpStructuredDenial({ reason, limit: 5, sharedWithRestApi: false, upgradeFrom: 'free' });
      assert.equal(data.recommendedPlan, 'pro_monthly_mcp', reason);
      assert.equal(data.checkoutTool, 'start_upgrade', reason);
      assert.equal(
        data.upgradeUrl,
        reason === 'quota-exceeded' ? MCP_UPGRADE_URL : mcpFreeUpgradeUrl('refusal'),
        'free refusal denials point to /mcp-upgrade while quota-exceeded keeps /pro',
      );
    }
  });

  it('states the MCP-only Pro price and how to buy it on the free-account denials', () => {
    const price = (PRODUCT_CATALOG.pro_monthly_mcp.priceCents / 100).toFixed(2);
    for (const reason of ['allowance-exhausted', 'upgrade-required']) {
      const { data } = buildMcpStructuredDenial({ reason, upgradeFrom: 'free' });
      assert.match(data.nextStep, new RegExp(`\\$${price.replace('.', '\\.')} a month`), reason);
      assert.match(data.nextStep, /start_upgrade with plan "pro_monthly_mcp"/, reason);
    }
    assert.equal(checkoutProductIdForPlan('pro_monthly_mcp'), PRODUCT_CATALOG.pro_monthly_mcp.dodoProductId);
  });

  it('names no MCP price to a paid caller', () => {
    const { data } = buildMcpStructuredDenial({ reason: 'quota-exceeded', limit: 50, sharedWithRestApi: false, upgradeFrom: 'pro_monthly' });
    assert.doesNotMatch(data.nextStep, /pro_monthly_mcp|a month for accounts/);
  });

  it('names the plan but not the tool for a paid caller, whose step up the checkout guard refuses', () => {
    // Pro -> Pro Business and API Starter -> API Business are the same billing
    // family: a new checkout is refused while the current plan is active.
    for (const [upgradeFrom, plan] of [['pro_monthly', 'pro_business_monthly'], ['pro_annual', 'pro_business_monthly'], ['api_starter', 'api_business']]) {
      const { data } = buildMcpStructuredDenial({ reason: 'quota-exceeded', limit: 50, sharedWithRestApi: false, upgradeFrom });
      assert.equal(data.recommendedPlan, plan, upgradeFrom);
      assert.equal('checkoutTool' in data, false, upgradeFrom);
    }
  });

  it('omits the hint for a top plan, an unknown caller and the non-upgradeable reasons', () => {
    for (const denial of [
      { reason: 'quota-exceeded', limit: 250, sharedWithRestApi: false, upgradeFrom: 'pro_business_monthly' },
      { reason: 'quota-exceeded', limit: 10_000, sharedWithRestApi: false, upgradeFrom: 'api_business' },
      { reason: 'quota-exceeded', limit: 10_000, sharedWithRestApi: false },
      { reason: 'allowance-exhausted' },
      { reason: 'no-account', upgradeFrom: 'free' },
      { reason: 'lapsed-subscription', upgradeFrom: 'free' },
    ]) {
      const { data } = buildMcpStructuredDenial(denial);
      assert.equal('recommendedPlan' in data, false, JSON.stringify(denial));
      assert.equal('checkoutTool' in data, false, JSON.stringify(denial));
    }
  });

  it('keeps base messages byte-identical to the error catalog and enriches free-account messages', () => {
    const catalog = readFileSync(new URL('../docs/mcp-error-catalog.mdx', import.meta.url), 'utf8');
    const price = (PRODUCT_CATALOG.pro_monthly_mcp.priceCents / 100).toFixed(2);
    for (const denial of [
      { reason: 'allowance-exhausted', upgradeFrom: 'free' },
      { reason: 'upgrade-required', upgradeFrom: 'free' },
      { reason: 'quota-exceeded', limit: 50, sharedWithRestApi: false, upgradeFrom: 'pro_monthly' },
    ]) {
      const baseMessage = buildMcpStructuredDenial({ ...denial, upgradeFrom: undefined }).message;
      assert.ok(catalog.includes(`"message": "${baseMessage}"`), baseMessage);
      const { message } = buildMcpStructuredDenial(denial);
      if (denial.upgradeFrom === 'free') {
        assert.ok(message.startsWith(baseMessage), message);
        assert.ok(message.includes(`$${price}/mo`), message);
        assert.ok(message.includes(mcpFreeUpgradeUrl('refusal')), message);
      } else {
        assert.equal(message, baseMessage);
      }
    }
  });
});

describe('start_upgrade tool', () => {
  it('is listed, user-bound, quota-exempt, omits jmespath, has optional plan and is not read-only', async () => {
    const tool = TOOL_REGISTRY.find((entry) => entry.name === 'start_upgrade');
    assert.ok(tool);
    assert.equal(isQuotaExemptMetadataTool(tool), true);
    assert.equal(toolAccess(tool), 'free-account');
    assert.deepEqual(tool.inputSchema.required, []);
    assert.deepEqual(tool.inputSchema.properties.plan.enum, [...MCP_CHECKOUT_PLANS]);
    assert.equal(tool.annotations.readOnlyHint, false);
    assert.equal(tool.annotations.idempotentHint, false);
    assert.doesNotMatch(tool.description, /\$\d|mcp-upgrade|pro_monthly_mcp/i);
    const { deps } = fixture({ planKey: 'free' });
    const listed = await invoke(deps, { jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} });
    const advertised = listed.body.result.tools.find((entry) => entry.name === 'start_upgrade');
    assert.equal(advertised._meta['worldmonitor/access'], 'free-account');
    assert.equal(advertised.inputSchema.properties.jmespath, undefined);
  });

  for (const kind of ['pro', 'user_key']) {
    for (const planKey of ['free', 'pro_monthly']) {
      it(`returns a personal checkout link for a ${planKey} ${kind} caller without touching any meter`, async () => {
        const { deps, pipe, checkouts } = fixture({ planKey, kind });
        // A wm_ key works only on an API plan; Pro Business would lock it out.
        const plan = kind === 'user_key' ? 'api_business' : 'pro_business_monthly';
        const called = await invoke(deps, upgrade({ plan }));
        assert.equal(called.body.error, undefined, JSON.stringify(called.body.error));
        assert.deepEqual(called.body.result.structuredContent, {
          checkoutUrl: 'https://checkout.dodopayments.com/session/cks_test',
          plan,
          nextStep: called.body.result.structuredContent.nextStep,
        });
        assert.match(called.body.result.structuredContent.nextStep, /get_mcp_allowance/);
        assert.deepEqual(checkouts, [{ userId: PRO_USER_ID, productId: PRODUCT_CATALOG[plan].dodoProductId }]);
        assert.deepEqual(pipe.ops, [], 'neither the free allowance nor the daily quota is read or charged');
        assert.match(called.response.headers.get('Cache-Control'), /no-store/);
      });
    }
  }

  it('still works once the free allowance is spent', async () => {
    const { deps, pipe, checkouts } = fixture({ planKey: 'free', pipelineOpts: { initialCount: 5 } });
    const denied = await invoke(deps, callBody(FREE_ACCOUNT_CACHE_TOOL.name, {}));
    assert.equal(denied.body.error?.code, -32029);
    assert.equal(denied.body.error.data.recommendedPlan, 'pro_monthly_mcp');
    const opsBefore = pipe.ops.length;
    const called = await invoke(deps, upgrade({ plan: denied.body.error.data.recommendedPlan }));
    assert.equal(called.body.error, undefined);
    assert.equal(checkouts.length, 1);
    assert.equal(pipe.ops.length, opsBefore);
    assert.equal(pipe.count, 5);
  });

  it('refuses anonymous callers with the existing no-account denial and OAuth hint for start_upgrade', async () => {
    const { deps, checkouts } = fixture();
    const response = await mcpHandler(new Request(BASE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(upgrade({ plan: 'pro_monthly' })),
    }), deps);
    assert.equal(response.status, 401);
    assert.ok(response.headers.get('WWW-Authenticate'));
    const body = await response.json();
    assert.equal(body.error.code, -32001);
    assert.equal(body.error.data.reason, 'no-account');
    assert.match(body.error.data.nextStep, /Connect via OAuth/i);
    assert.match(body.error.data.nextStep, /start_upgrade/);
    assert.equal(checkouts.length, 0);

    // ChatGPT anonymous 401 never mentions start_upgrade or /mcp-upgrade.
    const cgRes = await mcpHandler(new Request(BASE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'openai-mcp/1.0.0' },
      body: JSON.stringify(upgrade({ plan: 'pro_monthly' })),
    }), deps);
    assert.equal(cgRes.status, 401);
    const cgRaw = await cgRes.text();
    assert.doesNotMatch(cgRaw, /start_upgrade|mcp-upgrade|\$\d/i);
  });

  it('defaults omitted plan to pro_monthly_mcp for free accounts and routes paid accounts safely without checkout', async () => {
    const free = fixture({ planKey: 'free' });
    const created = await invoke(free.deps, upgrade({}));
    assert.equal(created.body.error, undefined, JSON.stringify(created.body.error));
    assert.equal(created.body.result.structuredContent.plan, 'pro_monthly_mcp');
    assert.deepEqual(free.checkouts, [{ userId: PRO_USER_ID, productId: PRODUCT_CATALOG.pro_monthly_mcp.dodoProductId }]);

    // Free wm_ API-key caller omitting plan defaults to api_starter, and
    // passing pro_monthly_mcp explicitly is refused without creating a checkout.
    const freeKey = fixture({ planKey: 'free', kind: 'user_key' });
    const keyDefault = await invoke(freeKey.deps, upgrade({}));
    assert.equal(keyDefault.body.error, undefined, JSON.stringify(keyDefault.body.error));
    assert.equal(keyDefault.body.result.structuredContent.plan, 'api_starter');
    assert.deepEqual(freeKey.checkouts, [{ userId: PRO_USER_ID, productId: PRODUCT_CATALOG.api_starter.dodoProductId }]);

    // Every Pro plan (MCP price included) has apiAccess: false and would lock
    // the wm_ key out after payment, so a key caller may name only API plans.
    for (const proPlan of ['pro_monthly_mcp', 'pro_monthly', 'pro_annual', 'pro_business_monthly', 'pro_business_annual']) {
      const freeKeyPro = fixture({ planKey: 'free', kind: 'user_key' });
      const keyProRefused = await invoke(freeKeyPro.deps, upgrade({ plan: proPlan }));
      assert.equal(keyProRefused.body.error?.code, -32602, proPlan);
      assert.match(keyProRefused.body.error.message, /does not include wm_ API key access/, proPlan);
      assert.deepEqual(
        [...keyProRefused.body.error.data.plans].sort(),
        ['api_business', 'api_business_annual', 'api_starter', 'api_starter_annual'],
        proPlan,
      );
      assert.equal(freeKeyPro.checkouts.length, 0, `${proPlan} must not create a checkout for a wm_ key`);
    }

    const freeKeyApi = fixture({ planKey: 'free', kind: 'user_key' });
    const keyApi = await invoke(freeKeyApi.deps, upgrade({ plan: 'api_business' }));
    assert.equal(keyApi.body.error, undefined, JSON.stringify(keyApi.body.error));
    assert.deepEqual(freeKeyApi.checkouts, [{ userId: PRO_USER_ID, productId: PRODUCT_CATALOG.api_business.dodoProductId }]);

    const freeKeyUnknown = fixture({ planKey: 'free', kind: 'user_key' });
    const keyUnknown = await invoke(freeKeyUnknown.deps, upgrade({ plan: 'nope' }));
    assert.equal(keyUnknown.body.error?.code, -32602);
    assert.match(keyUnknown.body.error.message, /Unknown plan/);
    assert.equal(keyUnknown.body.error.data.plans.includes('pro_monthly'), false);

    for (const planKey of ['pro_monthly', 'api_starter', 'pro_business_monthly']) {
      const paid = fixture({ planKey });
      const refused = await invoke(paid.deps, upgrade({}));
      assert.equal(refused.body.error?.code, -32002, planKey);
      assert.equal(refused.body.error?.data?.reason, 'already-subscribed', planKey);
      assert.equal(paid.checkouts.length, 0, `${planKey} must not create a duplicate checkout`);
    }
  });

  it('refuses an operator key, which has no account to bill', async () => {
    const { deps, checkouts } = fixture({ kind: 'env_key' });
    process.env.WORLDMONITOR_VALID_KEYS = 'operator-key';
    const called = await invoke(deps, upgrade({ plan: 'pro_monthly' }));
    assert.equal(called.body.error?.code, -32002);
    assert.equal(checkouts.length, 0);
  });

  it('rejects an unknown plan or extra argument before any checkout', async () => {
    for (const args of [{ plan: 'enterprise' }, { plan: 'free' }, { plan: 7 }, { plan: 'pro_monthly', userId: 'someone-else' }, { plan: 'pro_monthly', panel_request: {} }]) {
      const { deps, checkouts } = fixture();
      const called = await invoke(deps, upgrade(args));
      assert.equal(called.body.error?.code, -32602, JSON.stringify(args));
      assert.equal(checkouts.length, 0);
    }
    const { deps } = fixture();
    const unknown = await invoke(deps, upgrade({ plan: 'platinum' }));
    assert.deepEqual(unknown.body.error.data.plans, [...MCP_CHECKOUT_PLANS]);
  });

  it('refuses a jmespath projection before creating a session', async () => {
    // The session and a checkout admission are spent before a projection would
    // run, so a narrowing or broken expression would lose the only checkoutUrl.
    for (const jmespath of ['plan', 'not a [valid', 3]) {
      const { deps, checkouts } = fixture();
      const called = await invoke(deps, upgrade({ plan: 'pro_monthly', jmespath }));
      assert.equal(called.body.error?.code, -32602, String(jmespath));
      assert.equal(checkouts.length, 0);
    }
  });

  it('turns an existing subscription into a structured refusal with the right next step', async () => {
    const subscription = { planKey: 'pro_monthly', displayName: 'Pro Monthly', status: 'active', currentPeriodEnd: 1_800_000_000_000 };
    const { deps } = fixture({ outcome: { kind: 'already-subscribed', message: 'A Pro Monthly subscription already exists for this account.', subscription } });
    const called = await invoke(deps, upgrade({ plan: 'pro_business_monthly' }));
    assert.equal(called.response.status, 200);
    assert.equal(called.body.error.code, -32002);
    assert.equal(called.body.error.data.reason, 'already-subscribed');
    assert.deepEqual(called.body.error.data.subscription, subscription);
    assert.match(called.body.error.data.nextStep, /prorated upgrade on the same subscription/);

    const starter = fixture({ outcome: { kind: 'already-subscribed', message: 'exists', subscription: { ...subscription, planKey: 'api_starter' } } });
    const api = await invoke(starter.deps, upgrade({ plan: 'api_business' }));
    assert.match(api.body.error.data.nextStep, /prorated plan change/);

    const same = fixture({ outcome: { kind: 'already-subscribed', message: 'exists', subscription: null } });
    const plain = await invoke(same.deps, upgrade({ plan: 'pro_monthly' }));
    assert.equal(plain.body.error.data.subscription, null);
    assert.match(plain.body.error.data.nextStep, /already has this subscription/);

    const samePlan = fixture({ outcome: { kind: 'already-subscribed', message: 'exists', subscription } });
    const repeat = await invoke(samePlan.deps, upgrade({ plan: 'pro_monthly' }));
    assert.match(repeat.body.error.data.nextStep, /already has this subscription/);
  });

  it('names the covering plan when an MCP-only offer is refused across families', async () => {
    const subscription = { planKey: 'api_starter', displayName: 'API Starter', status: 'active', currentPeriodEnd: 1_800_000_000_000 };
    const { deps } = fixture({ planKey: 'free', outcome: { kind: 'already-subscribed', message: 'exists', subscription } });
    const called = await invoke(deps, upgrade({ plan: 'pro_monthly_mcp' }));
    assert.equal(called.body.error.data.reason, 'already-subscribed');
    assert.match(called.body.error.data.nextStep, /existing API Starter subscription already covers it/);
    assert.doesNotMatch(called.body.error.data.nextStep, /already has this subscription/);
  });

  it('answers a product the relay no longer sells with the accepted plan list', async () => {
    const { deps } = fixture({ outcome: { kind: 'invalid-product' } });
    const called = await invoke(deps, upgrade({ plan: 'pro_monthly' }));
    assert.equal(called.body.error.code, -32602);
    assert.deepEqual(called.body.error.data.plans, [...MCP_CHECKOUT_PLANS]);
  });

  it('reports a pending payment without creating another session', async () => {
    const { deps } = fixture({ outcome: { kind: 'payment-in-progress', message: 'A Pro Monthly payment is already in progress for this account.' } });
    const called = await invoke(deps, upgrade({ plan: 'pro_monthly' }));
    assert.equal(called.body.error.code, -32002);
    assert.equal(called.body.error.data.reason, 'payment-in-progress');
  });

  it('maps the checkout rate limit to 429 / -32029 with Retry-After', async () => {
    const { deps } = fixture({ outcome: { kind: 'rate-limited', retryAfterSeconds: 420 } });
    const called = await invoke(deps, upgrade({ plan: 'pro_monthly' }));
    assert.equal(called.response.status, 429);
    assert.equal(called.response.headers.get('Retry-After'), '420');
    assert.equal(called.body.error.code, -32029);
    assert.equal(called.body.error.data.reason, 'checkout-rate-limited');
  });

  it('answers relay failure with a retryable 503, never a link', async () => {
    for (const outcome of [{ kind: 'unavailable', cause: 'relay-500' }, new Error('boom')]) {
      const { deps } = fixture({ outcome });
      const called = await invoke(deps, upgrade({ plan: 'pro_monthly' }));
      assert.equal(called.response.status, 503);
      assert.equal(called.response.headers.get('Retry-After'), '5');
      assert.equal(called.body.error.code, -32603);
      assert.equal(called.body.result, undefined);
    }
  });
});

describe('denials raised by dispatch carry the hint', () => {
  it('allowance-exhausted and upgrade-required offer pro_monthly_mcp for free OAuth callers but not free wm_ API keys', async () => {
    const markedPro = [];
    const { deps: proExhaustedDeps } = fixture({
      planKey: 'free',
      kind: 'pro',
      pipelineOpts: { initialCount: 5 },
      markMcpEligibleUser: async (uid) => { markedPro.push(uid); },
    });
    const exhausted = await invoke(proExhaustedDeps, callBody(FREE_ACCOUNT_CACHE_TOOL.name, {}));
    assert.equal(exhausted.body.error.data.reason, 'allowance-exhausted');
    assert.ok(exhausted.body.error.message.startsWith('Free-account MCP allowance exhausted for today.'));
    assert.ok(exhausted.body.error.message.includes(mcpFreeUpgradeUrl('refusal')));
    assert.equal(exhausted.body.error.data.recommendedPlan, 'pro_monthly_mcp');
    assert.equal(exhausted.body.error.data.checkoutTool, 'start_upgrade');
    assert.deepEqual(markedPro, [PRO_USER_ID]);

    const gated = await invoke(fixture({ planKey: 'free', kind: 'pro' }).deps, callBody(SUBSCRIPTION_TOOL.name, {}));
    assert.equal(gated.body.error.data.reason, 'upgrade-required');
    assert.equal(gated.body.error.data.recommendedPlan, 'pro_monthly_mcp');
    assert.equal(gated.body.error.data.checkoutTool, 'start_upgrade');

    // Free user_key (wm_) callers must NOT be offered pro_monthly_mcp (apiAccess: false)
    // because buying it would lock their wm_ API key out on the next call.
    const markedKey = [];
    const { deps: keyExhaustedDeps } = fixture({
      planKey: 'free',
      kind: 'user_key',
      pipelineOpts: { initialCount: 5 },
      markMcpEligibleUser: async (uid) => { markedKey.push(uid); },
    });
    const keyExhausted = await invoke(keyExhaustedDeps, callBody(FREE_ACCOUNT_CACHE_TOOL.name, {}));
    assert.equal(keyExhausted.body.error.data.reason, 'allowance-exhausted');
    assert.equal(keyExhausted.body.error.data.recommendedPlan, undefined);
    assert.equal(keyExhausted.body.error.data.checkoutTool, undefined);
    assert.equal(keyExhausted.body.error.data.upgradeUrl, `${MCP_UPGRADE_URL}#api`);
    assert.deepEqual(markedKey, []);

    const keyGated = await invoke(
      fixture({
        planKey: 'free',
        kind: 'user_key',
        markMcpEligibleUser: async (uid) => { markedKey.push(uid); },
      }).deps,
      callBody(SUBSCRIPTION_TOOL.name, {}),
    );
    assert.equal(keyGated.body.error.data.reason, 'upgrade-required');
    assert.equal(keyGated.body.error.data.recommendedPlan, undefined);
    assert.equal(keyGated.body.error.data.checkoutTool, undefined);
    assert.equal(keyGated.body.error.data.upgradeUrl, `${MCP_UPGRADE_URL}#api`);
    assert.deepEqual(markedKey, []);
  });

  // A free wm_ key cannot be upgraded by buying Pro: every Pro plan has
  // apiAccess: false, so the key is refused after payment. The refusal must
  // name an API plan, as start_upgrade's default (api_starter) does.
  it('points a free wm_ key at an API plan, not Pro, on every envelope', async () => {
    const travelTool = TOOL_REGISTRY.find((tool) => tool._planFeature === 'travelRiskAssessment');
    const API_PLANS_URL = `${MCP_UPGRADE_URL}#api`;
    const cases = [
      { tool: FREE_ACCOUNT_CACHE_TOOL, pipelineOpts: { initialCount: 5 }, reason: 'allowance-exhausted', plan: /api_starter/ },
      { tool: SUBSCRIPTION_TOOL, reason: 'upgrade-required', plan: /api_starter/ },
      { tool: travelTool, reason: 'upgrade-required', plan: /API Business/ },
    ];
    for (const { tool, pipelineOpts, reason, plan } of cases) {
      const label = `${tool.name} ${reason}`;
      const legacy = await invoke(fixture({ planKey: 'free', kind: 'user_key', pipelineOpts }).deps, callBody(tool.name, {}));
      const { message, data } = legacy.body.error;
      assert.equal(data.reason, reason, label);
      assert.doesNotMatch(message, /\bPro subscription\b/, label);
      assert.doesNotMatch(data.nextStep, /upgrade to Pro\b|subscribe to Pro\b|Pro Business/, label);
      assert.match(data.nextStep, plan, label);
      assert.equal(data.upgradeUrl, API_PLANS_URL, label);
      assert.equal(data.recommendedPlan, undefined, label);

      const modern = await mcpHandler(
        proReq('POST', callBody(tool.name, {}), { 'MCP-Protocol-Version': '2025-11-25', 'User-Agent': 'codex-mcp-client/1.0' }),
        fixture({ planKey: 'free', kind: 'user_key', pipelineOpts }).deps,
      );
      const result = (await modern.json()).result;
      const refusal = result._meta['worldmonitor/refusal'];
      assert.equal(result.isError, true, label);
      assert.equal(refusal.reason, reason, label);
      assert.doesNotMatch(result.content[0].text, /\bPro subscription\b|upgrade to Pro\b|subscribe to Pro\b|Upgrade to Pro Business/, label);
      assert.match(result.content[0].text, plan, label);
      assert.equal(refusal.upgradeUrl, API_PLANS_URL, label);
      if (refusal.ctaLabel !== undefined) assert.equal(refusal.ctaLabel, 'View API plans', label);

      // ChatGPT keeps the inform-only posture: no plan link, no Pro claim.
      const chatGpt = await mcpHandler(
        proReq('POST', callBody(tool.name, {}), { 'MCP-Protocol-Version': '2025-11-25', 'User-Agent': 'openai-mcp/1.0.0' }),
        fixture({ planKey: 'free', kind: 'user_key', pipelineOpts }).deps,
      );
      const cgText = JSON.stringify(await chatGpt.json());
      assert.doesNotMatch(cgText, /worldmonitor\.app\/pro|start_upgrade|\bPro subscription\b|\$\d/, label);
    }

    // #12443: ChatGPT's plan-feature refusal keeps the plan fact for OAuth too.
    const cgOauth = await mcpHandler(
      proReq('POST', callBody(travelTool.name, {}), { 'MCP-Protocol-Version': '2025-11-25', 'User-Agent': 'openai-mcp/1.0.0' }),
      fixture({ planKey: 'free', kind: 'pro' }).deps,
    );
    const cgRefusal = (await cgOauth.json()).result._meta['worldmonitor/refusal'];
    assert.equal(cgRefusal.planFeature, 'travelRiskAssessment');
    assert.match(cgRefusal.message, /^Travel risk assessment drafts are included in the Pro Business/);

    // OAuth free accounts keep the MCP Pro offer unchanged.
    const oauth = await invoke(fixture({ planKey: 'free', kind: 'pro' }).deps, callBody(SUBSCRIPTION_TOOL.name, {}));
    assert.match(oauth.body.error.message, /^This tool requires a WorldMonitor Pro subscription\. Upgrade at the \$14\.99\/mo MCP Pro rate/);
    assert.equal(oauth.body.error.data.recommendedPlan, 'pro_monthly_mcp');
  });

  it('a lapsed paid row on the free allowance is still upgraded as free', async () => {
    const { deps, pipe } = makeProDeps({
      getEntitlements: async () => ({ planKey: 'pro_monthly', features: { tier: 0, mcpAccess: false }, validUntil: 0, billingStatus: 'subscription_lapsed' }),
      pipelineOpts: { initialCount: 5 },
    });
    const exhausted = await invoke(deps, callBody(FREE_ACCOUNT_CACHE_TOOL.name, {}));
    assert.equal(exhausted.body.error.data.reason, 'allowance-exhausted', JSON.stringify(exhausted.body.error));
    assert.equal(exhausted.body.error.data.recommendedPlan, 'pro_monthly_mcp');
    assert.ok(pipe.ops.length > 0);
  });

  it('quota-exceeded names the next plan for a capped paid caller and nothing for the top plan', async () => {
    const capped = fixture({ planKey: 'pro_monthly', pipelineOpts: { initialCount: 50 } });
    const denied = await invoke(capped.deps, callBody(FREE_ACCOUNT_CACHE_TOOL.name, {}));
    assert.equal(denied.body.error.data.reason, 'quota-exceeded');
    assert.equal(denied.body.error.message, 'Daily MCP quota exceeded (50/day). Resets at next UTC midnight.');
    assert.equal(denied.body.error.data.recommendedPlan, 'pro_business_monthly');
    assert.equal('checkoutTool' in denied.body.error.data, false);

    const top = fixture({ planKey: 'pro_business_monthly', pipelineOpts: { initialCount: 50 } });
    const topDenied = await invoke(top.deps, callBody(FREE_ACCOUNT_CACHE_TOOL.name, {}));
    assert.equal(topDenied.body.error.data.reason, 'quota-exceeded');
    assert.equal('recommendedPlan' in topDenied.body.error.data, false);
  });

  it('resources/read of a data template carries the same hint as the tool call', async () => {
    // The country-risk template reads a subscription tool, so a free account
    // meets upgrade-required here; a capped Pro caller meets quota-exceeded.
    const { deps } = fixture({ planKey: 'free' });
    const read = await invoke(deps, { jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: 'worldmonitor://countries/us/risk' } });
    assert.equal(read.body.error?.data?.reason, 'upgrade-required', JSON.stringify(read.body.error));
    assert.equal(read.body.error.data.recommendedPlan, 'pro_monthly_mcp');
    assert.equal(read.body.error.data.checkoutTool, 'start_upgrade');

    const capped = fixture({ planKey: 'pro_monthly', pipelineOpts: { initialCount: 50 } });
    const quota = await invoke(capped.deps, { jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: 'worldmonitor://countries/us/risk' } });
    assert.equal(quota.body.error?.data?.reason, 'quota-exceeded', JSON.stringify(quota.body.error));
    assert.equal(quota.body.error.data.recommendedPlan, 'pro_business_monthly');
  });
});

describe('allowance after payment', () => {
  it('reports the paid budget on the next call with the same credential', async () => {
    // The entitlement webhook rewrites the cached row; nothing on the MCP side
    // may hold the free verdict past that.
    let paid = false;
    const { deps } = makeProDeps({ getEntitlements: async () => entitlement(paid ? 'pro_monthly' : 'free') });
    const before = await invoke(deps, callBody('get_mcp_allowance', {}));
    assert.equal(before.body.result.structuredContent.access, 'free-account');
    assert.equal(before.body.result.structuredContent.limit, 5);
    paid = true;
    const after = await invoke(deps, callBody('get_mcp_allowance', {}));
    assert.equal(after.body.result.structuredContent.access, 'subscription');
    assert.equal(after.body.result.structuredContent.limit, 50);
  });
});

describe('production checkout relay', () => {
  function relayFixture(response) {
    const requests = [];
    const fetchImpl = async (url, init) => {
      requests.push({ url: String(url), init });
      if (response instanceof Error) throw response;
      return response;
    };
    return { requests, fetchImpl };
  }

  beforeEach(() => {
    process.env.CONVEX_SITE_URL = 'https://convex.example.site';
    process.env.CONVEX_TENANT_RELAY_SECRET = 'relay-secret';
  });

  it('sends the verified user, the product and the MCP campaign marker to the shared relay', async () => {
    const { requests, fetchImpl } = relayFixture(Response.json({ checkout_url: 'https://checkout.dodopayments.com/s/1' }));
    const outcome = await relayMcpCheckout({ userId: 'user_1', productId: 'pdt_x' }, fetchImpl);
    assert.deepEqual(outcome, { kind: 'created', checkoutUrl: 'https://checkout.dodopayments.com/s/1' });
    assert.equal(requests[0].url, 'https://convex.example.site/relay/create-checkout');
    assert.equal(requests[0].init.headers.Authorization, 'Bearer relay-secret');
    assert.ok(requests[0].init.headers['User-Agent']);
    assert.deepEqual(JSON.parse(requests[0].init.body), {
      userId: 'user_1',
      productId: 'pdt_x',
      attributionSource: MCP_ATTRIBUTION_SOURCE,
      checkoutChannel: 'mcp',
      returnUrl: MCP_FREE_UPGRADE_RETURN_URL,
    });
  });

  it('classifies every relay answer', async () => {
    const cases = [
      [Response.json({ error: 'ACTIVE_SUBSCRIPTION_EXISTS', message: 'exists', subscription: { planKey: 'pro_monthly', displayName: 'Pro Monthly', status: 'active', currentPeriodEnd: 1 } }, { status: 409 }), 'already-subscribed'],
      [Response.json({ error: 'ACTIVE_SUBSCRIPTION_EXISTS', message: 'paid access', subscription: null, entitlementPlanKey: 'pro_pass_30d', hasBillingPortal: false }, { status: 409 }), 'already-subscribed'],
      [Response.json({ error: 'PAYMENT_IN_PROGRESS', message: 'pending' }, { status: 409 }), 'payment-in-progress'],
      [Response.json({ error: 'ACCOUNT_DELETION_IN_PROGRESS', message: 'deleting' }, { status: 409 }), 'account-deletion-in-progress'],
      [Response.json({ error: 'CHECKOUT_RATE_LIMITED' }, { status: 429, headers: { 'Retry-After': '42' } }), 'rate-limited'],
      [Response.json({ error: 'INVALID_CHECKOUT_PRODUCT' }, { status: 400 }), 'invalid-product'],
      [Response.json({ error: 'Operation failed' }, { status: 500 }), 'unavailable'],
      [Response.json({ error: 'OTHER' }, { status: 409 }), 'unavailable'],
      [Response.json({}), 'unavailable'],
      [Response.json({ checkout_url: 'http://insecure.example/s' }), 'unavailable'],
      [new Response('not json', { status: 200 }), 'unavailable'],
      [new Error('network down'), 'unavailable'],
    ];
    for (const [response, kind] of cases) {
      const { fetchImpl } = relayFixture(response);
      const outcome = await relayMcpCheckout({ userId: 'u', productId: 'p' }, fetchImpl);
      assert.equal(outcome.kind, kind, JSON.stringify(outcome));
      if (kind === 'rate-limited') assert.equal(outcome.retryAfterSeconds, 42);
      if (kind === 'already-subscribed' && outcome.subscription) assert.equal(outcome.subscription.planKey, 'pro_monthly');
      if (kind === 'already-subscribed' && outcome.subscription === null) {
        assert.equal(outcome.entitlementPlanKey, 'pro_pass_30d');
        assert.equal(outcome.hasBillingPortal, false);
      }
    }
  });

  it('refuses subscription-less paid entitlements without pointing at a billing portal', async () => {
    const { deps } = fixture({
      planKey: 'free',
      outcome: {
        kind: 'already-subscribed',
        message: 'This account already has active paid access.',
        subscription: null,
        entitlementPlanKey: 'pro_pass_30d',
        hasBillingPortal: false,
      },
    });
    const called = await invoke(deps, upgrade({ plan: 'pro_monthly_mcp' }));
    assert.equal(called.response.status, 200);
    assert.equal(called.body.error.code, -32002);
    assert.equal(called.body.error.data.reason, 'already-subscribed');
    assert.equal(called.body.error.data.subscription, null);
    assert.equal(called.body.error.data.entitlementPlanKey, 'pro_pass_30d');
    assert.equal(called.body.error.data.hasBillingPortal, false);
    assert.doesNotMatch(called.body.error.data.nextStep, /Manage Billing/i);
  });

  it('refuses account-deletion-in-progress as terminal -32002 rather than retryable 503', async () => {
    const { deps } = fixture({
      planKey: 'free',
      outcome: {
        kind: 'account-deletion-in-progress',
        message: 'This account is scheduled for deletion and cannot start a new checkout.',
      },
    });
    const called = await invoke(deps, upgrade({ plan: 'pro_monthly_mcp' }));
    assert.equal(called.response.status, 200);
    assert.equal(called.response.headers.get('Retry-After'), null);
    assert.equal(called.body.error.code, -32002);
    assert.equal(called.body.error.data.reason, 'account-deletion-in-progress');
  });

  it('does not call out when the relay is unconfigured', async () => {
    delete process.env.CONVEX_SITE_URL;
    delete process.env.CONVEX_URL;
    const { requests, fetchImpl } = relayFixture(Response.json({}));
    assert.deepEqual(await relayMcpCheckout({ userId: 'u', productId: 'p' }, fetchImpl), { kind: 'unavailable', cause: 'relay-unconfigured' });
    assert.equal(requests.length, 0);
  });
});

// A Pro holder asking for API Starter is quoted the in-place switch, never
// sold a second subscription, and nothing is charged by the tool call.
describe('start_upgrade for API Starter', () => {
  function switchFixture({ planKey = 'pro_monthly', verdict = { kind: 'switch-in-place' } } = {}) {
    const f = fixture({ planKey });
    const previews = [];
    f.deps.previewApiStarterSwitch = async (input) => {
      previews.push(input);
      if (verdict instanceof Error) throw verdict;
      return verdict;
    };
    return { ...f, previews };
  }

  for (const plan of ['api_starter', 'api_starter_annual']) {
    it(`refuses a Pro holder a second subscription and names the switch (${plan})`, async () => {
      const { deps, checkouts, previews, pipe } = switchFixture();
      const called = await invoke(deps, upgrade({ plan }));
      assert.equal(called.response.status, 200);
      assert.equal(called.body.error.code, -32002);
      assert.equal(called.body.error.data.reason, 'switch-in-place');
      assert.equal(called.body.error.data.switchUrl, 'https://www.worldmonitor.app/dashboard?settings=account');
      assert.match(called.body.error.data.nextStep, /https:\/\/www\.worldmonitor\.app\/dashboard/);
      assert.match(called.body.error.data.nextStep, /Settings, Account/);
      assert.match(called.body.error.data.nextStep, /Switch to API Starter/);
      assert.match(called.body.error.data.nextStep, /this tool does not charge/);
      assert.equal(called.body.result, undefined);
      assert.deepEqual(previews, [{ userId: PRO_USER_ID }]);
      assert.deepEqual(checkouts, [], 'no checkout session is created');
      assert.deepEqual(pipe.ops, []);
    });
  }

  it('sends a cancel-scheduled Pro to the billing portal first', async () => {
    const { deps, checkouts } = switchFixture({ verdict: { kind: 'resume-first' } });
    const called = await invoke(deps, upgrade({ plan: 'api_starter' }));
    assert.equal(called.body.error.code, -32002);
    assert.equal(called.body.error.data.reason, 'pro-cancel-scheduled');
    assert.match(called.body.error.data.nextStep, /Manage Billing/);
    assert.match(called.body.error.data.nextStep, /then switch to API Starter/);
    assert.deepEqual(checkouts, []);
  });

  it('sells API Starter as before to an account with no Pro to switch', async () => {
    for (const planKey of ['free', 'pro_business_monthly', 'pro_monthly']) {
      const { deps, checkouts } = switchFixture({ planKey, verdict: { kind: 'not-switchable' } });
      const called = await invoke(deps, upgrade({ plan: 'api_starter' }));
      assert.equal(called.body.error, undefined, planKey);
      assert.equal(called.body.result.structuredContent.plan, 'api_starter');
      assert.deepEqual(checkouts, [{ userId: PRO_USER_ID, productId: PRODUCT_CATALOG.api_starter.dodoProductId }]);
    }
  });

  // An older Convex has no relay (404), or the relay is down. A caller whose
  // entitlement names an individual Pro may hold one, so the tool refuses to
  // sell a second subscription and asks to retry; anyone else buys as before.
  it('answers an unknown switch state with a retryable 503 for a Pro-entitled caller', async () => {
    for (const planKey of ['pro_monthly', 'pro_monthly_mcp', 'pro_annual']) {
      for (const verdict of [{ kind: 'unknown', cause: 'relay-404' }, new Error('boom')]) {
        const { deps, checkouts } = switchFixture({ planKey, verdict });
        const called = await invoke(deps, upgrade({ plan: 'api_starter' }));
        assert.equal(called.response.status, 503, planKey);
        assert.equal(called.response.headers.get('Retry-After'), '5');
        assert.equal(called.body.error.code, -32603);
        assert.deepEqual(checkouts, []);
      }
    }
  });

  it('sells API Starter on an unknown switch state to a caller with no Pro entitlement', async () => {
    for (const planKey of ['free', 'pro_business_monthly']) {
      const { deps, checkouts } = switchFixture({ planKey, verdict: { kind: 'unknown', cause: 'relay-404' } });
      const called = await invoke(deps, upgrade({ plan: 'api_starter' }));
      assert.equal(called.body.error, undefined, planKey);
      assert.equal(checkouts.length, 1);
    }
  });

  it('never asks about the switch for other plans', async () => {
    const { deps, previews, checkouts } = switchFixture();
    await invoke(deps, upgrade({ plan: 'pro_business_monthly' }));
    await invoke(deps, upgrade({ plan: 'api_business' }));
    assert.deepEqual(previews, []);
    assert.equal(checkouts.length, 2);
  });
});

describe('production API Starter switch preview relay', () => {
  beforeEach(() => {
    process.env.CONVEX_SITE_URL = 'https://convex.example.site';
    process.env.CONVEX_TENANT_RELAY_SECRET = 'relay-secret';
  });

  const relay = (response) => {
    const requests = [];
    const fetchImpl = async (url, init) => {
      requests.push({ url: String(url), init });
      if (response instanceof Error) throw response;
      return response;
    };
    return { requests, fetchImpl };
  };

  it('asks the switch relay for a quote only, as the verified user', async () => {
    const { requests, fetchImpl } = relay(Response.json({ kind: 'preview', toPlanKey: 'api_starter', chargeAmount: 6012, currency: 'USD' }));
    assert.deepEqual(await relayApiStarterSwitchPreview({ userId: 'user_1' }, fetchImpl), { kind: 'switch-in-place' });
    assert.equal(requests[0].url, 'https://convex.example.site/relay/api-starter-switch');
    assert.equal(requests[0].init.headers.Authorization, 'Bearer relay-secret');
    assert.ok(requests[0].init.headers['User-Agent']);
    assert.deepEqual(JSON.parse(requests[0].init.body), { userId: 'user_1', confirm: false });
  });

  it('classifies every relay answer', async () => {
    const refusal = (error, status = 409) => Response.json({ error }, { status });
    const cases = [
      [refusal('NO_UPGRADEABLE_PRO'), 'not-switchable'],
      [refusal('ALREADY_API_PLAN'), 'not-switchable'],
      [refusal('ACCOUNT_DELETION_IN_PROGRESS'), 'not-switchable'],
      [refusal('PRO_CANCEL_SCHEDULED'), 'resume-first'],
      [refusal('UPGRADE_RATE_LIMITED'), 'switch-in-place'],
      [refusal('UPGRADE_IN_PROGRESS'), 'switch-in-place'],
      [refusal('DODO_PLAN_CHANGE_ERROR', 502), 'switch-in-place'],
      [Response.json({ kind: 'preview', toPlanKey: 'pro_business_monthly' }), 'unknown'],
      [Response.json({ kind: 'upgraded', toPlanKey: 'api_starter' }), 'unknown'],
      [new Response('No matching routes found', { status: 404 }), 'unknown'],
      [refusal('Operation failed', 500), 'unknown'],
      [refusal('UNAUTHORIZED', 401), 'unknown'],
      [new Response('not json', { status: 200 }), 'unknown'],
      [new Error('network down'), 'unknown'],
    ];
    for (const [response, kind] of cases) {
      const { fetchImpl } = relay(response);
      const verdict = await relayApiStarterSwitchPreview({ userId: 'u' }, fetchImpl);
      assert.equal(verdict.kind, kind, JSON.stringify(verdict));
    }
  });

  // The quote and a following checkout (15 s) share an edge response that
  // must start within 25 s.
  it('gives up on the quote in time for a checkout to fit the edge budget', async () => {
    const seen = [];
    const fetchImpl = async (_url, init) => {
      seen.push(init.signal);
      throw new DOMException('The operation timed out.', 'TimeoutError');
    };
    const verdict = await relayApiStarterSwitchPreview({ userId: 'u' }, fetchImpl);
    assert.deepEqual(verdict, { kind: 'unknown', cause: 'TimeoutError' });
    assert.ok(seen[0] instanceof AbortSignal);
    const source = readFileSync(new URL('../api/mcp/checkout.ts', import.meta.url), 'utf8');
    const preview = Number(source.match(/SWITCH_PREVIEW_RELAY_TIMEOUT_MS = ([\d_]+)/)[1].replace(/_/g, ''));
    const checkout = Number(source.match(/CHECKOUT_RELAY_TIMEOUT_MS = ([\d_]+)/)[1].replace(/_/g, ''));
    assert.ok(preview + checkout < 25_000, `${preview} + ${checkout}`);
  });

  it('does not call out when the relay is unconfigured', async () => {
    delete process.env.CONVEX_SITE_URL;
    delete process.env.CONVEX_URL;
    const { requests, fetchImpl } = relay(Response.json({}));
    assert.deepEqual(await relayApiStarterSwitchPreview({ userId: 'u' }, fetchImpl), { kind: 'unknown', cause: 'relay-unconfigured' });
    assert.equal(requests.length, 0);
  });
});

describe('2025-11-25+ and 2026-07-28 HTTP 200 isError refusals', () => {
  it('returns HTTP 200 isError without structuredContent for free non-ChatGPT upgrade-required and writes eligible marker', async () => {
    process.env.MCP_PROTOCOL_2026_07_28 = 'on';
    const marked = [];
    const { deps } = fixture({ planKey: 'free' });
    deps.markMcpEligibleUser = async (userId) => { marked.push(userId); };

    // 2025-11-25
    const res2025 = await mcpHandler(
      proReq('POST', callBody(SUBSCRIPTION_TOOL.name, {}), {
        'MCP-Protocol-Version': '2025-11-25',
        'User-Agent': 'codex-mcp-client/1.0',
      }),
      deps,
    );
    assert.equal(res2025.status, 200);
    const body2025 = await res2025.json();
    assert.equal(body2025.error, undefined);
    assert.equal(body2025.result.isError, true);
    assert.equal(body2025.result.structuredContent, undefined);
    assert.match(body2025.result.content[0].text, /\$14\.99\/mo/);
    assert.match(body2025.result.content[0].text, /https:\/\/www\.worldmonitor\.app\/mcp-upgrade/);
    assert.equal(body2025.result._meta['worldmonitor/refusal'].reason, 'upgrade-required');
    assert.equal(body2025.result._meta['worldmonitor/refusal'].recommendedPlan, 'pro_monthly_mcp');
    assert.equal(body2025.result._meta['worldmonitor/refusal'].checkoutTool, 'start_upgrade');
    assert.deepEqual(marked, [PRO_USER_ID]);

    // 2026-07-28 modern era
    const res2026 = await mcpHandler(
      proReq('POST', {
        jsonrpc: '2.0',
        id: 22,
        method: 'tools/call',
        params: {
          name: SUBSCRIPTION_TOOL.name,
          arguments: {},
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }, {
        'MCP-Protocol-Version': '2026-07-28',
        'Mcp-Method': 'tools/call',
        'Mcp-Name': SUBSCRIPTION_TOOL.name,
        'User-Agent': CHECKOUT_CLIENT_UA,
      }),
      deps,
    );
    assert.equal(res2026.status, 200);
    const body2026 = await res2026.json();
    assert.equal(body2026.result.isError, true);
    assert.equal(body2026.result.structuredContent, undefined);
    assert.match(body2026.result.content[0].text, /\$14\.99\/mo/);
    assert.match(body2026.result.content[0].text, /https:\/\/www\.worldmonitor\.app\/mcp-upgrade/);
  });

  it('returns HTTP 200 isError with resetsAt, retryAfterSeconds and non-retry copy on allowance-exhausted', async () => {
    const { deps } = fixture({ planKey: 'free', pipelineOpts: { initialCount: 5 } });
    const res = await mcpHandler(
      proReq('POST', callBody(FREE_ACCOUNT_CACHE_TOOL.name, {}), {
        'MCP-Protocol-Version': '2025-11-25',
        'User-Agent': CHECKOUT_CLIENT_UA,
      }),
      deps,
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.result.isError, true);
    assert.equal(body.result.structuredContent, undefined);
    const refusal = body.result._meta['worldmonitor/refusal'];
    assert.equal(refusal.reason, 'allowance-exhausted');
    assert.equal(typeof refusal.resetsAt, 'string');
    assert.equal(typeof refusal.retryAfterSeconds, 'number');
    assert.ok(refusal.retryAfterSeconds > 0);
    assert.match(body.result.content[0].text, /Do not retry/i);
    assert.match(body.result.content[0].text, /https:\/\/www\.worldmonitor\.app\/mcp-upgrade/);
  });

  it('points paymentFailed free accounts to billing portal with zero $14.99 or /mcp-upgrade offer', async () => {
    const marked = [];
    const { deps } = makeProDeps({
      getEntitlements: async () => ({
        planKey: 'pro_monthly',
        features: { tier: 0, mcpAccess: false },
        validUntil: 0,
        billingStatus: 'payment_failed',
      }),
    });
    deps.markMcpEligibleUser = async (userId) => { marked.push(userId); };
    const res = await mcpHandler(
      proReq('POST', callBody(SUBSCRIPTION_TOOL.name, {}), {
        'MCP-Protocol-Version': '2025-11-25',
        'User-Agent': CHECKOUT_CLIENT_UA,
      }),
      deps,
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.result.isError, true);
    assert.equal(body.result.structuredContent, undefined);
    const raw = JSON.stringify(body);
    assert.match(raw, /dashboard\?billing=portal/);
    assert.doesNotMatch(raw, /\$14\.99|mcp-upgrade|pro_monthly_mcp|start_upgrade/i);
    assert.deepEqual(marked, []);
  });

  it('tells Pro desktop wm_ API key holders their Pro plan includes OAuth MCP and names api_starter for wm_ keys', async () => {
    const { deps } = makeProDeps({
      validateUserApiKey: async () => ({ userId: PRO_USER_ID }),
      getEntitlements: async () => ({
        planKey: 'pro_monthly',
        features: { tier: 1, mcpAccess: true, apiAccess: false, planLimits: { mcpCallsPerDay: 50 } },
        validUntil: Date.now() + 86_400_000,
      }),
    });
    const res = await mcpHandler(
      new Request(BASE_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-WorldMonitor-Key': 'wm_desktop_key_pro',
          'MCP-Protocol-Version': '2025-11-25',
          'User-Agent': CHECKOUT_CLIENT_UA,
        },
        body: JSON.stringify(callBody(SUBSCRIPTION_TOOL.name, {})),
      }),
      deps,
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.result.isError, true);
    assert.equal(body.result.structuredContent, undefined);
    assert.match(body.result.content[0].text, /already includes MCP access via OAuth/i);
    assert.match(body.result.content[0].text, /api_starter/);
    assert.doesNotMatch(body.result.content[0].text, /cached-data tools only/i);
    assert.equal(body.result._meta['worldmonitor/refusal'].recommendedPlan, 'api_starter');
  });

  it('emits dual-counter _meta["worldmonitor/usage"] on free cache calls and routes locked cache upgradeUrl to /mcp-upgrade', async () => {
    const origFetch = globalThis.fetch;
    process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example.test';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
    globalThis.fetch = async (url, init) => {
      const target = String(url);
      if (target.includes('/pipeline')) {
        const cmds = JSON.parse(String(init?.body ?? '[]'));
        return Response.json(cmds.map((cmd) => {
          if (cmd[0] === 'GET' && String(cmd[1]).startsWith('seed-meta:')) {
            return { result: JSON.stringify({ fetchedAt: Date.now(), recordCount: 1 }) };
          }
          if (cmd[0] === 'GET') {
            return { result: JSON.stringify({ _seed: { fetchedAt: Date.now() }, data: { quotes: [{ symbol: 'SPY', price: 500 }] } }) };
          }
          if (cmd[0] === 'SET') return { result: 'OK' };
          return { result: 1 };
        }));
      }
      if (target.includes('/get/seed-meta')) {
        return Response.json({ result: JSON.stringify({ fetchedAt: Date.now(), recordCount: 1 }) });
      }
      if (target.includes('/get/')) {
        return Response.json({ result: JSON.stringify({ _seed: { fetchedAt: Date.now() }, data: { quotes: [{ symbol: 'SPY', price: 500 }] } }) });
      }
      // Upstash ratelimit slidingWindow EVAL -> allow (remaining: 59)
      return Response.json({ result: [1, 59] });
    };
    try {
      const { deps } = fixture({ planKey: 'free', pipelineOpts: { initialCount: 1 } });
      const res = await mcpHandler(
        proReq('POST', callBody('get_market_data', {}), { 'User-Agent': CHECKOUT_CLIENT_UA }),
        deps,
      );
      assert.equal(res.status, 200);
      const body = await res.json();
      const usageMeta = body.result?._meta?.['worldmonitor/usage'];
      assert.ok(usageMeta, JSON.stringify(body));
      assert.equal(usageMeta.used, 2);
      assert.equal(usageMeta.limit, 5);
      assert.equal(usageMeta.remaining, 3);
      assert.equal(usageMeta.windowsLimit, 3);
      assert.equal(typeof usageMeta.windowsRemaining, 'number');
      assert.equal(body.result.structuredContent.upgradeUrl, mcpFreeUpgradeUrl('locked-cache'));
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('omits pro_monthly_mcp upgradeOffer for free user_key (wm_) callers in get_mcp_allowance', async () => {
    const { deps } = fixture({ planKey: 'free', kind: 'user_key' });
    const called = await invoke(deps, callBody('get_mcp_allowance', {}));
    assert.equal(called.response.status, 200);
    assert.equal(called.body.result.structuredContent.access, 'free-account');
    assert.equal(called.body.result.structuredContent.upgradeOffer, undefined);
  });

  it('does not tell a non-Pro wm_ key caller its Pro plan includes OAuth MCP', async () => {
    const nonProKey = makeProDeps({
      resolveBearerToContext: async () => ({ kind: 'user_key', userId: PRO_USER_ID }),
      getEntitlements: async () => ({
        planKey: 'desktop_legacy',
        features: { tier: 1, mcpAccess: false, apiAccess: false, desktopKeyAccess: true },
        validUntil: Date.now() + 60_000,
      }),
    });
    const keyRes = await mcpHandler(
      new Request(BASE_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer wm_test_key',
          'MCP-Protocol-Version': '2025-11-25',
          'User-Agent': CHECKOUT_CLIENT_UA,
        },
        body: JSON.stringify(callBody(SUBSCRIPTION_TOOL.name, {})),
      }),
      nonProKey.deps,
    );
    assert.equal(keyRes.status, 200);
    const keyBody = await keyRes.json();
    assert.equal(keyBody.result.isError, true);
    assert.equal(keyBody.result._meta['worldmonitor/refusal'].reason, 'upgrade-required');
    assert.doesNotMatch(keyBody.result._meta['worldmonitor/refusal'].nextStep, /Your Pro subscription already includes/i);
    assert.doesNotMatch(keyBody.result.content[0].text, /Your Pro subscription already includes/i);
  });

  it('instructs models to share the direct /mcp-upgrade link and standard price anchor on 2025-11-25+ refusals', async () => {
    const { deps } = fixture({ planKey: 'free' });
    const res = await mcpHandler(
      proReq('POST', callBody(SUBSCRIPTION_TOOL.name, {}), {
        'MCP-Protocol-Version': '2025-11-25',
        'User-Agent': CHECKOUT_CLIENT_UA,
      }),
      deps,
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.result.isError, true);
    const text = body.result.content[0].text;
    assert.match(text, /Tell the user/i);
    assert.match(text, /\$14\.99\/mo/);
    assert.match(text, /63% off the \$39\.99\/mo standard rate/);
    assert.match(text, /https:\/\/www\.worldmonitor\.app\/mcp-upgrade/);
    assert.match(text, /Stop immediately/i);
    assert.match(text, /reload the panel/i);

    // Allowance summary also includes the standard price anchor for free OAuth callers.
    const allowanceRes = await mcpHandler(
      proReq('POST', callBody('get_mcp_allowance', {}), {
        'MCP-Protocol-Version': '2025-11-25',
        'User-Agent': CHECKOUT_CLIENT_UA,
      }),
      deps,
    );
    const allowanceBody = await allowanceRes.json();
    assert.match(allowanceBody.result.structuredContent.upgradeOffer.summary, /\$14\.99\/mo/);
    assert.match(allowanceBody.result.structuredContent.upgradeOffer.summary, /63% off the \$39\.99\/mo standard rate/);
    assert.doesNotMatch(allowanceBody.result.structuredContent.upgradeOffer.summary, /low or exhausted/i);

    // When remaining <= 2, allowance summary explicitly tells the model to share the upgrade link.
    const { deps: lowDeps } = fixture({ planKey: 'free' });
    lowDeps.redisPipeline = async () => [{ result: ['3', '1', 60_000] }];
    const lowAllowanceRes = await mcpHandler(
      proReq('POST', callBody('get_mcp_allowance', {}), {
        'MCP-Protocol-Version': '2025-11-25',
        'User-Agent': CHECKOUT_CLIENT_UA,
      }),
      lowDeps,
    );
    assert.equal(lowAllowanceRes.status, 200);
    const lowAllowanceBody = await lowAllowanceRes.json();
    assert.equal(lowAllowanceBody.result.structuredContent.remaining, 2);
    assert.match(lowAllowanceBody.result.structuredContent.upgradeOffer.summary, /Free allowance is low or exhausted/i);
    assert.match(lowAllowanceBody.result.structuredContent.upgradeOffer.summary, /tell the user/i);
    assert.match(lowAllowanceBody.result.structuredContent.upgradeOffer.summary, /https:\/\/www\.worldmonitor\.app\/mcp-upgrade/);
  });
});
