type GeoConvergenceModule = typeof import('./geo-convergence');

let loadedMod: GeoConvergenceModule | null = null;
let loadingPromise: Promise<GeoConvergenceModule> | null = null;

export function getGeoConvergenceModule(): Promise<GeoConvergenceModule> {
  if (loadedMod) return Promise.resolve(loadedMod);
  if (!loadingPromise) {
    loadingPromise = import('./geo-convergence').then((mod) => {
      loadedMod = mod;
      return mod;
    }).catch((err) => {
      loadingPromise = null;
      throw err;
    });
  }
  return loadingPromise;
}

/**
 * Synchronous read-only lookup for panels/tooltips. Before any event loader has
 * imported `geo-convergence`, no alerts can have been ingested or detected, so
 * returning `null` matches the unloaded empty state without pulling the ~35 KB
 * geo-convergence + text-analysis-core graph into the eager App bundle.
 */
export function getLoadedAlertsNearLocation(
  ...args: Parameters<GeoConvergenceModule['getAlertsNearLocation']>
): ReturnType<GeoConvergenceModule['getAlertsNearLocation']> {
  return loadedMod ? loadedMod.getAlertsNearLocation(...args) : null;
}

export function detectLoadedConvergence(): ReturnType<GeoConvergenceModule['detectConvergence']> {
  return loadedMod ? loadedMod.detectConvergence() : [];
}
