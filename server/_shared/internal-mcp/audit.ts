/**
 * Audit logging for `/api/internal/mcp`:
 * - Unauthenticated 401 attempts emit Edge structured console telemetry ONLY
 *   (zero Convex writes, preventing unauthenticated storage/write DoS).
 * - Authenticated `tools/call` requests emit Edge telemetry AND write a
 *   zero-PII row to Convex `internalMcpAuditLogs` (hashing `email`, `userId`,
 *   and `query` with a keyed SHA-256 prefix and recording only allowlisted arg
 *   keys).
 */
export type AuditOutcome = 'ok' | 'invalid_args' | 'error' | 'rate_limited';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const SAFE_PASSTHROUGH_KEYS = new Set([
  'status',
  'cadence',
  'experimentId',
  'period',
  'date',
  'includeHtml',
  'metric',
  'startDate',
  'endDate',
  'snapshotDate',
  'statsPeriod',
  'limit',
  'issueId',
  'domain',
  'includeHealthy',
  'emailId',
  'recipientFilter',
]);

const HASHED_PII_KEYS = new Set(['email', 'userId', 'query', 'subjectContains']);

async function keyedHashPrefix(value: string, key: string): Promise<string> {
  const data = new TextEncoder().encode(`${key}:${value}`);
  const digest = await crypto.subtle.digest('SHA-256', data);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < 8; i++) {
    hex += (bytes[i] as number).toString(16).padStart(2, '0');
  }
  return `sha256:${hex}`;
}

export async function sanitizeAuditArgs(
  rawArgs: unknown,
  hashKey: string,
): Promise<Record<string, string>> {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return {};
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(rawArgs as Record<string, unknown>)) {
    if (val === undefined || val === null) continue;
    if (SAFE_PASSTHROUGH_KEYS.has(key)) {
      out[key] = String(val).slice(0, 80);
    } else if (HASHED_PII_KEYS.has(key)) {
      const normalized = key === 'email' ? String(val).trim().toLowerCase() : String(val).trim();
      out[`${key}Hash`] = await keyedHashPrefix(normalized, hashKey);
    }
  }
  return out;
}

export function emitUnauthTelemetry(req: Request, reason: string): void {
  const url = new URL(req.url);
  console.warn(
    JSON.stringify({
      event: 'internal_mcp_auth_denied',
      method: req.method,
      path: url.pathname,
      reason,
      ua: (req.headers.get('user-agent') ?? '').slice(0, 80),
      at: Date.now(),
    }),
  );
}

export async function recordAuthenticatedToolAudit(opts: {
  tool: string;
  outcome: AuditOutcome;
  durationMs: number;
  requestId: string;
  rawArgs: unknown;
  errorCode?: string;
  convexSiteUrl?: string;
  convexInternalSecret?: string;
  fetchImpl?: FetchLike;
}): Promise<void> {
  const convexSiteUrl = (opts.convexSiteUrl ?? process.env.CONVEX_SITE_URL ?? '').replace(/\/+$/, '');
  const secret = opts.convexInternalSecret ?? process.env.CONVEX_INTERNAL_MCP_SECRET ?? '';
  const hashKey = secret || process.env.INTERNAL_MCP_OWNER_TOKEN || 'wm-internal-mcp';
  const safeArgs = await sanitizeAuditArgs(opts.rawArgs, hashKey);
  const calledAt = Date.now();

  console.log(
    JSON.stringify({
      event: 'internal_mcp_tool_call',
      calledAt,
      requestId: opts.requestId,
      tool: opts.tool,
      outcome: opts.outcome,
      durationMs: Math.round(opts.durationMs),
      safeArgs,
      ...(opts.errorCode ? { errorCode: opts.errorCode } : {}),
    }),
  );

  if (!convexSiteUrl || !secret) return;
  const fetchImpl =
    opts.fetchImpl ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));

  try {
    const res = await fetchImpl(`${convexSiteUrl}/api/internal-mcp-audit`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
        'User-Agent': 'worldmonitor-edge/1.0 (internal-mcp-audit)',
      },
      body: JSON.stringify({
        calledAt,
        tool: opts.tool,
        outcome: opts.outcome,
        durationMs: Math.round(opts.durationMs),
        requestId: opts.requestId,
        safeArgs,
        ...(opts.errorCode ? { errorCode: opts.errorCode } : {}),
      }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) {
      console.warn(
        JSON.stringify({
          event: 'internal_mcp_audit_write_failed',
          requestId: opts.requestId,
          status: res.status,
        }),
      );
    }
  } catch (err) {
    // sentry-coverage-ok best-effort Convex audit write; structured Edge console telemetry above already recorded the call
    console.warn(
      JSON.stringify({
        event: 'internal_mcp_audit_write_failed',
        requestId: opts.requestId,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
}
