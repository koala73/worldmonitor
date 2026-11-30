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

const SUSTAINED_HOURS_RE = /\b(?:sustain(?:s|ed|ing)?|stay(?:s|ing)?|continue(?:s|d|ing)?|through(?:\s+next)?|for)\b[^.\n]{0,40}?\b(\d+)\s*(hours?|hrs?|days?)\b/i;

export function parseRequiredSustainMs(tripwireCondition) {
  if (typeof tripwireCondition !== 'string') return 0;
  const match = tripwireCondition.match(SUSTAINED_HOURS_RE);
  if (!match) return 0;
  const qty = Number(match[1]);
  if (!Number.isFinite(qty) || qty <= 0) return 0;
  const unitMs = match[2].toLowerCase().startsWith('day') ? 86_400_000 : 3_600_000;
  return qty * unitMs;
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
  const isShadowOrigin = Boolean(
    investigation?.shadowOnly === true ||
    investigation?.isShadow === true ||
    currentStatus === 'shadow_only',
  );

  if (checkResult.upstreamUnavailable === true) {
    const steps = [];
    if ((currentStatus === 'shadow_only' || currentStatus === 'active') && nowMs >= deadline) {
      steps.push('tripwire_expired');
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

  let conditionMet;
  if (currentStatus === 'tripwire_triggered') {
    conditionMet = true;
  } else if (currentStatus === 'tripwire_expired') {
    conditionMet = false;
  } else {
    const rawTriggered = checkResult.triggered === true;
    const requiredSustainMs = Number.isFinite(checkResult.requiredSustainMs)
      ? checkResult.requiredSustainMs
      : parseRequiredSustainMs(investigation?.tripwireCondition);
    const triggeredSince = Number.isFinite(checkResult.signalTriggeredSince)
      ? checkResult.signalTriggeredSince
      : (rawTriggered ? nowMs : null);
    const sustainGraceMs = Number.isFinite(checkResult.sustainGraceMs) ? checkResult.sustainGraceMs : 3_600_000;
    const createdAt = Number.isFinite(investigation?.createdAt) ? investigation.createdAt : deadline - requiredSustainMs;

    conditionMet = rawTriggered;
    if (requiredSustainMs > 0) {
      const effectiveNowMs = Number.isFinite(deadline) && deadline > 0 ? Math.min(nowMs, deadline) : nowMs;
      const elapsedSustainMs = rawTriggered && triggeredSince !== null ? Math.max(0, effectiveNowMs - triggeredSince) : 0;
      const sustainedFullInterval = elapsedSustainMs >= requiredSustainMs;
      const sustainedToDeadline = (
        nowMs >= deadline
        && rawTriggered
        && triggeredSince !== null
        && triggeredSince <= createdAt + sustainGraceMs
      );
      conditionMet = sustainedFullInterval || sustainedToDeadline;
    }

    if (!conditionMet && nowMs < deadline) {
      return {
        nextStatus: currentStatus,
        steps: [],
        brierRecord: null,
      };
    }
  }

  const outcome = conditionMet ? 1 : 0;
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
      isShadow: isShadowOrigin,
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
