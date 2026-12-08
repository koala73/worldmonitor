import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Ratelimit } from '@upstash/ratelimit';
import { hashKeySync } from '../server/_shared/usage-identity.ts';
import { HMAC_SECRET, PRO_USER_ID, callBody, makeProDeps, proReq } from './helpers/mcp-pro-deps.mjs';
import { dailyCounterKey } from '../server/_shared/pro-mcp-token.ts';
import { admitConflictPanel, admitCountryPanel, admitMarketPanel, admitNewsPanel, admitPredictionPanel, authorizePanelRead } from '../api/mcp/panel-requests.ts';

const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;
const originalWindow = Ratelimit.slidingWindow;
const userBucket = `rl:mcp:pro-min:pro-user:${PRO_USER_ID}`;
let counts;
let calls;
let handler;
let fetched;

before(async () => {
  process.env.MCP_INTERNAL_HMAC_SECRET = HMAC_SECRET;
  process.env.MCP_TELEMETRY = 'false';
  process.env.UPSTASH_REDIS_REST_URL = 'https://stub.upstash.invalid';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'stub-token';
  Ratelimit.slidingWindow = (tokens, window) => () => ({
    async limit(_ctx, key) {
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      calls.push({ key, tokens, window });
      return { success: count <= tokens, limit: tokens, remaining: Math.max(0, tokens - count), reset: Date.now() + 60_000, pending: Promise.resolve() };
    },
  });
  globalThis.fetch = async url => {
    fetched.push(String(url));
    if (String(url).startsWith('https://stub.upstash.invalid/get/')) return Response.json({ result: JSON.stringify({ earthquakes: [], fireDetections: [], events: [], seededAt: new Date().toISOString() }) });
    return Response.json({ countryCode: 'US', available: true });
  };
  handler = (await import('../api/mcp.ts')).mcpHandler;
});
beforeEach(() => { counts = new Map(); calls = []; fetched = []; });
after(() => {
  Ratelimit.slidingWindow = originalWindow;
  globalThis.fetch = originalFetch;
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
});
async function invoke(deps, name, args) {
  const response = await handler(proReq('POST', callBody(name, args)), deps);
  return { response, body: await response.json() };
}
async function open(deps) {
  const result = await invoke(deps, 'open_country_brief', { country_code: 'US' });
  assert.equal(result.body.error, undefined);
  return result.body.result.structuredContent.panelRequest;
}
const energy = token => ({ section: 'energy', arguments: { country_code: 'US' }, panel_request: token });

