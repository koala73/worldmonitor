import {
  PUBLIC_INVESTIGATION_STATUSES,
  SAFE_CLIENT_REQUEST_ID_RE,
  SAFE_INVESTIGATION_ID_RE,
  SAFE_SENSOR_ID_RE,
  SAFE_VOTE_REASON_CODE_RE,
  SENSOR_STATUSES,
} from '../../../shared/investigation-domain-core.js';
import { buildAuthHeaders } from '../auth';
import { RpcValidationError } from '../billing-denial';
import { assertMcpToolFetchOk, fetchMcpDownstream } from '../downstream';
import type { McpAuthContext, McpToolExecutionContext, ToolDef } from '../types';

const PREFERENCE_VARIANTS = ['full', 'tech', 'finance', 'commodity', 'energy', 'happy'] as const;
const ISO2_RE = /^[A-Z]{2}$/;
const PUBLIC_STATUS_SET = new Set<string>(PUBLIC_INVESTIGATION_STATUSES);
const SENSOR_STATUS_SET = new Set<string>(SENSOR_STATUSES);
const VARIANT_SET = new Set<string>(PREFERENCE_VARIANTS);

function requireInvestigationId(raw: unknown, operation: string): string {
  const val = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!SAFE_INVESTIGATION_ID_RE.test(val)) {
    throw new RpcValidationError(operation, [{
      field: 'investigation_id',
      description: 'investigation_id must match ^[a-z0-9][a-z0-9_-]{2,127}$.',
    }]);
  }
  return val;
}

function requireSensorId(raw: unknown, operation: string): string {
  const val = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!SAFE_SENSOR_ID_RE.test(val)) {
    throw new RpcValidationError(operation, [{
      field: 'sensor_id',
      description: 'sensor_id must match ^[a-z0-9][a-z0-9-]{2,47}$.',
    }]);
  }
  return val;
}

function optionalClientRequestId(raw: unknown, operation: string): string {
  if (raw === undefined || raw === null || raw === '') return '';
  const val = typeof raw === 'string' ? raw.trim() : '';
  if (!SAFE_CLIENT_REQUEST_ID_RE.test(val)) {
    throw new RpcValidationError(operation, [{
      field: 'client_request_id',
      description: 'client_request_id must be 1-128 URL-safe characters.',
    }]);
  }
  return val;
}

function optionalReasonCode(raw: unknown, operation: string): string {
  if (raw === undefined || raw === null || raw === '') return '';
  const val = typeof raw === 'string' ? raw.trim() : '';
  if (!SAFE_VOTE_REASON_CODE_RE.test(val)) {
    throw new RpcValidationError(operation, [{
      field: 'reason_code',
      description: 'reason_code must be 1-64 alphanumeric, dash, or underscore characters.',
    }]);
  }
  return val;
}

function optionalLimit(raw: unknown, operation: string, fallback = 25): number {
  if (raw === undefined || raw === null) return fallback;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 100) {
    throw new RpcValidationError(operation, [{
      field: 'limit',
      description: 'limit must be an integer between 1 and 100.',
    }]);
  }
  return n;
}

async function fetchInvestigationGet(
  url: string,
  toolName: string,
  context: McpAuthContext,
  execution: McpToolExecutionContext | undefined,
): Promise<unknown> {
  const auth = await buildAuthHeaders(context, 'GET', url, null);
  const resp = await fetchMcpDownstream(url, {
    method: 'GET',
    headers: { Accept: 'application/json', 'User-Agent': 'worldmonitor-mcp-edge/1.0', ...auth },
    signal: AbortSignal.timeout(10_000),
  }, execution);
  await assertMcpToolFetchOk(resp, {
    tool: toolName,
    operation: new URL(url).pathname.split('/').pop() ?? toolName,
    auth: context,
  });
  return resp.json();
}

