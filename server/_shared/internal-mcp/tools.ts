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
      'List all registered experiment and acceptance-check readout specs with their hypothesis, thresholds, linked GitHub issue, cadence, lifecycle status, and latest evaluation verdict.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: { type: 'string', enum: ['active', 'final', 'all'] },
        cadence: { type: 'string', enum: ['daily', 'weekly', 'all'] },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'get_readout',
    description:
      'Fetch the stored evaluation (verdict, phase, next action, cause, primary metric, guardrails, detail slots, and snapshot) for one registered experimentId and optional period (YYYY-MM-DD or YYYY-Www).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['experimentId'],
      properties: {
        experimentId: { type: 'string', pattern: EXPERIMENT_ID_PATTERN },
        period: { type: 'string', pattern: PERIOD_PATTERN },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'get_digest',
    description:
      'Fetch the exact delivered daily readout digest (subject, Needs You items, Active Specs rows, Final Readouts, plain-text email body, Resend ID, and optional HTML) for a UTC date (YYYY-MM-DD) or the latest sent digest.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        date: { type: 'string', pattern: ISO_DATE_PATTERN },
        includeHtml: { type: 'boolean' },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'query_metric',
    description:
      'Run a bounded, read-only query against one of the five closed metric adapters (umami_daily_events, clerk_daily_signups, redis_score_log_window, preclassifier_audit_days, seo_weekly_snapshots). Max span: 7d for live Umami/Clerk, 31d for Redis/snapshots.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['metric'],
      properties: {
        metric: {
          type: 'string',
          enum: [
            'umami_daily_events',
            'clerk_daily_signups',
            'redis_score_log_window',
            'preclassifier_audit_days',
            'seo_weekly_snapshots',
          ],
        },
        startDate: { type: 'string', pattern: ISO_DATE_PATTERN },
        endDate: { type: 'string', pattern: ISO_DATE_PATTERN },
        snapshotDate: { type: 'string', pattern: ISO_DATE_PATTERN },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'get_entitlements',
    description:
      'Read allowlisted account entitlements, active/cancelled subscriptions (excluding raw billing payloads), digest trial, enterprise seat membership, and email suppression state by Clerk userId or email.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        userId: { type: 'string', minLength: 1, maxLength: 128 },
        email: { type: 'string', minLength: 3, maxLength: 320 },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'list_sentry_issues',
    description:
      'List recent Sentry issues for WorldMonitor or inspect one issue by numeric issueId (including latest PII-scrubbed event summary).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', maxLength: 200 },
        statsPeriod: { type: 'string', enum: ['', '24h', '14d'] },
        status: { type: 'string', enum: ['unresolved', 'resolved', 'ignored'] },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
        issueId: { type: 'string', pattern: SENTRY_ISSUE_ID_PATTERN },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'get_seed_health',
    description:
      'Inspect /api/health seed freshness verdict from Redis (with :last-known fallback) plus raw seed-meta:readout:digest status.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        domain: { type: 'string', maxLength: 80 },
        includeHealthy: { type: 'boolean' },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'list_resend_emails',
    description:
      'List recent Resend email deliveries or inspect one email by UUID. Non-owner recipient addresses are redacted to domain-only in list views; HTML/text bodies are returned only when every recipient is on the owner/test allowlist.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 50 },
        emailId: { type: 'string', format: 'uuid' },
        subjectContains: { type: 'string', maxLength: 120 },
        recipientFilter: { type: 'string', enum: ['owner', 'all'] },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
];

export const INTERNAL_MCP_TOOL_MAP = new Map<string, InternalMcpToolDef>(
  INTERNAL_MCP_TOOLS.map((t) => [t.name, t]),
);
