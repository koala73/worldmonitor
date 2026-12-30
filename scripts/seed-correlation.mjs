#!/usr/bin/env node

import { loadEnvFile, runSeed, getRedisCredentials, loadSharedConfig } from './_seed-utils.mjs';
import { unwrapEnvelope } from './_seed-envelope-source.mjs';
import { resolveIso2, normalizeCountryToken } from './_country-resolver.mjs';
import {
  CORRELATION_RUNTIME_MODE_KEY,
  resolveCorrelationRuntimeMode,
} from './shared/correlation-runtime-mode.js';

loadEnvFile(import.meta.url);

const CANONICAL_KEY = 'correlation:cards-bootstrap:v1';
// 45min — 9x the 5min bundle cadence, matching seed-hyperliquid-flow.mjs,
// which carries the identical health note. MUST outlive
// SEED_META.correlationCards.maxStaleMin in api/health.js (30min, raised from
// 15 in #3640 to absorb bundle jitter). At the old 20min the data key expired
// BEFORE the staleness warning could fire, so a merely late seeder reported
// EMPTY (crit) instead of escalating through STALE_SEED (warn) — and the
// bootstrap tier served no correlation cards at all. Pinned by
// tests/seed-ttl-outlives-health-staleness.test.mjs.
export const CACHE_TTL = 2700;
const MIN_CORRELATION_CARDS = 1;
const CORRELATION_CARD_DOMAINS = ['military', 'escalation', 'economic', 'disaster'];

// Reject preserved contract envelopes past the age each source seeder itself
// declares. runSeed extends a last-good key on an upstream failure without
// advancing `_seed.fetchedAt` (scripts/_seed-utils.mjs), so unwrapping without
// this gate would revive stale observations and stamp them into cards dated
// `computedAt: Date.now()`. Every value here is that source's own
// `maxStaleMin`, not a number chosen at this call site; the five keys shared
// with seed-cross-source-signals.mjs carry the same budgets it uses.
//
const INPUT_POLICIES = Object.freeze([
  { key: 'military:flights:v1', arrayField: 'flights', maxAgeMin: 30, allowLegacyArray: true, usePayloadFetchedAt: true },
  { key: 'military:flights:stale:v1', arrayField: 'flights', maxAgeMin: 30, allowLegacyArray: true, usePayloadFetchedAt: true },
  { key: 'unrest:events:v1', arrayField: 'events', maxAgeMin: 120, allowLegacyArray: true },
  { key: 'infra:outages:v1', arrayField: 'outages', maxAgeMin: 30, allowLegacyArray: true },
  { key: 'seismology:earthquakes:v1', arrayField: 'earthquakes', maxAgeMin: 30, allowLegacyArray: true },
  { key: 'market:stocks-bootstrap:v1', arrayField: 'quotes', maxAgeMin: 30 },
  { key: 'market:commodities-bootstrap:v1', arrayField: 'quotes', maxAgeMin: 30 },
  { key: 'market:crypto:v1', arrayField: 'quotes', maxAgeMin: 30 },
  { key: 'news:insights:v1', arrayField: 'topStories', maxAgeMin: 30 },
  { key: 'news:insights:v1:pool', arrayField: 'stories', maxAgeMin: 30, usePayloadGeneratedAt: true },
]);

export const INPUT_KEYS = INPUT_POLICIES.map(({ key }) => key);

function hasExpectedInputShape(policy, payload) {
  let records;
  if (Array.isArray(payload)) {
    if (!policy.allowLegacyArray) return false;
    records = payload;
  } else {
    if (payload == null || typeof payload !== 'object') return false;
    records = payload[policy.arrayField];
    if (!Array.isArray(records)) return false;
  }
  return records.every(record => (
    record != null && typeof record === 'object' && !Array.isArray(record)
  ));
}

function summarizeDiscardedInputs(discarded) {
  const byReason = {};
  for (const { reason } of discarded) {
    byReason[reason] = (byReason[reason] ?? 0) + 1;
  }
  return {
    total: discarded.length,
    byReason,
    inputs: discarded,
  };
}

export async function fetchInputData() {
  const { url, token } = getRedisCredentials();
  const pipeline = INPUT_KEYS.map(k => ['GET', k]);
  const resp = await fetch(`${url}/pipeline`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(pipeline),
    signal: AbortSignal.timeout(10_000),
  });
  if (!resp.ok) throw new Error(`Redis pipeline: HTTP ${resp.status}`);
  const results = await resp.json();
  const data = {};
  const discarded = [];
  const discard = (key, reason) => discarded.push({ key, reason });
  if (!Array.isArray(results)) {
    for (const key of INPUT_KEYS) discard(key, 'invalid_pipeline_shape');
    console.warn('  [Correlation] discarded Redis inputs', summarizeDiscardedInputs(discarded));
    return data;
  }
  for (let i = 0; i < INPUT_POLICIES.length; i++) {
    const policy = INPUT_POLICIES[i];
    const { key } = policy;
    const result = results[i];
    if (result?.error != null) {
      discard(key, 'pipeline_error');
      continue;
    }
    const raw = result?.result;
    if (raw == null) {
      discard(key, 'missing');
      continue;
    }
    try {
      // Seven of these nine keys are written by contract-mode seeders, which
      // store `{ _seed, data }` (scripts/_seed-utils.mjs). Parsing without
      // unwrapping handed computeCorrelation the envelope, so every
      // `payload.<field>` read below was undefined and three of the four
      // domains silently produced no signals at all — #5870 is the same defect
      // one seeder over. unwrapEnvelope only unwraps when `_seed.fetchedAt` is
      // a number, so the bare `military:flights` keys pass through unchanged.
      //
      // JSON.parse stays outside unwrapEnvelope on purpose: it accepts a raw
      // string, but on a parse failure it returns that string as `data`, which
      // would register a malformed value as a found key and defeat the
      // "no input data" tripwire in computeCorrelation.
      const { _seed, data: payload } = unwrapEnvelope(JSON.parse(raw));
      if (payload == null) {
        discard(key, 'null_payload');
        continue;
      }
      if (!hasExpectedInputShape(policy, payload)) {
        discard(key, 'invalid_shape');
        continue;
      }
      // Contract envelopes carry `_seed.fetchedAt`. The military flight
      // producer still writes a bare object, so object-shaped military
      // payloads must carry their equivalent top-level timestamp. Explicitly
      // supported legacy arrays remain timestamp-free.
      const now = Date.now();
      let fetchedAt = _seed?.fetchedAt;
      if (policy.usePayloadFetchedAt && !Array.isArray(payload)) {
        if (!Number.isFinite(payload.fetchedAt) || payload.fetchedAt > now) {
          discard(key, 'invalid_fetched_at');
          continue;
        }
        fetchedAt = payload.fetchedAt;
      } else if (policy.usePayloadGeneratedAt && !Array.isArray(payload)) {
        const parsed = typeof payload.generatedAt === 'number'
          ? payload.generatedAt
          : (typeof payload.generatedAt === 'string' && payload.generatedAt.trim() !== ''
            ? Date.parse(payload.generatedAt)
            : NaN);
        if (!Number.isFinite(parsed) || parsed > now) {
          discard(key, 'invalid_fetched_at');
          continue;
        }
        fetchedAt = parsed;
      }
      if (
        typeof fetchedAt === 'number' &&
        now - fetchedAt > policy.maxAgeMin * 60_000
      ) {
        discard(key, 'stale');
        continue;
      }
      data[key] = payload;
    } catch {
      discard(key, 'malformed_json');
    }
  }
  if (discarded.length > 0) {
    // Do not include raw values or parse errors here. Redis payloads can carry
    // sensitive source data, and keys plus bounded reason codes are enough to
    // diagnose a partial correlation cycle.
    console.warn('  [Correlation] discarded Redis inputs', summarizeDiscardedInputs(discarded));
  }
  return data;
}