async function fetchInvestigationPost(
  url: string,
  bodyObj: Record<string, unknown>,
  toolName: string,
  context: McpAuthContext,
  execution: McpToolExecutionContext | undefined,
): Promise<unknown> {
  const body = JSON.stringify(bodyObj);
  const auth = await buildAuthHeaders(context, 'POST', url, body);
  const resp = await fetchMcpDownstream(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'worldmonitor-mcp-edge/1.0', ...auth },
    body,
    signal: AbortSignal.timeout(10_000),
  }, execution);
  if (resp.status === 404 || resp.status === 409) {
    const parsed = await resp.json().catch(() => null) as { error?: unknown; message?: unknown } | null;
    const rawDetail = typeof parsed?.error === 'string' && parsed.error
      ? parsed.error
      : typeof parsed?.message === 'string' && parsed.message
        ? parsed.message
        : `Investigation action rejected (HTTP ${resp.status}).`;
    throw new RpcValidationError(toolName, [{
      field: 'investigation_id',
      description: rawDetail.slice(0, 240),
    }]);
  }
  if (resp.status === 403) {
    const clone = resp.clone();
    const parsed = await clone.json().catch(() => null) as { error?: unknown; message?: unknown } | null;
    const rawDetail = typeof parsed?.error === 'string' ? parsed.error : typeof parsed?.message === 'string' ? parsed.message : '';
    if (rawDetail.includes('ACCOUNT_DELETION_IN_PROGRESS')) {
      throw new RpcValidationError(toolName, [{
        field: 'investigation_id',
        description: rawDetail.slice(0, 240),
      }]);
    }
  }
  await assertMcpToolFetchOk(resp, {
    tool: toolName,
    operation: new URL(url).pathname.split('/').pop() ?? toolName,
    auth: context,
  });
  return resp.json();
}

const EVIDENCE_ITEM_SCHEMA = {
  type: 'object',
  properties: {
    evidenceId: { type: 'string' },
    kind: { type: 'string' },
    publisherFamily: { type: 'string' },
    value: { type: 'string' },
    unit: { type: 'string' },
    factText: { type: 'string' },
    sourceUrl: { type: 'string' },
    observedAt: { type: 'number' },
    verdict: { type: 'string' },
  },
};

const INVESTIGATION_RECORD_SCHEMA = {
  type: 'object',
  properties: {
    investigationId: { type: 'string' },
    domain: { type: 'string' },
    title: { type: 'string' },
    countryIso2: { type: 'string' },
    region: { type: 'string' },
    thesisSummary: { type: 'string' },
    nullHypothesisSummary: { type: 'string' },
    status: { type: 'string' },
    gateVerdicts: {
      type: 'object',
      properties: {
        gate1Status: { type: 'string' },
        gate2Status: { type: 'string' },
        gate3NoveltyDistance: { type: 'number' },
        gate4TripwireReady: { type: 'boolean' },
        rejectionReason: { type: 'string' },
      },
    },
    evidenceItems: { type: 'array', items: EVIDENCE_ITEM_SCHEMA },
    sensorId: { type: 'string' },
    forecastProbability: { type: 'number' },
    baseRateBaseline: { type: 'number' },
    tripwireDeadline: { type: 'number' },
    tripwireCondition: { type: 'string' },
    retractionReason: { type: 'string' },
    createdAt: { type: 'number' },
    updatedAt: { type: 'number' },
  },
};

const TRIPWIRE_SCHEMA = {
  type: 'object',
  properties: {
    investigationId: { type: 'string' },
    deadlineAt: { type: 'number' },
    condition: { type: 'string' },
    status: { type: 'string' },
    coalesceKey: { type: 'string' },
    deferralCount: { type: 'number' },
    lastCheckedAt: { type: 'number' },
    updatedAt: { type: 'number' },
  },
};

const SENSOR_SUMMARY_SCHEMA = {
  type: 'object',
  properties: {
    sensorId: { type: 'string' },
    sourceDomain: { type: 'string' },
    format: { type: 'string' },
    status: { type: 'string' },
    pollIntervalMin: { type: 'number' },
    consecutiveFailures: { type: 'number' },
    quarantineReason: { type: 'string' },
    lastRunAt: { type: 'number' },
    lastSuccessAt: { type: 'number' },
    lastErrorCode: { type: 'string' },
    updatedAt: { type: 'number' },
  },
};

const VOTE_TALLIES_SCHEMA = {
  type: 'object',
  properties: {
    humanSignal: { type: 'number' },
    humanSlop: { type: 'number' },
    agentSignal: { type: 'number' },
    agentSlop: { type: 'number' },
  },
};

const READ_ONLY_ANN = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const WRITE_ANN = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const CLIENT_REQ_ID_PROP = { type: 'string', description: 'Optional idempotency key (1-128 URL-safe characters).' } as const;
const TRIPWIRE_SUB_OUTPUT = {
  type: 'object',
  properties: {
    investigationId: { type: 'string' },
    subscribed: { type: 'boolean' },
    activeSubscriptionCount: { type: 'number' },
    maxSubscriptions: { type: 'number' },
    idempotent: { type: 'boolean' },
  },
};

