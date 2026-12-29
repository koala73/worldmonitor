// US-equity market session (#4922d), shared by the server (analyze-stock.ts,
// chat-analyst-context.ts) and the World Clock panel.
//
// TypeScript twin of scripts/shared/market-hours.cjs, the source of truth for
// relays and seeders. Neither the Vercel functions nor the browser bundle can
// import that .cjs, so the session rules are repeated once here. Keep the
// boundaries in lockstep: pre 04:00–09:30, regular 09:30–16:00, post
// 16:00–20:00 ET; early-close days end regular at 13:00 with post
// 13:00–17:00; weekends + full NYSE holidays closed all day.
// tests/market-hours.test.mjs cross-checks both implementations.

export type UsEquitySession = 'regular' | 'pre' | 'post' | 'closed';

export const ET_PARTS_FMT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  hourCycle: 'h23',
  weekday: 'short',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});

function etDow(year: number, month: number, day: number): number {
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay(); // 0=Sun
}

function nthWeekdayOfMonth(year: number, month: number, weekday: number, n: number): number {
  return 1 + ((weekday - etDow(year, month, 1) + 7) % 7) + (n - 1) * 7;
}

function shiftDays(year: number, month: number, day: number, delta: number): { month: number; day: number } {
  const d = new Date(Date.UTC(year, month - 1, day + delta));
  return { month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function observedHoliday(year: number, month: number, day: number): { month: number; day: number } {
  const w = etDow(year, month, day);
  if (w === 6) return shiftDays(year, month, day, -1); // Sat → Fri
  if (w === 0) return shiftDays(year, month, day, 1);  // Sun → Mon
  return { month, day };
}

function isNyseFullHoliday(year: number, month: number, day: number): boolean {
  const key = month * 100 + day;
  const holidays = new Set<number>();
  // New Year's Day — no Sat→Fri shift (NYSE stays open the preceding Friday).
  const nyDow = etDow(year, 1, 1);
  if (nyDow === 0) holidays.add(102);
  else if (nyDow !== 6) holidays.add(101);
  holidays.add(100 + nthWeekdayOfMonth(year, 1, 1, 3));  // MLK
  holidays.add(200 + nthWeekdayOfMonth(year, 2, 1, 3));  // Presidents
  // Good Friday — anonymous Gregorian computus (Meeus/Jones/Butcher).
  const a = year % 19, b = Math.floor(year / 100), c = year % 100;
  const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const easterMonth = Math.floor((h + l - 7 * m + 114) / 31);
  const easterDay = ((h + l - 7 * m + 114) % 31) + 1;
  const gf = shiftDays(year, easterMonth, easterDay, -2);
  holidays.add(gf.month * 100 + gf.day);
  const lastDayMay = new Date(Date.UTC(year, 5, 0)).getUTCDate();
  holidays.add(500 + lastDayMay - ((etDow(year, 5, lastDayMay) - 1 + 7) % 7)); // Memorial
  const jt = observedHoliday(year, 6, 19);
  holidays.add(jt.month * 100 + jt.day);                 // Juneteenth
  const ind = observedHoliday(year, 7, 4);
  holidays.add(ind.month * 100 + ind.day);               // Independence
  holidays.add(900 + nthWeekdayOfMonth(year, 9, 1, 1));  // Labor
  holidays.add(1100 + nthWeekdayOfMonth(year, 11, 4, 4)); // Thanksgiving
  const xmas = observedHoliday(year, 12, 25);
  holidays.add(xmas.month * 100 + xmas.day);             // Christmas
  return holidays.has(key);
}

function isNyseEarlyCloseDay(year: number, month: number, day: number): boolean {
  const w = etDow(year, month, day);
  if (w === 0 || w === 6 || isNyseFullHoliday(year, month, day)) return false;
  if (month === 7 && day === 3) return true;
  if (month === 12 && day === 24) return true;
  if (month === 11 && day === nthWeekdayOfMonth(year, 11, 4, 4) + 1) return true;
  return false;
}

export function getUsEquitySessionAt(date: Date = new Date()): UsEquitySession {
  const parts: Record<string, string> = {};
  for (const part of ET_PARTS_FMT.formatToParts(date)) parts[part.type] = part.value;
  const year = Number(parts.year), month = Number(parts.month), day = Number(parts.day);
  if (parts.weekday === 'Sat' || parts.weekday === 'Sun') return 'closed';
  if (isNyseFullHoliday(year, month, day)) return 'closed';
  const early = isNyseEarlyCloseDay(year, month, day);
  const minutes = Number(parts.hour) * 60 + Number(parts.minute);
  const closeMin = early ? 13 * 60 : 16 * 60;
  const postEndMin = early ? 17 * 60 : 20 * 60;
  if (minutes >= 4 * 60 && minutes < 9 * 60 + 30) return 'pre';
  if (minutes >= 9 * 60 + 30 && minutes < closeMin) return 'regular';
  if (minutes >= closeMin && minutes < postEndMin) return 'post';
  return 'closed';
}

const ET_ZONE_NAME_FMT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  timeZoneName: 'short',
});

/** True while New York is on daylight time; B3 and BMV move their hours with it. */
export function isUsDaylightTime(date: Date): boolean {
  return ET_ZONE_NAME_FMT.format(date).endsWith('EDT');
}
