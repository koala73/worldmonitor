export const ECONOMIC_CALENDAR_KEY: string;
export const ECONOMIC_CALENDAR_SOURCE_VERSION: string;

type CalendarSeedMeta = { sourceVersion: string; state: string; fetchedAt: number } | null | undefined;

export function hasBeaGdpReleaseTime(meta: CalendarSeedMeta, releaseAt: number): boolean;

export function isConfirmedGdpRelease(
  meta: CalendarSeedMeta,
  releaseAt: number,
  nowMs: number,
): boolean;
