export const INVESTIGATION_STATUSES = [
  "candidate",
  "gauntlet_pending",
  "gauntlet_rejected",
  "shadow_only",
  "active",
  "tripwire_triggered",
  "tripwire_expired",
  "resolved_true",
  "resolved_false",
  "resolution_deferred",
  "retracted",
] as const;

export type InvestigationStatus = (typeof INVESTIGATION_STATUSES)[number];

export const SENSOR_STATUSES = [
  "discovered",
  "dry_run_validating",
  "shadow_running",
  "active",
  "quarantined",
  "retired",
] as const;

export type SensorStatus = (typeof SENSOR_STATUSES)[number];

export const TRIPWIRE_STATUSES = [
  "armed",
  "triggered",
  "expired",
  "resolved_true",
  "resolved_false",
  "resolution_deferred",
  "retracted",
] as const;

export type TripwireStatus = (typeof TRIPWIRE_STATUSES)[number];

export const GATE1_VERDICTS = ["verified", "unverified", "no-content"] as const;
export type Gate1Verdict = (typeof GATE1_VERDICTS)[number];

export const GATE2_VERDICTS = ["passed", "rejected"] as const;
export type Gate2Verdict = (typeof GATE2_VERDICTS)[number];

export const DECLARATIVE_SENSOR_FORMATS = ["json", "csv", "rss"] as const;
export type DeclarativeSensorFormat = (typeof DECLARATIVE_SENSOR_FORMATS)[number];

export const INVESTIGATION_SUBSCRIPTIONS_MAX_PER_USER = 25;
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

const SENSOR_ID_RE = /^[a-z0-9][a-z0-9-]{2,47}$/;
const ISO2_RE = /^[A-Z]{2}$/;
const MAX_SELECTOR_LEN = 128;

export interface DeclarativeSensorSpec {
  sensorId: string;
  sourceUrl: string;
  format: DeclarativeSensorFormat;
  pollIntervalMin: number;
  timeoutMs: number;
  maxBytes: number;
  attribution: {
    countryIso2Field: string | null;
    regionFallback: string | null;
  };
  extractor: {
    rowsPath: string;
    fields: {
      observedAt: string;
      metricName: string;
      metricValue: string;
      unit: string;
      recordUrl: string | null;
    };
  };
  freshness: {
    maxContentAgeMin: number;
  };
}

const ALLOWED_TRANSITIONS: Record<InvestigationStatus, readonly InvestigationStatus[]> = {
  candidate: ["gauntlet_pending", "gauntlet_rejected", "retracted"],
  gauntlet_pending: ["gauntlet_rejected", "shadow_only", "active", "retracted"],
  gauntlet_rejected: [],
  shadow_only: ["active", "tripwire_triggered", "tripwire_expired", "retracted"],
  active: ["tripwire_triggered", "tripwire_expired", "retracted"],
  tripwire_triggered: ["resolved_true", "resolved_false", "resolution_deferred", "retracted"],
  tripwire_expired: ["resolved_false", "resolution_deferred", "retracted"],
  resolved_true: ["retracted"],
  resolved_false: ["retracted"],
  resolution_deferred: ["resolved_true", "resolved_false", "retracted"],
  retracted: [],
};

export function canTransitionInvestigationStatus(
  from: InvestigationStatus,
  to: InvestigationStatus,
): boolean {
  if (from === to) return true;
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export function isInvestigationStatus(value: unknown): value is InvestigationStatus {
  return typeof value === "string" && (INVESTIGATION_STATUSES as readonly string[]).includes(value);
}

export function isSensorStatus(value: unknown): value is SensorStatus {
  return typeof value === "string" && (SENSOR_STATUSES as readonly string[]).includes(value);
}

/**
 * Validates that a URL uses canonical WHATWG URL parsing, plain https:,
 * default port 443, and carries no embedded username/password credentials.
 */
export function validateHttpsPublicUrl(rawUrl: unknown): { ok: true; url: URL } | { ok: false; error: string } {
  if (typeof rawUrl !== "string" || rawUrl.length === 0 || rawUrl.length > 2048) {
    return { ok: false, error: "URL must be a non-empty string up to 2048 characters" };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: "URL could not be parsed" };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, error: "Only https:// URLs are allowed" };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, error: "Embedded URL credentials are forbidden" };
  }
  if (parsed.port !== "" && parsed.port !== "443") {
    return { ok: false, error: "Non-default ports are forbidden" };
  }
  if (!parsed.hostname || parsed.hostname.length > 253) {
    return { ok: false, error: "Hostname is invalid" };
  }
  return { ok: true, url: parsed };
}

function isNonEmptySelector(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= MAX_SELECTOR_LEN;
}

