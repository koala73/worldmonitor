import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  HMAC_SECRET,
  callBody,
  makeProDeps,
  PRO_USER_ID,
  proReq,
} from './helpers/mcp-pro-deps.mjs';
import { describedPublicTool, documentedOutputSchema } from './helpers/mcp-output-schema.mjs';

const originalFetch = globalThis.fetch;
const originalEnv = { ...process.env };

const canonicalResponse = {
  countryCode: 'UA',
  available: true,
  expenditurePctGdp: {
    available: true,
    value: 34.4815,
    year: 2024,
    previousValue: 36.5282,
    previousYear: 2023,
    source: 'World Bank',
  },
  expenditureUsd: { available: false, value: 0, year: 0, previousValue: 0, previousYear: 0, source: '' },
  personnel: { available: false, value: 0, year: 0, previousValue: 0, previousYear: 0, source: '' },
  armsExportsTiv: { available: false, value: 0, year: 0, previousValue: 0, previousYear: 0, source: '' },
  armsImportsTiv: { available: false, value: 0, year: 0, previousValue: 0, previousYear: 0, source: '' },
  suppliers: [
    { supplierIso2: 'US', tivShare: 0.4089 },
    { supplierIso2: 'DE', tivShare: 0.1398 },
  ],
  supplierHhi: 0.2042,
  windowStartYear: 2021,
  windowEndYear: 2025,
  supplierSource: 'SIPRI Arms Transfers Database',
  fetchedAt: '2026-08-12T00:00:00.000Z',
  industrialFetchedAt: '2026-08-12T00:00:00.000Z',
  supplierFetchedAt: '2026-08-12T00:00:00.000Z',
  supplierRetained: false,
  supplierMappingCoverage: 0.97,
};

const MILITARY_RPC_PATH = '/api/military/v1/get-defense-industrial-base';

function findMilitaryRpcRequest(requests) {
  const request = requests.find((entry) => {
    try {
      return new URL(entry.url).pathname === MILITARY_RPC_PATH;
    } catch {
      return false;
    }
  });
  assert.ok(request, 'tool must fetch the canonical military RPC');
  return request;
}

function assertSignedProHeaders(headers) {
  assert.match(headers['X-WM-MCP-Internal'] ?? '', /^\d+\.[A-Za-z0-9_-]+$/);
  assert.equal(headers['X-WM-MCP-User-Id'], PRO_USER_ID);
  assert.match(headers['X-WM-MCP-Nonce'] ?? '', /^[A-Za-z0-9_-]+$/);
}

describe('get_defense_industrial_base MCP tool', () => {
  let mcpHandler;
  let requests;

  beforeEach(async () => {
    process.env.MCP_INTERNAL_HMAC_SECRET = HMAC_SECRET;
    process.env.MCP_TELEMETRY = 'false';
    requests = [];
    globalThis.fetch = async (input, init = {}) => {
      requests.push({ url: String(input), init });
      return new Response(JSON.stringify(canonicalResponse), {
        headers: { 'Content-Type': 'application/json' },
      });
    };
    const mod = await import(`../api/mcp.ts?defense-industrial=${Date.now()}-${Math.random()}`);
    mcpHandler = mod.mcpHandler;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    Object.keys(process.env).forEach((key) => {
      if (!(key in originalEnv)) delete process.env[key];
    });
    Object.assign(process.env, originalEnv);
  });

  it('lists the tool and answers through the canonical military RPC', async () => {
    const listed = await mcpHandler(new Request('https://worldmonitor.app/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    }));
    const tool = (await listed.json()).result.tools.find((entry) => entry.name === 'get_defense_industrial_base');
    assert.ok(tool, 'tool must be discoverable through tools/list');
    assert.deepEqual(tool.inputSchema.required, ['country_code']);
    assert.deepEqual(documentedOutputSchema(describedPublicTool('get_defense_industrial_base')).properties.expenditurePctGdp.required, [
      'available', 'value', 'year', 'previousValue', 'previousYear', 'source',
    ]);
    assert.equal(documentedOutputSchema(describedPublicTool('get_defense_industrial_base')).properties.expenditurePctGdp.properties.year.type, 'integer');
    assert.equal(documentedOutputSchema(describedPublicTool('get_defense_industrial_base')).properties.suppliers.items.properties.tivShare.maximum, 1);
    assert.equal(documentedOutputSchema(describedPublicTool('get_defense_industrial_base')).properties.supplierHhi.maximum, 1);
    assert.equal(documentedOutputSchema(describedPublicTool('get_defense_industrial_base')).properties.supplierMappingCoverage.maximum, 1);

    requests = [];
    const { deps } = makeProDeps();
    const response = await mcpHandler(
      proReq('POST', callBody('get_defense_industrial_base', { country_code: 'ua' })),
      deps,
    );
    const body = await response.json();

    assert.equal(response.status, 200);
    const downstream = findMilitaryRpcRequest(requests);
    const requestUrl = new URL(downstream.url);
    assert.equal(requestUrl.pathname, MILITARY_RPC_PATH);
    assert.equal(requestUrl.searchParams.get('country_code'), 'UA');
    // #6438: the tool must NOT ask for the anonymous `public=1` CDN shape. That
    // shape bypassed the gateway's tier check, so leaving it here would give
    // the tool a route to Pro data that the gate no longer inspects.
    assert.equal(requestUrl.searchParams.get('public'), null);
    assertSignedProHeaders(downstream.init.headers);
    assert.deepEqual(JSON.parse(body.result.content[0].text), canonicalResponse);
  });

  // WORLDMONITOR-181 sibling: the tool used to forward `country_code` as
  // typed (uppercased), so a country name reached the RPC and 400'd there.
  it('resolves a country name to the alpha-2 code before the military RPC', async () => {
    requests = [];
    const { deps } = makeProDeps();
    const response = await mcpHandler(
      proReq('POST', callBody('get_defense_industrial_base', { country_code: 'Ukraine' })),
      deps,
    );
    assert.equal(response.status, 200);
    const downstream = findMilitaryRpcRequest(requests);
    assert.equal(new URL(downstream.url).searchParams.get('country_code'), 'UA');
  });

  it('rejects an unresolvable country at the tool without calling the RPC', async () => {
    requests = [];
    const { deps } = makeProDeps();
    const response = await mcpHandler(
      proReq('POST', callBody('get_defense_industrial_base', { country_code: 'Atlantis' })),
      deps,
    );
    const body = await response.json();
    assert.equal(body.error?.code, -32602, JSON.stringify(body));
    assert.ok(body.error.data.violations.some((v) => v.field === 'country_code'), JSON.stringify(body.error));
    assert.equal(requests.filter((r) => String(r.url).includes(MILITARY_RPC_PATH)).length, 0);
  });

  it('authenticates a local loopback self-fetch with the sidecar token and Pro HMAC', async () => {
    process.env.LOCAL_API_TOKEN = 'local-sidecar-token';
    const { deps } = makeProDeps();
    const response = await mcpHandler(new Request('http://127.0.0.1:43123/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer pro-bearer-uuid',
      },
      body: JSON.stringify(callBody('get_defense_industrial_base', { country_code: 'UA' })),
    }), deps);

    assert.equal(response.status, 200);
    const downstream = findMilitaryRpcRequest(requests);
    assert.equal(new URL(downstream.url).origin, 'http://127.0.0.1:43123');
    assert.equal(downstream.init.headers['X-WorldMonitor-Local-Token'], 'local-sidecar-token');
    assertSignedProHeaders(downstream.init.headers);
  });
});
