/**
 * Dashboard-sized projection of the UCDP conflict-event feed (#5300).
 *
 * `conflict:ucdp-events:v1` carries 2,000 events (662 KB) and rides in the
 * bootstrap slow tier that EVERY client downloads on EVERY boot. Nothing renders
 * 2,000 events. Each dashboard consumer wants a different projection:
 *
 *   1. CII  — `deriveUcdpClassifications` folds the full-window `classificationDays`
 *             counts into a per-country conflict status. Derived, not displayed.
 *   2. panel — `UcdpEventsPanel` renders `filtered.slice(0, 50)` per violence-type
 *             tab (150 rows max), but computes its tab counts and total-deaths
 *             figures over the FULL set. So a naive truncation would silently
 *             corrupt the numbers on screen — the counts must be precomputed.
 *   3. map   — draws every event, but the `ucdpEvents` layer is OFF by default in
 *             all 12 variant configs. Clients that switch it on re-fetch the full
 *             set from the RPC; they do not need it in everyone's boot payload.
 *   4. exposure — the first ten eligible locations from the full set, each with
 *             its event count, independent of the conflict panel's per-tab cap,
 *             plus counts of the events those rows leave out.
 *
 * So the projection ships: the rows we render + the aggregates we compute +
 * the classifications we derive. ~662 KB -> ~55 KB, with every number on screen
 * identical to today.
 *
 * ── The duplication, and why it is guarded ──────────────────────────────────
 * `classifyUcdpEvents` below is a byte-for-byte mirror of `deriveUcdpClassifications`
 * in src/services/conflict/index.ts. It CANNOT import it: Railway builds the
 * seeders from a scripts-only Nixpacks root, and a `../src/` import crashes the
 * container at startup (#5268 took the wildfire feed down for ~6h exactly this
 * way). Duplicated scoring logic is how silent data drift happens, so
 * `tests/ucdp-dashboard-projection.test.mts` runs BOTH implementations over the
 * same fixture and asserts identical output. Change one without the other and CI
 * fails.
 */

import { exposureLocationKey } from './shared/exposure-location-key.mjs';
import countryNames from './shared/country-name-to-iso2.cjs';
import iso3ToIso2 from './shared/iso3-to-iso2.json' with { type: 'json' };

// Both UCDP writers (scripts/ais-relay.cjs and scripts/seed-ucdp-events.mjs)
// publish the projection under these keys. The bootstrap slow tier reads the
// first; api/health.js watches the second.
export const UCDP_BOOTSTRAP_KEY = 'conflict:ucdp-events-bootstrap:v1';
export const UCDP_BOOTSTRAP_META_KEY = 'seed-meta:conflict:ucdp-events-bootstrap';

// Small per-country monthly totals derived from `classificationDays` (#12132) so WM
// Analyst can answer country conflict totals without reading the ~1.5 MB
// canonical key. Both UCDP writers publish data, seed-meta, and the durable
// activation marker together.
export const UCDP_COUNTRY_MONTHS_KEY = 'conflict:ucdp-country-months:v1';
export const UCDP_COUNTRY_MONTHS_META_KEY = 'seed-meta:conflict:ucdp-country-months';
export const UCDP_COUNTRY_MONTHS_ACTIVATION_KEY = 'seed-activated:conflict:ucdp-country-months';
const DAY_MS = 24 * 60 * 60 * 1000;

export const UCDP_PANEL_ROWS_PER_TAB = 50;
const UCDP_EXPOSURE_ROWS = 10;

// The scripts-only seed runner cannot import the dashboard's TypeScript model.
// The projection test checks this selection against its density and point rules.
const EXPOSURE_COUNTRIES = new Set([
  'AF', 'BF', 'CD', 'ET', 'IL', 'IN', 'IR', 'ML', 'MM', 'NG',
  'PK', 'PS', 'RU', 'SD', 'SO', 'SS', 'SY', 'TW', 'UA', 'YE',
]);

export const UCDP_VIOLENCE_TYPES = [
  'UCDP_VIOLENCE_TYPE_STATE_BASED',
  'UCDP_VIOLENCE_TYPE_NON_STATE',
  'UCDP_VIOLENCE_TYPE_ONE_SIDED',
];

const TWO_YEARS_MS = 2 * 365 * DAY_MS;

function isRecentUcdpClassificationDate(dateMs, now, windowMs) {
  return Number.isFinite(dateMs)
    && Number.isFinite(now)
    && dateMs <= now
    && now - dateMs < windowMs;
}

