// IODA country reachability scoring.
//
// IODA (Georgia Tech) measures each country from outside, with two signals
// this module reads:
//   - `ping-slash24` (active probing): how many /24 blocks answer pings.
//   - `bgp`: how many /24 blocks are announced in the global routing table.
// A national shutdown drops both. Cloudflare Radar sees only its own traffic,
// so IODA is an independent second opinion on the same question.
//
// Pure functions only: the seeder fetches, this module scores. No network.

export const IODA_API_BASE = 'https://api.ioda.inetintel.cc.gatech.edu/v2';

export const IODA_DATASOURCES = Object.freeze(['ping-slash24', 'bgp']);

/**
 * Baseline window. 28 days rather than 7, so a shutdown has to last about
 * two weeks before it becomes half the window and the median absorbs it.
 * The UI still states the caveat, since a long enough shutdown does.
 */
export const BASELINE_DAYS = 28;
/** Points-per-series cap. IODA answers 28 days with its 30-minute step (1,344 points). */
export const MAX_POINTS = 2016;
/** The current reading is the median of this many newest known readings. */
export const RECENT_READINGS = 3;
/** Fewer known baseline points than this and the series reads as unknown. */
export const MIN_KNOWN_POINTS = 12;
/** A newest known reading older than this reads as unknown, not normal. */
export const MAX_READING_AGE_MS = 6 * 60 * 60 * 1000;

/** Bands, best to worst. */
export const BANDS = Object.freeze(['normal', 'degraded', 'outage', 'blackout']);

/** Lower bounds, compared against the unrounded ratio. */
export const BAND_THRESHOLDS = Object.freeze({ degraded: 0.95, outage: 0.80, blackout: 0.50 });

/**
 * Watchlist: conflict, shutdown-prone and high-risk countries first. IODA has
 * no useful signal for North Korea (almost nothing is reachable from outside),
 * so it is left out rather than shown as a permanent blackout.
 */
export const IODA_WATCHLIST = Object.freeze([
  ['AF', 'Afghanistan'], ['AM', 'Armenia'], ['AZ', 'Azerbaijan'], ['BD', 'Bangladesh'],
  ['BF', 'Burkina Faso'], ['BI', 'Burundi'], ['BY', 'Belarus'], ['CD', 'DR Congo'],
  ['CF', 'Central African Republic'], ['CM', 'Cameroon'], ['CU', 'Cuba'], ['DZ', 'Algeria'],
  ['EG', 'Egypt'], ['ER', 'Eritrea'], ['ET', 'Ethiopia'], ['GN', 'Guinea'],
  ['HT', 'Haiti'], ['IL', 'Israel'], ['IQ', 'Iraq'], ['IR', 'Iran'],
  ['KE', 'Kenya'], ['KZ', 'Kazakhstan'], ['LB', 'Lebanon'], ['LY', 'Libya'],
  ['ML', 'Mali'], ['MM', 'Myanmar'], ['MZ', 'Mozambique'], ['NE', 'Niger'],
  ['NG', 'Nigeria'], ['PK', 'Pakistan'], ['PS', 'Palestine'], ['RU', 'Russia'],
  ['SD', 'Sudan'], ['SN', 'Senegal'], ['SO', 'Somalia'], ['SS', 'South Sudan'],
  ['SY', 'Syria'], ['TD', 'Chad'], ['TG', 'Togo'], ['TJ', 'Tajikistan'],
  ['TM', 'Turkmenistan'], ['TR', 'Turkey'], ['TZ', 'Tanzania'], ['UA', 'Ukraine'],
  ['UG', 'Uganda'], ['UZ', 'Uzbekistan'], ['VE', 'Venezuela'], ['YE', 'Yemen'],
  ['ZW', 'Zimbabwe'],
]);

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Band for a ratio of current to baseline. Uses the raw ratio, never a rounded one. */
export function bandForRatio(ratio) {
  if (!Number.isFinite(ratio)) return 'unknown';
  if (ratio < BAND_THRESHOLDS.blackout) return 'blackout';
  if (ratio < BAND_THRESHOLDS.outage) return 'outage';
  if (ratio < BAND_THRESHOLDS.degraded) return 'degraded';
  return 'normal';
}

/** Severity rank: higher is worse. `unknown` is -1 so it never wins a comparison. */
export function bandRank(band) {
  return BANDS.indexOf(band);
}

/**
 * Score one IODA series.
 *
 * `series` is one entry of the raw-signals response: `from` (unix seconds),
 * `step` (seconds) and `values` (numbers, with null for a missing bin). IODA
 * returns trailing nulls for bins it has not filled yet, so "newest" always
 * means the newest KNOWN reading, timed by its own bin.
 *
 * The current reading is the median of the newest RECENT_READINGS known
 * values, so one bad probe round is not an outage. The baseline is the median
 * of every older known value in the window. Returns `band: 'unknown'` with a
 * reason when the series cannot be trusted: too few points, a stale newest
 * reading, or a zero baseline.
 */
