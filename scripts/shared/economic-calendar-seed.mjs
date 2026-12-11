export const ECONOMIC_CALENDAR_KEY = 'economic:econ-calendar:v1';
export const ECONOMIC_CALENDAR_SOURCE_VERSION = 'fred-bea-gdp-v1';

export function hasBeaGdpReleaseTime(meta, releaseAt) {
  return meta?.sourceVersion === ECONOMIC_CALENDAR_SOURCE_VERSION
    && meta.state === 'OK'
    && Number.isFinite(meta.fetchedAt)
    && Number.isFinite(releaseAt)
    && releaseAt > 0;
}

// The previous FRED-only writer could publish a same-quarter GDP estimate
// before the release it was attached to. Only the BEA-matched seed confirms it.
export function isConfirmedGdpRelease(meta, releaseAt, nowMs) {
  return hasBeaGdpReleaseTime(meta, releaseAt)
    && releaseAt <= meta.fetchedAt
    && releaseAt <= nowMs;
}
