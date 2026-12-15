export const EIA_RELEASE_OVERRIDES: Readonly<Record<string, string>>;
export function usFederalHolidays(year: number): ReadonlySet<number>;
export function easternWallTime(day: number, minutes: number): number;
export function eiaReleaseFor(weekEnding: number): number;
