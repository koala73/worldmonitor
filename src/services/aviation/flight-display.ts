import { resolveAirlineName } from '../../config/airline-names';
import type { FlightInstance, FlightStatus } from './index';

const STALE_AIRBORNE_GRACE_MS = 6 * 3_600_000;
const MS_PER_DAY = 86_400_000;

/**
 * Format a positive delay in minutes for compact display:
 * `< 60m` as `+45m`, `>= 60m` as `+1h` / `+8h 11m`.
 */
export function formatDelayMinutes(minutes: number): string {
  const m = Math.round(minutes);
  if (!Number.isFinite(m) || m <= 0) return '';
  if (m < 60) return `+${m}m`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem > 0 ? `+${h}h ${rem}m` : `+${h}h`;
}

/**
 * Best known departure timestamp for a flight.
 *
 * Prefers `actualDeparture`. When `actualDeparture` is absent and AviationStack
 * echoed `scheduledDeparture` unchanged into `estimatedDeparture` despite a
 * positive `delayMinutes`, adds `delayMinutes` so the displayed departure time
 * matches the delayed departure rather than the stale scheduled slot.
 */
export function effectiveDeparture(f: FlightInstance): Date | null {
  if (f.actualDeparture) return f.actualDeparture;
  const delayMs = Number.isFinite(f.delayMinutes) && f.delayMinutes > 0
    ? Math.round(f.delayMinutes) * 60_000
    : 0;
  if (f.estimatedDeparture) {
    if (
      delayMs > 0
      && f.scheduledDeparture
      && f.estimatedDeparture.getTime() === f.scheduledDeparture.getTime()
    ) {
      return new Date(f.scheduledDeparture.getTime() + delayMs);
    }
    return f.estimatedDeparture;
  }
  if (f.scheduledDeparture) {
    return delayMs > 0 ? new Date(f.scheduledDeparture.getTime() + delayMs) : f.scheduledDeparture;
  }
  return null;
}

/**
 * Best known arrival timestamp for a flight.
 *
 * Preserves `actualArrival`. When `actualArrival` is absent and a departure
 * delay pushed `effectiveDeparture` to or past the unadjusted arrival time,
 * projects arrival as `effectiveDeparture + scheduledDuration` (or returns
 * `null` if no valid scheduled duration exists) rather than displaying an
 * arrival earlier than departure.
 */
export function effectiveArrival(f: FlightInstance): Date | null {
  if (f.actualArrival) return f.actualArrival;
  const candidate = f.estimatedArrival || f.scheduledArrival || null;
  if (!candidate) return null;
  const dep = effectiveDeparture(f);
  if (dep && candidate.getTime() <= dep.getTime()) {
    if (
      f.scheduledDeparture
      && f.scheduledArrival
      && f.scheduledArrival.getTime() > f.scheduledDeparture.getTime()
    ) {
      const scheduledDurationMs = f.scheduledArrival.getTime() - f.scheduledDeparture.getTime();
      return new Date(dep.getTime() + scheduledDurationMs);
    }
    return null;
  }
  return candidate;
}

/**
 * Resolve a flight's live status, upgrading stale `scheduled`/`boarding`
 * statuses when the flight has actually departed and has not yet landed.
 *
 * `unknown` (which includes explicit AviationStack `incident` rows) and
 * unrecognized status strings pass through unchanged so callers still render
 * and escape them as text.
 */