function isBoundedInt(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

export function validateDeclarativeSensorSpec(
  raw: unknown,
): { ok: true; spec: DeclarativeSensorSpec } | { ok: false; error: string } {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Sensor spec must be an object" };
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.sensorId !== "string" || !SENSOR_ID_RE.test(obj.sensorId)) {
    return { ok: false, error: "sensorId must match ^[a-z0-9][a-z0-9-]{2,47}$" };
  }
  const sourceCheck = validateHttpsPublicUrl(obj.sourceUrl);
  if (!sourceCheck.ok) {
    return { ok: false, error: `sourceUrl invalid: ${sourceCheck.error}` };
  }
  if (
    typeof obj.format !== "string" ||
    !(DECLARATIVE_SENSOR_FORMATS as readonly string[]).includes(obj.format)
  ) {
    return { ok: false, error: "format must be one of json, csv, rss" };
  }
  if (!isBoundedInt(obj.pollIntervalMin, SENSOR_POLL_INTERVAL_MIN, SENSOR_POLL_INTERVAL_MAX)) {
    return { ok: false, error: "pollIntervalMin out of bounds" };
  }
  if (!isBoundedInt(obj.timeoutMs, SENSOR_TIMEOUT_MIN_MS, SENSOR_TIMEOUT_MAX_MS)) {
    return { ok: false, error: "timeoutMs out of bounds" };
  }
  if (!isBoundedInt(obj.maxBytes, SENSOR_MAX_BYTES_MIN, SENSOR_MAX_BYTES_LIMIT)) {
    return { ok: false, error: "maxBytes out of bounds" };
  }

  const attribution = obj.attribution as Record<string, unknown> | undefined;
  if (!attribution || typeof attribution !== "object") {
    return { ok: false, error: "attribution is required" };
  }
  const countryIso2Field = attribution.countryIso2Field;
  if (countryIso2Field !== null && !isNonEmptySelector(countryIso2Field)) {
    return { ok: false, error: "attribution.countryIso2Field must be null or selector string" };
  }
  const regionFallback = attribution.regionFallback;
  if (
    regionFallback !== null &&
    (typeof regionFallback !== "string" || !ISO2_RE.test(regionFallback))
  ) {
    return { ok: false, error: "attribution.regionFallback must be null or ISO-2 code" };
  }

  const extractor = obj.extractor as Record<string, unknown> | undefined;
  if (!extractor || typeof extractor !== "object" || !isNonEmptySelector(extractor.rowsPath)) {
    return { ok: false, error: "extractor.rowsPath is required" };
  }
  const fields = extractor.fields as Record<string, unknown> | undefined;
  if (
    !fields ||
    typeof fields !== "object" ||
    !isNonEmptySelector(fields.observedAt) ||
    !isNonEmptySelector(fields.metricName) ||
    !isNonEmptySelector(fields.metricValue) ||
    !isNonEmptySelector(fields.unit)
  ) {
    return { ok: false, error: "extractor.fields entries must be bounded non-empty strings" };
  }
  if (fields.recordUrl !== null && fields.recordUrl !== undefined) {
    if (!isNonEmptySelector(fields.recordUrl)) {
      return { ok: false, error: "extractor.fields.recordUrl must be null or a field selector" };
    }
    if (/^https?:\/\//i.test(fields.recordUrl)) {
      const recordUrlCheck = validateHttpsPublicUrl(fields.recordUrl);
      if (!recordUrlCheck.ok) {
        return { ok: false, error: `extractor.fields.recordUrl invalid: ${recordUrlCheck.error}` };
      }
    }
  }

  const freshness = obj.freshness as Record<string, unknown> | undefined;
  if (
    !freshness ||
    typeof freshness !== "object" ||
    !isBoundedInt(freshness.maxContentAgeMin, SENSOR_CONTENT_AGE_MIN, SENSOR_CONTENT_AGE_MAX)
  ) {
    return { ok: false, error: "freshness.maxContentAgeMin out of bounds" };
  }

  return {
    ok: true,
    spec: {
      sensorId: obj.sensorId,
      sourceUrl: sourceCheck.url.toString(),
      format: obj.format as DeclarativeSensorFormat,
      pollIntervalMin: obj.pollIntervalMin,
      timeoutMs: obj.timeoutMs,
      maxBytes: obj.maxBytes,
      attribution: {
        countryIso2Field: countryIso2Field as string | null,
        regionFallback: regionFallback as string | null,
      },
      extractor: {
        rowsPath: extractor.rowsPath,
        fields: {
          observedAt: fields.observedAt,
          metricName: fields.metricName,
          metricValue: fields.metricValue,
          unit: fields.unit,
          recordUrl: (fields.recordUrl ?? null) as string | null,
        },
      },
      freshness: {
        maxContentAgeMin: freshness.maxContentAgeMin,
      },
    },
  };
}

export function clampForecastProbability(value: number): number {
  if (!Number.isFinite(value)) return BRIER_PRIOR_DEFAULT;
  return Math.min(BRIER_PROBABILITY_MAX, Math.max(BRIER_PROBABILITY_MIN, value));
}