function makeTripwireSubTool(subscribed: boolean): ToolDef {
  const name = subscribed ? 'subscribe_investigation_tripwire' : 'unsubscribe_investigation_tripwire';
  return {
    name,
    title: subscribed ? 'Subscribe to Investigation Tripwire' : 'Unsubscribe from Investigation Tripwire',
    description: subscribed
      ? 'Follow threshold-crossing tripwire alerts for an active investigation (up to 25 active subscriptions). Requires OAuth scope mcp:write or a user-bound key.'
      : 'Stop following tripwire alerts for an investigation. Requires OAuth scope mcp:write or a user-bound key.',
    _outputBudgetBytes: 4096,
    _subscriptionOnly: true,
    _requiresWriteScope: true,
    _apiPaths: ['POST /api/investigations/v1/subscribe-investigation-tripwire'],
    inputSchema: {
      type: 'object',
      properties: {
        investigation_id: {
          type: 'string',
          description: subscribed ? 'Active or triggered investigation identifier to follow.' : 'Investigation identifier to unfollow.',
        },
        client_request_id: CLIENT_REQ_ID_PROP,
      },
      required: ['investigation_id'],
    },
    outputSchema: TRIPWIRE_SUB_OUTPUT,
    annotations: WRITE_ANN,
    _validateArgs: (params) => {
      requireInvestigationId(params.investigation_id, name);
      optionalClientRequestId(params.client_request_id, name);
    },
    _execute: async (params, base, context, execution) => {
      const investigationId = requireInvestigationId(params.investigation_id, name);
      const clientRequestId = optionalClientRequestId(params.client_request_id, name);
      const url = `${base}/api/investigations/v1/subscribe-investigation-tripwire`;
      return fetchInvestigationPost(url, { investigationId, subscribed, clientRequestId }, name, context, execution);
    },
  };
}

