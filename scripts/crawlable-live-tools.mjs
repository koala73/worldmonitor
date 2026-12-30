const REQUEST_TIMEOUT_MS = 8_000;
const MIN_VALID_TIMESTAMP_MS = Date.UTC(2000, 0, 1);
export const MAX_FUTURE_SKEW_MS = 5 * 60 * 1_000;
export const MAX_LIVE_SNAPSHOT_AGE_MS = 48 * 60 * 60 * 1_000;
const MAX_AIRSPACE_OBSERVATION_AGE_MS = 24 * 60 * 60 * 1_000;
const MAX_RENDERED_ROWS = 5;

// The country intel brief labels CII bands from shared/cii-band.js; this file
// cannot import it (see the verbatim-copy note below), so
// tests/country-brief-evidence.test.mts holds the two tables equal.
const SCORE_BANDS = [
  { min: 81, label: 'Critical' },
  { min: 66, label: 'High' },
  { min: 51, label: 'Elevated' },
  { min: 31, label: 'Normal' },
  { min: 0, label: 'Low' },
];

const ADVISORY_LABELS = {
  'do-not-travel': 'Do Not Travel',
  reconsider: 'Reconsider Travel',
  caution: 'Exercise Increased Caution',
  normal: 'Exercise Normal Precautions',
  info: 'Information Only',
};

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function nonNegativeNumber(value) {
  const numeric = finiteNumber(value);
  return numeric !== null && numeric >= 0 ? numeric : null;
}

function formatNumber(value, maximumFractionDigits = 1) {
  return new Intl.NumberFormat('en-US', {
    maximumFractionDigits,
  }).format(value);
}

// This module is copied verbatim into public/tools/live-tools.js by
// build-crawlable-corpus.mjs, so it must stay import-free at module scope. The
// generator imports THESE exports rather than mirroring them -- a "keep in
// sync" comment is a contract nothing can fail on.
export function publishedTransitCountLabel(value, { allowZero = false } = {}) {
  if (value == null || value === '') return null;
  const numeric = typeof value === 'number'
    ? value
    : Number(String(value).replace(/,/g, ''));
  // Always re-format the parsed number instead of echoing the input string:
  // a passthrough would publish "1e3" or "0x10" verbatim, and a fraction such
  // as 0.4 clears a `> 0` gate only to render as the "0" this exists to stop.
  if (
    !Number.isFinite(numeric)
    || numeric < 0
    || (numeric > 0 && numeric < 1)
    || (numeric === 0 && !allowZero)
  ) return null;
  return formatNumber(numeric, 0);
}

const ISO_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function isoDay(value) {
  return typeof value === 'string' && ISO_DAY_PATTERN.test(value) && Number.isFinite(Date.parse(`${value}T00:00:00Z`))
    ? value
    : null;
}

export function formatPortwatchDay(value) {
  const day = isoDay(value);
  if (day === null) return null;
  return new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' })
    .format(new Date(`${day}T00:00:00Z`));
}

function formatPortwatchMonth(day) {
  return new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'short', timeZone: 'UTC' })
    .format(new Date(`${day}T00:00:00Z`));
}

// "Oct 2024–Oct 2025": the baseline is a year, so month granularity is the
// honest resolution for prose; the exact days stay in the record.
export function formatPortwatchRange(from, to) {
  const start = isoDay(from);
  const end = isoDay(to);
  if (start === null || end === null) return null;
  const startLabel = formatPortwatchMonth(start);
  const endLabel = formatPortwatchMonth(end);
  return startLabel === endLabel ? startLabel : `${startLabel}–${endLabel}`;
}

// Share of the year-earlier baseline, e.g. "4%". Whole percentages from 1%
// up; one decimal below that so a near-closure reads "0.4%", not "0%".
export function formatBaselineShare(avg7d, baselineAvgDaily) {
  const current = nonNegativeNumber(avg7d);
  const baseline = finiteNumber(baselineAvgDaily);
  if (current === null || baseline === null || baseline <= 0) return null;
  const pct = (current / baseline) * 100;
  return `${pct >= 1 || pct === 0 ? formatNumber(pct, 0) : formatNumber(pct, 1)}%`;
}

/**
 * Labels for the official IMF PortWatch figures. The latest count publishes a
 * measured 0 (PortWatch reported 0 transits for Hormuz on 2026-10-17); only
 * an absent day withholds. The average line carries the baseline share when
 * the seeder stored a baseline and omits it otherwise, never inventing one.
 */
export function chokepointOfficialMetrics({
  officialLatestDate,
  officialLatestTotal,
  officialAvg7d,
  baselineAvgDaily,
  baselineFrom,
  baselineTo,
}) {
  const latestDate = formatPortwatchDay(officialLatestDate);
  const latestTransits = latestDate === null
    ? null
    : publishedTransitCountLabel(officialLatestTotal, { allowZero: true });
  const published = latestTransits !== null;
  const average = published ? nonNegativeNumber(officialAvg7d) : null;
  const averageLabel = average === null ? null : `${formatNumber(average, 1)} a day`;
  const share = average === null ? null : formatBaselineShare(average, baselineAvgDaily);
  const baselineRange = share === null ? null : formatPortwatchRange(baselineFrom, baselineTo);
  const baselineAverage = baselineRange === null ? null : formatNumber(baselineAvgDaily, 1);
  return {
    latestTransits: published ? latestTransits : null,
    latestDate: published ? latestDate : null,
    averageLabel,
    baselineShare: baselineAverage === null ? null : share,
    baselineAverage,
    baselineRange,
    average: averageLabel === null
      ? null
      : (baselineAverage === null ? averageLabel : `${averageLabel} · ${share} of ${baselineAverage}`),
  };
}

export function chokepointCoverageMetrics({
  navigationalWarnings,
  navigationalWarningsAvailable,
  aisDisruptions,
  aisSnapshotAvailable,
  congestionLevel,
  weekMovement,
}) {
  const warningCount = Math.max(0, nonNegativeNumber(navigationalWarnings) ?? 0);
  const disruptionCount = Math.max(0, nonNegativeNumber(aisDisruptions) ?? 0);
  const warningLabel = typeof navigationalWarnings === 'string' && navigationalWarnings.trim()
    ? navigationalWarnings.trim()
    : `${formatNumber(warningCount, 0)} ${warningCount === 1 ? 'warning' : 'warnings'}`;
  const disruptionLabel = typeof aisDisruptions === 'string' && aisDisruptions.trim()
    ? aisDisruptions.trim()
    : `${formatNumber(disruptionCount, 0)} AIS ${disruptionCount === 1 ? 'disruption' : 'disruptions'}`;
  return {
    navigationalWarnings: navigationalWarningsAvailable === true
      ? warningLabel
      : null,
    aisDisruptions: aisSnapshotAvailable === true
      ? disruptionLabel
      : null,
    congestion: aisSnapshotAvailable === true
      ? (humanizeToken(congestionLevel) || 'Not reported')
      : null,
    weekMovement,
  };
}

export function parseChokepointLiveMonitor(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const in24h = nonNegativeNumber(raw.in24h);
  const out24h = nonNegativeNumber(raw.out24h);
  const oil7d = nonNegativeNumber(raw.oil7d);
  if (in24h === null || out24h === null || oil7d === null) return null;
  const bypass7d = nonNegativeNumber(raw.bypass7d) ?? 0;
  const darkOut = nonNegativeNumber(raw.darkOut) ?? 0;
  return {
    in24h: Math.round(in24h),
    out24h: Math.round(out24h),
    oil7d,
    bypass7d,
    darkOut: Math.round(darkOut),
  };
}

export function chokepointLiveMonitorMetrics(chokepointId, rawLiveMonitor) {
  const monitor = parseChokepointLiveMonitor(rawLiveMonitor);
  if (!monitor) {
    return { crossings: null, oilFlow: null, note: null };
  }
  const isBab = chokepointId === 'bab_el_mandeb';
  const total = monitor.in24h + monitor.out24h;
  const dirShort = isBab
    ? `${formatNumber(monitor.in24h, 0)} N / ${formatNumber(monitor.out24h, 0)} S`
    : `${formatNumber(monitor.in24h, 0)} in / ${formatNumber(monitor.out24h, 0)} out`;
  const darkShort = !isBab && monitor.darkOut > 0
    ? ` · ${formatNumber(monitor.darkOut, 0)} dark`
    : '';
  const crossings = `${formatNumber(total, 0)} (${dirShort}${darkShort})`;

  const hasBypass = !isBab && monitor.bypass7d > 0;
  const oilFlow = hasBypass
    ? `${monitor.oil7d.toFixed(2)} mb/d strait + ${monitor.bypass7d.toFixed(2)} mb/d bypass`
    : `${monitor.oil7d.toFixed(2)} mb/d`;

  const dirLong = isBab
    ? `${formatNumber(monitor.in24h, 0)} northbound, ${formatNumber(monitor.out24h, 0)} southbound`
    : `${formatNumber(monitor.in24h, 0)} inbound, ${formatNumber(monitor.out24h, 0)} outbound${monitor.darkOut > 0 ? `, ${formatNumber(monitor.darkOut, 0)} dark-gap outbound` : ''}`;
  const flowSentence = hasBypass
    ? `7-day oil average ${monitor.oil7d.toFixed(2)} mb/d through the strait plus ${monitor.bypass7d.toFixed(2)} mb/d via Fujairah pipeline and Gulf of Oman STS bypass (${(monitor.oil7d + monitor.bypass7d).toFixed(2)} mb/d measured total)`
    : `7-day oil average ${monitor.oil7d.toFixed(2)} mb/d`;
  const note = `Live 30-minute AIS monitor (hormuz.data-tracking.net, CC BY 4.0): ${formatNumber(total, 0)} vessel crossings in the last 24h (${dirLong}); ${flowSentence}. Context only; does not alter the disruption score.`;

  return { crossings, oilFlow, note };
}

// Strict score coercion: only finite numbers and non-blank numeric strings
// qualify. A bare Number() would turn null and '' into 0 — a measured calm
// reading manufactured from an absence.
function chokepointScoreNumber(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '') return Number(value.replace(/,/g, ''));
  return Number.NaN;
}

export const CHOKEPOINT_SCORE_BANDS = Object.freeze([
  Object.freeze({ below: 20, label: 'Green' }),
  Object.freeze({ below: 50, label: 'Yellow' }),
  Object.freeze({ below: Infinity, label: 'Red' }),
]);

function chokepointBandLabel(score) {
  const numeric = chokepointScoreNumber(score);
  if (!Number.isFinite(numeric) || numeric < 0 || numeric > 100) return null;
  return CHOKEPOINT_SCORE_BANDS.find((band) => numeric < band.below).label;
}

// Segments of the live status note that are NEITHER the threat baseline NOR
// the anomaly signal: absence/coverage phrasing and operator review-hygiene
// text. The live API always sends a non-empty description, so without this
// filter every calm waterway would read as threat-driven.
const NON_SCORE_DESCRIPTION_PATTERNS = [
  /no active disruptions/i,
  /source coverage incomplete/i,
  /threat baseline last reviewed/i,
];

// The transit-anomaly signal (+10 score bonus) is observed traffic collapse,
// not baseline — surface it as its own clause, never as the threat weight.
const ANOMALY_DESCRIPTION_PATTERN = /traffic down \d+% vs .*baseline.*/i;

function splitScoreDescription(description) {
  const segments = String(description || '')
    .split(';')
    .map((segment) => segment.trim())
    .filter(Boolean);
  const anomaly = segments.find((segment) => ANOMALY_DESCRIPTION_PATTERN.test(segment)) ?? null;
  const threatSegments = segments.filter((segment) => segment !== anomaly
    && !NON_SCORE_DESCRIPTION_PATTERNS.some((pattern) => pattern.test(segment)));
  return {
    threat: threatSegments.length ? threatSegments.join('; ') : null,
    anomaly,
  };
}

function chokepointArticleName(displayName) {
  const name = String(displayName || '').trim() || 'this chokepoint';
  return `the ${name}`;
}

// The official-figure sentences shared by the passage and the score driver.
// "IMF PortWatch counted 4 transits through the Strait of Hormuz on Oct 18,
// 2026 (latest published day). The 7-day average is 3.7 a day, 4% of the
// 87.4-a-day average for Oct 2024–Oct 2025." The comparison clause exists only
// when the seeder stored a baseline; it is omitted, never estimated.
function officialCountSentences(official, name, { through }) {
  if (official.latestTransits === null) return null;
  const count = Number(official.latestTransits.replace(/,/g, ''));
  const noun = count === 1 ? 'transit' : 'transits';
  const where = through ? ` through ${name}` : '';
  const counted = `IMF PortWatch counted ${official.latestTransits} ${noun}${where} on ${official.latestDate} (latest published day).`;
  if (official.averageLabel === null) return counted;
  const comparison = official.baselineAverage === null
    ? ''
    : `, ${official.baselineShare} of the ${official.baselineAverage}-a-day average for ${official.baselineRange}`;
  return `${counted} The 7-day average is ${official.averageLabel}${comparison}.`;
}

