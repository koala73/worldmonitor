import { lookup } from 'node:dns';
import { Agent, Dispatcher1Wrapper } from 'undici';
import { CHROME_UA, sleep } from '../_seed-utils.mjs';
import { fireRegionAt } from './fire-country.mjs';

export const FIRMS_API_BASE_URL = 'https://firms.modaps.eosdis.nasa.gov';

/**
 * Railway has no IPv6 egress and its IPv4 handshake to NASA runs near 250 ms,
 * Node's default per-address happy-eyeballs window. Requests cut off there and
 * failed as [ETIMEDOUT, ENETUNREACH]. Ask DNS for IPv4 only and give each
 * address 2.5 s. `family` is not set because Node then ignores autoSelectFamily.
 */
export function firmsConnectOptions({ dnsLookup = lookup } = {}) {
  return {
    lookup: (hostname, options, callback) => dnsLookup(hostname, { ...options, family: 4, all: true }, callback),
    autoSelectFamily: true,
    autoSelectFamilyAttemptTimeout: 2_500,
    timeout: 15_000,
  };
}

let firmsDispatcher;
function firmsFetch(url, init) {
  firmsDispatcher ??= new Dispatcher1Wrapper(new Agent({ connect: firmsConnectOptions() }));
  return globalThis.fetch(url, { ...init, dispatcher: firmsDispatcher });
}

export const FIRMS_SOURCES = Object.freeze([
  'VIIRS_SNPP_NRT',
  'VIIRS_NOAA20_NRT',
  'VIIRS_NOAA21_NRT',
]);

export const MONITORED_REGIONS = Object.freeze({
  Ukraine: '22,44,40,53',
  Russia: '20,50,180,82',
  Iran: '44,25,63,40',
  'Israel/Gaza': '34,29,36,34',
  Syria: '35,32,42,37',
  Taiwan: '119,21,123,26',
  'North Korea': '124,37,131,43',
  'Saudi Arabia': '34,16,56,32',
  Turkey: '26,36,45,42',
});

const REQUEST_PACE_MS = 6_000;
const OBSERVATION_WINDOW_MS = 24 * 60 * 60 * 1_000;

function mapConfidence(value) {
  switch ((value || '').toLowerCase()) {
    case 'h': return 'FIRE_CONFIDENCE_HIGH';
    case 'n': return 'FIRE_CONFIDENCE_NOMINAL';
    case 'l': return 'FIRE_CONFIDENCE_LOW';
    default: return 'FIRE_CONFIDENCE_UNSPECIFIED';
  }
}

function parseCsv(csv) {
  const lines = csv.trim().split('\n');
  if (lines.length < 2) return [];
  const headers = lines[0].split(',').map((header) => header.trim());
  const results = [];
  for (let index = 1; index < lines.length; index++) {
    const values = lines[index].split(',').map((value) => value.trim());
    if (values.length < headers.length) continue;
    const row = {};
    headers.forEach((header, column) => { row[header] = values[column]; });
    results.push(row);
  }
  return results;
}

function parseDetectedAt(acqDate, acqTime) {
  const padded = (acqTime || '').padStart(4, '0');
  const hours = padded.slice(0, 2);
  const minutes = padded.slice(2);
  return new Date(`${acqDate}T${hours}:${minutes}:00Z`).getTime();
}

const SAFE_FAILURE_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN',
  'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET', 'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

function* failureChain(error) {
  const seen = new Set();
  const pending = [error];
  // Fetch wraps transport errors in causes, sometimes with aggregate connection errors.
  // Only fixed codes may escape: messages and arbitrary codes can contain the MAP_KEY URL.
  for (let index = 0; index < pending.length && index < 16; index++) {
    const current = pending[index];
    if (!current || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);
    yield current;
    if (current.cause) pending.push(current.cause);
    if (Array.isArray(current.errors)) pending.push(...current.errors.slice(0, 8));
  }
}

function safeFailureReason(error, phase) {
  if (Number.isInteger(error?.status)) return `HTTP ${error.status}`;
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return 'timeout';
  const codes = new Set();
  for (const current of failureChain(error)) {
    if (SAFE_FAILURE_CODES.has(current.code)) codes.add(current.code);
  }
  return `${phase} error${codes.size ? ` [${[...codes].join(', ')}]` : ''}`;
}

function transportDetails(error) {
  const entries = [];
  for (const current of failureChain(error)) {
    const code = SAFE_FAILURE_CODES.has(current.code) ? current.code : null;
    const syscall = ['connect', 'getaddrinfo', 'read', 'write'].includes(current.syscall) ? current.syscall : null;
    const family = current.family === 4 || current.family === 'IPv4' ? 4
      : current.family === 6 || current.family === 'IPv6' ? 6 : null;
    if (code || syscall || family) entries.push({ code, syscall, family });
    if (entries.length === 8) break;
  }
  return entries;
}

