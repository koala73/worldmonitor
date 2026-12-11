export const INVESTIGATION_STATUSES = [
  'candidate',
  'gauntlet_pending',
  'gauntlet_rejected',
  'shadow_only',
  'active',
  'tripwire_triggered',
  'tripwire_expired',
  'resolved_true',
  'resolved_false',
  'resolution_deferred',
  'retracted',
];

export const PUBLIC_INVESTIGATION_STATUSES = [
  'active',
  'tripwire_triggered',
  'tripwire_expired',
  'resolved_true',
  'resolved_false',
  'resolution_deferred',
  'retracted',
];

const PUBLIC_STATUS_SET = new Set(PUBLIC_INVESTIGATION_STATUSES);

export const SENSOR_STATUSES = [
  'discovered',
  'dry_run_validating',
  'shadow_running',
  'active',
  'quarantined',
  'retired',
];

export const TRIPWIRE_STATUSES = [
  'armed',
  'triggered',
  'expired',
  'resolved_true',
  'resolved_false',
  'resolution_deferred',
  'retracted',
];

export const DECLARATIVE_SENSOR_FORMATS = ['json', 'csv', 'rss'];

export const SENSOR_POLL_INTERVAL_MIN = 15;
export const SENSOR_POLL_INTERVAL_MAX = 360;
export const SENSOR_TIMEOUT_MIN_MS = 1000;
export const SENSOR_TIMEOUT_MAX_MS = 8000;
export const SENSOR_MAX_BYTES_MIN = 1024;
export const SENSOR_MAX_BYTES_LIMIT = 1_048_576;
export const SENSOR_CONTENT_AGE_MIN = 15;
export const SENSOR_CONTENT_AGE_MAX = 43_200;
export const SENSOR_SHADOW_PROMOTE_POLLS = 3;
export const BRIER_PRIOR_DEFAULT = 0.2;
export const BRIER_PROBABILITY_MIN = 0.05;
export const BRIER_PROBABILITY_MAX = 0.95;

export const INVESTIGATION_SUBSCRIPTION_CAP = 25;
export const INVESTIGATION_PINNED_MAX = 20;
export const PINNED_INVESTIGATIONS_PREF_KEY = 'wm-pinned-investigations';

export const SUBSCRIBABLE_INVESTIGATION_STATUSES = [
  'active',
  'tripwire_triggered',
];

export const VOTABLE_INVESTIGATION_STATUSES = [
  'active',
  'tripwire_triggered',
  'tripwire_expired',
  'resolved_true',
  'resolved_false',
  'resolution_deferred',
];

const SUBSCRIBABLE_STATUS_SET = new Set(SUBSCRIBABLE_INVESTIGATION_STATUSES);
const VOTABLE_STATUS_SET = new Set(VOTABLE_INVESTIGATION_STATUSES);

export const SAFE_INVESTIGATION_ID_RE = /^[a-z0-9][a-z0-9_-]{2,127}$/;
export const SAFE_CLIENT_REQUEST_ID_RE = /^[A-Za-z0-9:._-]{1,128}$/;
export const SAFE_VOTE_REASON_CODE_RE = /^[a-z0-9_-]{1,64}$/i;
export const SAFE_SENSOR_ID_RE = /^[a-z0-9][a-z0-9-]{2,47}$/;

const SENSOR_ID_RE = SAFE_SENSOR_ID_RE;
const ISO2_RE = /^[A-Z]{2}$/;
const MAX_SELECTOR_LEN = 128;
const CLOSED_ERROR_CODE_RE = /^[a-z0-9_-]{1,64}$/i;

const ALLOWED_TRANSITIONS = {
  candidate: ['gauntlet_pending', 'gauntlet_rejected', 'retracted'],
  gauntlet_pending: ['gauntlet_rejected', 'shadow_only', 'active', 'retracted'],
  gauntlet_rejected: [],
  shadow_only: ['active', 'tripwire_triggered', 'tripwire_expired', 'resolution_deferred', 'retracted'],
  active: ['tripwire_triggered', 'tripwire_expired', 'resolution_deferred', 'retracted'],
  tripwire_triggered: ['resolved_true', 'resolved_false', 'resolution_deferred', 'retracted'],
  tripwire_expired: ['resolved_false', 'resolution_deferred', 'retracted'],
  resolved_true: ['retracted'],
  resolved_false: ['retracted'],
  resolution_deferred: ['resolved_true', 'resolved_false', 'retracted'],
  retracted: [],
};

