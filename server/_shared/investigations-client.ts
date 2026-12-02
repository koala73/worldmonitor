import type {
  InvestigationEvidenceItem,
  InvestigationGateVerdicts,
  InvestigationRecord,
  InvestigationTripwireSummary,
  InvestigationVoteTallies,
  ServerContext,
} from '../../src/generated/server/worldmonitor/investigations/v1/service_server';
import { ApiError, ValidationError } from '../../src/generated/server/worldmonitor/investigations/v1/service_server';
import { attachApiErrorHttpResponseMetadata } from '../error-mapper';
import { isRecord } from './cache-contract';
import { runRedisPipeline, runRedisTransaction } from './redis';
import {
  INTERNAL_MCP_VERIFIED_HEADER,
  TRUSTED_USER_ID_HEADER,
  getInternalMcpVerifiedNonce,
} from './mcp-internal-hmac';
import { isPreferenceVariant } from '../../shared/cloud-preferences-contract';
import {
  INVESTIGATION_STATUSES,
  PUBLIC_INVESTIGATION_STATUSES,
  SAFE_CLIENT_REQUEST_ID_RE,
  SAFE_INVESTIGATION_ID_RE,
  SAFE_SENSOR_ID_RE,
  SAFE_VOTE_REASON_CODE_RE,
  SENSOR_STATUSES,
  isPublicInvestigationRecord,
  isPublicInvestigationStatus,
  projectSensorSummary,
} from '../../shared/investigation-domain';

export {
  projectSensorSummary,
  isPublicInvestigationRecord,
  isPublicInvestigationStatus,
  SAFE_INVESTIGATION_ID_RE,
  SAFE_SENSOR_ID_RE,
};

export const INVESTIGATIONS_INDEX_KEY = 'investigations:index:v1';
export const INVESTIGATIONS_DETAIL_KEY_PREFIX = 'investigations:detail:v1:';
// v2 is a sorted set scored by the Convex tally revision (v1 was a plain
// string). The new name keeps rollout-era v1 SETs from colliding with ZADD.
export const INVESTIGATIONS_TALLIES_KEY_PREFIX = 'investigations:tallies:v2:';
export const INVESTIGATIONS_TALLIES_TTL_SECONDS = 900;
export const INVESTIGATIONS_SENSORS_KEY = 'investigations:sensors:v1';
export const INVESTIGATIONS_SENSOR_KEY_PREFIX = 'investigations:sensor:v1:';
export const VOTER_KIND_HEADER = 'x-worldmonitor-voter-kind';

const CONVEX_INTERNAL_QUERY_PATH = '/api/internal-investigations-query';
const CONVEX_INVESTIGATIONS_ACTION_PATH = '/relay/investigations/action';
const CONVEX_TIMEOUT_MS = 5_000;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

const ISO2_RE = /^[A-Z]{2}$/;
const PUBLIC_STATUS_SET = new Set<string>(PUBLIC_INVESTIGATION_STATUSES);
const INVESTIGATION_STATUS_SET = new Set<string>(INVESTIGATION_STATUSES);
const SENSOR_STATUS_SET = new Set<string>(SENSOR_STATUSES);

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asFiniteNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function sanitizeHttpsLink(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) return '';
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') {
      return '';
    }
    return parsed.toString();
  } catch {
    return '';
  }
}

export function clampListLimit(limit: number | undefined): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) {
    return DEFAULT_LIMIT;
  }
  return Math.min(Math.trunc(limit), MAX_LIMIT);
}

export function assertValidInvestigationId(investigationId: unknown): string {
  if (typeof investigationId !== 'string' || !SAFE_INVESTIGATION_ID_RE.test(investigationId)) {
    throw new ValidationError([
      { field: 'investigationId', description: 'Invalid investigationId' },
    ]);
  }
  return investigationId;
}

export function assertValidSensorId(sensorId: unknown): string {
  if (typeof sensorId !== 'string' || !SAFE_SENSOR_ID_RE.test(sensorId)) {
    throw new ValidationError([
      { field: 'sensorId', description: 'Invalid sensorId' },
    ]);
  }
  return sensorId;
}

function normalizeEnumFilter(
  value: unknown,
  allowed: Set<string>,
  field: string,
  description: string,
): string {
  if (typeof value !== 'string' || value === '') return '';
  if (!allowed.has(value)) {
    throw new ValidationError([{ field, description }]);
  }
  return value;
}

