export { easternWallTime, eiaReleaseFor, EIA_RELEASE_OVERRIDES, usFederalHolidays } from '../scripts/shared/eia-release-calendar.mjs';

const DAY = 86_400_000;

// CME Globex NYMEX energy, 2026–2027. Values are minutes after midnight EASTERN,
// not CME's Central time. Zero means no session, including the preceding evening.
// https://www.cmegroup.com/trading-hours.html (Energy, not equity or TAS hours).
// Unlisted dates use regular hours; exceptional closures require a table update.
export const CME_ENERGY_CLOSES: Readonly<Record<string, number>> = {
  '2026-01-01': 0,
  '2026-01-19': 14 * 60 + 30,
  '2026-02-16': 14 * 60 + 30,
  '2026-04-03': 0,
  '2026-05-25': 14 * 60 + 30,
  '2026-06-19': 13 * 60,
  '2026-07-03': 13 * 60,
  '2026-09-07': 14 * 60 + 30,
  '2026-11-26': 14 * 60 + 30,
  '2026-11-27': 14 * 60 + 45,
  '2026-12-24': 13 * 60 + 45,
  '2026-12-25': 0,
  '2027-01-01': 0,
  '2027-01-18': 14 * 60 + 30,
  '2027-02-15': 14 * 60 + 30,
  '2027-03-26': 0,
  '2027-05-31': 14 * 60 + 30,
  '2027-06-18': 13 * 60,
  '2027-07-05': 14 * 60 + 30,
  '2027-09-06': 14 * 60 + 30,
  '2027-11-25': 14 * 60 + 30,
  '2027-11-26': 14 * 60 + 45,
  '2027-12-24': 0,
};

// Only the CME table is hand-maintained. Derive its horizon from the rows so adding a
// year cannot leave a separate expiry constant behind. Date-only entries use midnight
// UTC conservatively.
export function oilCalendarHorizons(now = Date.now()): Record<string, {
  lastDate: string; daysLeft: number; status: 'ok' | 'expiring' | 'expired';
}> {
  if (!Number.isFinite(now)) throw new Error('Invalid oil calendar check time');
  const end = Math.max(...Object.keys(CME_ENERGY_CLOSES).map(Date.parse));
  if (!Number.isFinite(end)) throw new Error('Missing cme oil calendar horizon');
  return {
    cme: {
      lastDate: new Date(end).toISOString(), daysLeft: Math.floor((end - now) / DAY),
      status: now > end ? 'expired' : end - now <= 45 * DAY ? 'expiring' : 'ok',
    },
  };
}