/**
 * Read the staged runtime control for one correlation compute cycle.
 *
 * This intentionally uses the raw Redis key rather than a cached input
 * pipeline: an operator rollback must be visible to the next cycle. Any
 * missing credentials, transport failure, malformed Redis response, or
 * malformed value resolves to the existing legacy behavior.
 */
export async function readCorrelationRuntimeMode({
  fetchImpl = (...args) => globalThis.fetch(...args),
  env = process.env,
  timeoutMs = 3_000,
} = {}) {
  const url = env.UPSTASH_REDIS_REST_URL;
  const token = env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return 'legacy';

  try {
    const response = await fetchImpl(`${url}/get/${encodeURIComponent(CORRELATION_RUNTIME_MODE_KEY)}`, {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
        'User-Agent': 'worldmonitor-seeder/1.0',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      console.warn(`  [Correlation] control plane returned HTTP ${response.status}; using legacy`);
      return 'legacy';
    }

    const payload = await response.json();
    if (
      !payload
      || typeof payload !== 'object'
      || Array.isArray(payload)
      || !Object.prototype.hasOwnProperty.call(payload, 'result')
      || payload.result == null
    ) return 'legacy';

    const raw = typeof payload.result === 'string'
      ? JSON.parse(payload.result)
      : payload.result;
    return resolveCorrelationRuntimeMode(raw);
  } catch (error) {
    console.warn('  [Correlation] control-plane read failed; using legacy:', error?.message || error);
    return 'legacy';
  }
}

// ── Haversine ───────────────────────────────────────────────
function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
    Math.cos((lat2 * Math.PI) / 180) *
    Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

const COUNTRY_NAME_TO_ISO2 = loadSharedConfig('country-names.json');
const ISO3_TO_ISO2 = loadSharedConfig('iso3-to-iso2.json');

const COUNTRY_CENTROIDS = {
  'AF':[33.9,67.7],'AL':[41.2,20.2],'DZ':[28.0,1.7],'AO':[-11.2,17.9],'AR':[-38.4,-63.6],
  'AM':[40.1,45.0],'AU':[-25.3,133.8],'AT':[47.5,14.6],'AZ':[40.1,47.6],'BH':[26.0,50.6],
  'BD':[23.7,90.4],'BY':[53.7,28.0],'BE':[50.5,4.5],'BO':[-16.3,-63.6],'BA':[43.9,17.7],
  'BR':[-14.2,-51.9],'BG':[42.7,25.5],'BF':[12.2,-1.6],'KH':[12.6,105.0],'CM':[7.4,12.4],
  'CA':[56.1,-106.3],'CF':[6.6,20.9],'TD':[15.5,18.7],'CL':[-35.7,-71.5],'CN':[35.9,104.2],
  'CO':[4.6,-74.3],'CD':[-4.0,21.8],'CG':[-0.2,15.8],'HR':[45.1,15.2],'CU':[21.5,-78.0],
  'CZ':[49.8,15.5],'DK':[56.3,9.5],'DJ':[11.6,43.1],'DO':[18.7,-70.2],'EC':[-1.8,-78.2],
  'EG':[26.8,30.8],'SV':[13.8,-88.9],'ER':[15.2,39.8],'EE':[58.6,25.0],'ET':[9.1,40.5],
  'FI':[61.9,25.7],'FR':[46.2,2.2],'GE':[42.3,43.4],'DE':[51.2,10.5],'GH':[7.9,-1.0],
  'GR':[39.1,21.8],'GT':[15.8,-90.2],'GN':[9.9,-9.7],'HT':[19.0,-72.3],'HN':[15.2,-86.2],
  'HU':[47.2,19.5],'IN':[20.6,79.0],'ID':[-0.8,113.9],'IR':[32.4,53.7],'IQ':[33.2,43.7],
  'IE':[53.1,-7.7],'IL':[31.0,34.9],'IT':[41.9,12.6],'JM':[18.1,-77.3],'JP':[36.2,138.3],
  'JO':[30.6,36.2],'KZ':[48.0,68.0],'KE':[-0.0,37.9],'KW':[29.3,47.5],'KG':[41.2,74.8],
  'LV':[56.9,24.1],'LB':[33.9,35.9],'LY':[26.3,17.2],'LT':[55.2,23.9],'MG':[-18.8,46.9],
  'MW':[-13.3,34.3],'MY':[4.2,101.9],'ML':[17.6,-4.0],'MR':[21.0,-10.9],'MX':[23.6,-102.6],
  'MD':[47.4,28.4],'MN':[46.9,103.8],'ME':[42.7,19.4],'MA':[31.8,-7.1],'MZ':[-18.7,35.5],
  'MM':[21.9,95.9],'NA':[-22.6,17.1],'NP':[28.4,84.1],'NL':[52.1,5.3],'NZ':[-40.9,174.9],
  'NI':[12.9,-85.2],'NE':[17.6,8.1],'NG':[9.1,8.7],'KP':[40.3,127.5],'MK':[41.5,21.7],
  'NO':[60.5,8.5],'OM':[21.5,55.9],'PK':[30.4,69.3],'PS':[31.9,35.2],'PA':[9.0,-79.5],
  'PG':[-6.3,143.9],'PY':[-23.4,-58.4],'PE':[-9.2,-75.0],'PH':[12.9,121.8],'PL':[51.9,19.1],
  'PT':[39.4,-8.2],'QA':[25.4,51.2],'RO':[45.9,25.0],'RU':[61.5,105.3],'RW':[-1.9,29.9],
  'SA':[23.9,45.1],'SN':[14.5,-14.5],'RS':[44.0,21.0],'SL':[8.5,-11.8],'SG':[1.4,103.8],
  'SK':[48.7,19.7],'SI':[46.2,14.6],'SO':[5.2,46.2],'ZA':[-30.6,22.9],'KR':[35.9,127.8],
  'SS':[6.9,31.3],'ES':[40.5,-3.7],'LK':[7.9,80.8],'SD':[12.9,30.2],'SE':[60.1,18.6],
  'CH':[46.8,8.2],'SY':[35.0,38.5],'TW':[23.7,121.0],'TJ':[38.9,71.3],'TZ':[-6.4,34.9],
  'TH':[15.9,100.9],'TG':[8.6,1.2],'TN':[34.0,9.5],'TR':[39.0,35.2],'TM':[39.0,59.6],
  'UG':[1.4,32.3],'UA':[48.4,31.2],'AE':[23.4,53.8],'GB':[55.4,-3.4],'US':[37.1,-95.7],
  'UY':[-32.5,-55.8],'UZ':[41.4,64.6],'VE':[6.4,-66.6],'VN':[14.1,108.3],'YE':[15.6,48.5],
  'ZM':[-13.1,27.8],'ZW':[-19.0,29.2],
  'CI':[7.5,-5.5],'CR':[10.0,-84.0],'CV':[16.0,-24.0],'CY':[35.1,33.4],'GA':[-0.8,11.6],
  'IS':[64.9,-19.0],'LA':[19.9,102.5],'SZ':[-26.5,31.5],'TL':[-8.9,125.7],'TT':[10.4,-61.2],
  'XK':[42.6,20.9],
};

function nearestCountryByCoords(lat, lon) {
  if (lat == null || lon == null || (lat === 0 && lon === 0)) return undefined;
  let bestCode, bestDist = Infinity;
  for (const [code, [clat, clon]] of Object.entries(COUNTRY_CENTROIDS)) {
    const d = haversineKm(lat, lon, clat, clon);
    if (d < bestDist) { bestDist = d; bestCode = code; }
  }
  return bestDist < 800 ? bestCode : undefined;
}

function normalizeToCode(country, lat, lon) {
  if (country) {
    const resolved = resolveIso2({ iso2: country, iso3: country, name: country });
    if (resolved) return resolved;
  }
  return nearestCountryByCoords(lat, lon);
}

const COUNTRY_NAME_ENTRIES = Object.entries(COUNTRY_NAME_TO_ISO2)
  .filter(([name]) => name.length >= 2)
  .sort((a, b) => b[0].length - a[0].length)
  .map(([name, code]) => ({ name, code, regex: new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i') }));

export function matchCountryNamesInText(text) {
  const matched = [];
  let remaining = text.normalize('NFKD').replace(/\p{Diacritic}/gu, '').toLowerCase()
    .replace(/['.(),/-]/g, ' ').replace(/\s+/g, ' ');
  for (const { code, regex } of COUNTRY_NAME_ENTRIES) {
    if (regex.test(remaining)) {
      matched.push(code);
      remaining = remaining.replace(regex, '');
    }
  }
  return matched;
}

// ── Adapter: Military ───────────────────────────────────────
const STRIKE_TYPES = new Set(['fighter', 'bomber', 'attack']);
const SUPPORT_TYPES = new Set(['tanker', 'awacs', 'surveillance', 'electronic_warfare']);

export function collectMilitarySignals(flights) {
  const signals = [];
  const now = Date.now();
  const windowMs = 24 * 60 * 60 * 1000;
  for (const f of flights) {
    let ts = now;
    if (Object.hasOwn(f, 'lastSeenMs')) {
      const raw = f.lastSeenMs;
      const parsed = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
      if (!Number.isFinite(parsed)) continue;
      ts = parsed;
    } else if (Object.hasOwn(f, 'lastSeen')) {
      const raw = f.lastSeen;
      const parsed = typeof raw === 'number'
        ? raw
        : (typeof raw === 'string' && raw.trim() !== '' ? new Date(raw).getTime() : NaN);
      if (!Number.isFinite(parsed)) continue;
      ts = parsed;
    }
    if (ts > now || now - ts > windowMs) continue;
    const isStrike = STRIKE_TYPES.has(f.aircraftType);
    const isSupport = SUPPORT_TYPES.has(f.aircraftType);
    const severity = isStrike ? 80 : isSupport ? 60 : 55;
    signals.push({
      type: 'military_flight',
      source: 'signal-aggregator',
      severity,
      lat: f.lat,
      lon: f.lon,
      country: f.operatorCountry,
      timestamp: ts,
      label: `${f.operator || ''} ${f.aircraftType || ''} ${f.callsign || ''}`.trim(),
      aircraftType: f.aircraftType,
    });
  }
  return signals;
}

const REGION_NAMES = new Intl.DisplayNames(['en'], { type: 'region' });

function countryName(code) {
  try { return REGION_NAMES.of(code) ?? code; } catch { return code; }
}

function formatLatLon({ lat, lon }) {
  return `${Math.abs(lat).toFixed(1)}\u00b0${lat >= 0 ? 'N' : 'S'}, ${Math.abs(lon).toFixed(1)}\u00b0${lon >= 0 ? 'E' : 'W'}`;
}

export function generateMilitaryTitle(cluster, _entityKey, location) {
  const types = new Set(cluster.map(s => s.type));
  const countries = [...new Set(cluster.map(s => s.country).filter(Boolean))];
  const operators = countries.slice(0, 2).join('/') || 'Unknown region';
  const countryLabel = location ? `${operators} near ${formatLatLon(location)}` : operators;
  const flightTypes = new Set(
    cluster.filter(s => s.type === 'military_flight').map(s => s.aircraftType).filter(Boolean),
  );
  const hasStrikePackage = [...STRIKE_TYPES].some(t => flightTypes.has(t)) &&
                           [...SUPPORT_TYPES].some(t => flightTypes.has(t));
  if (hasStrikePackage) return `Strike packaging detected \u2014 ${countryLabel}`;
  if (types.has('military_flight')) return `Military flight cluster \u2014 ${countryLabel}`;
  return `Military activity convergence \u2014 ${countryLabel}`;
}

// ── Adapter: Escalation ─────────────────────────────────────
const UNREST_EVENT_LABELS = {
  UNREST_EVENT_TYPE_PROTEST: 'Protest',
  UNREST_EVENT_TYPE_RIOT: 'Riot',
  UNREST_EVENT_TYPE_STRIKE: 'Strike',
  UNREST_EVENT_TYPE_DEMONSTRATION: 'Demonstration',
  UNREST_EVENT_TYPE_CIVIL_UNREST: 'Civil unrest',
};

const ESCALATION_KEYWORDS = /\b((?:military|armed|air|missile|drone)\s*(?:strikes?|attacks?|offensives?)|invasions?|invade[ds]?|bombings?|missiles?|airstrikes?|shelling|war(?:fare)?|ceasefires?|martial\s+law|(?:armed|border|violent|deadly|police|military|street)\s+clash(?:es)?|clashes\s+(?:in|erupt|break\s+out|leave|kill)|gunfire|coups?(?:\s+attempt)?|insurgents?|rebels?|militias?|militants?|terror(?:ists?|ism)?|hostages?|sieges?|blockades?|mobiliz(?:ation|ing|e[ds]?)|escalat(?:ion|ing|e[ds]?)|retaliat(?:ion|ing|e[ds]?|ory)|deploy(?:ment|ing|ed|s)?|incursions?|annex(?:ation|ing|ed)|occupations?|humanitarian\s+cris(?:is|es)|refugees?|evacuat(?:ion|ing|e[ds]?)|nuclear\s+(?:weapons?|arms|strikes?|warheads?|tests?|missiles?|threats?|deterren\w*|arsenals?|escalation|proliferation)|chemical\s+weapons?|biological\s+weapons?)\b/i;

export function collectEscalationSignals(protests, outages, newsClusters) {
  const signals = [];
  const now = Date.now();
  const windowMs = 48 * 60 * 60 * 1000;

  for (const p of protests) {
    const ts = typeof p.occurredAt === 'number' ? p.occurredAt : (p.occurredAt ? new Date(p.occurredAt).getTime() : now);
    if (now - ts > windowMs) continue;
    const pLat = p.location?.latitude ?? p.lat;
    const pLon = p.location?.longitude ?? p.lon;
    const code = normalizeToCode(p.country, pLat, pLon);
    if (!code) continue;
    const isGdelt = p.sourceType === 'UNREST_SOURCE_TYPE_GDELT';
    const severityMap = { SEVERITY_LEVEL_HIGH: 85, SEVERITY_LEVEL_MEDIUM: 55, SEVERITY_LEVEL_LOW: 30, high: 85, medium: 55, low: 30 };
    // GDELT rows are media-derived unrest signals (low individual severity 30 so
    // GDELT alone scores 13.5 < 20 and only fires on cross-domain convergence).
    const severity = isGdelt ? 30 : (severityMap[p.severity] ?? 30);
    const labelPrefix = isGdelt
      ? 'Unrest signal'
      : (UNREST_EVENT_LABELS[p.eventType] ?? 'Unrest event');
    signals.push({
      type: 'conflict_event',
      source: isGdelt ? 'gdelt' : 'signal-aggregator',
      severity,
      lat: pLat,
      lon: pLon,
      country: code,
      timestamp: ts,
      label: `${labelPrefix}: ${p.title || ''}`,
    });
  }

  for (const o of outages) {
    const ts = typeof o.detectedAt === 'number' ? o.detectedAt : (o.detectedAt ? new Date(o.detectedAt).getTime() : now);
    if (now - ts > windowMs) continue;
    const oLat = o.location?.latitude ?? o.lat;
    const oLon = o.location?.longitude ?? o.lon;
    if (oLat != null && oLon != null && oLat === 0 && oLon === 0) continue;
    const code = normalizeToCode(o.country, oLat, oLon);
    if (!code) continue;
    const severityMap = { OUTAGE_SEVERITY_TOTAL: 90, OUTAGE_SEVERITY_MAJOR: 70, OUTAGE_SEVERITY_PARTIAL: 40, total: 90, major: 70, partial: 40 };
    signals.push({
      type: 'escalation_outage',
      source: 'signal-aggregator',
      severity: severityMap[o.severity] ?? 30,
      lat: oLat,
      lon: oLon,
      country: code,
      timestamp: ts,
      label: `${o.severity || ''} outage: ${o.title || ''}`,
    });
  }

  for (const c of newsClusters) {
    if (!c.threat || c.threat.level === 'info' || c.threat.level === 'low') continue;
    const ts = c.lastUpdated ?? now;
    if (now - ts > windowMs) continue;
    if (!ESCALATION_KEYWORDS.test(c.primaryTitle)) continue;
    const severity = c.threat.level === 'critical' ? 85 : c.threat.level === 'high' ? 65 : 45;
    const rawCandidates = [
      ...(Array.isArray(c.countryCodes) ? c.countryCodes : []),
      ...matchCountryNamesInText(c.primaryTitle),
    ];
    const codes = [];
    const seen = new Set();
    for (const candidate of rawCandidates) {
      const resolved = normalizeToCode(candidate);
      if (resolved && !seen.has(resolved)) {
        seen.add(resolved);
        codes.push(resolved);
        if (codes.length >= 3) break;
      }
    }
    if (codes.length === 0) {
      const byCoords = normalizeToCode(undefined, c.lat, c.lon);
      if (byCoords) codes.push(byCoords);
    }
    // Only single-country headlines keep headline coords in the seeder (which
    // has centroids, not country borders); multi-country headlines omit coords
    // so one location is never averaged into another country's card centroid.
    const includeCoords = codes.length === 1;
    for (const code of codes) {
      signals.push({
        type: 'news_severity',
        source: 'analysis-core',
        severity,
        lat: includeCoords ? c.lat : undefined,
        lon: includeCoords ? c.lon : undefined,
        country: code,
        timestamp: ts,
        label: c.primaryTitle,
      });
    }
  }

  const conflictCountries = new Set(
    signals.filter(s => s.type === 'conflict_event').map(s => s.country).filter(Boolean),
  );
  return signals.filter(s => s.type !== 'escalation_outage' || conflictCountries.has(s.country));
}

export function generateEscalationTitle(cluster) {
  const types = new Set(cluster.map(s => s.type));
  const countries = [...new Set(cluster.map(s => s.country).filter(Boolean))];
  const countryLabel = countries[0] ? countryName(countries[0]) : 'Unknown';
  const parts = [];
  if (types.has('conflict_event')) parts.push('conflict');
  if (types.has('escalation_outage')) parts.push('comms disruption');
  if (types.has('news_severity')) parts.push('news escalation');
  return parts.length > 0
    ? `${parts.join(' + ')} \u2014 ${countryLabel}`
    : `Escalation signals \u2014 ${countryLabel}`;
}

// ── Adapter: Economic ───────────────────────────────────────
const SANCTIONS_KEYWORDS = /\b(sanctions?|sanctioned|tariffs?|embargo(?:es|ed)?|trade\s+wars?|bans?|banned|restrict(?:ions?|ed|ing)?|blockades?|blocked|seiz(?:e[ds]?|ures?)|freez(?:e|ing)\s+assets|export\s+controls?|blacklist(?:ed|ing|s)?|decoupl(?:e[ds]?|ing)|subsid(?:y|ies|iz(?:e[ds]?|ing))|dumping|countervail(?:ing)?|quotas?|lev(?:y|ies)|excise|retaliat(?:ion|ing|e[ds]?|ory)|currency\s+manipulat(?:ion|or)|capital\s+controls?|swift|cbdc|petrodollar|de-?dollar(?:iz(?:ation|ing|e[ds]?))?|opec|cartels?|price\s+caps?|oils?|crude|commodit(?:y|ies)|shortages?|stockpiles?|strategic\s+reserves?|supply\s+chains?|rare\s+earths?|chip\s+bans?|semiconductors?|economic\s+warfare|financial\s+weapons?)\b/i;

const COMMODITY_SYMBOLS = new Set([
  'CL=F', 'BZ=F', 'RB=F', 'HO=F', 'NG=F', 'TTF=F', 'MTF=F', 'URA', 'LIT',
  'GC=F', 'SI=F', 'HG=F', 'PL=F', 'PA=F', 'ALI=F',
  'ZW=F', 'ZC=F', 'ZS=F', 'ZR=F', 'KC=F', 'SB=F', 'CC=F', 'CT=F',
]);

const COMMODITY_DISPLAY_NAMES = {
  'CL=F': 'WTI Crude',
  'BZ=F': 'Brent Crude',
  'RB=F': 'Gasoline',
  'HO=F': 'Heating Oil',
  'NG=F': 'Natural Gas',
  'TTF=F': 'TTF Natural Gas',
  'MTF=F': 'Coal',
  'URA': 'Uranium',
  'LIT': 'Lithium',
  'GC=F': 'Gold',
  'SI=F': 'Silver',
  'HG=F': 'Copper',
  'PL=F': 'Platinum',
  'PA=F': 'Palladium',
  'ALI=F': 'Aluminum',
  'ZW=F': 'Wheat',
  'ZC=F': 'Corn',
  'ZS=F': 'Soybeans',
  'ZR=F': 'Rice',
  'KC=F': 'Coffee',
  'SB=F': 'Sugar',
  'CC=F': 'Cocoa',
  'CT=F': 'Cotton',
};

const MARKET_SYMBOL_ENTITY = {
  'CL=F': 'oil', 'BZ=F': 'oil', 'RB=F': 'oil', 'HO=F': 'oil',
  '0857.HK': 'oil', 'XOM': 'oil', 'CVX': 'oil', 'SHEL': 'oil', 'TTE': 'oil', 'BP': 'oil', '2222.SR': 'oil',
  'NG=F': 'gas', 'TTF=F': 'gas',
  'MTF=F': 'energy', 'URA': 'energy', 'LIT': 'energy',
  'GC=F': 'gold', 'SI=F': 'silver', 'HG=F': 'copper',
  'PL=F': 'commodity', 'PA=F': 'commodity', 'ALI=F': 'commodity',
  'ZW=F': 'wheat', 'ZC=F': 'commodity', 'ZS=F': 'commodity', 'ZR=F': 'commodity',
  'KC=F': 'commodity', 'SB=F': 'commodity', 'CC=F': 'commodity', 'CT=F': 'commodity',
  'EURUSD=X': 'currency', 'GBPUSD=X': 'currency', 'USDJPY=X': 'currency', 'USDCNY=X': 'currency',
  'USDINR=X': 'currency', 'AUDUSD=X': 'currency', 'USDCHF=X': 'currency', 'USDCAD=X': 'currency', 'USDTRY=X': 'currency',
  'NVDA': 'semiconductor', 'TSM': 'semiconductor', 'AVGO': 'semiconductor', 'ASML': 'semiconductor',
  'AMD': 'semiconductor', 'INTC': 'semiconductor', '005930.KS': 'semiconductor', 'MU': 'semiconductor', 'QCOM': 'semiconductor',
  'BTC': 'crypto', 'BTC-USD': 'crypto', 'ETH': 'crypto', 'ETH-USD': 'crypto',
  'BNB': 'crypto', 'SOL': 'crypto', 'XRP': 'crypto', 'ADA': 'crypto', 'DOGE': 'crypto', 'TRX': 'crypto', 'AVAX': 'crypto', 'LINK': 'crypto',
};

const ECONOMIC_ENTITY_PATTERNS = [
  ['oil', /\b(oil\s+prices?|crude|brent|wti|opec|oils?|petroleum|gasoline|heating\s+oil)\b/i],
  ['gas', /\b(gas\s+prices?|natural\s+gas|natgas|lng|gas)\b/i],
  ['semiconductor', /\b(semiconductors?|microchips?|chipmakers?|chip\s+(?:bans?|exports?|shortages?|wars?|curbs?|controls?)|(?:ai|computer|memory|silicon)\s+chips?|tsmc|nvidia|asml)\b/i],
  ['gold', /\b(gold|bullion)\b/i],
  ['silver', /\bsilver\b/i],
  ['copper', /\bcopper\b/i],
  ['wheat', /\b(wheat|grain)\b/i],
  ['crypto', /\b(bitcoin|ethereum|crypto(?:currenc(?:y|ies))?|stablecoins?)\b/i],
  ['energy', /\b(energy|coal|uranium|lithium)\b/i],
  ['commodity', /\b(commodit(?:y|ies)|cocoa|coffee|sugar|cotton|platinum|palladium|aluminum)\b/i],
  ['currency', /\b(currenc(?:y|ies)|fx|forex|exchange\s+rates?|petrodollar|de-?dollar(?:iz\w*)?|cbdc|capital\s+controls?|(?:us\s+|strong\s+|weak\s+)?(?:dollar|euro)\s+(?:index|falls?|rises?|surges?|plunges?|slides?|weakens?|strengthens?|hegemony|dominance|reserves?)|yuan|renminbi|yen|ruble)\b/i],
  ['supply chain', /\b(supply\s+chains?|rare\s+earths?|strategic\s+reserves?|stockpiles?)\b/i],
  ['sanctions', /\b(sanctions?|sanctioned|embargo(?:es|ed)?|blacklist(?:ed|ing|s)?|freez(?:e|ing)\s+assets|swift|economic\s+warfare|financial\s+weapons?)\b/i],
  ['trade', /\b(trade\s+wars?|tariffs?|export\s+controls?|quotas?|dumping|countervail(?:ing)?|trade)\b/i],
  ['central bank', /\b(central\s+banks?|federal\s+reserve|interest\s+rates?|inflation)\b/i],
];

export function matchEconomicEntity(text) {
  if (!text) return undefined;
  for (const [key, pattern] of ECONOMIC_ENTITY_PATTERNS) {
    if (pattern.test(text)) return key;
  }
  return undefined;
}

const SIGNIFICANT_CHANGE_PCT = 1.5;

export function collectEconomicSignals(markets, newsClusters) {
  const signals = [];
  const now = Date.now();
  const windowMs = 24 * 60 * 60 * 1000;

  for (const m of markets) {
    if (!Number.isFinite(m.price) || !Number.isFinite(m.change)) continue;
    const absPct = Math.abs(m.change);
    if (absPct < SIGNIFICANT_CHANGE_PCT) continue;
    const rawDisplay = m.display && m.display !== m.symbol ? m.display : undefined;
    const display = rawDisplay ?? COMMODITY_DISPLAY_NAMES[m.symbol] ?? (m.name && m.name !== m.symbol ? m.name : undefined) ?? m.display ?? m.symbol;
    const entityKey = MARKET_SYMBOL_ENTITY[m.symbol]
      ?? matchEconomicEntity(`${display ?? ''} ${m.name ?? ''}`);
    if (!entityKey) continue;
    const isCommodity = COMMODITY_SYMBOLS.has(m.symbol);
    const type = isCommodity ? 'commodity_spike' : 'market_move';
    signals.push({
      type,
      source: 'markets',
      severity: Math.min(100, absPct * 10),
      timestamp: now,
      label: `${display} ${m.change > 0 ? '+' : ''}${m.change.toFixed(1)}%`,
      entityKey,
      symbol: m.symbol,
      display,
      change: m.change,
    });
  }

  for (const c of newsClusters) {
    const ts = c.lastUpdated ?? now;
    if (now - ts > windowMs) continue;
    if (!SANCTIONS_KEYWORDS.test(c.primaryTitle)) continue;
    const severity = c.threat?.level === 'critical' ? 85 : c.threat?.level === 'high' ? 70 : 50;
    const rawCountry = (Array.isArray(c.countryCodes) && c.countryCodes[0])
      || matchCountryNamesInText(c.primaryTitle)[0];
    const country = normalizeToCode(rawCountry, c.lat, c.lon);
    signals.push({
      type: 'sanctions_news',
      source: 'analysis-core',
      severity,
      country,
      timestamp: ts,
      label: c.primaryTitle,
      entityKey: matchEconomicEntity(c.primaryTitle),
    });
  }

  return signals;
}

const KNOWN_ENTITIES = /\b(Iran|Russia|China|North Korea|Venezuela|Cuba|Syria|Myanmar|Belarus|Turkey|Saudi|OPEC|EU|USA?|United States|India)\b(?![A-Za-z])/gi;
// "us" is also a pronoun, so these count only in upper case.
const UPPERCASE_ONLY_ENTITIES = /^(?:EU|USA?)$/i;
const GENERIC_ENTITY_KEYS = new Set([
  'sanctions', 'trade', 'tariff', 'commodity', 'currency', 'energy',
  'embargo', 'semiconductor', 'crypto', 'inflation',
]);

export function generateEconomicTitle(cluster, entityKey) {
  const types = new Set(cluster.map(s => s.type));

  if (types.has('commodity_spike')) {
    const spikes = cluster
      .filter(s => s.type === 'commodity_spike')
      .sort((a, b) => Math.abs(b.change ?? 0) - Math.abs(a.change ?? 0));
    const names = spikes.map(s => s.display ?? s.symbol ?? s.label.split(' ')[0]).slice(0, 2);
    const change = spikes[0]?.change;
    const pctSuffix = change != null ? ` (${change > 0 ? '+' : ''}${change.toFixed(1)}%)` : '';
    const base = `${names.join('/')} spike${pctSuffix}`;
    if (types.has('sanctions_news')) return `${base} + sanctions`;
    return base;
  }

  if (types.has('sanctions_news')) {
    const labels = cluster.filter(s => s.type === 'sanctions_news').map(s => s.label);
    let qualifier = '';
    for (const label of labels) {
      for (const match of label.matchAll(KNOWN_ENTITIES)) {
        const name = match[1];
        if (!UPPERCASE_ONLY_ENTITIES.test(name) || name === name.toUpperCase()) { qualifier = name; break; }
      }
      if (qualifier) break;
    }
    if (!qualifier && entityKey && !GENERIC_ENTITY_KEYS.has(entityKey)) {
      qualifier = entityKey.charAt(0).toUpperCase() + entityKey.slice(1);
    }
    const sanctionsBase = qualifier ? `${qualifier} sanctions activity` : 'Sanctions activity';
    if (types.has('market_move')) {
      const movers = cluster
        .filter(s => s.type === 'market_move')
        .sort((a, b) => Math.abs(b.change ?? 0) - Math.abs(a.change ?? 0));
      const moverNames = movers.map(s => s.display ?? s.symbol ?? s.label.split(' ')[0]).slice(0, 2);
      return `${sanctionsBase} + ${moverNames.join('/')} disruption`;
    }
    return sanctionsBase;
  }

  if (types.has('market_move')) {
    const movers = cluster
      .filter(s => s.type === 'market_move')
      .sort((a, b) => Math.abs(b.change ?? 0) - Math.abs(a.change ?? 0));
    const names = movers.map(s => s.display ?? s.symbol ?? s.label.split(' ')[0]).slice(0, 2);
    return `Market disruption: ${names.join('/')}`;
  }

  const fallback = entityKey && !GENERIC_ENTITY_KEYS.has(entityKey)
    ? entityKey.charAt(0).toUpperCase() + entityKey.slice(1) : '';
  return fallback ? `Economic convergence: ${fallback}` : 'Economic convergence detected';
}

// ── Adapter: Disaster ───────────────────────────────────────
export function collectDisasterSignals(earthquakes, outages, protests) {
  const signals = [];
  const now = Date.now();
  const windowMs = 96 * 60 * 60 * 1000;

  for (const q of earthquakes) {
    const qLat = q.location?.latitude;
    const qLon = q.location?.longitude;
    if (!Number.isFinite(q.magnitude) || !Number.isFinite(qLat) || !Number.isFinite(qLon)) continue;
    const ts = q.occurredAt ?? now;
    if (now - ts > windowMs) continue;
    const severity = Math.min(100, Math.max(10, (q.magnitude - 1.5) * 17));
    signals.push({
      type: 'earthquake',
      source: q.source || 'usgs',
      severity,
      lat: qLat,
      lon: qLon,
      timestamp: ts,
      label: `M${q.magnitude.toFixed(1)} \u2014 ${q.place}`,
      magnitude: q.magnitude,
    });
  }

  const conflictWindowMs = 48 * 60 * 60 * 1000;
  const conflictCountries = new Set(
    (protests ?? [])
      .filter(p => p.sourceType !== 'UNREST_SOURCE_TYPE_GDELT')
      .filter(p => {
        const ts = typeof p.occurredAt === 'number' ? p.occurredAt : (p.occurredAt ? new Date(p.occurredAt).getTime() : now);
        return (now - ts) <= conflictWindowMs;
      })
      .map(p => normalizeToCode(p.country, p.location?.latitude ?? p.lat, p.location?.longitude ?? p.lon))
      .filter(Boolean),
  );

  for (const o of outages) {
    const ts = typeof o.detectedAt === 'number' ? o.detectedAt : (o.detectedAt ? new Date(o.detectedAt).getTime() : now);
    if (now - ts > windowMs) continue;
    const oLat = o.location?.latitude ?? o.lat;
    const oLon = o.location?.longitude ?? o.lon;
    const oCountry = normalizeToCode(o.country, oLat, oLon);
    if (oCountry && conflictCountries.has(oCountry)) continue;
    if (!Number.isFinite(oLat) || !Number.isFinite(oLon) || (oLat === 0 && oLon === 0)) continue;
    const severityMap = { OUTAGE_SEVERITY_TOTAL: 90, OUTAGE_SEVERITY_MAJOR: 70, OUTAGE_SEVERITY_PARTIAL: 40, total: 90, major: 70, partial: 40 };
    signals.push({
      type: 'infra_outage',
      source: 'signal-aggregator',
      severity: severityMap[o.severity] ?? 30,
      lat: oLat,
      lon: oLon,
      country: oCountry ?? o.country,
      timestamp: ts,
      label: `Infra outage: ${o.title || ''}`,
    });
  }

  return signals;
}

export function generateDisasterTitle(cluster) {
  const types = new Set(cluster.map(s => s.type));
  const parts = [];
  const strongestQuake = cluster
    .filter(s => s.type === 'earthquake')
    .reduce((max, s) => (!max || (s.magnitude ?? 0) > (max.magnitude ?? 0) ? s : max), undefined);
  if (strongestQuake) parts.push(`M${(strongestQuake.magnitude ?? 0).toFixed(1)} seismic`);
  if (types.has('infra_outage')) parts.push('infra disruption');
  const quakePlace = strongestQuake?.label?.split('\u2014')[1]?.trim();
  return parts.length > 0
    ? `Disaster cascade: ${parts.join(' + ')}${quakePlace ? ` \u2014 ${quakePlace}` : ''}`
    : 'Disaster convergence detected';
}

// ── Clustering ──────────────────────────────────────────────
// Same grid as CorrelationEngine.clusterByProximity (src/services/correlation-engine/engine.ts):
// cells are cellSizeDeg wide in both axes, and the column scan widens per row because a degree
// of longitude shrinks toward the poles.
export function clusterByProximity(signals, radiusKm) {
  // A non-positive radius would make the column span infinite.
  if (signals.length === 0 || !(radiusKm > 0)) return [];
  const DEG_PER_KM_LAT = 1 / 111;
  const EARTH_RADIUS_KM = 6371; // the radius haversineKm uses
  const cellSizeDeg = radiusKm * DEG_PER_KM_LAT;
  const maxColSpan = Math.ceil(360 / cellSizeDeg);
  const sinHalfRadius = Math.sin(radiusKm / EARTH_RADIUS_KM / 2);
  // Neighbours lie in rows row-1..row+1; for two points at |lat| <= maxAbsLat within radiusKm,
  // haversine gives sin(dLon / 2) <= sin(radiusKm / 2R) / cos(maxAbsLat).
  const colSpanForRow = (row) => {
    const maxAbsLat = Math.min(90, Math.max(
      Math.abs((row - 1) * cellSizeDeg),
      Math.abs((row + 2) * cellSizeDeg),
    ));
    const ratio = sinHalfRadius / Math.cos(maxAbsLat * Math.PI / 180);
    if (!(ratio < 1)) return maxColSpan;
    const maxDeltaLonDeg = 2 * Math.asin(ratio) * 180 / Math.PI;
    return Math.min(maxColSpan, Math.ceil(maxDeltaLonDeg / cellSizeDeg + 1e-9));
  };
  const parent = signals.map((_, i) => i);
  const find = (i) => {
    while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; }
    return i;
  };
  const union = (a, b) => {
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  };
  const grid = new Map();
  const validIndices = [];
  for (let i = 0; i < signals.length; i++) {
    const s = signals[i];
    if (s.lat == null || s.lon == null) continue;
    validIndices.push(i);
    const cellRow = Math.floor(s.lat / cellSizeDeg);
    const cellCol = Math.floor(s.lon / cellSizeDeg);
    const key = `${cellRow}:${cellCol}`;
    const list = grid.get(key);
    if (list) list.push(i); else grid.set(key, [i]);
  }
  for (const [key, indices] of grid) {
    const sep = key.indexOf(':');
    const row = Number(key.slice(0, sep));
    const col = Number(key.slice(sep + 1));
    const colSpan = colSpanForRow(row);
    for (let dr = -1; dr <= 1; dr++) {
      for (let dc = -colSpan; dc <= colSpan; dc++) {
        const neighbors = grid.get(`${row + dr}:${col + dc}`);
        if (!neighbors) continue;
        for (const i of indices) {
          const si = signals[i];
          for (const j of neighbors) {
            if (i >= j) continue;
            const sj = signals[j];
            if (haversineKm(si.lat, si.lon, sj.lat, sj.lon) <= radiusKm) union(i, j);
          }
        }
      }
    }
  }
  const clusterMap = new Map();
  for (const i of validIndices) {
    const root = find(i);
    const list = clusterMap.get(root);
    if (list) list.push(signals[i]); else clusterMap.set(root, [signals[i]]);
  }
  const clusters = [];
  for (const sigs of clusterMap.values()) {
    if (sigs.length >= 2) clusters.push({ signals: sigs });
  }
  return clusters;
}

function clusterByCountry(signals) {
  const byCountry = new Map();
  for (const s of signals) {
    if (!s.country) continue;
    const list = byCountry.get(s.country) ?? [];
    list.push(s);
    byCountry.set(s.country, list);
  }
  const clusters = [];
  for (const [country, sigs] of byCountry) {
    if (sigs.length < 2) continue;
    clusters.push({ signals: sigs, country });
  }
  return clusters;
}

export function clusterByEntity(signals) {
  const tokenMap = new Map();
  for (const s of signals) {
    const matchedKey = s.entityKey || matchEconomicEntity(s.label);
    if (!matchedKey) continue;
    const list = tokenMap.get(matchedKey) ?? [];
    list.push(s);
    tokenMap.set(matchedKey, list);
  }
  const clusters = [];
  for (const [key, sigs] of tokenMap) {
    if (sigs.length < 2) continue;
    clusters.push({ signals: sigs, entityKey: key });
  }
  return clusters;
}

// ── Scoring ─────────────────────────────────────────────────
// Returns ALL scored clusters (un-thresholded). Callers apply the threshold
// filter so observability logs can report `topScore` even when zero cards
// pass — distinguishing "clusters formed, score below threshold" from
// "no clusters formed at all" without re-running the scoring pass.
function scoreClusters(clusters, weights, _threshold) {
  return clusters
    .map(cluster => {
      const perType = new Map();
      for (const s of cluster.signals) {
        const current = perType.get(s.type) ?? 0;
        perType.set(s.type, Math.max(current, s.severity));
      }
      let weightedSum = 0;
      for (const [type, severity] of perType) {
        weightedSum += severity * (weights[type] ?? 0);
      }
      const diversityBonus = Math.min(30, Math.max(0, (perType.size - 2)) * 12);
      const score = Math.min(100, weightedSum + diversityBonus);

      let centroidLat, centroidLon;
      const geoSignals = cluster.signals.filter(s => s.lat != null && s.lon != null);
      if (geoSignals.length > 0) {
        centroidLat = geoSignals.reduce((sum, s) => sum + s.lat, 0) / geoSignals.length;
        const toRad = Math.PI / 180;
        let sinSum = 0, cosSum = 0;
        for (const s of geoSignals) {
          sinSum += Math.sin(s.lon * toRad);
          cosSum += Math.cos(s.lon * toRad);
        }
        centroidLon = Math.atan2(sinSum, cosSum) * (180 / Math.PI);
      }

      const countries = [...new Set(cluster.signals.map(s => s.country).filter(Boolean))];
      const key = cluster.country ?? cluster.entityKey ?? `${centroidLat?.toFixed(1)},${centroidLon?.toFixed(1)}`;

      return { cluster, score, countries, centroidLat, centroidLon, key };
    });
}

// ── Card Generation ─────────────────────────────────────────
function toCard(scored, domain, titleFn) {
  const location = scored.centroidLat != null && scored.centroidLon != null
    ? { lat: scored.centroidLat, lon: scored.centroidLon, label: scored.key }
    : undefined;
  const title = titleFn(scored.cluster.signals, scored.cluster.entityKey, location);

  const signals = scored.cluster.signals.map(s => ({
    type: s.type,
    source: s.source,
    severity: s.severity,
    lat: s.lat,
    lon: s.lon,
    country: s.country,
    timestamp: s.timestamp,
    label: s.label,
  }));

  return {
    id: `${domain}:${scored.key}`,
    domain,
    title,
    score: Math.round(scored.score),
    signals,
    location,
    countries: scored.countries,
    trend: 'stable',
    timestamp: Date.now(),
  };
}

// ── Domain configs ──────────────────────────────────────────
const DOMAINS = {
  military: {
    weights: { military_flight: 0.40, ais_gap: 0.30, military_vessel: 0.30 },
    clusterMode: 'geographic',
    spatialRadius: 500,
    threshold: 20,
    titleFn: generateMilitaryTitle,
  },
  escalation: {
    weights: { conflict_event: 0.45, escalation_outage: 0.25, news_severity: 0.30 },
    clusterMode: 'country',
    threshold: 20,
    titleFn: generateEscalationTitle,
  },
  economic: {
    weights: { market_move: 0.35, sanctions_news: 0.30, commodity_spike: 0.35 },
    clusterMode: 'entity',
    threshold: 20,
    titleFn: generateEconomicTitle,
  },
  disaster: {
    weights: { earthquake: 0.55, infra_outage: 0.45 },
    clusterMode: 'geographic',
    spatialRadius: 500,
    threshold: 20,
    titleFn: generateDisasterTitle,
  },
};

export function computeDomainInputCompleteness(data) {
  const safe = data && typeof data === 'object' ? data : {};
  return {
    military: safe['military:flights:v1'] != null || safe['military:flights:stale:v1'] != null,
    escalation:
      safe['unrest:events:v1'] != null
      && safe['infra:outages:v1'] != null
      && safe['news:insights:v1'] != null
      && safe['news:insights:v1:pool'] != null,
    economic:
      safe['market:stocks-bootstrap:v1'] != null
      && safe['market:commodities-bootstrap:v1'] != null
      && safe['market:crypto:v1'] != null
      && safe['news:insights:v1'] != null
      && safe['news:insights:v1:pool'] != null,
    disaster:
      safe['seismology:earthquakes:v1'] != null
      && safe['infra:outages:v1'] != null
      && safe['unrest:events:v1'] != null,
  };
}

// ── Main ────────────────────────────────────────────────────
async function computeCorrelation() {
  const runtimeMode = await readCorrelationRuntimeMode();
  console.log(`  [Correlation] runtime mode=${runtimeMode}`);

  const data = await fetchInputData();

  const hasAnyData = INPUT_KEYS.some(k => data[k] != null);
  if (!hasAnyData) throw new Error('No input data available in Redis');

  const flights = data['military:flights:v1']?.flights
    ?? data['military:flights:stale:v1']?.flights
    ?? data['military:flights:v1'] ?? data['military:flights:stale:v1'] ?? [];
  const rawFlights = Array.isArray(flights) ? flights : [];

  const protestData = data['unrest:events:v1'];
  const protests = protestData?.events ?? (Array.isArray(protestData) ? protestData : []);

  const outageData = data['infra:outages:v1'];
  const outages = outageData?.outages ?? (Array.isArray(outageData) ? outageData : []);

  const quakeData = data['seismology:earthquakes:v1'];
  const earthquakes = quakeData?.earthquakes ?? (Array.isArray(quakeData) ? quakeData : []);

  const stockQuotes = data['market:stocks-bootstrap:v1']?.quotes ?? [];
  const commodityQuotes = data['market:commodities-bootstrap:v1']?.quotes ?? [];
  const cryptoQuotes = data['market:crypto:v1']?.quotes ?? [];
  const allMarkets = [...stockQuotes, ...commodityQuotes, ...cryptoQuotes];

  const insights = data['news:insights:v1'];
  const insightPool = data['news:insights:v1:pool'];
  const rawStories = [];
  const seenStoryTitles = new Set();
  const pushStories = (list, fallbackGeneratedAt) => {
    for (const s of list ?? []) {
      if (!s?.primaryTitle || seenStoryTitles.has(s.primaryTitle)) continue;
      seenStoryTitles.add(s.primaryTitle);
      const parsedPub = typeof s.pubDate === 'number'
        ? s.pubDate
        : (s.pubDate ? new Date(s.pubDate).getTime() : NaN);
      const fallbackTs = fallbackGeneratedAt ? new Date(fallbackGeneratedAt).getTime() : Date.now();
      rawStories.push({
        primaryTitle: s.primaryTitle,
        threat: { level: s.threatLevel ?? 'moderate' },
        lastUpdated: Number.isFinite(parsedPub) ? parsedPub : (Number.isFinite(fallbackTs) ? fallbackTs : Date.now()),
        lat: s.lat,
        lon: s.lon,
        countryCodes: Array.isArray(s.countryCodes)
          ? s.countryCodes
          : (s.countryCode ? [s.countryCode] : undefined),
      });
    }
  };
  pushStories(insightPool?.stories, insightPool?.generatedAt);
  pushStories(insights?.topStories, insights?.generatedAt);
  const newsClusters = rawStories;

  // Observability — raw inputs at the seam between fetchInputData and the
  // per-domain pipelines. Without this it was impossible to tell whether
  // 0-card domains meant "no input signals" vs "scored too low against
  // threshold" vs "no clusters formed". news-with-coords is broken out
  // because escalation/disaster spatial paths depend on it.
  const newsWithCoords = newsClusters.filter(c => c.lat != null && c.lon != null).length;
  console.log(
    `  [Correlation] inputs: flights=${rawFlights.length} protests=${protests.length} ` +
    `outages=${outages.length} quakes=${earthquakes.length} markets=${allMarkets.length} ` +
    `news=${newsClusters.length} (${newsWithCoords} with lat/lon)`,
  );

  const result = {
    military: [],
    escalation: [],
    economic: [],
    disaster: [],
    domainInputsComplete: computeDomainInputCompleteness(data),
    computedAt: Date.now(),
  };

  // Helper — apply threshold + emit one diagnostic line per domain.
  // Logs signals, clusters, topScore (max regardless of threshold), and
  // cards (count clearing threshold). topScore=0 when no clusters formed,
  // distinguishing "scoring rejected everything" from "nothing to score".
  const buildDomain = (domain, signals, _clusters, scored, threshold, titleFn) => {
    const topScore = scored.length > 0
      ? Math.round(Math.max(...scored.map(s => s.score)))
      : 0;
    const passing = scored.filter(s => s.score >= threshold);
    const cards = passing.map(s => toCard(s, domain, titleFn)).sort((a, b) => b.score - a.score);
    console.log(
      `  [Correlation] ${domain.padEnd(10)} signals=${signals.length} ` +
      `clusters=${scored.length} topScore=${topScore} threshold=${threshold} cards=${cards.length}`,
    );
    return cards;
  };

  // Military
  const milSignals = collectMilitarySignals(rawFlights);
  const milClusters = clusterByProximity(milSignals, 500);
  const milScored = scoreClusters(milClusters, DOMAINS.military.weights, DOMAINS.military.threshold);
  result.military = buildDomain('military', milSignals, milClusters, milScored, DOMAINS.military.threshold, generateMilitaryTitle);

  // Escalation
  const escSignals = collectEscalationSignals(protests, outages, newsClusters);
  const escClusters = clusterByCountry(escSignals);
  const escScored = scoreClusters(escClusters, DOMAINS.escalation.weights, DOMAINS.escalation.threshold);
  result.escalation = buildDomain('escalation', escSignals, escClusters, escScored, DOMAINS.escalation.threshold, generateEscalationTitle);

  // Economic
  const ecoSignals = collectEconomicSignals(allMarkets, newsClusters);
  const ecoClusters = clusterByEntity(ecoSignals);
  const ecoScored = scoreClusters(ecoClusters, DOMAINS.economic.weights, DOMAINS.economic.threshold);
  result.economic = buildDomain('economic', ecoSignals, ecoClusters, ecoScored, DOMAINS.economic.threshold, generateEconomicTitle);

  // Disaster
  const disSignals = collectDisasterSignals(earthquakes, outages, protests);
  const disClusters = clusterByProximity(disSignals, 500);
  const disScored = scoreClusters(disClusters, DOMAINS.disaster.weights, DOMAINS.disaster.threshold);
  result.disaster = buildDomain('disaster', disSignals, disClusters, disScored, DOMAINS.disaster.threshold, generateDisasterTitle);

  return result;
}

export function declareRecords(data) {
  return CORRELATION_CARD_DOMAINS.reduce((total, domain) => {
    const cards = data?.[domain];
    return total + (Array.isArray(cards) ? cards.length : 0);
  }, 0);
}

export function hasCompleteDomainInputs(data) {
  return (
    data?.domainInputsComplete != null
    && typeof data.domainInputsComplete === 'object'
    && CORRELATION_CARD_DOMAINS.every((domain) => data.domainInputsComplete[domain] === true)
  );
}

export function validateFn(data) {
  return (
    data != null &&
    typeof data === 'object' &&
    CORRELATION_CARD_DOMAINS.every((domain) => Array.isArray(data[domain])) &&
    (declareRecords(data) >= MIN_CORRELATION_CARDS || hasCompleteDomainInputs(data))
  );
}

if (process.argv[1]?.endsWith('seed-correlation.mjs')) {
  runSeed('correlation', 'cards', CANONICAL_KEY, computeCorrelation, {
    ttlSeconds: CACHE_TTL,
    sourceVersion: 'correlation-engine-v1',
    validateFn,
    recordCount: declareRecords,
    zeroIsValid: true,
    emptyDataIsFailure: true,
    extraKeys: [
      { key: 'correlation:military:v1', ttl: CACHE_TTL },
      { key: 'correlation:escalation:v1', ttl: CACHE_TTL },
      { key: 'correlation:economic:v1', ttl: CACHE_TTL },
      { key: 'correlation:disaster:v1', ttl: CACHE_TTL },
    ].map(ek => ({
      key: ek.key,
      ttl: ek.ttl,
      transform: (data) => data[ek.key.split(':')[1]],
    })),
  
    declareRecords,
    schemaVersion: 1,
    maxStaleMin: 30,
  }).catch((err) => {
    const _cause = err.cause ? ` (cause: ${err.cause.message || err.cause.code || err.cause})` : ''; console.error('FATAL:', (err.message || err) + _cause);
    process.exit(1);
  });
}
