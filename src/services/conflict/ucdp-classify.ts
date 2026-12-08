import type { UcdpViolenceEvent as ProtoUcdpEvent } from '@/generated/client/worldmonitor/conflict/v1/service_client';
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

function isRecentUcdpClassificationDate(dateMs: number, now: number, windowMs: number): boolean {
  return Number.isFinite(dateMs)
    && Number.isFinite(now)
    && dateMs <= now
    && now - dateMs < windowMs;
}

// Exported for tests/ucdp-dashboard-projection.test.mts: scripts/_ucdp-dashboard.mjs
// carries a mirror of this function (it cannot import from src/ — Railway builds
// seeders from a scripts-only root, #5268), and the parity test pins them equal.
// Counts come from `countryDays`; `events` is capped and only names the deadliest
// event's sides.
export function deriveUcdpClassifications(
  countryDays: UcdpCountryDays | undefined,
  events: ProtoUcdpEvent[],
  now = Date.now(),
): Map<string, UcdpConflictStatus> {
  const result = new Map<string, UcdpConflictStatus>();

  for (const [country, days] of Object.entries(countryDays ?? {})) {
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

    let maxDeathEvent: ProtoUcdpEvent | undefined;
    for (const e of events) {
      if (e.country !== country || !isRecentUcdpClassificationDate(Number(e.dateStart), now, TWO_YEARS_MS)) continue;
      if (!maxDeathEvent || e.deathsBest > maxDeathEvent.deathsBest) maxDeathEvent = e;
    }

    result.set(country, {
      location: country,
      intensity,
      year: new Date(latestDayMs ?? now).getUTCFullYear(),
      sideA: maxDeathEvent?.sideA,
      sideB: maxDeathEvent?.sideB,
    });
  }

  return result;
}