// The traffic status that leads the passage: the PortWatch seven-day average
// against the year-earlier baseline. It describes measured traffic, never an
// official open or closed declaration, and is withheld whenever the share is
// (no published day, no seven-day average, or no baseline). The baseline is
// the year-earlier level, not a pre-crisis normal (Bab el-Mandeb's was
// already depressed), so the top band reads "Steady", not "Normal". Answer engines
// cite the trackers that lead with a status; the 2026-11-05 AI visibility
// audit found 0 of 10 Hormuz answers naming World Monitor while straits.live
// ranked #1 with the same PortWatch figure and a verdict.
export const TRAFFIC_STATUS_BANDS = Object.freeze([
  Object.freeze({ below: 10, label: 'Severely restricted' }),
  Object.freeze({ below: 50, label: 'Restricted' }),
  Object.freeze({ below: 80, label: 'Reduced' }),
  Object.freeze({ below: Infinity, label: 'Steady' }),
]);

// The band is read from the printed share, not the unrounded ratio, so the
// label and the figure beside it always agree (9.9% prints "10%" and reads
// Restricted, not Severely restricted).
export function trafficStatusLabel(baselineShare) {
  if (typeof baselineShare !== 'string') return null;
  const pct = Number(baselineShare.replace(/[,%]/g, ''));
  if (!Number.isFinite(pct)) return null;
  return TRAFFIC_STATUS_BANDS.find((band) => pct < band.below).label;
}

// PortWatch publishes each day about a week after it ends (the latest day was
// 8-9 days old on 2026-11-09/10), so the attribution states that age: a reader
// asking about "right now" must see that the traffic share is not live. The
// age is omitted when it is unknown or 0 days (a same-day figure needs no
// caveat, and "published today" would be a claim about PortWatch's release
// time that the record does not carry).
function trafficStatusSentence(official, name, lagDays = null) {
  if (official.latestDate === null) return null;
  const label = trafficStatusLabel(official.baselineShare);
  if (label === null) return null;
  const age = Number.isInteger(lagDays) && lagDays > 0
    ? `, latest day ${lagDays} ${lagDays === 1 ? 'day' : 'days'} old`
    : '';
  return `${label}: traffic through ${name} was ${official.baselineShare} of its year-earlier level in the seven published days to ${official.latestDate} (IMF PortWatch${age}).`;
}

/**
 * Whole UTC calendar days between the latest IMF PortWatch day (YYYY-MM-DD)
 * and the reading's time (an ISO string or epoch milliseconds). Null when
 * either side is missing or the day is after the reading.
 */
export function portwatchLagDays(officialLatestDate, asOf) {
  const day = isoDay(officialLatestDate);
  if (day === null) return null;
  const timestamp = typeof asOf === 'number' ? asOf : Date.parse(String(asOf ?? ''));
  if (!Number.isFinite(timestamp)) return null;
  const days = Math.floor(timestamp / 86_400_000) - Date.parse(`${day}T00:00:00Z`) / 86_400_000;
  return Number.isInteger(days) && days >= 0 ? days : null;
}

/**
 * The tool note's clause on PortWatch's publication lag, e.g. "published with
 * a lag; the latest published day is 8 days before this snapshot". The built
 * page and the client refresh both use it, so the note cannot disagree with
 * the age stated in the answer.
 */
export function portwatchLagNote(officialLatestDate, asOf) {
  const lagDays = portwatchLagDays(officialLatestDate, asOf);
  if (lagDays === null) return 'published with a lag of several days';
  if (lagDays === 0) return 'published with a lag; the latest published day is the day of this snapshot';
  return `published with a lag; the latest published day is ${lagDays} ${lagDays === 1 ? 'day' : 'days'} before this snapshot`;
}

// "5 warnings" / "1 AIS disruption" → 5 / 1. The labels come from
// chokepointCoverageMetrics; an upstream label that does not lead with a
// count is left out of the prose rather than guessed at.
function leadingCount(label) {
  const match = String(label ?? '').trim().match(/^(\d[\d,]*)\b/);
  if (!match) return null;
  const count = Number(match[1].replace(/,/g, ''));
  return Number.isFinite(count) ? count : null;
}

// The live signals that answer "right now": navigational warnings and AIS
// disruption events. AIS events are never called transits (the relay's
// zone-exit count overstates real transits roughly tenfold).
function liveSignalsClause(warnings, aisEvents, name) {
  const warningCount = leadingCount(warnings);
  const aisCount = leadingCount(aisEvents);
  const counted = (count, singular, plural) => (count === 0
    ? `no ${plural}`
    : `${formatNumber(count, 0)} ${count === 1 ? singular : plural}`);
  const parts = [
    warningCount === null ? null : counted(warningCount, 'navigational warning', 'navigational warnings'),
    aisCount === null ? null : counted(aisCount, 'AIS disruption event', 'AIS disruption events'),
  ].filter(Boolean);
  if (parts.length === 0) return null;
  const singular = parts.length === 1 && (warningCount ?? aisCount) === 1;
  return `${parts.join(' and ')} ${singular ? 'is' : 'are'} reported for ${name}.`;
}

function capitalizeFirst(text) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// Shared evidence policy for both static HTML and live hydration. The badge is
// a disruption-risk signal, not evidence that operators have opened or closed
// a waterway. AIS severity contributes to the score; the number of AIS events
// and the official PortWatch daily count are context only.
export function chokepointEvidenceNarrative({
  displayName,
  score,
  bandLabel,
  description,
  asOfText,
  asOf = null,
  partial,
  warningsLabel,
  congestionLabel,
  aisEventCountLabel,
  officialLatestDate,
  officialLatestTotal,
  officialAvg7d,
  baselineAvgDaily,
  baselineFrom,
  baselineTo,
}) {
  const numeric = chokepointScoreNumber(score);
  if (!Number.isFinite(numeric) || numeric < 0 || numeric > 100) return null;
  const band = String(bandLabel || '').trim() || chokepointBandLabel(numeric);
  const formatted = Number.isInteger(numeric) ? String(numeric) : String(Math.round(numeric * 10) / 10);
  const warnings = String(warningsLabel || '').trim() || null;
  const severity = String(congestionLabel || '').trim() || null;
  const aisEvents = String(aisEventCountLabel || '').trim() || null;
  const official = chokepointOfficialMetrics({
    officialLatestDate, officialLatestTotal, officialAvg7d, baselineAvgDaily, baselineFrom, baselineTo,
  });
  const name = chokepointArticleName(displayName);
  const dated = String(asOfText || '').trim();
  const snapshotLead = dated ? `As of ${dated}` : 'In the latest published snapshot';

  const lagDays = official.latestDate === null ? null : portwatchLagDays(officialLatestDate, asOf);
  const trafficStatus = trafficStatusSentence(official, name, lagDays);
  // The timestamp is stated once: it leads the live-signals sentence when
  // there is one, and the snapshot sentence otherwise.
  const signals = liveSignalsClause(warnings, aisEvents, name);
  const lead = signals === null ? null : `${snapshotLead}, ${signals}`;
  let passage;
  if (partial === true) {
    const officialClause = officialCountSentences(official, name, { through: false })
      ?? 'No IMF PortWatch daily transit count is published for this snapshot.';
    const caveat = trafficStatus === null
      ? 'World Monitor cannot verify operational passage status from this snapshot.'
      : 'The status compares traffic with its year-earlier level; it is not an official open or closed declaration.';
    const coverage = lead === null
      ? `${snapshotLead}, source coverage for ${name} is partial.`
      : `${lead} Source coverage for ${name} is partial.`;
    passage = `${coverage} ${officialClause} ${caveat}`;
  } else {
    const officialClause = officialCountSentences(official, name, { through: true })
      ?? `no IMF PortWatch daily transit count is published for ${name}.`;
    const counted = lead === null
      ? `${snapshotLead}, ${officialClause}`
      : `${lead} ${capitalizeFirst(officialClause)}`;
    passage = `${counted} The ${band} disruption score is a risk signal; it does not verify unrestricted passage or operational closure.`;
  }
  if (trafficStatus !== null) passage = `${trafficStatus} ${passage}`;

  const { threat, anomaly } = splitScoreDescription(description);
  const baseline = threat
    ? `Configured geopolitical baseline: ${threat.replace(/[.]+$/, '')}.`
    : 'Configured geopolitical baseline: no additional threat weight.';
  const observedInputs = [
    warnings,
    severity ? `maximum AIS congestion severity ${severity}` : null,
    anomaly ? `PortWatch daily-transit anomaly: ${anomaly.replace(/[.]+$/, '')}` : null,
  ].filter(Boolean);
  const unavailableInputs = [
    warnings === null ? 'navigational warning count' : null,
    severity === null ? 'maximum AIS congestion severity' : null,
  ].filter(Boolean);
  const observed = observedInputs.length
    ? `Observed score inputs: ${observedInputs.join('; ')}.`
    : 'Observed score inputs: none available.';
  const unavailable = unavailableInputs.length
    ? ` Unavailable score inputs: ${unavailableInputs.join('; ')}.`
    : '';
  const context = `Context only (not score inputs): AIS event count ${aisEvents ? `(${aisEvents})` : 'unavailable'}; IMF PortWatch latest daily count ${official.latestTransits !== null ? `(${official.latestTransits} on ${official.latestDate})` : 'unavailable'}.`;
  const scoreDriver = `The score of ${formatted} (${band}) has this evidence basis. ${baseline} ${observed}${unavailable} ${context}`;

  return { passage, scoreDriver };
}

const MILITARY_UPPERCASE_TOKENS = new Set([
  'USAF', 'USN', 'USMC', 'USA', 'RAF', 'RN', 'FAF', 'GAF',
  'PLAAF', 'PLAN', 'VKS', 'IAF', 'NATO', 'AWACS', 'VIP',
]);

function humanizeToken(value, prefixes = [], uppercaseTokens = null) {
  let token = String(value || '').trim();
  for (const prefix of prefixes) {
    if (prefix && token.toLowerCase().startsWith(prefix.toLowerCase())) {
      token = token.slice(prefix.length);
    }
  }
  return token
    .replace(/[_-]+/g, ' ')
    .trim()
    .replace(/[A-Za-z]+/g, (word) => {
      const upper = word.toUpperCase();
      if (uppercaseTokens?.has(upper)) return upper;
      return upper[0] + upper.slice(1).toLowerCase();
    });
}

function validTimestamp(value, now = Date.now(), maxAgeMs = null) {
  const numeric = finiteNumber(value);
  const timestamp = numeric ?? (typeof value === 'string' ? Date.parse(value) : Number.NaN);
  if (!Number.isFinite(timestamp)) return null;
  if (timestamp < MIN_VALID_TIMESTAMP_MS || timestamp > now + MAX_FUTURE_SKEW_MS) return null;
  if (maxAgeMs !== null && timestamp < now - maxAgeMs) return null;
  return timestamp;
}

function requireTimestamp(value, now, label, maxAgeMs = null) {
  const timestamp = validTimestamp(value, now, maxAgeMs);
  if (timestamp === null) throw new Error(`${label} timestamp is unavailable, stale, or invalid`);
  return timestamp;
}

export function instabilityBand(score) {
  const numeric = finiteNumber(score);
  if (numeric === null || numeric < 0 || numeric > 100) return null;
  return SCORE_BANDS.find((band) => numeric >= band.min)?.label ?? null;
}

export function formatAdvisory(value) {
  const token = String(value || '').trim().toLowerCase();
  if (ADVISORY_LABELS[token]) return ADVISORY_LABELS[token];
  const normalized = humanizeToken(token);
  return normalized || 'Not present';
}

export const CII_MOVEMENT_UNCHANGED = 'Unchanged';
export const CII_MOVEMENT_NO_EARLIER_READING = 'No earlier reading';
// Labels frozen before "Unchanged" and "No earlier reading" were split. They
// covered both a measured zero and a missing prior reading, so a snapshot
// carrying one supports no movement claim at all.
const LEGACY_CONFLATED_CII_MOVEMENT_LABELS = new Set([
  'Stable',
  'Stable / unavailable',
  'Stable or unavailable',
]);

export function isLegacyConflatedCiiMovementLabel(label) {
  return LEGACY_CONFLATED_CII_MOVEMENT_LABELS.has(String(label || '').trim());
}

