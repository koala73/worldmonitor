import {
  type InvestigationsShadowSnapshot,
  fetchInvestigationsShadowSnapshot,
} from "../adapters/investigationsShadow";
import type {
  AdapterResult,
  DetailSlot,
  GuardrailResult,
  ImmediateAlertTrigger,
  ReadoutPhase,
  ReadoutSpecDefinition,
  ReadoutVerdict,
  SpecEvaluation,
  SpecRunContext,
} from "../types";

export const SHADOW_MIN_RESOLVED_TRIPWIRES = 20;
export const SHADOW_MIN_DAYS = 14;
export const SHADOW_MAX_QUARANTINE_RATE = 0.25;
export const SHADOW_MAX_RETRACTION_DEFERRAL_RATE = 0.25;
/** Matches `SEED_META.investigationsIndex.maxStaleMin: 90` in `api/health.js`. */
export const SHADOW_REDIS_MAX_STALE_MS = 90 * 60 * 1000;

function fmtNum(val: number | null, digits = 3): string {
  if (val === null || !Number.isFinite(val)) return "n/a";
  return val.toFixed(digits);
}

function fmtSigned(val: number | null, digits = 3): string {
  if (val === null || !Number.isFinite(val)) return "n/a";
  return `${val >= 0 ? "+" : ""}${val.toFixed(digits)}`;
}

function fmtPct(num: number, denom: number): string {
  if (denom <= 0) return "n/a";
  return `${((num / denom) * 100).toFixed(1)}%`;
}