export function canTransitionInvestigationStatus(from, to) {
  if (from === to) return true;
  return Array.isArray(ALLOWED_TRANSITIONS[from]) && ALLOWED_TRANSITIONS[from].includes(to);
}

export function isInvestigationStatus(value) {
  return typeof value === 'string' && INVESTIGATION_STATUSES.includes(value);
}

export function isPublicInvestigationStatus(value) {
  return typeof value === 'string' && PUBLIC_STATUS_SET.has(value);
}

export function isPublicInvestigationRecord(raw) {
  return Boolean(
    raw && typeof raw === 'object' && !Array.isArray(raw)
    && isPublicInvestigationStatus(raw.status)
    && raw.shadowOnly !== true,
  );
}

export function isSubscribableInvestigationRecord(raw) {
  return Boolean(
    isPublicInvestigationRecord(raw)
    && SUBSCRIBABLE_STATUS_SET.has(raw.status),
  );
}

export function isVotableInvestigationRecord(raw) {
  return Boolean(
    isPublicInvestigationRecord(raw)
    && VOTABLE_STATUS_SET.has(raw.status),
  );
}

export function normalizePinnedInvestigationIds(raw) {
  let list = raw;
  if (typeof raw === 'string') {
    if (raw.length > 8192) return [];
    try {
      list = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!SAFE_INVESTIGATION_ID_RE.test(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= INVESTIGATION_PINNED_MAX) break;
  }
  return out;
}

export function normalizePinnedInvestigationsPreference(raw) {
  return JSON.stringify(normalizePinnedInvestigationIds(raw));
}

export function normalizeInvestigationPreferences(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)
    || !Object.prototype.hasOwnProperty.call(data, PINNED_INVESTIGATIONS_PREF_KEY)) {
    return data;
  }
  return {
    ...data,
    [PINNED_INVESTIGATIONS_PREF_KEY]: normalizePinnedInvestigationsPreference(
      data[PINNED_INVESTIGATIONS_PREF_KEY],
    ),
  };
}

export function isSensorStatus(value) {
  return typeof value === 'string' && SENSOR_STATUSES.includes(value);
}

/**
 * Validates that a URL uses canonical WHATWG URL parsing, plain https:,
 * default port 443, and carries no embedded username/password credentials.
 */
export function validateHttpsPublicUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 2048) {
    return { ok: false, error: 'URL must be a non-empty string up to 2048 characters' };
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: 'URL could not be parsed' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Only https:// URLs are allowed' };
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, error: 'Embedded URL credentials are forbidden' };
  }
  if (parsed.port !== '' && parsed.port !== '443') {
    return { ok: false, error: 'Non-default ports are forbidden' };
  }
  const normalizedHost = parsed.hostname.replace(/\.+$/, '');
  if (!normalizedHost || normalizedHost.length > 253) {
    return { ok: false, error: 'Hostname is invalid' };
  }
  return { ok: true, url: parsed };
}

function isNonEmptySelector(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_SELECTOR_LEN;
}

