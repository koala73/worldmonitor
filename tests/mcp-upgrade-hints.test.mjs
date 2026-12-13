/**
 * The plan and pricing link an MCP denial names.
 *
 * MCP sells nothing in the chat: there is no checkout tool. A free-allowance
 * or quota denial names the plan to move to (`recommendedPlan`) and links a
 * pricing page (`upgradeUrl`) the user opens in a browser to pay.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mcpHandler } from '../api/mcp/handler.ts';
import { recommendedPlanFor } from '../api/mcp/plan-offers.ts';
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

function fixture({ planKey = 'pro_monthly', kind = 'pro', pipelineOpts, markMcpEligibleUser } = {}) {
  const { deps, pipe } = makeProDeps({
    ...(kind === 'user_key' ? { resolveBearerToContext: async () => ({ kind, userId: PRO_USER_ID }) } : {}),
    ...(kind === 'env_key' ? { resolveBearerToContext: async () => ({ kind, apiKey: 'operator-key' }) } : {}),
    getEntitlements: async () => entitlement(planKey),
    pipelineOpts,
  });
  if (markMcpEligibleUser) deps.markMcpEligibleUser = markMcpEligibleUser;
  return { deps, pipe };
}

async function invoke(deps, body) {
  const response = await mcpHandler(proReq('POST', body), deps);
  return { response, body: await response.json() };
}

const FREE_ACCOUNT_CACHE_TOOL = TOOL_REGISTRY.find((tool) => tool._execute === undefined && toolAccess(tool) === 'free-account' && tool.inputSchema.required.length === 0);
const SUBSCRIPTION_TOOL = TOOL_REGISTRY.find((tool) => toolAccess(tool) === 'subscription' && tool.inputSchema.required.length === 0);

describe('plan mapping', () => {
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
    for (const next of Object.values(expected)) {
      if (next) assert.ok(PRODUCT_CATALOG[next]?.selfServe && PRODUCT_CATALOG[next]?.currentForCheckout, next);
    }
  });
});

describe('denial plan hints', () => {
  it('names the plan, and no checkout tool, on the three upgradeable denials for a free account', () => {
    for (const reason of ['allowance-exhausted', 'upgrade-required', 'quota-exceeded']) {
      const { data } = buildMcpStructuredDenial({ reason, limit: 5, sharedWithRestApi: false, upgradeFrom: 'free' });
      assert.equal(data.recommendedPlan, 'pro_monthly_mcp', reason);
      assert.equal('checkoutTool' in data, false, reason);
      assert.equal(
        data.upgradeUrl,
        reason === 'quota-exceeded' ? MCP_UPGRADE_URL : mcpFreeUpgradeUrl('refusal'),
        'free refusal denials point to /mcp-upgrade while quota-exceeded keeps /pro',
      );
    }
  });

  it('states the MCP-only Pro price and the browser link on the free-account denials', () => {
    const price = (PRODUCT_CATALOG.pro_monthly_mcp.priceCents / 100).toFixed(2);
    for (const reason of ['allowance-exhausted', 'upgrade-required']) {
      const { data } = buildMcpStructuredDenial({ reason, upgradeFrom: 'free' });
      assert.match(data.nextStep, new RegExp(`\\$${price.replace('.', '\\.')} a month`), reason);
      assert.ok(data.nextStep.includes(`open ${mcpFreeUpgradeUrl('refusal')} to upgrade in your browser.`), reason);
      assert.doesNotMatch(data.nextStep, /start_upgrade|checkout link/, reason);
    }
  });

  it('names no MCP price to a paid caller', () => {
    const { data } = buildMcpStructuredDenial({ reason: 'quota-exceeded', limit: 50, sharedWithRestApi: false, upgradeFrom: 'pro_monthly' });
    assert.doesNotMatch(data.nextStep, /pro_monthly_mcp|a month for accounts/);
  });

  it('names the next plan for a paid caller', () => {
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
    assert.equal('checkoutTool' in exhausted.body.error.data, false);
    assert.deepEqual(markedPro, [PRO_USER_ID]);

    const gated = await invoke(fixture({ planKey: 'free', kind: 'pro' }).deps, callBody(SUBSCRIPTION_TOOL.name, {}));
    assert.equal(gated.body.error.data.reason, 'upgrade-required');
    assert.equal(gated.body.error.data.recommendedPlan, 'pro_monthly_mcp');
    assert.equal('checkoutTool' in gated.body.error.data, false);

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
  // name an API plan.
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
    assert.equal('checkoutTool' in read.body.error.data, false);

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
    assert.equal('checkoutTool' in body2025.result._meta['worldmonitor/refusal'], false);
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
        'User-Agent': 'Claude-User',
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
        'User-Agent': 'Claude-User',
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
        'User-Agent': 'Claude-User',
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
          'User-Agent': 'Claude-User',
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
        proReq('POST', callBody('get_market_data', {}), { 'User-Agent': 'Claude-User' }),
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
          'User-Agent': 'Claude-User',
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
        'User-Agent': 'Claude-User',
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
        'User-Agent': 'Claude-User',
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
        'User-Agent': 'Claude-User',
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

describe('no checkout tool', () => {
  it('lists no start_upgrade, refuses a direct call as unknown, and names no tool in refusal text', async () => {
    const { deps } = fixture({ planKey: 'free' });
    const list = await invoke(deps, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    const names = list.body.result.tools.map((tool) => tool.name);
    assert.ok(names.includes('get_mcp_allowance'));
    assert.equal(names.includes('start_upgrade'), false);
    assert.equal(TOOL_REGISTRY.some((tool) => tool.name === 'start_upgrade'), false);

    const called = await invoke(deps, callBody('start_upgrade', { plan: 'pro_monthly_mcp' }));
    assert.equal(called.body.error.message, 'Unknown tool: start_upgrade');
    // An intentional removal is not a missing capability: no report_issue hint,
    // and the agent learns what to call instead.
    assert.equal('reportWith' in called.body.error.data, false);
    assert.equal(called.body.error.data.removed, true);
    assert.match(called.body.error.data.reason, /get_mcp_allowance/);
    // A name that never existed still carries the report hint.
    const never = await invoke(deps, callBody('no_such_tool', {}));
    assert.equal(never.body.error.data.reportWith, 'report_issue');
    assert.equal('removed' in never.body.error.data, false);
    // The removal note sells nothing, so it is safe on inform-only hosts too.
    const chatGptRes = await mcpHandler(
      proReq('POST', callBody('start_upgrade', {}), { 'MCP-Protocol-Version': '2025-11-25', 'User-Agent': 'openai-mcp/1.0.0' }),
      deps,
    );
    const chatGptBody = await chatGptRes.json();
    assert.equal(chatGptBody.error.data.removed, true);
    assert.doesNotMatch(chatGptBody.error.data.reason, /\$\d|mcp-upgrade|pro_monthly_mcp|checkout|price/i);

    for (const [tool, opts] of [[SUBSCRIPTION_TOOL, {}], [FREE_ACCOUNT_CACHE_TOOL, { pipelineOpts: { initialCount: 5 } }]]) {
      const res = await mcpHandler(
        proReq('POST', callBody(tool.name, {}), { 'MCP-Protocol-Version': '2025-11-25', 'User-Agent': 'Claude-User' }),
        fixture({ planKey: 'free', ...opts }).deps,
      );
      const body = await res.json();
      assert.equal(body.result.isError, true, tool.name);
      assert.doesNotMatch(JSON.stringify(body.result), /start_upgrade|checkoutTool|checkout link/, tool.name);
      assert.match(body.result.content[0].text, /https:\/\/www\.worldmonitor\.app\/mcp-upgrade/, tool.name);
    }

    const allowance = await invoke(deps, callBody('get_mcp_allowance', {}));
    assert.equal('checkoutTool' in allowance.body.result.structuredContent.upgradeOffer, false);
  });
});
