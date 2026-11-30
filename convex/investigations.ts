import { ConvexError, v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";
import {
  BRIER_PRIOR_DEFAULT,
  canTransitionInvestigationStatus,
  clampForecastProbability,
  isInvestigationStatus,
  isSensorStatus,
  validateDeclarativeSensorSpec,
} from "../shared/investigation-domain";

const investigationStatusValidator = v.union(
  v.literal("candidate"),
  v.literal("gauntlet_pending"),
  v.literal("gauntlet_rejected"),
  v.literal("shadow_only"),
  v.literal("active"),
  v.literal("tripwire_triggered"),
  v.literal("tripwire_expired"),
  v.literal("resolved_true"),
  v.literal("resolved_false"),
  v.literal("resolution_deferred"),
  v.literal("retracted"),
);

const sensorStatusValidator = v.union(
  v.literal("discovered"),
  v.literal("dry_run_validating"),
  v.literal("shadow_running"),
  v.literal("active"),
  v.literal("quarantined"),
  v.literal("retired"),
);

const gate1VerdictValidator = v.union(
  v.literal("verified"),
  v.literal("unverified"),
  v.literal("no-content"),
);

const gateVerdictsValidator = v.object({
  gate1Status: gate1VerdictValidator,
  gate2Status: v.union(v.literal("passed"), v.literal("rejected")),
  gate3NoveltyDistance: v.number(),
  gate4TripwireReady: v.boolean(),
  rejectionReason: v.optional(v.string()),
});

const evidenceItemValidator = v.object({
  evidenceId: v.string(),
  kind: v.string(),
  publisherFamily: v.string(),
  value: v.string(),
  unit: v.string(),
  factText: v.string(),
  sourceUrl: v.optional(v.string()),
  observedAt: v.number(),
  verdict: gate1VerdictValidator,
});

const sensorSpecValidator = v.object({
  sensorId: v.string(),
  sourceUrl: v.string(),
  format: v.union(v.literal("json"), v.literal("csv"), v.literal("rss")),
  pollIntervalMin: v.number(),
  timeoutMs: v.number(),
  maxBytes: v.number(),
  attribution: v.object({
    countryIso2Field: v.union(v.string(), v.null()),
    regionFallback: v.union(v.string(), v.null()),
  }),
  extractor: v.object({
    rowsPath: v.string(),
    fields: v.object({
      observedAt: v.string(),
      metricName: v.string(),
      metricValue: v.string(),
      unit: v.string(),
      recordUrl: v.union(v.string(), v.null()),
    }),
  }),
  freshness: v.object({
    maxContentAgeMin: v.number(),
  }),
});

export const upsertCandidate = internalMutation({
  args: {
    investigationId: v.string(),
    domain: v.string(),
    title: v.string(),
    countryIso2: v.optional(v.string()),
    region: v.optional(v.string()),
    thesisSummary: v.string(),
    nullHypothesisSummary: v.string(),
    status: investigationStatusValidator,
    gateVerdicts: gateVerdictsValidator,
    evidenceItems: v.array(evidenceItemValidator),
    sensorId: v.optional(v.string()),
    forecastProbability: v.number(),
    baseRateBaseline: v.number(),
    tripwireDeadline: v.number(),
    tripwireCondition: v.string(),
    createdAt: v.number(),
    updatedAt: v.number(),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("investigations")
      .withIndex("by_investigationId", (q) => q.eq("investigationId", args.investigationId))
      .first();

    const forecastProbability = clampForecastProbability(args.forecastProbability);
    const baseRateBaseline = clampForecastProbability(
      Number.isFinite(args.baseRateBaseline) ? args.baseRateBaseline : BRIER_PRIOR_DEFAULT,
    );

    if (existing) {
      if (!canTransitionInvestigationStatus(existing.status, args.status)) {
        throw new ConvexError({
          code: "INVALID_INVESTIGATION_TRANSITION",
          from: existing.status,
          to: args.status,
        });
      }
      await ctx.db.patch(existing._id, {
        title: args.title,
        countryIso2: args.countryIso2,
        region: args.region,
        thesisSummary: args.thesisSummary,
        nullHypothesisSummary: args.nullHypothesisSummary,
        status: args.status,
        gateVerdicts: args.gateVerdicts,
        evidenceItems: args.evidenceItems,
        sensorId: args.sensorId,
        forecastProbability,
        baseRateBaseline,
        tripwireDeadline: args.tripwireDeadline,
        tripwireCondition: args.tripwireCondition,
        updatedAt: args.updatedAt,
      });
      return { id: existing._id, created: false };
    }

    const id = await ctx.db.insert("investigations", {
      ...args,
      forecastProbability,
      baseRateBaseline,
    });

    await ctx.db.insert("investigationTripwires", {
      investigationId: args.investigationId,
      deadlineAt: args.tripwireDeadline,
      condition: args.tripwireCondition,
      status: "armed",
      coalesceKey: `tripwire:${args.investigationId}:${args.tripwireDeadline}`,
      deferralCount: 0,
      lastCheckedAt: args.createdAt,
      updatedAt: args.updatedAt,
    });

    return { id, created: true };
  },
});

export const transitionInvestigationStatus = internalMutation({
  args: {
    investigationId: v.string(),
    nextStatus: investigationStatusValidator,
    updatedAt: v.number(),
    retractionReason: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("investigations")
      .withIndex("by_investigationId", (q) => q.eq("investigationId", args.investigationId))
      .first();
    if (!existing) {
      throw new ConvexError({ code: "INVESTIGATION_NOT_FOUND", investigationId: args.investigationId });
    }
    if (!canTransitionInvestigationStatus(existing.status, args.nextStatus)) {
      throw new ConvexError({
        code: "INVALID_INVESTIGATION_TRANSITION",
        from: existing.status,
        to: args.nextStatus,
      });
    }
    const isResolved =
      args.nextStatus === "resolved_true" || args.nextStatus === "resolved_false";
    await ctx.db.patch(existing._id, {
      status: args.nextStatus,
      updatedAt: args.updatedAt,
      ...(args.retractionReason !== undefined ? { retractionReason: args.retractionReason } : {}),
      ...(isResolved ? { resolvedAt: args.updatedAt } : {}),
    });

    const tripwire = await ctx.db
      .query("investigationTripwires")
      .withIndex("by_investigationId", (q) => q.eq("investigationId", args.investigationId))
      .first();
    if (tripwire) {
      const nextTripwireStatus =
        args.nextStatus === "tripwire_triggered"
          ? "triggered"
          : args.nextStatus === "tripwire_expired"
            ? "expired"
            : args.nextStatus === "resolved_true"
              ? "resolved_true"
              : args.nextStatus === "resolved_false"
                ? "resolved_false"
                : args.nextStatus === "resolution_deferred"
                  ? "resolution_deferred"
                  : args.nextStatus === "retracted"
                    ? "retracted"
                    : tripwire.status;
      if (nextTripwireStatus !== tripwire.status) {
        await ctx.db.patch(tripwire._id, {
          status: nextTripwireStatus,
          lastCheckedAt: args.updatedAt,
          updatedAt: args.updatedAt,
          ...(isResolved ? { resolvedAt: args.updatedAt } : {}),
          ...(nextTripwireStatus === "resolution_deferred"
            ? { deferralCount: tripwire.deferralCount + 1 }
            : {}),
        });
      }
    }

    return { ok: true, status: args.nextStatus };
  },
});

export const retractInvestigation = internalMutation({
  args: {
    investigationId: v.string(),
    reason: v.string(),
    updatedAt: v.number(),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("investigations")
      .withIndex("by_investigationId", (q) => q.eq("investigationId", args.investigationId))
      .first();
    if (!existing) {
      throw new ConvexError({ code: "INVESTIGATION_NOT_FOUND", investigationId: args.investigationId });
    }
    if (!canTransitionInvestigationStatus(existing.status, "retracted")) {
      throw new ConvexError({
        code: "INVALID_INVESTIGATION_TRANSITION",
        from: existing.status,
        to: "retracted",
      });
    }
    await ctx.db.patch(existing._id, {
      status: "retracted",
      retractionReason: args.reason,
      updatedAt: args.updatedAt,
    });
    const tripwire = await ctx.db
      .query("investigationTripwires")
      .withIndex("by_investigationId", (q) => q.eq("investigationId", args.investigationId))
      .first();
    if (tripwire && tripwire.status !== "retracted") {
      await ctx.db.patch(tripwire._id, {
        status: "retracted",
        updatedAt: args.updatedAt,
      });
    }
    return { ok: true };
  },
});

export const upsertSensor = internalMutation({
  args: {
    spec: sensorSpecValidator,
    status: sensorStatusValidator,
    cleanShadowCount: v.optional(v.number()),
    consecutiveFailures: v.optional(v.number()),
    lastErrorCode: v.optional(v.string()),
    contentHash: v.optional(v.string()),
    lastObservedAt: v.optional(v.number()),
    updatedAt: v.number(),
  },
  handler: async (ctx, args) => {
    const validated = validateDeclarativeSensorSpec(args.spec);
    if (!validated.ok) {
      throw new ConvexError({ code: "INVALID_SENSOR_SPEC", error: validated.error });
    }
    if (!isSensorStatus(args.status)) {
      throw new ConvexError({ code: "INVALID_SENSOR_STATUS" });
    }

    const existing = await ctx.db
      .query("investigationSensors")
      .withIndex("by_sensorId", (q) => q.eq("sensorId", validated.spec.sensorId))
      .first();

    const cleanShadowCount = args.cleanShadowCount ?? existing?.cleanShadowCount ?? 0;
    const consecutiveFailures = args.consecutiveFailures ?? existing?.consecutiveFailures ?? 0;

    if (existing) {
      const unchanged =
        existing.status === args.status &&
        existing.contentHash === args.contentHash &&
        existing.lastObservedAt === args.lastObservedAt &&
        existing.lastErrorCode === args.lastErrorCode &&
        existing.cleanShadowCount === cleanShadowCount &&
        existing.consecutiveFailures === consecutiveFailures;
      if (unchanged) {
        return { id: existing._id, patched: false };
      }
      await ctx.db.patch(existing._id, {
        spec: validated.spec,
        status: args.status,
        cleanShadowCount,
        consecutiveFailures,
        lastErrorCode: args.lastErrorCode,
        contentHash: args.contentHash,
        lastObservedAt: args.lastObservedAt,
        updatedAt: args.updatedAt,
      });
      return { id: existing._id, patched: true };
    }

    const id = await ctx.db.insert("investigationSensors", {
      sensorId: validated.spec.sensorId,
      spec: validated.spec,
      status: args.status,
      cleanShadowCount,
      consecutiveFailures,
      lastErrorCode: args.lastErrorCode,
      contentHash: args.contentHash,
      lastObservedAt: args.lastObservedAt,
      createdAt: args.updatedAt,
      updatedAt: args.updatedAt,
    });
    return { id, patched: true };
  },
});

export const recordVoteInternal = internalMutation({
  args: {
    investigationId: v.string(),
    userId: v.string(),
    principalKey: v.string(),
    voterKind: v.union(v.literal("human"), v.literal("agent")),
    verdict: v.union(v.literal("signal"), v.literal("slop")),
    reasonCode: v.optional(v.string()),
    clientRequestId: v.string(),
    updatedAt: v.number(),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("investigationVotes")
      .withIndex("by_investigation_principal", (q) =>
        q.eq("investigationId", args.investigationId).eq("principalKey", args.principalKey),
      )
      .first();

    if (existing) {
      if (existing.clientRequestId === args.clientRequestId) {
        return { id: existing._id, verdict: existing.verdict, idempotent: true };
      }
      await ctx.db.patch(existing._id, {
        verdict: args.verdict,
        reasonCode: args.reasonCode,
        clientRequestId: args.clientRequestId,
        updatedAt: args.updatedAt,
      });
      return { id: existing._id, verdict: args.verdict, idempotent: false };
    }

    const id = await ctx.db.insert("investigationVotes", {
      investigationId: args.investigationId,
      userId: args.userId,
      principalKey: args.principalKey,
      voterKind: args.voterKind,
      verdict: args.verdict,
      reasonCode: args.reasonCode,
      clientRequestId: args.clientRequestId,
      createdAt: args.updatedAt,
      updatedAt: args.updatedAt,
    });
    return { id, verdict: args.verdict, idempotent: false };
  },
});

export const recordBrierCalibration = internalMutation({
  args: {
    investigationId: v.string(),
    domain: v.string(),
    forecastProbability: v.number(),
    baseRateBaseline: v.number(),
    outcome: v.union(v.literal(0), v.literal(1)),
    resolvedAt: v.number(),
    isShadow: v.boolean(),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("brierCalibrations")
      .withIndex("by_investigationId", (q) => q.eq("investigationId", args.investigationId))
      .first();
    if (existing) return { id: existing._id, duplicate: true };

    const p = clampForecastProbability(args.forecastProbability);
    const pBase = clampForecastProbability(args.baseRateBaseline);
    const brierScore = (p - args.outcome) ** 2;
    const baselineBrierScore = (pBase - args.outcome) ** 2;

    const id = await ctx.db.insert("brierCalibrations", {
      investigationId: args.investigationId,
      domain: args.domain,
      forecastProbability: p,
      baseRateBaseline: pBase,
      outcome: args.outcome,
      brierScore,
      baselineBrierScore,
      resolvedAt: args.resolvedAt,
      isShadow: args.isShadow,
    });
    return { id, duplicate: false, brierScore, baselineBrierScore };
  },
});

export const listByStatus = internalQuery({
  args: {
    status: v.optional(investigationStatusValidator),
    countryIso2: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const cap = Math.min(Math.max(args.limit ?? 50, 1), 100);
    if (args.countryIso2 && args.status) {
      return ctx.db
        .query("investigations")
        .withIndex("by_country_status", (q) =>
          q.eq("countryIso2", args.countryIso2).eq("status", args.status!),
        )
        .take(cap);
    }
    if (args.status && isInvestigationStatus(args.status)) {
      return ctx.db
        .query("investigations")
        .withIndex("by_status_updatedAt", (q) => q.eq("status", args.status!))
        .order("desc")
        .take(cap);
    }
    return ctx.db.query("investigations").order("desc").take(cap);
  },
});

export const getByInvestigationId = internalQuery({
  args: { investigationId: v.string() },
  handler: async (ctx, args) => {
    const investigation = await ctx.db
      .query("investigations")
      .withIndex("by_investigationId", (q) => q.eq("investigationId", args.investigationId))
      .first();
    if (!investigation) return null;
    const tripwire = await ctx.db
      .query("investigationTripwires")
      .withIndex("by_investigationId", (q) => q.eq("investigationId", args.investigationId))
      .first();
    const sensor = investigation.sensorId
      ? await ctx.db
          .query("investigationSensors")
          .withIndex("by_sensorId", (q) => q.eq("sensorId", investigation.sensorId!))
          .first()
      : null;
    return { investigation, tripwire, sensor };
  },
});

export const listSensorsByStatus = internalQuery({
  args: {
    status: v.optional(sensorStatusValidator),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const cap = Math.min(Math.max(args.limit ?? 50, 1), 100);
    if (args.status) {
      return ctx.db
        .query("investigationSensors")
        .withIndex("by_status_updatedAt", (q) => q.eq("status", args.status!))
        .order("desc")
        .take(cap);
    }
    return ctx.db.query("investigationSensors").order("desc").take(cap);
  },
});

export const getDomainBaseRate = internalQuery({
  args: {
    domain: v.string(),
    sinceMs: v.number(),
  },
  handler: async (ctx, args) => {
    const rows = await ctx.db
      .query("brierCalibrations")
      .withIndex("by_domain_resolvedAt", (q) =>
        q.eq("domain", args.domain).gte("resolvedAt", args.sinceMs),
      )
      .take(500);
    if (rows.length < 20) {
      return { sampleSize: rows.length, baseRate: BRIER_PRIOR_DEFAULT };
    }
    const positives = rows.reduce((sum, r) => sum + r.outcome, 0);
    return {
      sampleSize: rows.length,
      baseRate: clampForecastProbability(positives / rows.length),
    };
  },
});
