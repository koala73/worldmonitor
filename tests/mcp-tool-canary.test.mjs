// Unit coverage for scripts/mcp-tool-canary.mjs (the scheduled authenticated
// MCP tool canary). Two things are pinned here:
//   1. Every failure mode the canary exists to catch turns the run red, and a
//      single transient failure is absorbed by the one retry.
//   2. Fixture coverage against the in-repo tool registry: a PR that adds a
//      read-only tool whose input rejects {} must add a canary fixture in the
//      same PR, and a fixture may not outlive its tool.

import { describe, it, before } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';

import {
  buildFixtures,
  evaluateCall,
  finalizeRun,
  findUncoveredTools,
  isWellFormedKey,
  parseRpcBody,
  publishIssue,
  renderMarkdown,
  requiresInput,
  runCanary,
  RETRY_DELAY_MS,
  selectCanaryTools,
  summarize,
  ISSUE_TITLE,
} from '../scripts/mcp-tool-canary.mjs';
import { CACHED_FETCH_NEGATIVE_TTL_SECONDS } from '../server/_shared/redis.ts';

const OUTPUT_SCHEMA = {
  type: 'object',
  properties: { cached_at: { type: 'string' }, stale: { type: 'boolean' }, data: { type: 'object', required: ['items'] } },
  required: ['data'],
};

function tool(name, extra = {}) {
  return {
    name,
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, required: [] },
    outputSchema: OUTPUT_SCHEMA,
    ...extra,
  };
}

function rpcResult(result, id = 1) {
  return JSON.stringify({ jsonrpc: '2.0', id, result });
}

const GOOD = { content: [{ type: 'text', text: '{}' }], structuredContent: { cached_at: 'x', stale: false, data: { items: [] } } };

// Fake MCP endpoint: `tools` drives tools/list; `responder(name, args, attempt)`
// returns { status, body } or throws for tools/call.
function fakeFetch(tools, responder, describeResponder = null) {
  const attempts = new Map();
  const calls = [];
  const fetchImpl = async (_url, init) => {
    const msg = JSON.parse(init.body);
    assert.equal(init.headers['X-WorldMonitor-Key'], 'wm_test');
    if (msg.method === 'tools/list') {
      return new Response(rpcResult({ tools }, msg.id), { status: 200 });
    }
    // describe_tool serves the outputSchema a tool leaves out of tools/list,
    // unless the test supplies its own describe_tool answer.
    if (msg.params.name === 'describe_tool' && describeResponder) {
      const r = await describeResponder(msg.params.arguments.tool_name);
      return new Response(r.body, { status: r.status ?? 200 });
    }
    const { name, arguments: args } = msg.params;
    const n = (attempts.get(name) ?? 0) + 1;
    attempts.set(name, n);
    calls.push({ name, args, attempt: n });
    const r = await responder(name, args, n);
    return new Response(r.body, { status: r.status ?? 200 });
  };
  return { fetchImpl, calls };
}

const FAST = { retryDelayMs: 0, minStartGapMs: 0, log: () => {} };

describe('evaluateCall', () => {
  it('passes a 200 answer whose structuredContent matches the schema', () => {
    const v = evaluateCall({ status: 200, body: rpcResult(GOOD) }, null);
    assert.equal(v.ok, true);
  });

  it('fails each way a 200 can still be a broken tool', () => {
    assert.equal(evaluateCall({ status: 200, body: rpcResult({ isError: true, content: [{ type: 'text', text: 'boom' }] }) }).kind, 'tool_error');
    assert.equal(evaluateCall({ status: 200, body: rpcResult({ content: [] }) }).kind, 'no_structured');
    assert.equal(evaluateCall({ status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'x' } }) }).kind, 'rpc_error');
    assert.equal(evaluateCall({ status: 200, body: '<html>' }).kind, 'rpc_error');
    assert.equal(evaluateCall({ status: 502, body: '' }).kind, 'http');
    assert.equal(evaluateCall({ timedOut: true }).kind, 'timeout');
    assert.equal(evaluateCall({ error: 'ECONNRESET' }).kind, 'transport');
  });

  it('fails a budget-exceeded stub, which carries no data even though it answers 200 (#10849)', () => {
    const stub = { _budget_exceeded: true, budget_bytes: 262144, actual_bytes: 1240632, hint: 'Response exceeds tool output budget.' };
    const v = evaluateCall({ status: 200, body: rpcResult({ content: [{ type: 'text', text: JSON.stringify(stub) }], structuredContent: stub }) }, () => true);
    assert.equal(v.ok, false);
    assert.equal(v.kind, 'budget_exceeded');
    assert.match(v.detail, /1240632 bytes over a 262144-byte budget/);
  });

  it('accepts only the JSON-RPC error codes a fixture names', () => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32002, message: 'user-bound' } });
    assert.equal(evaluateCall({ status: 200, body }, null, { acceptRpcErrorCodes: [-32002] }).ok, true);
    assert.equal(evaluateCall({ status: 200, body }, null, { acceptRpcErrorCodes: [] }).ok, false);
  });

  it('reads a single-message SSE body', () => {
    assert.deepEqual(parseRpcBody(`event: message\ndata: ${rpcResult(GOOD)}\n\n`).result, GOOD);
  });
});

