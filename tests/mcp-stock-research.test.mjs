import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import Ajv2020 from 'ajv/dist/2020.js';
import handler from '../api/mcp.ts';
import { callBody, HMAC_SECRET, makeProDeps, proReq } from './helpers/mcp-pro-deps.mjs';
import { mcpHandler } from '../api/mcp/handler.ts';
import { TOOL_REGISTRY, buildPublicTool, toolAccess, toolWeight } from '../api/mcp/registry/index.ts';

const originalFetch = globalThis.fetch;
const originalSecret = process.env.MCP_INTERNAL_HMAC_SECRET;
const originalKeys = process.env.WORLDMONITOR_VALID_KEYS;
afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const [key, value] of [['MCP_INTERNAL_HMAC_SECRET', originalSecret], ['WORLDMONITOR_VALID_KEYS', originalKeys]]) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});
const tool = () => {
  const found = TOOL_REGISTRY.find(candidate => candidate.name === 'get_stock_research');
  assert.ok(found, 'get_stock_research must be callable');
  return found;
};
const call = args => tool()._execute(args, 'https://worldmonitor.app', { kind: 'env_key', apiKey: 'wm_stock_fixture' });
const analysis = { available: true, symbol: 'AAPL', signal: 'Hold', signalScore: 0,
  generatedAt: '2026-09-30T12:00:00Z', fallback: true, provider: 'technical', model: '',
  ratingSignal: 'Watch', engineVersion: 'v8', riskFactors: ['fixture risk'], headlines: [],
};
const backtest = { available: true, symbol: 'AAPL', evaluations: [], winRate: 0,
  ratingBasis: 'technical-only', engineVersion: 'v4', evalWindowDays: 10,
};

describe('stock research on the shared MCP endpoint', () => {
  const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
  const stock = 'get_stock_research';
  const uri = 'skill://research-stocks/SKILL.md';
  const meta = { 'io.modelcontextprotocol/clientInfo': { name: 'Claude Desktop', version: '1' } };

  it('keeps stock research for other clients including ChatGPT and Codex', async () => {
    const { deps } = makeProDeps();
    for (const userAgent of ['openai-mcp/1.0 (ChatGPT)', 'openai-mcp/1.0 (Codex)', 'Cursor', 'generic']) {
      const response = await mcpHandler(proReq('POST', list, { 'User-Agent': userAgent }), deps);
      assert.ok((await response.json()).result.tools.some(t => t.name === stock), userAgent);
    }
    for (const method of ['skills/get', 'resources/read']) {
      const res = await mcpHandler(proReq('POST', { ...list, method, params: { uri } }), deps);
      assert.ok((await res.json()).result, method);
    }
  });

  it('honors a Claude OAuth grant even when the transport has no client hints', async () => {
    process.env.MCP_INTERNAL_HMAC_SECRET = HMAC_SECRET;
    const { deps } = makeProDeps();
    const resolve = deps.resolveBearerToContext;
    deps.resolveBearerToContext = async token => ({ ...await resolve(token), claude: true });
    const rpc = async body => (await mcpHandler(proReq('POST', body), deps)).json();
    assert.ok(!(await rpc(list)).result.tools.some(t => t.name === stock));
    const called = await rpc(callBody(stock, { operation: 'analysis', symbols: ['AAPL'] }));
    assert.equal(called.error.message, 'Unknown tool: get_stock_research');
    assert.equal((await rpc({ ...list, method: 'resources/read', params: { uri } })).error.code, -32602);
  });

  it('restricts pre-marker Pro bearers by grant without affecting other grants for the same user', async () => {
    process.env.MCP_INTERNAL_HMAC_SECRET = HMAC_SECRET;
    const { deps } = makeProDeps();
    const validate = deps.validateProMcpToken;
    deps.validateProMcpToken = async (id, options) => ({
      ...await validate(id), ok: 'valid', claude: options?.includeHostPolicy === true,
    });
    const rpc = async body => (await mcpHandler(proReq('POST', body), deps)).json();
    assert.ok(!(await rpc(list)).result.tools.some(t => t.name === stock));
    assert.equal((await rpc(callBody(stock, { operation: 'analysis', symbols: ['AAPL'] }))).error.message,
      'Unknown tool: get_stock_research');
    assert.equal((await rpc({ ...list, method: 'resources/read', params: { uri } })).error.code, -32602);
    deps.validateProMcpToken = validate;
    assert.ok((await rpc(list)).result.tools.some(t => t.name === stock));
  });

  it('excludes stock research and checkout for Claude, including legacy sessions and per-request client info', async () => {
    process.env.MCP_INTERNAL_HMAC_SECRET = HMAC_SECRET;
    const { deps } = makeProDeps();
    const init = await mcpHandler(proReq('POST', { ...list, method: 'initialize', params: {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'Claude Desktop', version: '1' },
    } }), deps);
    const session = init.headers.get('Mcp-Session-Id');
    assert.ok(session);
    for (const [headers, _meta] of [
      [{ 'User-Agent': 'Claude-User' }], [{ 'User-Agent': 'claude-code/2.0' }],
      [{ 'User-Agent': 'Claude Desktop' }], [{ 'User-Agent': 'Anthropic/1' }],
      [{ Origin: 'https://claude.ai' }], [{ 'Mcp-Session-Id': session }], [{}, meta],
    ]) {
      const invoke = async body => (await mcpHandler(proReq('POST', {
        ...body, params: { ...body.params, _meta },
      }, headers), deps)).json();
      const tools = (await invoke(list)).result.tools.map(t => t.name);
      assert.ok(!tools.includes(stock));
      assert.ok(tools.includes('get_market_data') && !tools.includes('start_upgrade'));
      const direct = await invoke(callBody(stock, { operation: 'history', symbols: ['AAPL'] }));
      assert.equal(direct.error.message, 'Unknown tool: get_stock_research');
      const described = (await invoke(callBody('describe_tool', { tool_name: stock }))).result.structuredContent;
      assert.equal(described.error, 'unknown_tool');
      assert.ok(!described.available.includes(stock));
      for (const method of ['skills/get', 'resources/read']) {
        assert.equal((await invoke({ ...list, method, params: { uri } })).error.code, -32602);
      }
    }
  });
});

