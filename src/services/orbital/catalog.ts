import { OrbitalServiceClient } from '@/services/generated-rpc-clients';
import { createLazyClient, getRpcBaseUrl } from '@/services/rpc-client';
import { toOrbitalCatalog, type OrbitalCatalog } from './catalog-shape';
import { ICESAT2_PROFILE_ID } from './reservoir-next-pass-expiry';

const CATALOG_TTL_MS = 30 * 60_000;
export const CATALOG_TIMEOUT_MS = 15_000;

const getOrbitalClient = createLazyClient(() => new OrbitalServiceClient(getRpcBaseUrl(), { fetch: (...args) => globalThis.fetch(...args) }));

/** Keyed by the requested profile id; '' is the whole catalog. */
const cached = new Map<string, { promise: Promise<OrbitalCatalog>; loadedAt: number }>();

export function loadOrbitalCatalog(nowMs = Date.now(), timeoutMs = CATALOG_TIMEOUT_MS): Promise<OrbitalCatalog> {
  return load('', nowMs, timeoutMs);
}

/**
 * At least the ICESat-2 entries, for the reservoir next-pass scan. Reuses the whole catalog when it is
 * held, so callers must still pick the profile: the answer can carry every satellite.
 */
export function loadIcesat2Catalog(nowMs = Date.now(), timeoutMs = CATALOG_TIMEOUT_MS): Promise<OrbitalCatalog> {
  const whole = cached.get('');
  return whole && nowMs - whole.loadedAt < CATALOG_TTL_MS ? whole.promise : load(ICESAT2_PROFILE_ID, nowMs, timeoutMs);
}

function load(profileId: string, nowMs: number, timeoutMs: number): Promise<OrbitalCatalog> {
  const held = cached.get(profileId);
  if (held && nowMs - held.loadedAt < CATALOG_TTL_MS) return held.promise;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`Orbital catalog request timed out after ${timeoutMs} ms`));
    }, timeoutMs);
  });
  const request = getOrbitalClient().listImagingSatellites({ profileId }, { signal: controller.signal }).then(toOrbitalCatalog);
  request.catch(() => {});
  const promise = Promise.race([request, timeout]).finally(() => {
    clearTimeout(timer);
  });
  const entry = { loadedAt: nowMs, promise };
  entry.promise.catch(() => {
    if (cached.get(profileId) === entry) cached.delete(profileId);
  });
  cached.set(profileId, entry);
  return entry.promise;
}
