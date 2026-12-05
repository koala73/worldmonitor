/**
 * Asynchronous, bootstrap-isolated physical corroboration badge helper for breaking
 * dashboard alerts (#11766, Phase 5 of #11767).
 *
 * Reads cached/on-demand verdicts from `/api/news/v1/verify-claim-physical`
 * off the fast/slow bootstrap tiers, never touching `src/services/verify-claim.ts`
 * so the standalone `/verify` entry keeps zero shared dashboard chunks.
 */

import { WEB_APP_ORIGIN } from '@/config/web-origin';
import { classifyClaimCategory, type PhysicalClaimState, type SensorModality } from '../../shared/physical-corroboration';
import { getRemoteApiBaseUrl, isDesktopRuntime } from '@/services/runtime';

export const PHYSICAL_VERIFY_ENDPOINT = '/api/news/v1/verify-claim-physical';
const CLAIM_MAX_CHARS = 300;
const MIN_CLAIMED_AT_MS = Date.UTC(2000, 0, 1);
const MAX_FUTURE_CLAIM_MS = 86_400_000;
const PHYSICAL_BADGE_TIMEOUT_MS = 8_000;
const CLEAN_VERDICT_TTL_MS = 5 * 60 * 1000;
const RATE_LIMIT_COOLDOWN_TTL_MS = 60 * 1000;
const MAX_CACHE_ENTRIES = 64;

const VALID_PHYSICAL_STATES = new Set<PhysicalClaimState>([
  'sensor-corroborated',
  'media-only-unconfirmed',
  'contested-or-recycled',
  'observed-quiet',
  'sensors-blind',
  'unavailable',
]);

const VALID_MODALITIES = new Set<SensorModality>([
  'orbital',
  'thermal',
  'maritime',
  'aviation',
  'outage',
  'seismic',
]);

const MODALITY_LABELS: Readonly<Record<SensorModality, string>> = {
  orbital: 'Orbital',
  thermal: 'Thermal',
  maritime: 'Maritime',
  aviation: 'Aviation',
  outage: 'Outage',
  seismic: 'Seismic',
};

export type PhysicalBadgeTone = 'corroborated' | 'quiet' | 'blind' | 'media-only' | 'contested';

export interface PhysicalBadgeVerdict {
  readonly state: PhysicalClaimState;
  readonly corroboratedModalities: readonly SensorModality[];
  readonly degraded: boolean;
}

export interface PhysicalBadgeDisplay {
  readonly label: string;
  readonly title: string;
  readonly tone: PhysicalBadgeTone;
  readonly href: string;
}

export interface PhysicalAlertRef {
  readonly headline: string;
  readonly origin?: string;
  readonly threatLevel?: 'critical' | 'high';
  readonly lat?: number;
  readonly lon?: number;
  readonly locationName?: string;
  readonly timestamp?: Date;
  readonly physicalLookup?: boolean;
  readonly physicalVerdict?: PhysicalBadgeVerdict;
}

interface CacheEntry {
  readonly verdict: PhysicalBadgeVerdict | null;
  readonly expiresAtMs: number;
}

interface InflightEntry {
  readonly promise: Promise<PhysicalBadgeVerdict | null>;
  readonly controller: AbortController;
  waiters: number;
}

const verdictCache = new Map<string, CacheEntry>();
const inflightRequests = new Map<string, InflightEntry>();

function normalizeClaimText(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').slice(0, CLAIM_MAX_CHARS);
}

function isSupportedClaimedAtMs(ms: number, nowMs = Date.now()): boolean {
  return Number.isFinite(ms) && ms >= MIN_CLAIMED_AT_MS && ms <= nowMs + MAX_FUTURE_CLAIM_MS;
}

/** True when both coordinates are finite WGS84 bounds. */
export function hasExplicitAlertCoords(alert: Pick<PhysicalAlertRef, 'lat' | 'lon'>): boolean {
  return (
    typeof alert.lat === 'number' &&
    Number.isFinite(alert.lat) &&
    alert.lat >= -90 &&
    alert.lat <= 90 &&
    typeof alert.lon === 'number' &&
    Number.isFinite(alert.lon) &&
    alert.lon >= -180 &&
    alert.lon <= 180
  );
}

/** True when a breaking alert should asynchronously query cached physical corroboration. */
export function isPhysicalEnrichmentEligible(alert: PhysicalAlertRef): boolean {
  if (alert.origin === 'oref_siren') return false;
  if (alert.physicalVerdict) return false;
  const headline = normalizeClaimText(alert.headline);
  if (!headline) return false;
  if (classifyClaimCategory(headline) === 'general') return false;
  return hasExplicitAlertCoords(alert) || alert.physicalLookup === true;
}

