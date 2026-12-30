#!/usr/bin/env node
// seed-hormuz-monitor.mjs — Live Strait of Hormuz & Bab el-Mandeb AIS Monitor
//
// Collects 30-minute AIS vessel crossings, oil/gas/dry-cargo export estimates,
// Fujairah pipeline bypass loadings, Gulf of Oman ship-to-ship (STS) transfers,
// and Bab el-Mandeb transits from hormuz.data-tracking.net (CC BY 4.0 + direct
// operator permission).
//
// Commercial-safe sanctions screening: intentionally omits /api/sanctioned_vessels
// (which wraps OpenSanctions CC BY-NC 4.0) and instead screens observed crossings,
// Fujairah berth calls, and STS transfers against WorldMonitor's own seeded
// primary government sanctions index (`sanctions:entities:v1`).
//
// Redis key: supply_chain:hormuz_monitor:v1
// Cron: every 30 minutes (*/30 * * * *)
// TTL: 86400s (24h — well above 120m maxStaleMin)

import { createHash } from 'node:crypto';
import { loadEnvFile, CHROME_UA, runSeed } from './_seed-utils.mjs';
import { buildEnvelope } from './_seed-envelope-source.mjs';
import { SANCTIONS_SOURCE_VERSION } from './_sema-sanctions.mjs';
import { getOptionalUpstashCreds, upstashCommand } from './_upstash-rest.mjs';
import { isMainModule } from './lib/main-module.mjs';

const BASE_URL = 'https://hormuz.data-tracking.net';
const BBL_PER_MBD = 1_000_000;
const KG_PER_KT = 1_000;
const PREWAR_STRAIT_MBD = 20.0;
const PREWAR_FUJAIRAH_MBD = 1.2;
const PREWAR_TOTAL_MBD = 21.2;
const SANCTIONS_KEY = 'sanctions:entities:v1';
// Disposable consumer cache, never a seed or an independent freshness signal.
const LOOKUP_KEY = 'cache:hormuz:sanctions:v1';
const LOOKUP_MAX_BYTES = 512 * 1024;
const LOOKUP_TTL_SECONDS = 8 * 3600;
// At most three optional operations alongside the 15s full read, within the
// 20s budget of the other optional feeds fetched in parallel.
const LOOKUP_OPTIONS = { timeoutMs: 1_000 };
const BYPASS_RECENT_WINDOW_MS = 7 * 86_400_000;

function parseCoord(v, min, max) {
  if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}

export const canonicalKey = 'supply_chain:hormuz_monitor:v1';
export const activationKey = 'seed-activated:supply-chain:hormuz-monitor';

