import type { JsonSchema } from '../json-schema-validate';

export interface InternalMcpToolDef {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  annotations: {
    readOnlyHint: true;
    destructiveHint: false;
    idempotentHint: true;
    openWorldHint: false;
  };
}

const ISO_DATE_PATTERN = '^\\d{4}-\\d{2}-\\d{2}$';
const EXPERIMENT_ID_PATTERN = '^[a-z0-9][a-z0-9_-]{0,63}$';
const PERIOD_PATTERN = '^[0-9]{4}-(?:\\d{2}-\\d{2}|W\\d{2})$';
const SENTRY_ISSUE_ID_PATTERN = '^[0-9]{1,20}$';

export const EXPERIMENT_STATUS_ENUM = ['active', 'final', 'all'] as const;
export const EXPERIMENT_CADENCE_ENUM = ['daily', 'weekly', 'all'] as const;
export const CLOSED_METRIC_ENUM = [
  'umami_daily_events',
  'clerk_daily_signups',
  'redis_score_log_window',
  'preclassifier_audit_days',
  'seo_weekly_snapshots',
  'investigations_shadow_status',
  'pro_checkout_funnel',
  'checkout_availability',
  'analyst_usage_window',
  'live_video_failures',
] as const;
export const SENTRY_STATUS_ENUM = ['unresolved', 'resolved', 'ignored'] as const;
export const SENTRY_STATS_PERIOD_ENUM = ['', '24h', '14d'] as const;
export const RESEND_RECIPIENT_FILTER_ENUM = ['owner', 'all'] as const;

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true as const,
  destructiveHint: false as const,
  idempotentHint: true as const,
  openWorldHint: false as const,
};

