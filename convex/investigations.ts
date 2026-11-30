import { ConvexError, v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";
import {
  BRIER_PRIOR_DEFAULT,
  canTransitionInvestigationStatus,
  clampForecastProbability,
  isPublicInvestigationRecord,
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

const WORKER_OPEN_STATUSES: InvestigationStatus[] = [
  "shadow_only",
  "active",
  "tripwire_triggered",
  "tripwire_expired",
  "resolution_deferred",
];

function nextShadowOnlyFlag(existingShadowOnly: boolean | undefined, status: InvestigationStatus, explicitFlag: boolean | undefined): boolean {
  if (status === "active") return false;
  if (status === "shadow_only") return true;
  if (existingShadowOnly !== undefined) return existingShadowOnly;
  if (explicitFlag !== undefined) return explicitFlag;
  return false;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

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
    shadowOnly: v.optional(v.boolean()),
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
    const shadowOnly = nextShadowOnlyFlag(existing?.shadowOnly, args.status, args.shadowOnly);
    const isPublic = isPublicInvestigationRecord({ status: args.status, shadowOnly });
    const tripwireStatus = TRIPWIRE_STATUS_BY_INVESTIGATION_STATUS[args.status] ?? "armed";
    const coalesceKey = `tripwire:${args.investigationId}:${args.tripwireDeadline}`;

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
        shadowOnly,
        isPublic,
        gateVerdicts: args.gateVerdicts,
        evidenceItems: args.evidenceItems,
        sensorId: args.sensorId,
        forecastProbability,
        baseRateBaseline,
        tripwireDeadline: args.tripwireDeadline,
        tripwireCondition: args.tripwireCondition,
        updatedAt: args.updatedAt,
      });
      const existingTripwire = await ctx.db
        .query("investigationTripwires")
        .withIndex("by_investigationId", (q) => q.eq("investigationId", args.investigationId))
        .first();
      if (existingTripwire) {
        const conditionChanged = existingTripwire.condition !== args.tripwireCondition;
        const nextConditionRevision =
          (existingTripwire.conditionRevision ?? 1) + (conditionChanged ? 1 : 0);
        const tripwirePatch = {
          deadlineAt: args.tripwireDeadline,
          condition: args.tripwireCondition,
          conditionRevision: nextConditionRevision,
          status: TRIPWIRE_STATUS_BY_INVESTIGATION_STATUS[args.status] ?? existingTripwire.status,
          coalesceKey,
          ...(conditionChanged
            ? { signalTriggeredSince: undefined, triggeredConfirmed: undefined }
            : {}),
          updatedAt: args.updatedAt,
        };
        await ctx.db.patch(existingTripwire._id, tripwirePatch);
        const updatedTripwire = await ctx.db.get(existingTripwire._id);
        return { id: existing._id, created: false, tripwire: updatedTripwire };
      }
      const insertedTripwireId = await ctx.db.insert("investigationTripwires", {
        investigationId: args.investigationId,
        deadlineAt: args.tripwireDeadline,
        condition: args.tripwireCondition,
        conditionRevision: 1,
        status: tripwireStatus,
        coalesceKey,
        deferralCount: 0,
        lastCheckedAt: args.createdAt,
        updatedAt: args.updatedAt,
      });
      const insertedTripwire = await ctx.db.get(insertedTripwireId);
      return { id: existing._id, created: false, tripwire: insertedTripwire };
    }

    const id = await ctx.db.insert("investigations", {
      ...args,
      shadowOnly,
      isPublic,
      forecastProbability,
      baseRateBaseline,
    });

    const newTripwireId = await ctx.db.insert("investigationTripwires", {
      investigationId: args.investigationId,
      deadlineAt: args.tripwireDeadline,
      condition: args.tripwireCondition,
      conditionRevision: 1,
      status: tripwireStatus,
      coalesceKey,
      deferralCount: 0,
      lastCheckedAt: args.createdAt,
      updatedAt: args.updatedAt,
    });
    const newTripwire = await ctx.db.get(newTripwireId);

    return { id, created: true, tripwire: newTripwire };
  },
});