export function evaluateLivingInvestigationsShadow(
  result: AdapterResult<InvestigationsShadowSnapshot>,
  opts: { period: string; now: number },
): SpecEvaluation {
  if (result.error || !result.value) {
    const errMsg = result.error?.message ?? "investigations shadow adapter failed";
    return {
      experimentId: "living-investigations-shadow",
      period: opts.period,
      evaluatedAt: opts.now,
      verdict: "BROKEN",
      phase: "running",
      needsAction: true,
      nextAction: "Inspect Convex shadow tables and Redis investigations:index:v1 for #11556",
      cause: errMsg,
      primaryLabel: "Shadow Brier vs baseline",
      primaryValue: "n/a",
      primaryNumeric: null,
      vsPassKill: "source error (convex-table)",
      windowProgress: "shadow cohort",
      guardrails: [
        {
          id: "source_error",
          label: "Shadow telemetry read",
          severity: "red",
          triggered: true,
          summary: errMsg,
        },
      ],
      detailSlots: [
        {
          kind: "alert_card",
          label: "Living Investigations shadow read failed",
          severity: "red",
          lines: [errMsg],
        },
      ],
      immediateAlerts: [],
    };
  }

  const { convex, redis } = result.value;
  const inv = convex.investigations;
  const sensors = convex.sensors;
  const tw = convex.tripwires;
  const brier = convex.brier;

  const sc1Violations = inv.sc1ViolationCount;
  const slaStalled = redis.noScoredWithinSla === true;
  // Require both the SLA flag AND timestamp from the decoded `investigations:index:v1`
  // observation itself so a stale/previous-run clean `seed-meta` record can never pass
  // graduation when the index publish stalled or `afterPublish` failed.
  const redisObservedAt = redis.fetchedAt;
  const redisFresh =
    redisObservedAt !== null &&
    opts.now - redisObservedAt <= SHADOW_REDIS_MAX_STALE_MS;
  const slaVerifiedClean =
    redis.error === null &&
    redis.available &&
    redis.indexNoScoredWithinSla === false &&
    redis.noScoredWithinSla === false &&
    redisFresh;
  const quarantineRate = sensors.total > 0 ? sensors.quarantinedCount / sensors.total : 0;
  const quarantineElevated = sensors.total > 0 && quarantineRate >= SHADOW_MAX_QUARANTINE_RATE;
  const retractionDeferralCount = inv.retractedCount + inv.deferredCount;
  const retractionDeferralRate = inv.total > 0 ? retractionDeferralCount / inv.total : 0;
  const retractionDeferralElevated =
    inv.total > 0 && retractionDeferralRate >= SHADOW_MAX_RETRACTION_DEFERRAL_RATE;

  const cohortReady =
    brier.shadowCount >= SHADOW_MIN_RESOLVED_TRIPWIRES &&
    convex.shadowDaysElapsed >= SHADOW_MIN_DAYS;
  const cohortComplete = !convex.truncated;
  const brierBeatsBaseline =
    brier.avgBrierScore !== null &&
    brier.avgBaselineBrierScore !== null &&
    brier.avgBrierScore < brier.avgBaselineBrierScore;

  const guardrails: GuardrailResult[] = [
    {
      id: "sc1_gate_integrity",
      label: "SC1 Gate 1 + Gate 2 integrity",
      severity: "red",
      triggered: sc1Violations > 0,
      immediateAlert: true,
      summary:
        inv.promotedShadowTotal === 0
          ? "0 promoted shadow investigations yet"
          : sc1Violations === 0
            ? `${inv.sc1CompliantCount}/${inv.promotedShadowTotal} promoted shadow rows verified (100%)`
            : `${sc1Violations}/${inv.promotedShadowTotal} promoted shadow rows failed Gate 1 or Gate 2`,
    },
    {
      id: "outcome_sla_stall",
      label: "72h outcome SLA",
      severity: "red",
      triggered: slaStalled,
      immediateAlert: true,
      summary: slaStalled
        ? "noScoredWithinSla=true — aged unresolved shadow investigations exceeded 72h SLA"
        : redis.error
          ? `Redis SLA read failed: ${redis.error}`
          : redis.available
            ? `noScoredWithinSla=${String(redis.noScoredWithinSla)} · blindSpotCount=${redis.blindSpotCount ?? "n/a"}`
            : "Redis investigations:index:v1 not populated yet",
    },
    {
      id: "sensor_quarantine_rate",
      label: "Sensor quarantine rate",
      severity: "amber",
      triggered: quarantineElevated,
      summary:
        sensors.total === 0
          ? "0 sensors registered yet"
          : `${sensors.quarantinedCount}/${sensors.total} quarantined (${fmtPct(sensors.quarantinedCount, sensors.total)})`,
    },
    {
      id: "retraction_deferral_rate",
      label: "Retraction / deferral rate",
      severity: "amber",
      triggered: retractionDeferralElevated,
      summary:
        inv.total === 0
          ? "0 investigations yet"
          : `${retractionDeferralCount}/${inv.total} retracted or deferred (${fmtPct(retractionDeferralCount, inv.total)})`,
    },
  ];

  const immediateAlerts: ImmediateAlertTrigger[] = [];
  if (sc1Violations > 0) {
    immediateAlerts.push({
      eventKey: "sc1_gate_integrity",
      label: "Living Investigations SC1 gate violation",
      subjectDetail: `${sc1Violations} shadow row(s) missing Gate 1/2`,
      summary: `${sc1Violations} of ${inv.promotedShadowTotal} promoted shadow investigations failed Gate 1 verified evidence or Gate 2 null-hypothesis checks.`,
    });
  }
  if (slaStalled) {
    immediateAlerts.push({
      eventKey: "outcome_sla_stall",
      label: "Living Investigations 72h outcome SLA stalled",
      subjectDetail: "noScoredWithinSla=true",
      summary:
        "Redis investigations:index:v1 / seed-meta:investigations:index reports noScoredWithinSla=true (investigationsIndex COVERAGE_DEGRADED).",
    });
  }

  let verdict: ReadoutVerdict;
  let phase: ReadoutPhase = "running";
  let needsAction = false;
  let nextAction: string | undefined;
  let cause: string | undefined;

  if (redis.error) {
    verdict = "BROKEN";
    phase = "running";
    needsAction = true;
    cause = `Redis shadow index read failed: ${redis.error}`;
    nextAction = "Inspect Upstash Redis investigations:index:v1 and seed-investigations logs for #11556";
  } else if (sc1Violations > 0 || slaStalled) {
    verdict = "KILL";
    phase = "running";
    needsAction = true;
    const reasons: string[] = [];
    if (sc1Violations > 0) reasons.push(`SC1 failed (${sc1Violations} unverified shadow row(s))`);
    if (slaStalled) reasons.push("72h outcome SLA stalled (noScoredWithinSla=true)");
    cause = reasons.join("; ");
    nextAction = "Keep SHADOW_ENABLED=true and fix gauntlet/SLA defect in seed-investigations (#11556)";
  } else if (!cohortComplete) {
    verdict = "INCONCLUSIVE";
    phase = "running";
    needsAction = true;
    cause = "Graduation and cohort completeness blocked: Convex shadow tables hit bounded read cap (truncated)";
    nextAction =
      "Verify full Convex shadow tables (bounded read cap reached) before graduating #11556";
  } else if (cohortReady && !slaVerifiedClean) {
    verdict = "INCONCLUSIVE";
    phase = "running";
    needsAction = true;
    const blockers: string[] = [];
    if (!redis.available || redis.indexNoScoredWithinSla === null) {
      blockers.push("Redis investigations:index:v1 SLA status (noScoredWithinSla) is unavailable");
    } else if (!redisFresh) {
      blockers.push("Redis investigations:index:v1 SLA telemetry is stale (>90m old)");
    }
    cause = `Graduation blocked by incomplete evidence: ${blockers.join("; ")}`;
    nextAction =
      "Verify fresh Redis investigations:index:v1 and seed-meta:investigations:index before graduating #11556";
  } else if (cohortReady && brierBeatsBaseline && !quarantineElevated && !retractionDeferralElevated) {
    verdict = "PASS";
    phase = "final";
    needsAction = true;
    cause = `SC1 100% (${inv.sc1CompliantCount}/${inv.promotedShadowTotal}) and SC2 passed: avg Brier ${fmtNum(brier.avgBrierScore)} < baseline ${fmtNum(brier.avgBaselineBrierScore)} over ${brier.shadowCount} shadow resolutions / ${convex.shadowDaysElapsed}d`;
    nextAction =
      "Graduate #11556: set SHADOW_ENABLED=false on Railway seed-investigations, then DISCOVERY_DROPS_ENABLED=true on seed-digest-notifications";
  } else if (cohortReady && !brierBeatsBaseline) {
    verdict = "KILL";
    phase = "final";
    needsAction = true;
    cause = `SC2 calibration failed over ${brier.shadowCount} shadow resolutions / ${convex.shadowDaysElapsed}d: avg Brier ${fmtNum(brier.avgBrierScore)} >= baseline ${fmtNum(brier.avgBaselineBrierScore)}`;
    nextAction = "Hold #11556 in shadow mode and recalibrate probability/base-rate scoring before graduating";
  } else if (cohortReady) {
    verdict = "INCONCLUSIVE";
    phase = "running";
    needsAction = true;
    cause = `Brier beats baseline (${fmtNum(brier.avgBrierScore)} < ${fmtNum(brier.avgBaselineBrierScore)}), but sensor quarantine (${fmtPct(sensors.quarantinedCount, sensors.total)}) or retraction/deferral (${fmtPct(retractionDeferralCount, inv.total)}) exceeds 25%`;
    nextAction = "Inspect quarantined sensors and retracted/deferred investigations before graduating #11556";
  } else {
    verdict = "INCONCLUSIVE";
    phase = "running";
    needsAction = false;
    cause = `Accumulating shadow cohort: ${brier.shadowCount}/${SHADOW_MIN_RESOLVED_TRIPWIRES} shadow Brier resolutions · day ${convex.shadowDaysElapsed}/${SHADOW_MIN_DAYS}`;
  }

  const primaryValue =
    brier.shadowCount > 0
      ? `${fmtNum(brier.avgBrierScore)} vs ${fmtNum(brier.avgBaselineBrierScore)} (${fmtSigned(brier.brierDelta)})`
      : `0/${SHADOW_MIN_RESOLVED_TRIPWIRES} scored (${inv.total} inv · ${sensors.total} sensors)`;

  const vsPassKill =
    `SC1 100% · >=${SHADOW_MIN_RESOLVED_TRIPWIRES} resolved & >=${SHADOW_MIN_DAYS}d · Brier < baseline`;
  const windowProgress =
    `${brier.shadowCount}/${SHADOW_MIN_RESOLVED_TRIPWIRES} scored · day ${convex.shadowDaysElapsed}/${SHADOW_MIN_DAYS}`;

  const detailSlots: DetailSlot[] = [
    {
      kind: "facts",
      title: "Graduation scorecard (#11556 SC1 & SC2)",
      accent: verdict === "PASS" ? "green" : verdict === "KILL" || verdict === "BROKEN" ? "red" : "amber",
      rows: [
        {
          label: "SC1 Gate 1 + Gate 2",
          value:
            inv.promotedShadowTotal > 0
              ? `${inv.sc1CompliantCount}/${inv.promotedShadowTotal} (${fmtPct(inv.sc1CompliantCount, inv.promotedShadowTotal)})`
              : "0 promoted shadow rows",
        },
        {
          label: "SC2 shadow Brier",
          value:
            brier.shadowCount > 0
              ? `avg ${fmtNum(brier.avgBrierScore)} vs baseline ${fmtNum(brier.avgBaselineBrierScore)} (delta ${fmtSigned(brier.brierDelta)}, n=${brier.shadowCount})`
              : "0 shadow resolutions yet",
        },
        {
          label: "Cohort duration",
          value:
            brier.cohortStartedAt !== null
              ? `${convex.shadowDaysElapsed}d since recalibrated cohort start ${new Date(brier.cohortStartedAt).toISOString().slice(0, 10)} (need >= ${SHADOW_MIN_DAYS}d)`
              : "waiting for the first recalibrated investigation",
        },
        {
          label: "Redis shadow & SLA",
          value: redis.available
            ? `shadowMode=${String(redis.shadowMode)} · noScoredWithinSla=${String(redis.noScoredWithinSla)} · blindSpotCount=${redis.blindSpotCount ?? "n/a"}`
            : redis.error
              ? `error: ${redis.error}`
              : "not yet seeded",
        },
      ],
    },
    {
      kind: "table",
      title: "Convex shadow tables",
      headers: ["Table", "Total", "Key status breakdown"],
      rows: [
        [
          "investigations",
          String(inv.total),
          `shadow_only=${inv.byStatus.shadow_only ?? 0}, rejected=${inv.byStatus.gauntlet_rejected ?? 0}, resolved=${(inv.byStatus.resolved_true ?? 0) + (inv.byStatus.resolved_false ?? 0)}, deferred=${inv.deferredCount}, retracted=${inv.retractedCount}`,
        ],
        [
          "investigationSensors",
          String(sensors.total),
          `shadow_running=${sensors.shadowRunningCount}, active=${sensors.activeCount}, quarantined=${sensors.quarantinedCount}`,
        ],
        [
          "investigationTripwires",
          String(tw.total),
          `armed=${tw.byStatus.armed ?? 0}, triggered=${tw.byStatus.triggered ?? 0}, resolved=${tw.resolvedCount}, deferred=${tw.deferredCount}, retracted=${tw.retractedCount}`,
        ],
        [
          "brierCalibrations",
          String(brier.total),
          `shadow=${brier.shadowCount}, avgBrier=${fmtNum(brier.avgBrierScore)}, baseline=${fmtNum(brier.avgBaselineBrierScore)}`,
        ],
      ],
      note: convex.truncated ? "One or more Convex tables hit the bounded read cap." : undefined,
    },
  ];

  return {
    experimentId: "living-investigations-shadow",
    period: opts.period,
    evaluatedAt: opts.now,
    verdict,
    phase,
    needsAction,
    nextAction,
    cause,
    primaryLabel: "Shadow Brier vs baseline",
    primaryValue,
    primaryNumeric: brier.brierDelta,
    vsPassKill,
    windowProgress,
    guardrails,
    snapshot: {
      shadowCount: brier.shadowCount,
      shadowDaysElapsed: convex.shadowDaysElapsed,
      avgBrierScore: brier.avgBrierScore,
      avgBaselineBrierScore: brier.avgBaselineBrierScore,
      sc1Violations,
      slaStalled,
    },
    detailSlots,
    immediateAlerts,
  };
}