describe('runCanary', () => {
  it('is healthy when every tool answers within contract, and records stale answers without failing', async () => {
    const tools = [tool('get_a'), tool('get_b')];
    const { fetchImpl } = fakeFetch(tools, (name) => ({
      body: rpcResult(name === 'get_b' ? { ...GOOD, structuredContent: { ...GOOD.structuredContent, stale: true } } : GOOD),
    }));
    const report = await runCanary({ key: 'wm_test', fetchImpl, ...FAST });
    const s = summarize(report);
    assert.equal(s.healthy, true);
    assert.equal(s.passed.length, 2);
    assert.deepEqual(s.stale.map((r) => r.name), ['get_b']);
  });

  it('probes grouped modes through the listed read-only tool and preserves separate results', async () => {
    const history = tool('search_intel_history', {
      inputSchema: { properties: { mode: { enum: ['search', 'timeline', 'similar'] } } },
    });
    const { fetchImpl, calls } = fakeFetch([history], () => ({ body: rpcResult(GOOD) }));
    const report = await runCanary({ key: 'wm_test', fetchImpl, ...FAST });
    assert.deepEqual(report.results.map(r => r.name), ['get_intel_timeline', 'get_similar_events', 'search_intel_history']);
    assert.ok(calls.every(c => c.name === history.name));
    assert.deepEqual(calls.map(c => c.args.mode ?? 'search').sort(), ['search', 'similar', 'timeline']);
    assert.deepEqual(selectCanaryTools([{ ...history, annotations: {} }]), []);
    assert.equal(selectCanaryTools([tool(history.name)]).length, 1);
  });

  it('retries the default and grouped modes independently on the same listed tool', async () => {
    const history = tool('search_intel_history', {
      inputSchema: { properties: { mode: { enum: ['search', 'timeline', 'similar'] } } },
    });
    const failOnce = new Set(['search', 'timeline']);
    const { fetchImpl, calls } = fakeFetch([history], (_name, args) => (
      failOnce.delete(args.mode ?? 'search') ? { status: 503, body: '' } : { body: rpcResult(GOOD) }
    ));
    const report = await runCanary({ key: 'wm_test', fetchImpl, ...FAST });
    assert.equal(summarize(report).healthy, true);
    assert.ok(calls.every(c => c.name === history.name));
    assert.deepEqual(calls.map(c => c.args.mode ?? 'search').sort(), ['search', 'search', 'similar', 'timeline', 'timeline']);
  });

  it('fails on an outputSchema mismatch even though the call answered 200', async () => {
    const { fetchImpl } = fakeFetch([tool('get_a')], () => ({
      body: rpcResult({ content: [], structuredContent: { data: { wrong: true } } }),
    }));
    const report = await runCanary({ key: 'wm_test', fetchImpl, ...FAST });
    assert.equal(summarize(report).healthy, false);
    assert.equal(report.results[0].kind, 'schema');
    assert.equal(report.results[0].attempts, 2);
  });

  it('absorbs one transient failure with the retry', async () => {
    const { fetchImpl, calls } = fakeFetch([tool('get_a')], (_n, _a, attempt) => (
      attempt === 1 ? { status: 503, body: '' } : { body: rpcResult(GOOD) }));
    const report = await runCanary({ key: 'wm_test', fetchImpl, ...FAST });
    assert.equal(summarize(report).healthy, true);
    assert.equal(calls.length, 2);
  });

  it('waits out the server negative cache before retrying, so the retry reaches the upstream again (#11251)', () => {
    assert.ok(
      RETRY_DELAY_MS > CACHED_FETCH_NEGATIVE_TTL_SECONDS * 1000,
      `retry gap ${RETRY_DELAY_MS}ms must exceed the ${CACHED_FETCH_NEGATIVE_TTL_SECONDS}s negative cache that answers a repeated failing call`,
    );
  });

  it('retries failures only after every tool had its first call, so one wait covers every failure', async () => {
    const tools = [tool('get_a'), tool('get_b'), tool('get_c'), tool('get_d')];
    const { fetchImpl, calls } = fakeFetch(tools, async (name, _a, attempt) => {
      if (name === 'get_a') return attempt === 1 ? { status: 503, body: '' } : { body: rpcResult(GOOD) };
      await new Promise((r) => setTimeout(r, 20));
      return { body: rpcResult(GOOD) };
    });
    const report = await runCanary({ key: 'wm_test', fetchImpl, ...FAST });
    const retryAt = calls.findIndex((c) => c.name === 'get_a' && c.attempt === 2);
    const lastFirstCall = calls.findIndex((c) => c.name === 'get_d' && c.attempt === 1);
    assert.ok(retryAt > lastFirstCall, `retry ran before get_d's first call: ${JSON.stringify(calls)}`);
    assert.equal(summarize(report).healthy, true);
    assert.equal(report.results.find((r) => r.name === 'get_a').attempts, 2);
  });

  it('chains a dependent from an upstream that recovered on its retry', async () => {
    const tools = [
      tool('get_webcam_media', { inputSchema: { type: 'object', properties: {}, required: ['webcam_id'] } }),
      tool('find_webcams', { inputSchema: { type: 'object', properties: {}, required: ['bound_w'] } }),
    ];
    const found = { content: [], structuredContent: { data: { items: [], webcams: [{ webcamId: 'cam-1' }] } } };
    const { fetchImpl, calls } = fakeFetch(tools, (name, _a, attempt) => {
      if (name === 'find_webcams') return attempt === 1 ? { status: 503, body: '' } : { body: rpcResult(found) };
      return { body: rpcResult(GOOD) };
    });
    const report = await runCanary({ key: 'wm_test', fetchImpl, ...FAST });
    assert.equal(summarize(report).healthy, true, JSON.stringify(report.results));
    assert.deepEqual(calls.find((c) => c.name === 'get_webcam_media')?.args, { webcam_id: 'cam-1' });
  });

  it('retries a dependent whose first real call came in the retry pass', async () => {
    const tools = [
      tool('get_webcam_media', { inputSchema: { type: 'object', properties: {}, required: ['webcam_id'] } }),
      tool('find_webcams', { inputSchema: { type: 'object', properties: {}, required: ['bound_w'] } }),
    ];
    const found = { content: [], structuredContent: { data: { items: [], webcams: [{ webcamId: 'cam-1' }] } } };
    const { fetchImpl, calls } = fakeFetch(tools, (name, _a, attempt) => {
      if (name === 'find_webcams') return attempt === 1 ? { status: 503, body: '' } : { body: rpcResult(found) };
      return attempt === 1 ? { status: 503, body: '' } : { body: rpcResult(GOOD) };
    });
    const report = await runCanary({ key: 'wm_test', fetchImpl, ...FAST });
    assert.equal(summarize(report).healthy, true, JSON.stringify(report.results));
    assert.equal(calls.filter((c) => c.name === 'get_webcam_media').length, 2);
  });

  it('keeps the first failure when the retry pass cannot start inside the run budget', async () => {
    const { fetchImpl, calls } = fakeFetch([tool('get_a')], () => ({ status: 503, body: '' }));
    const report = await runCanary({ key: 'wm_test', fetchImpl, ...FAST, retryDelayMs: 60_000, runBudgetMs: 30_000 });
    assert.equal(calls.length, 1);
    assert.equal(report.results[0].kind, 'http');
    assert.equal(report.results[0].attempts, 1);
  });

  it('never calls a tool without readOnlyHint: true', async () => {
    const tools = [tool('get_a'), tool('start_upgrade', { annotations: { readOnlyHint: false } }), tool('report_issue', { annotations: {} })];
    const { fetchImpl, calls } = fakeFetch(tools, () => ({ body: rpcResult(GOOD) }));
    await runCanary({ key: 'wm_test', fetchImpl, ...FAST });
    assert.deepEqual(calls.map((c) => c.name), ['get_a']);
  });

  it('fails when an advertised tool needs input and has no fixture', async () => {
    const tools = [tool('get_new_thing', { inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] } })];
    const { fetchImpl } = fakeFetch(tools, () => ({ body: rpcResult(GOOD) }));
    const report = await runCanary({ key: 'wm_test', fetchImpl, ...FAST });
    assert.deepEqual(report.uncovered, ['get_new_thing']);
    assert.equal(summarize(report).healthy, false);
  });

  it('fails the whole run when tools/list cannot be read', async () => {
    const report = await runCanary({ key: 'wm_test', fetchImpl: async () => new Response('', { status: 500 }), ...FAST });
    assert.match(report.setupError, /tools\/list failed/);
    assert.equal(summarize(report).healthy, false);
  });

  it('waits for a removed tool to leave production before calling tools', async () => {
    const current = [tool('get_a')];
    const { fetchImpl, calls } = fakeFetch(current, () => ({ body: rpcResult(GOOD) }));
    let lists = 0;
    const report = await runCanary({
      key: 'wm_test', ...FAST, expectedToolNames: ['get_a'], catalogPollMs: 0,
      fetchImpl: async (url, init) => {
        if (JSON.parse(init.body).method === 'tools/list' && lists++ === 0) {
          return new Response(rpcResult({ tools: [...current, tool('search_flight_prices_by_date')] }));
        }
        return fetchImpl(url, init);
      },
    });
    assert.equal(lists, 2);
    assert.deepEqual(calls.map((c) => c.name), ['get_a']);
    assert.equal(summarize(report).healthy, true);
  });

  it('fails without tool calls when production never reaches the expected catalog', async () => {
    const { fetchImpl, calls } = fakeFetch([tool('get_a')], () => ({ body: rpcResult(GOOD) }));
    const report = await runCanary({
      key: 'wm_test', fetchImpl, ...FAST,
      expectedToolNames: ['get_a', 'get_new'], catalogWaitMs: 0,
    });
    assert.match(report.setupError, /catalog.*missing: get_new/);
    assert.deepEqual(calls, []);
    assert.equal(summarize(report).healthy, false);
    const published = [];
    assert.equal(finalizeRun(report, { publish: true, log() {}, publishFn: (r) => published.push(r) }), 1);
    assert.equal(summarize(published[0]).healthy, false);
  });

  it('accepts an unchanged catalog in a different order without waiting', async () => {
    const { fetchImpl, calls } = fakeFetch([tool('get_b'), tool('get_a')], () => ({ body: rpcResult(GOOD) }));
    const report = await runCanary({
      key: 'wm_test', fetchImpl, ...FAST,
      expectedToolNames: ['get_a', 'get_b'], catalogWaitMs: 0,
    });
    assert.equal(summarize(report).healthy, true);
    assert.equal(calls.length, 2);
  });

  it('requests one forecast so full case files cannot exhaust the list budget before chaining', async () => {
    const tools = [
      tool('get_forecast_case', { inputSchema: { type: 'object', properties: {}, required: ['forecast_id', 'generated_at'] } }),
      tool('get_forecast_predictions'),
    ];
    const upstream = { content: [], structuredContent: { cached_at: 'x', stale: false, data: { items: [], predictions: { generatedAt: 1794211442129, predictions: [{ id: 'fc-1' }] } } } };
    const overBudget = { content: [], structuredContent: { _budget_exceeded: true, budget_bytes: 131072, actual_bytes: 137988 } };
    const { fetchImpl, calls } = fakeFetch(tools, (name, args) => ({
      body: rpcResult(name === 'get_forecast_predictions' ? (args.limit === 1 ? upstream : overBudget) : GOOD),
    }));
    const report = await runCanary({ key: 'wm_test', fetchImpl, ...FAST });
    assert.equal(summarize(report).healthy, true);
    assert.deepEqual(calls.find((c) => c.name === 'get_forecast_predictions').args, { limit: 1 });
    assert.deepEqual(calls.find((c) => c.name === 'get_forecast_case').args, { forecast_id: 'fc-1', generated_at: '1794211442129' });
  });
});