export function normalizePublicInvestigationStatusFilter(status: unknown): string {
  const validated = normalizeEnumFilter(
    status,
    INVESTIGATION_STATUS_SET,
    'status',
    'Invalid investigation status filter',
  );
  if (!validated) return '';
  return PUBLIC_STATUS_SET.has(validated) ? validated : '__non_public__';
}

export function normalizeSensorStatusFilter(status: unknown): string {
  return normalizeEnumFilter(
    status,
    SENSOR_STATUS_SET,
    'status',
    'Invalid sensor status filter',
  );
}

export function normalizeCountryIso2Filter(countryIso2: unknown): string {
  if (typeof countryIso2 !== 'string' || countryIso2 === '') return '';
  const upper = countryIso2.trim().toUpperCase();
  if (!ISO2_RE.test(upper)) {
    throw new ValidationError([
      { field: 'countryIso2', description: 'Invalid countryIso2 filter' },
    ]);
  }
  return upper;
}

export function projectGateVerdicts(raw: unknown): InvestigationGateVerdicts | undefined {
  if (!isRecord(raw)) return undefined;
  return {
    gate1Status: asString(raw.gate1Status),
    gate2Status: asString(raw.gate2Status),
    gate3NoveltyDistance: asFiniteNumber(raw.gate3NoveltyDistance),
    gate4TripwireReady: raw.gate4TripwireReady === true,
    rejectionReason: asString(raw.rejectionReason),
  };
}

export function projectEvidenceItems(raw: unknown): InvestigationEvidenceItem[] {
  if (!Array.isArray(raw)) return [];
  const items: InvestigationEvidenceItem[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    items.push({
      evidenceId: asString(entry.evidenceId),
      kind: asString(entry.kind),
      publisherFamily: asString(entry.publisherFamily),
      value: asString(entry.value),
      unit: asString(entry.unit),
      factText: asString(entry.factText),
      sourceUrl: sanitizeHttpsLink(entry.sourceUrl),
      observedAt: asFiniteNumber(entry.observedAt),
      verdict: asString(entry.verdict),
    });
  }
  return items;
}

export function projectPublicInvestigationRecord(raw: unknown): InvestigationRecord | undefined {
  if (!isRecord(raw) || !isPublicInvestigationRecord(raw)) return undefined;
  const investigationId = asString(raw.investigationId);
  const status = asString(raw.status);
  if (!investigationId) return undefined;
  return {
    investigationId,
    domain: asString(raw.domain),
    title: asString(raw.title),
    countryIso2: asString(raw.countryIso2),
    region: asString(raw.region),
    thesisSummary: asString(raw.thesisSummary),
    nullHypothesisSummary: asString(raw.nullHypothesisSummary),
    status,
    gateVerdicts: projectGateVerdicts(raw.gateVerdicts),
    evidenceItems: projectEvidenceItems(raw.evidenceItems),
    sensorId: asString(raw.sensorId),
    forecastProbability: asFiniteNumber(raw.forecastProbability),
    baseRateBaseline: asFiniteNumber(raw.baseRateBaseline),
    tripwireDeadline: asFiniteNumber(raw.tripwireDeadline),
    tripwireCondition: asString(raw.tripwireCondition),
    retractionReason: asString(raw.retractionReason),
    createdAt: asFiniteNumber(raw.createdAt),
    updatedAt: asFiniteNumber(raw.updatedAt),
  };
}

export function projectTripwireSummary(raw: unknown): InvestigationTripwireSummary | undefined {
  if (!isRecord(raw)) return undefined;
  const investigationId = asString(raw.investigationId);
  if (!investigationId) return undefined;
  return {
    investigationId,
    deadlineAt: asFiniteNumber(raw.deadlineAt),
    condition: asString(raw.condition),
    status: asString(raw.status),
    coalesceKey: asString(raw.coalesceKey),
    deferralCount: Math.trunc(asFiniteNumber(raw.deferralCount)),
    lastCheckedAt: asFiniteNumber(raw.lastCheckedAt),
    updatedAt: asFiniteNumber(raw.updatedAt),
  };
}

export function collectBounded<T>(
  rawList: unknown,
  limit: number,
  projectAndFilter: (raw: unknown) => T | undefined,
): T[] {
  if (!Array.isArray(rawList) || limit <= 0) return [];
  const items: T[] = [];
  for (const rawItem of rawList) {
    const item = projectAndFilter(rawItem);
    if (!item) continue;
    items.push(item);
    if (items.length >= limit) break;
  }
  return items;
}

