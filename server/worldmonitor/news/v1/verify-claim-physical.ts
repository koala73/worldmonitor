/**
 * VerifyClaimPhysical RPC handler (#11763, Phase 3 of #11767).
 *
 * Resolves claimed spacetime, checks submitted media provenance against cached
 * historical sightings, queries physical sensors concurrently with strict
 * timeouts, and synthesizes a deterministic three-way Read Outcome verdict.
 * Degraded evaluations are marked no-store so CDN caches never pin failures.
 */

import {
  ValidationError,
  type NewsServiceHandler,
  type PhysicalMediaOrigin,
  type PhysicalSensorObservation,
  type PhysicalSpacetime,
  type PhysicalVerdictTrace,
  type ServerContext,
  type VerifyClaimPhysicalRequest,
  type VerifyClaimPhysicalResponse,
} from '../../../../src/generated/server/worldmonitor/news/v1/service_server';
import { PHYSICAL_CLAIM_STATES, assessPhysicalCorroboration } from '../../../../shared/physical-corroboration';
import { CLAIM_MAX_CHARS } from '../../../_shared/claim-match';
import { sha256Hex } from '../../../_shared/hash';
import {
  MEDIA_SIGHTING_KEY_PREFIX,
  MIN_UNSEEN_LOCATION_CONFIDENCE,
  canonicalizeMediaUrl,
  collapseMediaProvenance,
  toMediaProvenanceInput,
  type HistoricalMediaSighting,
  type MediaItemInput,
} from '../../../_shared/media-provenance';
import { readCachedJson, setCachedJson } from '../../../_shared/redis';
import { markNoStoreFallbackResponse } from '../../../_shared/response-headers';
import {
  classifyClaimCategory,
  resolveClaimSpacetime,
  type ResolveClaimSpacetimeDeps,
  type SpacetimeResolution,
} from './_claim-spacetime';
import { queryPhysicalSensors, type PhysicalSensorsDeps } from './_physical-sensors';

export const MAX_PHYSICAL_MEDIA_URLS = 5;
export const MAX_MEDIA_URL_LENGTH = 2048;
export const PHYSICAL_VERDICT_CACHE_KEY_PREFIX = 'physical:verdict:v2:';
export const PHYSICAL_VERDICT_CACHE_TTL_SECONDS = 300;
const PHYSICAL_VERDICT_CACHE_WRITE_BUDGET_MS = 250;
const MIN_CLAIMED_AT_MS = Date.UTC(2000, 0, 1);
const MAX_FUTURE_CLAIM_MS = 86_400_000;
const TOTAL_HANDLER_BUDGET_MS = 8_000;
const PHYSICAL_CLAIM_STATE_SET = new Set<string>(PHYSICAL_CLAIM_STATES);
const MAX_INFLIGHT_VERDICTS = 256;
const inflightVerdicts = new Map<string, Promise<VerifyClaimPhysicalResponse>>();
const DEGRADED_SPACETIME_REASONS = new Set([
  'geocoder_unavailable',
  'geocoder_rate_limited',
  'geocoder_budget_exhausted',
  'pre_sensor_budget_exhausted',
]);

const EMPTY_MEDIA_PROVENANCE = {
  origins: [] as PhysicalMediaOrigin[],
  summaryInput: null,
  degraded: false,
  historicalIndexUnavailable: false,
};

function buildPreSensorTimeoutResolution(claim: string): SpacetimeResolution {
  return {
    resolvedSpacetime: null,
    claimCategory: classifyClaimCategory(claim),
    placeLabel: '',
    countryCode: null,
    countryName: null,
    surface: null,
    nearbyWatchedSiteId: null,
    abstentionReason: 'pre_sensor_budget_exhausted',
  };
}

export interface ValidatedVerifyClaimPhysicalInput {
  readonly claim: string;
  readonly lat?: number;
  readonly lon?: number;
  readonly claimedAtMs?: number;
  readonly mediaUrls: readonly string[];
}

export interface RequestViolation {
  readonly field: string;
  readonly description: string;
}

