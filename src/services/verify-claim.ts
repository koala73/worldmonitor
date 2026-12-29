/**
 * The /verify page's data path (#9092): the fresh headlines that share the
 * claim's words, then the same evidence card the verify_claim MCP tool
 * returns, built in the browser. Nothing here grades a claim; see
 * server/_shared/claim-match.ts.
 *
 * Deliberately standalone: this is a separate Vite entry, and every module it
 * shares with the dashboard becomes a shared chunk in the dashboard's build.
 * So the read and the item mapping are inlined here rather than reached
 * through runtime.ts and public-rpc-fetch.ts.
 */
import type { NewsItemCore } from '../../shared/news-clustering-core.js';
import {
  CLAIM_CATEGORIES,
  DEFAULT_MIN_UNSEEN_LOCATION_CONFIDENCE,
  PHYSICAL_CLAIM_STATES,
  PHYSICAL_VERDICT_CAVEAT,
  SENSOR_MODALITIES,
  SENSOR_READ_STATES,
  SPACETIME_SOURCES,
  type ClaimCategory,
  type PhysicalClaimState,
  type SensorModality,
  type SensorReadState,
  type SpacetimeSource,
} from '../../shared/physical-corroboration';
import type { FactCheck } from '../../server/_shared/fact-checks';
import { CLAIM_MAX_CHARS, buildClaimCard, type ClaimCard, type ClaimCardHeadline } from '../../server/_shared/claim-match';

export {
  CLAIM_MAX_CHARS,
  PHYSICAL_VERDICT_CAVEAT,
  type ClaimCard,
  type ClaimCardHeadline,
  type ClaimCategory,
  type PhysicalClaimState,
  type SensorModality,
  type SensorReadState,
  type SpacetimeSource,
};

export const PHYSICAL_VERIFY_URL = '/api/news/v1/verify-claim-physical';
export const MIN_UNSEEN_LOCATION_CONFIDENCE = DEFAULT_MIN_UNSEEN_LOCATION_CONFIDENCE;
export const MAX_PHYSICAL_MEDIA_URLS = 5;
export const MAX_MEDIA_URL_LENGTH = 2048;
const MIN_PHYSICAL_CLAIMED_AT_MS = Date.UTC(2000, 0, 1);
const MAX_PHYSICAL_FUTURE_CLAIM_MS = 86_400_000;
const PHYSICAL_VERIFY_TIMEOUT_MS = 12_000;
const HTTPS_MEDIA_URL_RE = /^https:\/\/\S+$/;
const MAX_DATE_MS = 8_640_000_000_000_000;
const isValidDateMs = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= MAX_DATE_MS;

const SENSOR_MODALITY_SET = new Set<string>(SENSOR_MODALITIES);
const SENSOR_READ_STATE_SET = new Set<string>(SENSOR_READ_STATES);
const PHYSICAL_CLAIM_STATE_SET = new Set<string>(PHYSICAL_CLAIM_STATES);
const CLAIM_CATEGORY_SET = new Set<string>(CLAIM_CATEGORIES);
const SPACETIME_SOURCE_SET = new Set<string>(SPACETIME_SOURCES);

/**
 * Searches every fresh headline in the full-variant feed caches, not only the
 * ~280 the dashboard digest serves. Public and same-origin: the page is web-only.
 */
export const CLAIM_HEADLINES_URL = '/api/news/v1/search-claim-headlines';

const CLAIM_HEADLINES_TIMEOUT_MS = 15_000;

export type ClaimSearch = {
  /** The headlines worth clustering for the claim; empty for an empty claim. */
  readonly items: NewsItemCore[];
  readonly searched: number;
  readonly feeds: number;
  readonly readAt: string;
};

type ClaimHeadlineBody = {
  source?: unknown;
  title?: unknown;
  link?: unknown;
  publishedAt?: unknown;
};