function hasComparedTrend(trend) {
  const token = String(trend || '').trim().toUpperCase();
  return token !== '' && token !== 'TREND_DIRECTION_UNSPECIFIED';
}

export function formatTrend(dynamicScore, trend) {
  const delta = finiteNumber(dynamicScore);
  if (delta !== null) {
    if (delta > 0) return `Rising +${formatNumber(delta)}`;
    if (delta < 0) return `Falling ${formatNumber(delta)}`;
    // The server sends dynamicScore 0 with UNSPECIFIED when it had no usable
    // prior reading; only a compared trend makes the zero a real "no change".
    return hasComparedTrend(trend) ? CII_MOVEMENT_UNCHANGED : CII_MOVEMENT_NO_EARLIER_READING;
  }

  const normalized = humanizeToken(trend, ['TREND_DIRECTION_']);
  if (normalized && normalized !== 'Unspecified') return normalized;
  return CII_MOVEMENT_NO_EARLIER_READING;
}

export const DEFAULT_CII_MOVEMENT_INTERVAL = 'over approximately 24 hours';

export function parseCiiMovement(trend, { intervalPhrase = DEFAULT_CII_MOVEMENT_INTERVAL } = {}) {
  const interval = String(intervalPhrase || '').trim() || DEFAULT_CII_MOVEMENT_INTERVAL;
  const normalized = String(trend || '').trim();
  if (normalized === CII_MOVEMENT_UNCHANGED) {
    return { change24h: 0, movementText: `unchanged ${interval}` };
  }
  // movementText null tells callers to drop the movement clause entirely.
  if (
    normalized === CII_MOVEMENT_NO_EARLIER_READING
    || LEGACY_CONFLATED_CII_MOVEMENT_LABELS.has(normalized)
  ) {
    return { change24h: null, movementText: null };
  }
  const match = normalized.match(/^(Rising|Falling) ([+-]?\d+(?:\.\d+)?)$/);
  if (!match) throw new Error(`Invalid CII movement label: ${normalized || '(empty)'}`);
  const change24h = Number(match[2]);
  const magnitude = Math.abs(change24h);
  const unit = magnitude === 1 ? 'point' : 'points';
  const direction = match[1] === 'Rising' ? 'up' : 'down';
  return {
    change24h,
    movementText: `${direction} ${magnitude} ${unit} ${interval}`,
  };
}

function compareCiiRankingRows(left, right, publishedCodes = []) {
  const scoreDelta = right.scoreValue - left.scoreValue;
  if (scoreDelta !== 0) return scoreDelta;
  if (publishedCodes.length === 0) return 0;
  const order = new Map(publishedCodes.map((code, index) => [code, index]));
  return (order.get(left.code) ?? Number.POSITIVE_INFINITY)
    - (order.get(right.code) ?? Number.POSITIVE_INFINITY);
}

export function liveRiskViewModel(payload, now = Date.now()) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Country risk response is not an object');
  }
  if (payload.upstreamUnavailable === true) {
    throw new Error('Country risk upstream is temporarily unavailable');
  }

  const cii = payload.cii;
  const score = finiteNumber(cii?.combinedScore);
  const band = instabilityBand(score);
  const sanctionsCount = Math.max(0, finiteNumber(payload.sanctionsCount) ?? 0);
  const sanctions = sanctionsCount > 0
    ? `${formatNumber(sanctionsCount, 0)} designated ${sanctionsCount === 1 ? 'entity' : 'entities'}`
    : payload.sanctionsActive
      ? 'Active designations'
      : 'None in feed';

  if (score === null || band === null) {
    // No combined instability score — render a labelled partial result when
    // an independent sub-signal (advisory or sanctions feed) is present
    // instead of discarding the whole response. Fail closed only when the
    // response carries nothing at all.
    const hasSubSignal = String(payload.advisoryLevel || '').trim() !== ''
      || sanctionsCount > 0
      || payload.sanctionsActive === true;
    if (!hasSubSignal) {
      throw new Error('No current instability score is available for this country');
    }
    return {
      partial: true,
      score: null,
      band: null,
      trend: null,
      advisory: formatAdvisory(payload.advisoryLevel),
      sanctions,
      // Sub-signals are served live at request time; the payload timestamp
      // may be absent (fetchedAt: 0) when no CII was computed.
      computedAt: validTimestamp(
        finiteNumber(payload.fetchedAt) ?? finiteNumber(cii?.computedAt),
        now,
        MAX_LIVE_SNAPSHOT_AGE_MS,
      ),
      methodologyVersion: '',
    };
  }

  const computedAt = requireTimestamp(
    finiteNumber(payload.fetchedAt) ?? finiteNumber(cii?.computedAt),
    now,
    'Country risk',
    MAX_LIVE_SNAPSHOT_AGE_MS,
  );

  return {
    partial: false,
    score: formatNumber(score),
    band,
    trend: formatTrend(cii?.dynamicScore, cii?.trend),
    advisory: formatAdvisory(payload.advisoryLevel || cii?.advisoryLevel),
    sanctions,
    computedAt,
    methodologyVersion: String(cii?.methodologyVersion || '').trim(),
  };
}

export function ciiRankingViewModel(payload, now = Date.now()) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.ciiScores)) {
    throw new Error('CII ranking response is unavailable');
  }
  if (payload.degraded === true || payload.stale === true) {
    throw new Error('CII ranking response is degraded or stale');
  }
  if (payload.ciiScores.length === 0) {
    throw new Error('CII ranking response is unavailable');
  }

  const seenCodes = new Set();
  const methodologyVersions = new Set();
  const rows = payload.ciiScores.map((entry) => {
    const code = String(entry?.region || '').trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(code)) throw new Error('CII ranking country code is invalid');
    if (seenCodes.has(code)) throw new Error(`CII ranking contains duplicate country ${code}`);
    seenCodes.add(code);

    const scoreValue = finiteNumber(entry?.combinedScore);
    const band = instabilityBand(scoreValue);
    const change24h = finiteNumber(entry?.dynamicScore);
    if (scoreValue === null || band === null || change24h === null || change24h < -100 || change24h > 100) {
      throw new Error(`CII ranking score is invalid for ${code}`);
    }
    const computedAt = requireTimestamp(
      entry?.computedAt,
      now,
      `CII ranking ${code}`,
      MAX_LIVE_SNAPSHOT_AGE_MS,
    );
    const methodologyVersion = String(entry?.methodologyVersion || '').trim();
    if (!methodologyVersion) throw new Error(`CII ranking methodology is unavailable for ${code}`);
    methodologyVersions.add(methodologyVersion);

    return {
      code,
      score: formatNumber(scoreValue),
      scoreValue,
      band,
      trend: formatTrend(change24h, entry?.trend),
      computedAt,
      methodologyVersion,
    };
  }).sort((left, right) => compareCiiRankingRows(left, right));

  if (methodologyVersions.size !== 1) {
    throw new Error('CII ranking response mixes methodology versions');
  }
  return {
    rows,
    updatedAt: Math.max(...rows.map((row) => row.computedAt)),
    methodologyVersion: rows[0].methodologyVersion,
  };
}

function normalizeBounds(bounds) {
  if (!Array.isArray(bounds) || bounds.length !== 4) return null;
  const values = bounds.map(finiteNumber);
  if (values.some((value) => value === null)) return null;
  const [south, west, north, east] = values;
  if (south < -90 || north > 90 || south > north || west < -180 || west > 180 || east < -180 || east > 180) {
    return null;
  }
  return [south, west, north, east];
}

export function pointInBounds(lat, lon, bounds) {
  const latitude = finiteNumber(lat);
  const longitude = finiteNumber(lon);
  const normalized = normalizeBounds(bounds);
  if (latitude === null || longitude === null || !normalized) return false;
  const [south, west, north, east] = normalized;
  if (latitude < south || latitude > north) return false;
  return west <= east
    ? longitude >= west && longitude <= east
    : longitude >= west || longitude <= east;
}

export function chokepointStatusViewModel(payload, chokepointId, now = Date.now()) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Chokepoint status response is not an object');
  }
  if (!Array.isArray(payload.chokepoints)) {
    throw new Error('Chokepoint status list is unavailable');
  }
  const row = payload.chokepoints.find((entry) => entry?.id === chokepointId);
  if (!row) throw new Error('Requested chokepoint is not present in the status response');

  const score = finiteNumber(row.disruptionScore);
  if (score === null || score < 0 || score > 100) {
    throw new Error('Chokepoint disruption score is unavailable');
  }
  const statusToken = String(row.status || '').trim().toLowerCase();
  if (!['green', 'yellow', 'red'].includes(statusToken)) {
    throw new Error('Chokepoint status is unavailable');
  }
  const status = humanizeToken(statusToken);
  const fetchedAt = requireTimestamp(
    payload.fetchedAt,
    now,
    'Chokepoint status',
    MAX_LIVE_SNAPSHOT_AGE_MS,
  );
  const transit = row.transitSummary;
  // dataAvailable is PortWatch history presence, so it gates wowChangePct and
  // the official figures below. The relay's AIS window count (todayTotal) is
  // deliberately not read: it counts vessels leaving a wide geofence around
  // the waterway, port traffic included, and reached the page as "transits"
  // (38 for Hormuz on 2026-10-22 against PortWatch's 4).
  const transitAvailable = transit?.dataAvailable === true;
  const weekMovement = transitAvailable ? finiteNumber(transit.wowChangePct) : null;
  // The proto carries absence as an empty date / empty baseline_from with the
  // numbers at 0; a 0 here is never a measurement, so both are read together.
  const officialLatestDate = transitAvailable ? isoDay(transit.officialLatestDate) : null;
  const officialLatestTotal = officialLatestDate === null ? null : nonNegativeNumber(transit.officialLatestTotal);
  const officialAvg7d = officialLatestTotal === null ? null : nonNegativeNumber(transit.officialAvg7d);
  const baselineFrom = transitAvailable ? isoDay(transit.baselineFrom) : null;
  const baselineTo = baselineFrom === null ? null : isoDay(transit.baselineTo);
  const baselineAvgDaily = baselineTo === null ? null : finiteNumber(transit.baselineAvgDaily);
  const baselineAvailable = baselineAvgDaily !== null && baselineAvgDaily > 0;
  const coverageMetrics = chokepointCoverageMetrics({
    navigationalWarnings: row.activeWarnings,
    navigationalWarningsAvailable: row.navigationalWarningsAvailable === true,
    aisDisruptions: row.aisDisruptions,
    aisSnapshotAvailable: row.aisSnapshotAvailable === true,
    congestionLevel: row.congestionLevel,
    weekMovement: weekMovement === null
      ? null
      : `${weekMovement > 0 ? '+' : ''}${formatNumber(weekMovement)}% vs prior week`,
  });

  const liveMonitor = parseChokepointLiveMonitor(row.liveMonitor);

  return {
    disruptionScore: formatNumber(score, 0),
    status,
    congestion: coverageMetrics.congestion,
    navigationalWarnings: coverageMetrics.navigationalWarnings,
    aisDisruptions: coverageMetrics.aisDisruptions,
    // null, never a placeholder sentence — see publishableChokepointDescription in
    // scripts/crawlable-chokepoint-live.mjs (#7530).
    description: String(row.description || '').trim() || null,
    officialLatestDate: officialLatestTotal === null ? null : officialLatestDate,
    officialLatestTotal,
    officialAvg7d,
    baselineAvgDaily: baselineAvailable ? baselineAvgDaily : null,
    baselineFrom: baselineAvailable ? baselineFrom : null,
    baselineTo: baselineAvailable ? baselineTo : null,
    weekMovement: coverageMetrics.weekMovement,
    fetchedAt,
    // A missing baseline is not missing coverage: the official count still
    // answers the question, only the year-earlier comparison is omitted.
    partial: payload.upstreamUnavailable === true
      || !transitAvailable
      || officialLatestTotal === null
      || coverageMetrics.navigationalWarnings === null
      || coverageMetrics.aisDisruptions === null,
    ...(liveMonitor ? { liveMonitor } : {}),
  };
}

function crisisSummary(result, expectedCode, now) {
  const summary = result?.payload?.summary;
  if (!summary || typeof summary !== 'object') return null;
  if (String(summary.countryCode || '').toUpperCase() !== expectedCode) return null;
  const events = nonNegativeNumber(summary.conflictEventsTotal);
  const political = nonNegativeNumber(summary.conflictPoliticalViolenceEvents);
  const fatalities = nonNegativeNumber(summary.conflictFatalities);
  const demonstrations = nonNegativeNumber(summary.conflictDemonstrations);
  const referencePeriod = String(summary.referencePeriod || '').trim();
  const updatedAt = validTimestamp(summary.updatedAt, now, MAX_LIVE_SNAPSHOT_AGE_MS);
  if (
    events === null
    || political === null
    || fatalities === null
    || demonstrations === null
    || !referencePeriod
    || updatedAt === null
  ) {
    return null;
  }
  return {
    code: expectedCode,
    name: String(summary.countryName || '').trim(),
    events,
    political,
    fatalities,
    demonstrations,
    referencePeriod,
    updatedAt,
  };
}