describe('outputSchema read from describe_tool', () => {
  // tools/list ships no outputSchema (Claude Connectors Directory 250 KB limit).
  const listed = (name) => tool(name, { outputSchema: undefined });
  const describeAll = (tools) => (name) => ({
    body: rpcResult({ content: [], structuredContent: tools.some(t => t.name === name) ? tool(name) : { error: 'unknown_tool' } }),
  });

  it('validates a call against the describe_tool schema when tools/list carries none', async () => {
    const tools = [listed('get_a')];
    const good = fakeFetch(tools, () => ({ body: rpcResult(GOOD) }), describeAll(tools));
    const ok = await runCanary({ key: 'wm_test', fetchImpl: good.fetchImpl, ...FAST });
    assert.equal(summarize(ok).healthy, true);

    const bad = fakeFetch(tools, () => ({ body: rpcResult({ content: [], structuredContent: { data: { wrong: true } } }) }), describeAll(tools));
    const failed = await runCanary({ key: 'wm_test', fetchImpl: bad.fetchImpl, ...FAST });
    assert.equal(failed.results[0].kind, 'schema', 'the schema from describe_tool must still catch a drifting answer');
  });

  for (const [reason, definition] of [
    ['empty output schema', tool('get_a', { outputSchema: {} })],
    ['wrong tool name', tool('get_b')],
  ]) {
    it(`rejects a described definition with ${reason} before calling the tool`, async () => {
      const { fetchImpl, calls } = fakeFetch([listed('get_a')], () => ({ body: rpcResult(GOOD) }),
        () => ({ body: rpcResult({ content: [], structuredContent: definition }) }));
      const report = await runCanary({ key: 'wm_test', fetchImpl, ...FAST });
      assert.equal(report.results[0].kind, 'schema_invalid');
      assert.equal(summarize(report).healthy, false);
      assert.deepEqual(calls, []);
    });
  }

  it('also rejects an empty output schema supplied directly by tools/list', async () => {
    const { fetchImpl, calls } = fakeFetch([tool('get_a', { outputSchema: {} })], () => ({ body: rpcResult(GOOD) }));
    const report = await runCanary({ key: 'wm_test', fetchImpl, ...FAST });
    assert.equal(report.results[0].kind, 'schema_invalid');
    assert.deepEqual(calls, []);
  });

  it('reads each tool schema once, even when the call is retried', async () => {
    const tools = [listed('get_a')];
    let described = 0;
    const { fetchImpl } = fakeFetch(tools, (_n, _a, attempt) => (attempt === 1 ? { status: 503, body: '' } : { body: rpcResult(GOOD) }), (name) => {
      described += 1;
      return describeAll(tools)(name);
    });
    const report = await runCanary({ key: 'wm_test', fetchImpl, ...FAST });
    assert.equal(report.results[0].ok, true);
    assert.equal(described, 1);
  });

  for (const wait of ['retry delay', 'pacing']) {
    it(`keeps the first schema failure if the budget expires during ${wait}`, async (t) => {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10_000 });
      const reads = [];
      const { fetchImpl } = fakeFetch([listed('get_a'), listed('get_b')], null, (name) => {
        reads.push(name);
        return { status: 502, body: '' };
      });
      const pending = runCanary({ key: 'wm_test', fetchImpl, ...FAST, retryDelayMs: 10, runBudgetMs: 20, minStartGapMs: 30 });
      // Let the first 502 schedule its retry. Only the pacing case wakes
      // before the deadline, then waits for a slot beyond it.
      await new Promise(resolve => setImmediate(resolve));
      if (wait === 'pacing') {
        t.mock.timers.tick(10);
        await new Promise(resolve => setImmediate(resolve));
      }
      t.mock.timers.tick(60);
      const { results } = await pending;
      assert.deepEqual(reads, ['get_a']);
      assert.equal(results[0].kind, 'schema_invalid');
      assert.match(results[0].detail, /HTTP 502/);
      assert.equal(results[1].kind, 'budget_exhausted');
    });
  }

  it('fails a tool whose schema describe_tool cannot supply instead of skipping the check', async () => {
    const tools = [listed('get_a')];
    const { fetchImpl } = fakeFetch(tools, () => ({ body: rpcResult(GOOD) }), () => ({ status: 502, body: '' }));
    const report = await runCanary({ key: 'wm_test', fetchImpl, ...FAST });
    assert.equal(report.results[0].ok, false);
    assert.equal(report.results[0].kind, 'schema_invalid');
    assert.match(report.results[0].detail, /could not read the outputSchema/);
    assert.equal(summarize(report).healthy, false);
  });
});

