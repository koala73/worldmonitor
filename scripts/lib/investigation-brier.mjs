import {
  BRIER_PRIOR_DEFAULT,
  BRIER_PROBABILITY_MAX,
  BRIER_PROBABILITY_MIN,
  clampForecastProbability,
} from '../shared/investigation-domain-core.js';

export {
  BRIER_PRIOR_DEFAULT,
  BRIER_PROBABILITY_MAX,
  BRIER_PROBABILITY_MIN,
  clampForecastProbability,
};

const HISTORY_WINDOW_MS = 180 * 86_400_000;
const MIN_EMPIRICAL_SAMPLES = 20;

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
 * upstream verification outcome, returning intermediate state-machine steps
 * (`tripwire_triggered`/`tripwire_expired` -> terminal state) and deferring
 * cleanly when upstream fails.
 */
export function evaluateTripwireOutcome(investigation, checkResult = {}) {
  const nowMs = Number.isFinite(checkResult.nowMs) ? checkResult.nowMs : Date.now();
  const deadline = Number(investigation?.tripwireDeadline ?? 0);
  const currentStatus = investigation?.status;

  if (checkResult.upstreamUnavailable === true) {
    const steps = [];
    if (currentStatus === 'shadow_only' || currentStatus === 'active') {
      steps.push(nowMs >= deadline ? 'tripwire_expired' : 'tripwire_triggered');
    }
    if (currentStatus !== 'resolution_deferred') {
      steps.push('resolution_deferred');
    }
    return {
      nextStatus: 'resolution_deferred',
      steps,
      brierRecord: null,
    };
  }

  const triggered = checkResult.triggered === true;
  if (!triggered && nowMs < deadline) {
    return {
      nextStatus: currentStatus,
      steps: [],
      brierRecord: null,
    };
  }

  const outcome = triggered ? 1 : 0;
  const terminalStatus = outcome === 1 ? 'resolved_true' : 'resolved_false';
  const steps = [];
  if (currentStatus === 'shadow_only' || currentStatus === 'active') {
    steps.push(outcome === 1 ? 'tripwire_triggered' : 'tripwire_expired');
  }
  if (currentStatus !== terminalStatus) {
    steps.push(terminalStatus);
  }

  const forecastProbability = clampForecastProbability(investigation.forecastProbability);
  const baseRateBaseline = clampForecastProbability(investigation.baseRateBaseline);
  const brierScore = (forecastProbability - outcome) ** 2;
  const baselineBrierScore = (baseRateBaseline - outcome) ** 2;

  return {
    nextStatus: terminalStatus,
    steps,
    brierRecord: {
      investigationId: investigation.investigationId,
      domain: investigation.domain,
      forecastProbability,
      baseRateBaseline,
      outcome,
      brierScore,
      baselineBrierScore,
      resolvedAt: nowMs,
      isShadow: currentStatus === 'shadow_only',
    },
  };
}

/**
 * Detect outcome-scoring pipeline stalls when overdue or deferred investigations
 * have received zero resolved Brier scores within the SLA window.
 */
export function assessOutcomeSlaHealth(
  investigations = [],
  resolvedRecords = [],
  nowMs = Date.now(),
  slaHours = 72,
) {
  const slaMs = slaHours * 3_600_000;
  const hasAgedDueCohort = investigations.some((inv) => {
    if (!inv || ['gauntlet_rejected', 'retracted', 'resolved_true', 'resolved_false'].includes(inv.status)) {
      return false;
    }
    const dueAnchor = Number.isFinite(inv.tripwireDeadline)
      ? inv.tripwireDeadline
      : (Number.isFinite(inv.createdAt) ? inv.createdAt : nowMs);
    return nowMs - dueAnchor >= slaMs;
  });

  if (!hasAgedDueCohort) {
    return { noScoredWithinSla: false };
  }

  const hasRecentScore = resolvedRecords.some((rec) => (
    rec && Number.isFinite(rec.resolvedAt) && nowMs - rec.resolvedAt <= slaMs
  ));
  return { noScoredWithinSla: !hasRecentScore };
}