export function crisisTrackerViewModel(results, countries, now = Date.now()) {
  if (!Array.isArray(results) || !Array.isArray(countries) || countries.length === 0) {
    throw new Error('Crisis coverage is unavailable');
  }

  const countryByCode = new Map(countries.map((country) => [
    String(country.code || '').toUpperCase(),
    String(country.name || country.code || '').trim(),
  ]));
  const rows = [];
  for (const result of results) {
    const code = String(result?.code || '').toUpperCase();
    if (!countryByCode.has(code)) continue;
    const summary = crisisSummary(result, code, now);
    if (summary) {
      rows.push({
        ...summary,
        name: summary.name || countryByCode.get(code),
      });
    }
  }
  if (rows.length === 0) throw new Error('No current crisis summaries are available');

  rows.sort((a, b) => a.name.localeCompare(b.name, 'en-US'));
  const validCodes = new Set(rows.map((row) => row.code));
  const missingCountries = [...countryByCode]
    .filter(([code]) => !validCodes.has(code))
    .map(([, name]) => name);
  const periods = new Set(rows.map((row) => row.referencePeriod));
  const samePeriod = periods.size === 1;
  const sum = (field) => rows.reduce((total, row) => total + row[field], 0);

  return {
    state: missingCountries.length === 0 && samePeriod ? 'ready' : 'partial',
    eventsTotal: samePeriod ? formatNumber(sum('events'), 0) : null,
    politicalViolenceEvents: samePeriod ? formatNumber(sum('political'), 0) : null,
    fatalities: samePeriod ? formatNumber(sum('fatalities'), 0) : null,
    demonstrations: samePeriod ? formatNumber(sum('demonstrations'), 0) : null,
    referencePeriod: samePeriod ? rows[0].referencePeriod : 'Mixed reference periods',
    updatedAt: Math.max(...rows.map((row) => row.updatedAt)),
    missingCountries,
    rows,
  };
}

export function hazardPulseViewModel(payload, { now = Date.now(), bounds = null } = {}) {
  if (!payload || typeof payload !== 'object' || payload.dataAvailable !== true) {
    throw new Error('Natural-hazard snapshot is unavailable');
  }
  const fetchedAt = requireTimestamp(
    payload.fetchedAt,
    now,
    'Natural-hazard snapshot',
    MAX_LIVE_SNAPSHOT_AGE_MS,
  );
  if (!Array.isArray(payload.events)) throw new Error('Natural-hazard events are unavailable');
  const normalizedBounds = bounds === null ? null : normalizeBounds(bounds);
  if (bounds !== null && !normalizedBounds) throw new Error('Country bounds are invalid');

  let malformedOpenEvents = 0;
  const events = payload.events
    .filter((event) => event && event.closed !== true)
    .map((event) => {
      const lat = finiteNumber(event.lat);
      const lon = finiteNumber(event.lon);
      if (lat === null || lon === null) {
        malformedOpenEvents += 1;
        return null;
      }
      if (normalizedBounds && !pointInBounds(lat, lon, normalizedBounds)) return null;
      const date = validTimestamp(event.date, now);
      if (date === null) {
        malformedOpenEvents += 1;
        return null;
      }
      const rawMagnitude = finiteNumber(event.magnitude);
      const magnitude = rawMagnitude !== null && rawMagnitude > 0 ? rawMagnitude : null;
      return {
        id: String(event.id || ''),
        title: String(event.title || '').trim() || 'Untitled event',
        category: String(event.categoryTitle || '').trim()
          || humanizeToken(event.category)
          || 'Other',
        date,
        magnitude,
        magnitudeUnit: String(event.magnitudeUnit || '').trim(),
        source: String(event.sourceName || '').trim() || 'Source not reported',
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.date - a.date);
  if (events.length === 0 && malformedOpenEvents > 0) {
    throw new Error('Natural-hazard observations are malformed');
  }

  const categoryCounts = new Map();
  for (const event of events) {
    categoryCounts.set(event.category, (categoryCounts.get(event.category) || 0) + 1);
  }
  const categories = [...categoryCounts]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'en-US'))
    .map(([category, count]) => `${category} ${count}`)
    .join(' · ');
  const magnitudeEvents = events.filter((event) => event.magnitude !== null);
  const magnitudeDomains = new Set(
    magnitudeEvents.map((event) => `${event.category}::${event.magnitudeUnit}`),
  );
  const strongestEvent = magnitudeDomains.size <= 1
    ? [...magnitudeEvents].sort((a, b) => b.magnitude - a.magnitude)[0]
    : null;

  return {
    total: formatNumber(events.length, 0),
    categories: categories || 'No current matches',
    strongest: magnitudeDomains.size > 1
      ? 'Mixed units — see events'
      : strongestEvent
        ? `${formatNumber(strongestEvent.magnitude)}${strongestEvent.magnitudeUnit ? ` ${strongestEvent.magnitudeUnit}` : ''}`
        : 'Not reported',
    latestAt: events[0]?.date ?? null,
    fetchedAt,
    events: events.slice(0, MAX_RENDERED_ROWS),
  };
}

const AIRPORT_SEVERITY_RANK = {
  severe: 5,
  major: 4,
  moderate: 3,
  minor: 2,
  normal: 1,
  unknown: 0,
  unspecified: 0,
};

function airportSeverity(value) {
  const severity = humanizeToken(value, ['FLIGHT_DELAY_SEVERITY_']).toLowerCase();
  return Object.hasOwn(AIRPORT_SEVERITY_RANK, severity) ? severity : 'unknown';
}

export function airportDisruptionViewModel(payload, bounds, now = Date.now()) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.alerts) || payload.alerts.length === 0) {
    throw new Error('Airport coverage is unavailable');
  }
  const normalizedBounds = normalizeBounds(bounds);
  if (!normalizedBounds) throw new Error('Country bounds are invalid');
  const hasFreshCoverageAnywhere = payload.alerts.some((alert) => (
    validTimestamp(alert?.updatedAt, now, MAX_AIRSPACE_OBSERVATION_AGE_MS) !== null
  ));
  if (!hasFreshCoverageAnywhere) throw new Error('Airport coverage is unavailable');

  const matchingAlerts = payload.alerts
    .filter((alert) => {
      const lat = finiteNumber(alert?.location?.latitude);
      const lon = finiteNumber(alert?.location?.longitude);
      return lat !== null && lon !== null && pointInBounds(lat, lon, normalizedBounds);
    });
  const alerts = matchingAlerts
    .map((alert) => {
      const severity = airportSeverity(alert.severity);
      const updatedAt = validTimestamp(alert.updatedAt, now, MAX_AIRSPACE_OBSERVATION_AGE_MS);
      if (updatedAt === null) return null;
      return {
        iata: String(alert.iata || '').trim() || '—',
        name: String(alert.name || '').trim() || 'Monitored airport',
        severity,
        delayMinutes: Math.max(0, nonNegativeNumber(alert.avgDelayMinutes) ?? 0),
        reason: String(alert.reason || '').trim(),
        source: humanizeToken(alert.source, ['FLIGHT_DELAY_SOURCE_']) || 'Source not reported',
        updatedAt,
      };
    })
    .filter(Boolean);
  if (matchingAlerts.length > 0 && alerts.length === 0) {
    throw new Error('Airport coverage is unavailable');
  }

  const unknown = alerts.filter((alert) => alert.severity === 'unknown' || alert.severity === 'unspecified');
  const normal = alerts.filter((alert) => alert.severity === 'normal');
  const disrupted = alerts.filter((alert) => !['unknown', 'unspecified', 'normal'].includes(alert.severity));
  disrupted.sort((a, b) => (
    (AIRPORT_SEVERITY_RANK[b.severity] || 0) - (AIRPORT_SEVERITY_RANK[a.severity] || 0)
    || b.delayMinutes - a.delayMinutes
  ));

  return {
    monitored: formatNumber(alerts.length, 0),
    disrupted: formatNumber(disrupted.length, 0),
    normal: formatNumber(normal.length, 0),
    unknown: formatNumber(unknown.length, 0),
    updatedAt: alerts.length ? Math.max(...alerts.map((alert) => alert.updatedAt)) : null,
    alerts: disrupted.slice(0, MAX_RENDERED_ROWS),
  };
}