export type ClaimSearchBody = {
  headlines?: ClaimHeadlineBody[];
  searchedHeadlines?: unknown;
  searchedFeeds?: unknown;
  state?: unknown;
  readAt?: unknown;
};

function toItem(raw: ClaimHeadlineBody): NewsItemCore | null {
  if (typeof raw.title !== 'string' || !raw.title || typeof raw.source !== 'string' || !raw.source) return null;
  return {
    source: raw.source,
    title: raw.title,
    link: typeof raw.link === 'string' ? raw.link : '',
    pubDate: new Date(Number(raw.publishedAt) || 0),
    isAlert: false,
  };
}

const count = (value: unknown): number => (Number.isInteger(value) && Number(value) > 0 ? Number(value) : 0);

/** Null when the search did not run: state unavailable, or nothing searched. */
export function claimSearchFromBody(body: ClaimSearchBody): ClaimSearch | null {
  const searched = count(body.searchedHeadlines);
  if (body.state === 'unavailable' || searched === 0) return null;
  return {
    items: (body.headlines ?? []).flatMap((raw) => {
      const item = raw ? toItem(raw) : null;
      return item ? [item] : [];
    }),
    searched,
    feeds: count(body.searchedFeeds),
    readAt: typeof body.readAt === 'string' ? body.readAt : '',
  };
}