describe('bounded panel reads with an enabled minute limiter', () => {
  it('reads exhausted allowance through the shared protocol bucket without daily or panel reservation', async () => {
    const { deps, pipe } = makeProDeps({ pipelineOpts: { initialCount: 50 } });
    pipe.store.set(dailyCounterKey(PRO_USER_ID), '50');
    counts.set(userBucket, 60);
    for (let i = 0; i < 192; i++) {
      const result = await invoke(deps, 'get_mcp_allowance', {});
      assert.equal(result.body.error, undefined, `status ${i + 1}`);
      assert.equal(result.body.result.structuredContent.remaining, 0);
    }
    const denied = await invoke(deps, 'get_mcp_allowance', {});
    assert.equal(denied.body.error?.code, -32029);
    assert.equal(denied.response.headers.get('X-RateLimit-Limit'), '192');
    assert.equal(pipe.count, 50);
    assert.equal(fetched.length, 0);
    assert.ok(calls.every(call => call.tokens === 192 && call.key.endsWith(`pro-protocol:${PRO_USER_ID}`)));
    assert.equal(counts.get(userBucket), 60);
  });

  it('refuses start_upgrade at the minute limit before any checkout is created (#9144)', async () => {
    const { deps, pipe } = makeProDeps({ getEntitlements: async () => ({ planKey: 'free', features: { tier: 0, mcpAccess: false }, validUntil: Date.now() + 86_400_000 }) });
    const checkouts = [];
    deps.createCheckout = async (input) => {
      checkouts.push(input);
      return { kind: 'created', checkoutUrl: 'https://checkout.dodopayments.com/session/cks_test' };
    };
    let denied;
    for (let i = 0; i < 400 && !denied; i++) {
      const result = await invoke(deps, 'start_upgrade', { plan: 'pro_monthly' });
      if (result.body.error) denied = result;
      else assert.equal(checkouts.length, i + 1);
    }
    assert.ok(denied, 'the minute limiter must refuse within 400 calls');
    assert.equal(denied.body.error.code, -32029);
    assert.equal(checkouts.length, calls.length - 1, 'the refused call reached the limiter but not the checkout relay');
    assert.deepEqual(pipe.ops, []);
  });

  it('shares callable status limits across OAuth and user-key doors', async () => {
    const keyed = makeProDeps({ resolveBearerToContext: async () => ({ kind: 'user_key', userId: PRO_USER_ID }) }).deps;
    const oauth = makeProDeps().deps;
    for (let i = 0; i < 192; i++) assert.equal((await invoke(i % 2 ? keyed : oauth, 'get_mcp_allowance', {})).body.error, undefined);
    assert.equal((await invoke(oauth, 'get_mcp_allowance', {})).body.error?.code, -32029);
    assert.equal(counts.get(userBucket), undefined);
    assert.equal(fetched.length, 0);
  });

  it('bounds conflict replay and actual reads separately without charging rejected reads', async () => {
    const { deps, pipe } = makeProDeps();
    const context = { kind: 'pro', userId: PRO_USER_ID, mcpTokenId: 'k57mcptokenid' };
    const receipt = await admitConflictPanel(context, { allowance: 'mcp', limit: 50 }, pipe.pipeline, {});
    const read = await authorizePanelRead(context, pipe.pipeline, 'get_conflict_events', {}, receipt.token);
    await read.save({
      cached_at: new Date().toISOString(), stale: false,
      conflict_source: { ucdp: { fetchedAt: Date.now(), candidateVersion: '26.0.9', candidateComplete: true, annualFailedPages: 0 } },
      data: { 'ucdp-events': { candidateVersion: '26.0.9', events: [] }, events: { events: [] }, scores: { ciiScores: [] },
        ...(process.env.IRAN_EVENTS_ENABLED === 'true' ? { 'iran-events': { events: [] } } : {}) },
    });
    for (let i = 0; i < 64; i++) assert.equal((await invoke(deps, 'get_conflict_events', { panel_request: receipt.token })).body.error, undefined);
    const denied = await invoke(deps, 'get_conflict_events', { panel_request: receipt.token });
    assert.equal(denied.body.error?.code, -32029);
    assert.equal(denied.response.headers.get('X-RateLimit-Limit'), '64');
    assert.equal(fetched.length, 0);
    assert.equal(counts.get(userBucket), undefined);
    const miss = await authorizePanelRead(context, pipe.pipeline, 'get_conflict_events', { country: 'new filter' }, receipt.token);
    counts.set(`rl:mcp:pro-min:pro-panel:${hashKeySync(miss.rateLimitKey)}`, 64);
    const before = pipe.ops.filter(batch => batch.some(command => command[0] === 'EVAL' && Number(command[2]) === 2)).length;
    assert.equal((await invoke(deps, 'get_conflict_events', { country: 'new filter', panel_request: receipt.token })).body.error?.code, -32029);
    assert.equal(pipe.ops.filter(batch => batch.some(command => command[0] === 'EVAL' && Number(command[2]) === 2)).length, before);
    assert.equal(pipe.count, 1);
  });
  it('bounds prediction replays independently and denied uncached reads do not reserve slots', async () => {
    const { deps, pipe } = makeProDeps();
    const context = { kind: 'pro', userId: PRO_USER_ID, mcpTokenId: 'k57mcptokenid' };
    const receipt = await admitPredictionPanel(context, { allowance: 'mcp', limit: 50 }, pipe.pipeline, {});
    const read = await authorizePanelRead(context, pipe.pipeline, 'get_prediction_markets', {}, receipt.token);
    await read.save({ cached_at: new Date().toISOString(), stale: false, data: { 'markets-bootstrap': { geopolitical: [], tech: [], finance: [] } } });
    for (let i = 0; i < 64; i++) assert.equal((await invoke(deps, 'get_prediction_markets', { panel_request: receipt.token })).body.error, undefined);
    const deniedReplay = await invoke(deps, 'get_prediction_markets', { panel_request: receipt.token });
    assert.equal(deniedReplay.body.error?.code, -32029);
    assert.equal(deniedReplay.response.headers.get('X-RateLimit-Limit'), '64');
    assert.equal(counts.get(userBucket), undefined);
    assert.equal(fetched.length, 0);
    const miss = await authorizePanelRead(context, pipe.pipeline, 'get_prediction_markets', { query: 'not loaded' }, receipt.token);
    counts.set(`rl:mcp:pro-min:pro-panel:${hashKeySync(miss.rateLimitKey)}`, 64);
    const before = pipe.ops.filter(batch => batch.some(command => command[0] === 'EVAL' && Number(command[2]) === 2)).length;
    const deniedRead = await invoke(deps, 'get_prediction_markets', { query: 'not loaded', panel_request: receipt.token });
    assert.equal(deniedRead.body.error?.code, -32029);
    assert.equal(pipe.ops.filter(batch => batch.some(command => command[0] === 'EVAL' && Number(command[2]) === 2)).length, before);
    assert.equal(pipe.count, 1);
  });
  it('bounds market receipt replays separately from ordinary account calls', async () => {
    const { deps, pipe } = makeProDeps();
    const context = { kind: 'pro', userId: PRO_USER_ID, mcpTokenId: 'k57mcptokenid' };
    const receipt = await admitMarketPanel(context, { allowance: 'mcp', limit: 50 }, pipe.pipeline, {});
    const read = await authorizePanelRead(context, pipe.pipeline, 'get_market_data', {}, receipt.token);
    await read.save({ cached_at: new Date().toISOString(), stale: false, data: { 'stocks-bootstrap': { quotes: [] } } });
    for (let i = 0; i < 64; i++) assert.equal((await invoke(deps, 'get_market_data', { panel_request: receipt.token })).body.error, undefined);
    const denied = await invoke(deps, 'get_market_data', { panel_request: receipt.token });
    assert.equal(denied.body.error?.code, -32029);
    assert.equal(denied.response.headers.get('X-RateLimit-Limit'), '64');
    assert.equal(denied.response.headers.get('X-RateLimit-Remaining'), '0');
    assert.equal(fetched.length, 0);
    assert.equal(counts.get(userBucket), undefined);
    assert.equal(pipe.count, 1);
  });
  it('completes a full panel when reconnect notifications reach the IP limit', async () => {
    const { deps, pipe } = makeProDeps();
    const receipt = await open(deps);
    for (let i = 0; i < 64; i++) {
      for (const method of ['initialize', 'notifications/initialized', 'ping']) {
        const response = await handler(proReq('POST', { jsonrpc: '2.0', ...(method === 'notifications/initialized' ? {} : { id: i }), method }), deps);
        if (method === 'notifications/initialized') {
          assert.equal(response.status, i < 60 ? 202 : 429, `notification ${i + 1}`);
          assert.equal(await response.text(), '');
        }
        else assert.equal((await response.json()).error, undefined, `${method} ${i + 1}`);
      }
      assert.equal((await invoke(deps, 'get_country_brief_section', energy(receipt.token))).body.error, undefined, `read ${i + 1}`);
    }
    assert.equal(pipe.count, 1);
    assert.equal(fetched.length, 1);
    assert.equal(counts.get(userBucket), 1);
    assert.equal(counts.get(`rl:mcp:pro-min:pro-protocol:${PRO_USER_ID}`), 128);
    for (let i = 0; i < 64; i++) {
      const setup = await handler(proReq('POST', { jsonrpc: '2.0', id: `setup-fill-${i}`, method: 'ping' }), deps);
      assert.equal((await setup.json()).error, undefined);
    }
    const response = await handler(proReq('POST', { jsonrpc: '2.0', id: 'setup-193', method: 'initialize' }), deps);
    const denied = await response.json();
    assert.equal(denied.id, 'setup-193');
    assert.equal(denied.error?.code, -32029);
    assert.match(denied.error.message, /192.*protocol/);
    assert.equal(response.headers.get('X-RateLimit-Limit'), '192');
    assert.equal(pipe.count, 1);
  });
  it('does not let exhausted setup consume or bypass ordinary data admission', async () => {
    const { deps, pipe } = makeProDeps();
    for (let i = 0; i < 192; i++) {
      const response = await handler(proReq('POST', { jsonrpc: '2.0', id: i, method: 'ping' }), deps);
      assert.equal((await response.json()).error, undefined);
    }
    const receipt = await open(deps);
    assert.equal(pipe.count, 1);
    assert.equal(counts.get(userBucket), 1);
    counts.set(userBucket, 60);
    assert.equal((await invoke(deps, 'open_country_brief', { country_code: 'FR' })).body.error?.code, -32029);
    const response = await handler(proReq('POST', { jsonrpc: '2.0', id: 99, method: 'resources/read', params: { uri: 'worldmonitor://countries/us/risk' } }), deps);
    assert.equal((await response.json()).error?.code, -32029);
    assert.equal((await invoke(deps, 'get_country_brief_section', energy(receipt.token))).body.error, undefined);
    assert.equal(pipe.count, 1);
  });
  it('shares setup limits across OAuth and user-key doors and all catalog methods', async () => {
    const { deps, pipe } = makeProDeps({ resolveBearerToContext: async () => ({ kind: 'user_key', userId: PRO_USER_ID }) });
    for (let i = 0; i < 192; i++) {
      const response = await handler(proReq('POST', { jsonrpc: '2.0', id: i, method: 'ping' }), deps);
      assert.equal((await response.json()).error, undefined);
    }
    const oauth = makeProDeps().deps;
    for (const method of ['initialize', 'ping', 'tools/list', 'resources/list', 'resources/templates/list', 'prompts/list', 'prompts/get', 'skills/list', 'skills/get', 'logging/setLevel']) {
      const response = await handler(proReq('POST', { jsonrpc: '2.0', id: method, method }), oauth);
      assert.equal((await response.json()).error?.code, -32029, method);
    }
    assert.equal(pipe.count, 0);
    assert.equal(fetched.length, 0);
    assert.equal(counts.get(userBucket), undefined);
    assert.ok(calls.every(call => call.tokens === 192 && call.key.endsWith(`pro-protocol:${PRO_USER_ID}`)));
  });
  it('validates revoked credentials before any setup allowance', async () => {
    const { deps, pipe } = makeProDeps({ validateProMcpToken: async () => null });
    const response = await handler(proReq('POST', { jsonrpc: '2.0', id: 42, method: 'initialize' }), deps);
    assert.equal(response.status, 401);
    assert.match((await response.json()).error.message, /revoked/i);
    assert.equal(calls.length, 0);
    assert.equal(pipe.count, 0);
  });
  it('keeps unsupported methods and unknown resources outside the setup scope', async () => {
    const { deps, pipe } = makeProDeps();
    const response = await handler(proReq('POST', { jsonrpc: '2.0', id: 1, method: 'client-minted-setup' }), deps);
    assert.equal((await response.json()).error?.code, -32601);
    counts.set(userBucket, 60);
    for (const body of [
      { jsonrpc: '2.0', id: 2, method: 'another-setup' },
      { jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'ui://client-minted-shell' } },
    ]) assert.equal((await (await handler(proReq('POST', body), deps)).json()).error?.code, -32029);
    assert.ok(calls.every(call => call.key === userBucket && call.tokens === 60));
    assert.equal(pipe.count, 0);
    assert.equal(fetched.length, 0);
  });
  it('retains the operator key combined 60-request burst for setup', async () => {
    process.env.WORLDMONITOR_VALID_KEYS = 'operator-test-key';
    try {
      const { deps } = makeProDeps();
      for (let i = 0; i < 61; i++) {
        const response = await handler(proReq('POST', { jsonrpc: '2.0', id: i, method: 'ping' }, { Authorization: '', 'X-WorldMonitor-Key': 'operator-test-key' }), deps);
        assert.equal((await response.json()).error?.code, i < 60 ? undefined : -32029);
      }
      assert.ok(calls.every(call => call.tokens === 60 && call.key.startsWith('rl:mcp:key:')));
    } finally {
      if (originalEnv.WORLDMONITOR_VALID_KEYS === undefined) delete process.env.WORLDMONITOR_VALID_KEYS;
      else process.env.WORLDMONITOR_VALID_KEYS = originalEnv.WORLDMONITOR_VALID_KEYS;
    }
  });
  it('retains the anonymous discovery 60-request IP burst', async () => {
    const { deps } = makeProDeps();
    for (let i = 0; i < 61; i++) {
      const request = new Request('https://worldmonitor.app/.well-known/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: i, method: 'ping' }) });
      const response = await handler(request, deps);
      assert.equal((await response.json()).error?.code, i < 60 ? undefined : -32029);
    }
    assert.ok(calls.every(call => call.tokens === 60 && call.key.startsWith('rl:mcp:anon:')));
  });
  it('completes paid internal reads after the ordinary user burst is spent', async () => {
    const { deps, pipe } = makeProDeps();
    const receipt = await open(deps);
    assert.equal(counts.get(userBucket), 1);
    counts.set(userBucket, 60);
    const result = await invoke(deps, 'get_country_brief_section', energy(receipt.token));
    assert.equal(result.body.error, undefined);
    assert.equal(result.body.result.structuredContent.state, 'ready');
    assert.equal(counts.get(userBucket), 60);
    assert.equal(pipe.count, 1);
    assert.equal(calls.at(-1).tokens, 64);
    assert.match(calls.at(-1).key, /:pro-panel:/);
    assert.ok(!calls.at(-1).key.includes(receipt.token));
  });
  it('replays loaded observations without starving an uncached section in the same paid panel', async () => {
    const { deps, pipe } = makeProDeps();
    const receipt = await open(deps);
    for (let i = 0; i < 64; i++) {
      const result = await invoke(deps, 'get_country_brief_section', energy(receipt.token));
      assert.equal(result.body.error, undefined, `loaded observation ${i + 1}`);
    }
    assert.equal(fetched.length, 1);
    const fresh = await invoke(deps, 'get_country_brief_section', { section: 'food', arguments: { countryCode: 'US' }, panel_request: receipt.token });
    assert.equal(fresh.body.error, undefined, 'cached replay must leave the unfinished section admitted');
    assert.equal(fresh.body.result.structuredContent.state, 'ready');
    assert.equal(fetched.length, 2);
    assert.equal(pipe.count, 1);
  });
  it('bounds cached replay too, without spending new daily allocations', async () => {
    const { deps, pipe } = makeProDeps();
    const receipt = await open(deps);
    await invoke(deps, 'get_country_brief_section', energy(receipt.token));
    for (let i = 0; i < 64; i++) {
      const result = await invoke(deps, 'get_country_brief_section', energy(receipt.token));
      assert.equal(result.body.error, undefined, `read ${i + 1}`);
    }
    assert.equal(fetched.length, 1);
    const denied = await invoke(deps, 'get_country_brief_section', energy(receipt.token));
    assert.equal(denied.body.error?.code, -32029);
    assert.match(denied.body.error.message, /per minute per panel/);
    assert.equal(denied.response.headers.get('X-RateLimit-Limit'), '64');
    assert.equal(denied.response.headers.get('X-RateLimit-Remaining'), '0');
    assert.equal(pipe.count, 1);
    assert.equal(fetched.length, 1);
  });
  it('records a dispatched JSON-RPC burst denial as a limit event', async () => {
    const { deps } = makeProDeps();
    const receipt = await open(deps);
    await invoke(deps, 'get_country_brief_section', energy(receipt.token));
    await invoke(deps, 'get_country_brief_section', energy(receipt.token));
    const panelBucket = calls.at(-1).key;
    counts.set(panelBucket, 64);
    const events = [];
    const pending = [];
    const transport = globalThis.fetch;
    process.env.USAGE_TELEMETRY = '1';
    process.env.AXIOM_API_TOKEN = 'stub-token';
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('axiom.co')) {
        events.push(...JSON.parse(init.body));
        return Response.json({});
      }
      return transport(url, init);
    };
    try {
      const response = await handler(proReq('POST', callBody('get_country_brief_section', energy(receipt.token))), deps, { waitUntil: promise => pending.push(promise) });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).error.code, -32029);
      await Promise.all(pending);
      assert.equal(events.length, 1);
      assert.equal(events[0].reason, 'rate_limit_429');
      assert.equal(events[0].tool_name, 'get_country_brief_section');
    } finally {
      globalThis.fetch = transport;
      delete process.env.USAGE_TELEMETRY;
      delete process.env.AXIOM_API_TOKEN;
    }
  });
  it('preserves uncached read slots across denied retries until the minute window recovers', async () => {
    const { deps, pipe } = makeProDeps();
    const receipt = await open(deps);
    await invoke(deps, 'get_country_brief_section', energy(receipt.token));
    const panelBucket = calls.at(-1).key;
    counts.set(panelBucket, 64);
    const fresh = { section: 'food', arguments: { countryCode: 'US' }, panel_request: receipt.token };
    for (let i = 0; i < 64; i++) assert.equal((await invoke(deps, 'get_country_brief_section', fresh)).body.error?.code, -32029);
    assert.equal(fetched.length, 1);
    counts.set(panelBucket, 0);
    const recovered = await invoke(deps, 'get_country_brief_section', fresh);
    assert.equal(recovered.body.error, undefined);
    assert.equal(recovered.body.result.structuredContent.state, 'ready');
    assert.equal(fetched.length, 2);
    assert.equal(pipe.count, 1);
  });
  it('retains the 64 uncached work budget independently of replay capacity and minute recovery', async () => {
    const { deps, pipe } = makeProDeps();
    const receipt = await open(deps);
    await invoke(deps, 'get_country_brief_section', energy(receipt.token));
    const cold = { section: 'food', arguments: { countryCode: 'US' }, panel_request: receipt.token };
    const transport = globalThis.fetch;
    globalThis.fetch = async url => {
      fetched.push(String(url));
      return Response.json({ countryCode: 'US', upstreamUnavailable: true });
    };
    try {
      for (let i = 0; i < 63; i++) {
        const result = await invoke(deps, 'get_country_brief_section', cold);
        assert.equal(result.body.error, undefined, `uncached attempt ${i + 2}`);
        assert.equal(result.body.result.structuredContent.value.upstreamUnavailable, true);
      }
      for (let i = 0; i < 64; i++) assert.equal((await invoke(deps, 'get_country_brief_section', energy(receipt.token))).body.error, undefined);
      const denied = await invoke(deps, 'get_country_brief_section', cold);
      assert.equal(denied.body.error.code, -32029);
      counts.clear();
      const durable = await invoke(deps, 'get_country_brief_section', cold);
      assert.equal(durable.body.error.code, -32029);
      assert.match(durable.body.error.message, /read budget/);
      assert.equal((await invoke(deps, 'get_country_brief_section', energy(receipt.token))).body.error, undefined);
      assert.equal(fetched.length, 64);
      assert.equal(pipe.count, 1);
    } finally { globalThis.fetch = transport; }
  });
  it('keeps ordinary openings and tool calls on the plan user burst', async () => {
    const { deps, pipe } = makeProDeps();
    counts.set(userBucket, 60);
    const opening = await invoke(deps, 'open_country_brief', { country_code: 'US' });
    assert.equal(opening.body.error?.code, -32029);
    const ordinary = await invoke(deps, 'get_country_brief_section', { section: 'energy', arguments: { country_code: 'US' } });
    assert.equal(ordinary.body.error?.code, -32029);
    assert.equal(pipe.count, 0);
    assert.equal(fetched.length, 0);
    assert.ok(calls.every(call => call.key === userBucket && call.tokens === 60));
  });
  it('spends the resource-read minute limit once before delegated tool dispatch', async () => {
    const { deps } = makeProDeps();
    const response = await handler(proReq('POST', { jsonrpc: '2.0', id: 100, method: 'resources/read', params: { uri: 'worldmonitor://countries/us/risk' } }), deps);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).error, undefined);
    assert.equal(counts.get(userBucket), 1);
  });
  it('does not let forged or country-mismatched tokens escape the user burst', async () => {
    const { deps } = makeProDeps();
    const receipt = await open(deps);
    counts.set(userBucket, 60);
    const expired = receipt.token.split('.');
    expired[2] = String(Date.now() - 1);
    for (const args of [energy('forged'), energy(expired.join('.')), { ...energy(receipt.token), arguments: { country_code: 'FR' } }]) {
      const denied = await invoke(deps, 'get_country_brief_section', args);
      assert.equal(denied.body.error?.code, -32029);
    }
    assert.equal(fetched.length, 0);
    assert.ok(!calls.some(call => call.key.includes(':pro-panel:')));
  });
  it('rejects another owner\'s valid signed receipt without a panel burst bucket', async () => {
    const { deps, pipe } = makeProDeps();
    const receipt = await admitCountryPanel({ kind: 'pro', userId: 'other-user', mcpTokenId: 'other-token' }, { allowance: 'mcp', limit: 50 }, pipe.pipeline, { country_code: 'US' });
    const denied = await invoke(deps, 'get_country_brief_section', energy(receipt.token));
    assert.equal(denied.body.error?.code, -32602);
    assert.equal(counts.get(userBucket), 1);
    assert.equal(fetched.length, 0);
    assert.ok(!calls.some(call => call.key.includes(':pro-panel:')));
  });
  it('uses the same bounded read bucket for an admitted news map snapshot', async () => {
    const { deps, pipe } = makeProDeps();
    const receipt = await admitNewsPanel({ kind: 'pro', userId: PRO_USER_ID, mcpTokenId: 'k57mcptokenid' }, { allowance: 'mcp', limit: 50 }, pipe.pipeline, {});
    counts.set(userBucket, 60);
    const result = await invoke(deps, 'get_natural_disasters', { dataset: ['earthquakes'], limit: 20, panel_request: receipt.token });
    assert.equal(result.body.error, undefined);
    assert.equal(counts.get(userBucket), 60);
    assert.equal(calls.at(-1).tokens, 64);
    assert.match(calls.at(-1).key, /:pro-panel:/);
    assert.equal(pipe.count, 1);
  });
  it('keeps API-plan reads on their account burst even with a valid panel token', async () => {
    const { deps, pipe } = makeProDeps({ getEntitlements: async () => ({ planKey: 'api_starter', features: { tier: 1, mcpAccess: true, planLimits: { mcpCallsPerDay: 'shared-api-budget', apiRequestsPerDay: 1000, mcpBurstRequestsPerMinute: 60 } }, validUntil: Date.now() + 86400000 }) });
    const receipt = await admitCountryPanel({ kind: 'pro', userId: PRO_USER_ID, mcpTokenId: 'k57mcptokenid' }, { allowance: 'mcp', limit: 50 }, pipe.pipeline, { country_code: 'US' });
    counts.set(userBucket, 60);
    const denied = await invoke(deps, 'get_country_brief_section', energy(receipt.token));
    assert.equal(denied.body.error?.code, -32029);
    assert.ok(!calls.some(call => call.key.includes(':pro-panel:')));
    assert.equal(fetched.length, 0);
  });
  it('rejects unknown tools with a token under the ordinary user burst', async () => {
    const { deps } = makeProDeps();
    const receipt = await open(deps);
    counts.set(userBucket, 60);
    const denied = await invoke(deps, 'not_a_tool', { panel_request: receipt.token });
    assert.equal(denied.body.error?.code, -32029);
    assert.equal(fetched.length, 0);
  });
  for (const kind of ['pro', 'user_key']) {
    for (const withPanel of [false, true]) {
      it(`limits schema-invalid ${kind} calls ${withPanel ? 'with' : 'without'} panel_request before quota or panel reservation`, async () => {
        const { deps, pipe } = makeProDeps({
          resolveBearerToContext: async () => ({ kind, userId: PRO_USER_ID, ...(kind === 'pro' ? { mcpTokenId: 'k57mcptokenid' } : {}) }),
          pipelineOpts: { initialCount: 2 },
        });
        const args = { asset_class: ['invalid'], ...(withPanel ? { panel_request: 'forged' } : {}) };
        counts.set(userBucket, 59);
        const invalid = await invoke(deps, 'get_market_data', args);
        assert.equal(invalid.body.error?.code, -32602);
        const denied = await invoke(deps, 'get_market_data', args);
        assert.equal(denied.body.error?.code, -32029);
        assert.equal(denied.response.headers.get('X-RateLimit-Limit'), '60');
        assert.equal(counts.get(userBucket), 61);
        assert.equal(calls.length, 2);
        assert.ok(calls.every(call => call.key === userBucket && call.tokens === 60));
        assert.equal(pipe.count, 2);
        assert.deepEqual(pipe.ops, []);
        assert.equal(fetched.length, 0);
      });
    }
  }
  for (const kind of ['pro', 'user_key']) {
    for (const withPanel of [false, true]) {
      it(`limits write-scope denials for ${kind} calls ${withPanel ? 'with' : 'without'} panel_request under the user burst`, async () => {
        const { deps, pipe } = makeProDeps({
          resolveBearerToContext: async () => ({
            kind,
            userId: PRO_USER_ID,
            scope: 'mcp',
            ...(kind === 'pro' ? { mcpTokenId: 'k57mcptokenid' } : {}),
          }),
          pipelineOpts: { initialCount: 2 },
        });
        const args = {
          investigation_id: 'inv-suez-ais-2026',
          pinned: true,
          ...(withPanel ? { panel_request: 'forged' } : {}),
        };
        counts.set(userBucket, 59);
        const deniedScope = await invoke(deps, 'pin_investigation', args);
        assert.equal(deniedScope.response.status, 403);
        assert.equal(deniedScope.body.error?.data?.code, 'INSUFFICIENT_SCOPE');
        const limited = await invoke(deps, 'pin_investigation', args);
        assert.equal(limited.body.error?.code, -32029);
        assert.equal(limited.response.headers.get('X-RateLimit-Limit'), '60');
        assert.equal(counts.get(userBucket), 61);
        assert.equal(calls.length, 2);
        assert.ok(calls.every(call => call.key === userBucket && call.tokens === 60));
        assert.equal(pipe.count, 2);
        assert.deepEqual(pipe.ops, []);
        assert.equal(fetched.length, 0);
      });
    }
  }
  it('meters write-scoped calls carrying panel_request once even when validation fails downstream', async () => {
    const { deps, pipe } = makeProDeps({
      resolveBearerToContext: async () => ({
        kind: 'pro',
        userId: PRO_USER_ID,
        mcpTokenId: 'k57mcptokenid',
        scope: 'mcp_pro mcp:write',
      }),
      pipelineOpts: { initialCount: 2 },
    });
    const result = await invoke(deps, 'pin_investigation', {
      investigation_id: 'inv-suez-ais-2026',
      pinned: true,
      panel_request: 'forged',
    });
    assert.equal(result.body.error?.code, -32602);
    assert.equal(counts.get(userBucket), 1);
    assert.equal(calls.length, 1);
    assert.equal(pipe.count, 2);
    assert.equal(fetched.length, 0);
  });
  it('retains revocation checks before replaying paid data', async () => {
    let revoked = false;
    const { deps } = makeProDeps({ getEntitlements: async () => ({ planKey: 'pro', features: { tier: 1, mcpAccess: !revoked }, validUntil: Date.now() + 86400000 }) });
    const receipt = await open(deps);
    assert.equal((await invoke(deps, 'get_country_brief_section', energy(receipt.token))).body.error, undefined);
    revoked = true;
    const denied = await invoke(deps, 'get_country_brief_section', energy(receipt.token));
    assert.equal(denied.response.status, 403);
    assert.equal(fetched.length, 1);
  });
});