export interface RunVerifyClaimPhysicalDeps {
  readonly nowMs?: number;
  readonly deadlineMs?: number;
  readonly request?: Request;
  readonly readCache?: typeof readCachedJson;
  readonly writeCache?: typeof setCachedJson;
  readonly spacetimeDeps?: ResolveClaimSpacetimeDeps;
  readonly sensorDeps?: PhysicalSensorsDeps;
}

/** Builds a request-varying Redis key preserving exact validated claim text and coordinate precision. */
export async function buildPhysicalVerdictCacheKey(input: ValidatedVerifyClaimPhysicalInput): Promise<string> {
  const normalizeCoord = (coord: number): number => (coord === 0 ? 0 : coord);
  const payload = JSON.stringify({
    claim: input.claim.trim(),
    lat: input.lat !== undefined ? normalizeCoord(input.lat) : '',
    lon: input.lon !== undefined ? normalizeCoord(input.lon) : '',
    claimedAtMs: input.claimedAtMs !== undefined ? Math.trunc(input.claimedAtMs) : null,
    mediaUrls: [...input.mediaUrls].sort(),
  });
  return `${PHYSICAL_VERDICT_CACHE_KEY_PREFIX}${await sha256Hex(payload)}`;
}

/** Validates cached VerifyClaimPhysical payloads and rejects degraded or claim-mismatched entries. */
export function isValidCachedPhysicalResponse(
  value: unknown,
  expectedClaim?: string,
): value is VerifyClaimPhysicalResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Partial<VerifyClaimPhysicalResponse>;
  if (typeof rec.physicalState !== 'string' || !PHYSICAL_CLAIM_STATE_SET.has(rec.physicalState)) return false;
  if (rec.degraded !== false) return false;
  if (!Array.isArray(rec.observations) || !Array.isArray(rec.mediaOrigins)) return false;
  if (typeof rec.caveat !== 'string') return false;
  if (typeof rec.generatedAtMs !== 'number' || !Number.isFinite(rec.generatedAtMs)) return false;
  if (!rec.verdictTrace || typeof rec.verdictTrace !== 'object' || Array.isArray(rec.verdictTrace)) return false;
  if (rec.verdictTrace.finalState !== rec.physicalState) return false;
  if (expectedClaim !== undefined && rec.verdictTrace.claim !== expectedClaim) return false;
  return true;
}

/** Validates VerifyClaimPhysical inputs, preserving explicit zero coordinates and rejecting unsafe media URLs. */
export function validateVerifyClaimPhysicalInput(
  raw: Partial<VerifyClaimPhysicalRequest>,
  nowMs = Date.now(),
): { readonly valid: ValidatedVerifyClaimPhysicalInput | null; readonly violations: RequestViolation[] } {
  const violations: RequestViolation[] = [];

  const claim = typeof raw.claim === 'string' ? raw.claim.trim() : '';
  if (!claim) {
    violations.push({ field: 'claim', description: 'claim must be a non-empty string' });
  } else if (claim.length > CLAIM_MAX_CHARS) {
    violations.push({ field: 'claim', description: `claim must be at most ${CLAIM_MAX_CHARS} characters` });
  }

  const hasLat = raw.lat !== undefined && raw.lat !== null;
  const hasLon = raw.lon !== undefined && raw.lon !== null;
  let lat: number | undefined;
  let lon: number | undefined;
  if (hasLat !== hasLon) {
    violations.push({
      field: hasLat ? 'lon' : 'lat',
      description: 'lat and lon must both be provided when specifying coordinates',
    });
  } else if (hasLat && hasLon) {
    if (typeof raw.lat !== 'number' || !Number.isFinite(raw.lat) || raw.lat < -90 || raw.lat > 90) {
      violations.push({ field: 'lat', description: 'lat must be a finite number in [-90, 90]' });
    } else {
      lat = raw.lat;
    }
    if (typeof raw.lon !== 'number' || !Number.isFinite(raw.lon) || raw.lon < -180 || raw.lon > 180) {
      violations.push({ field: 'lon', description: 'lon must be a finite number in [-180, 180]' });
    } else {
      lon = raw.lon;
    }
  }

  let claimedAtMs: number | undefined;
  if (raw.claimedAtMs !== undefined && raw.claimedAtMs !== null) {
    if (
      typeof raw.claimedAtMs !== 'number' ||
      !Number.isFinite(raw.claimedAtMs) ||
      raw.claimedAtMs < MIN_CLAIMED_AT_MS ||
      raw.claimedAtMs > nowMs + MAX_FUTURE_CLAIM_MS
    ) {
      violations.push({
        field: 'claimed_at_ms',
        description: `claimed_at_ms must be epoch milliseconds between 2000-01-01 and now + 24h`,
      });
    } else {
      claimedAtMs = Math.trunc(raw.claimedAtMs);
    }
  }

  const normalizedUrls: string[] = [];
  if (raw.mediaUrls !== undefined) {
    if (!Array.isArray(raw.mediaUrls)) {
      violations.push({ field: 'media_urls', description: 'media_urls must be an array of HTTPS URL strings' });
    } else if (raw.mediaUrls.length > MAX_PHYSICAL_MEDIA_URLS) {
      violations.push({ field: 'media_urls', description: `media_urls accepts at most ${MAX_PHYSICAL_MEDIA_URLS} URLs` });
    } else {
      for (const entry of raw.mediaUrls) {
        if (typeof entry !== 'string' || entry.length > MAX_MEDIA_URL_LENGTH) {
          violations.push({ field: 'media_urls', description: `each media URL must be a string <= ${MAX_MEDIA_URL_LENGTH} chars` });
          break;
        }
        const canonical = canonicalizeMediaUrl(entry);
        if (!canonical) {
          violations.push({
            field: 'media_urls',
            description: 'media_urls must contain only valid public HTTPS URLs',
          });
          break;
        }
        normalizedUrls.push(canonical);
      }
    }
  }

  if (violations.length > 0) {
    return { valid: null, violations };
  }

  return {
    valid: {
      claim,
      ...(lat !== undefined && lon !== undefined ? { lat, lon } : {}),
      ...(claimedAtMs !== undefined ? { claimedAtMs } : {}),
      mediaUrls: normalizedUrls,
    },
    violations: [],
  };
}

