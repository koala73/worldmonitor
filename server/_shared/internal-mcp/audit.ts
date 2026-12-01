/**
 * Audit logging for `/api/internal/mcp`:
 * - Unauthenticated 401 attempts emit Edge structured console telemetry ONLY
 *   (zero Convex writes, preventing unauthenticated storage/write DoS).
 * - Authenticated `tools/call` requests emit Edge telemetry AND write a
 *   zero-PII row to Convex `internalMcpAuditLogs` (hashing `email`, `userId`,
 *   and `query` with a keyed SHA-256 prefix and recording only allowlisted arg
 *   keys).
 */
import {
  CLOSED_METRIC_ENUM,
  EXPERIMENT_CADENCE_ENUM,
  EXPERIMENT_STATUS_ENUM,
  INTERNAL_MCP_TOOL_MAP,
  RESEND_RECIPIENT_FILTER_ENUM,
  SENTRY_STATS_PERIOD_ENUM,
  SENTRY_STATUS_ENUM,
} from './tools';

export type AuditOutcome = 'ok' | 'invalid_args' | 'error' | 'rate_limited';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export const UNKNOWN_AUDIT_TOOL = '__unknown__';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIGITS_RE = /^[0-9]{1,20}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PERIOD_RE = /^\d{4}-\d{2}-\d{2}$|^\d{4}-W\d{2}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

const SAFE_STATUS_VALUES = new Set<string>([...EXPERIMENT_STATUS_ENUM, ...SENTRY_STATUS_ENUM]);
const SAFE_CADENCE_VALUES = new Set<string>(EXPERIMENT_CADENCE_ENUM);
const SAFE_RECIPIENT_FILTERS = new Set<string>(RESEND_RECIPIENT_FILTER_ENUM);
const SAFE_STATS_PERIODS = new Set<string>(SENTRY_STATS_PERIOD_ENUM);
const SAFE_METRICS = new Set<string>(CLOSED_METRIC_ENUM);

const SAFE_KEY_VALIDATORS: Record<string, (val: unknown) => boolean> = {
  status: (v) => typeof v === 'string' && SAFE_STATUS_VALUES.has(v),
  cadence: (v) => typeof v === 'string' && SAFE_CADENCE_VALUES.has(v),
  experimentId: (v) => typeof v === 'string' && SLUG_RE.test(v),
  period: (v) => typeof v === 'string' && PERIOD_RE.test(v),
  date: (v) => typeof v === 'string' && ISO_DATE_RE.test(v),
  includeHtml: (v) => typeof v === 'boolean',
  metric: (v) => typeof v === 'string' && SAFE_METRICS.has(v),
  startDate: (v) => typeof v === 'string' && ISO_DATE_RE.test(v),
  endDate: (v) => typeof v === 'string' && ISO_DATE_RE.test(v),
  snapshotDate: (v) => typeof v === 'string' && ISO_DATE_RE.test(v),
  statsPeriod: (v) => typeof v === 'string' && SAFE_STATS_PERIODS.has(v),
  limit: (v) => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 100,
  issueId: (v) => typeof v === 'string' && DIGITS_RE.test(v),
  includeHealthy: (v) => typeof v === 'boolean',
  emailId: (v) => typeof v === 'string' && UUID_RE.test(v),
  recipientFilter: (v) => typeof v === 'string' && SAFE_RECIPIENT_FILTERS.has(v),
};

const HASHED_PII_KEYS = new Set(['email', 'userId', 'query', 'subjectContains', 'domain']);

function toSafeAuditScalar(val: unknown): string {
  if (typeof val === 'string') return val;
  if (typeof val === 'number' || typeof val === 'boolean' || typeof val === 'bigint') return String(val);
  if (Array.isArray(val)) return '[array]';
  return '[object]';
}

export function sanitizeAuditToolName(tool: string): string {
  return INTERNAL_MCP_TOOL_MAP.has(tool) ? tool : UNKNOWN_AUDIT_TOOL;
}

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
  options: { argsValidated?: boolean } = {},
): Promise<Record<string, string>> {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return {};
  const argsValidated = options.argsValidated !== false;
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(rawArgs as Record<string, unknown>)) {
    if (val === undefined || val === null) continue;
    const validator = Object.prototype.hasOwnProperty.call(SAFE_KEY_VALIDATORS, key)
      ? SAFE_KEY_VALIDATORS[key]
      : undefined;
    if (validator) {
      if (argsValidated && validator(val)) {
        out[key] = toSafeAuditScalar(val).slice(0, 80);
      } else {
        // Rejected or non-conforming values (e.g. an email mistakenly passed in `emailId`)
        // are NEVER persisted verbatim in the zero-PII audit log.
        out[`${key}Hash`] = await keyedHashPrefix(toSafeAuditScalar(val).trim().toLowerCase(), hashKey);
      }
    } else if (HASHED_PII_KEYS.has(key)) {
      const scalar = toSafeAuditScalar(val);
      const normalized = key === 'email' ? scalar.trim().toLowerCase() : scalar.trim();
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
  argsValidated?: boolean;
  errorCode?: string;
  convexSiteUrl?: string;
  convexInternalSecret?: string;
  fetchImpl?: FetchLike;
}): Promise<void> {
  const convexSiteUrl = (opts.convexSiteUrl ?? process.env.CONVEX_SITE_URL ?? '').replace(/\/+$/, '');
  const secret = opts.convexInternalSecret ?? process.env.CONVEX_INTERNAL_MCP_SECRET ?? '';
  const hashKey = secret || process.env.INTERNAL_MCP_OWNER_TOKEN || 'wm-internal-mcp';
  const safeTool = sanitizeAuditToolName(opts.tool);
  const argsValidated = opts.argsValidated ?? opts.outcome !== 'invalid_args';
  const safeArgs = await sanitizeAuditArgs(opts.rawArgs, hashKey, { argsValidated });
  const calledAt = Date.now();

  console.log(
    JSON.stringify({
      event: 'internal_mcp_tool_call',
      calledAt,
      requestId: opts.requestId,
      tool: safeTool,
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
        tool: safeTool,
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
