/**
 * Shared resilience construct-exclusion sets and staleness derating weights
 * used by both server scoring/aggregation and client widget rendering.
 */

export const RESILIENCE_RETIRED_DIMENSION_IDS = [
  'fuelStockDays',
  'reserveAdequacy',
] as const;

export const RESILIENCE_NOT_APPLICABLE_WHEN_ZERO_COVERAGE_IDS = [
  'sovereignFiscalBuffer',
] as const;

export const RESILIENCE_FLAG_DARK_WHEN_ZERO_COVERAGE_IDS = [
  'education',
] as const;

export const STALENESS_CONFIDENCE_COVERAGE_FACTOR: Readonly<Record<string, number>> = {
  '': 1.0,
  fresh: 1.0,
  aging: 0.7,
  stale: 0.4,
};