function parseHistoricalSightingRows(raw: unknown): HistoricalMediaSighting[] {
  const entries = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : [];
  const valid: HistoricalMediaSighting[] = [];
  for (const row of entries) {
    if (!row || typeof row !== 'object') continue;
    const rec = row as Partial<HistoricalMediaSighting>;
    if (typeof rec.firstSeenAtMs !== 'number' || !Number.isFinite(rec.firstSeenAtMs)) continue;
    valid.push({
      url: typeof rec.url === 'string' ? rec.url : null,
      canonicalUrl: typeof rec.canonicalUrl === 'string' ? rec.canonicalUrl : null,
      dHash: typeof rec.dHash === 'string' ? rec.dHash : null,
      firstSeenAtMs: rec.firstSeenAtMs,
      firstSeenUploader: typeof rec.firstSeenUploader === 'string' ? rec.firstSeenUploader : null,
      outlet: typeof rec.outlet === 'string' ? rec.outlet : null,
      title: typeof rec.title === 'string' ? rec.title : null,
    });
  }
  return valid;
}

async function inspectMediaProvenance(
  mediaUrls: readonly string[],
  anchorMs: number,
  readCache: typeof readCachedJson,
): Promise<{
  readonly origins: PhysicalMediaOrigin[];
  readonly summaryInput: ReturnType<typeof toMediaProvenanceInput>;
  readonly degraded: boolean;
  readonly historicalIndexUnavailable: boolean;
}> {
  const canonicalUrls = mediaUrls
    .map((url) => canonicalizeMediaUrl(url))
    .filter((url): url is string => url !== null);
  if (canonicalUrls.length === 0) {
    return { origins: [], summaryInput: null, degraded: false, historicalIndexUnavailable: false };
  }

  const uniqueCanonicals = [...new Set(canonicalUrls)];
  const keyPairs = await Promise.all(
    uniqueCanonicals.map(async (canonicalUrl) => ({
      canonicalUrl,
      key: `${MEDIA_SIGHTING_KEY_PREFIX}url:${await sha256Hex(canonicalUrl)}`,
    })),
  );

  // VerifyClaimPhysical is strictly read-only on media:sighting:v1:* so caller
  // submissions cannot poison shared sighting history; check the index meta key
  // and mark historical cross-window reuse checks degraded until a trusted writer
  // populates media:sighting:v1:meta and url:<sha256> entries.
  let degraded = false;
  const historicalSightings: HistoricalMediaSighting[] = [];
  const [metaRead, ...reads] = await Promise.all([
    readCache(`${MEDIA_SIGHTING_KEY_PREFIX}meta`, false),
    ...keyPairs.map(({ key }) => readCache(key, false)),
  ]);
  const hasIndexMeta = metaRead.status === 'hit' && Boolean(metaRead.value);
  let uncheckedUrlCount = 0;
  for (const read of reads) {
    if (read.status === 'error') {
      degraded = true;
      uncheckedUrlCount++;
      continue;
    }
    const rows = read.status === 'hit' ? parseHistoricalSightingRows(read.value) : [];
    if (rows.length > 0) {
      historicalSightings.push(...rows);
    } else if (!hasIndexMeta) {
      uncheckedUrlCount++;
    }
  }

  const historicalIndexUnavailable = uncheckedUrlCount > 0;
  if (historicalIndexUnavailable) {
    degraded = true;
  }

  const items: MediaItemInput[] = canonicalUrls.map((url, idx) => ({
    id: `media-${idx}`,
    url,
    seenAtMs: anchorMs,
    uploader: '',
    outlet: '',
  }));

  const summary = collapseMediaProvenance(items, {
    currentClaimAtMs: anchorMs,
    historicalSightings,
  });

  const origins: PhysicalMediaOrigin[] = summary.origins.map((origin) => {
    const rawUploader = origin.firstSeenUploader.trim();
    const firstSeenUploader =
      rawUploader === 'unknown' || rawUploader === 'submitted-claim' ? '' : rawUploader;
    return {
      originId: origin.originId,
      canonicalUrl: origin.canonicalUrl ?? '',
      firstSeenAt: origin.firstSeenAt,
      firstSeenUploader,
      itemCount: origin.itemCount,
      repostCount: origin.repostCount,
      recycledAcrossWindows: origin.recycledAcrossWindows,
      priorSeenAt: origin.priorSeenAt ?? '',
      priorTitle: origin.priorTitle ?? '',
    };
  });

  return {
    origins,
    summaryInput: toMediaProvenanceInput(summary),
    degraded,
    historicalIndexUnavailable,
  };
}