const num = (v, fallback = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

const optNum = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const round2 = (v) => Math.round(num(v) * 100) / 100;
const round1 = (v) => Math.round(num(v) * 10) / 10;

const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

function isIsoDay(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function normalizeVesselName(value) {
  if (typeof value !== 'string') return '';
  return value
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function buildSanctionsLookup(rawEntities) {
  const imos = new Set();
  const names = new Set();
  if (!Array.isArray(rawEntities)) return { imos, names, loaded: false };
  for (const entry of rawEntities) {
    if (!entry || typeof entry !== 'object') continue;
    const et = typeof entry.et === 'string' ? entry.et.toLowerCase() : '';
    const isVessel = !et || et === 'vessel' || et === 'ship' || et === 'unknown';
    if (Array.isArray(entry.ids)) {
      for (const id of entry.ids) {
        if (typeof id === 'string') {
          const m = /^imo:(\d{7,8})$/i.exec(id.trim());
          if (m) imos.add(m[1]);
        }
      }
    }
    if (!isVessel) continue;
    const primary = normalizeVesselName(entry.name);
    if (primary.length >= 4) names.add(primary);
    if (Array.isArray(entry.al)) {
      for (const alias of entry.al) {
        const norm = normalizeVesselName(alias);
        if (norm.length >= 4) names.add(norm);
      }
    }
  }
  return { imos, names, loaded: imos.size > 0 || names.size > 0 };
}

export function isVesselSanctioned(lookup, { imo, name } = {}) {
  if (!lookup?.loaded) return false;
  if (imo) {
    const digits = String(imo).replace(/\D/g, '');
    if (digits.length >= 7 && digits.length <= 8 && lookup.imos.has(digits)) return true;
  }
  const norm = normalizeVesselName(name);
  return norm.length >= 4 && lookup.names.has(norm);
}

function trailingWindowAvg(rows, valueFn, windowDays = 7, endDate = null) {
  if (!Array.isArray(rows) || rows.length === 0) return 0;
  // Average over a fixed N-day window ending at one shared reporting date (derived from
  // lastPoll when available) so sparse routes never mix different calendar weeks and
  // days with zero activity count as 0 rather than inflating the mean.
  const byDate = new Map();
  let latest = '';
  for (const row of rows) {
    if (!isIsoDay(row?.date)) continue;
    byDate.set(row.date, num(valueFn(row)));
    if (row.date > latest) latest = row.date;
  }
  const anchor = isIsoDay(endDate) ? endDate : latest;
  if (!anchor) return 0;
  const endMs = Date.parse(`${anchor}T00:00:00Z`);
  let total = 0;
  for (let i = 0; i < windowDays; i++) {
    const day = new Date(endMs - i * 86_400_000).toISOString().slice(0, 10);
    total += byDate.get(day) ?? 0;
  }
  return total / windowDays;
}

function normalizeCrossingsDaily(raw) {
  if (!Array.isArray(raw)) return [];
  const byDate = new Map();
  for (const row of raw) {
    const day = row?.day;
    if (!isIsoDay(day)) continue;
    const entry = byDate.get(day) ?? { date: day, inbound: 0, outbound: 0, inStrait: 0 };
    const count = Math.max(0, Math.round(num(row.count)));
    if (row.direction === 'inbound') entry.inbound = count;
    else if (row.direction === 'outbound') entry.outbound = count;
    else if (row.direction === 'in_strait') entry.inStrait = count;
    byDate.set(day, entry);
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

function normalizeOilDaily(raw) {
  const days = Array.isArray(raw?.days) ? raw.days : [];
  return days
    .filter(r => isIsoDay(r?.day))
    .map(r => {
      const crudeBarrels = Math.max(0, Math.round(num(r.crude?.barrels)));
      const petrochemBarrels = Math.max(0, Math.round(num(r.petrochem?.barrels)));
      const totalBarrels = Math.max(0, Math.round(num(r.total_barrels, crudeBarrels + petrochemBarrels)));
      const ships = Math.max(0, Math.round(num(r.crude?.ships) + num(r.petrochem?.ships)));
      return { date: r.day, crudeBarrels, petrochemBarrels, totalBarrels, ships };
    })
    .sort((a, b) => a.date.localeCompare(b.date));
}

function normalizeGasDaily(raw) {
  const days = Array.isArray(raw?.days) ? raw.days : [];
  return days
    .filter(r => isIsoDay(r?.day))
    .map(r => ({
      date: r.day,
      tons: Math.max(0, Math.round(num(r.tons))),
      ships: Math.max(0, Math.round(num(r.ships))),
    }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

function normalizeDryCargoDaily(raw) {
  const days = Array.isArray(raw?.days) ? raw.days : [];
  return days
    .filter(r => isIsoDay(r?.day))
    .map(r => ({
      date: r.day,
      inTons: Math.max(0, Math.round(num(r.in_tons))),
      outTons: Math.max(0, Math.round(num(r.out_tons))),
      totalTons: Math.max(0, Math.round(num(r.tons, num(r.in_tons) + num(r.out_tons)))),
      ships: Math.max(0, Math.round(num(r.ships))),
    }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

function normalizeFujairahDaily(raw) {
  const days = Array.isArray(raw?.days) ? raw.days : [];
  return days
    .filter(r => isIsoDay(r?.day))
    .map(r => ({
      date: r.day,
      barrels: Math.max(0, Math.round(num(r.barrels))),
      calls: Math.max(0, Math.round(num(r.calls))),
    }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

function normalizeStsExportsDaily(raw) {
  const days = Array.isArray(raw?.sts?.exports) ? raw.sts.exports : [];
  return days
    .filter(r => isIsoDay(r?.day))
    .map(r => ({
      date: r.day,
      barrels: Math.max(0, Math.round(num(r.barrels))),
      transfers: Math.max(0, Math.round(num(r.transfers))),
    }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

function isRecentTimestamp(candidates, anchorMs, windowMs = BYPASS_RECENT_WINDOW_MS) {
  if (!Number.isFinite(anchorMs)) return true;
  const list = Array.isArray(candidates) ? candidates : [candidates];
  for (const ts of list) {
    const ms = typeof ts === 'string' && ts.trim() ? Date.parse(ts) : NaN;
    if (Number.isFinite(ms)) return anchorMs - ms <= windowMs;
  }
  return false;
}

function normalizeFujairahCalls(raw, sanctions, anchorMs) {
  const calls = Array.isArray(raw?.calls) ? raw.calls : [];
  const out = [];
  for (const c of calls) {
    if (out.length >= 40) break;
    const status = str(c?.status) ?? 'unknown';
    // Upstream classifies midsize port calls separately and excludes them from oil bypass counts.
    if (status === 'port_midsize') continue;
    const isActive = status === 'loading' || status === 'laden' || !str(c?.left);
    if (!isActive && !isRecentTimestamp([c?.left, c?.arrived], anchorMs)) continue;
    const lat = parseCoord(c?.lat, -90, 90);
    const lon = parseCoord(c?.lon, -180, 180);
    if (lat === null || lon === null) continue;
    const name = str(c.name) ?? 'Unknown';
    const mmsi = str(c.ais_mmsi ?? c.mmsi);
    out.push({
      name,
      mmsi,
      flag: str(c.flag),
      dwt: optNum(c.dwt),
      barrels: Math.max(0, Math.round(num(c.barrels))),
      hours: round1(num(c.hours)),
      lat,
      lon,
      status,
      destination: str(c.destination),
      arrived: str(c.arrived),
      left: str(c.left),
      sanctioned: isVesselSanctioned(sanctions, { name }),
    });
  }
  return out;
}

function normalizeStsTransfers(raw, sanctions, anchorMs) {
  const transfers = Array.isArray(raw?.sts?.transfers) ? raw.sts.transfers : [];
  const normalizeShip = (s) => s && typeof s === 'object' ? {
    name: str(s.name) ?? 'Unknown',
    flag: str(s.flag),
    dwt: optNum(s.dwt),
    imo: str(s.imo),
    category: str(s.category),
  } : null;

  const out = [];
  for (const t of transfers) {
    if (out.length >= 40) break;
    const open = Boolean(t?.open);
    if (!open && !isRecentTimestamp([t?.departed, t?.end, t?.start], anchorMs)) continue;
    const lat = parseCoord(t?.lat, -90, 90);
    const lon = parseCoord(t?.lon, -180, 180);
    if (lat === null || lon === null) continue;
    const big = normalizeShip(t.big);
    const small = normalizeShip(t.small);
    const sanctioned = Boolean(
      (big && isVesselSanctioned(sanctions, { imo: big.imo, name: big.name })) ||
      (small && isVesselSanctioned(sanctions, { imo: small.imo, name: small.name })),
    );
    out.push({
      area: str(t.area) ?? `${lat.toFixed(2)}, ${lon.toFixed(2)}`,
      lat,
      lon,
      barrels: Math.max(0, Math.round(num(t.barrels))),
      newBarrels: Math.max(0, Math.round(num(t.new_barrels))),
      hours: round1(num(t.hours)),
      closestM: optNum(t.closest_m),
      kind: str(t.kind) ?? 'transfer',
      open,
      start: str(t.start),
      end: str(t.end),
      departed: str(t.departed),
      big,
      small,
      sanctioned,
    });
  }
  return out;
}

function normalizeCrossingsList(raw, sanctions, limit = 50) {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, limit).map(c => {
    const name = str(c?.ship_name) ?? 'Unknown';
    return {
      crossingId: optNum(c?.crossing_id),
      name,
      aisMmsi: str(c?.ais_mmsi),
      flag: str(c?.flag),
      dwt: optNum(c?.dwt),
      category: str(c?.ship_category) ?? 'Unknown',
      direction: str(c?.direction) ?? 'unknown',
      transitPath: str(c?.transit_path),
      gapHours: optNum(c?.gap_hours),
      destination: str(c?.destination),
      detectedAt: str(c?.detected_at),
      sanctioned: isVesselSanctioned(sanctions, { name }),
    };
  });
}

function normalizeBabDaily(raw) {
  const days = Array.isArray(raw?.days) ? raw.days : [];
  return days
    .filter(r => isIsoDay(r?.day))
    .map(r => ({
      date: r.day,
      northbound: Math.max(0, Math.round(num(r.northbound))),
      southbound: Math.max(0, Math.round(num(r.southbound))),
      inStrait: Math.max(0, Math.round(num(r.in_strait))),
      ships: Math.max(0, Math.round(num(r.ships))),
      oilBarrels: Math.max(0, Math.round(num(r.oil_bbl))),
      oilNorthBarrels: Math.max(0, Math.round(num(r.oil_north_bbl))),
      oilSouthBarrels: Math.max(0, Math.round(num(r.oil_south_bbl))),
      gasTons: Math.max(0, Math.round(num(r.gas_tons))),
    }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

export function lastCompleteUtcDay(ts) {
  if (typeof ts !== 'string' || !ts.trim()) return null;
  const ms = Date.parse(ts);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  // Upstream daily tables include today's partial UTC day; anchor 7-day averages to
  // the last complete UTC day so averages don't dip ~14% every midnight UTC.
  const utcDayStartMs = Date.UTC(
    new Date(ms).getUTCFullYear(),
    new Date(ms).getUTCMonth(),
    new Date(ms).getUTCDate(),
  );
  return new Date(utcDayStartMs - 86_400_000).toISOString().slice(0, 10);
}

export function normalizeMonitorPayload(sources, sanctionsRaw = null, nowMs = Date.now()) {
  const { summary, crossingsDaily, oilDaily, gasDaily, bypass, dryCargo, crossings, babSummary, babDaily, babCrossings } = sources ?? {};
  const lastPoll = str(summary?.last_poll);
  const pollMs = lastPoll ? Date.parse(lastPoll) : NaN;
  if (!summary || typeof summary !== 'object' || !lastPoll || !Number.isFinite(pollMs) || pollMs <= 0) {
    throw new Error('Invalid Hormuz monitor summary: missing or invalid last_poll');
  }

  const sanctions = sanctionsRaw?.imos instanceof Set && sanctionsRaw.names instanceof Set
    ? sanctionsRaw : buildSanctionsLookup(sanctionsRaw);
  const dailyCrossings = normalizeCrossingsDaily(crossingsDaily);
  const dailyOil = normalizeOilDaily(oilDaily);
  const dailyGas = normalizeGasDaily(gasDaily);
  const dailyDryCargo = normalizeDryCargoDaily(dryCargo);
  const dailyFujairah = normalizeFujairahDaily(bypass);
  const dailyStsExports = normalizeStsExportsDaily(bypass);
  const allCrossings = Array.isArray(crossings) ? normalizeCrossingsList(crossings, sanctions, crossings.length) : null;
  const recentCrossings = allCrossings ? allCrossings.slice(0, 50) : [];
  const sanctionedCrossings24h = allCrossings === null
    ? null
    : (sanctions.loaded ? allCrossings.filter(c => c.sanctioned).length : 0);

  const reportingEndDate = lastCompleteUtcDay(lastPoll);
  const strait24hMbd = round2(num(summary.oil_export_barrels) / BBL_PER_MBD);
  const strait7dAvgMbd = round2(trailingWindowAvg(dailyOil, r => r.totalBarrels, 7, reportingEndDate) / BBL_PER_MBD);
  const fujairah24hMbd = round2(num(bypass?.period_barrels) / BBL_PER_MBD);
  const fujairah7dAvgMbd = round2(trailingWindowAvg(dailyFujairah, r => r.barrels, 7, reportingEndDate) / BBL_PER_MBD);
  const stsExports24hMbd = round2(num(bypass?.sts_export_period_barrels) / BBL_PER_MBD);
  const stsExports7dAvgMbd = round2(trailingWindowAvg(dailyStsExports, r => r.barrels, 7, reportingEndDate) / BBL_PER_MBD);
  const totalMeasured24hMbd = round2(strait24hMbd + fujairah24hMbd + stsExports24hMbd);
  const totalMeasured7dAvgMbd = round2(strait7dAvgMbd + fujairah7dAvgMbd + stsExports7dAvgMbd);

  const gas7dAvgKt = round1(trailingWindowAvg(dailyGas, r => r.tons, 7, reportingEndDate) / KG_PER_KT);
  const dryIn24hKt = round1(num(dryCargo?.period?.in_tons) / KG_PER_KT);
  const dryOut24hKt = round1(num(dryCargo?.period?.out_tons) / KG_PER_KT);
  const dryCargo24hKt = round1(dryIn24hKt + dryOut24hKt);
  const dryCargo7dAvgKt = round1(trailingWindowAvg(dailyDryCargo, r => r.totalTons, 7, reportingEndDate) / KG_PER_KT);

  const babDailyNorm = normalizeBabDaily(babDaily);
  const babEndDate = lastCompleteUtcDay(babSummary?.last_poll) ?? reportingEndDate;
  const babOil7dAvgMbd = round2(trailingWindowAvg(babDailyNorm, r => r.oilBarrels, 7, babEndDate) / BBL_PER_MBD);

  const bab = babSummary && typeof babSummary === 'object' && str(babSummary.last_poll) ? {
    lastPoll: str(babSummary.last_poll),
    summary: {
      periodHours: Math.max(1, Math.round(num(babSummary.period_hours, 24))),
      totalCrossings: Math.max(0, Math.round(num(babSummary.total_crossings))),
      northbound: Math.max(0, Math.round(num(babSummary.northbound))),
      southbound: Math.max(0, Math.round(num(babSummary.southbound))),
      inStrait: Math.max(0, Math.round(num(babSummary.in_strait))),
      redSeaShips: Math.max(0, Math.round(num(babSummary.red_sea_ships))),
      gulfOfAdenShips: Math.max(0, Math.round(num(babSummary.gulf_of_aden_ships))),
      totalShips: Math.max(0, Math.round(num(babSummary.total_ships))),
      oilBarrels24h: Math.max(0, Math.round(num(babSummary.oil_barrels))),
      oilNorthBarrels24h: Math.max(0, Math.round(num(babSummary.oil_north_barrels))),
      oilSouthBarrels24h: Math.max(0, Math.round(num(babSummary.oil_south_barrels))),
      gasTons24h: Math.max(0, Math.round(num(babSummary.gas_tons))),
      oil7dAvgMbd: babOil7dAvgMbd,
    },
    daily: babDailyNorm,
    recentCrossings: normalizeCrossingsList(babCrossings, sanctions, 25),
  } : null;

  return {
    fetchedAt: nowMs,
    lastPoll: str(summary.last_poll),
    hormuz: {
      summary: {
        periodHours: Math.max(1, Math.round(num(summary.period_hours, 24))),
        totalCrossings: Math.max(0, Math.round(num(summary.total_crossings))),
        inbound: Math.max(0, Math.round(num(summary.inbound))),
        outbound: Math.max(0, Math.round(num(summary.outbound))),
        outboundIran: Math.max(0, Math.round(num(summary.outbound_iran))),
        outboundOman: Math.max(0, Math.round(num(summary.outbound_oman))),
        outboundUnidentified: Math.max(0, Math.round(num(summary.outbound_unidentified))),
        inStrait: Math.max(0, Math.round(num(summary.in_strait))),
        persianGulfShips: Math.max(0, Math.round(num(summary.persian_gulf_ships))),
        gulfOfOmanShips: Math.max(0, Math.round(num(summary.gulf_of_oman_ships))),
        totalShips: Math.max(0, Math.round(num(summary.total_ships))),
        oilExportBarrels24h: Math.max(0, Math.round(num(summary.oil_export_barrels))),
        oilExportCrudeBarrels24h: Math.max(0, Math.round(num(summary.oil_export_crude_barrels))),
        oilExportPetrochemBarrels24h: Math.max(0, Math.round(num(summary.oil_export_petrochem_barrels))),
      },
      flows: {
        strait24hMbd,
        strait7dAvgMbd,
        fujairah24hMbd,
        fujairah7dAvgMbd,
        stsExports24hMbd,
        stsExports7dAvgMbd,
        totalMeasured24hMbd,
        totalMeasured7dAvgMbd,
        prewarStraitMbd: PREWAR_STRAIT_MBD,
        prewarFujairahMbd: PREWAR_FUJAIRAH_MBD,
        prewarTotalMbd: PREWAR_TOTAL_MBD,
        gas7dAvgKt,
        dryCargo24hKt,
        dryCargo7dAvgKt,
        dryCargoIn24hKt: dryIn24hKt,
        dryCargoOut24hKt: dryOut24hKt,
      },
      daily: {
        crossings: dailyCrossings,
        oil: dailyOil,
        gas: dailyGas,
        dryCargo: dailyDryCargo,
        fujairah: dailyFujairah,
        stsExports: dailyStsExports,
      },
      bypass: {
        activeCalls: normalizeFujairahCalls(bypass, sanctions, pollMs),
        stsTransfers: normalizeStsTransfers(bypass, sanctions, pollMs),
      },
      recentCrossings,
      sanctionedCrossings24h,
      sanctionsSource: sanctions.loaded ? 'OFAC/US-CSL/SEMA (WorldMonitor)' : null,
    },
    bab,
    attribution: {
      source: 'Hormuz Ship Monitor (hormuz.data-tracking.net)',
      url: 'https://hormuz.data-tracking.net/',
      license: 'CC BY 4.0',
    },
  };
}

async function fetchJson(path, fetchFn = fetch) {
  const response = await fetchFn(`${BASE_URL}${path}`, {
    headers: { Accept: 'application/json', 'User-Agent': CHROME_UA },
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    const error = new Error(`Hormuz monitor HTTP ${response.status} at ${path}`);
    if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
      error.nonRetryable = true;
    }
    throw error;
  }
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch (error) {
    error.nonRetryable = true;
    throw error;
  }
}

// Only the UUID issued for each canonical publication (#13185) identifies
// the rows. Timestamps, counts and the separately written seed-meta can repeat.
function publicationHeader(seed) {
  if (!Number.isSafeInteger(seed?.fetchedAt) || seed.fetchedAt <= 0 || Object.keys(seed).length !== 6
    || !Number.isSafeInteger(seed.recordCount) || seed.recordCount < 0
    || seed.sourceVersion !== SANCTIONS_SOURCE_VERSION || seed.schemaVersion !== 1
    || seed.state !== (seed.recordCount ? 'OK' : 'OK_ZERO') || typeof seed.groupId !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(seed.groupId)) return null;
  const { _seed } = buildEnvelope(seed);
  const prefix = `{"_seed":${JSON.stringify(_seed)},"data":[`;
  return prefix + (seed.recordCount ? '{' : ']}');
}

function commandValue(response) {
  if (typeof response === 'string') return response;
  return response?.error == null ? response?.result : null;
}

async function readSanctionsPublication(commandFn, creds) {
  if (!creds) return null;
  try {
    const raw = commandValue(await commandFn(creds, ['GET', SANCTIONS_KEY]));
    if (typeof raw !== 'string' || !raw) return null;
    const parsed = JSON.parse(raw);
    const rows = Array.isArray(parsed) ? parsed : parsed?.data;
    if (!Array.isArray(rows)) return null;
    const header = publicationHeader(parsed._seed);
    const cacheable = header && raw.startsWith(header) && Object.keys(parsed).length === 2
      && parsed._seed.recordCount === rows.length
      && rows.every(row => row && typeof row.name === 'string' && typeof row.et === 'string'
        && [row.ids, row.al].every(values => values === undefined
          || (Array.isArray(values) && values.every(value => typeof value === 'string'))));
    return { rows, seed: cacheable ? parsed._seed : null };
  } catch {
    return null;
  }
}

export async function loadSanctionsFromRedis(commandFn = upstashCommand, credsOverride = null) {
  return (await readSanctionsPublication(commandFn, credsOverride ?? getOptionalUpstashCreds()))?.rows ?? null;
}

function lookupChecksum(header, imos, names) {
  return createHash('sha256').update(header).update(JSON.stringify([imos, names])).digest('hex');
}

function encodeLookup(seed, lookup) {
  // Bound the extra allocations even when the full screen is unusually large.
  let bytes = lookup.imos.size * 10; // At least seven digits, quotes and separator.
  if (bytes > LOOKUP_MAX_BYTES) return null;
  for (const name of lookup.names) {
    bytes += Buffer.byteLength(name) + 3;
    if (bytes > LOOKUP_MAX_BYTES) return null;
  }
  const imos = [...lookup.imos];
  const names = [...lookup.names];
  const checksum = lookupChecksum(publicationHeader(seed), imos, names);
  const value = JSON.stringify({ seed, imos, names, checksum });
  return Buffer.byteLength(value) <= LOOKUP_MAX_BYTES ? value : null;
}

async function readVerifiedLookup(commandFn, creds) {
  // GETRANGE ends are inclusive. Read one extra byte to reject oversized values.
  const raw = commandValue(await commandFn(creds, ['GETRANGE', LOOKUP_KEY, 0, LOOKUP_MAX_BYTES], LOOKUP_OPTIONS));
  if (!raw || typeof raw !== 'string' || Buffer.byteLength(raw) > LOOKUP_MAX_BYTES) return null;
  const { seed, imos, names, checksum } = JSON.parse(raw);
  const header = publicationHeader(seed);
  if (!header || !Array.isArray(imos) || !Array.isArray(names)
    || !imos.every(id => typeof id === 'string' && /^\d{7,8}$/.test(id))
    || !names.every(name => typeof name === 'string' && name.length >= 4)
    || checksum !== lookupChecksum(header, imos, names)) return null;
  const proof = await commandFn(creds, ['GETRANGE', SANCTIONS_KEY, 0, Buffer.byteLength(header) - 1], LOOKUP_OPTIONS);
  if (commandValue(proof) !== header) return null;
  return { imos: new Set(imos), names: new Set(names), loaded: imos.length + names.length > 0 };
}

export async function loadSanctionsLookup(commandFn = upstashCommand, creds = getOptionalUpstashCreds()) {
  if (!creds) return null;
  try {
    const hit = await readVerifiedLookup(commandFn, creds);
    if (hit) return hit;
  } catch { /* Cache or proof unavailable. Only a full read can screen this run. */ }

  const publication = await readSanctionsPublication(commandFn, creds);
  if (!publication) return null;
  const { rows, seed } = publication;
  const lookup = buildSanctionsLookup(rows);
  if (seed) {
    try {
      const value = encodeLookup(seed, lookup);
      if (value) await commandFn(creds, ['SET', LOOKUP_KEY, value, 'EX', LOOKUP_TTL_SECONDS], LOOKUP_OPTIONS);
    } catch { /* A failed fill cannot invalidate the full read. */ }
  }
  return lookup;
}

export async function fetchHormuzMonitor(_context, fetchFn = fetch, sanctionsLoader = loadSanctionsLookup) {
  const [summary, crossingsDaily, oilDaily, gasDaily, bypass, dryCargo] = await Promise.all([
    fetchJson('/api/summary?hours=24', fetchFn),
    fetchJson('/api/crossings/daily?days=30', fetchFn),
    fetchJson('/api/oil_export/daily?days=30', fetchFn),
    fetchJson('/api/gas_export/daily?days=30', fetchFn),
    fetchJson('/api/bypass?hours=24', fetchFn),
    fetchJson('/api/dry_cargo?hours=24', fetchFn),
  ]);

  const [crossingsRes, babSummaryRes, babDailyRes, babCrossingsRes, sanctionsRes] = await Promise.allSettled([
    fetchJson('/api/crossings?hours=24&limit=250', fetchFn),
    fetchJson('/api/bab/summary?hours=24', fetchFn),
    fetchJson('/api/bab/daily?days=30', fetchFn),
    fetchJson('/api/bab/crossings?hours=24&limit=25', fetchFn),
    sanctionsLoader(),
  ]);

  return normalizeMonitorPayload(
    {
      summary,
      crossingsDaily,
      oilDaily,
      gasDaily,
      bypass,
      dryCargo,
      crossings: crossingsRes.status === 'fulfilled' ? crossingsRes.value : null,
      babSummary: babSummaryRes.status === 'fulfilled' ? babSummaryRes.value : null,
      babDaily: babDailyRes.status === 'fulfilled' ? babDailyRes.value : null,
      babCrossings: babCrossingsRes.status === 'fulfilled' ? babCrossingsRes.value : [],
    },
    sanctionsRes.status === 'fulfilled' ? sanctionsRes.value : null,
    Date.now(),
  );
}

export function hormuzMonitorContentMeta(data) {
  const pollMs = typeof data?.lastPoll === 'string' ? Date.parse(data.lastPoll) : NaN;
  if (!Number.isFinite(pollMs) || pollMs <= 0) return null;
  return { newestItemAt: pollMs, oldestItemAt: pollMs };
}

export const seedOptions = {
  validateFn: (data) => {
    if (!data || typeof data.lastPoll !== 'string' || !data.lastPoll.length) return false;
    const pollMs = Date.parse(data.lastPoll);
    return Boolean(
      Number.isFinite(pollMs) &&
      pollMs > 0 &&
      Number.isFinite(data.fetchedAt) &&
      data.fetchedAt > 0 &&
      data.hormuz?.summary &&
      Array.isArray(data.hormuz?.daily?.crossings) &&
      data.hormuz.daily.crossings.length > 0,
    );
  },
  contentMeta: hormuzMonitorContentMeta,
  maxContentAgeMin: 360,
  declareRecords: (data) => (data?.hormuz?.daily?.crossings?.length ?? 0) + (data?.bab?.daily?.length ?? 0),
  ttlSeconds: 86_400,
  maxStaleMin: 120,
  schemaVersion: 1,
  sourceVersion: 'hormuz-data-tracking-monitor-v1',
  emptyDataIsFailure: true,
  afterPublish: async () => {
    const creds = getOptionalUpstashCreds();
    if (creds) await upstashCommand(creds, ['SET', activationKey, '1']);
  },
};

if (isMainModule(import.meta.url, process.argv[1])) {
  loadEnvFile(import.meta.url);
  runSeed('supply_chain', 'hormuz_monitor', canonicalKey, fetchHormuzMonitor, seedOptions).catch(error => {
    console.error('Hormuz monitor seed failed:', error.message);
    process.exitCode = 1;
  });
}
