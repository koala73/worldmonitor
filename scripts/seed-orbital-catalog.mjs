#!/usr/bin/env node
// Orbit elements for every satellite in the sensor-profile inventory, from CelesTrak's
// `active` GP group, with a daily ring of prior elements: past passes are computed from the
// elements nearest in time, because propagating today's elements back a week drifts.
import { pathToFileURL } from 'node:url';
import {
  buildCatalog,
  CELESTRAK_ACTIVE_URL,
  ORBITAL_CATALOG_ACTIVATION_KEY,
  ORBITAL_CATALOG_KEY,
  parseGpCsv,
  RING_DAYS,
} from './_orbital-catalog.mjs';
import { httpsProxyFetchRaw, loadEnvFile, markPreservableFetchFailure, readCanonicalValue, runSeed } from './_seed-utils.mjs';
import { getOptionalUpstashCreds, upstashCommand } from './_upstash-rest.mjs';

loadEnvFile(import.meta.url);

export { ORBITAL_CATALOG_ACTIVATION_KEY, ORBITAL_CATALOG_KEY };

const USER_AGENT = 'WorldMonitor-Seed/1.0 (https://www.worldmonitor.app)';
const REQUEST_HEADERS = { 'User-Agent': USER_AGENT, Accept: 'text/csv, text/plain' };
const FETCH_TIMEOUT_MS = 60_000;
// After a 10 s direct connect timeout, this still ends inside runSeed's 80 s fetch deadline.
const PROXY_TIMEOUT_MS = 50_000;
// The active list is about 2.5 MB of CSV.
const PROXY_MAX_BYTES = 20_000_000;
// No connection opened, so CelesTrak never saw a request. Railway's outbound IPs are shared, and
// CelesTrak firewalls some of them. ECONNRESET and our own timeout are absent on purpose: either
// can follow a request that was sent.
const NO_CONNECTION_CODES = new Set(['UND_ERR_CONNECT_TIMEOUT', 'ETIMEDOUT', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH']);
// The ring outlives a multi-day seeder outage; readers judge freshness by fetchedAt.
export const CACHE_TTL_SECONDS = RING_DAYS * 86_400;
// The climate bundle runs every 3 hours; 3x that before health calls the catalog stale.
export const MAX_STALE_MIN = 540;
// CelesTrak answers 403 to a client that downloads unchanged data again too soon.
const REFUSAL_STATUSES = new Set([403, 429]);

function outage(message, cause) {
  // runSeed logs err.cause; fetch keeps the network error there, under a bare "fetch failed".
  const err = markPreservableFetchFailure(new Error(message, cause && { cause }));
  err.nonRetryable = true;
  return err;
}

function blocked(reason) {
  return { publishBlocked: reason, satellites: [], ring: [] };
}

/** The element list through PROXY_URL. CelesTrak's own answer is final here too. */
async function downloadViaProxy({ proxyAuth, proxyFetchImpl, directCode }) {
  console.warn(`  CelesTrak: no direct connection (${directCode}); downloading once through the proxy`);
  try {
    const { buffer } = await proxyFetchImpl(CELESTRAK_ACTIVE_URL, proxyAuth, {
      accept: REQUEST_HEADERS.Accept,
      headers: REQUEST_HEADERS,
      timeoutMs: PROXY_TIMEOUT_MS,
      signal: AbortSignal.timeout(PROXY_TIMEOUT_MS),
      maxResponseBytes: PROXY_MAX_BYTES,
    });
    return { body: buffer.toString('utf8') };
  } catch (err) {
    if (!err?.proxyConnect && REFUSAL_STATUSES.has(err?.status)) return { refusedStatus: err.status };
    throw outage(`CelesTrak unreachable directly (${directCode}) and through the proxy`, err);
  }
}

async function downloadElements({ fetchImpl, proxyAuth, proxyFetchImpl }) {
  let response;
  try {
    response = await fetchImpl(CELESTRAK_ACTIVE_URL, {
      headers: REQUEST_HEADERS,
      // A redirect is an answer: a next hop that fails to connect must not look like no connection.
      redirect: 'manual',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    const directCode = err?.cause?.code;
    if (proxyAuth && NO_CONNECTION_CODES.has(directCode)) return downloadViaProxy({ proxyAuth, proxyFetchImpl, directCode });
    throw outage(`CelesTrak unreachable: ${err?.message || err}`, err?.cause);
  }
  if (!response.ok) {
    await response.body?.cancel();
    if (REFUSAL_STATUSES.has(response.status)) return { refusedStatus: response.status };
    throw outage(`CelesTrak HTTP ${response.status}`);
  }
  try {
    return { body: await response.text() };
  } catch (err) {
    throw outage(`CelesTrak download broke off: ${err?.message || err}`, err?.cause);
  }
}

export async function fetchOrbitalCatalog({
  fetchImpl = (...args) => globalThis.fetch(...args),
  readPrevious = () => readCanonicalValue(ORBITAL_CATALOG_KEY, { strict: true }),
  nowMs = Date.now(),
  // Passed as configured: resolveProxyForConnect() decodes the password and does not encode it again.
  proxyAuth = process.env.PROXY_URL,
  proxyFetchImpl = httpsProxyFetchRaw,
} = {}) {
  // Before the download: a failed Redis read retries the run, and a repeat download
  // inside CelesTrak's update interval is refused.
  const previous = await readPrevious();
  const { body, refusedStatus } = await downloadElements({ fetchImpl, proxyAuth, proxyFetchImpl });
  if (refusedStatus) return blocked(`CelesTrak refused the download (HTTP ${refusedStatus})`);
  const records = parseGpCsv(body);
  if (!records) return blocked('CelesTrak returned no element table');
  const catalog = buildCatalog({ records, previous, nowMs });
  if (catalog.satellites.length === 0) return blocked(`none of ${records.length} CelesTrak objects matches a sensor profile`);
  console.log(`  Profiled satellites: ${catalog.satellites.length} of ${records.length}; ring days: ${catalog.ring.map((d) => d.day).join(', ')}`);
  return catalog;
}

export function buildSeedOptions() {
  return {
    validateFn: (data) => Array.isArray(data?.satellites) && data.satellites.length > 0,
    ttlSeconds: CACHE_TTL_SECONDS,
    recordCount: (data) => data?.satellites?.length ?? 0,
    declareRecords: (data) => data?.satellites?.length ?? 0,
    sourceVersion: 'celestrak-gp-active-omm',
    schemaVersion: 1,
    maxStaleMin: MAX_STALE_MIN,
    // runSeed calls this only after the canonical key and seed-meta are written.
    afterFreshness: async () => {
      const creds = getOptionalUpstashCreds();
      if (!creds) throw new Error('Missing orbital catalog activation credentials');
      await upstashCommand(creds, ['SET', ORBITAL_CATALOG_ACTIVATION_KEY, '1']);
    },
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  runSeed('orbital', 'catalog', ORBITAL_CATALOG_KEY, () => fetchOrbitalCatalog(), buildSeedOptions()).catch((err) => {
    const cause = err.cause ? ` (cause: ${err.cause.message || err.cause.code || err.cause})` : '';
    console.error('FATAL:', (err.message || err) + cause);
    process.exit(1);
  });
}
