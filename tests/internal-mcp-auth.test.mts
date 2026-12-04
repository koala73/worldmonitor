import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { sanitizeAuditArgs } from '../server/_shared/internal-mcp/audit.ts';
import {
  INTERNAL_MCP_MAX_BODY_BYTES,
  handleInternalMcpRequest,
} from '../server/_shared/internal-mcp/handler.ts';
import { INTERNAL_MCP_TOOLS } from '../server/_shared/internal-mcp/tools.ts';
import { violationsFor } from '../server/_shared/json-schema-validate.ts';

const OWNER_TOKEN = 'owner-secret-token-xyz-12345';

function makeReq(
  body: unknown,
  opts: { method?: string; headers?: Record<string, string>; rawBody?: string } = {},
): Request {
  const method = opts.method ?? 'POST';
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(opts.headers ?? {}),
  };
  return new Request('https://www.worldmonitor.app/api/internal/mcp', {
    method,
    headers,
    ...(method === 'POST'
      ? { body: opts.rawBody ?? JSON.stringify(body) }
      : {}),
  });
}

describe('/api/internal/mcp auth, body limit, strict schema validation, and zero-PII audit', () => {
  const prevToken = process.env.INTERNAL_MCP_OWNER_TOKEN;

  beforeEach(() => {
    process.env.INTERNAL_MCP_OWNER_TOKEN = OWNER_TOKEN;
  });

  afterEach(() => {
    if (prevToken === undefined) delete process.env.INTERNAL_MCP_OWNER_TOKEN;
    else process.env.INTERNAL_MCP_OWNER_TOKEN = prevToken;
  });

  it('rejects missing token, unset token, wrong token, X-WorldMonitor-Key, and GET without token with 401 no-store and ZERO Convex calls', async () => {
    let convexCalls = 0;
    const auditFetchImpl = async () => {
      convexCalls++;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    const deps = {
      env: {
        CONVEX_SITE_URL: 'https://convex.test',
        CONVEX_INTERNAL_MCP_SECRET: 'convex-secret',
      },
      auditFetchImpl,
      fetchImpl: auditFetchImpl,
    };

    const cases: Request[] = [
      makeReq({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      makeReq({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { headers: { Authorization: 'Bearer wrong-token' } }),
      makeReq({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { headers: { 'X-WorldMonitor-Key': OWNER_TOKEN } }),
      makeReq(null, { method: 'GET' }),
    ];

    for (const req of cases) {
      const res = await handleInternalMcpRequest(req, undefined, deps);
      assert.equal(res.status, 401);
      assert.equal(res.headers.get('cache-control'), 'no-store, no-transform');
    }

    // Unset token fails closed even if caller passes Authorization header
    delete process.env.INTERNAL_MCP_OWNER_TOKEN;
    const unsetRes = await handleInternalMcpRequest(
      makeReq({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { headers: { Authorization: `Bearer ${OWNER_TOKEN}` } }),
      undefined,
      deps,
    );
    assert.equal(unsetRes.status, 401);
    assert.equal(convexCalls, 0, '401 attempts must NEVER call Convex');
  });

  it('enforces 16 KB body cap (413) after auth and rejects non-POST with 405', async () => {
    const auth = { Authorization: `Bearer ${OWNER_TOKEN}` };
    const getRes = await handleInternalMcpRequest(makeReq(null, { method: 'GET', headers: auth }));
    assert.equal(getRes.status, 405);
    assert.equal(getRes.headers.get('cache-control'), 'no-store, no-transform');

    const huge = 'x'.repeat(INTERNAL_MCP_MAX_BODY_BYTES + 256);
    const bigRes = await handleInternalMcpRequest(
      makeReq(null, { headers: auth, rawBody: huge }),
    );
    assert.equal(bigRes.status, 413);
    assert.equal(bigRes.headers.get('cache-control'), 'no-store, no-transform');
  });

  it('tools/list returns exactly 8 read-only tools with readOnlyHint:true and destructiveHint:false', async () => {
    const res = await handleInternalMcpRequest(
      makeReq(
        { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        { headers: { Authorization: `Bearer ${OWNER_TOKEN}` } },
      ),
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store, no-transform');
    const body = (await res.json()) as {
      result: { tools: Array<{ name: string; annotations: { readOnlyHint: boolean; destructiveHint: boolean } }> };
    };
    assert.equal(body.result.tools.length, 8);
    assert.deepEqual(
      body.result.tools.map((t) => t.name),
      [
        'list_experiments',
        'get_readout',
        'get_digest',
        'query_metric',
        'get_entitlements',
        'list_sentry_issues',
        'get_seed_health',
        'list_resend_emails',
      ],
    );
    for (const tool of body.result.tools) {
      assert.equal(tool.annotations.readOnlyHint, true);
      assert.equal(tool.annotations.destructiveHint, false);
    }
  });

  it('rejects jmespath, summary, unknown keys, path-traversal IDs, and logs zero-PII hashed audit rows', async () => {
    const auditBodies: Array<Record<string, unknown>> = [];
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); } };
    const deps = {
      env: {
        CONVEX_SITE_URL: 'https://convex.test',
        CONVEX_INTERNAL_MCP_SECRET: 'convex-secret',
      },
      auditFetchImpl: async (_url: string, init?: RequestInit) => {
        auditBodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ ok: true, id: 'a1' }), { status: 200 });
      },
    };

    const invalidCalls = [
      { name: 'list_experiments', arguments: { jmespath: 'experiments[*]' } },
      { name: 'get_digest', arguments: { summary: true } },
      { name: 'list_sentry_issues', arguments: { issueId: '../api-keys' } },
      { name: 'list_resend_emails', arguments: { emailId: 'leaked-person@private.org' } },
      { name: 'list_sentry_issues', arguments: { limit: 999 } },
      { name: 'alice@private.org', arguments: { experimentId: 'alice-secret' } },
      { name: 'get_entitlements', arguments: { email: 'secret-user@example.org', extra: 1 } },
    ];

    for (const call of invalidCalls) {
      const res = await handleInternalMcpRequest(
        makeReq(
          { jsonrpc: '2.0', id: 2, method: 'tools/call', params: call },
          { headers: { Authorization: `Bearer ${OWNER_TOKEN}` } },
        ),
        ctx,
        deps,
      );
      const body = (await res.json()) as { error?: { code: number } };
      assert.equal(body.error?.code, -32602, `expected -32602 for ${call.name}`);
    }

    await Promise.all(pending);
    assert.equal(auditBodies.length, invalidCalls.length);
    const allAuditsJson = JSON.stringify(auditBodies);
    assert.equal(allAuditsJson.includes('secret-user@example.org'), false);
    assert.equal(allAuditsJson.includes('leaked-person@private.org'), false);
    assert.equal(allAuditsJson.includes('alice@private.org'), false);
    assert.equal(allAuditsJson.includes('alice-secret'), false);
    assert.equal(allAuditsJson.includes('../api-keys'), false);

    const badEmailIdAudit = auditBodies.find(
      (b) => b.tool === 'list_resend_emails' && typeof (b.safeArgs as Record<string, unknown> | undefined)?.emailIdHash === 'string',
    );
    assert.ok(badEmailIdAudit, 'expected audit row for list_resend_emails with hashed emailId');
    assert.match(
      String((badEmailIdAudit.safeArgs as Record<string, string>).emailIdHash),
      /^sha256:[0-9a-f]{16}$/,
    );
    const unknownToolAudit = auditBodies.find((b) => b.tool === '__unknown__');
    assert.ok(unknownToolAudit, 'expected audit row for unknown tool name');
    assert.equal(unknownToolAudit.outcome, 'invalid_args');
    const entitlementsAudit = auditBodies.find((b) => b.tool === 'get_entitlements');
    assert.ok(entitlementsAudit, 'expected audit row for get_entitlements');
    assert.equal(entitlementsAudit.outcome, 'invalid_args');
    assert.match(String((entitlementsAudit.safeArgs as Record<string, string>).emailHash), /^sha256:[0-9a-f]{16}$/);
  });

  it('keeps audit allowlists in lockstep with tool enums, enforces conditional schemas, and documents every property (#1, #14, #15, #19)', async () => {
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); } };
    const fakeDeps = {
      env: {
        CONVEX_SITE_URL: 'https://convex.test',
        CONVEX_INTERNAL_MCP_SECRET: 'convex-secret',
      },
      auditFetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    };

    // Audit allowlists accept all valid enum values from tools.ts verbatim (#1)
    const safe1 = await sanitizeAuditArgs(
      { status: 'final', cadence: 'all' },
      'hash-key',
      { argsValidated: true },
    );
    assert.deepEqual(safe1, { status: 'final', cadence: 'all' });

    const safe2 = await sanitizeAuditArgs(
      { metric: 'clerk_daily_signups', startDate: '2026-12-01', endDate: '2026-12-02' },
      'hash-key',
      { argsValidated: true },
    );
    assert.equal(safe2.metric, 'clerk_daily_signups');

    const safe3 = await sanitizeAuditArgs(
      { metric: 'redis_score_log_window', startDate: '2026-12-01', endDate: '2026-12-02' },
      'hash-key',
      { argsValidated: true },
    );
    assert.equal(safe3.metric, 'redis_score_log_window');

    for (const m of ['investigations_shadow_status', 'pro_checkout_funnel', 'checkout_availability', 'analyst_usage_window', 'live_video_failures']) {
      const safeNew = await sanitizeAuditArgs({ metric: m }, 'hash-key', { argsValidated: true });
      assert.equal(safeNew.metric, m);
    }

    // Every tool property carries a non-empty description (#19)
    for (const tool of INTERNAL_MCP_TOOLS) {
      for (const [propName, propSchema] of Object.entries(tool.inputSchema.properties ?? {})) {
        assert.ok(
          typeof propSchema.description === 'string' && propSchema.description.trim().length > 0,
          `${tool.name}.${propName} must have a description`,
        );
      }
    }

    // Conditional schema validation rejects missing startDate/endDate on range metrics & empty get_entitlements (#19)
    const missingRange = await handleInternalMcpRequest(
      makeReq(
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'query_metric', arguments: { metric: 'umami_daily_events' } } },
        { headers: { Authorization: `Bearer ${OWNER_TOKEN}` } },
      ),
      ctx,
      fakeDeps,
    );
    assert.equal(((await missingRange.json()) as { error?: { code: number } }).error?.code, -32602);

    const emptyEntitlements = await handleInternalMcpRequest(
      makeReq(
        { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_entitlements', arguments: {} } },
        { headers: { Authorization: `Bearer ${OWNER_TOKEN}` } },
      ),
      ctx,
      fakeDeps,
    );
    assert.equal(((await emptyEntitlements.json()) as { error?: { code: number } }).error?.code, -32602);
    await Promise.all(pending);
  });

  it('hashes domain, guards Object.prototype keys & broken toString in audit, rejects null arguments, negotiates protocolVersion, and canonicalizes uniqueItems', async () => {
    // domain and experimentId are hashed as PII, constructor does not hit Object.prototype, broken toString does not throw
    const safeDomain = await sanitizeAuditArgs(
      {
        domain: 'customer-corp.example',
        experimentId: 'jane-smith',
        constructor: 'should-not-pass-verbatim',
        broken: Object.assign(Object.create(null), { toString: null }),
      },
      'hash-key',
      { argsValidated: true },
    );
    assert.equal(Object.prototype.hasOwnProperty.call(safeDomain, 'domain'), false);
    assert.match(String(safeDomain.domainHash), /^sha256:[0-9a-f]{16}$/);
    assert.equal(Object.prototype.hasOwnProperty.call(safeDomain, 'experimentId'), false);
    assert.match(String(safeDomain.experimentIdHash), /^sha256:[0-9a-f]{16}$/);
    assert.equal(Object.prototype.hasOwnProperty.call(safeDomain, 'constructor'), false);
    assert.equal(JSON.stringify(safeDomain).includes('customer-corp.example'), false);
    assert.equal(JSON.stringify(safeDomain).includes('jane-smith'), false);

    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); } };
    const fakeDeps = {
      env: {
        CONVEX_SITE_URL: 'https://convex.test',
        CONVEX_INTERNAL_MCP_SECRET: 'convex-secret',
      },
      auditFetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    };

    // Explicit arguments: null must be rejected with -32602 (never coerced to {})
    const nullArgsRes = await handleInternalMcpRequest(
      makeReq(
        { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'get_digest', arguments: null } },
        { headers: { Authorization: `Bearer ${OWNER_TOKEN}` } },
      ),
      ctx,
      fakeDeps,
    );
    assert.equal(((await nullArgsRes.json()) as { error?: { code: number } }).error?.code, -32602);
    await Promise.all(pending);

    // Unsupported protocolVersion falls back to 2025-06-18; supported 2025-11-25 is negotiated
    const initUnsupported = await handleInternalMcpRequest(
      makeReq(
        { jsonrpc: '2.0', id: 6, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
        { headers: { Authorization: `Bearer ${OWNER_TOKEN}` } },
      ),
    );
    const initUnsupportedBody = (await initUnsupported.json()) as { result: { protocolVersion: string } };
    assert.equal(initUnsupportedBody.result.protocolVersion, '2025-06-18');

    const initNew = await handleInternalMcpRequest(
      makeReq(
        { jsonrpc: '2.0', id: 7, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
        { headers: { Authorization: `Bearer ${OWNER_TOKEN}` } },
      ),
    );
    const initNewBody = (await initNew.json()) as { result: { protocolVersion: string } };
    assert.equal(initNewBody.result.protocolVersion, '2025-11-25');

    // JSON-RPC batch arrays rejected with -32600
    const batchRes = await handleInternalMcpRequest(
      makeReq(
        [{ jsonrpc: '2.0', id: 8, method: 'tools/list' }],
        { headers: { Authorization: `Bearer ${OWNER_TOKEN}` } },
      ),
    );
    assert.equal(batchRes.status, 200);
    assert.equal(((await batchRes.json()) as { error?: { code: number } }).error?.code, -32600);

    // Unsupported MCP-Protocol-Version header rejected with HTTP 400 before dispatch; supported headers accepted
    const badProtoHeaderRes = await handleInternalMcpRequest(
      makeReq(
        { jsonrpc: '2.0', id: 9, method: 'ping' },
        { headers: { Authorization: `Bearer ${OWNER_TOKEN}`, 'MCP-Protocol-Version': '2024-11-05' } },
      ),
    );
    assert.equal(badProtoHeaderRes.status, 400);
    assert.equal(badProtoHeaderRes.headers.get('cache-control'), 'no-store, no-transform');

    const okProtoHeaderRes = await handleInternalMcpRequest(
      makeReq(
        { jsonrpc: '2.0', id: 10, method: 'ping' },
        { headers: { Authorization: `Bearer ${OWNER_TOKEN}`, 'MCP-Protocol-Version': '2025-06-18' } },
      ),
    );
    assert.equal(okProtoHeaderRes.status, 200);

    // uniqueItems detects duplicate objects regardless of key insertion order
    const dupViolations = violationsFor(
      { type: 'array', uniqueItems: true },
      [{ a: 1, b: { x: 2, y: 3 } }, { b: { y: 3, x: 2 }, a: 1 }],
      'items',
    );
    assert.equal(dupViolations.length, 1);
    assert.equal(dupViolations[0]?.description, 'Items must be unique.');
  });
});