function isBoundedInt(value, min, max) {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

export function validateDeclarativeSensorSpec(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Sensor spec must be an object' };
  }
  if (typeof raw.sensorId !== 'string' || !SENSOR_ID_RE.test(raw.sensorId)) {
    return { ok: false, error: 'sensorId must match ^[a-z0-9][a-z0-9-]{2,47}$' };
  }
  const sourceCheck = validateHttpsPublicUrl(raw.sourceUrl);
  if (!sourceCheck.ok) {
    return { ok: false, error: `sourceUrl invalid: ${sourceCheck.error}` };
  }
  if (typeof raw.format !== 'string' || !DECLARATIVE_SENSOR_FORMATS.includes(raw.format)) {
    return { ok: false, error: 'format must be one of json, csv, rss' };
  }
  if (!isBoundedInt(raw.pollIntervalMin, SENSOR_POLL_INTERVAL_MIN, SENSOR_POLL_INTERVAL_MAX)) {
    return { ok: false, error: 'pollIntervalMin out of bounds' };
  }
  if (!isBoundedInt(raw.timeoutMs, SENSOR_TIMEOUT_MIN_MS, SENSOR_TIMEOUT_MAX_MS)) {
    return { ok: false, error: 'timeoutMs out of bounds' };
  }
  if (!isBoundedInt(raw.maxBytes, SENSOR_MAX_BYTES_MIN, SENSOR_MAX_BYTES_LIMIT)) {
    return { ok: false, error: 'maxBytes out of bounds' };
  }

  const attribution = raw.attribution;
  if (!attribution || typeof attribution !== 'object') {
    return { ok: false, error: 'attribution is required' };
  }
  const countryIso2Field = attribution.countryIso2Field;
  if (countryIso2Field !== null && !isNonEmptySelector(countryIso2Field)) {
    return { ok: false, error: 'attribution.countryIso2Field must be null or selector string' };
  }
  const regionFallback = attribution.regionFallback;
  if (regionFallback !== null && (typeof regionFallback !== 'string' || !ISO2_RE.test(regionFallback))) {
    return { ok: false, error: 'attribution.regionFallback must be null or ISO-2 code' };
  }

  const extractor = raw.extractor;
  if (!extractor || typeof extractor !== 'object' || !isNonEmptySelector(extractor.rowsPath)) {
    return { ok: false, error: 'extractor.rowsPath is required' };
  }
  const fields = extractor.fields;
  if (
    !fields ||
    typeof fields !== 'object' ||
    !isNonEmptySelector(fields.observedAt) ||
    !isNonEmptySelector(fields.metricName) ||
    !isNonEmptySelector(fields.metricValue) ||
    !isNonEmptySelector(fields.unit)
  ) {
    return { ok: false, error: 'extractor.fields entries must be bounded non-empty strings' };
  }
  if (fields.recordUrl !== null && fields.recordUrl !== undefined) {
    if (!isNonEmptySelector(fields.recordUrl)) {
      return { ok: false, error: 'extractor.fields.recordUrl must be null or a field selector' };
    }
    if (/^https?:\/\//i.test(fields.recordUrl)) {
      const recordUrlCheck = validateHttpsPublicUrl(fields.recordUrl);
      if (!recordUrlCheck.ok) {
        return { ok: false, error: `extractor.fields.recordUrl invalid: ${recordUrlCheck.error}` };
      }
    }
  }

  const freshness = raw.freshness;
  if (
    !freshness ||
    typeof freshness !== 'object' ||
    !isBoundedInt(freshness.maxContentAgeMin, SENSOR_CONTENT_AGE_MIN, SENSOR_CONTENT_AGE_MAX)
  ) {
    return { ok: false, error: 'freshness.maxContentAgeMin out of bounds' };
  }

  return {
    ok: true,
    spec: {
      sensorId: raw.sensorId,
      sourceUrl: sourceCheck.url.toString(),
      format: raw.format,
      pollIntervalMin: raw.pollIntervalMin,
      timeoutMs: raw.timeoutMs,
      maxBytes: raw.maxBytes,
      attribution: {
        countryIso2Field,
        regionFallback,
      },
      extractor: {
        rowsPath: extractor.rowsPath,
        fields: {
          observedAt: fields.observedAt,
          metricName: fields.metricName,
          metricValue: fields.metricValue,
          unit: fields.unit,
          recordUrl: fields.recordUrl ?? null,
        },
      },
      freshness: {
        maxContentAgeMin: freshness.maxContentAgeMin,
      },
    },
  };
}

export function clampForecastProbability(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return BRIER_PRIOR_DEFAULT;
  return Math.min(BRIER_PROBABILITY_MAX, Math.max(BRIER_PROBABILITY_MIN, value));
}

export function extractSafeHostname(rawUrl, fallbackDomain = '') {
  if (typeof rawUrl === 'string' && rawUrl.trim().length > 0) {
    try {
      const parsed = new URL(rawUrl);
      const host = parsed.hostname.replace(/\.+$/, '').toLowerCase();
      if (host) return host;
    } catch {
      // Ignore malformed URLs and fall back to explicit sanitized domain.
    }
  }
  if (typeof fallbackDomain === 'string' && /^[a-z0-9.-]{1,253}$/i.test(fallbackDomain)) {
    return fallbackDomain.replace(/\.+$/, '').toLowerCase();
  }
  return '';
}

