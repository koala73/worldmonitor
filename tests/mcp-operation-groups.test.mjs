import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Ajv2020 from 'ajv/dist/2020.js';
import { mcpHandler } from '../api/mcp.ts';
import { buildPublicTool, TOOL_REGISTRY, TOOL_LIST_RESPONSE, CHATGPT_TOOL_LIST_RESPONSE, toolAccess, toolWeight } from '../api/mcp/registry/index.ts';
import { LIST_COPY } from '../api/mcp/registry/_list-copy.ts';
import { selectOperation } from '../api/mcp/registry/_operation-groups.ts';
import { HMAC_SECRET, callBody, makeProDeps, proReq } from './helpers/mcp-pro-deps.mjs';

process.env.MCP_INTERNAL_HMAC_SECRET = HMAC_SECRET;
process.env.MCP_TELEMETRY = 'false';

const routes = [
  ['get_news_clusters', 'extract_entities', { operation: 'entities' }, { text: 'Berlin and Paris', limit: 50 }],
  ['search_intel_history', 'get_intel_timeline', { mode: 'timeline' }, { domain: 'conflict', limit: 40 }],
  ['search_intel_history', 'get_similar_events', { mode: 'similar' }, { situation: 'An extended drought affects grain prices' }],
  ['get_country_imagery_evidence', 'get_watched_site_imagery', { view: 'images' }, { country_code: 'DE', site: 'Berlin' }],
  ['list_investigations', 'get_investigation', {}, { investigation_id: 'inv-probe' }],
  ['list_zero_day_sensors', 'get_sensor_health', {}, { sensor_id: 'sensor-probe' }],
  ['get_economic_data', 'get_price_and_debt_indicators', {}, { dataset: ['bigmac'] }],
];
const find = name => TOOL_REGISTRY.find(t => t.name === name);
const ajv = new Ajv2020({ strict: false, validateFormats: false });

async function call(name, args) {
  const { deps, pipe } = makeProDeps();
  const response = await mcpHandler(proReq('POST', callBody(name, args)), deps);
  return { body: await response.json(), charged: pipe.count };
}

describe('grouped discovery and compatibility calls', () => {
  it('omits exactly the grouped names and keeps all listing overrides reachable', () => {
    const names = new Set(TOOL_LIST_RESPONSE.map(t => t.name));
    assert.deepEqual(TOOL_REGISTRY.map(t => t.name).filter(n => !names.has(n)).sort(), routes.map(r => r[1]).sort());
    for (const name of Object.keys(LIST_COPY)) assert.ok(names.has(name), name);
  });

  for (const [name, legacy, selector, args] of routes) {
    it(name + ' advertises the constraints, access and output of ' + legacy, () => {
      const target = find(legacy);
      const input = { ...selector, ...args };
      assert.deepEqual(selectOperation(name, input, TOOL_REGISTRY), { name: legacy, args });
      assert.equal(selectOperation(name, {}, TOOL_REGISTRY).name, name);
      for (const list of [TOOL_LIST_RESPONSE, CHATGPT_TOOL_LIST_RESPONSE]) {
        const tool = list.find(t => t.name === name);
        assert.ok(!list.some(t => t.name === legacy));
        assert.ok(ajv.validate(tool.inputSchema, input), ajv.errorsText());
        for (const key of Object.keys(target.inputSchema.properties)) assert.ok(key in tool.inputSchema.properties, key);
        assert.equal(tool._meta['worldmonitor/access'], toolAccess(target));
        assert.equal(tool.annotations.readOnlyHint, target.annotations.readOnlyHint);
      }
      assert.equal(toolWeight(find(name)), toolWeight(target));
      const full = buildPublicTool(find(name), { compressDescriptions: false });
      assert.ok(ajv.validate(full.inputSchema, input), ajv.errorsText());
      const branch = full.inputSchema.oneOf.find(b => b.description === target.description);
      assert.ok(ajv.validate(branch, input), ajv.errorsText());
      assert.ok(full.outputSchema.anyOf.some(b => JSON.stringify(b) === JSON.stringify(target.outputSchema)));
    });

    if (!find(legacy)._execute) continue; // cache-backed calls use mcp-alias fixtures
    it('dispatches ' + legacy + ' through both names without leaking selectors', async t => {
      const calls = [];
      t.mock.method(find(legacy), '_execute', async params => {
        calls.push(params);
        return { sites: ['Berlin'], attribution: ['Credit'] };
      });
      const direct = await call(legacy, args);
      const grouped = await call(name, { ...selector, ...args });
      assert.equal(direct.body.error, undefined);
      assert.equal(grouped.body.error, undefined);
      assert.deepEqual(calls, [args, args]);
      assert.deepEqual(grouped.body.result.structuredContent, direct.body.result.structuredContent);
      assert.equal(grouped.charged, direct.charged);
      if (legacy === 'get_watched_site_imagery') {
        const projected = await call(name, { ...selector, ...args, jmespath: 'sites' });
        const { data, _attribution } = projected.body.result.structuredContent;
        assert.deepEqual(data, ['Berlin']);
        assert.equal(_attribution.required, true);
        assert.deepEqual(_attribution.sources, [{ attribution: ['Credit'] }]);
      }
    });
  }

  it('rejects bad selectors, incompatible fields and operation-specific limits before charging', async () => {
    for (const [name, args] of [
      ['get_news_clusters', { operation: 'toString' }],
      ['get_news_clusters', { operation: 'entities', query: 'abc' }],
      ['get_news_clusters', { operation: 'clusters', limit: 26 }],
      ['search_intel_history', { mode: 'timeline' }],
      ['search_intel_history', { mode: 'similar', situation: 'Food prices rise', limit: 9 }],
      ['get_country_imagery_evidence', { country_code: 'DE', site: 'Berlin' }],
      ['list_investigations', { investigation_id: 'inv-probe', limit: 1 }],
      ['list_zero_day_sensors', { sensor_id: '' }],
      ['get_economic_data', { dataset: ['bigmac', 'fedfunds'] }],
    ]) {
      const reply = await call(name, args);
      assert.equal(reply.body.error?.code, -32602, name);
      assert.equal(reply.charged, 0);
    }
  });
});