/** Builds a `/verify` deep link carrying the claim and validated optional spacetime parameters. */
export function buildVerifyClaimHref(
  claim: string,
  options?: { readonly lat?: number; readonly lon?: number; readonly claimedAtMs?: number },
): string {
  const params = new URLSearchParams();
  const normalizedClaim = normalizeClaimText(claim);
  if (normalizedClaim) {
    params.set('claim', normalizedClaim);
  }
  if (
    options &&
    typeof options.lat === 'number' &&
    Number.isFinite(options.lat) &&
    options.lat >= -90 &&
    options.lat <= 90 &&
    typeof options.lon === 'number' &&
    Number.isFinite(options.lon) &&
    options.lon >= -180 &&
    options.lon <= 180
  ) {
    params.set('lat', String(options.lat));
    params.set('lon', String(options.lon));
  }
  if (typeof options?.claimedAtMs === 'number' && isSupportedClaimedAtMs(options.claimedAtMs)) {
    params.set('claimed_at', String(Math.trunc(options.claimedAtMs)));
  }
  const qs = params.toString();
  const path = qs ? `/verify?${qs}` : '/verify';
  return isDesktopRuntime() ? `${WEB_APP_ORIGIN}${path}` : path;
}

/** Maps a physical verdict into compact badge copy, CSS tone, and `/verify` trace deep link. */
export function describePhysicalBadge(
  verdict: PhysicalBadgeVerdict,
  claim: string,
  options?: { readonly lat?: number; readonly lon?: number; readonly claimedAtMs?: number },
): PhysicalBadgeDisplay | null {
  const href = buildVerifyClaimHref(claim, options);
  switch (verdict.state) {
    case 'sensor-corroborated': {
      const modalityNames = verdict.corroboratedModalities.map((m) => MODALITY_LABELS[m]).join(', ');
      const detail = modalityNames
        ? `Physical sensor anomaly matched (${modalityNames}). Open full Verdict Trace on /verify.`
        : 'Physical sensor anomaly matched in claimed window. Open full Verdict Trace on /verify.';
      return {
        label: 'Sensor-Corroborated',
        tone: 'corroborated',
        title: detail,
        href,
      };
    }
    case 'observed-quiet':
      return {
        label: 'Observed Quiet',
        tone: 'quiet',
        title: 'Primary physical sensors had clear coverage and observed no anomaly. Open full Verdict Trace on /verify.',
        href,
      };
    case 'contested-or-recycled':
      return {
        label: 'Recycled / Contested',
        tone: 'contested',
        title: 'Recycled media or conflicting physical sensor evidence detected. Open full Verdict Trace on /verify.',
        href,
      };
    case 'media-only-unconfirmed':
      return {
        label: 'Media-Only (Unconfirmed)',
        tone: 'media-only',
        title: 'Media and headline reporting only — no physical sensor confirmation yet. Open full Verdict Trace on /verify.',
        href,
      };
    case 'sensors-blind':
      return {
        label: 'Sensors Blind',
        tone: 'blind',
        title: 'Physical sensors were cloud-obscured, lacked an overpass, or had incomplete coverage. Open full Verdict Trace on /verify.',
        href,
      };
    case 'unavailable':
      return null;
  }
}

function parseVerdictPayload(raw: unknown): PhysicalBadgeVerdict | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const rawState = rec.physicalState;
  if (typeof rawState !== 'string' || !VALID_PHYSICAL_STATES.has(rawState as PhysicalClaimState)) {
    return null;
  }
  const observations = Array.isArray(rec.observations) ? rec.observations : [];
  const modalities = new Set<SensorModality>();
  for (const obs of observations) {
    if (!obs || typeof obs !== 'object') continue;
    const obsRec = obs as Record<string, unknown>;
    if (
      obsRec.state === 'corroborated' &&
      typeof obsRec.modality === 'string' &&
      VALID_MODALITIES.has(obsRec.modality as SensorModality)
    ) {
      modalities.add(obsRec.modality as SensorModality);
    }
  }
  const state = rawState as PhysicalClaimState;
  return {
    state,
    corroboratedModalities: [...modalities],
    degraded: rec.degraded === true || state === 'unavailable',
  };
}

function writeCacheEntry(key: string, entry: CacheEntry): void {
  if (verdictCache.has(key)) {
    verdictCache.delete(key);
  }
  verdictCache.set(key, entry);
  while (verdictCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = verdictCache.keys().next().value;
    if (oldestKey === undefined) break;
    verdictCache.delete(oldestKey);
  }
}

function readCacheEntry(key: string, nowMs = Date.now()): CacheEntry | null {
  const entry = verdictCache.get(key);
  if (!entry) return null;
  if (entry.expiresAtMs <= nowMs) {
    verdictCache.delete(key);
    return null;
  }
  return entry;
}