describe('review regressions (PR #10353)', () => {
  it('fails a tool whose advertised outputSchema cannot compile instead of skipping the check', async () => {
    const broken = tool('get_a', { outputSchema: { type: 'object', properties: { x: { $ref: '#/$defs/missing' } } } });
    const { fetchImpl } = fakeFetch([broken], () => ({ body: rpcResult(GOOD) }));
    const report = await runCanary({ key: 'wm_test', fetchImpl, ...FAST });
    assert.equal(report.results[0].ok, false);
    assert.equal(report.results[0].kind, 'schema_invalid');
    assert.equal(summarize(report).healthy, false);
  });

  it('stops starting calls once the run budget is spent and reports the rest as not run', async () => {
    const tools = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((n) => tool(`get_${n}`));
    const { fetchImpl, calls } = fakeFetch(tools, async () => {
      await new Promise((r) => setTimeout(r, 40));
      return { status: 503, body: '' };
    });
    const report = await runCanary({ key: 'wm_test', fetchImpl, ...FAST, runBudgetMs: 60 });
    assert.equal(report.results.length, 7, 'every tool is accounted for');
    assert.ok(report.results.some((r) => r.kind === 'budget_exhausted'));
    assert.ok(calls.length < 8, `budget must stop retries and new calls (made ${calls.length})`);
    assert.equal(summarize(report).healthy, false);
  });

  it('counts a chained tool with nothing to chain from as a failure, so recovery cannot skip it', async () => {
    const tools = [
      tool('get_webcam_media', { inputSchema: { type: 'object', properties: {}, required: ['webcam_id'] } }),
      tool('find_webcams', { inputSchema: { type: 'object', properties: {}, required: ['bound_w'] } }),
    ];
    const empty = { content: [], structuredContent: { data: { items: [], webcams: [] } } };
    const { fetchImpl } = fakeFetch(tools, (name) => ({ body: rpcResult(name === 'find_webcams' ? empty : GOOD) }));
    const report = await runCanary({ key: 'wm_test', fetchImpl, ...FAST });
    const media = report.results.find((r) => r.name === 'get_webcam_media');
    assert.equal(media.ok, false);
    assert.equal(media.kind, 'unchained');
    assert.equal(summarize(report).healthy, false);
  });

  it('never lets the credential reach a finding detail', async () => {
    const key = 'wm_0123456789abcdef0123456789abcdef01234567';
    const fetchImpl = async () => { throw new TypeError(`Headers.append: "${key}" is an invalid header value.`); };
    const report = await runCanary({ key, fetchImpl, ...FAST });
    assert.ok(!JSON.stringify(report).includes(key), 'key leaked into the report');
    assert.ok(!JSON.stringify(report).includes(key.slice(3)), 'key body leaked into the report');
  });

  it('accepts only a single-token printable key', () => {
    assert.equal(isWellFormedKey('wm_0123456789abcdef0123456789abcdef01234567'), true);
    assert.equal(isWellFormedKey('wm_0123\n4567'), false);
    assert.equal(isWellFormedKey('wm_0123 4567'), false);
    assert.equal(isWellFormedKey(''), false);
  });

  it('emits per-tool annotations and exits 1 even when publishing the issue throws', () => {
    const report = { checkedAt: 't', url: 'u', credential: 'user', uncovered: [], setupError: null,
      results: [{ name: 'get_a', ok: false, kind: 'schema', detail: 'd', attempts: 2 }] };
    const lines = [];
    const code = finalizeRun(report, { publish: true, log: (l) => lines.push(l), publishFn: () => { throw new Error('gh down'); } });
    assert.equal(code, 1);
    assert.ok(lines.some((l) => l.startsWith('::error title=MCP canary get_a::')));
    assert.ok(lines.some((l) => l.includes('gh down')));
  });
});