// UCDP codes a perpetrator it has not identified as XXX<n>; the seeder writes '[unknown]' for a blank side.
function isIdentifiedUcdpParty(side) {
  return side !== '[unknown]' && !/^XXX\d+$/.test(side);
}

/**
 * MIRROR of deriveUcdpClassifications (src/services/conflict/ucdp-classify.ts).
 * Pinned by tests/ucdp-dashboard-projection.test.mts — do not edit one alone.
 *
 * Both inputs cover the seeder's whole window and key each event by where it
 * happened: `classificationDays` ([UTC day, events, reported deaths]) sets the intensity, and
 * `partyMonths` names the sides of the deadliest identified dyad.
 */
export function classifyUcdpEvents(classificationDays, partyMonths, nowMs = Date.now()) {
  const result = {};

  for (const [country, days] of Object.entries(classificationDays ?? {})) {
    let totalDeaths = 0;
    let eventCount = 0;
    let latestDayMs;
    for (const [day, dayEvents, dayDeaths] of days) {
      const dayMs = Number(day) * DAY_MS;
      if (!isRecentUcdpClassificationDate(dayMs, nowMs, TWO_YEARS_MS)) continue;
      eventCount += dayEvents;
      totalDeaths += dayDeaths;
      if (latestDayMs === undefined || dayMs > latestDayMs) latestDayMs = dayMs;
    }

    let intensity;
    if (totalDeaths > 1000 || eventCount > 100) {
      intensity = 'war';
    } else if (eventCount > 10) {
      intensity = 'minor';
    } else {
      intensity = 'none';
    }

    const dyadDeaths = new Map();
    let deadliestDyad;
    let deadliestDeaths = -1;
    for (const row of partyMonths ?? []) {
      if (row.country !== country || !isIdentifiedUcdpParty(row.sideA) || !isIdentifiedUcdpParty(row.sideB)) continue;
      if (!isRecentUcdpClassificationDate(Date.parse(`${row.month}-01T00:00:00Z`), nowMs, TWO_YEARS_MS)) continue;
      const key = JSON.stringify([row.sideA, row.sideB]);
      const deaths = (dyadDeaths.get(key) ?? 0) + row.deaths;
      dyadDeaths.set(key, deaths);
      if (deaths > deadliestDeaths) {
        deadliestDeaths = deaths;
        deadliestDyad = row;
      }
    }

    result[country] = {
      location: country,
      intensity,
      year: new Date(latestDayMs ?? nowMs).getUTCFullYear(),
      sideA: deadliestDyad?.sideA,
      sideB: deadliestDyad?.sideB,
    };
  }

  return result;
}

/**
 * The panel's tab counts and total-deaths figures are computed over every event,
 * not the 50 it shows. Precompute them so the capped array cannot change a number
 * on screen.
 */
export function summarizeUcdpEvents(events) {
  const byType = {};
  for (const type of UCDP_VIOLENCE_TYPES) {
    byType[type] = { count: 0, totalDeaths: 0 };
  }
  for (const e of events) {
    const bucket = byType[e.violenceType];
    if (!bucket) continue; // unknown/unspecified violence type — not a panel tab
    bucket.count += 1;
    bucket.totalDeaths += Number(e.deathsBest) || 0;
  }
  return byType;
}

/**
 * Keep the newest `rowsPerTab` events of each violence type. `mapped` is already
 * sorted newest-first by the seeder, and the panel renders in that same order, so
 * this is the exact prefix the UI would have displayed.
 */
export function selectUcdpPanelRows(events, rowsPerTab = UCDP_PANEL_ROWS_PER_TAB) {
  const kept = [];
  const takenPerType = {};
  for (const e of events) {
    const type = e.violenceType;
    const taken = takenPerType[type] ?? 0;
    if (taken >= rowsPerTab) continue;
    takenPerType[type] = taken + 1;
    kept.push(e);
  }
  return kept;
}

