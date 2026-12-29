// Transport-layer MCP conformance. Unlike mcp-protocol-conformance.test.mjs,
// this suite binds the real handler to a localhost HTTP listener so socket,
// SSE, Last-Event-ID, and Mcp-Session-Id behavior are exercised on the wire.

import { describe, it, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { Ratelimit } from '@upstash/ratelimit';

import {
  HMAC_SECRET,
  PRO_BEARER,
  PRO_TOKEN_ID,
  PRO_USER_ID,
  makeProDeps,
} from './helpers/mcp-pro-deps.mjs';
import { assertJsonRpcError, assertJsonRpcResult } from './helpers/mcp-jsonrpc-schema.mjs';

const originalEnv = { ...process.env };

function initBody(id = 1) {
  return {
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'transport-test', version: '1.0' },
    },
  };
}

function rpcBody(id, method, params = {}) {
  return { jsonrpc: '2.0', id, method, params };
}

function mcpHeaders(extra = {}) {
  return {
    Accept: 'application/json, text/event-stream',
    'Content-Type': 'application/json',
    Authorization: `Bearer ${PRO_BEARER}`,
    ...extra,
  };
}

async function readIncomingBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function webHeadersFromIncoming(req) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) headers.set(key, value.join(', '));
    else if (value !== undefined) headers.set(key, value);
  }
  return headers;
}

async function startMcpServer(mcpHandler, deps) {
  const server = createServer(async (incoming, outgoing) => {
    try {
      const body = await readIncomingBody(incoming);
      const method = incoming.method ?? 'GET';
      const init = {
        method,
        headers: webHeadersFromIncoming(incoming),
      };
      if (method !== 'GET' && method !== 'HEAD' && body.byteLength > 0) {
        init.body = body;
        init.duplex = 'half';
      }

      const reqUrl = new URL(incoming.url ?? '/mcp', `http://${incoming.headers.host}`);
      const response = await mcpHandler(new Request(reqUrl, init), deps);
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));

      if (!response.body) {
        outgoing.end();
        return;
      }

      Readable.fromWeb(response.body).pipe(outgoing);
    } catch (err) {
      outgoing.writeHead(500, { 'Content-Type': 'text/plain' });
      outgoing.end(err instanceof Error ? err.message : String(err));
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const address = server.address();
  assert.ok(address && typeof address === 'object', 'test server must expose a bound TCP address');

  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    close: () => new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve())),
  };
}

function parseSseFrames(text) {
  return text
    .split(/\r?\n\r?\n/)
    .filter((frame) => frame.trim() !== '')
    .map((frame) => {
      const event = { id: '', data: '' };
      const dataLines = [];
      for (const line of frame.split(/\r?\n/)) {
        if (line.startsWith('id:')) event.id = line.slice(3).trimStart();
        if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
      }
      event.data = dataLines.join('\n');
      return event;
    });
}

async function readAllSseEvents(response) {
  return parseSseFrames(await response.text());
}

