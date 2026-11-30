import type {
  InvestigationEvidenceItem,
  InvestigationGateVerdicts,
  InvestigationRecord,
  InvestigationTripwireSummary,
  ZeroDaySensorSummary,
} from '../../src/generated/server/worldmonitor/investigations/v1/service_server';
import { ValidationError } from '../../src/generated/server/worldmonitor/investigations/v1/service_server';
import { getCachedJson } from './redis';
import {
  INVESTIGATION_STATUSES,
  SENSOR_STATUSES,
} from '../../shared/investigation-domain';

export const INVESTIGATIONS_INDEX_KEY = 'investigations:index:v1';
export const INVESTIGATIONS_DETAIL_KEY_PREFIX = 'investigations:detail:v1:';
export const INVESTIGATIONS_SENSORS_KEY = 'investigations:sensors:v1';
export const INVESTIGATIONS_SENSOR_KEY_PREFIX = 'investigations:sensor:v1:';

const CONVEX_INTERNAL_QUERY_PATH = '/api/internal-investigations-query';
const CONVEX_TIMEOUT_MS = 5_000;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

export const SAFE_INVESTIGATION_ID_RE = /^[a-z0-9][a-z0-9_-]{2,127}$/;
export const SAFE_SENSOR_ID_RE = /^[a-z0-9][a-z0-9-]{2,47}$/;
const ISO2_RE = /^[A-Z]{2}$/;
const INVESTIGATION_STATUS_SET = new Set<string>(INVESTIGATION_STATUSES);
const SENSOR_STATUS_SET = new Set<string>(SENSOR_STATUSES);
const CLOSED_ERROR_CODE_RE = /^[a-z0-9_-]{1,64}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asFiniteNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function extractSafeHostname(rawUrl: unknown, fallbackDomain = ''): string {
  if (typeof rawUrl === 'string' && rawUrl.trim().length > 0) {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.hostname) return parsed.hostname.toLowerCase();
    } catch {
      // Ignore malformed URLs and fall back to explicit sanitized domain.
    }
  }
  if (typeof fallbackDomain === 'string' && /^[a-z0-9.-]{1,253}$/i.test(fallbackDomain)) {
    return fallbackDomain.toLowerCase();
  }
  return '';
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

function sanitizeErrorCode(value: unknown): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return CLOSED_ERROR_CODE_RE.test(trimmed) ? trimmed : 'internal_error';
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

export function normalizeInvestigationStatusFilter(status: unknown): string {
  if (typeof status !== 'string' || status === '') return '';
  if (!INVESTIGATION_STATUS_SET.has(status)) {
    throw new ValidationError([
      { field: 'status', description: 'Invalid investigation status filter' },
    ]);
  }
  return status;
}

export function normalizeSensorStatusFilter(status: unknown): string {
  if (typeof status !== 'string' || status === '') return '';
  if (!SENSOR_STATUS_SET.has(status)) {
    throw new ValidationError([
      { field: 'status', description: 'Invalid sensor status filter' },
    ]);
  }
  return status;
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

export function projectInvestigationRecord(raw: unknown): InvestigationRecord | undefined {
  if (!isRecord(raw)) return undefined;
  const investigationId = asString(raw.investigationId);
  if (!investigationId) return undefined;
  return {
    investigationId,
    domain: asString(raw.domain),
    title: asString(raw.title),
    countryIso2: asString(raw.countryIso2),
    region: asString(raw.region),
    thesisSummary: asString(raw.thesisSummary),
    nullHypothesisSummary: asString(raw.nullHypothesisSummary),
    status: asString(raw.status),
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

export function projectSensorSummary(raw: unknown): ZeroDaySensorSummary | undefined {
  if (!isRecord(raw)) return undefined;
  const specObj = isRecord(raw.spec) ? raw.spec : undefined;
  const sensorId = asString(raw.sensorId) || asString(specObj?.sensorId);
  if (!sensorId) return undefined;
  const rawUrl = raw.sourceUrl ?? specObj?.sourceUrl;
  return {
    sensorId,
    sourceDomain: extractSafeHostname(rawUrl, asString(raw.sourceDomain)),
    format: asString(raw.format) || asString(specObj?.format),
    status: asString(raw.status),
    pollIntervalMin: Math.trunc(
      asFiniteNumber(raw.pollIntervalMin ?? specObj?.pollIntervalMin),
    ),
    consecutiveFailures: Math.trunc(asFiniteNumber(raw.consecutiveFailures)),
    quarantineReason: sanitizeErrorCode(raw.quarantineReason),
    lastRunAt: asFiniteNumber(raw.lastRunAt),
    lastSuccessAt: asFiniteNumber(raw.lastSuccessAt),
    lastErrorCode: sanitizeErrorCode(raw.lastErrorCode),
    updatedAt: asFiniteNumber(raw.updatedAt),
  };
}

export async function readRawRedisSeed(key: string): Promise<unknown | null> {
  try {
    return await getCachedJson(key, true);
  } catch {
    return null;
  }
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
