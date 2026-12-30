const DAY = 86_400_000;
const utc = (year, month, day) => Date.UTC(year, month - 1, day);

// EIA releases the Weekly Petroleum Status Report Wednesday 10:30 ET. A federal
// holiday on the Monday through Wednesday of that week moves it to Thursday 12:00 ET.
// https://www.eia.gov/petroleum/supply/weekly/schedule.php
// The rule has no expiry. Only publisher departures from it are listed here, keyed
// by the NEW observation's week-ending date, with the ET offset in the value.
export const EIA_RELEASE_OVERRIDES = {
  '2024-12-27': '2025-01-02T11:00:00-05:00',
  '2025-12-19': '2025-12-29T17:00:00-05:00',
};

function nthWeekday(year, month, weekday, n) {
  const first = new Date(utc(year, month, 1)).getUTCDay();
  return utc(year, month, 1 + ((weekday - first + 7) % 7) + (n - 1) * 7);
}

function lastMonday(year, month) {
  const last = utc(year, month + 1, 0);
  return last - ((new Date(last).getUTCDay() + 6) % 7) * DAY;
}

// A Saturday holiday is observed Friday and a Sunday holiday Monday.
function observed(time) {
  const day = new Date(time).getUTCDay();
  return day === 6 ? time - DAY : day === 0 ? time + DAY : time;
}

export function usFederalHolidays(year) {
  return new Set([
    observed(utc(year, 1, 1)), observed(utc(year + 1, 1, 1)), observed(utc(year, 6, 19)),
    observed(utc(year, 7, 4)), observed(utc(year, 11, 11)), observed(utc(year, 12, 25)),
    nthWeekday(year, 1, 1, 3), nthWeekday(year, 2, 1, 3), lastMonday(year, 5),
    nthWeekday(year, 9, 1, 1), nthWeekday(year, 10, 1, 2), nthWeekday(year, 11, 4, 4),
  ]);
}

const easternClock = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: 'numeric', minute: '2-digit', hourCycle: 'h23',
});

// Eastern offset from UTC at an instant, in ms (negative), from the full wall-clock date.
function easternOffset(time) {
  const parts = Object.fromEntries(easternClock.formatToParts(time).map(part => [part.type, part.value]));
  const wall = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute));
  return wall - Math.floor(time / 60_000) * 60_000;
}

// Convert an Eastern wall-clock time on a calendar day (a UTC midnight) to an instant.
// The second pass reads the offset at the first estimate, which is correct on both sides of DST.
export function easternWallTime(day, minutes) {
  const wall = day + minutes * 60_000;
  return wall - easternOffset(wall - easternOffset(wall));
}

// First EIA release for a week ending on or after `weekEnding` (UTC midnight).
export function eiaReleaseFor(weekEnding) {
  const override = EIA_RELEASE_OVERRIDES[new Date(weekEnding).toISOString().slice(0, 10)];
  if (override) return Date.parse(override);
  const wednesday = weekEnding + ((3 - new Date(weekEnding).getUTCDay() + 7) % 7) * DAY;
  const holidays = usFederalHolidays(new Date(wednesday).getUTCFullYear());
  const shifted = [0, 1, 2].some(back => holidays.has(wednesday - back * DAY));
  return shifted ? easternWallTime(wednesday + DAY, 12 * 60) : easternWallTime(wednesday, 10 * 60 + 30);
}
