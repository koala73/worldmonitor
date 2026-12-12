import type { UcdpGeoEvent } from '@/types';

export type ConflictIntensity = 'none' | 'minor' | 'war';

export interface UcdpConflictStatus {
  location: string;
  intensity: ConflictIntensity;
  year: number;
  sideA?: string;
  sideB?: string;
}

const CONFLICT_HISTORY_RADIUS_DEG = 3;

/**
 * Derive the figures shown in a conflict zone's "Historical Profile" popup.
 * The static start date is authoritative because the UCDP feed is only a
 * trailing window, not a record of the conflict's beginning.
 */
export function deriveConflictHistory(
  zone: { center: [number, number]; startDate?: string },
  events: Array<Pick<UcdpGeoEvent, 'latitude' | 'longitude' | 'deaths_best'>>,
): { conflictSince: string | null; recordedFatalities: number } {
  const [centerLongitude, centerLatitude] = zone.center;
  const longitudeScale = Math.cos((centerLatitude * Math.PI) / 180);
  const recordedFatalities = events.reduce((sum, event) => {
    const latitudeDelta = event.latitude - centerLatitude;
    const longitudeDelta = (event.longitude - centerLongitude) * longitudeScale;
    if (Math.hypot(latitudeDelta, longitudeDelta) >= CONFLICT_HISTORY_RADIUS_DEG) return sum;
    return sum + (event.deaths_best ?? 0);
  }, 0);

  return {
    conflictSince: zone.startDate?.match(/\b(\d{4})\b/)?.[1] ?? null,
    recordedFatalities,
  };
}

// Leaf module by design: it imports nothing at runtime, so tests can load it
// without Vite's import.meta.env. scripts/_ucdp-dashboard.mjs mirrors
// deriveUcdpClassifications (it cannot import from src/ — Railway builds seeders
// from a scripts-only Nixpacks root, #5268) and
// tests/ucdp-dashboard-projection.test.mts pins the two implementations equal.

const DAY_MS = 24 * 60 * 60 * 1000;
const TWO_YEARS_MS = 2 * 365 * DAY_MS;

/** Per UCDP country name, [UTC day index, events, deaths] rows over the seeder's whole window. */
export type UcdpCountryDays = Record<string, Array<[day: number, events: number, deaths: number]>>;

/** Per UCDP country name, [UTC day index, events, reported deaths] rows; see `countryDaysOf`. */
export type UcdpClassificationDays = Record<string, Array<[day: number, events: number, reportedDeaths: number]>>;

/** One country, dyad and UTC month (`YYYY-MM`) of the seeder's window. */
export interface UcdpPartyMonth {
  country: string;
  sideA: string;
  sideB: string;
  month: string;
  deaths: number;
  events: number;
}

function isRecentUcdpClassificationDate(dateMs: number, now: number, windowMs: number): boolean {
  return Number.isFinite(dateMs)
    && Number.isFinite(now)
    && dateMs <= now
    && now - dateMs < windowMs;
}

// UCDP codes a perpetrator it has not identified as XXX<n>; the seeder writes '[unknown]' for a blank side.
function isIdentifiedUcdpParty(side: string): boolean {
  return side !== '[unknown]' && !/^XXX\d+$/.test(side);
}

// Exported for tests/ucdp-dashboard-projection.test.mts: scripts/_ucdp-dashboard.mjs
// carries a mirror of this function (it cannot import from src/ — Railway builds
// seeders from a scripts-only root, #5268), and the parity test pins them equal.
// Both inputs cover the seeder's whole window and key each event by where it
// happened: `classificationDays` sets the intensity, and `partyMonths` names the sides of
// the deadliest identified dyad.
export function deriveUcdpClassifications(
  classificationDays: UcdpClassificationDays | undefined,
  partyMonths: UcdpPartyMonth[] | undefined,
  now = Date.now(),
): Map<string, UcdpConflictStatus> {
  const result = new Map<string, UcdpConflictStatus>();

  for (const [country, days] of Object.entries(classificationDays ?? {})) {
    let totalDeaths = 0;
    let eventCount = 0;
    let latestDayMs: number | undefined;
    for (const [day, dayEvents, dayDeaths] of days) {
      const dayMs = Number(day) * DAY_MS;
      if (!isRecentUcdpClassificationDate(dayMs, now, TWO_YEARS_MS)) continue;
      eventCount += dayEvents;
      totalDeaths += dayDeaths;
      if (latestDayMs === undefined || dayMs > latestDayMs) latestDayMs = dayMs;
    }

    let intensity: ConflictIntensity;
    if (totalDeaths > 1000 || eventCount > 100) {
      intensity = 'war';
    } else if (eventCount > 10) {
      intensity = 'minor';
    } else {
      intensity = 'none';
    }

    const dyadDeaths = new Map<string, number>();
    let deadliestDyad: UcdpPartyMonth | undefined;
    let deadliestDeaths = -1;
    for (const row of partyMonths ?? []) {
      if (row.country !== country || !isIdentifiedUcdpParty(row.sideA) || !isIdentifiedUcdpParty(row.sideB)) continue;
      if (!isRecentUcdpClassificationDate(Date.parse(`${row.month}-01T00:00:00Z`), now, TWO_YEARS_MS)) continue;
      const key = JSON.stringify([row.sideA, row.sideB]);
      const deaths = (dyadDeaths.get(key) ?? 0) + row.deaths;
      dyadDeaths.set(key, deaths);
      if (deaths > deadliestDeaths) {
        deadliestDeaths = deaths;
        deadliestDyad = row;
      }
    }

    result.set(country, {
      location: country,
      intensity,
      year: new Date(latestDayMs ?? now).getUTCFullYear(),
      sideA: deadliestDyad?.sideA,
      sideB: deadliestDyad?.sideB,
    });
  }

  return result;
}