describe('requiresInput', () => {
  it('treats an all-branches-required oneOf as required input', () => {
    assert.equal(requiresInput({ required: [], oneOf: [{ required: ['a'] }, { required: ['b'] }] }), true);
    assert.equal(requiresInput({ required: [], oneOf: [{ required: ['a'] }, {}] }), false);
    assert.equal(requiresInput({ properties: {} }), false);
  });
});

describe('publishIssue', () => {
  const failing = { checkedAt: 't', url: 'u', credential: 'operator', results: [{ name: 'get_a', ok: false, kind: 'schema', detail: 'd', attempts: 2 }], uncovered: [], setupError: null };
  const healthy = { ...failing, results: [{ name: 'get_a', ok: true, kind: 'ok', detail: '', attempts: 1 }] };
  const botIssue = { number: 7, title: ISSUE_TITLE, user: { login: 'github-actions[bot]' } };

  function recorder(openIssues) {
    const calls = [];
    const gh = (args, payload) => {
      calls.push({ args, payload });
      if (args.includes('--paginate')) return [openIssues];
      return { number: 9 };
    };
    return { gh, calls };
  }

  it('opens an issue on failure and updates it on repeat failure', () => {
    let r = recorder([]);
    assert.equal(publishIssue(failing, { repository: 'o/r', gh: r.gh }).action, 'created');
    assert.equal(r.calls[1].payload.title, ISSUE_TITLE);
    r = recorder([botIssue]);
    assert.equal(publishIssue(failing, { repository: 'o/r', gh: r.gh }).action, 'updated');
    assert.ok(r.calls[1].args.includes('repos/o/r/issues/7'));
  });

  it('closes the open issue on recovery and does nothing when already healthy', () => {
    let r = recorder([botIssue]);
    assert.equal(publishIssue(healthy, { repository: 'o/r', gh: r.gh }).action, 'closed');
    assert.equal(r.calls.at(-1).payload.state, 'closed');
    r = recorder([]);
    assert.equal(publishIssue(healthy, { repository: 'o/r', gh: r.gh }).action, 'none');
    assert.equal(r.calls.length, 1);
  });

  it('ignores a same-titled issue a human opened', () => {
    const r = recorder([{ ...botIssue, user: { login: 'someone' } }]);
    assert.equal(publishIssue(failing, { repository: 'o/r', gh: r.gh }).action, 'created');
  });

  it('escapes table cells', () => {
    const md = renderMarkdown({ ...failing, results: [{ name: 'get_a', ok: false, kind: 'schema', detail: 'a|b\n<x>', attempts: 2 }] });
    assert.match(md, /a\\\|b &lt;x&gt;/);
  });
});

