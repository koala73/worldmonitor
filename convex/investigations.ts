import { ConvexError, v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";
import {
  BRIER_PRIOR_DEFAULT,
  canTransitionInvestigationStatus,
  clampForecastProbability,
  validateDeclarativeSensorSpec,
  type InvestigationStatus,
  type TripwireStatus,
} from "../shared/investigation-domain";
import {
  evidenceItemValidator,
  gateVerdictsValidator,
  investigationStatusValidator,
  sensorSpecValidator,
  sensorStatusValidator,
} from "./lib/investigationValidators";

const TRIPWIRE_STATUS_BY_INVESTIGATION_STATUS: Partial<Record<InvestigationStatus, TripwireStatus>> = {
  tripwire_triggered: "triggered",
  tripwire_expired: "expired",
  resolved_true: "resolved_true",
  resolved_false: "resolved_false",
  resolution_deferred: "resolution_deferred",
  retracted: "retracted",
};

const TERMINAL_UPSERT_GUARD_STATUSES = new Set<InvestigationStatus>([
  "resolved_true",
  "resolved_false",
  "retracted",
]);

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
    if (args.status === "retracted") {
      throw new ConvexError({ code: "FORBIDDEN_RETRACTION" });
    }
    const existing = await ctx.db
      .query("investigations")
      .withIndex("by_investigationId", (q) => q.eq("investigationId", args.investigationId))
      .first();

    const forecastProbability = clampForecastProbability(args.forecastProbability);
    const baseRateBaseline = clampForecastProbability(args.baseRateBaseline);

    if (existing) {
      if (TERMINAL_UPSERT_GUARD_STATUSES.has(existing.status as InvestigationStatus)) {
        throw new ConvexError({
          code: "INVALID_INVESTIGATION_TRANSITION",
          from: existing.status,
          to: args.status,
        });
      }
      if (!canTransitionInvestigationStatus(existing.status as InvestigationStatus, args.status)) {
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
    if (args.nextStatus === "retracted") {
      throw new ConvexError({ code: "FORBIDDEN_RETRACTION" });
    }
    const existing = await ctx.db
      .query("investigations")
      .withIndex("by_investigationId", (q) => q.eq("investigationId", args.investigationId))
      .first();
    if (!existing) {
      throw new ConvexError({ code: "INVESTIGATION_NOT_FOUND", investigationId: args.investigationId });
    }
    if (!canTransitionInvestigationStatus(existing.status as InvestigationStatus, args.nextStatus)) {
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
      const nextTripwireStatus = TRIPWIRE_STATUS_BY_INVESTIGATION_STATUS[args.nextStatus] ?? tripwire.status;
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
        .order("desc")
        .take(cap);
    }
    if (args.countryIso2) {
      return ctx.db
        .query("investigations")
        .withIndex("by_country_updatedAt", (q) => q.eq("countryIso2", args.countryIso2))
        .order("desc")
        .take(cap);
    }
    if (args.status) {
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
    const [tripwire, sensor] = await Promise.all([
      ctx.db
        .query("investigationTripwires")
        .withIndex("by_investigationId", (q) => q.eq("investigationId", args.investigationId))
        .first(),
      investigation.sensorId
        ? ctx.db
            .query("investigationSensors")
            .withIndex("by_sensorId", (q) => q.eq("sensorId", investigation.sensorId!))
            .first()
        : Promise.resolve(null),
    ]);
    return { investigation, tripwire, sensor };
  },
});

export const listRecentBrier = internalQuery({
  args: {
    sinceMs: v.number(),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const cap = Math.min(Math.max(args.limit ?? 100, 1), 200);
    const rows = await ctx.db.query("brierCalibrations").order("desc").take(cap);
    return rows.filter((row) => row.resolvedAt >= args.sinceMs);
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