export function scoreSeries(series, nowMs) {
  const unknown = (reason, extra = {}) => ({ band: 'unknown', ratio: null, reason, ...extra });
  if (!series || !Array.isArray(series.values)) return unknown('no-series');
  const from = Number(series.from);
  const step = Number(series.step);
  if (!Number.isFinite(from) || !Number.isFinite(step) || step <= 0) return unknown('bad-timebase');

  const known = [];
  series.values.forEach((value, index) => {
    if (typeof value === 'number' && Number.isFinite(value)) {
      known.push({ value, atMs: (from + index * step) * 1000 });
    }
  });
  if (known.length < MIN_KNOWN_POINTS) return unknown('too-few-points', { points: known.length });

  const latestAt = known[known.length - 1].atMs;
  if (nowMs - latestAt > MAX_READING_AGE_MS) {
    return unknown('stale', { points: known.length, latestAt });
  }

  const recent = known.slice(-RECENT_READINGS).map((point) => point.value);
  const baselineValues = known.slice(0, -RECENT_READINGS).map((point) => point.value);
  const baseline = median(baselineValues);
  if (!(baseline > 0)) return unknown('zero-baseline', { points: known.length, latestAt });

  const current = median(recent);
  const ratio = current / baseline;
  return {
    band: bandForRatio(ratio),
    ratio,
    current,
    baseline,
    points: known.length,
    latestAt,
    reason: '',
  };
}

/**
 * Combine the two datasource scores into the country's band: the worse of the
 * two. A datasource that reads unknown does not vote, so one dead probe
 * feed cannot hide what the other one sees; both unknown is unknown.
 */
export function combineCountry(scores) {
  let worst = null;
  for (const score of Object.values(scores)) {
    if (!score || score.band === 'unknown') continue;
    if (!worst || bandRank(score.band) > bandRank(worst.band)) worst = score;
  }
  return worst ? worst.band : 'unknown';
}

/** Pick one datasource's series out of a raw-signals response, or null. */
export function pickSeries(response, datasource) {
  const groups = Array.isArray(response?.data) ? response.data : [];
  for (const group of groups) {
    for (const series of Array.isArray(group) ? group : [group]) {
      if (series && series.datasource === datasource) return series;
    }
  }
  return null;
}

/**
 * Index a multi-country raw-signals response by uppercase country code for
 * one datasource. Keeps the first matching series per country.
 */
export function indexSeriesByCountry(response, datasource) {
  const byCode = new Map();
  const groups = Array.isArray(response?.data) ? response.data : [];
  for (const group of groups) {
    for (const series of Array.isArray(group) ? group : [group]) {
      if (!series || series.datasource !== datasource) continue;
      const code = typeof series.entityCode === 'string' ? series.entityCode.trim().toUpperCase() : '';
      if (code && !byCode.has(code)) byCode.set(code, series);
    }
  }
  return byCode;
}

/** The raw-signals URL for one or more countries and one datasource over the baseline window. */
export function rawSignalsBatchUrl(countryCodes, datasource, nowMs) {
  const codes = countryCodes.map((code) => encodeURIComponent(code)).join(',');
  const until = Math.floor(nowMs / 1000);
  const from = until - BASELINE_DAYS * 86_400;
  const params = new URLSearchParams({
    from: String(from),
    until: String(until),
    datasource,
    maxPoints: String(MAX_POINTS),
  });
  return `${IODA_API_BASE}/signals/raw/country/${codes}?${params}`;
}

/** The raw-signals URL for one country and datasource over the baseline window. */
export function rawSignalsUrl(countryCode, datasource, nowMs) {
  return rawSignalsBatchUrl([countryCode], datasource, nowMs);
}

/**
 * Truncate a ratio for publishing. Bands were already decided on the raw value;
 * rounding could carry 0.94996 up to 0.95, which reads as normal beside a
 * degraded badge, and truncating never crosses a threshold.
 */
function publishRatio(ratio) {
  return Number.isFinite(ratio) ? Math.floor(ratio * 10_000) / 10_000 : 0;
}

/**
 * Build the published record for one country from its per-datasource scores.
 */
export function buildCountryRecord(countryCode, countryName, scores) {
  const signal = (score) => ({
    band: score?.band ?? 'unknown',
    ratio: publishRatio(score?.ratio),
    latestAt: score?.latestAt ?? 0,
    points: score?.points ?? 0,
    reason: score?.reason ?? 'no-series',
  });
  return {
    countryCode,
    countryName,
    band: combineCountry(scores),
    activeProbing: signal(scores['ping-slash24']),
    bgp: signal(scores.bgp),
  };
}