function toProtoObservation(obs: {
  modality: string;
  state: string;
  summary: string;
  observedAtMs?: number;
  distanceKm?: number;
  cloudCoverPct?: number;
  sourceKey: string;
  evidenceIds: readonly string[];
  reasonCode: string;
}): PhysicalSensorObservation {
  return {
    modality: obs.modality,
    state: obs.state,
    summary: obs.summary,
    ...(obs.observedAtMs !== undefined ? { observedAtMs: obs.observedAtMs } : {}),
    ...(obs.distanceKm !== undefined ? { distanceKm: obs.distanceKm } : {}),
    ...(obs.cloudCoverPct !== undefined ? { cloudCoverPct: obs.cloudCoverPct } : {}),
    sourceKey: obs.sourceKey,
    evidenceIds: [...obs.evidenceIds],
    reasonCode: obs.reasonCode,
  };
}

/** Shared physical verification orchestrator invoked by both VerifyClaimPhysical RPC and verify_claim MCP tool. */
export async function runVerifyClaimPhysical(
  input: ValidatedVerifyClaimPhysicalInput,
  deps: RunVerifyClaimPhysicalDeps = {},
): Promise<VerifyClaimPhysicalResponse> {
  const nowMs = deps.nowMs ?? Date.now();
  const deadlineMs = deps.deadlineMs ?? Date.now() + TOTAL_HANDLER_BUDGET_MS;
  const readCache = deps.readCache ?? readCachedJson;
  const anchorMs = input.claimedAtMs ?? nowMs;

  const remainingPreSensorMs = deadlineMs - Date.now();
  let resolution: SpacetimeResolution;
  let media: Awaited<ReturnType<typeof inspectMediaProvenance>>;
  if (remainingPreSensorMs <= 0) {
    resolution = buildPreSensorTimeoutResolution(input.claim);
    media = EMPTY_MEDIA_PROVENANCE;
  } else {
    const preSensorPromise = Promise.all([
      resolveClaimSpacetime(
        {
          claim: input.claim,
          lat: input.lat,
          lon: input.lon,
          claimedAtMs: input.claimedAtMs,
        },
        {
          nowMs,
          deadlineMs,
          request: deps.request,
          readCache,
          ...deps.spacetimeDeps,
        },
      ),
      inspectMediaProvenance(input.mediaUrls, anchorMs, readCache),
    ]);
    let preSensorTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([
        preSensorPromise.then((value) => ({ timedOut: false as const, value })),
        new Promise<{ timedOut: true }>((resolve) => {
          preSensorTimer = setTimeout(() => resolve({ timedOut: true }), remainingPreSensorMs);
        }),
      ]);
      if (outcome.timedOut) {
        void preSensorPromise.catch(() => {});
        resolution = buildPreSensorTimeoutResolution(input.claim);
        media = EMPTY_MEDIA_PROVENANCE;
      } else {
        [resolution, media] = outcome.value;
      }
    } finally {
      if (preSensorTimer !== undefined) {
        clearTimeout(preSensorTimer);
      }
    }
  }

  const resolvedSpacetime = resolution.resolvedSpacetime;
  const canQuerySensors =
    resolvedSpacetime !== null &&
    resolvedSpacetime.source !== 'abstained' &&
    resolvedSpacetime.locationConfidence >= MIN_UNSEEN_LOCATION_CONFIDENCE;

  const observations = canQuerySensors
    ? await queryPhysicalSensors(resolvedSpacetime, resolution, {
        nowMs,
        anchorMs,
        hasExplicitClaimedAt: input.claimedAtMs !== undefined,
        deadlineMs,
        ...(deps.readCache ? { readCache: deps.readCache } : {}),
        ...deps.sensorDeps,
      })
    : [];

  const verdict = assessPhysicalCorroboration(observations, media.summaryInput, {
    claim: input.claim,
    claimCategory: resolution.claimCategory,
    resolvedSpacetime,
    hasTextOrMediaEvidence: true,
    minLocationConfidence: MIN_UNSEEN_LOCATION_CONFIDENCE,
  });

  const protoSpacetime: PhysicalSpacetime | undefined = verdict.trace.resolvedSpacetime
    ? {
        lat: verdict.trace.resolvedSpacetime.lat,
        lon: verdict.trace.resolvedSpacetime.lon,
        radiusKm: verdict.trace.resolvedSpacetime.radiusKm,
        windowStartMs: verdict.trace.resolvedSpacetime.windowStartMs,
        windowEndMs: verdict.trace.resolvedSpacetime.windowEndMs,
        source: verdict.trace.resolvedSpacetime.source,
        locationConfidence: verdict.trace.resolvedSpacetime.locationConfidence,
        placeLabel: resolution.placeLabel,
      }
    : undefined;

  const rulesEvaluated = [...verdict.trace.rulesEvaluated];
  const spacetimeDegraded =
    !canQuerySensors &&
    resolution.abstentionReason !== null &&
    DEGRADED_SPACETIME_REASONS.has(resolution.abstentionReason);
  if (!canQuerySensors && resolution.abstentionReason !== null) {
    const abstentionRule = `rule:${resolution.abstentionReason}`;
    if (!rulesEvaluated.includes(abstentionRule)) {
      rulesEvaluated.push(abstentionRule);
    }
  }
  let caveat = verdict.caveat;
  if (media.historicalIndexUnavailable) {
    rulesEvaluated.push('rule:media_history_index_unavailable');
    caveat = `${caveat} Historical media-reuse archive check is currently unavailable for one or more submitted URLs; duplicate collapse still ran, but cross-window reuse could not be checked.`;
  }

  const verdictTrace: PhysicalVerdictTrace = {
    claim: verdict.trace.claim,
    claimCategory: verdict.trace.claimCategory,
    ...(protoSpacetime ? { resolvedSpacetime: protoSpacetime } : {}),
    locationAbstained: verdict.trace.locationAbstained,
    sensorsQueried: [...verdict.trace.sensorsQueried],
    evidenceIds: [...verdict.trace.evidenceIds],
    rulesEvaluated,
    overrides: verdict.trace.overrides.map((entry) => ({ ...entry })),
    finalState: verdict.trace.finalState,
  };

  const degraded = verdict.degraded || media.degraded || spacetimeDegraded;

  return {
    physicalState: verdict.state,
    observations: observations.map(toProtoObservation),
    mediaOrigins: media.origins,
    verdictTrace,
    degraded,
    caveat,
    generatedAtMs: nowMs,
  };
}