export const INTERNAL_MCP_TOOLS: readonly InternalMcpToolDef[] = [
  {
    name: 'list_experiments',
    description:
      'List all registered experiment and acceptance-check readout specs with their hypothesis, thresholds, linked GitHub issue, cadence, readout/upstream schedule, lifecycle status, and latest evaluation verdict.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: {
          type: 'string',
          enum: [...EXPERIMENT_STATUS_ENUM],
          description: 'Filter by lifecycle state: active, final (retired after final digest), or all (default: all).',
        },
        cadence: {
          type: 'string',
          enum: [...EXPERIMENT_CADENCE_ENUM],
          description: 'Filter by evaluation cadence: daily, weekly, or all (default: all).',
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'get_readout',
    description:
      'Fetch the stored evaluation (verdict, phase, next action, cause, primary metric, guardrails, detail slots, and snapshot) for one registered experimentId and optional period.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['experimentId'],
      properties: {
        experimentId: {
          type: 'string',
          pattern: EXPERIMENT_ID_PATTERN,
          description: 'Registered experiment spec ID from list_experiments (e.g. alert-preclassifier-loss, sign-up-escape).',
        },
        period: {
          type: 'string',
          pattern: PERIOD_PATTERN,
          description: 'Optional period key (YYYY-MM-DD for daily specs, YYYY-Www for weekly specs). Omit for the latest stored evaluation.',
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'get_digest',
    description:
      'Fetch the exact delivered daily readout digest (subject, Needs You items, Active Specs rows, Final Readouts, plain-text email body, Resend ID, and optional HTML) for a UTC date or the latest sent digest.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        date: {
          type: 'string',
          pattern: ISO_DATE_PATTERN,
          description: 'UTC date (YYYY-MM-DD). Omit to fetch the latest delivered digest.',
        },
        includeHtml: {
          type: 'boolean',
          description: 'Include the rendered HTML email body alongside plain text (default: false).',
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'query_metric',
    description:
      'Run a bounded, read-only query against one of the ten closed metric adapters. Requires startDate and endDate (rejecting snapshotDate) for umami_daily_events (max 7d), clerk_daily_signups (max 7d), redis_score_log_window (max 7d retention), preclassifier_audit_days (max 16d retention), pro_checkout_funnel (max 7d, #11507), checkout_availability (max 7d), analyst_usage_window (max 7d, #11508), and live_video_failures (max 7d, #10455). Use optional snapshotDate (rejecting startDate/endDate) for seo_weekly_snapshots. Omit all date arguments for investigations_shadow_status (#11556 live shadow tables + Redis SLA).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['metric'],
      properties: {
        metric: {
          type: 'string',
          enum: [...CLOSED_METRIC_ENUM],
          description: 'Closed metric adapter ID to query.',
        },
        startDate: {
          type: 'string',
          pattern: ISO_DATE_PATTERN,
          description: 'Inclusive UTC start date (YYYY-MM-DD). Required for range metrics; omit for seo_weekly_snapshots and investigations_shadow_status.',
        },
        endDate: {
          type: 'string',
          pattern: ISO_DATE_PATTERN,
          description: 'Inclusive UTC end date (YYYY-MM-DD, on or after startDate). Required for range metrics; omit for seo_weekly_snapshots and investigations_shadow_status.',
        },
        snapshotDate: {
          type: 'string',
          pattern: ISO_DATE_PATTERN,
          description: 'Optional Tuesday snapshot date (YYYY-MM-DD) for seo_weekly_snapshots only; defaults to the latest Tuesday.',
        },
      },
      oneOf: [
        {
          properties: {
            metric: {
              enum: [
                'umami_daily_events',
                'clerk_daily_signups',
                'redis_score_log_window',
                'preclassifier_audit_days',
                'pro_checkout_funnel',
                'checkout_availability',
                'analyst_usage_window',
                'live_video_failures',
              ],
            },
          },
          required: ['metric', 'startDate', 'endDate'],
        },
        {
          properties: { metric: { const: 'seo_weekly_snapshots' } },
          required: ['metric'],
        },
        {
          properties: { metric: { const: 'investigations_shadow_status' } },
          required: ['metric'],
        },
      ],
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'get_entitlements',
    description:
      'Read allowlisted account entitlements, active/cancelled subscriptions (excluding raw billing payloads), digest trial, enterprise seat membership (including pending email invites), and email suppression state. Provide at least one of userId or email.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        userId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description: 'Clerk user ID (e.g. user_...). Provide userId, email, or both.',
        },
        email: {
          type: 'string',
          minLength: 3,
          maxLength: 320,
          description: 'Account email address (case-insensitive). Provide userId, email, or both.',
        },
      },
      anyOf: [{ required: ['userId'] }, { required: ['email'] }],
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'list_sentry_issues',
    description:
      'List recent Sentry issues for WorldMonitor (list mode) or inspect a single issue plus its latest PII-scrubbed event when issueId is supplied (detail mode; ignores list filters, though any supplied filter must still satisfy schema types/bounds).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: {
          type: 'string',
          maxLength: 200,
          description: 'Optional Sentry search query appended to is:<status> (list mode only).',
        },
        statsPeriod: {
          type: 'string',
          enum: [...SENTRY_STATS_PERIOD_ENUM],
          description: 'Time window for issue counts: "24h", "14d" (default), or "" for all-time (list mode only).',
        },
        status: {
          type: 'string',
          enum: [...SENTRY_STATUS_ENUM],
          description: 'Issue status filter: unresolved (default), resolved, or ignored (list mode only).',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: 'Maximum issues to return, 1–50 (default: 25, list mode only).',
        },
        issueId: {
          type: 'string',
          pattern: SENTRY_ISSUE_ID_PATTERN,
          description: 'Numeric Sentry issue ID for single-issue detail mode (ignores query/statsPeriod/status/limit).',
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'get_seed_health',
    description:
      'Inspect /api/health seed freshness verdict from Redis (with :last-known fallback) plus seed-meta:readout:digest status. By default only unhealthy/degraded checks are returned in `checks` (healthy OK/EMPTY_ON_DEMAND checks are omitted and counted in `omittedHealthyCount`); pass includeHealthy: true to return all checks.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        domain: {
          type: 'string',
          maxLength: 80,
          description: 'Optional case-insensitive substring filter on health check names.',
        },
        includeHealthy: {
          type: 'boolean',
          description: 'Include healthy (OK / EMPTY_ON_DEMAND) checks in `checks` (default: false, returning only degraded/broken checks).',
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'list_resend_emails',
    description:
      'List recent Resend email deliveries (list mode, defaulting to recipientFilter="owner" so only owner/test allowlist emails appear unless recipientFilter="all" is passed) or inspect one email by UUID (detail mode; ignores list filters, though any supplied filter must still satisfy schema types/bounds). Non-owner addresses are redacted to domain-only; HTML/text bodies are returned only when every recipient is on the owner/test allowlist.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: 'Maximum matching emails to return, 1–50 (default: 25, list mode only).',
        },
        emailId: {
          type: 'string',
          format: 'uuid',
          description: 'Resend email UUID for single-email detail mode (ignores limit/subjectContains/recipientFilter).',
        },
        subjectContains: {
          type: 'string',
          maxLength: 120,
          description:
            'Optional case-insensitive substring filter on email subject (list mode only; scans at most 5 recent pages and sets truncated: true if more pages remain).',
        },
        recipientFilter: {
          type: 'string',
          enum: [...RESEND_RECIPIENT_FILTER_ENUM],
          description: 'Filter list results to "owner" (default — owner/test allowlist deliveries only) or "all" (includes redacted non-owner deliveries).',
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
];

export const INTERNAL_MCP_TOOL_MAP = new Map<string, InternalMcpToolDef>(
  INTERNAL_MCP_TOOLS.map((t) => [t.name, t]),
);