export const INVESTIGATIONS_TOOLS: ToolDef[] = [
  {
    name: 'list_investigations',
    title: 'List Living Investigations',
    description:
      'List public living investigations with verified evidence claims, two-sided thesis vs. null-hypothesis summaries, forecast probabilities, and falsifiable tripwire deadlines. Filter optionally by lifecycle status, ISO-2 country code, and limit.',
    _outputBudgetBytes: 32768,
    _coverageKeys: ['investigations:index:v1'],
    _apiPaths: ['GET /api/investigations/v1/list-investigations'],
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: [...PUBLIC_INVESTIGATION_STATUSES],
          description: 'Optional public lifecycle status filter (e.g. active, tripwire_triggered, resolved_true).',
        },
        country_code: {
          type: 'string',
          description: 'Optional ISO 3166-1 alpha-2 country code filter (e.g. EG, YE).',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: 'Maximum investigations to return (1-100, default 25).',
        },
      },
      required: [],
    },
    outputSchema: {
      type: 'object',
      properties: {
        investigations: { type: 'array', items: INVESTIGATION_RECORD_SCHEMA },
        fetchedAt: { type: 'number' },
        dataAvailable: { type: 'boolean' },
        unavailable: { type: 'boolean' },
      },
    },
    annotations: READ_ONLY_ANN,
    _validateArgs: (params) => {
      if (params.status !== undefined && params.status !== '') {
        if (typeof params.status !== 'string' || !PUBLIC_STATUS_SET.has(params.status)) {
          throw new RpcValidationError('list_investigations', [{ field: 'status', description: 'Invalid public investigation status.' }]);
        }
      }
      if (params.country_code !== undefined && params.country_code !== '') {
        const cc = typeof params.country_code === 'string' ? params.country_code.trim().toUpperCase() : '';
        if (!ISO2_RE.test(cc)) {
          throw new RpcValidationError('list_investigations', [{ field: 'country_code', description: 'country_code must be a 2-letter ISO-2 code.' }]);
        }
      }
      optionalLimit(params.limit, 'list_investigations');
    },
    _execute: async (params, base, context, execution) => {
      const query = new URLSearchParams();
      if (typeof params.status === 'string' && params.status) query.set('status', params.status);
      if (typeof params.country_code === 'string' && params.country_code.trim()) {
        query.set('countryIso2', params.country_code.trim().toUpperCase());
      }
      query.set('limit', String(optionalLimit(params.limit, 'list_investigations')));
      const url = `${base}/api/investigations/v1/list-investigations?${query}`;
      return fetchInvestigationGet(url, 'list_investigations', context, execution);
    },
  },
  {
    name: 'get_investigation',
    title: 'Get Living Investigation',
    description:
      'Fetch the full public dossier for one living investigation by investigation_id, including thesis and null-hypothesis evidence citations, tripwire state, linked zero-day sensor summary, Brier calibration baseline, and human/agent vote tallies.',
    _outputBudgetBytes: 32768,
    _apiPaths: ['GET /api/investigations/v1/get-investigation'],
    inputSchema: {
      type: 'object',
      properties: {
        investigation_id: {
          type: 'string',
          description: 'Public investigation identifier (3-128 lowercase alphanumeric, dash, or underscore characters).',
        },
      },
      required: ['investigation_id'],
    },
    outputSchema: {
      type: 'object',
      properties: {
        investigation: INVESTIGATION_RECORD_SCHEMA,
        tripwire: TRIPWIRE_SCHEMA,
        sensor: SENSOR_SUMMARY_SCHEMA,
        voteTallies: VOTE_TALLIES_SCHEMA,
        dataAvailable: { type: 'boolean' },
        unavailable: { type: 'boolean' },
      },
    },
    annotations: READ_ONLY_ANN,
    _validateArgs: (params) => {
      requireInvestigationId(params.investigation_id, 'get_investigation');
    },
    _execute: async (params, base, context, execution) => {
      const id = requireInvestigationId(params.investigation_id, 'get_investigation');
      const query = new URLSearchParams({ investigationId: id });
      const url = `${base}/api/investigations/v1/get-investigation?${query}`;
      return fetchInvestigationGet(url, 'get_investigation', context, execution);
    },
  },
  {
    name: 'list_zero_day_sensors',
    title: 'List Zero-Day Sensors',
    description:
      'List sanitized operational health summaries for declarative zero-day sensors, exposing source host domain, format, poll cadence, lifecycle status, and quarantine error codes without raw paths or credentials.',
    _outputBudgetBytes: 16384,
    _apiPaths: ['GET /api/investigations/v1/list-zero-day-sensors'],
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: [...SENSOR_STATUSES],
          description: 'Optional sensor lifecycle status filter.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: 'Maximum sensors to return (1-100, default 25).',
        },
      },
      required: [],
    },
    outputSchema: {
      type: 'object',
      properties: {
        sensors: { type: 'array', items: SENSOR_SUMMARY_SCHEMA },
        fetchedAt: { type: 'number' },
        dataAvailable: { type: 'boolean' },
        unavailable: { type: 'boolean' },
      },
    },
    annotations: READ_ONLY_ANN,
    _validateArgs: (params) => {
      if (params.status !== undefined && params.status !== '') {
        if (typeof params.status !== 'string' || !SENSOR_STATUS_SET.has(params.status)) {
          throw new RpcValidationError('list_zero_day_sensors', [{ field: 'status', description: 'Invalid sensor status.' }]);
        }
      }
      optionalLimit(params.limit, 'list_zero_day_sensors');
    },
    _execute: async (params, base, context, execution) => {
      const query = new URLSearchParams();
      if (typeof params.status === 'string' && params.status) query.set('status', params.status);
      query.set('limit', String(optionalLimit(params.limit, 'list_zero_day_sensors')));
      const url = `${base}/api/investigations/v1/list-zero-day-sensors?${query}`;
      return fetchInvestigationGet(url, 'list_zero_day_sensors', context, execution);
    },
  },
  {
    name: 'get_sensor_health',
    title: 'Get Zero-Day Sensor Health',
    description:
      'Fetch sanitized operational health telemetry for a single declarative zero-day sensor by sensor_id, including host domain, poll interval, failure count, and quarantine reason.',
    _outputBudgetBytes: 8192,
    _apiPaths: ['GET /api/investigations/v1/get-sensor-health'],
    inputSchema: {
      type: 'object',
      properties: {
        sensor_id: {
          type: 'string',
          description: 'Sensor identifier (3-48 lowercase alphanumeric or hyphen characters).',
        },
      },
      required: ['sensor_id'],
    },
    outputSchema: {
      type: 'object',
      properties: {
        sensor: SENSOR_SUMMARY_SCHEMA,
        dataAvailable: { type: 'boolean' },
        unavailable: { type: 'boolean' },
      },
    },
    annotations: READ_ONLY_ANN,
    _validateArgs: (params) => {
      requireSensorId(params.sensor_id, 'get_sensor_health');
    },
    _execute: async (params, base, context, execution) => {
      const id = requireSensorId(params.sensor_id, 'get_sensor_health');
      const query = new URLSearchParams({ sensorId: id });
      const url = `${base}/api/investigations/v1/get-sensor-health?${query}`;
      return fetchInvestigationGet(url, 'get_sensor_health', context, execution);
    },
  },
  {
    name: 'pin_investigation',
    title: 'Pin Living Investigation',
    description:
      'Pin or unpin a public living investigation in the authenticated account workspace. Requires OAuth scope mcp:write or a user-bound key.',
    _outputBudgetBytes: 4096,
    _subscriptionOnly: true,
    _requiresWriteScope: true,
    _apiPaths: ['POST /api/investigations/v1/pin-investigation'],
    inputSchema: {
      type: 'object',
      properties: {
        investigation_id: {
          type: 'string',
          description: 'Public investigation identifier to pin or unpin.',
        },
        pinned: {
          type: 'boolean',
          description: 'True to pin the investigation to the workspace, false to unpin (default true).',
        },
        variant: {
          type: 'string',
          enum: [...PREFERENCE_VARIANTS],
          description: 'Target dashboard variant workspace (default full).',
        },
        client_request_id: CLIENT_REQ_ID_PROP,
      },
      required: ['investigation_id'],
    },
    outputSchema: {
      type: 'object',
      properties: {
        investigationId: { type: 'string' },
        pinned: { type: 'boolean' },
        pinnedInvestigationIds: { type: 'array', items: { type: 'string' } },
        idempotent: { type: 'boolean' },
      },
    },
    annotations: WRITE_ANN,
    _validateArgs: (params) => {
      requireInvestigationId(params.investigation_id, 'pin_investigation');
      if (params.variant !== undefined && (typeof params.variant !== 'string' || !VARIANT_SET.has(params.variant))) {
        throw new RpcValidationError('pin_investigation', [{ field: 'variant', description: 'Invalid dashboard variant.' }]);
      }
      optionalClientRequestId(params.client_request_id, 'pin_investigation');
    },
    _execute: async (params, base, context, execution) => {
      const investigationId = requireInvestigationId(params.investigation_id, 'pin_investigation');
      const pinned = params.pinned !== false;
      const variant = typeof params.variant === 'string' && VARIANT_SET.has(params.variant) ? params.variant : 'full';
      const clientRequestId = optionalClientRequestId(params.client_request_id, 'pin_investigation');
      const url = `${base}/api/investigations/v1/pin-investigation`;
      return fetchInvestigationPost(url, { investigationId, pinned, variant, clientRequestId }, 'pin_investigation', context, execution);
    },
  },
  makeTripwireSubTool(true),
  makeTripwireSubTool(false),
  {
    name: 'vote_investigation',
    title: 'Vote Signal vs. Slop on Investigation',
    description:
      'Submit or update an agent-attributed Signal vs. Slop quality vote for a public living investigation. Stored in investigationVotes separately from human votes and maintainer bug reports. Requires OAuth scope mcp:write or a user-bound key.',
    _outputBudgetBytes: 4096,
    _subscriptionOnly: true,
    _requiresWriteScope: true,
    _apiPaths: ['POST /api/investigations/v1/vote-investigation'],
    inputSchema: {
      type: 'object',
      properties: {
        investigation_id: {
          type: 'string',
          description: 'Public investigation identifier to rate.',
        },
        verdict: {
          type: 'string',
          enum: ['signal', 'slop'],
          description: 'Quality verdict: signal (high-value anomaly) or slop (noise/false positive).',
        },
        reason_code: {
          type: 'string',
          description: 'Optional short reason tag (1-64 alphanumeric, dash, or underscore characters).',
        },
        client_request_id: CLIENT_REQ_ID_PROP,
      },
      required: ['investigation_id', 'verdict'],
    },
    outputSchema: {
      type: 'object',
      properties: {
        investigationId: { type: 'string' },
        verdict: { type: 'string', enum: ['signal', 'slop'] },
        voterKind: { type: 'string', enum: ['human', 'agent'] },
        tallies: VOTE_TALLIES_SCHEMA,
        idempotent: { type: 'boolean' },
      },
    },
    annotations: WRITE_ANN,
    _validateArgs: (params) => {
      requireInvestigationId(params.investigation_id, 'vote_investigation');
      if (params.verdict !== 'signal' && params.verdict !== 'slop') {
        throw new RpcValidationError('vote_investigation', [{ field: 'verdict', description: 'verdict must be "signal" or "slop".' }]);
      }
      optionalReasonCode(params.reason_code, 'vote_investigation');
      optionalClientRequestId(params.client_request_id, 'vote_investigation');
    },
    _execute: async (params, base, context, execution) => {
      const investigationId = requireInvestigationId(params.investigation_id, 'vote_investigation');
      const verdict = params.verdict === 'slop' ? 'slop' : 'signal';
      const reasonCode = optionalReasonCode(params.reason_code, 'vote_investigation');
      const clientRequestId = optionalClientRequestId(params.client_request_id, 'vote_investigation');
      const url = `${base}/api/investigations/v1/vote-investigation`;
      return fetchInvestigationPost(
        url,
        { investigationId, verdict, reasonCode, clientRequestId },
        'vote_investigation',
        context,
        execution,
      );
    },
  },
];