export const livingInvestigationsShadowSpec: ReadoutSpecDefinition = {
  id: "living-investigations-shadow",
  title: "Living Investigations shadow graduation (#11556)",
  linkedIssue: 11556,
  hypothesis:
    "Autonomous Living Investigations shadow runs pass 100% Gate 1+2 integrity (SC1) and beat the base-rate Brier baseline over >=20 resolved tripwires and >=14 days without 72h SLA stalls (SC2).",
  primaryMetric: {
    id: "shadow_brier_delta",
    label: "Shadow Brier vs baseline",
    unit: "brier_delta",
  },
  guardrails: [
    { id: "sc1_gate_integrity", label: "SC1 Gate 1 + Gate 2 integrity", severity: "red", immediateAlert: true },
    { id: "outcome_sla_stall", label: "72h outcome SLA", severity: "red", immediateAlert: true },
    { id: "sensor_quarantine_rate", label: "Sensor quarantine rate", severity: "amber" },
    { id: "retraction_deferral_rate", label: "Retraction / deferral rate", severity: "amber" },
  ],
  passLine: "SC1 100% + >=20 shadow resolutions + >=14d + avg Brier < baseline + 0 SLA stalls + controlled quarantine/retraction (<25%)",
  killLine: "SC1 < 100%, noScoredWithinSla=true, or avg Brier >= baseline after >=20 resolutions & >=14d",
  window: { kind: "ongoing" },
  retireOnFinal: true,
  frozenBaseline: "Per-investigation baseRateBaseline (Brier score vs baselineBrierScore)",
  minimumSample: ">= 20 resolved shadow tripwires and >= 14 days",
  dataSources: ["convex-table", "redis-shadow"],
  cadence: { kind: "daily" },
  schedule: {
    upstream: "Railway seed-investigations every 30m (*/30 * * * *) + Convex shadow tables",
    settlement: "72h outcome SLA",
  },

  async evaluate(ctx: SpecRunContext): Promise<SpecEvaluation> {
    if (!ctx.runQuery) {
      return evaluateLivingInvestigationsShadow(
        {
          source: "convex-table",
          value: null,
          coverage: { complete: false, partial: false, truncated: false, notes: [] },
          freshness: { asOfMs: null, ageMs: null, stale: true },
          error: { code: "missing_query_runner", message: "runQuery not provided", retryable: false },
        },
        { period: ctx.period, now: ctx.now },
      );
    }

    const result = await fetchInvestigationsShadowSnapshot({
      runQuery: ctx.runQuery,
      redisUrl: ctx.env?.UPSTASH_REDIS_REST_URL,
      redisToken: ctx.env?.UPSTASH_REDIS_REST_TOKEN,
      fetchImpl: ctx.fetchImpl,
      budgetMs: Math.min(ctx.budgetMs, 30_000),
      now: ctx.now,
    });
    return evaluateLivingInvestigationsShadow(result, { period: ctx.period, now: ctx.now });
  },
};