export function projectSensorSummary(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const specObj = raw.spec && typeof raw.spec === 'object' && !Array.isArray(raw.spec)
    ? raw.spec
    : undefined;
  const sensorId = typeof raw.sensorId === 'string' && raw.sensorId
    ? raw.sensorId
    : (typeof specObj?.sensorId === 'string' ? specObj.sensorId : '');
  if (!sensorId) return undefined;
  const rawUrl = raw.sourceUrl ?? specObj?.sourceUrl;
  const sanitizeCode = (value) => (
    typeof value === 'string' && CLOSED_ERROR_CODE_RE.test(value.trim()) ? value.trim() : ''
  );
  const asNum = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const rawFormat = typeof raw.format === 'string' && raw.format
    ? raw.format
    : (typeof specObj?.format === 'string' ? specObj.format : '');
  return {
    sensorId,
    sourceDomain: extractSafeHostname(rawUrl, typeof raw.sourceDomain === 'string' ? raw.sourceDomain : ''),
    format: rawFormat,
    status: typeof raw.status === 'string' ? raw.status : '',
    pollIntervalMin: Math.trunc(asNum(raw.pollIntervalMin ?? specObj?.pollIntervalMin)),
    consecutiveFailures: Math.trunc(asNum(raw.consecutiveFailures)),
    quarantineReason: sanitizeCode(raw.quarantineReason),
    lastRunAt: asNum(raw.lastRunAt ?? raw.updatedAt),
    lastSuccessAt: asNum(raw.lastSuccessAt ?? raw.lastObservedAt),
    lastErrorCode: sanitizeCode(raw.lastErrorCode),
    updatedAt: asNum(raw.updatedAt),
  };
}

// #11556 shadow cohort. Tripwires written before the forecast recalibration
// (PR #12360) had to hold for the whole deadline window ("through next 48
// hours") and carried fixed 0.52-0.77 forecasts. Recalibrated tripwires end
// with this phrase. The cohort starts when the first recalibrated investigation
// entered shadow (shadowEnteredAt, else createdAt), and a Brier record counts
// only when its investigation entered at or after that start, so
// pre-recalibration scores never reach SC2 or the domain base rate.
export const RECALIBRATED_TRIPWIRE_SUSTAIN_PHRASE = 'for 24 hours';

export function isRecalibratedTripwireCondition(condition) {
  return typeof condition === 'string'
    && condition.trim().endsWith(RECALIBRATED_TRIPWIRE_SUSTAIN_PHRASE);
}

function shadowCohortAnchor(row) {
  const anchor = row?.shadowEnteredAt ?? row?.createdAt;
  return typeof anchor === 'number' && Number.isFinite(anchor) ? anchor : null;
}

function enteredShadow(row) {
  return (typeof row?.shadowEnteredAt === 'number' && Number.isFinite(row.shadowEnteredAt))
    || row?.shadowOnly === true
    || row?.status === 'shadow_only';
}

export function findShadowCohortStart(investigations) {
  let start = null;
  for (const row of investigations ?? []) {
    // A row created live (SHADOW_ENABLED=false) never entered shadow and must
    // not start the shadow cohort clock.
    if (!row || !enteredShadow(row) || !isRecalibratedTripwireCondition(row.tripwireCondition)) continue;
    const anchor = shadowCohortAnchor(row);
    if (anchor !== null && (start === null || anchor < start)) start = anchor;
  }
  return start;
}

export function filterShadowCohortBrierRecords(brierRecords, investigations, cohortStart = findShadowCohortStart(investigations)) {
  if (cohortStart === null) return [];
  const anchorById = new Map();
  for (const row of investigations ?? []) {
    const anchor = shadowCohortAnchor(row);
    if (typeof row?.investigationId === 'string' && anchor !== null) {
      anchorById.set(row.investigationId, anchor);
    }
  }
  return (brierRecords ?? []).filter((record) => {
    const anchor = anchorById.get(record?.investigationId);
    return anchor !== undefined && anchor >= cohortStart;
  });
}