describe('api/mcp.ts — transport conformance over real HTTP', () => {
  let mcpHandler;
  let deps;
  let server;

  beforeEach(async () => {
    process.env.MCP_INTERNAL_HMAC_SECRET = HMAC_SECRET;
    process.env.MCP_TELEMETRY = 'false';
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;

    const mod = await import(`../api/mcp.ts?t=${Date.now()}-${Math.random()}`);
    mcpHandler = mod.mcpHandler;
    deps = makeProDeps().deps;
    server = await startMcpServer(mcpHandler, deps);
  });

  afterEach(async () => {
    if (server) await server.close();
    Object.keys(process.env).forEach((k) => {
      if (!(k in originalEnv)) delete process.env[k];
    });
    Object.assign(process.env, originalEnv);
  });

  it('returns method parameter errors and valid controls over HTTP JSON and SSE', async () => {
    const initialized = await fetch(server.url, {
      method: 'POST', headers: mcpHeaders({ Accept: 'application/json' }),
      body: JSON.stringify(initBody()),
    });
    const sessionId = initialized.headers.get('mcp-session-id');
    assert.ok(sessionId);
    await initialized.json();
    const cases = [
      ...['tools/list', 'prompts/list', 'resources/list', 'resources/templates/list']
        .map((method) => [method, { cursor: 17 }, { cursor: 'opaque-token' }]),
      ['prompts/get', { name: 'market-open-prep', arguments: 17 }, { name: 'market-open-prep' }],
      ['prompts/get', { name: 'country-view', arguments: { iso2: 17 } }, { name: 'country-view', arguments: { iso2: '17' } }],
    ];
    for (const accept of ['application/json', 'text/event-stream']) {
      for (const [method, invalid, valid] of cases) {
        for (const [params, expectedError] of [[invalid, true], [valid, false]]) {
          const res = await fetch(server.url, {
            method: 'POST',
            headers: mcpHeaders({ Accept: accept, 'MCP-Protocol-Version': '2025-06-18', 'Mcp-Session-Id': sessionId }),
            body: JSON.stringify(rpcBody('method-params', method, params)),
          });
          assert.equal(res.status, 200);
          assert.match(res.headers.get('cache-control'), /\bno-store\b/);
          assert.ok(res.headers.get('content-type').startsWith(accept));
          const body = accept === 'text/event-stream'
            ? JSON.parse((await readAllSseEvents(res))[0].data)
            : await res.json();
          if (expectedError) {
            assertJsonRpcError(body, { id: 'method-params', code: -32602 });
          } else {
            assertJsonRpcResult(body, { id: 'method-params' });
          }
        }
      }
    }
  });

  it('rejects unsupported transport versions before dispatching a request', async () => {
    for (const [method, version] of [
      ['POST', '2099-99-99'], ['GET', '2099-99-99'], ['HEAD', '2099-99-99'],
      ['POST', ''], ['POST', '2026-07-28'], ['POST', 'not-a-version'],
    ]) {
      // An anonymous plain GET is an OAuth discovery probe and gets the 401
      // challenge instead (covered below), so the GET case carries credentials.
      const res = await fetch(server.url, {
        method,
        headers: {
          'MCP-Protocol-Version': version,
          ...(method === 'GET' ? { Authorization: `Bearer ${PRO_BEARER}` } : {}),
        },
        ...(method === 'POST' ? { body: '{' } : {}),
      });
      assert.equal(res.status, 400, method);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      if (method !== 'HEAD') {
        assert.equal((await res.json()).error.code, -32600);
      }
    }
  });

  // Production 2026-10-23: ~124k of 127k weekly 400s were `initialize` requests
  // from clients (the Python SDK, Hermes) that send their newest version in the
  // header while negotiating. No version has been agreed before `initialize`
  // answers, so the body governs it there; every later request keeps the 400.
  it('negotiates initialize from the body when the header names an unsupported version', async () => {
    for (const version of ['2026-07-28', '2024-11-05', '2099-99-99']) {
      const body = initBody(1);
      body.params.protocolVersion = version;
      const res = await fetch(server.url, {
        method: 'POST',
        headers: mcpHeaders({ Accept: 'application/json', 'MCP-Protocol-Version': version }),
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 200, version);
      const result = await res.json();
      assert.equal(result.id, 1, version);
      assert.equal(result.result.protocolVersion, '2025-11-25', version);

      const next = await fetch(server.url, {
        method: 'POST',
        headers: mcpHeaders({ Accept: 'application/json', 'MCP-Protocol-Version': result.result.protocolVersion }),
        body: JSON.stringify(rpcBody(2, 'ping')),
      });
      assert.deepEqual(await next.json(), { jsonrpc: '2.0', id: 2, result: {} }, version);
    }

    // The body decides, not the header: a supported body version must win.
    const legacy = initBody(3);
    legacy.params.protocolVersion = '2025-03-26';
    const res = await fetch(server.url, {
      method: 'POST',
      headers: mcpHeaders({ Accept: 'application/json', 'MCP-Protocol-Version': '2026-07-28' }),
      body: JSON.stringify(legacy),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).result.protocolVersion, '2025-03-26');
  });

  it('challenges an anonymous initialize instead of refusing its newer header', async () => {
    const body = initBody(1);
    body.params.protocolVersion = '2026-07-28';
    const res = await fetch(server.url, {
      method: 'POST',
      // A connector User-Agent: fetch's default `node` completes the handshake
      // anonymously (see mcp-transport-challenge.test.mjs).
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'MCP-Protocol-Version': '2026-07-28', 'User-Agent': 'Claude-User' },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 401);
    assert.match(res.headers.get('www-authenticate') ?? '', /resource_metadata=/);
    assert.equal((await res.json()).id, 1);
  });

  it('keeps refusing an unsupported header on every request other than initialize', async () => {
    const init = initBody(1);
    init.params.protocolVersion = '2026-07-28';
    for (const body of [
      rpcBody(1, 'ping'),
      rpcBody(1, 'tools/list'),
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      [init],
      { ...init, jsonrpc: '1.0' },
      { ...init, id: null },
      // No body version to negotiate from, so the header is the only signal.
      { ...init, params: {} },
      { ...init, params: { ...init.params, protocolVersion: 20260728 } },
    ]) {
      const res = await fetch(server.url, {
        method: 'POST',
        headers: mcpHeaders({ Accept: 'application/json', 'MCP-Protocol-Version': '2026-07-28' }),
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.headers.get('cache-control'), 'no-store');
      const result = await res.json();
      assert.equal(result.error.code, -32600, JSON.stringify(body));
      assert.equal(result.error.message, 'Unsupported MCP-Protocol-Version', JSON.stringify(body));
    }
  });

  // SEP-1303 (MCP 2025-11-25): input validation failures are tool execution
  // errors the model can read and correct. Older revisions keep the documented
  // -32602 + error.data.violations contract (#6559).
  it('reports invalid tool arguments as an isError result on 2025-11-25 and as -32602 before it', async () => {
    // Each argument-validation path: alias resolution, the registered tool's
    // input schema, and a tool-specific argument check.
    const cases = [
      ['alias', { name: 'get_tariff_trends', arguments: { dataset: ['tariffs', 'bigmac'], country: 'DE' } },
        (data) => assert.equal(data.violations[0].field, 'dataset')],
      ['input schema', { name: 'get_consumer_prices', arguments: { limit: 'many' } },
        (data) => assert.ok(data.violations.length > 0)],
      ['tool-specific', { name: 'get_mcp_allowance', arguments: { plan: 'pro_monthly' } },
        (data) => assert.ok(data === undefined || /only the optional jmespath/.test(data.error))],
    ];
    for (const [label, params, checkData] of cases) {
      for (const version of ['2025-11-25', '2025-06-18', null]) {
        const res = await fetch(server.url, {
          method: 'POST',
          headers: mcpHeaders({ Accept: 'application/json', ...(version ? { 'MCP-Protocol-Version': version } : {}) }),
          body: JSON.stringify(rpcBody(9, 'tools/call', params)),
        });
        const where = `${label} ${version}`;
        assert.equal(res.status, 200, where);
        const body = await res.json();
        if (version === '2025-11-25') {
          assert.equal(body.error, undefined, `${where}: ${JSON.stringify(body)}`);
          assert.equal(body.result.isError, true, where);
          assert.equal(body.result.structuredContent, undefined, where);
          const payload = JSON.parse(body.result.content[0].text);
          assert.equal(typeof payload.error, 'string', where);
          // The payload is flat, so a message must not point at `data.*`.
          assert.doesNotMatch(payload.error, /\bdata\./, where);
          checkData(payload);
        } else {
          assert.equal(body.result, undefined, `${where}: ${JSON.stringify(body)}`);
          assert.equal(body.error.code, -32602, where);
          checkData(body.error.data);
        }
      }
    }

    // Panel arguments the strict panel view rejects after registry validation
    // (an undeclared property here) are argument errors too (review: coderabbit).
    for (const version of ['2025-11-25', '2025-06-18']) {
      const res = await fetch(server.url, {
        method: 'POST',
        headers: mcpHeaders({ Accept: 'application/json', 'MCP-Protocol-Version': version }),
        body: JSON.stringify(rpcBody(11, 'tools/call', { name: 'get_market_data', arguments: { unexpected: 'x' } })),
      });
      assert.equal(res.status, 200, version);
      const body = await res.json();
      if (version === '2025-11-25') {
        assert.equal(body.error, undefined, `panel ${version}: ${JSON.stringify(body)}`);
        assert.equal(body.result.isError, true);
        assert.equal(typeof JSON.parse(body.result.content[0].text).error, 'string');
      } else {
        assert.equal(body.error.code, -32602, `panel ${version}: ${JSON.stringify(body)}`);
      }
    }

    // An unknown tool is still a protocol error on every revision.
    const unknown = await fetch(server.url, {
      method: 'POST',
      headers: mcpHeaders({ Accept: 'application/json', 'MCP-Protocol-Version': '2025-11-25' }),
      body: JSON.stringify(rpcBody(10, 'tools/call', { name: 'no_such_tool', arguments: {} })),
    });
    assert.equal((await unknown.json()).error.code, -32602);
  });

  it('uses the active protocol floor for headers as well as initialize negotiation', async () => {
    process.env.MCP_PROTOCOL_FLOOR_2025_06_18 = 'off';
    const newer = await fetch(server.url, { method: 'POST',
      headers: { 'MCP-Protocol-Version': '2025-06-18' }, body: JSON.stringify(rpcBody(1, 'ping')) });
    assert.equal(newer.status, 400);
    await newer.text();
    const legacy = await fetch(server.url, { method: 'POST',
      headers: { 'MCP-Protocol-Version': '2025-03-26' }, body: JSON.stringify(rpcBody(1, 'ping')) });
    assert.equal(legacy.status, 200);
    assert.deepEqual((await legacy.json()).result, {});
  });

  it('returns Parse error for malformed JSON', async () => {
    const res = await fetch(server.url, { method: 'POST', body: '{' });
    const result = await res.json();
    assert.equal(result.error?.code, -32700);
    assert.equal(result.id, null);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  });

  it('rejects invalid JSON-RPC envelopes before notification or method dispatch', async () => {
    const cases = [
      [JSON.stringify({ id: 1, method: 'ping' }), -32600],
      [JSON.stringify({ jsonrpc: '1.0', id: 1, method: 'ping' }), -32600],
      [JSON.stringify({ jsonrpc: 2, method: 'notifications/initialized' }), -32600],
      ['null', -32600],
      ['[]', -32600],
    ];
    for (const [body, code] of cases) {
      const res = await fetch(server.url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
      });
      const result = await res.json();
      assert.equal(result.jsonrpc, '2.0');
      assert.equal(result.error?.code, code, body);
      assert.equal(result.id, null, body);
      assert.equal(res.headers.get('cache-control'), 'no-store');
    }
  });

  it('enforces MCP request IDs and object params on the wire', async () => {
    const cases = [
      ...[null, 1.25, -1.25, true, {}, []].map(id => [{ jsonrpc: '2.0', id, method: 'ping' }, null]),
      ...[null, [], 17, 'params', false].map(params => [{ jsonrpc: '2.0', id: 'params', method: 'ping', params }, 'params']),
      ...[null, [], 17, 'params', false].map(params => [{ jsonrpc: '2.0', method: 'notifications/initialized', params }, null]),
      [{ jsonrpc: '2.0', id: null, method: 'notifications/initialized' }, null],
    ];
    for (const [body, errorId] of cases) {
      const res = await fetch(server.url, { method: 'POST', body: JSON.stringify(body) });
      const result = await res.json();
      assert.equal(res.status, body.id === undefined ? 400 : 200);
      assert.equal(result.error?.code, -32600, JSON.stringify(body));
      assert.equal(result.id, errorId);
      assert.equal(res.headers.get('cache-control'), 'no-store');
    }
    for (const id of [0, -1, 1e100, '', 'wire-id']) {
      const res = await fetch(server.url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' }) });
      assert.deepEqual(await res.json(), { jsonrpc: '2.0', id, result: {} });
    }
    for (const method of ['notifications/initialized', 'notifications/cancelled', 'ping']) {
      const res = await fetch(server.url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', method, params: {} }) });
      assert.equal(res.status, 202);
      assert.equal(await res.text(), '');
    }
  });

  it('rejects invalid origins on every HTTP entry before transport or auth', async () => {
    for (const origin of [
      'not a valid origin', 'null', '', 'https://client.example/path',
      'https://client.example?query', 'https://client.example#fragment',
      'https://user:pass@client.example', 'https://one.example https://two.example',
      'http://remote.example', 'http://localhost.attacker.example',
      'http://192.168.1.2:6274', 'file://client.example',
    ]) {
      for (const method of ['OPTIONS', 'POST', 'GET', 'HEAD', 'DELETE']) {
        const res = await fetch(server.url, {
          method,
          headers: { Origin: origin, Accept: 'text/event-stream', 'Last-Event-ID': 'untrusted' },
          ...(method === 'POST' ? { body: '{' } : {}),
        });
        assert.equal(res.status, 403, `${method} ${origin}`);
        assert.equal(res.headers.get('cache-control'), 'no-store');
      }
      for (const pathname of ['/mcp', '/.well-known/mcp', '/api/mcp']) {
        const discovery = await fetch(new URL(pathname, server.url), { headers: { Origin: origin } });
        assert.equal(discovery.status, 403, `${pathname} ${origin}`);
        await discovery.text();
      }
    }
  });

  it('preserves public clients, explicit credentials and initialization negotiation', async () => {
    for (const origin of [undefined, 'https://claude.ai', 'https://chatgpt.com',
      'https://custom-client.example:8443', 'http://localhost:6274',
      'http://127.0.0.1:6274', 'http://[::1]:6274']) {
      const headers = { 'Content-Type': 'application/json', Accept: 'application/json',
        ...(origin === undefined ? {} : { Origin: origin }) };
      const preflight = await fetch(server.url, { method: 'OPTIONS', headers });
      assert.equal(preflight.status, 204, origin);
      for (const version of ['2025-03-26', '2025-06-18', '2025-11-25', '2026-07-28']) {
        const body = initBody(0);
        body.params.protocolVersion = version;
        const res = await fetch(server.url, { method: 'POST',
          headers: { ...headers, Authorization: `Bearer ${PRO_BEARER}` }, body: JSON.stringify(body) });
        assert.equal(res.status, 200, origin);
        const result = await res.json();
        assert.equal(result.id, 0);
        assert.equal(result.result.protocolVersion, version === '2026-07-28' ? '2025-11-25' : version);
      }
      for (const version of ['2025-03-26', '2025-06-18', '2025-11-25']) {
        const res = await fetch(server.url, { method: 'POST',
          headers: { ...headers, 'MCP-Protocol-Version': version },
          body: JSON.stringify(rpcBody('', 'ping')) });
        assert.deepEqual(await res.json(), { jsonrpc: '2.0', id: '', result: {} });
      }
      const catalog = await fetch(server.url, { method: 'POST', headers,
        body: JSON.stringify(rpcBody(1, 'tools/list')) });
      assert.equal(catalog.status, 200, origin);
      assert.ok((await catalog.json()).result.tools.length > 0, origin);
      const notification = await fetch(server.url, { method: 'POST', headers,
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
      assert.equal(notification.status, 202, origin);
      assert.equal(await notification.text(), '');
      const paid = await fetch(server.url, { method: 'POST', headers,
        body: JSON.stringify(rpcBody(3, 'tools/call', { name: 'get_market_data', arguments: {} })) });
      assert.equal(paid.status, 401, origin);
      assert.equal((await paid.json()).error.code, -32001);
    }
  });

  it('streams initialize as a single JSON-RPC event and guards the Last-Event-ID replay channel', async () => {
    const initialize = await fetch(server.url, {
      method: 'POST',
      headers: mcpHeaders(),
      body: JSON.stringify(initBody(1)),
    });

    assert.equal(initialize.status, 200);
    assert.match(initialize.headers.get('content-type') ?? '', /text\/event-stream/i);

    const sessionId = initialize.headers.get('mcp-session-id');
    assert.ok(sessionId, 'initialize SSE response must emit Mcp-Session-Id');
    assert.match(initialize.headers.get('access-control-expose-headers') ?? '', /\bMcp-Session-Id\b/);

    // The stream carries EXACTLY ONE event and it is the JSON-RPC result — there
    // is no leading empty-`data:` priming event (a strict handshake scanner
    // reads the first event and JSON.parse()s its data; an empty first event is
    // scored as a failed handshake — see the dedicated guard test below).
    const events = await readAllSseEvents(initialize);
    assert.equal(events.length, 1, 'initialize stream must be a single result event (no priming event)');
    const resultEvent = events[0];
    assert.ok(resultEvent.id, 'result SSE event must carry an id for the Last-Event-ID replay channel');

    const body = JSON.parse(resultEvent.data);
    assert.equal(body.jsonrpc, '2.0');
    assert.equal(body.id, 1);
    assert.equal(body.result?.protocolVersion, '2025-03-26');
    assert.equal(body.result?.serverInfo?.name, 'worldmonitor');

    // Resuming after the only event yields an empty stream (nothing follows the
    // delivered response), but the replay channel still authenticates and stays
    // session-scoped.
    const replay = await fetch(server.url, {
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        Authorization: `Bearer ${PRO_BEARER}`,
        'Mcp-Session-Id': sessionId,
        'Last-Event-ID': resultEvent.id,
      },
    });

    assert.equal(replay.status, 200);
    assert.match(replay.headers.get('content-type') ?? '', /text\/event-stream/i);

    const replayed = await readAllSseEvents(replay);
    assert.equal(replayed.length, 0, 'resume after the sole delivered event must replay nothing');

    const wrongSession = await fetch(server.url, {
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        Authorization: `Bearer ${PRO_BEARER}`,
        'Mcp-Session-Id': crypto.randomUUID(),
        'Last-Event-ID': resultEvent.id,
      },
    });
    assert.equal(wrongSession.status, 404, 'a different session must not replay this stream');
    assert.match(
      (await wrongSession.json()).error?.message ?? '',
      /different server instance/,
      '404 replay miss must hint at cross-instance in-memory buffer misses',
    );

    deps.validateProMcpToken = async () => null;
    const revoked = await fetch(server.url, {
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        Authorization: `Bearer ${PRO_BEARER}`,
        'Mcp-Session-Id': sessionId,
        'Last-Event-ID': resultEvent.id,
      },
    });
    assert.equal(revoked.status, 401, 'GET replay must revalidate the Pro token before serving buffered events');
    assert.equal((await revoked.json()).error?.code, -32001);
  });

  // ── GHSA-5j39-mmw6-cqw6: replay buffers are bound to their owner ──────────
  //
  // The replay path authenticated the reconnecting caller and checked
  // entitlement and per-minute limits, then looked the buffer up by the
  // caller-supplied Mcp-Session-Id and Last-Event-ID alone. Nothing compared
  // the authenticated principal against the principal that stored the buffer.

  const SECOND_BEARER = 'pro-bearer-second-principal';
  const SECOND_USER_ID = 'user_pro_second';
  const SECOND_TOKEN_ID = 'k57mcptokenid2nd';

  function admitTwoPrincipals() {
    deps.resolveBearerToContext = async (token) => {
      if (token === PRO_BEARER) return { kind: 'pro', userId: PRO_USER_ID, mcpTokenId: PRO_TOKEN_ID };
      if (token === SECOND_BEARER) return { kind: 'pro', userId: SECOND_USER_ID, mcpTokenId: SECOND_TOKEN_ID };
      return null;
    };
    deps.validateProMcpToken = async (id) => {
      if (id === PRO_TOKEN_ID) return { userId: PRO_USER_ID };
      if (id === SECOND_TOKEN_ID) return { userId: SECOND_USER_ID };
      return null;
    };
  }

  async function openBufferedStream(bearer) {
    const res = await fetch(server.url, {
      method: 'POST',
      headers: mcpHeaders({ Authorization: `Bearer ${bearer}` }),
      body: JSON.stringify(initBody(1)),
    });
    if (res.status !== 200) {
      assert.fail(`initialize failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
    }
    const sessionId = res.headers.get('mcp-session-id');
    assert.ok(sessionId, 'initialize must mint a session id');
    const [event] = await readAllSseEvents(res);
    assert.ok(event?.id, 'initialize must buffer one replayable event');
    return { sessionId, eventId: event.id };
  }

  function replayAs(bearer, { sessionId, eventId }, url = server.url, headers = {}) {
    return fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        Authorization: `Bearer ${bearer}`,
        'Mcp-Session-Id': sessionId,
        'Last-Event-ID': eventId,
        ...headers,
      },
    });
  }

  it('refuses to replay a stream belonging to a different principal', async () => {
    admitTwoPrincipals();
    const victim = await openBufferedStream(PRO_BEARER);

    const attacker = await replayAs(SECOND_BEARER, victim);

    // This returned 200 before the owner binding. The replay slice is always
    // empty, so no tool output crossed, but 200-vs-404 still confirmed that
    // another principal's (session, stream) pair existed.
    assert.equal(attacker.status, 404, 'a different principal must not replay this session');
    assert.match(
      (await attacker.json()).error?.message ?? '',
      /different server instance/,
      'an owner mismatch must be indistinguishable from an ordinary replay miss',
    );
  });

  for (const suffix of ['/claude', '?client=claude']) {
    it(`does not replay the default catalog into the same user’s Claude directory connection at /mcp${suffix}`, async () => {
      admitTwoPrincipals();
      const owner = await openBufferedStream(PRO_BEARER);
      const replay = await replayAs(PRO_BEARER, owner, server.url + suffix);
      assert.equal(replay.status, 404);
    });
  }

  it('does not replay a non-Claude stream into a Claude client on the shared endpoint', async () => {
    admitTwoPrincipals();
    const owner = await openBufferedStream(PRO_BEARER);
    const replay = await replayAs(PRO_BEARER, owner, server.url, { 'User-Agent': 'Claude-User' });
    assert.equal(replay.status, 404);
  });

  it('still replays for the principal that stored the stream', async () => {
    admitTwoPrincipals();
    const owner = await openBufferedStream(PRO_BEARER);

    const reconnect = await replayAs(PRO_BEARER, owner);
    assert.equal(reconnect.status, 200, 'the owner must still resume its own stream');
    assert.equal((await readAllSseEvents(reconnect)).length, 0, 'nothing follows the delivered response');
  });

  it('does not let a foreign principal evict the owner\'s buffered stream', async () => {
    admitTwoPrincipals();
    const victim = await openBufferedStream(PRO_BEARER);

    // Only `initialize` mints a session id onto the response, so every later
    // call reads it off the request instead. That made the session bucket
    // reachable by anyone who knew the id: past the per-session stream cap,
    // foreign writes evicted the owner's own buffered stream. The write path
    // now refuses a session owned by someone else, so the cap is never reached.
    for (let i = 0; i < 30; i++) {
      const foreign = await fetch(server.url, {
        method: 'POST',
        headers: mcpHeaders({
          Authorization: `Bearer ${SECOND_BEARER}`,
          'Mcp-Session-Id': victim.sessionId,
        }),
        body: JSON.stringify(rpcBody(200 + i, 'ping')),
      });
      assert.equal(foreign.status, 200, 'the foreign ping itself is a legitimate request');
      await foreign.text();
    }

    const reconnect = await replayAs(PRO_BEARER, victim);
    assert.equal(reconnect.status, 200, 'foreign writes must not evict the owner\'s buffer');
    assert.equal((await readAllSseEvents(reconnect)).length, 0);
  });

  it('caps replay sessions per principal so one caller cannot flush the shared store', async () => {
    admitTwoPrincipals();
    const other = await openBufferedStream(SECOND_BEARER);
    const first = await openBufferedStream(PRO_BEARER);
    for (let i = 0; i < 20; i++) await openBufferedStream(PRO_BEARER);

    const evicted = await replayAs(PRO_BEARER, first);
    assert.equal(evicted.status, 404, 'past the per-owner cap the owner\'s oldest session is dropped');
    await evicted.text();

    const untouched = await replayAs(SECOND_BEARER, other);
    assert.equal(untouched.status, 200, 'another principal\'s session must survive');
    assert.equal((await readAllSseEvents(untouched)).length, 0);
  });

  it('binds a JSON-initialized session before the first SSE write', async () => {
    admitTwoPrincipals();
    const initialize = await fetch(server.url, {
      method: 'POST',
      headers: mcpHeaders({
        Accept: 'application/json, text/event-stream;q=0',
        Authorization: `Bearer ${PRO_BEARER}`,
      }),
      body: JSON.stringify(initBody(2)),
    });
    assert.equal(initialize.status, 200);
    const sessionId = initialize.headers.get('mcp-session-id');
    assert.ok(sessionId, 'JSON initialize must mint an owner-bound session id');
    await initialize.json();

    const foreign = await fetch(server.url, {
      method: 'POST',
      headers: mcpHeaders({
        Authorization: `Bearer ${SECOND_BEARER}`,
        'Mcp-Session-Id': sessionId,
      }),
      body: JSON.stringify(rpcBody(3, 'ping')),
    });
    const [foreignEvent] = await readAllSseEvents(foreign);
    assert.ok(foreignEvent?.id, 'the foreign caller still receives its live response');
    const foreignReplay = await replayAs(SECOND_BEARER, { sessionId, eventId: foreignEvent.id });
    assert.equal(foreignReplay.status, 404, 'a foreign first writer must not claim the initialized session');

    const owner = await fetch(server.url, {
      method: 'POST',
      headers: mcpHeaders({ 'Mcp-Session-Id': sessionId }),
      body: JSON.stringify(rpcBody(4, 'ping')),
    });
    const [ownerEvent] = await readAllSseEvents(owner);
    assert.ok(ownerEvent?.id, 'the initializer must still buffer its later SSE response');
    const ownerReplay = await replayAs(PRO_BEARER, { sessionId, eventId: ownerEvent.id });
    assert.equal(ownerReplay.status, 200, 'the initializer must own the replay bucket');
    assert.equal((await readAllSseEvents(ownerReplay)).length, 0);
  });

  it('emits the JSON-RPC result as the FIRST SSE event so strict handshake scanners parse it', async () => {
    // orank's `mcp-server` handshake check (and any non-SDK scanner) reads the
    // FIRST SSE event of a POST initialize and JSON.parse()s its `data`. A
    // leading empty-`data:` priming event dispatches a `message` with
    // `data === ''` (WHATWG SSE spec still fires the event), so `JSON.parse('')`
    // throws and the handshake is scored as failed — this was orank Access
    // `mcp-server` 3/6 while every other MCP check passed. Guard that the first
    // event is the real, non-empty JSON-RPC result.
    const initialize = await fetch(server.url, {
      method: 'POST',
      headers: mcpHeaders(),
      body: JSON.stringify(initBody(30)),
    });
    assert.equal(initialize.status, 200);
    assert.match(initialize.headers.get('content-type') ?? '', /text\/event-stream/i);
    // #8403: jsonResponse advertises Content-Length for the bare JSON body.
    // SSE framing is larger — the converted stream must not keep that length
    // or the wire truncates mid-JSON (Unterminated string).
    assert.equal(initialize.headers.get('content-length'), null);

    const events = await readAllSseEvents(initialize);
    assert.ok(events.length >= 1, 'stream must contain at least one event');

    const first = events[0];
    assert.notEqual(first.data, '', 'the FIRST SSE event must not be an empty-data priming event');
    const parsed = JSON.parse(first.data); // must not throw — this is the orank handshake invariant
    assert.equal(parsed.jsonrpc, '2.0');
    assert.equal(parsed.id, 30);
    assert.equal(parsed.result?.serverInfo?.name, 'worldmonitor');
  });

  it('uses replay-specific status codes for malformed GET replay requests', async () => {
    const missingAccept = await fetch(server.url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${PRO_BEARER}`,
        'Mcp-Session-Id': crypto.randomUUID(),
        'Last-Event-ID': 'stream:0',
      },
    });

    assert.equal(missingAccept.status, 406);
    assert.equal(missingAccept.headers.get('allow'), null, 'GET replay header errors must not advertise Allow');
    assert.match((await missingAccept.json()).error?.message ?? '', /Accept: text\/event-stream/);

    // A GET WITHOUT Last-Event-ID is NOT a malformed replay — it is a client
    // opening the OPTIONAL standalone server->client SSE stream. This route
    // offers none, so the MCP Streamable HTTP spec requires 405 Method Not
    // Allowed (MCP SDK clients treat 405 as the graceful "no standalone stream"
    // signal and complete the handshake). Unlike the replay-specific 400/406
    // header errors, a 405 MUST advertise Allow (RFC 9110 §15.5.6).
    const bareGetNoStream = await fetch(server.url, {
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        Authorization: `Bearer ${PRO_BEARER}`,
        'Mcp-Session-Id': crypto.randomUUID(),
      },
    });

    assert.equal(bareGetNoStream.status, 405);
    assert.match(bareGetNoStream.headers.get('allow') ?? '', /\bPOST\b/, '405 must advertise Allow (RFC 9110 §15.5.6)');
  });

  it('answers a bare GET (standalone SSE stream open) with 405 even when unauthenticated', async () => {
    // The exact agent-readiness-scanner / SDK path: the transport opens the
    // optional standalone GET SSE stream with `resumptionToken: undefined` (no
    // Last-Event-ID) and no credentials during connect(). It MUST see 405, not
    // 401 — a 401 here surfaces as `Failed to open SSE stream: Unauthorized` and
    // is reported as a failed protocol handshake.
    const bareGet = await fetch(server.url, {
      method: 'GET',
      headers: { Accept: 'text/event-stream' },
    });

    assert.equal(bareGet.status, 405, 'unauthenticated standalone SSE-stream open must be 405, never 401');
    assert.match(bareGet.headers.get('allow') ?? '', /\bPOST\b/, '405 must advertise Allow (RFC 9110 §15.5.6)');
    assert.equal(bareGet.headers.get('access-control-allow-origin'), '*', 'CORS preserved on the 405');
  });

  it('accepts the initialized Mcp-Session-Id on a follow-up POST stream', async () => {
    const initialize = await fetch(server.url, {
      method: 'POST',
      headers: mcpHeaders(),
      body: JSON.stringify(initBody(10)),
    });
    const initializeEvents = await readAllSseEvents(initialize);
    const sessionId = initialize.headers.get('mcp-session-id');

    assert.ok(sessionId, 'initialize must emit a session id');
    assert.equal(initializeEvents.length, 1, 'initialize stream is a single result event');

    const ping = await fetch(server.url, {
      method: 'POST',
      headers: mcpHeaders({ 'Mcp-Session-Id': sessionId }),
      body: JSON.stringify(rpcBody(11, 'ping')),
    });

    assert.equal(ping.status, 200);
    assert.match(ping.headers.get('content-type') ?? '', /text\/event-stream/i);

    const pingEvents = await readAllSseEvents(ping);
    assert.equal(pingEvents.length, 1, 'follow-up session request streams a single result event');

    const pingBody = JSON.parse(pingEvents[0].data);
    assert.equal(pingBody.id, 11);
    assert.deepEqual(pingBody.result, {});

    const replay = await fetch(server.url, {
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        Authorization: `Bearer ${PRO_BEARER}`,
        'Mcp-Session-Id': sessionId,
        'Last-Event-ID': pingEvents[0].id,
      },
    });
    const replayed = await readAllSseEvents(replay);
    assert.equal(replayed.length, 0, 'resume after the sole follow-up event replays nothing');
  });

  it('completes the handshake for browser clients from ANY origin (issue #4802)', async () => {
    // The endpoint advertises `access-control-allow-origin: *`, so the preflight
    // succeeds for every origin — the actual POST must not then be rejected by an
    // Origin allowlist. Auth is API-key/Bearer (no cookies), so a cross-origin
    // browser request carries no ambient credentials and there is no CSRF surface;
    // MCP-spec Origin validation targets DNS rebinding against localhost servers,
    // not public HTTPS endpoints. Regression: a claude.ai/claude.com-only allowlist
    // 403'd ChatGPT web connectors, MCP Inspector (localhost origin), and every
    // other browser-context client AFTER their preflight had already succeeded.
    for (const origin of ['https://chatgpt.com', 'http://localhost:3000', 'https://ora.ai']) {
      // The exact browser flow the bug broke: preflight succeeds (204 + wildcard),
      // then the actual POST must succeed too — not 403 after a green preflight.
      const preflight = await fetch(server.url, {
        method: 'OPTIONS',
        headers: {
          Origin: origin,
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'content-type,authorization',
        },
      });
      assert.equal(preflight.status, 204, `OPTIONS preflight from ${origin} must be 204`);
      assert.equal(preflight.headers.get('access-control-allow-origin'), '*');

      // Accept: application/json returns a single complete JSON-RPC body (no open
      // SSE stream to drain), so the response settles immediately.
      const res = await fetch(server.url, {
        method: 'POST',
        headers: mcpHeaders({ Origin: origin, Accept: 'application/json' }),
        body: JSON.stringify(initBody(40)),
      });
      assert.equal(res.status, 200, `POST initialize with Origin: ${origin} must be 200, got ${res.status}`);
      assert.equal(res.headers.get('access-control-allow-origin'), '*',
        'CORS wildcard must hold on the actual response, not just preflight');
      // Load-bearing invariant that makes wildcard CORS safe here: /mcp must NEVER
      // pair `ACAO: *` with credentialed CORS. If a refactor swapped /mcp onto the
      // reflected-origin + Allow-Credentials helper, ambient-credential CSRF would
      // reopen on a now-gateless endpoint — pin it closed.
      assert.equal(res.headers.get('access-control-allow-credentials'), null,
        '/mcp must not emit Access-Control-Allow-Credentials alongside wildcard ACAO');
      assert.equal((await res.json()).result?.serverInfo?.name, 'worldmonitor',
        'foreign-origin POST must complete a real initialize, not just return 200');
    }
  });

  it('does not 403 the GET branches for a foreign origin either (issue #4802)', async () => {
    // The removed allowlist sat before method dispatch, so it previously 403'd GET
    // as well as POST. Both GET sub-paths must now reach their normal handling for
    // a browser origin — never the old pre-auth 403.
    const bareGet = await fetch(server.url, {
      method: 'GET',
      headers: { Accept: 'text/event-stream', Origin: 'https://chatgpt.com' },
    });
    assert.equal(bareGet.status, 405, 'bare GET from a foreign origin must be 405 (no standalone stream), not 403');
    assert.match(bareGet.headers.get('allow') ?? '', /\bPOST\b/);

    // A GET+Last-Event-ID without the required Accept is a replay header error
    // (406) — the point is it reaches replay validation instead of the old 403.
    const replay = await fetch(server.url, {
      method: 'GET',
      headers: {
        Origin: 'https://chatgpt.com',
        Authorization: `Bearer ${PRO_BEARER}`,
        'Mcp-Session-Id': crypto.randomUUID(),
        'Last-Event-ID': 'stream:0',
      },
    });
    assert.notEqual(replay.status, 403, 'foreign-origin SSE replay must reach the authed replay path, not a pre-auth 403');
    assert.equal(replay.status, 406, 'replay without Accept: text/event-stream is a 406 header error');
  });

  it('honors Accept q=0 and preserves CORS on streamed JSON-RPC errors', async () => {
    const initialize = await fetch(server.url, {
      method: 'POST',
      headers: mcpHeaders({ Accept: 'application/json, text/event-stream;q=0' }),
      body: JSON.stringify(initBody(20)),
    });

    assert.equal(initialize.status, 200);
    assert.match(initialize.headers.get('content-type') ?? '', /application\/json/i);
    assert.doesNotMatch(initialize.headers.get('content-type') ?? '', /text\/event-stream/i);
    assert.match(initialize.headers.get('access-control-expose-headers') ?? '', /\bMcp-Session-Id\b/);

    const sessionId = initialize.headers.get('mcp-session-id');
    assert.ok(sessionId, 'JSON initialize response must still emit Mcp-Session-Id');
    assert.equal((await initialize.json()).result?.serverInfo?.name, 'worldmonitor');

    const error = await fetch(server.url, {
      method: 'POST',
      headers: mcpHeaders({ 'Mcp-Session-Id': sessionId }),
      body: JSON.stringify(rpcBody(21, 'unknown/method')),
    });

    assert.equal(error.status, 200);
    assert.match(error.headers.get('content-type') ?? '', /text\/event-stream/i);
    assert.equal(error.headers.get('access-control-allow-origin'), '*');
    assert.match(error.headers.get('access-control-expose-headers') ?? '', /\bMcp-Session-Id\b/);

    const events = await readAllSseEvents(error);
    assert.equal(events.length, 1, 'streamed JSON-RPC error is a single result event');
    const errorBody = JSON.parse(events[0].data);
    assert.equal(errorBody.id, 21);
    assert.equal(errorBody.error?.code, -32601);
  });
});