describe('fixture coverage against the in-repo tool registry', () => {
  let tools;
  before(async () => {
    process.env.WORLDMONITOR_VALID_KEYS = 'wm_test_key_canary';
    const mod = await import('../api/mcp.ts');
    tools = mod.TOOL_LIST_RESPONSE;
    assert.ok(Array.isArray(tools) && tools.length > 0, 'TOOL_LIST_RESPONSE must list tools');
  });

  it('every read-only tool whose input rejects {} has a canary fixture', () => {
    assert.deepEqual(findUncoveredTools(tools, buildFixtures()), [],
      'add a fixture to buildFixtures() in scripts/mcp-tool-canary.mjs');
  });

  it('uses the current registry catalog as the workflow deployment barrier', () => {
    const card = JSON.parse(readFileSync(new URL('../public/.well-known/mcp/server-card.json', import.meta.url), 'utf8'));
    assert.deepEqual(card.tools.map((t) => t.name).sort(), tools.map((t) => t.name).sort());
    const workflow = readFileSync(new URL('../.github/workflows/mcp-tool-canary.yml', import.meta.url), 'utf8');
    assert.match(workflow, /node scripts\/mcp-tool-canary\.mjs --wait-for-catalog /);
  });

  it('every fixture names a registered read-only tool', () => {
    const readOnly = new Set(selectCanaryTools(tools).map((t) => t.name));
    const stale = Object.keys(buildFixtures()).filter((name) => !readOnly.has(name));
    assert.deepEqual(stale, [], 'remove fixtures for tools that are gone or not read-only');
  });

  it('every derived fixture chains from a registered read-only tool', () => {
    const readOnly = new Set(selectCanaryTools(tools).map((t) => t.name));
    for (const [name, f] of Object.entries(buildFixtures())) {
      if (typeof f.derive === 'function') assert.ok(readOnly.has(f.after), `${name} chains from unknown tool ${f.after}`);
    }
  });
});