describe('stock research MCP workflow', () => {
  it('reaches the four fixed routes with generated-client query contracts', async () => {
    const cases = [
      ['analysis', 'analyze-stock', { symbol: 'AAPL', include_news: 'false' }, analysis],
      ['backtest', 'backtest-stock', { symbol: 'AAPL', eval_window_days: '10' }, backtest],
      ['history', 'get-stock-analysis-history', { symbols: 'AAPL', include_news: 'false', limit_per_symbol: '4' }, { items: [{ symbol: 'AAPL', snapshots: [analysis] }] }],
      ['stored-backtests', 'list-stored-stock-backtests', { symbols: 'AAPL', eval_window_days: '10' }, { items: [backtest] }],
    ];
    const ajv = new Ajv2020({ strict: true, strictRequired: false, allowUnionTypes: true, validateFormats: false });
    const validate = ajv.compile(buildPublicTool(tool(), { compressDescriptions: false }).outputSchema.anyOf[0]);
    for (const [operation, route, query, data] of cases) {
      globalThis.fetch = async (input, init) => {
        const url = new URL(String(input));
        assert.equal(url.pathname, `/api/market/v1/${route}`);
        assert.deepEqual(Object.fromEntries(url.searchParams), query);
        assert.equal(init.headers['X-WorldMonitor-Key'], 'wm_stock_fixture');
        assert.equal(init.headers['User-Agent'], 'worldmonitor-mcp-edge/1.0');
        return Response.json(data);
      };
      const result = await call({ operation, symbols: [' aapl '] });
      assert.deepEqual(result, { operation, data });
      assert.ok(validate(result), JSON.stringify(validate.errors));
    }
  });

  it('preserves full watchlists and explicit options without silent truncation', async () => {
    const symbols = Array.from({ length: 50 }, (_, i) => `STOCK${i}`);
    globalThis.fetch = async input => {
      const url = new URL(String(input));
      assert.deepEqual(url.searchParams.getAll('symbols'), symbols);
      assert.equal(url.searchParams.get('limit_per_symbol'), '32');
      assert.equal(url.searchParams.get('include_news'), 'true');
      return Response.json({ items: [] });
    };
    assert.deepEqual((await call({ operation: 'history', symbols, limit_per_symbol: 32, include_news: true })).data, { items: [] });
    globalThis.fetch = async input => {
      assert.equal(new URL(String(input)).searchParams.get('eval_window_days'), '30');
      return Response.json({ available: false, symbol: 'UNKNOWN', evaluations: [] });
    };
    assert.equal((await call({ operation: 'backtest', symbols: ['UNKNOWN'], eval_window_days: 30 })).data.available, false);
  });

  it('documents operation-specific payloads and empty saved results', () => {
    const ajv = new Ajv2020({ strict: true, strictRequired: false, validateFormats: false });
    const validate = ajv.compile(tool().outputSchema);
    for (const operation of ['history', 'stored-backtests']) {
      assert.ok(validate({ operation, data: { items: [] } }), JSON.stringify(validate.errors));
      assert.equal(validate({ operation, data: analysis }), false);
    }
    for (const operation of ['analysis', 'backtest']) {
      assert.equal(validate({ operation, data: { items: [] } }), false);
    }
    assert.equal(validate({ operation: 'history', data: { items: [backtest] } }), false);
    assert.equal(validate({ operation: 'stored-backtests', data: { items: [{ symbol: 'AAPL', snapshots: [analysis] }] } }), false);
  });

  it('rejects malformed symbols, limits and operation-specific options before fetching', async () => {
    globalThis.fetch = async () => assert.fail('invalid requests must not fetch');
    for (const args of [ {}, { operation: 'other', symbols: ['AAPL'] },
      { operation: 'analysis', symbols: [] }, { operation: 'analysis', symbols: ['AAPL', 'MSFT'] },
      { operation: 'history', symbols: Array(51).fill('AAPL') }, { operation: 'history', symbols: ['AAPL,A'] },
      { operation: 'history', symbols: ['AAPL\nMSFT'] }, { operation: 'history', symbols: ['A'.repeat(33)] },
      { operation: 'history', symbols: ['AAPL'], limit_per_symbol: 33 },
      { operation: 'backtest', symbols: ['AAPL'], eval_window_days: 2 },
      { operation: 'backtest', symbols: ['AAPL'], include_news: true },
      { operation: 'analysis', symbols: ['AAPL'], limit_per_symbol: 4 },
      { operation: 'history', symbols: ['AAPL'], eval_window_days: 10 },
      { operation: 'analysis', symbols: ['AAPL'], include_news: 'true' },
    ]) await assert.rejects(call(args), error => error.name === 'RpcValidationError');
  });

  it('preserves subscription, provider quota backoff and gateway validation errors', async () => {
    assert.equal(toolAccess(tool()), 'subscription');
    assert.equal(toolWeight(tool()), 2);
    assert.equal(tool().annotations.readOnlyHint, false);
    assert.equal(tool().annotations.idempotentHint, false);
    assert.equal(tool().annotations.destructiveHint, false);
    globalThis.fetch = async () => new Response(null, { status: 503, headers: { 'X-Billing-Verification': 'renewal_verification_pending', 'Retry-After': '10' } });
    await assert.rejects(call({ operation: 'analysis', symbols: ['AAPL'] }), error => error.name === 'BillingDenialError');
    globalThis.fetch = async () => new Response(null, { status: 429, headers: { 'Retry-After': '3600' } });
    await assert.rejects(call({ operation: 'backtest', symbols: ['AAPL'] }), error => error.name === 'ToolBackoffError' && error.retryAfter === '3600');
    globalThis.fetch = async () => Response.json({ violations: [{ field: 'symbol', description: 'Unknown symbol' }] }, { status: 400 });
    await assert.rejects(call({ operation: 'analysis', symbols: ['AAPL'] }), error => error.name === 'RpcValidationError' && error.violations[0].field === 'symbol');
  });

  it('signs account identity without forwarding user-key plaintext', async () => {
    process.env.MCP_INTERNAL_HMAC_SECRET = 'stock-fixture-signing-secret';
    globalThis.fetch = async (_input, init) => {
      assert.equal(init.headers['X-WM-MCP-User-Id'], 'stock-test-user');
      assert.ok(init.headers['X-WM-MCP-Internal']);
      assert.equal(init.headers['X-WorldMonitor-Key'], undefined);
      return Response.json({ items: [] });
    };
    await tool()._execute({ operation: 'history', symbols: ['AAPL'] }, 'https://worldmonitor.app', { kind: 'user_key', userId: 'stock-test-user', apiKey: 'must-not-be-forwarded' });
  });

  it('dispatches a real MCP call and denies uncredentialed stock research', async () => {
    process.env.WORLDMONITOR_VALID_KEYS = 'wm_stock_fixture';
    globalThis.fetch = async input => {
      assert.equal(new URL(String(input)).pathname, '/api/market/v1/analyze-stock');
      return Response.json(analysis);
    };
    const request = key => new Request('https://worldmonitor.app/mcp', { method: 'POST', headers: {
      'Content-Type': 'application/json', ...(key ? { 'X-WorldMonitor-Key': key } : {}),
    }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_stock_research', arguments: { operation: 'analysis', symbols: ['AAPL'] } } }) });
    const response = await handler(request('wm_stock_fixture'));
    assert.equal(response.status, 200);
    const result = (await response.json()).result;
    assert.notEqual(result.isError, true);
    assert.deepEqual(result.structuredContent, { operation: 'analysis', data: analysis });
    assert.equal((await handler(request())).status, 401);
  });
  for (const operation of ['analysis', 'history']) {
    it(`filters both news-based narratives before ChatGPT projects stock ${operation}`, async () => {
      process.env.WORLDMONITOR_VALID_KEYS = 'wm_stock_fixture';
      const narrative = 'news-derived fixture';
      const snapshot = {
        ...analysis, headlines: [{ title: 'Headline', source: 'Publisher', link: 'https://example.org/news' }],
        newsSummary: narrative, newsSentiment: 0.5, summary: narrative, technicalSummary: narrative,
        whyNow: narrative, action: narrative, confidence: narrative, riskFactors: [narrative], bullishFactors: [narrative],
        ratingSummary: narrative, ratingWhyNow: narrative, ratingAction: narrative, ratingConfidence: narrative,
        ratingRiskFactors: [narrative], ratingBullishFactors: [narrative],
      };
      // A saved snapshot without news metadata must still follow include_news.
      const older = { symbol: 'AAPL', available: true, ratingSummary: narrative, summary: narrative };
      const data = operation === 'analysis' ? snapshot : { items: [{ symbol: 'AAPL', snapshots: [snapshot, older] }] };
      globalThis.fetch = async () => Response.json(data);
      const invoke = async (ua, jmespath) => {
        const response = await handler(new Request('https://worldmonitor.app/mcp', {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'X-WorldMonitor-Key': 'wm_stock_fixture', 'User-Agent': ua },
          body: JSON.stringify(callBody('get_stock_research', { operation, symbols: ['AAPL'], include_news: true, jmespath })),
        }));
        return (await response.json()).result;
      };
      const chat = await invoke('openai-mcp/1.0');
      assert.doesNotMatch(JSON.stringify(chat), /news-derived fixture|newsSentiment/);
      const filtered = operation === 'analysis' ? chat.structuredContent.data : chat.structuredContent.data.items[0].snapshots[0];
      assert.deepEqual(filtered.headlines, snapshot.headlines);
      assert.equal(filtered.signalScore, snapshot.signalScore);
      const path = operation === 'analysis' ? 'data' : 'data.items[0].snapshots[0]';
      const projection = `${path}.{ticker: symbol, rating: ratingSummary, reason: ratingWhyNow, technical: summary}`;
      const projected = await invoke('openai-mcp/1.0', projection);
      assert.deepEqual(JSON.parse(projected.content[0].text), { ticker: 'AAPL', rating: null, reason: null, technical: null });
      assert.deepEqual((await invoke('openai-mcp/1.0 (Codex)')).structuredContent, { operation, data });
    });
  }

  it('returns a budget envelope for oversized saved history rather than claiming complete results', async () => {
    process.env.WORLDMONITOR_VALID_KEYS = 'wm_stock_fixture';
    globalThis.fetch = async () => Response.json({ items: [{ symbol: 'AAPL', snapshots: [{ ...analysis, summary: 'x'.repeat(600000) }] }] });
    const request = new Request('https://worldmonitor.app/mcp', { method: 'POST', headers: {
      'Content-Type': 'application/json', 'X-WorldMonitor-Key': 'wm_stock_fixture',
    }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_stock_research', arguments: { operation: 'history', symbols: ['AAPL'] } } }) });
    const response = await handler(request);
    const result = (await response.json()).result;
    assert.equal(result.structuredContent._budget_exceeded, true);
    assert.equal(result.structuredContent.budget_bytes, 524288);
    assert.match(result.structuredContent.hint, /jmespath/);
    assert.equal(result.structuredContent.data, undefined);
  });

});