export function projectVoteTallies(raw: unknown): InvestigationVoteTallies | undefined {
  if (!isRecord(raw)) return undefined;
  return {
    humanSignal: Math.max(0, Math.trunc(asFiniteNumber(raw.humanSignal))),
    humanSlop: Math.max(0, Math.trunc(asFiniteNumber(raw.humanSlop))),
    agentSignal: Math.max(0, Math.trunc(asFiniteNumber(raw.agentSignal))),
    agentSlop: Math.max(0, Math.trunc(asFiniteNumber(raw.agentSlop))),
  };
}

/**
 * Convex bumps `voteTallies.revision` on every stored tally change. Tallies
 * without a positive integer revision (rows written before the counter
 * existed, or a Convex deploy that lags this one) are not cacheable: equal
 * scores would make the trim keep an arbitrary member.
 */
export function readVoteTalliesRevision(raw: unknown): number | undefined {
  if (!isRecord(raw)) return undefined;
  const revision = raw.revision;
  return typeof revision === 'number' && Number.isSafeInteger(revision) && revision > 0
    ? revision
    : undefined;
}

export interface RevisionedVoteTallies {
  tallies: InvestigationVoteTallies;
  revision: number;
}

export function projectRevisionedVoteTallies(raw: unknown): RevisionedVoteTallies | undefined {
  const revision = readVoteTalliesRevision(raw);
  const tallies = projectVoteTallies(raw);
  return revision !== undefined && tallies ? { tallies, revision } : undefined;
}

/** The higher-revision tallies of two candidates; unrevisioned ones lose. */
export function newerVoteTallies(
  a: RevisionedVoteTallies | undefined,
  b: RevisionedVoteTallies | undefined,
): RevisionedVoteTallies | undefined {
  if (!a) return b;
  if (!b) return a;
  return b.revision > a.revision ? b : a;
}

/**
 * Vote responses and read-side fills can reach Redis out of order. Each
 * writer adds its tallies scored by revision and trims all but the highest
 * score in one transaction, so a late, older write is discarded instead of
 * replacing newer totals. No Lua: some Redis endpoints reject EVAL.
 */
export async function cacheVoteTallies(investigationId: string, raw: unknown): Promise<void> {
  const entry = projectRevisionedVoteTallies(raw);
  if (!entry) return;
  const key = `${INVESTIGATIONS_TALLIES_KEY_PREFIX}${investigationId}`;
  await runRedisTransaction([
    ['ZADD', key, entry.revision, JSON.stringify({ ...entry.tallies, revision: entry.revision })],
    ['ZREMRANGEBYRANK', key, 0, -2],
    ['EXPIRE', key, INVESTIGATIONS_TALLIES_TTL_SECONDS],
  ]);
}

export async function readCachedVoteTallies(investigationId: string): Promise<RevisionedVoteTallies | undefined> {
  const [res] = await runRedisPipeline([
    ['ZRANGE', `${INVESTIGATIONS_TALLIES_KEY_PREFIX}${investigationId}`, -1, -1],
  ]);
  const member = Array.isArray(res?.result) ? res.result[0] : undefined;
  if (typeof member !== 'string') return undefined;
  try {
    return projectRevisionedVoteTallies(JSON.parse(member));
  } catch {
    return undefined;
  }
}

export function requireTrustedUserId(ctx: ServerContext): string {
  const userId = ctx.request.headers.get(TRUSTED_USER_ID_HEADER)?.trim();
  if (!userId) {
    throw new ApiError(401, 'Sign in to manage investigations', 'UNAUTHENTICATED');
  }
  return userId;
}