export const transitionInvestigationStatus = internalMutation({
  args: {
    investigationId: v.string(),
    nextStatus: investigationStatusValidator,
    updatedAt: v.number(),
    retractionReason: v.optional(v.string()),
    recordBrier: v.optional(v.boolean()),
    expectedConditionRevision: v.optional(v.number()),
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
    const tripwire = await ctx.db
      .query("investigationTripwires")
      .withIndex("by_investigationId", (q) => q.eq("investigationId", args.investigationId))
      .first();
    if (args.expectedConditionRevision !== undefined && tripwire) {
      const currentRev = tripwire.conditionRevision ?? 1;
      if (currentRev !== args.expectedConditionRevision) {
        throw new ConvexError({
          code: "STALE_CONDITION_REVISION",
          expectedRevision: currentRev,
          receivedRevision: args.expectedConditionRevision,
        });
      }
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
    const nextShadowOnly = nextShadowOnlyFlag(
      existing.shadowOnly,
      args.nextStatus,
      existing.status === "shadow_only" ? true : undefined,
    );
    const nextIsPublic = isPublicInvestigationRecord({
      status: args.nextStatus,
      shadowOnly: nextShadowOnly,
    });
    const firstResolvedAt = isResolved ? (existing.resolvedAt ?? args.updatedAt) : undefined;

    await ctx.db.patch(existing._id, {
      status: args.nextStatus,
      shadowOnly: nextShadowOnly,
      isPublic: nextIsPublic,
      updatedAt: args.updatedAt,
      ...(args.retractionReason !== undefined ? { retractionReason: args.retractionReason } : {}),
      ...(isResolved ? { resolvedAt: firstResolvedAt } : {}),
    });

    if (tripwire) {
      const nextTripwireStatus = TRIPWIRE_STATUS_BY_INVESTIGATION_STATUS[args.nextStatus] ?? tripwire.status;
      if (nextTripwireStatus !== tripwire.status) {
        await ctx.db.patch(tripwire._id, {
          status: nextTripwireStatus,
          lastCheckedAt: args.updatedAt,
          updatedAt: args.updatedAt,
          ...(nextTripwireStatus === "triggered" ? { triggeredConfirmed: true } : {}),
          ...(isResolved ? { resolvedAt: tripwire.resolvedAt ?? firstResolvedAt } : {}),
          ...(nextTripwireStatus === "resolution_deferred"
            ? { deferralCount: tripwire.deferralCount + 1 }
            : {}),
        });
      }
    }

    if (isResolved && args.recordBrier === true) {
      const existingBrier = await ctx.db
        .query("brierCalibrations")
        .withIndex("by_investigationId", (q) => q.eq("investigationId", args.investigationId))
        .first();
      if (!existingBrier) {
        const outcome: 0 | 1 = args.nextStatus === "resolved_true" ? 1 : 0;
        const p = clampForecastProbability(existing.forecastProbability);
        const pBase = clampForecastProbability(existing.baseRateBaseline);
        await ctx.db.insert("brierCalibrations", {
          investigationId: existing.investigationId,
          domain: existing.domain,
          forecastProbability: p,
          baseRateBaseline: pBase,
          outcome,
          brierScore: (p - outcome) ** 2,
          baselineBrierScore: (pBase - outcome) ** 2,
          resolvedAt: firstResolvedAt ?? args.updatedAt,
          isShadow: nextShadowOnly,
        });
      }
    }

    return { ok: true, status: args.nextStatus };
  },
});

export const recordTripwireObservation = internalMutation({
  args: {
    investigationId: v.string(),
    triggered: v.boolean(),
    checkedAt: v.number(),
    conditionRevision: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const tripwire = await ctx.db
      .query("investigationTripwires")
      .withIndex("by_investigationId", (q) => q.eq("investigationId", args.investigationId))
      .first();
    if (!tripwire) {
      throw new ConvexError({ code: "INVESTIGATION_NOT_FOUND", investigationId: args.investigationId });
    }
    const currentRevision = tripwire.conditionRevision ?? 1;
    if (args.conditionRevision !== undefined && args.conditionRevision !== currentRevision) {
      throw new ConvexError({
        code: "STALE_CONDITION_REVISION",
        expectedRevision: currentRevision,
        receivedRevision: args.conditionRevision,
      });
    }
    if (args.checkedAt < tripwire.lastCheckedAt) {
      return {
        ok: true,
        stale: true,
        lastCheckedAt: tripwire.lastCheckedAt,
        conditionRevision: currentRevision,
        signalTriggeredSince: tripwire.signalTriggeredSince ?? null,
      };
    }
    const signalTriggeredSince = args.triggered
      ? (tripwire.signalTriggeredSince ?? args.checkedAt)
      : undefined;
    await ctx.db.patch(tripwire._id, {
      lastCheckedAt: args.checkedAt,
      updatedAt: args.checkedAt,
      signalTriggeredSince,
    });
    return {
      ok: true,
      lastCheckedAt: args.checkedAt,
      conditionRevision: currentRevision,
      signalTriggeredSince: signalTriggeredSince ?? null,
    };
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
      isPublic: isPublicInvestigationRecord({ status: "retracted", shadowOnly: existing.shadowOnly }),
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
    quarantineReason: v.optional(v.string()),
    contentHash: v.optional(v.string()),
    lastObservedAt: v.optional(v.number()),
    lastRunAt: v.optional(v.number()),
    lastSuccessAt: v.optional(v.number()),
    lastSignalTriggered: v.optional(v.boolean()),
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
    const lastRunAt = args.lastRunAt ?? existing?.lastRunAt ?? args.updatedAt;
    const lastSuccessAt = args.lastSuccessAt ?? existing?.lastSuccessAt ?? args.lastObservedAt;
    const lastSignalTriggered = args.lastSignalTriggered ?? existing?.lastSignalTriggered;
    const quarantineReason = args.status === "quarantined"
      ? (args.quarantineReason ?? existing?.quarantineReason ?? args.lastErrorCode)
      : undefined;

    if (existing) {
      if (existing.spec?.sourceUrl && existing.spec.sourceUrl !== validated.spec.sourceUrl) {
        throw new ConvexError({
          code: "SENSOR_SOURCE_CONFLICT",
          message: `Cannot change sourceUrl for existing sensor ${validated.spec.sensorId}`,
        });
      }
      const unchanged =
        existing.status === args.status &&
        existing.contentHash === args.contentHash &&
        existing.lastObservedAt === args.lastObservedAt &&
        existing.lastRunAt === lastRunAt &&
        existing.lastSuccessAt === lastSuccessAt &&
        existing.lastSignalTriggered === lastSignalTriggered &&
        existing.lastErrorCode === args.lastErrorCode &&
        existing.quarantineReason === quarantineReason &&
        existing.cleanShadowCount === cleanShadowCount &&
        existing.consecutiveFailures === consecutiveFailures &&
        canonicalJson(existing.spec) === canonicalJson(validated.spec);
      if (unchanged) {
        return { id: existing._id, patched: false };
      }
      await ctx.db.patch(existing._id, {
        spec: validated.spec,
        status: args.status,
        cleanShadowCount,
        consecutiveFailures,
        lastErrorCode: args.lastErrorCode,
        quarantineReason,
        contentHash: args.contentHash,
        lastObservedAt: args.lastObservedAt,
        lastRunAt,
        lastSuccessAt,
        lastSignalTriggered,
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
      quarantineReason,
      contentHash: args.contentHash,
      lastObservedAt: args.lastObservedAt,
      lastRunAt,
      lastSuccessAt,
      lastSignalTriggered,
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
    publicOnly: v.optional(v.boolean()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const cap = Math.min(Math.max(args.limit ?? 50, 1), 100);
    if (args.publicOnly) {
      if (args.countryIso2 && args.status) {
        return ctx.db
          .query("investigations")
          .withIndex("by_country_isPublic_status_updatedAt", (q) =>
            q.eq("countryIso2", args.countryIso2).eq("isPublic", true).eq("status", args.status!),
          )
          .order("desc")
          .take(cap);
      }
      if (args.status) {
        return ctx.db
          .query("investigations")
          .withIndex("by_isPublic_status_updatedAt", (q) =>
            q.eq("isPublic", true).eq("status", args.status!),
          )
          .order("desc")
          .take(cap);
      }
      if (args.countryIso2) {
        return ctx.db
          .query("investigations")
          .withIndex("by_country_isPublic_updatedAt", (q) =>
            q.eq("countryIso2", args.countryIso2).eq("isPublic", true),
          )
          .order("desc")
          .take(cap);
      }
      return ctx.db
        .query("investigations")
        .withIndex("by_isPublic_updatedAt", (q) => q.eq("isPublic", true))
        .order("desc")
        .take(cap);
    }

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

export const getSensorById = internalQuery({
  args: { sensorId: v.string() },
  handler: async (ctx, args) => {
    return ctx.db
      .query("investigationSensors")
      .withIndex("by_sensorId", (q) => q.eq("sensorId", args.sensorId))
      .first();
  },
});

export const listRecentBrier = internalQuery({
  args: {
    sinceMs: v.number(),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const cap = Math.min(Math.max(args.limit ?? 100, 1), 1000);
    return ctx.db
      .query("brierCalibrations")
      .withIndex("by_resolvedAt", (q) => q.gte("resolvedAt", args.sinceMs))
      .order("desc")
      .take(cap);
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

export const listOpenStatusPage = internalQuery({
  args: {
    status: investigationStatusValidator,
    cursor: v.optional(v.string()),
    numItems: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    return ctx.db
      .query("investigations")
      .withIndex("by_status_updatedAt", (q) => q.eq("status", args.status))
      .order("desc")
      .paginate({ numItems: Math.min(Math.max(args.numItems ?? 100, 1), 200), cursor: args.cursor ?? null });
  },
});

export const listSensorsPage = internalQuery({
  args: {
    cursor: v.optional(v.string()),
    numItems: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    return ctx.db
      .query("investigationSensors")
      .order("desc")
      .paginate({ numItems: Math.min(Math.max(args.numItems ?? 100, 1), 200), cursor: args.cursor ?? null });
  },
});

export const listWorkerState = internalQuery({
  args: {
    sinceMs: v.number(),
    brierSinceMs: v.optional(v.number()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const brierCutoff = args.brierSinceMs ?? args.sinceMs;
    const recentLimit = Math.min(Math.max(args.limit ?? 100, 1), 500);

    const recentRows = await ctx.db.query("investigations").order("desc").take(recentLimit);
    const byInvestigationId = new Map<string, (typeof recentRows)[number]>();
    for (const openStatus of WORKER_OPEN_STATUSES) {
      const openRows = await ctx.db
        .query("investigations")
        .withIndex("by_status_updatedAt", (q) => q.eq("status", openStatus))
        .order("desc")
        .take(500);
      for (const row of openRows) {
        byInvestigationId.set(row.investigationId, row);
      }
    }

    for (const row of recentRows) {
      if (!byInvestigationId.has(row.investigationId)) {
        byInvestigationId.set(row.investigationId, row);
      }
    }

    for (const resolvedStatus of ["resolved_true", "resolved_false"] as const) {
      const resolvedRows = await ctx.db
        .query("investigations")
        .withIndex("by_status_updatedAt", (q) => q.eq("status", resolvedStatus))
        .order("desc")
        .take(100);
      for (const row of resolvedRows) {
        if (!byInvestigationId.has(row.investigationId)) {
          byInvestigationId.set(row.investigationId, row);
        }
      }
    }

    const sensors = await ctx.db.query("investigationSensors").order("desc").take(500);
    const investigations = Array.from(byInvestigationId.values());
    const tripwires = (
      await Promise.all(
        investigations.map((inv) =>
          ctx.db
            .query("investigationTripwires")
            .withIndex("by_investigationId", (q) => q.eq("investigationId", inv.investigationId))
            .first(),
        ),
      )
    ).filter(Boolean);

    const recentBrierRecords = await ctx.db
      .query("brierCalibrations")
      .withIndex("by_resolvedAt", (q) => q.gte("resolvedAt", brierCutoff))
      .order("desc")
      .take(1000);

    return {
      investigations,
      sensors,
      tripwires,
      recentBrierRecords,
    };
  },
});

export const getTripwiresForInvestigations = internalQuery({
  args: {
    investigationIds: v.array(v.string()),
    brierSinceMs: v.number(),
    recentLimit: v.optional(v.number()),
    includeRecent: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const cap = Math.min(Math.max(args.recentLimit ?? 100, 1), 500);
    const shouldIncludeRecent = args.includeRecent !== false;
    const tripwires = await Promise.all(
      args.investigationIds.map((investigationId) =>
        ctx.db
          .query("investigationTripwires")
          .withIndex("by_investigationId", (q) => q.eq("investigationId", investigationId))
          .first(),
      ),
    );
    if (!shouldIncludeRecent) {
      return {
        tripwires: tripwires.filter(Boolean),
        recentInvestigations: [],
        recentBrierRecords: [],
      };
    }
    const [
      recentInvestigations,
      recentResolvedTrue,
      recentResolvedFalse,
      recentRetracted,
      recentBrierRecords,
    ] = await Promise.all([
      ctx.db.query("investigations").order("desc").take(cap),
      ctx.db
        .query("investigations")
        .withIndex("by_status_updatedAt", (q) => q.eq("status", "resolved_true"))
        .order("desc")
        .take(100),
      ctx.db
        .query("investigations")
        .withIndex("by_status_updatedAt", (q) => q.eq("status", "resolved_false"))
        .order("desc")
        .take(100),
      ctx.db
        .query("investigations")
        .withIndex("by_status_updatedAt", (q) => q.eq("status", "retracted"))
        .order("desc")
        .take(100),
      ctx.db
        .query("brierCalibrations")
        .withIndex("by_resolvedAt", (q) => q.gte("resolvedAt", args.brierSinceMs))
        .order("desc")
        .take(1000),
    ]);
    return {
      tripwires: tripwires.filter(Boolean),
      recentInvestigations: [
        ...recentInvestigations,
        ...recentResolvedTrue,
        ...recentResolvedFalse,
        ...recentRetracted,
      ],
      recentBrierRecords,
    };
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