export function resolveFlightStatus(f: FlightInstance, nowMs = Date.now()): FlightStatus | string {
  if (f.cancelled || f.status === 'cancelled') return 'cancelled';
  if (f.diverted || f.status === 'diverted') return 'diverted';
  if (f.status === 'landed' || f.status === 'arrived') return f.status;

  const canInfer = f.status === 'scheduled' || f.status === 'boarding';
  const isInFlight = f.status === 'airborne' || f.status === 'departed';
  if ((canInfer || isInFlight) && f.actualArrival && f.actualArrival.getTime() <= nowMs) {
    return 'landed';
  }
  if (isInFlight) return 'airborne';

  if (canInfer) {
    const dep = effectiveDeparture(f);
    const arr = effectiveArrival(f);
    if (
      f.actualDeparture
      && f.actualDeparture.getTime() <= nowMs
      && (!arr || nowMs < arr.getTime() + STALE_AIRBORNE_GRACE_MS)
    ) {
      return 'airborne';
    }
    if (dep && arr && dep.getTime() < arr.getTime() && nowMs >= dep.getTime() && nowMs < arr.getTime()) {
      return 'airborne';
    }
  }
  return f.status;
}

/** Human-readable status label; unrecognized strings pass through unchanged. */
export function formatFlightStatusLabel(status: FlightStatus | string): string {
  if (status === 'airborne' || status === 'departed') return 'in flight';
  return String(status);
}

function localDayNumber(d: Date): number {
  return Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / MS_PER_DAY);
}

function dayQualifier(target: Date, now: Date, locale: string): string {
  const diff = localDayNumber(target) - localDayNumber(now);
  if (diff === 0) return '';
  if (diff === 1) return ' tomorrow';
  if (diff === -1) return ' yesterday';
  return ` ${target.toLocaleDateString(locale, { month: 'short', day: 'numeric' })}`;
}

/**
 * Format departure and arrival times in the user's local timezone, adding a day
 * qualifier (`tomorrow`, `yesterday`, or short date) whenever a timestamp does
 * not fall on today's local calendar date (without repeating it on arrival when
 * arrival is on the same calendar day as departure).
 */
export function formatFlightClock(
  dep: Date | null,
  arr: Date | null,
  locale: string,
  now = new Date(),
): { depStr: string; arrStr: string } {
  const fmtClock = (value: Date): string => value.toLocaleTimeString(locale, {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });

  const depStr = dep ? `Dep ${fmtClock(dep)}${dayQualifier(dep, now, locale)}` : '';
  let arrStr = '';
  if (arr) {
    const sameDayAsDep = dep !== null && localDayNumber(arr) === localDayNumber(dep);
    arrStr = `Arr ${fmtClock(arr)}${sameDayAsDep ? '' : dayQualifier(arr, now, locale)}`;
  }
  return { depStr, arrStr };
}

/**
 * Day-offset suffix (e.g. ` +1d`) for local ISO datetime strings (`YYYY-MM-DDTHH:MM`)
 * when arrival falls on a different calendar day than departure.
 */
export function formatIsoDayOffset(depIso: string | undefined, arrIso: string | undefined): string {
  const depDate = depIso?.slice(0, 10) ?? '';
  const arrDate = arrIso?.slice(0, 10) ?? '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(depDate) || !/^\d{4}-\d{2}-\d{2}$/.test(arrDate)) return '';
  const depMs = Date.parse(`${depDate}T00:00:00Z`);
  const arrMs = Date.parse(`${arrDate}T00:00:00Z`);
  if (!Number.isFinite(depMs) || !Number.isFinite(arrMs)) return '';
  const diff = Math.round((arrMs - depMs) / MS_PER_DAY);
  if (diff > 0) return ` +${diff}d`;
  if (diff < 0) return ` ${diff}d`;
  return '';
}

/**
 * Format an operating carrier's legible airline name and call sign (`FZ 158`)
 * from an IATA carrier code and flight number.
 */
export function formatFlightCarrier(
  airlineCode: string | undefined,
  flightNumber: string | undefined,
): { name: string; callsign: string } {
  const code = (airlineCode ?? '').trim();
  const num = (flightNumber ?? '').trim();
  const name = resolveAirlineName(code);
  const displayCode = name ? code.toUpperCase() : code;
  const callsign = displayCode && num ? `${displayCode} ${num}` : (displayCode || num);
  return { name, callsign };
}
