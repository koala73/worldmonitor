import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { recordAuthenticatedToolAudit } from '../server/_shared/internal-mcp/audit.ts';
import { handleInternalMcpRequest } from '../server/_shared/internal-mcp/handler.ts';
import {
  QUERY_METRIC_TIMEOUT_MS,
  RATE_LIMIT_TIMEOUT_MS,
} from '../server/_shared/internal-mcp/readers/readouts.ts';
import { parseSentryNextLink } from '../server/_shared/internal-mcp/readers/sentry.ts';
import {
  deriveDataStatus,
  READOUT_DIGEST_MAX_STALE_MS,
  resolveHealthVerdictKey,
} from '../server/_shared/internal-mcp/readers/seedHealth.ts';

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
      includeHealthy: boolean;
      omittedHealthyCount: number;
      checks: Record<string, unknown>;
      readoutDigest: { healthy: boolean };
    };
    assert.equal(data1.source, 'last_known');
    assert.equal(data1.cold_cache, false);
    assert.equal(data1.includeHealthy, false);
    assert.equal(data1.omittedHealthyCount, 1);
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

  it('get_seed_health flags stale (>26h) readoutDigest metadata unhealthy and derives dataStatus from summary', async () => {
    assert.equal(deriveDataStatus({ summary: { ok: 10, warn: 0, crit: 0 } }), 'OK');
    assert.equal(deriveDataStatus({ summary: { ok: 10, warn: 2, crit: 0 } }), 'DEGRADED');
    assert.equal(deriveDataStatus({ summary: { ok: 10, warn: 1, crit: 1 } }), 'CRITICAL');

    const now = Date.parse('2026-12-08T16:00:00Z');
    const thirtyHoursAgo = now - (READOUT_DIGEST_MAX_STALE_MS + 4 * 60 * 60 * 1000);
    const res = await callTool(
      'get_seed_health',
      {},
      {
        now,
        env: { UPSTASH_REDIS_REST_URL: 'https://redis.test', UPSTASH_REDIS_REST_TOKEN: 'rtok' },
        fetchImpl: async () =>
          new Response(
            JSON.stringify([
              {
                result: [
                  JSON.stringify({
                    // Matches actual health:verdict:v2 persisted shape (no dataStatus field)
                    status: 'HEALTHY',
                    checkedAt: '2026-12-08T15:59:00Z',
                    summary: { ok: 50, warn: 2, crit: 0, total: 52 },
                    checks: {},
                  }),
                  null,
                  JSON.stringify({
                    fetchedAt: thirtyHoursAgo,
                    recordCount: 1,
                    status: 'ok',
                  }),
                ],
              },
            ]),
            { status: 200 },
          ),
      },
    );
    const data = res.body.result?.structuredContent as {
      dataStatus: string | null;
      readoutDigest: { healthy: boolean; stale: boolean };
    };
    assert.equal(data.dataStatus, 'DEGRADED');
    assert.equal(data.readoutDigest.healthy, false);
    assert.equal(data.readoutDigest.stale, true);
  });

  it('list_sentry_issues preserves hasMore=true when a full page hits limit and Sentry returns a next link', async () => {
    const res = await callTool(
      'list_sentry_issues',
      { statsPeriod: '14d', limit: 2 },
      {
        env: { SENTRY_READ_TOKEN: 'sntryu_valid_token' },
        fetchImpl: async () =>
          new Response(
            JSON.stringify([
              { id: '1', shortId: 'WM-1', title: 'Issue 1', count: 5, userCount: 2 },
              { id: '2', shortId: 'WM-2', title: 'Issue 2', count: 3, userCount: 1 },
            ]),
            {
              status: 200,
              headers: {
                Link: '<https://us.sentry.io/api/0/projects/elie-habib/worldmonitor/issues/?cursor=0:2:0>; rel="next"; results="true"',
              },
            },
          ),
      },
    );
    const data = res.body.result?.structuredContent as { count: number; hasMore: boolean };
    assert.equal(data.count, 2);
    assert.equal(data.hasMore, true);
  });

  it('recordAuthenticatedToolAudit logs warning on non-OK Convex audit HTTP status without throwing', async () => {
    const warnings: string[] = [];
    const origWarn = console.warn;
    const origLog = console.log;
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(' '));
    console.log = () => {};
    try {
      await recordAuthenticatedToolAudit({
        tool: 'get_digest',
        outcome: 'ok',
        durationMs: 12,
        requestId: 'req_audit_500',
        rawArgs: { date: '2026-12-08' },
        convexSiteUrl: 'https://convex.test',
        convexInternalSecret: 'sec',
        fetchImpl: async () => new Response('Internal error', { status: 500 }),
      });
    } finally {
      console.warn = origWarn;
      console.log = origLog;
    }
    assert.equal(warnings.length, 1);
    const parsed = JSON.parse(warnings[0] ?? '{}') as { event?: string; requestId?: string; status?: number };
    assert.equal(parsed.event, 'internal_mcp_audit_write_failed');
    assert.equal(parsed.requestId, 'req_audit_500');
    assert.equal(parsed.status, 500);
  });

  it('list_resend_emails paginates across customer traffic to find owner digests and flags truncated scans at page budget', async () => {
    const requestedUrls: string[] = [];
    const found = await callTool(
      'list_resend_emails',
      { recipientFilter: 'owner', subjectContains: 'Daily readout', limit: 5 },
      {
        env: { RESEND_READ_API_KEY: 're_read_ok' },
        fetchImpl: async (url) => {
          requestedUrls.push(url);
          if (!url.includes('after=')) {
            return new Response(
              JSON.stringify({
                has_more: true,
                data: [
                  { id: 'em_cust_1', to: ['c1@example.com'], subject: 'Customer digest' },
                  { id: 'em_cust_2', to: ['c2@example.com'], subject: 'Customer digest' },
                ],
              }),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify({
              has_more: false,
              data: [
                {
                  id: 'em_owner_1',
                  to: ['elie@worldmonitor.app'],
                  subject: '[WM] Daily readout 2026-12-08',
                },
              ],
            }),
            { status: 200 },
          );
        },
      },
    );
    const foundData = found.body.result?.structuredContent as {
      count: number;
      pagesScanned: number;
      hasMore: boolean;
      truncated: boolean;
      emails: Array<{ id: string }>;
    };
    assert.equal(foundData.count, 1);
    assert.equal(foundData.pagesScanned, 2);
    assert.equal(foundData.hasMore, false);
    assert.equal(foundData.truncated, false);
    assert.equal(foundData.emails[0]?.id, 'em_owner_1');
    assert.match(requestedUrls[1] ?? '', /after=em_cust_2/);

    // Exhausting page budget marks truncated: true and hasMore: true
    let pageNum = 0;
    const capped = await callTool(
      'list_resend_emails',
      { recipientFilter: 'owner', limit: 5 },
      {
        env: { RESEND_READ_API_KEY: 're_read_ok' },
        fetchImpl: async () => {
          pageNum++;
          return new Response(
            JSON.stringify({
              has_more: true,
              data: [{ id: `em_p${pageNum}`, to: ['cust@example.com'], subject: 'Other' }],
            }),
            { status: 200 },
          );
        },
      },
    );
    const cappedData = capped.body.result?.structuredContent as {
      count: number;
      pagesScanned: number;
      hasMore: boolean;
      truncated: boolean;
    };
    assert.equal(cappedData.count, 0);
    assert.equal(cappedData.pagesScanned, 5);
    assert.equal(cappedData.hasMore, true);
    assert.equal(cappedData.truncated, true);
  });

  it('query_metric propagates Convex 502 adapter_error as MCP isError:true with structured result and maintains Edge timeout headroom (#6, #9)', async () => {
    assert.ok(QUERY_METRIC_TIMEOUT_MS >= 20_000 && QUERY_METRIC_TIMEOUT_MS < 25_000);
    assert.ok(QUERY_METRIC_TIMEOUT_MS + RATE_LIMIT_TIMEOUT_MS < 25_000);

    const res = await callTool(
      'query_metric',
      { metric: 'umami_daily_events', startDate: '2026-12-01', endDate: '2026-12-02' },
      {
        env: {
          CONVEX_SITE_URL: 'https://convex.test',
          CONVEX_INTERNAL_MCP_SECRET: 'sec',
        },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              ok: false,
              kind: 'adapter_error',
              error: 'http_524',
              message: 'Umami returned HTTP 524',
              metric: 'umami_daily_events',
              result: {
                source: 'umami',
                value: null,
                error: { code: 'http_524', message: 'Umami returned HTTP 524', retryable: true },
              },
            }),
            { status: 502 },
          ),
      },
    );
    assert.equal(res.body.result?.isError, true);
    const sc = res.body.result?.structuredContent as {
      ok: boolean;
      error: string;
      result?: { source: string; error?: { code: string } };
    };
    assert.equal(sc.ok, false);
    assert.equal(sc.error, 'http_524');
    assert.equal(sc.result?.source, 'umami');
    assert.equal(sc.result?.error?.code, 'http_524');
  });

  it('maps TimeoutError and AbortError to upstream_timeout (never internal_error) and fails open on rate-limit Redis timeout', async () => {
    const auditPayloads: Array<Record<string, unknown>> = [];
    const timeoutErr = new DOMException('The operation was aborted due to timeout', 'TimeoutError');

    const metricTimeout = await callTool(
      'query_metric',
      { metric: 'umami_daily_events', startDate: '2026-12-01', endDate: '2026-12-02' },
      {
        env: {
          CONVEX_SITE_URL: 'https://convex.test',
          CONVEX_INTERNAL_MCP_SECRET: 'sec',
          UPSTASH_REDIS_REST_URL: 'https://redis.test',
          UPSTASH_REDIS_REST_TOKEN: 'rtok',
        },
        fetchImpl: async (url) => {
          // Rate-limit Redis call times out -> must fail open and still reach Convex bridge
          if (url.includes('redis.test')) throw timeoutErr;
          throw timeoutErr;
        },
        auditFetchImpl: async (_url, init) => {
          auditPayloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      },
    );
    assert.equal(metricTimeout.body.result?.isError, true);
    const metricSc = metricTimeout.body.result?.structuredContent as { ok: boolean; error: string; message: string };
    assert.equal(metricSc.ok, false);
    assert.equal(metricSc.error, 'upstream_timeout');
    assert.match(metricSc.message, /timed out/i);
    assert.equal(auditPayloads[0]?.errorCode, 'upstream_timeout');

    // Non-bridge reader (Sentry) AbortError also maps to upstream_timeout in handler.ts
    const abortErr = new DOMException('Aborted', 'AbortError');
    const sentryTimeout = await callTool(
      'list_sentry_issues',
      {},
      {
        env: { SENTRY_READ_TOKEN: 'sntryu_test' },
        fetchImpl: async () => {
          throw abortErr;
        },
      },
    );
    assert.equal(sentryTimeout.body.result?.isError, true);
    const sentrySc = sentryTimeout.body.result?.structuredContent as { ok: boolean; error: string };
    assert.equal(sentrySc.error, 'upstream_timeout');
  });

  it('surfaces HTTP 200 malformed JSON and Upstash per-command errors as tool errors rather than empty/cold_cache results', async () => {
    // 1) Convex HTTP 200 with malformed JSON -> invalid_upstream_json
    const badConvex = await callTool(
      'get_digest',
      {},
      {
        env: { CONVEX_SITE_URL: 'https://convex.test', CONVEX_INTERNAL_MCP_SECRET: 'sec' },
        fetchImpl: async () => new Response('not-json', { status: 200 }),
      },
    );
    assert.equal(badConvex.body.result?.isError, true);
    assert.equal((badConvex.body.result?.structuredContent as { error: string }).error, 'invalid_upstream_json');

    // 2) Resend HTTP 200 with malformed JSON -> invalid_upstream_json
    const badResend = await callTool(
      'list_resend_emails',
      {},
      {
        env: { RESEND_READ_API_KEY: 're_read_ok' },
        fetchImpl: async () => new Response('<html>bad gateway</html>', { status: 200 }),
      },
    );
    assert.equal(badResend.body.result?.isError, true);
    assert.equal((badResend.body.result?.structuredContent as { error: string }).error, 'invalid_upstream_json');

    // 3) Upstash pipeline per-command error -> redis_error (NOT cold_cache)
    const badRedis = await callTool(
      'get_seed_health',
      {},
      {
        env: { UPSTASH_REDIS_REST_URL: 'https://redis.test', UPSTASH_REDIS_REST_TOKEN: 'rtok' },
        fetchImpl: async () =>
          new Response(JSON.stringify([{ error: 'ERR max daily request limit exceeded' }]), { status: 200 }),
      },
    );
    assert.equal(badRedis.body.result?.isError, true);
    assert.equal((badRedis.body.result?.structuredContent as { error: string }).error, 'redis_error');
  });
});