function awaitWithCallerAbort(
  entry: InflightEntry,
  key: string,
  signal?: AbortSignal,
): Promise<PhysicalBadgeVerdict | null> {
  if (!signal) return entry.promise;
  if (signal.aborted) {
    entry.waiters = Math.max(0, entry.waiters - 1);
    if (entry.waiters === 0) {
      entry.controller.abort();
      if (inflightRequests.get(key) === entry) {
        inflightRequests.delete(key);
      }
    }
    return Promise.resolve(null);
  }

  return new Promise<PhysicalBadgeVerdict | null>((resolve) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (entry.waiters === 0) {
        entry.controller.abort();
        if (inflightRequests.get(key) === entry) {
          inflightRequests.delete(key);
        }
      }
      resolve(null);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    void entry.promise.then(
      (result) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(result);
      },
      () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(null);
      },
    );
  });
}

/**
 * Fetches or reads the physical verification summary for an eligible breaking alert.
 * Coalesces concurrent requests, skips caching degraded/error responses, and never throws.
 */
export async function fetchBreakingPhysicalVerdict(
  alert: PhysicalAlertRef,
  signal?: AbortSignal,
): Promise<PhysicalBadgeVerdict | null> {
  if (signal?.aborted) return null;
  if (alert.physicalVerdict) return alert.physicalVerdict;
  if (!isPhysicalEnrichmentEligible(alert)) return null;

  const claim = normalizeClaimText(alert.headline);
  const explicitCoords = hasExplicitAlertCoords(alert);
  const lat = explicitCoords ? alert.lat : undefined;
  const lon = explicitCoords ? alert.lon : undefined;
  const BADGE_TIME_BUCKET_MS = 300_000;
  const rawTimeMs = alert.timestamp instanceof Date ? alert.timestamp.getTime() : undefined;
  const claimedAtMs =
    rawTimeMs !== undefined && isSupportedClaimedAtMs(rawTimeMs)
      ? Math.floor(rawTimeMs / BADGE_TIME_BUCKET_MS) * BADGE_TIME_BUCKET_MS
      : undefined;

  const cacheKey = JSON.stringify({
    claim,
    lat: lat !== undefined ? (lat === 0 ? 0 : lat) : null,
    lon: lon !== undefined ? (lon === 0 ? 0 : lon) : null,
    claimedAtMs: claimedAtMs ?? null,
  });

  const cached = readCacheEntry(cacheKey);
  if (cached) return cached.verdict;

  let entry = inflightRequests.get(cacheKey);
  if (!entry) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), PHYSICAL_BADGE_TIMEOUT_MS);
    const url = isDesktopRuntime()
      ? `${getRemoteApiBaseUrl()}${PHYSICAL_VERIFY_ENDPOINT}`
      : PHYSICAL_VERIFY_ENDPOINT;

    const promise = (async (): Promise<PhysicalBadgeVerdict | null> => {
      try {
        const res = await globalThis.fetch(url, {
          method: 'POST',
          credentials: 'omit',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            claim,
            ...(lat !== undefined && lon !== undefined ? { lat, lon } : {}),
            ...(claimedAtMs !== undefined ? { claimedAtMs } : {}),
            mediaUrls: [],
          }),
          signal: controller.signal,
        });
        if (res.status === 429) {
          writeCacheEntry(cacheKey, {
            verdict: null,
            expiresAtMs: Date.now() + RATE_LIMIT_COOLDOWN_TTL_MS,
          });
          return null;
        }
        if (!res.ok) return null;
        const parsed = parseVerdictPayload(await res.json());
        if (!parsed) return null;
        if (!parsed.degraded && parsed.state !== 'unavailable') {
          writeCacheEntry(cacheKey, {
            verdict: parsed,
            expiresAtMs: Date.now() + CLEAN_VERDICT_TTL_MS,
          });
        }
        return parsed;
      } catch {
        return null;
      } finally {
        clearTimeout(timeoutId);
        if (inflightRequests.get(cacheKey)?.controller === controller) {
          inflightRequests.delete(cacheKey);
        }
      }
    })();

    entry = { promise, controller, waiters: 0 };
    inflightRequests.set(cacheKey, entry);
  }

  entry.waiters += 1;
  return awaitWithCallerAbort(entry, cacheKey, signal);
}

/** Clears the in-memory breaking alert physical verdict cache and in-flight map (tests only). */
export function clearBreakingPhysicalVerdictCache(): void {
  verdictCache.clear();
  for (const entry of inflightRequests.values()) {
    entry.controller.abort();
  }
  inflightRequests.clear();
}
