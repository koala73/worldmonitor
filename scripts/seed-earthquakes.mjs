#!/usr/bin/env node

// Railway service config (set up manually via Railway dashboard or `railway service`):
//   - Service name: seed-earthquakes
//   - Builder: NIXPACKS (root Dockerfile not used for this seed)
//   - rootDirectory: scripts
//   - startCommand: node seed-earthquakes.mjs
//   - Cron schedule: "*/5 * * * *" (every 5min UTC)

import {
  loadEnvFile, CHROME_UA, httpRetryError, readSeedSnapshot, resolveProxyForConnect, runSeed, writeExtraKey,
} from './_seed-utils.mjs';
import {
  EARTHQUAKES_MAX_CONTENT_AGE_MIN,
  EARTHQUAKE_PROVIDERS_KEY,
  NRCAN_ATOM_URL,
  earthquakesAfterPublish,
  earthquakesContentMeta,
  earthquakesPublishTransform,
  fetchMergedEarthquakes,
  fetchNrcanAtom,
  parseUsgsGeojson,
} from './seismology/nrcan-atom.mjs';
import { fetchEmscCatalog } from './seismology/emsc-geojson.mjs';
import { earthquakeHistoryAfterPublish, withHistoryAfterPublish } from './_intel-history-collectors.mjs';

loadEnvFile(import.meta.url);

const USGS_FEED_URL = 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/4.5_week.geojson';
const CANONICAL_KEY = 'seismology:earthquakes:v1';
const LOCK_TTL_MS = 120_000;
const CACHE_TTL = 21600; // 6h storage; provider reuse and health remain bounded to 30 minutes.

// Seismic scoring intentionally uses only high-signal nuclear-test centroids.
// Broader registry entries such as missile ranges, exercises, or one-off low-signal
// locations would over-label routine regional earthquakes.
const TEST_SITES = [
  { name: 'Lop Nur', lat: 40.81, lon: 89.79 },
  { name: 'Punggye-ri Nuclear Test Site', lat: 41.28, lon: 129.09 },
  { name: 'Novaya Zemlya', lat: 73.37, lon: 54.78 },
  { name: 'Nevada National Security Site', lat: 37.12, lon: -116.05 },
  { name: 'Semipalatinsk Test Site', lat: 50.38, lon: 77.78 },
  { name: 'Moruroa', lat: -21.83, lon: -138.92 },
  { name: 'Fangataufa', lat: -22.25, lon: -138.75 },
  { name: 'Reggane', lat: 26.31, lon: -0.06 },
  { name: 'In Eker', lat: 24.06, lon: 5.05 },
  { name: 'Pokhran', lat: 27.08, lon: 71.75 },
  { name: 'Chagai-II', lat: 28.43, lon: 63.86 },
];
const TEST_SITE_RADIUS_KM = 100;

function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function enrichWithTestSite(eq) {
  const lat = eq.location?.latitude ?? 0;
  const lon = eq.location?.longitude ?? 0;
  let nearest = null;
  let nearestKm = Infinity;
  for (const site of TEST_SITES) {
    const km = haversineKm(lat, lon, site.lat, site.lon);
    if (km < nearestKm) { nearestKm = km; nearest = site; }
  }
  if (nearest && nearestKm <= TEST_SITE_RADIUS_KM) {
    const mag = eq.magnitude ?? 0;
    const depthFactor = Math.max(0, 1 - (eq.depthKm ?? 0) / 100);
    const raw =
      (mag / 9) * 0.6 +
      ((TEST_SITE_RADIUS_KM - nearestKm) / TEST_SITE_RADIUS_KM) * 0.25 +
      depthFactor * 0.15;
    const concernScore = Math.min(100, Math.round(raw * 100));
    const concernLevel =
      concernScore >= 75 ? 'critical'
      : concernScore >= 50 ? 'elevated'
      : concernScore >= 25 ? 'moderate'
      : 'low';
    return { ...eq, nearTestSite: true, testSiteName: nearest.name, concernScore, concernLevel };
  }
  return eq;
}

async function fetchUsgs(fetchFn) {
  const resp = await fetchFn(USGS_FEED_URL, {
    headers: { Accept: 'application/json', 'User-Agent': CHROME_UA },
    signal: AbortSignal.timeout(15_000),
  });
  if (!resp.ok) {
    await resp.body?.cancel?.();
    throw httpRetryError(resp, { remainingBudgetMs: 2_000 });
  }
  return parseUsgsGeojson(await resp.json());
}

// Written only while this run still holds the seed lock, so a delayed run cannot
// overwrite a newer run's corrections.
function writeProviderSnapshots(snapshots, lockFence) {
  return writeExtraKey(EARTHQUAKE_PROVIDERS_KEY, snapshots, CACHE_TTL, undefined, { lockFence, compressPayload: true });
}

async function fetchEarthquakes({ runId }) {
  const previousSources = await readSeedSnapshot(EARTHQUAKE_PROVIDERS_KEY);
  const merged = await fetchMergedEarthquakes({
    previousSources,
    fetchUsgs: () => fetchUsgs(globalThis.fetch),
    fetchNrcan: () => fetchNrcanAtom({
      fetchFn: globalThis.fetch, proxyAuth: resolveProxyForConnect(), url: NRCAN_ATOM_URL,
    }),
    fetchEmsc: () => fetchEmscCatalog({ fetchFn: globalThis.fetch }),
  });
  // runSeed publishes nothing when no event is left, and skips beforePublish with
  // it. Save the corrections here, or a later outage would bring a withdrawn
  // event back.
  if (!merged.earthquakes.length) {
    await writeProviderSnapshots(merged._providerSnapshots, {
      lockKey: 'seed-lock:seismology:earthquakes', runId, ttlMs: LOCK_TTL_MS,
    });
  }
  return {
    ...merged,
    earthquakes: merged.earthquakes.map(enrichWithTestSite),
  };
}


function validate(data) {
  return Array.isArray(data?.earthquakes) && data.earthquakes.length >= 1;
}

export function declareRecords(data) {
  return Array.isArray(data?.earthquakes) ? data.earthquakes.length : 0;
}

runSeed('seismology', 'earthquakes', CANONICAL_KEY, fetchEarthquakes, {
  validateFn: validate,
  ttlSeconds: CACHE_TTL,
  lockTtlMs: LOCK_TTL_MS,
  sourceVersion: 'usgs-4.5-week-nrcan-atom-emsc-v1',
  declareRecords,
  schemaVersion: 1,
  maxStaleMin: 30,
  contentMeta: earthquakesContentMeta,
  maxContentAgeMin: EARTHQUAKES_MAX_CONTENT_AGE_MIN,
  publishTransform: earthquakesPublishTransform,
  // Persist recovery state before replacing the canonical payload. A failed
  // state write must not leave a partial publication under old success metadata.
  beforePublish: (data, { lockFence }) => writeProviderSnapshots(data._providerSnapshots, lockFence),
  afterPublish: withHistoryAfterPublish(earthquakesAfterPublish, earthquakeHistoryAfterPublish),
}).catch((err) => {
  const _cause = err.cause ? ` (cause: ${err.cause.message || err.cause.code || err.cause})` : ''; console.error('FATAL:', (err.message || err) + _cause);
  process.exit(1);
});