// ---------------------------------------------------------------------------
// /.well-known/mcp dual-role (manifest GET + live Streamable HTTP endpoint)
// ---------------------------------------------------------------------------
// vercel.json rewrites /.well-known/mcp into the same handler. Agent-readiness
// scanners (orank `mcp-server`) POST `initialize` AT the well-known URL — when
// a static file answered that with a bodyless 405, the check scored "MCP
// manifest found at /.well-known/mcp but protocol handshake failed" (3/6).
// GET keeps serving the server card so manifest fetchers are unaffected, and
// an SSE-flavored GET falls through to the endpoint's standalone-stream 405.
describe('api/mcp.ts — /.well-known/mcp dual-role alias', () => {
  let mcpHandler;
  let deps;
  let server;
  let aliasUrl;
  const realFetch = globalThis.fetch;
  const cardText = readFileSync(new URL('../public/.well-known/mcp/server-card.json', import.meta.url), 'utf8');
  const guideText = readFileSync(new URL('../public/mcp-server.md', import.meta.url), 'utf8');
  const setupHtml = readFileSync(new URL('../public/mcp-setup.html', import.meta.url), 'utf8');

  beforeEach(async () => {
    process.env.MCP_INTERNAL_HMAC_SECRET = HMAC_SECRET;
    process.env.MCP_TELEMETRY = 'false';
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;

    const mod = await import(`../api/mcp.ts?t=${Date.now()}-${Math.random()}-wk`);
    mcpHandler = mod.mcpHandler;
    deps = makeProDeps().deps;
    server = await startMcpServer(mcpHandler, deps);
    aliasUrl = server.url.replace('/mcp', '/.well-known/mcp');
  });

  afterEach(async () => {
    globalThis.fetch = realFetch;
    if (server) await server.close();
    Object.keys(process.env).forEach((k) => {
      if (!(k in originalEnv)) delete process.env[k];
    });
    Object.assign(process.env, originalEnv);
  });

  it('serves only the restricted directory guide on plain GET and HEAD, preserving SSE semantics', async () => {
    const url = server.url + '/claude';
    for (const method of ['GET', 'HEAD']) {
      const res = await fetch(url, { method, headers: { Accept: 'text/html' } });
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type'), /text\/markdown/);
      assert.match(res.headers.get('cache-control'), /no-store/);
      const text = await res.text();
      if (method === 'HEAD') assert.equal(text, '');
      else assert.match(text, /get_world_brief/);
      assert.doesNotMatch(text, /start_upgrade|checkoutTool|get_stock_research/);
      assert.equal((await fetch(url, { method, headers: { Accept: 'text/event-stream' } })).status, 405);
    }
  });

  it('plain GET serves the server card (manifest role), even with a foreign Origin', async () => {
    const res = await fetch(aliasUrl, {
      headers: { Accept: 'application/json', Origin: 'https://ora.ai' },
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /application\/json/i);
    const card = await res.json();
    // Endpoint must be readable under EVERY manifest dialect scanners parse:
    // top-level `url` + `kind` (ora.ai /.well-known/mcp.json convention),
    // `serverUrl` (SEP-1649 server card), and registry-style `remotes`.
    assert.equal(card.url, 'https://worldmonitor.app/mcp');
    assert.equal(card.kind, 'product');
    assert.equal(card.serverUrl, 'https://worldmonitor.app/mcp');
    assert.equal(card.remotes?.[0]?.url, 'https://worldmonitor.app/mcp');
    // The manifest is a static, immutable-per-deploy asset — it must stay
    // cacheable (it was `public, max-age=3600` as a static file). The MCP
    // no-store CORS bundle must NOT clobber that on the manifest GET, or every
    // discovery fetch (orank + every MCP client) re-hits the function.
    assert.match(res.headers.get('cache-control') ?? '', /max-age=3600/,
      'server card GET must be cacheable, not the endpoint no-store');
    assert.doesNotMatch(res.headers.get('cache-control') ?? '', /no-store/);
  });

  it('keeps Claude discovery separate from the cacheable general server card', async () => {
    for (const url of [aliasUrl, `${aliasUrl}.json`]) {
      const claude = await fetch(url, { headers: { 'User-Agent': 'Claude-User' } });
      assert.match(claude.headers.get('cache-control'), /no-store/);
      assert.ok(!(await claude.json()).tools.some(t => t.name === 'get_stock_research'));
      const general = await fetch(url);
      assert.match(general.headers.get('vary'), /User-Agent/i);
      assert.match(general.headers.get('vary'), /Mcp-Session-Id/i);
      assert.ok((await general.json()).tools.some(t => t.name === 'get_stock_research'));
    }
  });

  it('uses the bearer or durable grant for both card aliases without recording usage', async () => {
    const headers = { Authorization: `Bearer ${PRO_BEARER}` };
    const resolve = deps.resolveBearerToContext;
    let validations = 0;
    for (const source of ['grant', 'bearer', 'generic']) {
      deps.resolveBearerToContext = async token => ({ ...await resolve(token), claude: source === 'bearer' });
      deps.validateProMcpToken = async (id, options) => {
        assert.equal(id, PRO_TOKEN_ID);
        assert.equal(options.recordUsage, false);
        assert.equal(options.includeHostPolicy, true);
        validations++;
        return { ok: 'valid', userId: PRO_USER_ID, claude: source === 'grant' };
      };
      for (const url of [aliasUrl, `${aliasUrl}.json`]) {
        for (const method of ['GET', 'HEAD']) {
          const res = await fetch(url, { method, headers });
          assert.equal(res.status, 200);
          assert.match(res.headers.get('cache-control'), /no-store/);
          if (method === 'HEAD') assert.equal(await res.text(), '');
          else assert.equal((await res.json()).tools.some(t => t.name === 'get_stock_research'), source === 'generic');
        }
        const anon = await fetch(url);
        assert.match(anon.headers.get('vary'), /Authorization/i);
        assert.match(anon.headers.get('cache-control'), /max-age=3600/);
        assert.ok((await anon.json()).tools.some(t => t.name === 'get_stock_research'));
      }
    }
    assert.equal(validations, 12);
    deps.validateProMcpToken = async () => ({ ok: 'revoked' });
    for (const method of ['GET', 'HEAD']) {
      const denied = await fetch(aliasUrl, { method, headers });
      assert.equal(denied.status, 401);
      assert.match(denied.headers.get('cache-control'), /no-store/);
      if (method === 'HEAD') assert.equal(await denied.text(), '');
    }
  });

  it('serves the card at the /.well-known/mcp.json alias too', async () => {
    const res = await fetch(`${aliasUrl}.json`, { headers: { Accept: 'application/json' } });
    assert.equal(res.status, 200);
    const card = await res.json();
    assert.equal(card.url, 'https://worldmonitor.app/mcp');
  });

  it('browser GET /mcp serves HTML setup instructions', async () => {
    const res = await fetch(server.url, {
      headers: { Accept: 'text/html,application/xhtml+xml,*/*' },
    });
    assert.equal(res.status, 200, 'a plain GET /mcp must not be the transport 405 (Search Console reads it as "cannot access")');
    assert.match(res.headers.get('content-type') ?? '', /text\/html/i);
    const body = await res.text();
    assert.equal(body, setupHtml);
    assert.match(body, /codex mcp login worldmonitor/);
    assert.match(body, /Authenticate/);
    assert.match(body, /https:\/\/worldmonitor\.app\/mcp/, 'guide must advertise the apex transport URL');
    assert.match(res.headers.get('link') ?? '', /<https:\/\/worldmonitor\.app\/mcp>;\s*rel="canonical"/,
      'discovery representation must declare the apex endpoint canonical');
    assert.match(res.headers.get('cache-control') ?? '', /no-store/);
    const head = await fetch(server.url, { method: 'HEAD', headers: { Accept: 'text/html' } });
    assert.equal(head.status, res.status);
    assert.equal(head.headers.get('content-type'), res.headers.get('content-type'));
    assert.equal(await head.text(), '');
  });

  it('keeps Markdown discovery for machine requests and rejected HTML', async () => {
    for (const accept of ['*/*', 'text/markdown', 'application/json', 'text/html;q=0,*/*']) {
      const res = await fetch(server.url, { headers: { Accept: accept } });
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') ?? '', /text\/markdown/i);
      assert.equal(await res.text(), guideText);
    }
    const html = await fetch(server.url, { headers: { Accept: 'Text/HTML; q=0.9' } });
    assert.match(html.headers.get('content-type') ?? '', /text\/html/i);
  });

  it('challenges an anonymous MCP client probing GET /mcp, whatever version it names', async () => {
    // rmcp (Codex) probes the resource with a plain GET carrying
    // MCP-Protocol-Version: 2024-11-05, looking for the 401 that names the
    // protected-resource metadata (RFC 9728 §5.1). A browser never sends the header.
    for (const version of ['2024-11-05', '2025-11-25']) {
      const res = await fetch(server.url, { headers: { 'MCP-Protocol-Version': version, Accept: 'text/html' } });
      assert.equal(res.status, 401, version);
      assert.equal(res.headers.get('cache-control'), 'no-store', version);
      assert.match(res.headers.get('www-authenticate') ?? '',
        /resource_metadata="https:\/\/worldmonitor\.app\/\.well-known\/oauth-protected-resource\/mcp"/, version);
    }

    // A credentialed probe keeps the guide, and an unsupported version is still refused.
    const authed = await fetch(server.url, { headers: { 'MCP-Protocol-Version': '2025-11-25', Authorization: `Bearer ${PRO_BEARER}` } });
    assert.equal(authed.status, 200);
    const refused = await fetch(server.url, { headers: { 'MCP-Protocol-Version': '2024-11-05', Authorization: `Bearer ${PRO_BEARER}` } });
    assert.equal(refused.status, 400);
  });

  it('serves every discovery document when the deployment cannot be reached', async () => {
    // Production smoke runs on 2026-09-04, 2026-11-04 and 2026-11-19 got a 302
    // from an instance whose self-fetch of these assets failed. The documents
    // ship inside the function bundle, so no read here
    // may depend on the network. Import the implementation directly with a
    // unique query so no module-scope state carries over from other tests.
    const fresh = await import(`../api/mcp/handler.ts?unreachable=${Date.now()}-${Math.random()}`);
    const isolatedServer = await startMcpServer(fresh.mcpHandler, deps);
    const isolatedAliasUrl = isolatedServer.url.replace('/mcp', '/.well-known/mcp');
    const successfulStaticFetch = globalThis.fetch;
    const assetFetches = [];

    globalThis.fetch = (input, init) => {
      const href = typeof input === 'string' ? input : input.url ?? String(input);
      if (/\/(?:\.well-known\/mcp\/server-card\.json|mcp-server\.md|mcp-setup\.html)$/.test(href)) {
        assetFetches.push(href);
        return Promise.reject(new Error('deployment self-fetch failed'));
      }
      return realFetch(input, init);
    };

    try {
      const reads = [
        { url: isolatedAliasUrl, accept: 'application/json', type: /application\/json/i, body: cardText },
        { url: isolatedServer.url, accept: 'text/html,*/*', type: /text\/html/i, body: setupHtml },
        { url: isolatedServer.url, accept: '*/*', type: /text\/markdown/i, body: guideText },
      ];
      for (const { url, accept, type, body } of reads) {
        const res = await fetch(url, { headers: { Accept: accept }, redirect: 'manual' });
        assert.equal(res.status, 200, `GET ${url} (${accept})`);
        assert.match(res.headers.get('content-type') ?? '', type);
        assert.equal(await res.text(), body);
        assert.match(res.headers.get('vary') ?? '', /\bAccept\b(?!-)/i);
        assert.match(res.headers.get('vary') ?? '', /\bLast-Event-ID\b/i);

        const head = await fetch(url, { method: 'HEAD', headers: { Accept: accept }, redirect: 'manual' });
        assert.equal(head.status, 200, `HEAD ${url} (${accept})`);
        assert.equal(head.headers.get('content-type'), res.headers.get('content-type'));
      }
      assert.deepEqual(assetFetches, [], 'discovery documents must not be fetched over the network');
    } finally {
      globalThis.fetch = successfulStaticFetch;
      await isolatedServer.close();
    }
  });

  // ── cache-key contract ────────────────────────────────────────────────────
  // Regression net for a bug reproduced on production: /.well-known/mcp served
  // a `public, max-age=3600` card with no Vary, and Vercel's edge (which keys
  // on URL alone) replayed that stored 200 to a subsequent
  // `Accept: text/event-stream` GET — handing an SDK client a JSON body where
  // the transport contract requires 405. Any cacheable discovery 200 on these
  // URLs MUST carry Vary; the transport URL must not be cacheable at all.
  it('server card 200 is cacheable ONLY because it varies on the negotiating headers', async () => {
    const res = await fetch(aliasUrl, { headers: { Accept: 'application/json' } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('cache-control') ?? '', /max-age=3600/,
      'server card GET must stay cacheable');
    const vary = res.headers.get('vary') ?? '';
    // `(?!-)` is load-bearing: `-` is a word boundary, so a naive /\bAccept\b/
    // also matches the `accept-encoding` an edge adds on its own — the check
    // would pass against an origin sending no Vary at all.
    assert.match(vary, /\bAccept\b(?!-)/i,
      'a cacheable 200 negotiated on Accept MUST Vary on Accept, or a shared cache serves it to an SSE GET');
    assert.match(vary, /\bLast-Event-ID\b/i,
      'the same URL branches on Last-Event-ID into authenticated replay — that must be part of the cache key too');
    assert.match(vary, /\bOrigin\b/i, 'a cached success must not bypass Origin rejection');
    assert.match(vary, /\bMCP-Protocol-Version\b/i, 'a cached success must not bypass version rejection');
  });

  it('the /mcp transport URL never emits a cacheable 200 body', async () => {
    const res = await fetch(server.url, { headers: { Accept: '*/*' } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('cache-control') ?? '', /no-store/,
      '/mcp is the live transport URL — a stored 200 here can be replayed to an SSE or replay GET');
    assert.match(res.headers.get('vary') ?? '', /\bAccept\b(?!-)/i);
  });

  it('an SSE-flavoured GET /mcp still gets the transport 405, never the guide', async () => {
    const res = await fetch(server.url, { headers: { Accept: 'text/event-stream, text/html' } });
    assert.equal(res.status, 405, 'standalone SSE stream open must keep its graceful 405 signal');
    assert.match(res.headers.get('allow') ?? '', /\bPOST\b/);
    assert.doesNotMatch(res.headers.get('content-type') ?? '', /text\/(markdown|html)/i);
  });

  it('classifies SSE Accept values case-insensitively and honors q=0', async () => {
    const mixedCaseSse = await fetch(server.url, { headers: { Accept: 'Text/Event-Stream' } });
    assert.equal(mixedCaseSse.status, 405, 'media types are case-insensitive, so mixed-case SSE remains transport');

    const rejectedSse = await fetch(server.url, { headers: { Accept: 'text/event-stream;q=0, text/html' } });
    assert.equal(rejectedSse.status, 200, 'q=0 explicitly rejects SSE and must select the discovery guide');
    assert.match(rejectedSse.headers.get('content-type') ?? '', /text\/html/i);
  });

  it('HEAD /mcp preserves discovery, stream-open, and replay GET semantics', async () => {
    const discovery = await fetch(server.url, { method: 'HEAD' });
    assert.equal(discovery.status, 200);
    assert.match(discovery.headers.get('content-type') ?? '', /text\/markdown/i,
      'HEAD must not claim application/json when GET returns markdown');
    assert.match(discovery.headers.get('cache-control') ?? '', /\bno-store\b/i);
    assert.match(discovery.headers.get('vary') ?? '', /\bAccept\b(?!-)/i);
    assert.match(discovery.headers.get('vary') ?? '', /\bLast-Event-ID\b/i);
    assert.match(discovery.headers.get('link') ?? '', /<https:\/\/worldmonitor\.app\/mcp>;\s*rel="canonical"/,
      'HEAD must retain the matching guide GET canonical link');

    const manifest = await fetch(aliasUrl, { method: 'HEAD', headers: { Accept: 'application/json' } });
    assert.equal(manifest.status, 200);
    assert.match(manifest.headers.get('content-type') ?? '', /application\/json/i);
    assert.match(manifest.headers.get('cache-control') ?? '', /max-age=3600/,
      'HEAD must advertise the matching manifest GET cache policy');
    assert.doesNotMatch(manifest.headers.get('cache-control') ?? '', /no-store/);
    assert.match(manifest.headers.get('vary') ?? '', /\bAccept\b(?!-)/i);
    assert.match(manifest.headers.get('vary') ?? '', /\bLast-Event-ID\b/i);

    const streamOpen = await fetch(server.url, {
      method: 'HEAD',
      headers: { Accept: 'text/event-stream' },
    });
    assert.equal(streamOpen.status, 405, 'HEAD must preserve the equivalent standalone-stream GET status');
    assert.match(streamOpen.headers.get('allow') ?? '', /\bPOST\b/);

    const replay = await fetch(server.url, {
      method: 'HEAD',
      headers: { Accept: 'text/html', 'Last-Event-ID': 'smoke-canary' },
    });
    assert.equal(replay.status, 401, 'HEAD must preserve the equivalent authenticated replay GET status');
    assert.match(replay.headers.get('www-authenticate') ?? '', /^Bearer\b/i);
  });

  it('advertises transport-aware HEAD through CORS preflight', async () => {
    const res = await fetch(server.url, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://claude.ai',
        'Access-Control-Request-Method': 'HEAD',
        'Access-Control-Request-Headers': 'Last-Event-ID, Mcp-Session-Id',
      },
    });
    assert.equal(res.status, 204);
    assert.match(res.headers.get('access-control-allow-methods') ?? '', /\bHEAD\b/,
      'cross-origin replay-shaped HEAD must pass preflight');
    assert.match(res.headers.get('access-control-allow-headers') ?? '', /\bLast-Event-ID\b/i);
    assert.match(res.headers.get('access-control-allow-headers') ?? '', /\bMcp-Session-Id\b/i);
  });

  it('POST initialize completes the live Streamable HTTP handshake at the well-known URL', async () => {
    const res = await fetch(aliasUrl, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(initBody(31)),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.result?.serverInfo?.name, 'worldmonitor');
    assert.ok(res.headers.get('mcp-session-id'), 'well-known endpoint role must mint a session like /mcp');
  });

  it('GET asking for text/event-stream falls through to the standalone-stream 405', async () => {
    const res = await fetch(aliasUrl, {
      headers: { Accept: 'text/event-stream' },
    });
    assert.equal(res.status, 405);
    assert.match(res.headers.get('allow') ?? '', /\bPOST\b/);
  });
});

// #7818 — a rate-limit denial has to survive the WIRE, not just the handler
// return value. An MCP client parses whatever comes back through the spec's
// `JSONRPCMessage` union (`RequestId = string | number`), so an `id: null`
// error envelope is rejected as `invalid_union` before the client can see the
// -32029 at all. `assertJsonRpcError` applies that union rule to the parsed
// HTTP body, which is why this check belongs at the transport layer rather than
// beside the in-process handler cases in
// tests/mcp-rate-limit-request-id.test.mjs.
//
// Keep this block LAST in the file. It is the only one that ENABLES the Upstash
// env; the blocks above delete it, so `getMcpAnonRatelimit()` returns null up
// there and never memoizes. auth.ts's limiter singletons are module-scoped and
// the `?t=` cache-bust below does not reach them (api/mcp.ts re-exports
// ./mcp/auth by a plain specifier), so a describe appended after this one that
// also enables the env would silently inherit this block's stubbed limiter.
describe('api/mcp.ts — rate-limit denials stay correlatable over the wire (#7818)', () => {
  const ORIGINAL_SLIDING_WINDOW = Ratelimit.slidingWindow;
  let server;
  let deps;
  let denyLimiter;
  let limiterKeys;

  beforeEach(async () => {
    process.env.MCP_INTERNAL_HMAC_SECRET = HMAC_SECRET;
    process.env.MCP_TELEMETRY = 'false';
    process.env.UPSTASH_REDIS_REST_URL = 'https://stub.upstash.invalid';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'stub-token';
    denyLimiter = false;
    limiterKeys = [];
    // `denyLimiter` is read at CALL time, not captured at construction time.
    // That matters because auth.ts memoizes its limiter singletons, so the
    // instance built during the first test survives into the next one; a stub
    // that closed over a value would freeze the first test's verdict for the
    // whole describe. `limiterKeys` is what keeps the allowed case honest —
    // without it, an unstubbed or unconfigured limiter would return null and
    // the read would pass for the wrong reason.
    Ratelimit.slidingWindow = (tokens, window) => () => ({
      async limit(_ctx, key) {
        limiterKeys.push(key);
        return {
          success: !denyLimiter,
          limit: tokens,
          remaining: denyLimiter ? 0 : tokens - 1,
          reset: Date.now() + 60_000,
          pending: Promise.resolve(),
          window,
        };
      },
    });
    const mod = await import(`../api/mcp.ts?t=${Date.now()}-${Math.random()}-rl`);
    deps = makeProDeps().deps;
    server = await startMcpServer(mod.mcpHandler, deps);
  });

  afterEach(async () => {
    Ratelimit.slidingWindow = ORIGINAL_SLIDING_WINDOW;
    if (server) await server.close();
    Object.keys(process.env).forEach((k) => {
      if (!(k in originalEnv)) delete process.env[k];
    });
    Object.assign(process.env, originalEnv);
  });

  it('limits credentialed server cards before auth while preserving anonymous discovery', async () => {
    denyLimiter = true;
    let lookups = 0;
    const resolve = deps.resolveBearerToContext;
    deps.resolveBearerToContext = token => { lookups++; return resolve(token); };
    const headers = { Authorization: `Bearer ${PRO_BEARER}` };
    const alias = server.url.replace('/mcp', '/.well-known/mcp');
    for (const url of [alias, `${alias}.json`]) {
      for (const method of ['GET', 'HEAD']) {
        const denied = await fetch(url, { method, headers });
        assert.equal(denied.status, 429);
        assert.equal(denied.headers.get('retry-after'), '60');
        assert.equal(denied.headers.get('cache-control'), 'no-store');
        assert.equal(await denied.text(), '');
      }
      const anonymous = await fetch(url);
      assert.equal(anonymous.status, 200);
      assert.match(anonymous.headers.get('cache-control'), /max-age=3600/);
      await anonymous.text();
    }
    assert.equal(lookups, 0);
    assert.equal(limiterKeys.length, 4);
    assert.ok(limiterKeys.every(key => key.startsWith('rl:mcp:anon:')));
    denyLimiter = false;
    const allowed = await fetch(alias, { headers });
    assert.equal(allowed.status, 200);
    assert.ok((await allowed.json()).tools.length);
    assert.equal(lookups, 1);
  });

  it('an over-limit anonymous resources/read parses as a spec-valid JSONRPCError carrying the request id', async () => {
    denyLimiter = true;
    const res = await fetch(server.url, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'ora-agent',
        'x-real-ip': '198.51.100.77',
      },
      body: JSON.stringify(rpcBody('ora-read-7818', 'resources/read', { uri: 'ui://worldmonitor/country-risk.html' })),
    });

    assert.equal(res.status, 200, 'a JSON-RPC rate-limit denial rides HTTP 200 on this surface');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assertJsonRpcError(await res.json(), {
      id: 'ora-read-7818',
      code: -32029,
      label: 'over-the-wire anonymous denial',
    });
    assert.ok(
      limiterKeys.some((key) => key.startsWith('rl:mcp:anon:')),
      'the real anonymous discovery limiter must be what rejected, not a stubbed-out no-op',
    );
  });

  it('the same read succeeds and correlates once the window recovers', async () => {
    denyLimiter = false;
    const res = await fetch(server.url, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'ora-agent',
        'x-real-ip': '198.51.100.77',
      },
      body: JSON.stringify(rpcBody(9001, 'resources/read', { uri: 'ui://worldmonitor/country-risk.html' })),
    });

    assert.equal(res.status, 200);
    assertJsonRpcResult(await res.json(), { id: 9001, label: 'recovered anonymous read' });
    assert.ok(
      limiterKeys.some((key) => key.startsWith('rl:mcp:anon:')),
      'the recovered read must still have been metered — otherwise this control proves nothing',
    );
  });

  it('serves anonymous get_sources across supported browser origins under the free limiter', async () => {
    for (const origin of [undefined, 'https://chatgpt.com', 'https://custom-client.example', 'http://localhost:6274']) {
      const res = await fetch(server.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json',
          ...(origin === undefined ? {} : { Origin: origin }) },
        body: JSON.stringify(rpcBody(2, 'tools/call', { name: 'get_sources', arguments: {} })),
      });
      assert.equal(res.status, 200, origin);
      const body = await res.json();
      assert.ok(body.result?.content?.length > 0, JSON.stringify(body));
      assert.notEqual(body.result.isError, true);
    }
    assert.ok(limiterKeys.some((key) => key.startsWith('rl:mcp:free:')),
      'anonymous sources must still pass the free limiter');
  });
});

describe('api/mcp/handler.ts — SSE replay byte budget', () => {
  it('one principal at its session cap cannot evict another principal\'s replay', async () => {
    const { __sseReplayStoreForTest: store } = await import('../api/mcp/handler.ts');
    store.reset();
    try {
      const big = 'x'.repeat(120 * 1024);
      assert.equal(store.store('victim-session', 'victim-stream', big, 'victim'), true);
      const victimBytes = store.ownerBytes('victim');

      // Twenty sessions of two large responses each is ~4.8 MiB, above the
      // shared 4 MiB budget. Before the per-owner byte budget, storing them
      // evicted the victim's stream from the shared LRU.
      for (let s = 0; s < 20; s++) {
        for (let r = 0; r < 2; r++) {
          assert.equal(store.store(`attacker-${s}`, `stream-${r}`, big, 'attacker'), true);
        }
      }

      assert.equal(store.ownerBytes('victim'), victimBytes, 'the victim\'s replay must survive');
      assert.ok(store.ownerBytes('attacker') <= 1024 * 1024, 'the attacker stays within its own budget');
      assert.ok(store.totalBytes() <= 4 * 1024 * 1024);
    } finally {
      store.reset();
    }
  });
});