async function raceWithinBudget<T>(promise: Promise<T>, deadlineMs: number): Promise<T | null> {
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0) {
    void promise.catch(() => {});
    return null;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const outcome = await Promise.race([
      promise.then((value) => ({ timedOut: false as const, value })),
      new Promise<{ timedOut: true }>((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), remainingMs);
      }),
    ]);
    if (outcome.timedOut) {
      void promise.catch(() => {});
      return null;
    }
    return outcome.value;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/** Injectable VerifyClaimPhysical handler core preserving validation, verdict caching, and CDN no-store semantics. */
export async function verifyClaimPhysicalWithDeps(
  ctx: ServerContext,
  req: VerifyClaimPhysicalRequest,
  deps: Omit<RunVerifyClaimPhysicalDeps, 'request'> = {},
): Promise<VerifyClaimPhysicalResponse> {
  const nowMs = deps.nowMs ?? Date.now();
  const { valid, violations } = validateVerifyClaimPhysicalInput(req, nowMs);
  if (!valid) {
    throw new ValidationError(violations);
  }

  const deadlineMs = deps.deadlineMs ?? Date.now() + TOTAL_HANDLER_BUDGET_MS;
  const readCache = deps.readCache ?? readCachedJson;
  const writeCache = deps.writeCache ?? setCachedJson;
  const verdictCacheKey = await buildPhysicalVerdictCacheKey(valid);
  const canCoalesce = Object.keys(deps).length === 0;

  if (canCoalesce) {
    const existing = inflightVerdicts.get(verdictCacheKey);
    if (existing) {
      const response = await existing;
      return response.degraded ? markNoStoreFallbackResponse(ctx.request, response) : response;
    }
  }

  const execute = async (): Promise<VerifyClaimPhysicalResponse> => {
    if (deadlineMs - Date.now() > 0) {
      const cached = await raceWithinBudget(
        readCache(verdictCacheKey, false).catch(() => null),
        deadlineMs,
      );
      if (cached && cached.status === 'hit' && isValidCachedPhysicalResponse(cached.value, valid.claim)) {
        return cached.value;
      }
    }

    const response = await runVerifyClaimPhysical(valid, {
      ...deps,
      nowMs,
      deadlineMs,
      request: ctx.request,
    });

    if (response.degraded) {
      return response;
    }

    const remainingMs = deadlineMs - Date.now();
    if (remainingMs > 0) {
      const writeDeadlineMs = Date.now() + Math.min(remainingMs, PHYSICAL_VERDICT_CACHE_WRITE_BUDGET_MS);
      await raceWithinBudget(
        writeCache(verdictCacheKey, response, PHYSICAL_VERDICT_CACHE_TTL_SECONDS, false).catch(() => false),
        writeDeadlineMs,
      );
    }

    return response;
  };

  if (!canCoalesce) {
    const response = await execute();
    return response.degraded ? markNoStoreFallbackResponse(ctx.request, response) : response;
  }

  if (inflightVerdicts.size >= MAX_INFLIGHT_VERDICTS) {
    const oldestKey = inflightVerdicts.keys().next().value;
    if (oldestKey !== undefined) inflightVerdicts.delete(oldestKey);
  }
  const workPromise = execute();
  inflightVerdicts.set(verdictCacheKey, workPromise);
  try {
    const response = await workPromise;
    return response.degraded ? markNoStoreFallbackResponse(ctx.request, response) : response;
  } finally {
    if (inflightVerdicts.get(verdictCacheKey) === workPromise) {
      inflightVerdicts.delete(verdictCacheKey);
    }
  }
}

export const verifyClaimPhysical: NewsServiceHandler['verifyClaimPhysical'] = async (
  ctx: ServerContext,
  req: VerifyClaimPhysicalRequest,
): Promise<VerifyClaimPhysicalResponse> => verifyClaimPhysicalWithDeps(ctx, req);
