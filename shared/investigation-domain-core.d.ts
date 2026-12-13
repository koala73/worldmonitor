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
] as const;

export const PUBLIC_INVESTIGATION_STATUSES = [
  'active',
  'tripwire_triggered',
  'tripwire_expired',
  'resolved_true',
  'resolved_false',
  'resolution_deferred',
  'retracted',
] as const;

export type InvestigationStatus = (typeof INVESTIGATION_STATUSES)[number];
export type PublicInvestigationStatus = (typeof PUBLIC_INVESTIGATION_STATUSES)[number];

export const SENSOR_STATUSES = [
  'discovered',
  'dry_run_validating',
  'shadow_running',
  'active',
  'quarantined',
  'retired',
] as const;

export type SensorStatus = (typeof SENSOR_STATUSES)[number];

export const TRIPWIRE_STATUSES = [
  'armed',
  'triggered',
  'expired',
  'resolved_true',
  'resolved_false',
  'resolution_deferred',
  'retracted',
] as const;

export type TripwireStatus = (typeof TRIPWIRE_STATUSES)[number];

export const DECLARATIVE_SENSOR_FORMATS = ['json', 'csv', 'rss'] as const;
export type DeclarativeSensorFormat = (typeof DECLARATIVE_SENSOR_FORMATS)[number];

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

export const SUBSCRIBABLE_INVESTIGATION_STATUSES: readonly InvestigationStatus[];
export const VOTABLE_INVESTIGATION_STATUSES: readonly InvestigationStatus[];

export const SAFE_INVESTIGATION_ID_RE: RegExp;
export const SAFE_CLIENT_REQUEST_ID_RE: RegExp;
export const SAFE_VOTE_REASON_CODE_RE: RegExp;
export const SAFE_SENSOR_ID_RE: RegExp;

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

export interface ProjectedZeroDaySensorSummary {
  sensorId: string;
  sourceDomain: string;
  format: string;
  status: string;
  pollIntervalMin: number;
  consecutiveFailures: number;
  quarantineReason: string;
  lastRunAt: number;
  lastSuccessAt: number;
  lastErrorCode: string;
  updatedAt: number;
}

export declare function canTransitionInvestigationStatus(
  from: InvestigationStatus,
  to: InvestigationStatus,
): boolean;

export declare function isInvestigationStatus(value: unknown): value is InvestigationStatus;
export declare function isPublicInvestigationStatus(value: unknown): value is PublicInvestigationStatus;
export declare function isPublicInvestigationRecord(raw: unknown): boolean;
export declare function isSubscribableInvestigationRecord(raw: unknown): boolean;
export declare function isVotableInvestigationRecord(raw: unknown): boolean;
export declare function isSensorStatus(value: unknown): value is SensorStatus;
export declare function normalizePinnedInvestigationIds(raw: unknown): string[];
export declare function normalizePinnedInvestigationsPreference(raw: unknown): string;
export declare function normalizeInvestigationPreferences(data: unknown): unknown;
export declare function validateHttpsPublicUrl(
  rawUrl: unknown,
): { ok: true; url: URL } | { ok: false; error: string };
export declare function validateDeclarativeSensorSpec(
  raw: unknown,
): { ok: true; spec: DeclarativeSensorSpec } | { ok: false; error: string };
export declare function clampForecastProbability(value: number): number;
export declare function extractSafeHostname(rawUrl: unknown, fallbackDomain?: string): string;
export declare function projectSensorSummary(raw: unknown): ProjectedZeroDaySensorSummary | undefined;
export declare const RECALIBRATED_TRIPWIRE_SUSTAIN_PHRASE: string;
export declare function isRecalibratedTripwireCondition(condition: unknown): boolean;
export interface ShadowCohortInvestigationAnchor {
  investigationId?: unknown;
  status?: unknown;
  shadowOnly?: unknown;
  shadowEnteredAt?: unknown;
  createdAt?: unknown;
  tripwireCondition?: unknown;
}
export declare function findShadowCohortStart(
  investigations: ReadonlyArray<ShadowCohortInvestigationAnchor | null | undefined>,
): number | null;
export declare function filterShadowCohortBrierRecords<T extends { investigationId?: unknown }>(
  brierRecords: ReadonlyArray<T>,
  investigations: ReadonlyArray<ShadowCohortInvestigationAnchor | null | undefined>,
  cohortStart?: number | null,
): T[];