/** The claim search; an empty claim returns only the counts. */
export async function fetchClaimSearch(claim: string, signal?: AbortSignal): Promise<ClaimSearch> {
  const timeoutSignal = AbortSignal.timeout(CLAIM_HEADLINES_TIMEOUT_MS);
  const res = await globalThis.fetch(`${CLAIM_HEADLINES_URL}?claim=${encodeURIComponent(normalizeClaim(claim))}`, {
    credentials: 'omit',
    signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const search = claimSearchFromBody(await res.json() as ClaimSearchBody);
  if (!search) throw new Error('claim search is unavailable');
  return search;
}

/** The claim as the card checks it: trimmed and capped, as the MCP tool does. */
export function normalizeClaim(text: string): string {
  return String(text || '').trim().slice(0, CLAIM_MAX_CHARS);
}

export function checkClaim(text: string, search: ClaimSearch): ClaimCard {
  return buildClaimCard(normalizeClaim(text), search.items, search.searched);
}

export type { FactCheck };

/** Published fact-checks for a claim (#9094): ok means the lookup ran; anything else means it did not. */
export type FactCheckResult = {
  readonly state: 'ok' | 'unavailable' | 'not-configured';
  readonly factChecks: FactCheck[];
  readonly caveat: string;
};

export const FACT_CHECKS_URL = '/api/news/v1/search-fact-checks';
const FACT_CHECKS_TIMEOUT_MS = 10_000;

function isFactCheck(value: unknown): value is FactCheck {
  const v = value as Record<string, unknown> | null;
  return !!v && ['publisher', 'site', 'rating', 'reviewedAt', 'url', 'title', 'claimReviewed']
    .every((field) => typeof v[field] === 'string');
}

/** Never throws: a failed lookup is `unavailable`, which the page shows as "could not be checked", never as none found. */
export async function fetchFactChecks(claim: string, signal?: AbortSignal): Promise<FactCheckResult> {
  try {
    const timeoutSignal = AbortSignal.timeout(FACT_CHECKS_TIMEOUT_MS);
    const res = await globalThis.fetch(`${FACT_CHECKS_URL}?claim=${encodeURIComponent(normalizeClaim(claim))}`, {
      credentials: 'omit',
      signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
    });
    if (!res.ok) return { state: 'unavailable', factChecks: [], caveat: '' };
    const body = await res.json() as { state?: unknown; factChecks?: unknown; caveat?: unknown };
    const state = body.state === 'ok' || body.state === 'not-configured' ? body.state : 'unavailable';
    return {
      state,
      factChecks: state === 'ok' && Array.isArray(body.factChecks) ? body.factChecks.filter(isFactCheck) : [],
      caveat: typeof body.caveat === 'string' ? body.caveat : '',
    };
  } catch {
    return { state: 'unavailable', factChecks: [], caveat: '' };
  }
}

export interface PhysicalVerificationOptions {
  readonly lat?: number;
  readonly lon?: number;
  readonly claimedAtMs?: number;
  readonly mediaUrls?: readonly string[];
}

export interface PhysicalSpacetimeView {
  readonly lat: number;
  readonly lon: number;
  readonly radiusKm: number;
  readonly windowStartMs: number;
  readonly windowEndMs: number;
  readonly source: SpacetimeSource;
  readonly locationConfidence: number;
  readonly placeLabel: string;
}

export interface PhysicalSensorObservationView {
  readonly modality: SensorModality;
  readonly state: SensorReadState;
  readonly summary: string;
  readonly observedAtMs?: number;
  readonly distanceKm?: number;
  readonly cloudCoverPct?: number;
  readonly sourceKey: string;
  readonly evidenceIds: readonly string[];
  readonly reasonCode: string;
}

export interface PhysicalMediaOriginView {
  readonly originId: string;
  readonly canonicalUrl: string;
  readonly firstSeenAt: string;
  readonly firstSeenUploader: string;
  readonly itemCount: number;
  readonly repostCount: number;
  readonly recycledAcrossWindows: boolean;
  readonly priorSeenAt: string;
  readonly priorTitle: string;
}

export interface PhysicalVerdictOverrideView {
  readonly ruleId: string;
  readonly fromState: PhysicalClaimState;
  readonly toState: PhysicalClaimState;
  readonly reason: string;
}

export interface PhysicalVerdictTraceView {
  readonly claim: string;
  readonly claimCategory: ClaimCategory;
  readonly resolvedSpacetime: PhysicalSpacetimeView | null;
  readonly locationAbstained: boolean;
  readonly sensorsQueried: readonly SensorModality[];
  readonly evidenceIds: readonly string[];
  readonly rulesEvaluated: readonly string[];
  readonly overrides: readonly PhysicalVerdictOverrideView[];
  readonly finalState: PhysicalClaimState;
}

export interface PhysicalVerificationResult {
  readonly physicalState: PhysicalClaimState;
  readonly observations: readonly PhysicalSensorObservationView[];
  readonly mediaOrigins: readonly PhysicalMediaOriginView[];
  readonly verdictTrace: PhysicalVerdictTraceView | null;
  readonly degraded: boolean;
  readonly caveat: string;
  readonly generatedAtMs: number;
  readonly errorMessage?: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asPhysicalState(value: unknown): PhysicalClaimState {
  return typeof value === 'string' && PHYSICAL_CLAIM_STATE_SET.has(value)
    ? (value as PhysicalClaimState)
    : 'unavailable';
}

function asClaimCategory(value: unknown): ClaimCategory {
  return typeof value === 'string' && CLAIM_CATEGORY_SET.has(value)
    ? (value as ClaimCategory)
    : 'general';
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function parseSpacetimeView(raw: unknown): PhysicalSpacetimeView | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const lat = rec.lat;
  const lon = rec.lon;
  const radiusKm = rec.radiusKm;
  const windowStartMs = rec.windowStartMs;
  const windowEndMs = rec.windowEndMs;
  const locationConfidence = rec.locationConfidence;
  if (
    typeof lat !== 'number' ||
    !Number.isFinite(lat) ||
    Math.abs(lat) > 90 ||
    typeof lon !== 'number' ||
    !Number.isFinite(lon) ||
    Math.abs(lon) > 180 ||
    typeof radiusKm !== 'number' ||
    !Number.isFinite(radiusKm) ||
    radiusKm < 0 ||
    !isValidDateMs(windowStartMs) ||
    !isValidDateMs(windowEndMs) ||
    windowStartMs > windowEndMs ||
    typeof locationConfidence !== 'number' ||
    !Number.isFinite(locationConfidence)
  ) {
    return null;
  }
  const source: SpacetimeSource =
    typeof rec.source === 'string' && SPACETIME_SOURCE_SET.has(rec.source)
      ? (rec.source as SpacetimeSource)
      : 'abstained';
  return {
    lat,
    lon,
    radiusKm,
    windowStartMs,
    windowEndMs,
    source,
    locationConfidence: Math.max(0, Math.min(1, locationConfidence)),
    placeLabel: typeof rec.placeLabel === 'string' ? rec.placeLabel : '',
  };
}

function parseObservationView(raw: unknown): PhysicalSensorObservationView | null {
  const rec = asRecord(raw);
  if (!rec || typeof rec.modality !== 'string' || !SENSOR_MODALITY_SET.has(rec.modality)) return null;
  const state: SensorReadState =
    typeof rec.state === 'string' && SENSOR_READ_STATE_SET.has(rec.state)
      ? (rec.state as SensorReadState)
      : 'unavailable';
  const observedAtMs = isValidDateMs(rec.observedAtMs) ? rec.observedAtMs : undefined;
  const distanceKm =
    typeof rec.distanceKm === 'number' && Number.isFinite(rec.distanceKm) && rec.distanceKm >= 0
      ? rec.distanceKm
      : undefined;
  const cloudCoverPct =
    typeof rec.cloudCoverPct === 'number' &&
    Number.isFinite(rec.cloudCoverPct) &&
    rec.cloudCoverPct >= 0 &&
    rec.cloudCoverPct <= 100
      ? rec.cloudCoverPct
      : undefined;

  return {
    modality: rec.modality as SensorModality,
    state,
    summary: typeof rec.summary === 'string' ? rec.summary : '',
    ...(observedAtMs !== undefined ? { observedAtMs } : {}),
    ...(distanceKm !== undefined ? { distanceKm } : {}),
    ...(cloudCoverPct !== undefined ? { cloudCoverPct } : {}),
    sourceKey: typeof rec.sourceKey === 'string' ? rec.sourceKey : '',
    evidenceIds: asStringArray(rec.evidenceIds),
    reasonCode: typeof rec.reasonCode === 'string' ? rec.reasonCode : '',
  };
}

function parseMediaOriginView(raw: unknown): PhysicalMediaOriginView | null {
  const rec = asRecord(raw);
  if (!rec || typeof rec.originId !== 'string' || !rec.originId) return null;
  const itemCount = typeof rec.itemCount === 'number' && Number.isInteger(rec.itemCount) && rec.itemCount >= 0 ? rec.itemCount : 0;
  const repostCount = typeof rec.repostCount === 'number' && Number.isInteger(rec.repostCount) && rec.repostCount >= 0 ? rec.repostCount : 0;
  return {
    originId: rec.originId,
    canonicalUrl: typeof rec.canonicalUrl === 'string' ? rec.canonicalUrl : '',
    firstSeenAt: typeof rec.firstSeenAt === 'string' ? rec.firstSeenAt : '',
    firstSeenUploader: typeof rec.firstSeenUploader === 'string' ? rec.firstSeenUploader : '',
    itemCount,
    repostCount,
    recycledAcrossWindows: rec.recycledAcrossWindows === true,
    priorSeenAt: typeof rec.priorSeenAt === 'string' ? rec.priorSeenAt : '',
    priorTitle: typeof rec.priorTitle === 'string' ? rec.priorTitle : '',
  };
}

function parseOverrideView(raw: unknown): PhysicalVerdictOverrideView | null {
  const rec = asRecord(raw);
  if (!rec || typeof rec.ruleId !== 'string' || !rec.ruleId) return null;
  return {
    ruleId: rec.ruleId,
    fromState: asPhysicalState(rec.fromState),
    toState: asPhysicalState(rec.toState),
    reason: typeof rec.reason === 'string' ? rec.reason : '',
  };
}

function parseVerdictTraceView(raw: unknown): PhysicalVerdictTraceView | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const resolvedSpacetime = parseSpacetimeView(rec.resolvedSpacetime);
  const locationAbstained =
    rec.locationAbstained === true || resolvedSpacetime === null || resolvedSpacetime.source === 'abstained';
  const sensorsQueried = Array.isArray(rec.sensorsQueried)
    ? rec.sensorsQueried.filter((m): m is SensorModality => typeof m === 'string' && SENSOR_MODALITY_SET.has(m))
    : [];
  const overrides = Array.isArray(rec.overrides)
    ? rec.overrides.map(parseOverrideView).filter((o): o is PhysicalVerdictOverrideView => o !== null)
    : [];
  return {
    claim: typeof rec.claim === 'string' ? rec.claim : '',
    claimCategory: asClaimCategory(rec.claimCategory),
    resolvedSpacetime,
    locationAbstained,
    sensorsQueried,
    evidenceIds: asStringArray(rec.evidenceIds),
    rulesEvaluated: asStringArray(rec.rulesEvaluated),
    overrides,
    finalState: asPhysicalState(rec.finalState),
  };
}

export const PHYSICAL_CLAIM_TIME_ERROR =
  'Claimed event time must be between 2000-01-01 UTC and 24 hours ahead. Physical sensor check was skipped instead of defaulting to the present.';

export function isSupportedClaimedAtMs(claimedAtMs: number, nowMs = Date.now()): boolean {
  return (
    Number.isFinite(claimedAtMs) &&
    claimedAtMs >= MIN_PHYSICAL_CLAIMED_AT_MS &&
    claimedAtMs <= nowMs + MAX_PHYSICAL_FUTURE_CLAIM_MS
  );
}

/** Validates user-supplied optional physical verification parameters before POSTing. */
export function sanitizePhysicalOptions(
  options?: PhysicalVerificationOptions,
  nowMs = Date.now(),
): {
  readonly lat?: number;
  readonly lon?: number;
  readonly claimedAtMs?: number;
  readonly mediaUrls: string[];
} {
  const hasValidPair =
    options?.lat !== undefined &&
    options?.lon !== undefined &&
    Number.isFinite(options.lat) &&
    Number.isFinite(options.lon) &&
    Math.abs(options.lat) <= 90 &&
    Math.abs(options.lon) <= 180;
  const claimedAtMs =
    options?.claimedAtMs !== undefined && isSupportedClaimedAtMs(options.claimedAtMs, nowMs)
      ? Math.trunc(options.claimedAtMs)
      : undefined;
  const seenUrls = new Set<string>();
  const mediaUrls: string[] = [];
  for (const rawUrl of options?.mediaUrls ?? []) {
    if (typeof rawUrl !== 'string') continue;
    const trimmed = rawUrl.trim();
    if (!trimmed || trimmed.length > MAX_MEDIA_URL_LENGTH || !HTTPS_MEDIA_URL_RE.test(trimmed)) continue;
    if (seenUrls.has(trimmed)) continue;
    seenUrls.add(trimmed);
    mediaUrls.push(trimmed);
    if (mediaUrls.length >= MAX_PHYSICAL_MEDIA_URLS) break;
  }
  return {
    ...(hasValidPair ? { lat: options!.lat, lon: options!.lon } : {}),
    ...(claimedAtMs !== undefined ? { claimedAtMs } : {}),
    mediaUrls,
  };
}

/** Parses and validates a VerifyClaimPhysical JSON response; returns null when structurally invalid. */
export function parsePhysicalVerificationBody(raw: unknown): PhysicalVerificationResult | null {
  const rec = asRecord(raw);
  if (!rec || typeof rec.physicalState !== 'string' || !Array.isArray(rec.observations)) return null;
  const observations = rec.observations
    .map(parseObservationView)
    .filter((obs): obs is PhysicalSensorObservationView => obs !== null);
  const mediaOrigins = Array.isArray(rec.mediaOrigins)
    ? rec.mediaOrigins.map(parseMediaOriginView).filter((origin): origin is PhysicalMediaOriginView => origin !== null)
    : [];
  const verdictTrace = parseVerdictTraceView(rec.verdictTrace);
  const caveat = typeof rec.caveat === 'string' && rec.caveat.trim() ? rec.caveat : PHYSICAL_VERDICT_CAVEAT;
  const generatedAtMs =
    typeof rec.generatedAtMs === 'number' && Number.isFinite(rec.generatedAtMs) && rec.generatedAtMs >= 0
      ? rec.generatedAtMs
      : 0;
  return {
    physicalState: asPhysicalState(rec.physicalState),
    observations,
    mediaOrigins,
    verdictTrace,
    degraded: rec.degraded === true || asPhysicalState(rec.physicalState) === 'unavailable',
    caveat,
    generatedAtMs,
  };
}

export function unavailablePhysicalResult(errorMessage: string): PhysicalVerificationResult {
  return {
    physicalState: 'unavailable',
    observations: [],
    mediaOrigins: [],
    verdictTrace: null,
    degraded: true,
    caveat: PHYSICAL_VERDICT_CAVEAT,
    generatedAtMs: 0,
    errorMessage,
  };
}

/**
 * Never throws: queries `/api/news/v1/verify-claim-physical` asynchronously after
 * headline search and converts timeouts, rate limits, or malformed payloads into an
 * explicit `unavailable` verdict without altering text coverage.
 */
export async function fetchPhysicalVerification(
  claim: string,
  options?: PhysicalVerificationOptions,
  signal?: AbortSignal,
): Promise<PhysicalVerificationResult> {
  const normalizedClaim = normalizeClaim(claim);
  if (!normalizedClaim) {
    return unavailablePhysicalResult('Enter a claim to run physical sensor checks.');
  }
  if (options?.claimedAtMs !== undefined && !isSupportedClaimedAtMs(options.claimedAtMs)) {
    return unavailablePhysicalResult(PHYSICAL_CLAIM_TIME_ERROR);
  }
  const cleanOptions = sanitizePhysicalOptions(options);
  const body = {
    claim: normalizedClaim,
    ...(cleanOptions.lat !== undefined && cleanOptions.lon !== undefined
      ? { lat: cleanOptions.lat, lon: cleanOptions.lon }
      : {}),
    ...(cleanOptions.claimedAtMs !== undefined ? { claimedAtMs: cleanOptions.claimedAtMs } : {}),
    mediaUrls: cleanOptions.mediaUrls,
  };
  const timeoutSignal = AbortSignal.timeout(PHYSICAL_VERIFY_TIMEOUT_MS);
  const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  try {
    const res = await globalThis.fetch(PHYSICAL_VERIFY_URL, {
      method: 'POST',
      credentials: 'omit',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: requestSignal,
    });
    if (!res.ok) {
      if (res.status === 429) {
        return unavailablePhysicalResult('Physical verification rate limit reached. Try again shortly.');
      }
      if (res.status === 400) {
        try {
          const errBody = asRecord(await res.json());
          const violations = Array.isArray(errBody?.violations) ? errBody.violations : [];
          const details = violations
            .map((v) => asRecord(v)?.description)
            .filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
            .slice(0, 2);
          if (details.length > 0) {
            return unavailablePhysicalResult(details.join(' '));
          }
        } catch {
          /* ignore non-JSON 400 bodies */
        }
        return unavailablePhysicalResult('Physical check parameters were rejected.');
      }
      return unavailablePhysicalResult(`Physical sensor check returned HTTP ${res.status}.`);
    }
    const parsed = parsePhysicalVerificationBody(await res.json());
    return parsed ?? unavailablePhysicalResult('Physical sensor response could not be parsed.');
  } catch {
    return unavailablePhysicalResult(
      signal?.aborted ? 'Physical check cancelled.' : 'Physical sensors could not be reached right now.',
    );
  }
}
