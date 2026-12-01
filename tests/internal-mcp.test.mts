import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { handleInternalMcpRequest } from '../server/_shared/internal-mcp/handler.ts';
import { parseSentryNextLink } from '../server/_shared/internal-mcp/readers/sentry.ts';
import { resolveHealthVerdictKey } from '../server/_shared/internal-mcp/readers/seedHealth.ts';

const OWNER_TOKEN = 'owner-secret-token-readers-123';

async function callTool(
  name: string,
  args: Record<string, unknown>,
  deps: Parameters<typeof handleInternalMcpRequest>[2],
) {
  const req = new Request('https://www.worldmonitor.app/api/internal/mcp', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${OWNER_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  const res = await handleInternalMcpRequest(req, undefined, deps);
  const body = (await res.json()) as {
    result?: { isError?: boolean; structuredContent?: unknown; content?: Array<{ text: string }> };
    error?: { code: number; message: string };
  };
  return { status: res.status, body };
}

describe('/api/internal/mcp typed admin tool readers', () => {
  const prevToken = process.env.INTERNAL_MCP_OWNER_TOKEN;

  beforeEach(() => {
    process.env.INTERNAL_MCP_OWNER_TOKEN = OWNER_TOKEN;
  });

  afterEach(() => {
    if (prevToken === undefined) delete process.env.INTERNAL_MCP_OWNER_TOKEN;
    else process.env.INTERNAL_MCP_OWNER_TOKEN = prevToken;
  });

  it('list_sentry_issues enforces closed statsPeriod, Link results="true"+same-origin, strips PII, and maps 403 to sntryu_ diagnostic', async () => {
    assert.equal(
      parseSentryNextLink('<https://us.sentry.io/api/0/projects/elie-habib/worldmonitor/issues/?cursor=abc>; rel="next"; results="false"'),
      null,
    );
    assert.equal(
      parseSentryNextLink('<https://evil.example.com/api/0/issues/?cursor=abc>; rel="next"; results="true"'),
      null,
    );
    assert.equal(
      parseSentryNextLink('<https://us.sentry.io/api/0/projects/elie-habib/worldmonitor/issues/?cursor=abc>; rel="next"; results="true"'),
      'https://us.sentry.io/api/0/projects/elie-habib/worldmonitor/issues/?cursor=abc',
    );

    // Invalid statsPeriod "30d" rejected at schema validation
    const badPeriod = await callTool('list_sentry_issues', { statsPeriod: '30d' }, {});
    assert.equal(badPeriod.body.error?.code, -32602);

    // 403 maps to clear sntryu_ scope diagnostic
    const forbidden = await callTool(
      'list_sentry_issues',
      { statsPeriod: '24h' },
      {
        env: { SENTRY_READ_TOKEN: 'sntrys_wrong_org_token' },
        fetchImpl: async () => new Response('Forbidden', { status: 403 }),
      },
    );
    assert.equal(forbidden.body.result?.isError, true);
    assert.match(forbidden.body.result?.content?.[0]?.text ?? '', /sntryu_/);

    // Issue detail strips statusDetails.actor, user, headers, cookies
    const detail = await callTool(
      'list_sentry_issues',
      { issueId: '123456' },
      {
        env: { SENTRY_READ_TOKEN: 'sntryu_valid_token' },
        fetchImpl: async (url) => {
          if (url.endsWith('/events/latest/')) {
            return new Response(
              JSON.stringify({
                eventID: 'evt1',
                title: 'TypeError',
                user: { email: 'victim@customer.com', ip_address: '1.2.3.4' },
                request: { headers: [['Cookie', 'session=secret']], cookies: 'session=secret' },
                tags: [
                  { key: 'release', value: '2.11.9' },
                  { key: 'email', value: 'victim@customer.com' },
                ],
              }),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify({
              id: '123456',
              shortId: 'WORLDMONITOR-1',
              title: 'TypeError',
              status: 'resolved',
              substatus: 'ongoing',
              statusDetails: { inRelease: '2.11.9', actor: { email: 'actor@corp.com' } },
              count: '42',
              userCount: 5,
            }),
            { status: 200 },
          );
        },
      },
    );
    assert.equal(detail.body.result?.isError, false);
    const jsonText = JSON.stringify(detail.body.result?.structuredContent);
    assert.equal(jsonText.includes('victim@customer.com'), false);
    assert.equal(jsonText.includes('actor@corp.com'), false);
    assert.equal(jsonText.includes('session=secret'), false);
    assert.equal(jsonText.includes('2.11.9'), true);
  });

  it('get_seed_health falls back to :last-known, surfaces cold_cache, and flags fresh seed-meta:readout:digest status:error as unhealthy', async () => {
    assert.equal(resolveHealthVerdictKey('health:verdict:v2', 'production', 'abcdef1234'), 'health:verdict:v2');
    assert.equal(resolveHealthVerdictKey('health:verdict:v2', 'preview', 'abcdef1234'), 'preview:abcdef12:health:verdict:v2');

    // Fallback to :last-known + fresh readout:digest status:"error"
    const res1 = await callTool(
      'get_seed_health',
      { includeHealthy: false },
      {
        env: { UPSTASH_REDIS_REST_URL: 'https://redis.test', UPSTASH_REDIS_REST_TOKEN: 'rtok' },
        fetchImpl: async () =>
          new Response(
            JSON.stringify([
              {
                result: [
                  null,
                  JSON.stringify({
                    status: 'DEGRADED',
                    dataStatus: 'DEGRADED',
                    checkedAt: '2026-12-08T16:00:00Z',
                    checks: {
                      earthquakes: { status: 'OK' },
                      readoutDigest: { status: 'SEED_ERROR' },
                    },
                  }),
                  JSON.stringify({
                    fetchedAt: Date.now() - 30_000,
                    recordCount: 1,
                    status: 'error',
                    reason: 'missing',
                  }),
                ],
              },
            ]),
            { status: 200 },
          ),
      },
    );
    const data1 = res1.body.result?.structuredContent as {
      source: string;
      cold_cache: boolean;
      checks: Record<string, unknown>;
      readoutDigest: { healthy: boolean };
    };
    assert.equal(data1.source, 'last_known');
    assert.equal(data1.cold_cache, false);
    assert.equal('earthquakes' in data1.checks, false);
    assert.equal('readoutDigest' in data1.checks, true);
    assert.equal(data1.readoutDigest.healthy, false);

    // Both missing -> cold_cache: true
    const res2 = await callTool(
      'get_seed_health',
      {},
      {
        env: { UPSTASH_REDIS_REST_URL: 'https://redis.test', UPSTASH_REDIS_REST_TOKEN: 'rtok' },
        fetchImpl: async () => new Response(JSON.stringify([{ result: [null, null, null] }]), { status: 200 }),
      },
    );
    const data2 = res2.body.result?.structuredContent as { cold_cache: boolean; source: string };
    assert.equal(data2.source, 'cold_cache');
    assert.equal(data2.cold_cache, true);
  });

  it('list_resend_emails maps 401 restricted_api_key, redacts customer addresses, and strips HTML/text for customer emails', async () => {
    const restricted = await callTool(
      'list_resend_emails',
      {},
      {
        env: { RESEND_READ_API_KEY: 're_send_only' },
        fetchImpl: async () =>
          new Response(JSON.stringify({ name: 'restricted_api_key', message: 'send only' }), { status: 401 }),
      },
    );
    assert.equal(restricted.body.result?.isError, true);
    assert.match(restricted.body.result?.content?.[0]?.text ?? '', /RESEND_READ_API_KEY/);

    // Customer email lookup strips html/text and redacts full address
    const custId = '11111111-1111-4111-8111-111111111111';
    const cust = await callTool(
      'list_resend_emails',
      { emailId: custId },
      {
        env: { RESEND_READ_API_KEY: 're_read_ok' },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              id: custId,
              from: 'World Monitor <noreply@worldmonitor.app>',
              to: ['customer@private.org'],
              subject: 'Your receipt',
              html: '<p>PRIVATE RECEIPT BODY</p>',
              text: 'PRIVATE RECEIPT BODY',
            }),
            { status: 200 },
          ),
      },
    );
    const custOut = cust.body.result?.structuredContent as {
      bodyIncluded: boolean;
      email: { to: string[]; html?: string; text?: string };
    };
    assert.equal(custOut.bodyIncluded, false);
    assert.equal(custOut.email.html, undefined);
    assert.equal(custOut.email.text, undefined);
    assert.deepEqual(custOut.email.to, ['[redacted]@private.org']);

    // Owner email lookup returns full html/text
    const ownerId = '22222222-2222-4222-8222-222222222222';
    const owner = await callTool(
      'list_resend_emails',
      { emailId: ownerId },
      {
        env: { RESEND_READ_API_KEY: 're_read_ok' },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              id: ownerId,
              from: 'World Monitor <noreply@worldmonitor.app>',
              to: ['elie@worldmonitor.app'],
              subject: '[WM] Daily readout 2026-12-08',
              html: '<p>OWNER DIGEST</p>',
              text: 'OWNER DIGEST',
            }),
            { status: 200 },
          ),
      },
    );
    const ownerOut = owner.body.result?.structuredContent as {
      bodyIncluded: boolean;
      email: { to: string[]; html?: string; text?: string };
    };
    assert.equal(ownerOut.bodyIncluded, true);
    assert.equal(ownerOut.email.html, '<p>OWNER DIGEST</p>');
    assert.equal(ownerOut.email.text, 'OWNER DIGEST');
  });

  it('query_metric enforces 20/min Upstash sliding-window rate limit', async () => {
    const limited = await callTool(
      'query_metric',
      { metric: 'seo_weekly_snapshots', snapshotDate: '2026-12-08' },
      {
        env: {
          CONVEX_SITE_URL: 'https://convex.test',
          CONVEX_INTERNAL_MCP_SECRET: 'sec',
          UPSTASH_REDIS_REST_URL: 'https://redis.test',
          UPSTASH_REDIS_REST_TOKEN: 'rtok',
        },
        fetchImpl: async (url) => {
          if (url.startsWith('https://redis.test/pipeline')) {
            return new Response(JSON.stringify([{ result: 21 }, { result: 1 }]), { status: 200 });
          }
          throw new Error('Convex should not be called when rate-limited');
        },
      },
    );
    assert.equal(limited.body.result?.isError, true);
    assert.match(limited.body.result?.content?.[0]?.text ?? '', /rate_limited/);
  });
});