export function militaryFlightsViewModel(payload, now = Date.now()) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.flights)) {
    throw new Error('Military-flight observations are unavailable');
  }
  const flights = payload.flights
    .map((flight) => {
      const lastSeenAt = validTimestamp(
        flight?.lastSeenAt,
        now,
        MAX_AIRSPACE_OBSERVATION_AGE_MS,
      );
      if (lastSeenAt === null) return null;
      return {
        id: String(flight.id || ''),
        callsign: String(flight.callsign || '').trim() || 'Callsign not reported',
        aircraftType: humanizeToken(flight.aircraftType, ['MILITARY_AIRCRAFT_TYPE_'], MILITARY_UPPERCASE_TOKENS) || 'Unknown',
        operator: humanizeToken(flight.operator, ['MILITARY_OPERATOR_'], MILITARY_UPPERCASE_TOKENS) || 'Operator not reported',
        lastSeenAt,
        interesting: flight.isInteresting === true,
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
    .slice(0, 100);
  if (flights.length === 0) {
    throw new Error('Military-flight observations are unavailable');
  }

  return {
    returned: formatNumber(flights.length, 0),
    interesting: formatNumber(flights.filter((flight) => flight.interesting).length, 0),
    latestSeenAt: flights[0].lastSeenAt,
    flights: flights.slice(0, MAX_RENDERED_ROWS),
  };
}

// The relay stores the seed for 45 minutes (PIZZINT_SEED_TTL in ais-relay.cjs);
// the margin covers edge caching. Older than this is not the current level.
const MAX_PIZZINT_AGE_MS = 60 * 60 * 1_000;

// English activity labels as the dashboard header shows them
// (components.pizzint.defconLabels in src/locales/en.json).
// The relay publishes a level only while a venue reports live busyness, so the
// weekly freeze often finds none and carries the previous edition's reading.
// Past two weeks a dated level says more about the archive than the index. The
// build drops such a reading, and an open page drops it once it ages past this.
export const MAX_PUBLISHED_PIZZA_INDEX_AGE_MS = 14 * 24 * 60 * 60 * 1_000;

export const PIZZINT_LEVEL_LABELS = {
  1: 'Maximum Activity',
  2: 'High Activity',
  3: 'Elevated Activity',
  4: 'Above Normal',
  5: 'Normal Activity',
};

// Mirrors PizzIntIndicator.getStatusLabel and the toLocation baseline rule in
// src/services/pizzint.ts, in sentence case for a reading page.
// A fresh, open venue with a live signal, as the relay's hasLiveSignal reads it.
function isLivePizzIntVenue(location) {
  return location?.dataFreshness === 'DATA_FRESHNESS_FRESH'
    && location.isClosedNow !== true
    && location.noLiveSignal !== true;
}

function pizzIntVenueStatus(location) {
  // A stale row can ride along in a fresh poll; its stored busyness is not current.
  if (location.dataFreshness !== 'DATA_FRESHNESS_FRESH') return 'No data';
  if (location.isClosedNow === true) return 'Closed';
  if (location.noLiveSignal === true) return 'No data';
  const percentage = location.hasBaseline === true
    ? finiteNumber(location.percentageOfUsual)
    : finiteNumber(location.percentageOfUsual) || null;
  if (percentage === null) return 'No baseline';
  const deviation = Math.round(percentage - 100);
  if (location.isSpike === true) return `Spike +${deviation}%`;
  if (Math.abs(deviation) <= 10) return 'Normal';
  return `${deviation > 0 ? '+' : '−'}${Math.abs(deviation)}% vs usual`;
}

export function pizzIntViewModel(payload, now = Date.now()) {
  const status = payload?.pizzint;
  const unavailable = { available: false, level: '—', label: 'No current reading', updatedAt: null, venues: [] };
  // The relay publishes nothing without a live reading, so an expired seed is
  // the normal "no venue is reporting" answer, not a failure.
  if (status === undefined || status === null) return unavailable;
  if (typeof status !== 'object') throw new Error('Pizza Index status is malformed');
  const level = status.defconLevel;
  if (!Number.isInteger(level) || !PIZZINT_LEVEL_LABELS[level]) {
    throw new Error('Pizza Index level is outside 1-5');
  }
  const updatedAt = validTimestamp(status.updatedAt, now, MAX_PIZZINT_AGE_MS);
  const locations = Array.isArray(status.locations) ? status.locations : [];
  if (
    updatedAt === null
    || status.dataFreshness !== 'DATA_FRESHNESS_FRESH'
    || !(status.locationsMonitored > 0)
    // The relay also publishes closed-only polls; those are not a live reading.
    || !locations.some(isLivePizzIntVenue)
  ) {
    return unavailable;
  }
  return {
    available: true,
    level: String(level),
    label: PIZZINT_LEVEL_LABELS[level],
    updatedAt,
    venues: locations.map((location) => ({
      name: String(location?.name || 'Unnamed venue'),
      status: pizzIntVenueStatus(location ?? {}),
    })),
  };
}

/**
 * The dated sentence above the level, or null when no level is current. The
 * routing middleware renders it into the HTML a crawler reads
 * (scripts/live-pages/pentagon-pizza-index.mjs); the page keeps it in step.
 */
export function pizzIntAnswerText(view) {
  if (!view?.available || view.updatedAt === null) return null;
  return `As of ${formatDateTime(view.updatedAt)}, the Pentagon Pizza Index is at level ${view.level}, ${view.label}.`;
}

async function fetchWithTimeout(
  url,
  options = {},
  fetchImpl = fetch,
  timeoutMs = REQUEST_TIMEOUT_MS,
  readJson = false,
) {
  const controller = new AbortController();
  const externalSignal = options.signal;
  let rejectCancellation;
  let cancelled = false;
  const cancellation = new Promise((_, reject) => {
    rejectCancellation = reject;
  });
  const cancel = (message, name) => {
    if (cancelled) return;
    cancelled = true;
    const error = new Error(message);
    error.name = name;
    controller.abort(error);
    rejectCancellation(error);
  };
  const abort = () => cancel('Live data request aborted', 'AbortError');
  externalSignal?.addEventListener('abort', abort, { once: true });
  if (externalSignal?.aborted) abort();
  const timer = setTimeout(
    () => cancel(`Live data request timed out after ${timeoutMs}ms`, 'TimeoutError'),
    timeoutMs,
  );
  try {
    const operation = (async () => {
      const response = await fetchImpl(url, {
        ...options,
        signal: controller.signal,
        credentials: 'include',
      });
      const payload = readJson && response.ok ? await response.json() : null;
      return { response, payload };
    })();
    return await Promise.race([operation, cancellation]);
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', abort);
  }
}

const ANONYMOUS_SESSION_STORAGE_KEY = 'wm-session-exp';
const ANONYMOUS_SESSION_REFRESH_MARGIN_MS = 5 * 60 * 1000;

let anonymousSessionPromise = null;
let anonymousSessionGeneration = 0;
let anonymousSessionFallbackExpiry = null;
let anonymousSessionFallbackStorage = null;

function currentAnonymousSessionStorage() {
  try {
    return typeof globalThis.sessionStorage === 'undefined' ? null : globalThis.sessionStorage;
  } catch {
    return null;
  }
}

function loadAnonymousSessionExpiry() {
  const storage = currentAnonymousSessionStorage();
  if (!storage) {
    return anonymousSessionFallbackStorage === null ? anonymousSessionFallbackExpiry : null;
  }
  try {
    const parsed = JSON.parse(storage.getItem(ANONYMOUS_SESSION_STORAGE_KEY) || 'null');
    return typeof parsed?.exp === 'number' ? parsed.exp : null;
  } catch {
    return anonymousSessionFallbackStorage === storage ? anonymousSessionFallbackExpiry : null;
  }
}

function saveAnonymousSessionExpiry(exp) {
  const storage = currentAnonymousSessionStorage();
  anonymousSessionFallbackExpiry = exp;
  anonymousSessionFallbackStorage = storage;
  if (!storage) return;
  try {
    storage.setItem(ANONYMOUS_SESSION_STORAGE_KEY, JSON.stringify({ exp }));
  } catch {
    // Storage can be unavailable in privacy-restricted browsers.
  }
}

function clearAnonymousSession() {
  const storage = currentAnonymousSessionStorage();
  anonymousSessionFallbackExpiry = null;
  anonymousSessionFallbackStorage = storage;
  if (!storage) return;
  try {
    storage.removeItem(ANONYMOUS_SESSION_STORAGE_KEY);
  } catch {
    // Storage can be unavailable in privacy-restricted browsers.
  }
}

function hasFreshAnonymousSession() {
  const expiry = loadAnonymousSessionExpiry();
  return expiry !== null && expiry - ANONYMOUS_SESSION_REFRESH_MARGIN_MS > Date.now();
}

async function ensureAnonymousSession(fetchImpl, timeoutMs) {
  if (anonymousSessionPromise) return anonymousSessionPromise;
  if (hasFreshAnonymousSession()) return;
  anonymousSessionPromise = fetchWithTimeout('/api/wm-session', {
    method: 'POST',
  }, fetchImpl, timeoutMs, true).then(({ response, payload }) => {
    if (!response.ok) throw new Error(`Anonymous session request failed (${response.status})`);
    if (typeof payload?.exp !== 'number') {
      throw new Error('Anonymous session response did not include an expiry');
    }
    saveAnonymousSessionExpiry(payload.exp);
    anonymousSessionGeneration += 1;
  }).finally(() => {
    anonymousSessionPromise = null;
  });
  return anonymousSessionPromise;
}

export async function requestLiveJson(
  url,
  {
    fetchImpl = fetch,
    signal,
    timeoutMs = REQUEST_TIMEOUT_MS,
    preflightSession = false,
  } = {},
) {
  if (preflightSession) {
    await ensureAnonymousSession(fetchImpl, timeoutMs);
  }
  const requestSessionGeneration = anonymousSessionGeneration;
  let { response, payload } = await fetchWithTimeout(
    url,
    { signal },
    fetchImpl,
    timeoutMs,
    true,
  );
  if (response.status === 401) {
    if (requestSessionGeneration === anonymousSessionGeneration) {
      clearAnonymousSession();
      await ensureAnonymousSession(fetchImpl, timeoutMs);
    }
    ({ response, payload } = await fetchWithTimeout(
      url,
      { signal },
      fetchImpl,
      timeoutMs,
      true,
    ));
  }
  if (!response.ok) throw new Error(`Live data request failed (${response.status})`);
  return payload;
}

function setText(root, selector, value) {
  const element = root.querySelector(selector);
  if (element) element.textContent = value;
}

function setOptionalMetric(root, selector, value) {
  const element = root.querySelector(selector);
  if (!element) return;
  const metric = element.closest('.metric');
  const available = value !== null && value !== undefined;
  element.textContent = available ? value : '';
  if (metric) metric.hidden = !available;
}

// The status note is optional prose, not a labelled metric: hide the paragraph
// itself rather than leaving an empty <p> or writing a placeholder sentence
// into it (#7530).
function setOptionalDescription(root, selector, value) {
  const element = root.querySelector(selector);
  if (!element) return;
  const text = value === null || value === undefined ? '' : String(value);
  element.textContent = text;
  element.hidden = text === '';
}

function formatDateTime(timestamp) {
  if (timestamp === null) return 'Time unavailable';
  return new Intl.DateTimeFormat('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    // UTC to match the static page's timestamps (formatStaticDateTime in
    // build-crawlable-corpus.mjs); the reader's zone put "GMT+4" beside "UTC".
    timeZone: 'UTC',
    timeZoneName: 'short',
  }).format(new Date(timestamp));
}

function setToolState(tool, state, status) {
  tool.dataset.state = state;
  setText(tool, '[data-live-status]', status);
  // While loading, a tool with no published pulse has an empty grid and a
  // paragraph explaining the wait. Revealing the grid before values arrive
  // would swap that explanation for blank labelled metrics.
  const revealValues = state !== 'loading' || hasPublishedLivePulse(tool);
  for (const busy of tool.querySelectorAll('[data-live-grid]')) {
    if (revealValues) busy.hidden = false;
    busy.setAttribute('aria-busy', state === 'loading' ? 'true' : 'false');
  }
  for (const fallback of tool.querySelectorAll('[data-live-fallback]')) {
    fallback.hidden = revealValues;
  }
  for (const description of tool.querySelectorAll('[data-chokepoint-description]')) {
    // Only reveal a note that has text. The status note is optional (#7530),
    // so an unconditional reveal would surface an empty paragraph.
    if (revealValues && description.textContent.trim()) description.hidden = false;
  }
  for (const control of tool.querySelectorAll('[data-live-refresh]')) {
    control.disabled = state === 'loading';
  }
}

function setTime(root, selector, timestamp, prefix) {
  const element = root.querySelector(selector);
  if (!element) return;
  let target = element;
  if (element.tagName !== 'TIME') {
    const replacement = (root.ownerDocument || document).createElement('time');
    for (const attr of element.attributes) {
      if (attr.name.startsWith('data-')) {
        replacement.setAttribute(attr.name, attr.value);
      }
    }
    element.replaceWith(replacement);
    target = replacement;
  }
  if (timestamp === null) {
    target.textContent = `${prefix} time unavailable`;
    target.removeAttribute('datetime');
    return;
  }
  target.textContent = `${prefix} ${formatDateTime(timestamp)}`;
  target.setAttribute('datetime', new Date(timestamp).toISOString());
}

/** True when SSR (or a prior successful hydrate) already stamped a dated pulse. */
export function hasPublishedLivePulse(tool) {
  if (tool?.hasAttribute?.('data-published-pulse')) return true;
  return Boolean(tool?.querySelector?.('[data-live-updated][datetime]'));
}

function markPublishedLivePulse(tool) {
  tool?.setAttribute?.('data-published-pulse', '');
}

function renderList(root, selector, rows, formatter, emptyMessage = 'No current matches in this bounded result.') {
  const list = root.querySelector(selector);
  if (!list) return;
  const documentRoot = root.ownerDocument || document;
  list.replaceChildren();
  if (rows.length === 0) {
    const item = documentRoot.createElement('li');
    item.textContent = emptyMessage;
    list.append(item);
    return;
  }
  for (const row of rows) {
    const item = documentRoot.createElement('li');
    item.textContent = formatter(row);
    list.append(item);
  }
}

const requestStates = new WeakMap();

function beginToolRequest(tool) {
  const previous = requestStates.get(tool);
  previous?.controller.abort();
  const state = {
    controller: new AbortController(),
  };
  requestStates.set(tool, state);
  return state;
}

function isCurrentRequest(tool, state) {
  return requestStates.get(tool) === state && !state.controller.signal.aborted;
}

function cancelToolRequest(tool) {
  requestStates.get(tool)?.controller.abort();
  requestStates.delete(tool);
}

export async function runLatestToolRequest(tool, request, commit) {
  const state = beginToolRequest(tool);
  try {
    const result = await request(state.controller.signal);
    if (!isCurrentRequest(tool, state)) return false;
    await commit(result);
    return true;
  } catch (error) {
    if (!isCurrentRequest(tool, state)) return false;
    throw error;
  }
}

function selectedBounds(select) {
  const raw = select?.selectedOptions?.[0]?.dataset.bounds;
  if (!raw) return null;
  return normalizeBounds(raw.split(',').map(Number));
}

function updateCountryQuery(select, dashboardLink) {
  const code = String(select?.value || '').toUpperCase();
  const url = new URL(window.location.href);
  if (code) url.searchParams.set('country', code);
  else url.searchParams.delete('country');
  window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  if (dashboardLink) {
    // No utm tag: middleware 308s index-noise query keys away, so a tagged
    // link is a redirect hop for anything that follows it (#8603). Preserve
    // bounded `wm_content_*` params when the rendered CTA carries them.
    const existing = new URL(String(dashboardLink.href || '/dashboard'), url.origin);
    const next = new URL('/dashboard', url.origin);
    if (code) {
      next.searchParams.set('country', code);
      next.searchParams.set('expanded', '1');
    }
    for (const [key, value] of existing.searchParams.entries()) {
      if (key.startsWith('wm_content_')) next.searchParams.set(key, value);
    }
    dashboardLink.href = `${next.pathname}${next.search}`;
  }
}

function dashboardLinkFor(tool) {
  return tool.querySelector('[data-dashboard-link]')
    || tool.ownerDocument?.querySelector('[data-dashboard-link]')
    || null;
}

function liveMovementText(trend) {
  try {
    return parseCiiMovement(trend).movementText;
  } catch {
    return null;
  }
}

// The lede states the same reading as the card, so a full live reading
// replaces the published sentence (#11893).
function renderCiiAnswer(tool, view) {
  const answer = tool.ownerDocument?.querySelector('[data-cii-answer]');
  const countryName = String(tool.dataset.countryName || '').trim();
  if (!answer || !countryName) return;
  const doc = answer.ownerDocument;
  const reading = doc.createElement('strong');
  reading.textContent = `${view.score}/100 · ${view.band}`;
  const asOf = doc.createElement('time');
  asOf.setAttribute('datetime', new Date(view.computedAt).toISOString());
  asOf.textContent = formatDateTime(view.computedAt);
  const movement = liveMovementText(view.trend);
  answer.replaceChildren(
    `${countryName}'s Country Instability Index is `,
    reading,
    `${movement ? `, ${movement}` : ''}, as of `,
    asOf,
    '.',
  );
}

// A partial reading has no combined score, so the lede's score (published or
// an earlier live reading) is kept only as a dated previous reading.
function renderPreviousCiiAnswer(tool) {
  const answer = tool.ownerDocument?.querySelector('[data-cii-answer]');
  const countryName = String(tool.dataset.countryName || '').trim();
  const reading = answer?.querySelector('strong');
  const asOf = answer?.querySelector('time');
  if (!reading || !asOf || !countryName) return;
  answer.replaceChildren(
    `${countryName}'s previous Country Instability Index reading was `,
    reading,
    ', as of ',
    asOf,
    '. No current combined score is available.',
  );
}

function renderCountryRiskViewModel(tool, view) {
  setText(tool, '[data-live-score]', view.partial ? '—' : view.score);
  setText(tool, '[data-live-band]', view.partial ? 'No current score' : view.band);
  setText(tool, '[data-live-trend]', view.partial ? 'Unavailable' : view.trend);
  setText(tool, '[data-live-advisory]', view.advisory);
  setText(tool, '[data-live-sanctions]', view.sanctions);
  const updated = tool.querySelector('[data-live-updated]');
  if (updated) {
    if (view.partial) {
      if (view.computedAt === null) {
        // Keep any SSR (or prior) datetime so a later soft failure still
        // preserves advisory/sanctions via hasPublishedLivePulse().
        const existingDatetime = updated.getAttribute('datetime');
        // The retained datetime is the PUBLISHED pulse instant, not the moment
        // the advisory/sanctions below were fetched -- those just came back live.
        // Naming it "Retrieved" would date fresh data with a stale stamp.
        updated.textContent = existingDatetime
          ? `Published pulse ${formatDateTime(Date.parse(existingDatetime))} · advisory and sanctions refreshed live; no combined instability score`
          : 'Advisory and sanctions signals retrieved live; no combined instability score for this country.';
      } else {
        setTime(tool, '[data-live-updated]', view.computedAt, 'Retrieved');
        const stamped = tool.querySelector('[data-live-updated]');
        if (stamped) {
          stamped.textContent = `Retrieved ${formatDateTime(view.computedAt)} · no combined instability score for this country`;
        }
      }
    } else {
      const methodology = view.methodologyVersion
        ? ` · methodology ${view.methodologyVersion}`
        : '';
      setTime(tool, '[data-live-updated]', view.computedAt, 'Computed');
      const stamped = tool.querySelector('[data-live-updated]');
      if (stamped) {
        stamped.textContent = `Computed ${formatDateTime(view.computedAt)}${methodology}`;
      }
    }
  }
  markPublishedLivePulse(tool);
  if (view.partial) {
    renderPreviousCiiAnswer(tool);
    setToolState(tool, 'partial', 'Partial live reading');
  } else {
    renderCiiAnswer(tool, view);
    tool.dataset.ciiHydrated = 'true';
    setToolState(tool, 'ready', 'Live reading');
  }
}

/** True when the score cell still holds a published numeric value. */
function hasVisibleScore(tool, selector) {
  const text = tool?.querySelector?.(selector)?.textContent ?? '';
  return /\d/.test(text);
}

function renderCountryRiskError(tool) {
  if (hasPublishedLivePulse(tool)) {
    // A prior PARTIAL hydrate may already have replaced the published score
    // with '—'. Claiming "showing published pulse" over that would assert the
    // dated number is on screen when it is not, inverting the very mechanism
    // this branch exists to protect.
    let label = 'Live refresh unavailable — advisory and sanctions only';
    if (hasVisibleScore(tool, '[data-live-score]')) {
      label = tool.dataset.ciiHydrated === 'true'
        ? 'Live refresh unavailable — showing last live reading'
        : 'Live refresh unavailable — showing published pulse';
    }
    setToolState(tool, 'error', label);
    return;
  }
  setText(tool, '[data-live-score]', '—');
  setText(tool, '[data-live-band]', 'Unavailable');
  setText(tool, '[data-live-trend]', 'Unavailable');
  setText(tool, '[data-live-advisory]', 'Unavailable');
  setText(tool, '[data-live-sanctions]', 'Unavailable');
  setText(
    tool,
    '[data-live-updated]',
    'The live signal could not be loaded. The dated structural snapshot below remains available.',
  );
  tool.querySelector('[data-live-updated]')?.removeAttribute('datetime');
  setToolState(tool, 'error', 'Temporarily unavailable');
}

export async function loadCountryRisk(tool) {
  const countryCode = String(tool.dataset.countryCode || '').toUpperCase();
  if (!/^[A-Z]{2}$/.test(countryCode)) {
    cancelToolRequest(tool);
    renderCountryRiskError(tool);
    return;
  }

  setToolState(tool, 'loading', 'Connecting…');
  try {
    await runLatestToolRequest(
      tool,
      async (signal) => {
        const payload = await requestLiveJson(
          `/api/intelligence/v1/get-country-risk?country_code=${encodeURIComponent(countryCode)}`,
          { signal, preflightSession: true },
        );
        return liveRiskViewModel(payload);
      },
      (view) => renderCountryRiskViewModel(tool, view),
    );
  } catch {
    renderCountryRiskError(tool);
  }
}

function renderCiiRankingViewModel(tool, view) {
  const publishedMethodologyVersion = String(tool.dataset.ciiMethodologyVersion || '').trim();
  if (
    !publishedMethodologyVersion
    || publishedMethodologyVersion !== view.methodologyVersion
  ) {
    throw new Error('CII ranking response does not match the published methodology');
  }
  const body = tool.querySelector('[data-cii-ranking-body]');
  if (!body) throw new Error('CII ranking table body is unavailable');
  const rowByCode = new Map(
    [...body.querySelectorAll('[data-cii-country]')].map((row) => [row.dataset.ciiCountry, row]),
  );
  if (
    rowByCode.size !== view.rows.length
    || view.rows.some((entry) => !rowByCode.has(entry.code))
  ) {
    throw new Error('CII ranking response does not match the published country set');
  }

  const publishedCodes = [...body.querySelectorAll('[data-cii-country]')].map(
    (row) => row.dataset.ciiCountry,
  );
  const rows = [...view.rows].sort((left, right) => compareCiiRankingRows(left, right, publishedCodes));
  for (const entry of rows) {
    const row = rowByCode.get(entry.code);
    const scoreCell = row.querySelector('[data-cii-score]');
    if (scoreCell) {
      scoreCell.textContent = entry.score;
      scoreCell.setAttribute('value', entry.score);
    }
    setText(row, '[data-cii-trend]', entry.trend);
    setText(row, '[data-cii-band]', entry.band);
    const updated = row.querySelector('[data-cii-updated]');
    if (updated) {
      updated.textContent = formatDateTime(entry.computedAt);
      updated.setAttribute('datetime', new Date(entry.computedAt).toISOString());
    }
    body.append(row);
  }
  setTime(tool, '[data-cii-ranking-updated]', view.updatedAt, 'Latest score');
  tool.dataset.ciiHydrated = 'true';
  markPublishedLivePulse(tool);
  setToolState(tool, 'ready', `Live reading · ${view.methodologyVersion}`);
}

function renderCiiRankingError(tool) {
  setToolState(
    tool,
    'error',
    tool.dataset.ciiHydrated === 'true'
      ? 'Live refresh unavailable — showing last loaded rankings'
      : 'Live refresh unavailable — showing published rankings',
  );
}

export async function loadCiiRanking(tool) {
  setToolState(tool, 'loading', 'Refreshing live scores…');
  try {
    await runLatestToolRequest(
      tool,
      async (signal) => {
        const payload = await requestLiveJson('/api/intelligence/v1/get-risk-scores', {
          signal,
          preflightSession: true,
        });
        return ciiRankingViewModel(payload);
      },
      (view) => renderCiiRankingViewModel(tool, view),
    );
  } catch {
    renderCiiRankingError(tool);
  }
}

// Set on the live section of a page whose head states the reading, so the
// middleware learns the opt-in from the built page instead of bundling the
// chokepoint content module.
export const CHOKEPOINT_ANSWER_HEAD_ATTRIBUTE = 'data-chokepoint-answer-head';

export const OBSERVED_EVIDENCE = Object.freeze({ coverage: true });

// A dimension carries an imputationClass ONLY when observedWeight === 0 -- see the
// four-class taxonomy in proto/worldmonitor/resilience/v1/resilience.proto and
// server/worldmonitor/resilience/v1/_shared.ts. So an empty class is the allow-list
// for "observed", exactly as buildMicrostateEvidenceProfile already requires.
// Enumerating the withheld classes instead would fail OPEN on any fifth class
// (it already omitted 'stable-absence', whose imputed scores run 85-88).
export function hasObservedValue(value, { coverage, evidenceState = '' } = {}) {
  const numericValue = typeof value === 'string' ? value.replace(/,/g, '').trim() : value;
  const numericCoverage = Number(coverage);
  return numericValue !== ''
    && numericValue != null
    && Number.isFinite(Number(numericValue))
    && Number.isFinite(numericCoverage)
    && numericCoverage > 0
    && String(evidenceState || '') === '';
}

export function formatScoreNumber(numeric) {
  return numeric.toFixed(1).replace(/\.0$/, '');
}

const ANSWER_DESCRIPTION_MIN = 155;
const ANSWER_DESCRIPTION_MAX = 160;
const CHOKEPOINT_SCORE_BAND_LABELS = new Set(CHOKEPOINT_SCORE_BANDS.map((band) => band.label));
// Interchangeable wordings, most preferred first, that let the description
// land in the 155-160 character window every chokepoint page meets whatever
// the width of the reading (band, share, score, day and name all vary).
const ANSWER_DESCRIPTION_TAILS = ['', ' See warnings.', ' Plus navigation warnings.', ' How many ships cross today?'];

function answerDescription({ traffic, name, share, day, score, band }) {
  const scores = [
    ` World Monitor disruption score: ${score}/100 (${band}).`,
    ` Disruption score: ${score}/100 (${band}).`,
    ` Disruption score ${score}/100 (${band}).`,
    ` World Monitor disruption score: ${score} of 100 (${band}).`,
    ` Its World Monitor disruption score is ${score}/100 (${band}).`,
    ` World Monitor score: ${score}/100 (${band}).`,
    ` World Monitor's score: ${score}/100 (${band}).`,
  ];
  for (const scoreClause of scores) {
    for (const days of ['seven days', '7 days']) {
      for (const source of ['IMF PortWatch', 'IMF PortWatch data']) {
        for (const tail of ANSWER_DESCRIPTION_TAILS) {
          const candidate = `${traffic}: ${name} ships per day were ${share} of normal in the ${days} to ${day} (${source}).${scoreClause}${tail}`;
          if (candidate.length >= ANSWER_DESCRIPTION_MIN && candidate.length <= ANSWER_DESCRIPTION_MAX) return candidate;
        }
      }
    }
  }
  return null;
}

/**
 * The disruption score and its band, or null when the reading has no observed
 * score or names no known band.
 */
export function chokepointScoreReading(pulse) {
  const band = String(pulse?.status ?? '').trim();
  const numericScore = Number(String(pulse?.disruptionScore ?? '').replace(/,/g, ''));
  if (!CHOKEPOINT_SCORE_BAND_LABELS.has(band) || !hasObservedValue(pulse?.disruptionScore, OBSERVED_EVIDENCE)
    || numericScore < 0 || numericScore > 100) {
    return null;
  }
  return { score: formatScoreNumber(numericScore), band };
}

/**
 * The reading an answer states: the traffic band, the share of the
 * year-earlier level and its PortWatch day (as displayed), then the score.
 * Null when the reading has no year-earlier share or no score.
 */
export function chokepointAnswerReading(pulse) {
  const official = chokepointOfficialMetrics({
    officialLatestDate: pulse?.officialLatestDate,
    officialLatestTotal: pulse?.officialLatestTotal,
    officialAvg7d: pulse?.officialAvg7d,
    baselineAvgDaily: pulse?.baselineAvgDaily,
    baselineFrom: pulse?.baselineFrom,
    baselineTo: pulse?.baselineTo,
  });
  const traffic = official.latestDate === null ? null : trafficStatusLabel(official.baselineShare);
  const scored = chokepointScoreReading(pulse);
  if (traffic === null || scored === null) return null;
  return { traffic, share: official.baselineShare, day: official.latestDate, ...scored };
}

/**
 * Title and meta description that state a chokepoint reading. The corpus
 * build renders them from the weekly pulse and the middleware from the
 * request-time reading, so the head and the answer under the H1 cannot
 * disagree. Null when the reading cannot be stated or no description fits;
 * the page then keeps its static head.
 */
export function chokepointAnswerHead({ displayName, pulse }) {
  const reading = chokepointAnswerReading(pulse);
  if (reading === null) return null;
  const { traffic, share, day } = reading;
  const name = String(displayName || '').trim();
  const titleTraffic = traffic.replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
  const description = answerDescription({ ...reading, name });
  if (description === null) return null;
  return {
    title: `${name} (${day.replace(/, \d{4}$/, '')}): ${titleTraffic}, Ships ${share} of Normal`,
    description,
  };
}

// Browser half of replaceChokepointAnswerHead, with the same all-or-nothing
// rule. Returns the update to run, or null when a tag is missing or repeated.
const ANSWER_HEAD_META = [
  ['meta[name="description"]', 'description'],
  ['meta[property="og:title"]', 'title'],
  ['meta[property="og:description"]', 'description'],
  ['meta[name="twitter:title"]', 'title'],
  ['meta[name="twitter:description"]', 'description'],
];

function prepareChokepointAnswerHead(document, { title, description, dateModified }) {
  const head = document.head;
  if (!head || head.querySelectorAll('title').length !== 1) return null;
  const metas = [];
  for (const [selector, field] of ANSWER_HEAD_META) {
    const nodes = head.querySelectorAll(selector);
    if (nodes.length !== 1) return null;
    metas.push([nodes[0], field === 'title' ? title : description]);
  }
  const webPages = [];
  for (const node of head.querySelectorAll('script[type="application/ld+json"]')) {
    let data;
    try {
      data = JSON.parse(node.textContent);
    } catch {
      continue;
    }
    if (String(data?.['@id'] ?? '').endsWith('#webpage') && 'dateModified' in data) webPages.push([node, data]);
  }
  if (webPages.length !== 1) return null;
  return () => {
    document.title = title;
    for (const [node, value] of metas) node.setAttribute('content', value);
    const [node, data] = webPages[0];
    node.textContent = JSON.stringify({ ...data, dateModified, ...('description' in data ? { description } : {}) });
  };
}

export async function loadChokepoint(tool) {
  const state = beginToolRequest(tool);
  const id = String(tool.dataset.chokepointId || '');
  setToolState(tool, 'loading', 'Connecting…');
  try {
    const payload = await requestLiveJson('/api/supply-chain/v1/get-chokepoint-status', {
      signal: state.controller.signal,
      preflightSession: true,
    });
    const view = chokepointStatusViewModel(payload, id);
    if (!isCurrentRequest(tool, state)) return;
    let updateAnswerHead = null;
    if (tool.hasAttribute(CHOKEPOINT_ANSWER_HEAD_ATTRIBUTE)) {
      const answerHead = chokepointAnswerHead({ displayName: tool.dataset.chokepointName || '', pulse: view });
      updateAnswerHead = answerHead === null ? null : prepareChokepointAnswerHead(tool.ownerDocument, {
        ...answerHead,
        dateModified: new Date(view.fetchedAt).toISOString().slice(0, 10),
      });
      // The head states the published reading. Showing a reading it cannot
      // state would split the page, so both keep the published one.
      if (updateAnswerHead === null && hasPublishedLivePulse(tool)) {
        setToolState(tool, 'error', 'Live refresh unavailable — showing published pulse');
        return;
      }
    }
    setText(tool, '[data-chokepoint-score]', view.disruptionScore);
    setText(tool, '[data-chokepoint-band]', view.status);
    const narrative = chokepointEvidenceNarrative({
      displayName: tool.dataset.chokepointName || '',
      score: view.disruptionScore,
      bandLabel: view.status,
      description: view.description,
      asOfText: formatDateTime(view.fetchedAt),
      asOf: view.fetchedAt,
      partial: view.partial,
      warningsLabel: view.navigationalWarnings,
      congestionLabel: view.congestion,
      aisEventCountLabel: view.aisDisruptions,
      officialLatestDate: view.officialLatestDate,
      officialLatestTotal: view.officialLatestTotal,
      officialAvg7d: view.officialAvg7d,
      baselineAvgDaily: view.baselineAvgDaily,
      baselineFrom: view.baselineFrom,
      baselineTo: view.baselineTo,
    });
    // The built page puts the answer just above the tool, under the H1.
    const openStatus = tool.querySelector('[data-chokepoint-open-status]')
      ?? (tool.previousElementSibling?.matches('[data-chokepoint-open-status]') ? tool.previousElementSibling : null);
    if (openStatus && narrative !== null) openStatus.textContent = narrative.passage;
    updateAnswerHead?.();
    const scoreDriver = tool.querySelector('[data-chokepoint-score-driver]');
    if (scoreDriver && narrative !== null) {
      scoreDriver.hidden = false;
      scoreDriver.textContent = narrative.scoreDriver;
    }
    setOptionalMetric(tool, '[data-chokepoint-congestion]', view.congestion);
    setOptionalMetric(tool, '[data-chokepoint-warnings]', view.navigationalWarnings);
    setOptionalMetric(tool, '[data-chokepoint-ais-disruptions]', view.aisDisruptions);
    const official = chokepointOfficialMetrics(view);
    setText(tool, '[data-chokepoint-official-transits]', official.latestTransits ?? '—');
    setText(tool, '[data-chokepoint-official-date]', official.latestDate ?? '');
    setText(tool, '[data-chokepoint-official-average]', official.average ?? '—');
    setText(tool, '[data-chokepoint-lag-note]', portwatchLagNote(official.latestDate === null ? null : view.officialLatestDate, view.fetchedAt));
    setText(tool, '[data-chokepoint-movement]', view.weekMovement ?? (official.latestTransits === null ? '—' : 'Unavailable'));
    const liveMonitorMetrics = chokepointLiveMonitorMetrics(id, view.liveMonitor);
    setOptionalMetric(tool, '[data-chokepoint-live-crossings]', liveMonitorMetrics.crossings);
    setOptionalMetric(tool, '[data-chokepoint-live-oil]', liveMonitorMetrics.oilFlow);
    setOptionalDescription(tool, '[data-chokepoint-live-monitor-note]', liveMonitorMetrics.note);
    setOptionalDescription(tool, '[data-chokepoint-description]', view.description);
    setTime(tool, '[data-live-updated]', view.fetchedAt, 'Snapshot');
    markPublishedLivePulse(tool);
    setToolState(tool, view.partial ? 'partial' : 'ready', view.partial ? 'Partial live reading' : 'Live reading');
  } catch {
    if (!isCurrentRequest(tool, state)) return;
    if (hasPublishedLivePulse(tool)) {
      setToolState(tool, 'error', 'Live refresh unavailable — showing published pulse');
      return;
    }
    setText(tool, '[data-chokepoint-score]', '—');
    setText(tool, '[data-chokepoint-band]', 'Unavailable');
    setOptionalMetric(tool, '[data-chokepoint-congestion]', null);
    setOptionalMetric(tool, '[data-chokepoint-warnings]', null);
    setOptionalMetric(tool, '[data-chokepoint-ais-disruptions]', null);
    setOptionalMetric(tool, '[data-chokepoint-live-crossings]', null);
    setOptionalMetric(tool, '[data-chokepoint-live-oil]', null);
    setOptionalDescription(tool, '[data-chokepoint-live-monitor-note]', null);
    // Total fetch failure: match the sibling cells. An em dash here is the
    // "withheld" signal, which would read as an unexplained blank next to
    // four "Unavailable"s.
    setText(tool, '[data-chokepoint-official-transits]', 'Unavailable');
    setText(tool, '[data-chokepoint-official-date]', '');
    setText(tool, '[data-chokepoint-official-average]', 'Unavailable');
    setText(tool, '[data-chokepoint-movement]', 'Unavailable');
    setOptionalDescription(tool, '[data-chokepoint-description]', 'The live status could not be loaded. Static waterway context remains available below.');
    setTime(tool, '[data-live-updated]', null, 'Snapshot');
    setToolState(tool, 'error', 'Temporarily unavailable');
  }
}

// The level numeral is hidden without a reading; the label carries the state.
function setPizzIntLevel(tool, level, label) {
  const numeral = tool.querySelector('[data-pizzint-level]');
  if (numeral) {
    numeral.textContent = level;
    numeral.hidden = level === '—';
  }
  setText(tool, '[data-pizzint-label]', label);
}

function renderPizzIntView(tool, view, checkedAt) {
  setPizzIntLevel(tool, view.level, view.label);
  const answer = tool.querySelector('[data-live-answer]');
  if (answer) {
    const text = pizzIntAnswerText(view);
    answer.textContent = text ?? '';
    answer.hidden = text === null;
  }
  renderList(
    tool,
    '[data-pizzint-venues]',
    view.venues,
    (venue) => `${venue.name} · ${venue.status}`,
    'No venue is reporting live busyness right now. The level returns with the next live reading.',
  );
  if (view.updatedAt === null) setTime(tool, '[data-live-updated]', checkedAt, 'Checked');
  else setTime(tool, '[data-live-updated]', view.updatedAt, 'Updated');
}

// The relay polls every 15 minutes. An open page reloads on that cadence, and
// sooner when the shown reading would otherwise outlive MAX_PIZZINT_AGE_MS.
const PIZZINT_REFRESH_MS = 15 * 60 * 1_000;
const MIN_PIZZINT_REFRESH_MS = 60 * 1_000;
const pizzIntRefreshes = new WeakMap();

export function pizzIntRefreshDelay(view, now = Date.now()) {
  if (!view?.available || view.updatedAt === null) return PIZZINT_REFRESH_MS;
  const untilExpiry = view.updatedAt + MAX_PIZZINT_AGE_MS - now;
  // Reload at expiry, however close; the floor only guards an already-expired input.
  if (untilExpiry <= 0) return MIN_PIZZINT_REFRESH_MS;
  return Math.min(PIZZINT_REFRESH_MS, untilExpiry);
}

export function cancelPizzIntRefresh(tool) {
  const pending = pizzIntRefreshes.get(tool);
  if (pending) clearTimeout(pending.timer);
  pizzIntRefreshes.delete(tool);
}

function schedulePizzIntRefresh(tool, view) {
  cancelPizzIntRefresh(tool);
  const delay = pizzIntRefreshDelay(view);
  const timer = setTimeout(() => {
    pizzIntRefreshes.delete(tool);
    void loadPizzInt(tool);
  }, delay);
  // Node test runs must not wait 15 minutes on this timer; browsers lack unref.
  timer?.unref?.();
  pizzIntRefreshes.set(tool, { timer, dueAt: Date.now() + delay });
}

// Hidden tabs throttle timers, so a returning reader could see an expired
// level. Reload at once when the scheduled refresh is already overdue.
export function resumePizzIntRefresh(tool, now = Date.now()) {
  const pending = pizzIntRefreshes.get(tool);
  if (!pending || pending.dueAt > now) return;
  cancelPizzIntRefresh(tool);
  void loadPizzInt(tool);
}

function keepsPublishedPizzIntReading(tool, now = Date.now()) {
  if (!tool.hasAttribute('data-published-reading')) return false;
  const publishedAt = Date.parse(tool.querySelector('[data-live-updated]')?.getAttribute('datetime') ?? '');
  if (Number.isFinite(publishedAt) && now - publishedAt <= MAX_PUBLISHED_PIZZA_INDEX_AGE_MS) return true;
  tool.removeAttribute('data-published-reading');
  return false;
}

export async function loadPizzInt(tool) {
  cancelPizzIntRefresh(tool);
  setToolState(tool, 'loading', 'Connecting…');
  try {
    await runLatestToolRequest(
      tool,
      async (signal) => pizzIntViewModel(await requestLiveJson('/api/intelligence/v1/get-pizzint-status', {
        signal,
        preflightSession: true,
      })),
      (view) => {
        // The build's dated last reading stays up until a current one replaces it.
        if (!view.available && keepsPublishedPizzIntReading(tool)) {
          setToolState(tool, 'ready', 'Last published reading');
          schedulePizzIntRefresh(tool, view);
          return;
        }
        tool.removeAttribute('data-published-reading');
        renderPizzIntView(tool, view, Date.now());
        if (view.available) setToolState(tool, 'ready', 'Live reading');
        else setToolState(tool, 'empty', 'Live feed checked');
        schedulePizzIntRefresh(tool, view);
      },
    );
  } catch {
    if (keepsPublishedPizzIntReading(tool)) {
      setToolState(tool, 'ready', 'Last published reading');
      schedulePizzIntRefresh(tool, null);
      return;
    }
    setPizzIntLevel(tool, '—', 'Unavailable');
    const answer = tool.querySelector('[data-live-answer]');
    if (answer) answer.hidden = true;
    tool.querySelector('[data-pizzint-venues]')?.replaceChildren();
    setTime(tool, '[data-live-updated]', null, 'Updated');
    setText(tool, '[data-live-updated]', '');
    setToolState(tool, 'error', 'Temporarily unavailable');
    schedulePizzIntRefresh(tool, null);
  }
}

export async function loadCrisis(tool) {
  const state = beginToolRequest(tool);
  const countries = [...tool.querySelectorAll('[data-crisis-country]')].map((row) => ({
    code: String(row.dataset.countryCode || '').toUpperCase(),
    name: String(row.dataset.countryName || row.dataset.countryCode || ''),
  }));
  setToolState(tool, 'loading', 'Connecting…');
  try {
    const settled = await Promise.allSettled(countries.map(async (country) => ({
      code: country.code,
      payload: await requestLiveJson(
        `/api/conflict/v1/get-humanitarian-summary?country_code=${encodeURIComponent(country.code)}`,
        { signal: state.controller.signal, preflightSession: true },
      ),
    })));
    const results = settled.map((result, index) => (
      result.status === 'fulfilled'
        ? result.value
        : { code: countries[index].code, error: result.reason }
    ));
    const view = crisisTrackerViewModel(results, countries);
    if (!isCurrentRequest(tool, state)) return;
    setText(tool, '[data-crisis-events]', view.eventsTotal ?? 'See countries');
    setText(tool, '[data-crisis-fatalities]', view.fatalities ?? 'See countries');
    setText(tool, '[data-crisis-political]', view.politicalViolenceEvents ?? 'See countries');
    setText(tool, '[data-crisis-period]', view.referencePeriod);
    setText(
      tool,
      '[data-crisis-coverage]',
      view.missingCountries.length
        ? `Unavailable: ${view.missingCountries.join(', ')}`
        : `${view.rows.length} ${view.rows.length === 1 ? 'country' : 'countries'} available`,
    );
    for (const row of tool.querySelectorAll('[data-crisis-country]')) {
      const result = view.rows.find((entry) => entry.code === row.dataset.countryCode);
      setText(
        row,
        '[data-crisis-country-value]',
        result
          ? `${formatNumber(result.events, 0)} events · ${formatNumber(result.fatalities, 0)} fatalities · ${result.referencePeriod}`
          : 'Unavailable',
      );
    }
    setTime(tool, '[data-live-updated]', view.updatedAt, 'Retrieved');
    markPublishedLivePulse(tool);
    setToolState(tool, view.state, view.state === 'partial' ? 'Partial live reading' : 'Live reading');
  } catch {
    if (!isCurrentRequest(tool, state)) return;
    if (hasPublishedLivePulse(tool)) {
      // A prior mixed-reference-period hydrate replaces the published totals
      // with 'See countries', so only claim the pulse is shown when a number
      // actually survives. (The chokepoint path always writes a numeric score,
      // so it has no equivalent wipe.)
      setToolState(tool, 'error', hasVisibleScore(tool, '[data-crisis-events]')
        ? 'Live refresh unavailable — showing published pulse'
        : 'Live refresh unavailable — per-country summaries only');
      return;
    }
    setText(tool, '[data-crisis-events]', '—');
    setText(tool, '[data-crisis-fatalities]', '—');
    setText(tool, '[data-crisis-political]', '—');
    setText(tool, '[data-crisis-period]', 'Unavailable');
    setText(tool, '[data-crisis-coverage]', 'No country summaries available');
    for (const row of tool.querySelectorAll('[data-crisis-country-value]')) row.textContent = 'Unavailable';
    setTime(tool, '[data-live-updated]', null, 'Retrieved');
    setToolState(tool, 'error', 'Temporarily unavailable');
  }
}

export async function loadHazards(tool) {
  const select = tool.querySelector('[data-country-select]');
  const bounds = selectedBounds(select);
  const selectedCode = String(select?.value || '');
  if (selectedCode && !bounds) {
    cancelToolRequest(tool);
    setToolState(tool, 'error', 'Unsupported country');
    return;
  }
  updateCountryQuery(select, dashboardLinkFor(tool));
  setToolState(tool, 'loading', 'Connecting…');
  try {
    await runLatestToolRequest(
      tool,
      async (signal) => {
        const payload = await requestLiveJson('/api/natural/v1/list-natural-events', {
          signal,
          preflightSession: true,
        });
        return hazardPulseViewModel(payload, { bounds });
      },
      (view) => {
        setText(tool, '[data-hazard-total]', view.total);
        setText(tool, '[data-hazard-categories]', view.categories);
        setText(tool, '[data-hazard-strongest]', view.strongest);
        setText(tool, '[data-hazard-latest]', view.latestAt ? formatDateTime(view.latestAt) : 'No current matches');
        renderList(tool, '[data-hazard-list]', view.events, (event) => (
          `${event.title} · ${event.category} · ${event.source} · ${formatDateTime(event.date)}`
        ));
        setTime(tool, '[data-live-updated]', view.fetchedAt, 'Snapshot');
        setToolState(tool, 'ready', 'Live reading');
      },
    );
  } catch {
    setText(tool, '[data-hazard-total]', '—');
    setText(tool, '[data-hazard-categories]', 'Unavailable');
    setText(tool, '[data-hazard-strongest]', 'Unavailable');
    setText(tool, '[data-hazard-latest]', 'Unavailable');
    renderList(tool, '[data-hazard-list]', [], () => '', 'Live event list unavailable.');
    setTime(tool, '[data-live-updated]', null, 'Snapshot');
    setToolState(tool, 'error', 'Temporarily unavailable');
  }
}

function renderAirspaceSectionError(tool, section) {
  setText(tool, `[data-${section}-state]`, 'Unavailable');
  if (section === 'airport') {
    setText(tool, '[data-airport-monitored]', '—');
    setText(tool, '[data-airport-disrupted]', '—');
    setText(tool, '[data-airport-normal]', '—');
    setText(tool, '[data-airport-unknown]', '—');
    renderList(
      tool,
      '[data-airport-list]',
      [],
      () => '',
      'Live airport coverage unavailable.',
    );
    setTime(tool, '[data-airport-updated]', null, 'Latest monitored update');
  } else {
    setText(tool, '[data-military-returned]', '—');
    setText(tool, '[data-military-interesting]', '—');
    renderList(
      tool,
      '[data-military-list]',
      [],
      () => '',
      'Live military-flight observations unavailable.',
    );
    setTime(tool, '[data-military-updated]', null, 'Latest returned observation');
  }
}

async function loadAirspace(tool) {
  const select = tool.querySelector('[data-country-select]');
  const bounds = selectedBounds(select);
  if (!bounds) {
    cancelToolRequest(tool);
    setToolState(tool, 'error', 'Choose a supported country');
    return;
  }
  const [south, west, north, east] = bounds;
  setToolState(tool, 'loading', 'Connecting…');
  const airportUrl = '/api/aviation/v1/list-airport-delays';
  const militaryUrl = `/api/military/v1/list-military-flights?sw_lat=${encodeURIComponent(south)}&sw_lon=${encodeURIComponent(west)}&ne_lat=${encodeURIComponent(north)}&ne_lon=${encodeURIComponent(east)}&page_size=100`;
  await runLatestToolRequest(
    tool,
    async (signal) => Promise.allSettled([
      requestLiveJson(airportUrl, { signal, preflightSession: true }),
      requestLiveJson(militaryUrl, { signal, preflightSession: true }),
    ]),
    ([airportResult, militaryResult]) => {
      let readySections = 0;
      if (airportResult.status === 'fulfilled') {
        try {
          const view = airportDisruptionViewModel(airportResult.value, bounds);
          setText(tool, '[data-airport-monitored]', view.monitored);
          setText(tool, '[data-airport-disrupted]', view.disrupted);
          setText(tool, '[data-airport-normal]', view.normal);
          setText(tool, '[data-airport-unknown]', view.unknown);
          setText(tool, '[data-airport-state]', 'Available');
          setTime(tool, '[data-airport-updated]', view.updatedAt, 'Latest monitored update');
          renderList(tool, '[data-airport-list]', view.alerts, (alert) => (
            `${alert.iata} · ${humanizeToken(alert.severity)}${alert.delayMinutes ? ` · ${formatNumber(alert.delayMinutes, 0)} min` : ''}${alert.reason ? ` · ${alert.reason}` : ''} · ${alert.source}`
          ));
          readySections += 1;
        } catch {
          renderAirspaceSectionError(tool, 'airport');
        }
      } else {
        renderAirspaceSectionError(tool, 'airport');
      }

      if (militaryResult.status === 'fulfilled') {
        try {
          const view = militaryFlightsViewModel(militaryResult.value);
          setText(tool, '[data-military-returned]', view.returned);
          setText(tool, '[data-military-interesting]', view.interesting);
          setText(tool, '[data-military-state]', 'Available');
          setTime(tool, '[data-military-updated]', view.latestSeenAt, 'Latest returned observation');
          renderList(tool, '[data-military-list]', view.flights, (flight) => (
            `${flight.callsign} · ${flight.aircraftType} · ${flight.operator} · ${formatDateTime(flight.lastSeenAt)}`
          ));
          readySections += 1;
        } catch {
          renderAirspaceSectionError(tool, 'military');
        }
      } else {
        renderAirspaceSectionError(tool, 'military');
      }

      updateCountryQuery(select, dashboardLinkFor(tool));
      if (readySections === 2) setToolState(tool, 'ready', 'Live readings');
      else if (readySections === 1) setToolState(tool, 'partial', 'Partial live reading');
      else setToolState(tool, 'error', 'Temporarily unavailable');
    },
  );
}

function applyInitialCountrySelection(tool) {
  const select = tool.querySelector('[data-country-select]');
  if (!select) return;
  const requested = new URL(window.location.href).searchParams.get('country')?.toUpperCase();
  if (requested && [...select.options].some((option) => option.value === requested)) {
    select.value = requested;
  }
}

export function initLiveTools(root = document) {
  for (const tool of root.querySelectorAll('[data-live-cii-ranking]')) {
    tool.querySelector('[data-live-refresh]')?.addEventListener('click', () => loadCiiRanking(tool));
    void loadCiiRanking(tool);
  }
  for (const tool of root.querySelectorAll('[data-live-country-risk]')) {
    tool.querySelector('[data-live-refresh]')?.addEventListener('click', () => loadCountryRisk(tool));
    void loadCountryRisk(tool);
  }
  for (const tool of root.querySelectorAll('[data-live-chokepoint]')) {
    tool.querySelector('[data-live-refresh]')?.addEventListener('click', () => loadChokepoint(tool));
    void loadChokepoint(tool);
  }
  for (const tool of root.querySelectorAll('[data-live-crisis]')) {
    tool.querySelector('[data-live-refresh]')?.addEventListener('click', () => loadCrisis(tool));
    void loadCrisis(tool);
  }
  const pizzIntTools = [...root.querySelectorAll('[data-live-pizzint]')];
  for (const tool of pizzIntTools) {
    tool.querySelector('[data-live-refresh]')?.addEventListener('click', () => loadPizzInt(tool));
    void loadPizzInt(tool);
  }
  if (pizzIntTools.length > 0) {
    const documentRoot = root.ownerDocument || root;
    documentRoot.addEventListener?.('visibilitychange', () => {
      if (documentRoot.visibilityState !== 'visible') return;
      for (const tool of pizzIntTools) resumePizzIntRefresh(tool);
    });
  }
  for (const tool of root.querySelectorAll('[data-natural-hazard-tool]')) {
    applyInitialCountrySelection(tool);
    tool.querySelector('[data-country-select]')?.addEventListener('change', () => loadHazards(tool));
    tool.querySelector('[data-live-refresh]')?.addEventListener('click', () => loadHazards(tool));
    void loadHazards(tool);
  }
  for (const tool of root.querySelectorAll('[data-airspace-tool]')) {
    applyInitialCountrySelection(tool);
    tool.querySelector('[data-country-select]')?.addEventListener('change', () => loadAirspace(tool));
    tool.querySelector('[data-live-refresh]')?.addEventListener('click', () => loadAirspace(tool));
    void loadAirspace(tool);
  }
}

if (typeof document !== 'undefined') {
  initLiveTools();
}