function buildAreaUrl(baseUrl, apiKey, source, bbox) {
  // NASA day ranges are calendar days, so /1 loses yesterday at midnight UTC.
  return `${baseUrl}/api/area/csv/${apiKey}/${source}/${bbox}/2`;
}

export async function fetchFirmsRegionSource(apiKey, regionName, bbox, source, {
  fetchFn = firmsFetch,
  sleepFn = sleep,
  logger = console,
  diagnosticContext = {},
} = {}) {
  const failures = [];
  const labels = ['primary', 'primary retry'];
  for (let index = 0; index < labels.length; index++) {
    const startedAt = performance.now();
    let phase = 'request';
    let responseStatus;
    try {
      const response = await fetchFn(buildAreaUrl(FIRMS_API_BASE_URL, apiKey, source, bbox), {
        headers: { Accept: 'text/csv', 'User-Agent': CHROME_UA },
        signal: AbortSignal.timeout(30_000),
      });
      responseStatus = response.status;
      if (!response.ok) {
        const error = new Error('FIRMS request failed');
        error.status = response.status;
        throw error;
      }
      phase = 'body';
      return parseCsv(await response.text());
    } catch (error) {
      try {
        const status = responseStatus ?? error?.status;
        logger.log(JSON.stringify({
          event: 'firms_attempt_failure',
          runId: diagnosticContext?.runId ?? null,
          deploymentId: diagnosticContext?.deploymentId ?? null,
          commitSha: diagnosticContext?.commitSha ?? null,
          source: FIRMS_SOURCES.includes(source) ? source : null,
          region: Object.hasOwn(MONITORED_REGIONS, regionName) ? regionName : null,
          attempt: index + 1, phase, durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
          httpStatus: Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
          timeout: error?.name === 'TimeoutError' || error?.name === 'AbortError',
          transport: transportDetails(error),
        }));
      } catch {}
      const endpoint = labels[index];
      failures.push(`${endpoint} ${safeFailureReason(error, phase)}`);
      const retryable = !Number.isInteger(error?.status) || error.status === 408
        || error.status === 429 || (error.status >= 500 && error.status <= 599);
      if (!retryable) break;
      if (index + 1 < labels.length) {
        logger.warn(`  [FIRMS] ${source}/${regionName}: ${failures.at(-1)}; trying ${labels[index + 1]}`);
        await sleepFn(REQUEST_PACE_MS);
      }
    }
  }
  throw new Error(`FIRMS ${source}/${regionName} failed (${failures.join(', ')})`);
}

export async function fetchAllFirmsRegions(apiKey, {
  fetchFn = firmsFetch,
  sleepFn = sleep,
  logger = console,
  diagnosticContext = {},
} = {}) {
  const seen = new Set();
  const fireDetections = [];
  let fulfilled = 0;
  let failed = 0;

  for (const source of FIRMS_SOURCES) {
    for (const [regionName, bbox] of Object.entries(MONITORED_REGIONS)) {
      try {
        const rows = await fetchFirmsRegionSource(apiKey, regionName, bbox, source, {
          fetchFn,
          sleepFn,
          logger,
          diagnosticContext,
        });
        fulfilled++;
        const now = Date.now();
        for (const row of rows) {
          const detectedAt = parseDetectedAt(row.acq_date || '', row.acq_time || '');
          if (!Number.isFinite(detectedAt) || detectedAt < now - OBSERVATION_WINDOW_MS || detectedAt > now) continue;
          const id = `${row.latitude ?? ''}-${row.longitude ?? ''}-${row.acq_date ?? ''}-${row.acq_time ?? ''}`;
          if (seen.has(id)) continue;
          seen.add(id);
          const brightness = parseFloat(row.bright_ti4 ?? '0') || 0;
          const frp = parseFloat(row.frp ?? '0') || 0;
          const latitude = parseFloat(row.latitude ?? '0') || 0;
          const longitude = parseFloat(row.longitude ?? '0') || 0;
          fireDetections.push({
            id,
            location: { latitude, longitude },
            brightness,
            frp,
            confidence: mapConfidence(row.confidence || ''),
            satellite: row.satellite || '',
            detectedAt,
            region: fireRegionAt(latitude, longitude),
            dayNight: row.daynight || '',
            possibleExplosion: frp > 80 && brightness > 380,
            source: 'firms',
            kind: 'active',
            emergency: true,
          });
        }
      } catch (error) {
        failed++;
        logger.error(`  [FIRMS] ${source}/${regionName}: ${error.message || error}`);
      }
      // Keep the existing bounded cadence. NASA accounts in transactions, not
      // raw requests, so this pace limits traffic without claiming a per-minute
      // request quota.
      await sleepFn(REQUEST_PACE_MS);
    }
    logger.log(`  ${source}: ${fireDetections.length} total (${fulfilled} ok, ${failed} failed)`);
  }

  return {
    fireDetections,
    pagination: undefined,
    _firmsFulfilledCalls: fulfilled,
    _firmsFailedCalls: failed,
  };
}