// One row per location, carrying how many events the full feed reports there,
// and a count of the feed events the rows leave out, by reason.
// Both match the dashboard's grouping in src/services/population-exposure.ts.
export function selectUcdpExposureRows(events) {
  const rows = new Map();
  const coverage = { totalEvents: events.length, withoutPreciseLocation: 0, withoutEstimate: 0, atOtherPlaces: 0 };
  for (const event of events) {
    if (event.hasPreciseLocation !== true) {
      coverage.withoutPreciseLocation += 1;
      continue;
    }
    const { latitude, longitude } = event.location ?? {};
    const country = Number.isFinite(latitude) && Number.isFinite(longitude)
      && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180
      && !(latitude === 0 && longitude === 0) && typeof event.country === 'string'
      ? countryNames.countryNameToIso2(event.country) ?? iso3ToIso2[event.country.trim().toUpperCase()]
      : undefined;
    if (!EXPOSURE_COUNTRIES.has(country)) {
      coverage.withoutEstimate += 1;
      continue;
    }
    const key = exposureLocationKey(latitude, longitude);
    const row = rows.get(key);
    if (row) {
      row.exposureEventCount += 1;
      continue;
    }
    if (rows.size === UCDP_EXPOSURE_ROWS) {
      coverage.atOtherPlaces += 1;
      continue;
    }
    rows.set(key, { ...event, exposureEventCount: 1 });
  }
  return { rows: [...rows.values()], coverage };
}

export function compactUcdpDashboardPayload(payload, nowMs = Date.now(), rowsPerTab = UCDP_PANEL_ROWS_PER_TAB) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.events)) return payload;

  const events = payload.events;
  // countryDays and dailyTotals (about 85 KB) feed the CII, not the panel.
  const { classificationDays, countryDays: _countryDays, dailyTotals: _dailyTotals, partyMonths, ...panelPayload } = payload;
  const exposure = selectUcdpExposureRows(events);
  return {
    ...panelPayload,
    events: selectUcdpPanelRows(events, rowsPerTab),
    exposureEvents: exposure.rows,
    exposureCoverage: exposure.coverage,
    // Everything the UI derives from the full set, precomputed so the capped
    // array cannot change what the user sees.
    classifications: classifyUcdpEvents(classificationDays, partyMonths, nowMs),
    aggregates: summarizeUcdpEvents(events),
    totalEvents: events.length,
  };
}

function utcMonthFromDay(day) {
  return new Date(day * DAY_MS).toISOString().slice(0, 7);
}

/**
 * Aggregate the window's `classificationDays` (`[utcDayIndex, events, reported
 * deaths]`) into `[YYYY-MM, events, deaths]` rows per country without capping
 * or dropping rows. Deaths are UCDP's best estimate: `countryDays` floors each
 * event at one death for the CII and would overstate these totals.
 */
export function buildUcdpCountryMonthsPayload(payload) {
  const sourceCountryDays = payload && typeof payload === 'object' && payload.classificationDays && typeof payload.classificationDays === 'object'
    ? payload.classificationDays
    : {};
  const countryMonths = {};
  let maxMonth = null;

  for (const country of Object.keys(sourceCountryDays).sort((a, b) => a.localeCompare(b))) {
    const dayRows = sourceCountryDays[country];
    if (!Array.isArray(dayRows)) continue;
    const byMonth = new Map();
    for (const row of dayRows) {
      if (!Array.isArray(row) || row.length < 3) continue;
      const day = Number(row[0]);
      const events = Number(row[1]);
      const deaths = Number(row[2]);
      if (!Number.isFinite(day) || !Number.isFinite(events) || !Number.isFinite(deaths)) continue;
      const month = utcMonthFromDay(day);
      const bucket = byMonth.get(month) ?? [month, 0, 0];
      bucket[1] += events;
      bucket[2] += deaths;
      byMonth.set(month, bucket);
      if (maxMonth === null || month > maxMonth) maxMonth = month;
    }
    if (byMonth.size > 0) {
      countryMonths[country] = [...byMonth.values()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    }
  }

  const win = payload?.window && typeof payload.window === 'object' ? payload.window : null;
  const endMs = Number(win?.endMs);
  const newestMonth = Number.isFinite(endMs) && endMs > 0
    ? new Date(endMs).toISOString().slice(0, 7)
    : maxMonth;

  return {
    fetchedAt: Number.isFinite(Number(payload?.fetchedAt)) ? Number(payload.fetchedAt) : Date.now(),
    version: typeof payload?.version === 'string' ? payload.version : null,
    candidateVersion: typeof payload?.candidateVersion === 'string' ? payload.candidateVersion : null,
    newestMonth,
    window: win
      ? {
          startMs: win.startMs,
          endMs: win.endMs,
          months: win.months,
          gapMonths: win.gapMonths,
          upstreamGapMonths: win.upstreamGapMonths,
          complete: win.complete,
        }
      : null,
    countryMonths,
    countryCount: Object.keys(countryMonths).length,
  };
}