export function isVerifiedInternalMcpRequest(request: Request): boolean {
  const header = request.headers.get(INTERNAL_MCP_VERIFIED_HEADER);
  if (!header) return false;
  const expected = getInternalMcpVerifiedNonce();
  if (header.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < header.length; i += 1) {
    diff |= header.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

export function normalizeOptionalClientRequestId(raw: unknown): string {
  if (typeof raw !== 'string' || raw.trim() === '') return '';
  const trimmed = raw.trim();
  if (!SAFE_CLIENT_REQUEST_ID_RE.test(trimmed)) {
    throw new ValidationError([
      { field: 'clientRequestId', description: 'Invalid clientRequestId' },
    ]);
  }
  return trimmed;
}

export function normalizeOptionalReasonCode(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  const trimmed = raw.trim();
  if (!SAFE_VOTE_REASON_CODE_RE.test(trimmed)) {
    throw new ValidationError([
      { field: 'reasonCode', description: 'Invalid reasonCode' },
    ]);
  }
  return trimmed;
}

export function normalizePreferenceVariant(raw: unknown): string {
  if (typeof raw !== 'string' || raw.trim() === '') return 'full';
  const trimmed = raw.trim();
  if (!isPreferenceVariant(trimmed)) {
    throw new ValidationError([
      { field: 'variant', description: 'Invalid variant' },
    ]);
  }
  return trimmed;
}

export type ConvexActionResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; status: number; error: string; message: string };

export async function callConvexInvestigationAction(
  body: Record<string, unknown>,
): Promise<ConvexActionResult> {
  const siteUrl = process.env.CONVEX_SITE_URL ?? '';
  const relaySecret = process.env.CONVEX_TENANT_RELAY_SECRET ?? '';
  if (!siteUrl || !relaySecret) {
    return {
      ok: false,
      status: 503,
      error: 'SERVICE_UNAVAILABLE',
      message: 'Investigation actions backend is not configured',
    };
  }

  try {
    const endpoint = new URL(CONVEX_INVESTIGATIONS_ACTION_PATH, siteUrl).toString();
    const fetchFn = (...args: Parameters<typeof globalThis.fetch>) => globalThis.fetch(...args);
    const resp = await fetchFn(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${relaySecret}`,
        'User-Agent': 'WorldMonitor-API/1.0 (+https://www.worldmonitor.app)',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(CONVEX_TIMEOUT_MS),
    });
    const json: unknown = await resp.json().catch(() => null);
    const data = isRecord(json) ? json : {};
    if (!resp.ok) {
      const code = typeof data.error === 'string' && data.error ? data.error : 'ACTION_FAILED';
      const msg = typeof data.message === 'string' && data.message ? data.message : code;
      return {
        ok: false,
        status: resp.status,
        error: code,
        message: `${code}: ${msg}`,
      };
    }
    return { ok: true, data };
  } catch {
    return {
      ok: false,
      status: 503,
      error: 'UPSTREAM_UNAVAILABLE',
      message: 'Investigation actions backend unavailable',
    };
  }
}

/**
 * Map a failed Convex investigation action result onto the right HTTP / MCP
 * error class:
 *   - 400 domain/input rejections throw ValidationError naming the snake_case
 *     MCP argument so both REST and MCP map them to actionable 400 / -32602
 *     errors rather than -32603 Internal error.
 *   - 403 / 404 / 409 domain refusals opt into the public `{ error }` REST
 *     envelope matching OpenAPI so downstream callers can distinguish them.
 *   - 5xx stays a plain ApiError (masked as generic 5xx by error-mapper).
 */
export function throwInvestigationActionError(
  result: { status: number; error: string; message: string },
  field = 'investigation_id',
): never {
  if (result.status === 400) {
    throw new ValidationError([
      { field, description: result.message || result.error },
    ]);
  }
  const err = new ApiError(result.status, result.message, result.error);
  if (result.status === 403 || result.status === 404 || result.status === 409) {
    attachApiErrorHttpResponseMetadata(err, { envelope: 'error' });
  }
  throw err;
}

export async function queryConvexInvestigations(
  body: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
  const siteUrl = process.env.CONVEX_SITE_URL ?? '';
  const sharedSecret = process.env.CONVEX_SERVER_SHARED_SECRET ?? '';
  if (!siteUrl || !sharedSecret) return null;

  try {
    const endpoint = new URL(CONVEX_INTERNAL_QUERY_PATH, siteUrl).toString();
    const fetchFn = (...args: Parameters<typeof globalThis.fetch>) => globalThis.fetch(...args);
    const resp = await fetchFn(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-convex-shared-secret': sharedSecret,
        'User-Agent': 'WorldMonitor-API/1.0 (+https://www.worldmonitor.app)',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(CONVEX_TIMEOUT_MS),
    });
    if (!resp.ok) return null;
    const json: unknown = await resp.json();
    return isRecord(json) ? json : null;
  } catch {
    return null;
  }
}
