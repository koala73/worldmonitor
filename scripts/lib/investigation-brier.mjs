export const BRIER_PRIOR_DEFAULT = 0.2;
export const BRIER_PROBABILITY_MIN = 0.05;
export const BRIER_PROBABILITY_MAX = 0.95;

const HISTORY_WINDOW_MS = 180 * 86_400_000;
const MIN_EMPIRICAL_SAMPLES = 20;

export function clampForecastProbability(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return BRIER_PROBABILITY_MIN;
  }
  return Math.min(BRIER_PROBABILITY_MAX, Math.max(BRIER_PROBABILITY_MIN, value));
}

/**
 * Compute trailing 180-day per-domain base rate from resolved Brier records,
 * falling back to BRIER_PRIOR_DEFAULT when fewer than 20 outcomes exist.
 */
export function computeDomainBaseRate(domain, history = [], nowMs = Date.now()) {
  const cutoff = nowMs - HISTORY_WINDOW_MS;
  const matching = history.filter((row) => (
    row
    && row.domain === domain
    && Number.isFinite(row.resolvedAt)
    && row.resolvedAt >= cutoff
    && (row.outcome === 0 || row.outcome === 1)
  ));

  if (matching.length < MIN_EMPIRICAL_SAMPLES) {
    return {
      sampleSize: matching.length,
      baseRate: BRIER_PRIOR_DEFAULT,
    };
  }

  const positives = matching.reduce((sum, row) => sum + row.outcome, 0);
  return {
    sampleSize: matching.length,
    baseRate: clampForecastProbability(positives / matching.length),
  };
}

/**
 * Resolve an active or shadow investigation against its tripwire deadline and
 * upstream verification outcome, deferring cleanly when upstream fails.
 */
export function evaluateTripwireOutcome(investigation, checkResult = {}) {
  const nowMs = Number.isFinite(checkResult.nowMs) ? checkResult.nowMs : Date.now();
  const deadline = Number(investigation?.tripwireDeadline ?? 0);

  if (checkResult.upstreamUnavailable === true) {
    return {
      nextStatus: 'resolution_deferred',
      brierRecord: null,
    };
  }

  const triggered = checkResult.triggered === true;
  if (!triggered && nowMs < deadline) {
    return {
      nextStatus: investigation.status,
      brierRecord: null,
    };
  }

  const outcome = triggered ? 1 : 0;
  const forecastProbability = clampForecastProbability(investigation.forecastProbability);
  const baseRateBaseline = clampForecastProbability(
    Number.isFinite(investigation.baseRateBaseline)
      ? investigation.baseRateBaseline
      : BRIER_PRIOR_DEFAULT,
  );
  const brierScore = (forecastProbability - outcome) ** 2;
  const baselineBrierScore = (baseRateBaseline - outcome) ** 2;

  return {
    nextStatus: outcome === 1 ? 'resolved_true' : 'resolved_false',
    brierRecord: {
      investigationId: investigation.investigationId,
      domain: investigation.domain,
      forecastProbability,
      baseRateBaseline,
      outcome,
      brierScore,
      baselineBrierScore,
      resolvedAt: nowMs,
      isShadow: investigation.status === 'shadow_only',
    },
  };
}

/**
 * Detect outcome-scoring pipeline stalls when investigations outlive SLA hours
 * with zero resolved Brier scores recorded in that trailing window.
 */
export function assessOutcomeSlaHealth(
  investigations = [],
  resolvedRecords = [],
  nowMs = Date.now(),
  slaHours = 72,
) {
  const slaMs = slaHours * 3_600_000;
  const hasAgedCohort = investigations.some((inv) => {
    if (!inv || ['gauntlet_rejected', 'retracted', 'resolved_true', 'resolved_false'].includes(inv.status)) {
      return false;
    }
    const ageAnchor = Number.isFinite(inv.createdAt) ? inv.createdAt : nowMs;
    return nowMs - ageAnchor >= slaMs;
  });

  if (!hasAgedCohort) {
    return { noScoredWithinSla: false };
  }

  const hasRecentScore = resolvedRecords.some((rec) => (
    rec && Number.isFinite(rec.resolvedAt) && nowMs - rec.resolvedAt <= slaMs
  ));
  return { noScoredWithinSla: !hasRecentScore };
}
