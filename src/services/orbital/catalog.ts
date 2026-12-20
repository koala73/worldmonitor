import { OrbitalServiceClient } from '@/services/generated-rpc-clients';
import { createLazyClient, getRpcBaseUrl } from '@/services/rpc-client';
import { toOrbitalCatalog, type OrbitalCatalog } from './catalog-shape';

const CATALOG_TTL_MS = 30 * 60_000;
export const CATALOG_TIMEOUT_MS = 15_000;

const getOrbitalClient = createLazyClient(() => new OrbitalServiceClient(getRpcBaseUrl(), { fetch: (...args) => globalThis.fetch(...args) }));

let cached: { promise: Promise<OrbitalCatalog>; loadedAt: number } | null = null;

export function loadOrbitalCatalog(nowMs = Date.now(), timeoutMs = CATALOG_TIMEOUT_MS): Promise<OrbitalCatalog> {
  if (cached && nowMs - cached.loadedAt < CATALOG_TTL_MS) return cached.promise;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`Orbital catalog request timed out after ${timeoutMs} ms`));
    }, timeoutMs);
  });
  const request = getOrbitalClient().listImagingSatellites({}, { signal: controller.signal }).then(toOrbitalCatalog);
  request.catch(() => {});
  const promise = Promise.race([request, timeout]).finally(() => {
    clearTimeout(timer);
  });
  const entry = { loadedAt: nowMs, promise };
  entry.promise.catch(() => {
    if (cached === entry) cached = null;
  });
  cached = entry;
  return entry.promise;
}
