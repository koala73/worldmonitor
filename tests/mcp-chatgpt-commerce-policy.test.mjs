/**
 * ChatGPT's app guidelines forbid an app from starting a checkout, linking to
 * one, or promoting an upgrade
 * (https://developers.openai.com/apps-sdk/app-submission-guidelines).
 *
 * No client gets a checkout tool. A request from ChatGPT also gets no plan
 * hint in denials, and denial copy that states the plan fact without telling the
 * agent to subscribe. OpenAI's review on 2026-11-13 still rejected the app
 * for facilitating commerce in digital services, so ChatGPT also gets no plans
 * page link (`upgradeUrl`), no API-plan billing wording in tool copy and no
 * call-weight metadata. The Claude directory URL is inform-only too.
 * OpenAI plugin refusals can link the static access guide. Standalone
 * connections such as the Codex CLI keep the plan hint and pricing link.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mcpHandler } from '../api/mcp/handler.ts';
import { getMcpBillingVerificationDenial, mcpStructuredDenialResponse } from '../api/mcp/auth.ts';
import {
  CHATGPT_MODERN_SERVER_INSTRUCTIONS,
  CHATGPT_SERVER_INSTRUCTIONS,
  MODERN_SERVER_INSTRUCTIONS,
  SERVER_INSTRUCTIONS,
} from '../api/mcp/constants.ts';
import { applyInformOnlyCommercePolicy, CHATGPT_HIDDEN_TOOLS, isChatGptHost } from '../api/mcp/host-policy.ts';
import { CHATGPT_TOOL_LIST_RESPONSE, TOOL_LIST_RESPONSE, TOOL_REGISTRY, buildPublicTool, informOnlyPublicTool, toolAccess } from '../api/mcp/registry/index.ts';
import { AGENT_GUIDE, AGENT_GUIDE_RESOURCE_URI } from '../api/mcp/constants.ts';
import { MCP_UPGRADE_URL } from '../shared/mcp-attribution.ts';
import { stripBillingCopy } from '../api/mcp/chatgpt-copy.ts';
import { HMAC_SECRET, callBody, makeProDeps, proReq } from './helpers/mcp-pro-deps.mjs';

const CHATGPT_UA = 'openai-mcp/1.0.0';
const CODEX_UA = 'openai-mcp/1.0.0 (Codex)';
const ACCESS_URL = 'https://www.worldmonitor.app/mcp-access.html';
// Words that sell rather than inform. `upgradeUrl` is a field name, so the
// check runs on copy, never on keys.
const SELLING = /subscribe|upgrade (?:to|at)|upgrade:|checkout|start_upgrade|recommendedPlan|checkoutTool|purchase|\bbuy\b/i;
// API-plan billing and plan-tier wording, which ChatGPT copy must not carry.
const BILLING = /\bAPI plans?\b|\bbilling\b|\bweight \d|\bpaid (?:plans?|panel|allocation|MCP)|\bPro Business\b|\bAPI Business\b|\bupgradeUrl\b|worldmonitor\/weight|\/pro\?utm/i;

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

const entitlement = (planKey) => ({
  planKey,
  features: { tier: planKey === 'free' ? 0 : 1, mcpAccess: planKey !== 'free', planLimits: { mcpCallsPerDay: planKey === 'free' ? 0 : 50 } },
  validUntil: Date.now() + 86_400_000,
});

function fixture({ planKey = 'free', pipelineOpts } = {}) {
  const { deps } = makeProDeps({ getEntitlements: async () => entitlement(planKey), pipelineOpts });
  return { deps };
}

async function invoke(deps, body, userAgent) {
  const response = await mcpHandler(proReq('POST', body, userAgent ? { 'User-Agent': userAgent } : {}), deps);
  return { response, body: await response.json() };
}

const FREE_ACCOUNT_CACHE_TOOL = TOOL_REGISTRY.find((tool) => tool._execute === undefined && toolAccess(tool) === 'free-account' && tool.inputSchema.required.length === 0);
const SUBSCRIPTION_TOOL = TOOL_REGISTRY.find((tool) => toolAccess(tool) === 'subscription' && tool.inputSchema.required.length === 0);

function assertInformsOnly(error, label) {
  assert.equal('upgradeUrl' in error.data, false, `${label}: no plans page link`);
  assert.equal('recommendedPlan' in error.data, false, `${label}: no plan pitch`);
  assert.equal('checkoutTool' in error.data, false, `${label}: no checkout tool`);
  assert.doesNotMatch(error.data.nextStep, SELLING, `${label}: nextStep`);
  assert.doesNotMatch(error.message, SELLING, `${label}: message`);
  assert.doesNotMatch(JSON.stringify(error), /\$\d|pro_monthly_mcp/, `${label}: no price or MCP-only plan`);
}

// tools/list ships no outputSchema (constants.ts TOOL_LIST_MAX_BYTES), so the
// inform-only schema copy is read from describe_tool and compared with the
// same rewrite applied to the full definition.
const informOnlyOutputSchema = (name) => informOnlyPublicTool(
  buildPublicTool(TOOL_REGISTRY.find((entry) => entry.name === name), { compressDescriptions: false }),
).outputSchema;

describe('ChatGPT host detection', () => {
  it('matches ChatGPT user agents and leaves Codex and other clients alone', () => {
    const req = (ua) => new Request('https://worldmonitor.app/mcp', { headers: ua === null ? {} : { 'User-Agent': ua } });
    // Seen in wm_api_usage: plain and "(ChatGPT)" from ChatGPT, "(Codex)" from the Codex CLI.
    for (const ua of ['openai-mcp/1.0.0', 'openai-mcp/1.0.0 (ChatGPT)', 'OpenAI-MCP/2.0']) assert.equal(isChatGptHost(req(ua)), true, ua);
    // "(Responses API)" is a developer calling MCP through OpenAI's API, not the ChatGPT app.
    for (const ua of ['openai-mcp/1.0.0 (Codex)', 'openai-mcp/1.0.0 (Responses API)', 'Claude-User', 'Cursor/1.0.0', 'python-httpx/0.28.1', 'my-openai-mcp/1.0', '', null]) {
      assert.equal(isChatGptHost(req(ua)), false, String(ua));
    }
  });
});

describe('Claude directory connector', () => {
  async function directory(deps, body, userAgent = 'Claude-User', suffix = '/claude') {
    const { url, headers, method } = proReq('POST', body, { 'User-Agent': userAgent });
    const request = new Request(url + suffix, { method, headers, body: JSON.stringify(body) });
    return (await mcpHandler(request, deps)).json();
  }

  it('keeps existing query-based connections restricted and refuses to opt out by query', async () => {
    const { deps } = fixture();
    const list = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
    const expected = (await directory(deps, list)).result.tools;
    for (const suffix of ['?client=claude', '/claude?client=other']) {
      assert.deepEqual((await directory(deps, list, 'Claude-User', suffix)).result.tools, expected);
    }
  });

  it('excludes checkout for users and probes, keeping news, prompts and skills', async () => {
    const { deps } = fixture();
    const list = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
    const expected = TOOL_LIST_RESPONSE.map(t => t.name).filter(name => name !== 'get_stock_research');
    for (const ua of ['Claude-User', 'directory-probe']) {
      const { tools } = (await directory(deps, list, ua)).result;
      assert.deepEqual(tools.map(t => t.name), expected);
      assert.doesNotMatch(JSON.stringify(tools), /start_upgrade|checkoutTool|get_stock_research/);
    }
    const chatgpt = await directory(deps, list, CHATGPT_UA);
    assert.deepEqual(chatgpt.result.tools.map(t => t.name), CHATGPT_TOOL_LIST_RESPONSE.map(t => t.name).filter(name => name !== 'get_stock_research'));
    const init = await directory(deps, { ...list, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'Claude', version: '1' } } });
    assert.ok(init.result.capabilities.extensions['io.modelcontextprotocol/skills']);
    assert.match(init.result.instructions, /summaries/);
    assert.doesNotMatch(init.result.instructions, /start_upgrade/);
    const guide = await directory(deps, { ...list, method: 'resources/read', params: { uri: AGENT_GUIDE_RESOURCE_URI } });
    assert.match(guide.result.contents[0].text, /get_world_brief/);
    assert.doesNotMatch(guide.result.contents[0].text, /start_upgrade|checkoutTool/);
    const prompt = { ...list, method: 'prompts/get', params: { name: 'country-briefing', arguments: { iso2: 'DE' } } };
    assert.deepEqual((await directory(deps, prompt)).result, (await invoke(deps, prompt, 'Claude-User')).body.result);
  });

  it('blocks stock calls, descriptions and recipes on both directory URLs without a Claude user agent', async () => {
    const { deps } = fixture();
    for (const suffix of ['/claude', '?client=claude']) {
      const rpc = body => directory(deps, body, 'directory-probe', suffix);
      const called = await rpc(callBody('get_stock_research', { operation: 'analysis', symbols: ['AAPL'] }));
      assert.equal(called.error.message, 'Unknown tool: get_stock_research');
      const described = await rpc(callBody('describe_tool', { tool_name: 'get_stock_research' }));
      assert.equal(described.result.structuredContent.error, 'unknown_tool');
      assert.ok(!described.result.structuredContent.available.includes('get_stock_research'));
      for (const method of ['skills/get', 'resources/read']) {
        const result = await rpc({ jsonrpc: '2.0', id: 1, method, params: { uri: 'skill://research-stocks/SKILL.md' } });
        assert.equal(result.error.code, -32602);
      }
    }
  });

  it('knows no checkout tool and makes no upgrade offer on refusals', async () => {
    const { deps } = fixture();
    const called = await directory(deps, callBody('start_upgrade', { plan: 'pro_monthly' }));
    assert.equal(called.error.code, -32602);
    assert.match(called.error.message, /^Unknown tool: start_upgrade/);
    const described = await directory(deps, callBody('describe_tool', { tool_name: 'start_upgrade' }));
    assert.equal(described.result.structuredContent.error, 'unknown_tool');
    assert.ok(!described.result.structuredContent.available.includes('start_upgrade'));
    const allowance = await directory(deps, callBody('get_mcp_allowance'));
    assert.ok(allowance.result.structuredContent);
    assert.doesNotMatch(JSON.stringify(allowance), /start_upgrade|checkoutTool|upgradeOffer/);
    const gated = await directory(deps, callBody(SUBSCRIPTION_TOOL.name));
    assert.equal(gated.error.data.reason, 'upgrade-required');
    assertInformsOnly(gated.error, 'Claude directory');
    assert.ok(!gated.error.data.nextStep.includes(ACCESS_URL));
  });
});

describe('what ChatGPT is offered', () => {
  it('tools/list offers no checkout tool to any client on the standard URL', async () => {
    const list = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
    const names = async (ua) => (await invoke(fixture().deps, list, ua)).body.result.tools.map((tool) => tool.name);
    for (const ua of [CHATGPT_UA, 'openai-mcp/1.0.0 (Codex)', 'Claude-User', undefined]) {
      assert.equal((await names(ua)).includes('start_upgrade'), false, String(ua));
    }
  });

  it('every other tool is listed to ChatGPT, with no selling copy anywhere in the list', () => {
    // The headline-summary tools are hidden too (mcp-chatgpt-news-policy.test.mjs).
    assert.deepEqual(
      CHATGPT_TOOL_LIST_RESPONSE.map((tool) => tool.name),
      TOOL_LIST_RESPONSE.map((tool) => tool.name).filter((name) => !CHATGPT_HIDDEN_TOOLS.has(name)),
    );
    for (const tool of CHATGPT_TOOL_LIST_RESPONSE) {
      assert.doesNotMatch(JSON.stringify(tool), SELLING, tool.name);
    }
  });

  it('initialize and server/discover instructions drop the checkout flow for ChatGPT', async () => {
    for (const text of [CHATGPT_SERVER_INSTRUCTIONS, CHATGPT_MODERN_SERVER_INSTRUCTIONS]) {
      assert.doesNotMatch(text, SELLING);
      assert.doesNotMatch(text, BILLING);
      assert.equal(text.includes(MCP_UPGRADE_URL), false, 'no plans page link');
    }
    // Everyone else gets the pricing link to open in a browser, and no checkout tool.
    for (const text of [SERVER_INSTRUCTIONS, MODERN_SERVER_INSTRUCTIONS]) {
      assert.match(text, /Free-account upgrade: give the user https:\/\/www\.worldmonitor\.app\/mcp-upgrade to open in a browser/);
      assert.doesNotMatch(text, /start_upgrade/);
    }

    const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'openai-mcp', version: '1.0.0' } } };
    assert.equal((await invoke(fixture().deps, init, CHATGPT_UA)).body.result.instructions, CHATGPT_SERVER_INSTRUCTIONS);
    const codex = await invoke(fixture().deps, init, CODEX_UA);
    assert.doesNotMatch(codex.body.result.instructions, /mcp-upgrade|upgradeUrl/);
    const list = await invoke(fixture().deps, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, CODEX_UA);
    assert.deepEqual(list.body.result.tools.map(t => t.name), TOOL_LIST_RESPONSE.map(t => t.name));
    assert.doesNotMatch(JSON.stringify(list.body.result.tools), BILLING);
    assert.equal((await invoke(fixture().deps, init, 'Claude-User')).body.result.instructions, SERVER_INSTRUCTIONS);
  });

  it('ChatGPT tool copy carries no API-plan billing, weights or plans link', () => {
    for (const tool of CHATGPT_TOOL_LIST_RESPONSE) {
      assert.doesNotMatch(JSON.stringify(tool), BILLING, tool.name);
      assert.equal('worldmonitor/weight' in tool._meta, false, `${tool.name} weight`);
      assert.ok(tool._meta['worldmonitor/access'], `${tool.name} keeps its access class`);
      assert.ok(tool.description.length > 40, `${tool.name} keeps a description`);
    }
    // Other clients keep the full copy and the weight.
    const market = TOOL_LIST_RESPONSE.find((tool) => tool.name === 'get_market_data');
    assert.match(market.description, /API plans/);
    assert.equal(typeof market._meta['worldmonitor/weight'], 'number');
  });

  it('a description made only of billing copy becomes empty, not unchanged', () => {
    assert.equal(stripBillingCopy('API plans use weight 2.'), '');
    assert.equal(stripBillingCopy('Paid plans only; refresh starts a new allocation.'), '');
    // A tool description keeps its lead sentence, scrubbed.
    assert.equal(stripBillingCopy('Read quotes. API plans use weight 2.', { keepLead: true }), 'Read quotes.');
  });

  it('the agent guide ChatGPT reads has no billing copy', async () => {
    const read = (ua) => invoke(fixture().deps, { jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: AGENT_GUIDE_RESOURCE_URI } }, ua);
    const chatgpt = (await read(CHATGPT_UA)).body.result.contents[0].text;
    assert.doesNotMatch(chatgpt, BILLING);
    assert.doesNotMatch(chatgpt, SELLING);
    assert.match(chatgpt, /worldmonitor\/access/);
    assert.equal((await read('Claude-User')).body.result.contents[0].text, AGENT_GUIDE);
  });

  it('start_upgrade is an unknown tool to ChatGPT and every other client', async () => {
    for (const ua of [CHATGPT_UA, 'Claude-User']) {
      const called = await invoke(fixture().deps, callBody('start_upgrade', { plan: 'pro_monthly' }), ua);
      assert.equal(called.body.error?.code, -32602, ua);
      assert.match(called.body.error.message, /^Unknown tool: start_upgrade/, ua);

      const described = await invoke(fixture().deps, callBody('describe_tool', { tool_name: 'start_upgrade' }), ua);
      const result = described.body.result.structuredContent;
      assert.equal(result.error, 'unknown_tool', JSON.stringify(described.body));
      assert.equal(result.available.includes('start_upgrade'), false, ua);
      assert.ok(result.available.includes('describe_tool'), ua);
    }
  });

  it('describe_tool shows ChatGPT the inform-only schema copy, which tools/list leaves out', async () => {
    const described = await invoke(fixture().deps, callBody('describe_tool', { tool_name: 'get_market_data' }), CHATGPT_UA);
    const tool = described.body.result.structuredContent;
    assert.equal(tool.name, 'get_market_data', JSON.stringify(described.body).slice(0, 300));
    assert.doesNotMatch(JSON.stringify(tool), SELLING);
    assert.equal(CHATGPT_TOOL_LIST_RESPONSE.find((entry) => entry.name === 'get_market_data').outputSchema, undefined);
    assert.deepEqual(tool.outputSchema, informOnlyOutputSchema('get_market_data'));

    const elsewhere = await invoke(fixture().deps, callBody('describe_tool', { tool_name: 'get_market_data' }), 'Claude-User');
    assert.match(JSON.stringify(elsewhere.body.result.structuredContent), /Upgrade at upgradeUrl/);
  });
});

describe('denials sent to ChatGPT inform without selling', () => {
  it('serves a static plan comparison without transaction controls or redirects', () => {
    const page = readFileSync(new URL('../public' + new URL(ACCESS_URL).pathname, import.meta.url), 'utf8');
    assert.match(page, /MCP access by plan/);
    assert.doesNotMatch(page, /<(?:a|button|form|script|iframe)\b|http-equiv|checkout|mcp-upgrade|subscribe/i);
  });

  it('links only the access guide for OpenAI plugins and preserves standalone Codex', async () => {
    for (const host of [CHATGPT_UA, CODEX_UA]) {
      const { deps } = fixture();
      let marked = false;
      deps.markMcpEligibleUser = async () => { marked = true; };
      const { body } = await invoke(deps, callBody('open_news_dashboard', {}), host);
      assertInformsOnly(body.error, host);
      assert.ok(body.error.data.nextStep.includes(ACCESS_URL));
      const allowance = await invoke(deps, callBody('get_mcp_allowance', {}), host);
      assert.doesNotMatch(JSON.stringify(allowance.body), /upgradeOffer|mcp-upgrade/);
      assert.equal(marked, false);
    }
    const cli = await invoke(fixture().deps, callBody(SUBSCRIPTION_TOOL.name, {}), 'codex-mcp-client/1.0');
    assert.match(cli.body.error.data.upgradeUrl, /mcp-upgrade/);
  });

  it('allowance-exhausted and upgrade-required for a free account', async () => {
    const exhausted = await invoke(fixture({ pipelineOpts: { initialCount: 5 } }).deps, callBody(FREE_ACCOUNT_CACHE_TOOL.name, {}), CHATGPT_UA);
    assert.equal(exhausted.body.error.data.reason, 'allowance-exhausted', JSON.stringify(exhausted.body.error));
    assertInformsOnly(exhausted.body.error, 'allowance-exhausted');
    assert.ok(exhausted.body.error.data.nextStep.includes(ACCESS_URL));

    const gated = await invoke(fixture().deps, callBody(SUBSCRIPTION_TOOL.name, {}), CHATGPT_UA);
    assert.equal(gated.body.error.data.reason, 'upgrade-required');
    assertInformsOnly(gated.body.error, 'upgrade-required');
    assert.match(gated.body.error.data.nextStep, /not included in the current plan/);

    // The same request from Claude keeps the plan hint and pricing link, and names no checkout tool.
    const claude = await invoke(fixture().deps, callBody(SUBSCRIPTION_TOOL.name, {}), 'Claude-User');
    assert.equal(claude.body.error.data.recommendedPlan, 'pro_monthly_mcp');
    assert.equal('checkoutTool' in claude.body.error.data, false);
    assert.match(claude.body.error.data.nextStep, /worldmonitor\.app\/mcp-upgrade.* to upgrade in your browser\./);
  });

  it('quota-exceeded keeps its documented message and limit', async () => {
    const denied = await invoke(fixture({ planKey: 'pro_monthly', pipelineOpts: { initialCount: 50 } }).deps, callBody(FREE_ACCOUNT_CACHE_TOOL.name, {}), CHATGPT_UA);
    assert.equal(denied.body.error.data.reason, 'quota-exceeded');
    assert.equal(denied.body.error.message, 'Daily MCP quota exceeded (50/day). Resets at next UTC midnight.');
    assert.equal(denied.body.error.data.limit, 50);
    assertInformsOnly(denied.body.error, 'quota-exceeded');
  });

  it('resources/read of a data template is covered too', async () => {
    const read = await invoke(fixture().deps, { jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: 'worldmonitor://countries/us/risk' } }, CHATGPT_UA);
    assert.equal(read.body.error?.data?.reason, 'upgrade-required', JSON.stringify(read.body.error));
    assertInformsOnly(read.body.error, 'resources/read');
  });

  it('auth-layer denials: no-account, the API-plan gate and a confirmed lapse', async () => {
    const chatgpt = (response) => applyInformOnlyCommercePolicy(response);
    const noAccount = await (await chatgpt(mcpStructuredDenialResponse('no-account', 'https://worldmonitor.app/.well-known/oauth-protected-resource', {}, 1))).json();
    assertInformsOnly(noAccount.error, 'no-account');

    const apiPlan = await (await chatgpt(mcpStructuredDenialResponse('upgrade-required', 'https://x', {}, 1, {
      code: -32002,
      status: 403,
      message: 'API access subscription required. MCP with an API key needs an active API plan; a desktop key or a Pro-only account cannot use it. Upgrade at https://worldmonitor.app/pricing.',
    }))).json();
    assertInformsOnly(apiPlan.error, 'api-plan gate');
    assert.match(apiPlan.error.message, /needs an active API plan/);

    const lapsed = await (await chatgpt(getMcpBillingVerificationDenial({ billingStatus: 'subscription_lapsed' }, {}, 1))).json();
    assert.equal(lapsed.error.data.reason, 'lapsed-subscription');
    assertInformsOnly(lapsed.error, 'lapsed');
    // The clause that stops an OAuth retry loop survives the rewrite.
    assert.match(lapsed.error.message, /Re-authenticating will not help/);
    assert.match(lapsed.error.data.nextStep, /re-authenticating will not restore access/);

    const paused = await (await chatgpt(getMcpBillingVerificationDenial({ billingStatus: 'payment_failed' }, {}, 1))).json();
    assert.equal(paused.error.data.reason, 'payment-failed');
    assertInformsOnly(paused.error, 'payment-failed');
    assert.doesNotMatch(JSON.stringify(paused.error), /https?:\/\//, 'payment-failed: no billing portal link');
    assert.match(paused.error.data.nextStep, /paused until the payment method is updated/);
  });

  it('leaves non-denial responses byte-identical', async () => {
    const ok = new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [] } }), { headers: { 'Content-Type': 'application/json' } });
    const out = await applyInformOnlyCommercePolicy(ok.clone());
    assert.equal(await out.text(), await ok.text());
  });

  for (const host of [CHATGPT_UA, CODEX_UA]) it(`keeps exhausted payment-paused accounts off the guide for ${host}`, async () => {
    const { deps } = makeProDeps({
      getEntitlements: async () => ({
        planKey: 'pro_monthly', features: { tier: 0, mcpAccess: false },
        validUntil: 0, billingStatus: 'payment_failed',
      }),
      pipelineOpts: { initialCount: 5 },
    });
    const response = await mcpHandler(proReq('POST', callBody(FREE_ACCOUNT_CACHE_TOOL.name, {}), {
      'User-Agent': host, 'MCP-Protocol-Version': '2025-11-25', Accept: 'application/json',
    }), deps);
    const { result } = await response.json();
    const refusal = result._meta['worldmonitor/refusal'];
    assert.equal(refusal.reason, 'allowance-exhausted');
    assert.ok(!JSON.stringify(result).includes(ACCESS_URL));
    assert.equal(refusal.paymentFailed, true);
    assert.ok(result.content[0].text.includes(refusal.nextStep));
  });

  for (const host of [CHATGPT_UA, CODEX_UA]) it(`JSON and SSE refusals link the guide without commerce for ${host}`, async () => {
    process.env.MCP_PROTOCOL_2026_07_28 = 'on';
    const ZERO_COMMERCE = /\$\d|pro_monthly_mcp|mcp-upgrade|start_upgrade|upgradeOffer|upgradeUrl|recommendedPlan|checkoutTool/i;

    for (const accept of ['application/json', 'application/json, text/event-stream']) {
      // 2025-11-25 upgrade-required & allowance-exhausted
      const gatedRes = await mcpHandler(
        proReq('POST', callBody(SUBSCRIPTION_TOOL.name, {}), {
          'User-Agent': host,
          'MCP-Protocol-Version': '2025-11-25',
          Accept: accept,
        }),
        fixture().deps,
      );
      assert.equal(gatedRes.status, 200, `2025-11-25 ${accept} upgrade-required must be HTTP 200`);
      const gatedRaw = await gatedRes.text();
      assert.ok(gatedRaw.includes(ACCESS_URL));
      assert.doesNotMatch(gatedRaw, ZERO_COMMERCE, `2025-11-25 ${accept} upgrade-required`);
      assert.doesNotMatch(gatedRaw, SELLING, `2025-11-25 ${accept} upgrade-required selling`);

      const exhaustedRes = await mcpHandler(
        proReq('POST', callBody(FREE_ACCOUNT_CACHE_TOOL.name, {}), {
          'User-Agent': host,
          'MCP-Protocol-Version': '2025-11-25',
          Accept: accept,
        }),
        fixture({ pipelineOpts: { initialCount: 5 } }).deps,
      );
      assert.equal(exhaustedRes.status, 200, `2025-11-25 ${accept} allowance-exhausted must be HTTP 200`);
      const exhaustedRaw = await exhaustedRes.text();
      assert.doesNotMatch(exhaustedRaw, ZERO_COMMERCE, `2025-11-25 ${accept} allowance-exhausted`);
      assert.doesNotMatch(exhaustedRaw, SELLING, `2025-11-25 ${accept} allowance-exhausted selling`);

      // 2026-07-28 modern upgrade-required
      const modernBody = {
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: {
          name: SUBSCRIPTION_TOOL.name,
          arguments: {},
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      };
      const modernRes = await mcpHandler(
        proReq('POST', modernBody, {
          'User-Agent': host,
          'MCP-Protocol-Version': '2026-07-28',
          'Mcp-Method': 'tools/call',
          'Mcp-Name': SUBSCRIPTION_TOOL.name,
          Accept: accept,
        }),
        fixture().deps,
      );
      assert.equal(modernRes.status, 200, `2026-07-28 ${accept} upgrade-required must be HTTP 200`);
      const modernRaw = await modernRes.text();
      assert.ok(modernRaw.includes(ACCESS_URL));
      assert.doesNotMatch(modernRaw, ZERO_COMMERCE, `2026-07-28 ${accept} upgrade-required`);
      assert.doesNotMatch(modernRaw, SELLING, `2026-07-28 ${accept} upgrade-required selling`);
    }
  });

  it('keeps data prices in projections while removing the entire upgrade offer', async () => {
    const projection = { reason: 'bigmac', priceUsd: 5.25 };
    for (const extra of [{}, { upgradeOffer: { priceUsd: 14.99, checkoutTool: 'start_upgrade' } }]) {
      const data = { projection, ...extra };
      const response = Response.json({
        jsonrpc: '2.0', id: 1,
        result: { structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] },
      });
      const { result } = await (await applyInformOnlyCommercePolicy(response)).json();
      assert.deepEqual(result.structuredContent, { projection });
      assert.deepEqual(JSON.parse(result.content[0].text), { projection });
    }
  });

  it('scrubs HTTP 200 JSON-RPC results carrying upgradeOffer or refusal commerce fields', async () => {
    const leaky = new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: {
          isError: true,
          content: [{ type: 'text', text: 'Upgrade to Pro ($14.99/mo) at https://www.worldmonitor.app/mcp-upgrade or call start_upgrade.' }],
          _meta: {
            'worldmonitor/refusal': {
              reason: 'upgrade-required',
              message: 'This tool requires Pro ($14.99/mo).',
              nextStep: 'Upgrade at https://www.worldmonitor.app/mcp-upgrade',
              upgradeUrl: 'https://www.worldmonitor.app/mcp-upgrade',
              recommendedPlan: 'pro_monthly_mcp',
              checkoutTool: 'start_upgrade',
              ctaLabel: 'Upgrade to Pro ($14.99/mo)',
              priceUsd: 14.99,
            },
          },
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
    const scrubbed = await (await applyInformOnlyCommercePolicy(leaky)).json();
    const raw = JSON.stringify(scrubbed);
    assert.doesNotMatch(raw, /\$\d|pro_monthly_mcp|mcp-upgrade|start_upgrade|upgradeUrl|recommendedPlan|checkoutTool/i);
    assert.equal(scrubbed.result.isError, true);
    assert.ok(!('priceUsd' in scrubbed.result._meta['worldmonitor/refusal']));
  });

  it('get_mcp_allowance and worldmonitor://account/mcp-allowance include upgradeOffer for free non-ChatGPT and omit it for ChatGPT, paid, and paymentFailed', async () => {
    const claudeTool = await invoke(fixture({ planKey: 'free' }).deps, callBody('get_mcp_allowance', {}), 'Claude-User');
    assert.equal(claudeTool.body.result.structuredContent.upgradeOffer.plan, 'pro_monthly_mcp');
    assert.equal(claudeTool.body.result.structuredContent.upgradeOffer.priceUsd, 14.99);
    assert.match(claudeTool.body.result.structuredContent.upgradeOffer.upgradeUrl, /https:\/\/www\.worldmonitor\.app\/mcp-upgrade/);

    const claudeRes = await invoke(
      fixture({ planKey: 'free' }).deps,
      { jsonrpc: '2.0', id: 30, method: 'resources/read', params: { uri: 'worldmonitor://account/mcp-allowance' } },
      'Claude-User',
    );
    const claudeResJson = JSON.parse(claudeRes.body.result.contents[0].text);
    assert.equal(claudeResJson.upgradeOffer.plan, 'pro_monthly_mcp');

    // ChatGPT: zero upgradeOffer on tool, resource, and describe_tool schema.
    const cgTool = await invoke(fixture({ planKey: 'free' }).deps, callBody('get_mcp_allowance', {}), CHATGPT_UA);
    assert.equal(cgTool.body.result.structuredContent.upgradeOffer, undefined);
    assert.doesNotMatch(JSON.stringify(cgTool.body), /\$\d|pro_monthly_mcp|mcp-upgrade|upgradeOffer|start_upgrade/i);

    const cgRes = await invoke(
      fixture({ planKey: 'free' }).deps,
      { jsonrpc: '2.0', id: 31, method: 'resources/read', params: { uri: 'worldmonitor://account/mcp-allowance' } },
      CHATGPT_UA,
    );
    assert.doesNotMatch(JSON.stringify(cgRes.body), /\$\d|pro_monthly_mcp|mcp-upgrade|upgradeOffer|start_upgrade/i);

    assert.doesNotMatch(JSON.stringify(informOnlyOutputSchema('get_mcp_allowance')), /upgradeOffer/);
    const claudeAllowanceSchema = buildPublicTool(TOOL_REGISTRY.find((t) => t.name === 'get_mcp_allowance'), { compressDescriptions: false });
    assert.match(JSON.stringify(claudeAllowanceSchema.outputSchema), /upgradeOffer/);

    // Paid subscriber & paymentFailed: zero upgradeOffer even for Claude.
    const paidTool = await invoke(fixture({ planKey: 'pro_monthly' }).deps, callBody('get_mcp_allowance', {}), 'Claude-User');
    assert.equal(paidTool.body.result.structuredContent.upgradeOffer, undefined);

    const { deps: pausedDeps } = makeProDeps({
      getEntitlements: async () => ({
        planKey: 'pro_monthly',
        features: { tier: 0, mcpAccess: false },
        validUntil: 0,
        billingStatus: 'payment_failed',
      }),
    });
    const pausedTool = await invoke(pausedDeps, callBody('get_mcp_allowance', {}), 'Claude-User');
    assert.equal(pausedTool.body.result.structuredContent.upgradeOffer, undefined);
  });
});
