import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "./_generated/server";
import { assertAccountWritable, isAccountDeleting } from "./accountDeletion/guard";
import { findEmailSuppression } from "./emailSuppressions";
import { rowFeatures } from "./lib/entitlements";
import { PREFERENCE_VARIANTS } from "../shared/cloud-preferences-contract";
import {
  BRIER_PRIOR_DEFAULT,
  INVESTIGATION_SUBSCRIPTION_CAP,
  PINNED_INVESTIGATIONS_PREF_KEY,
  SAFE_CLIENT_REQUEST_ID_RE,
  SAFE_VOTE_REASON_CODE_RE,
  canTransitionInvestigationStatus,
  clampForecastProbability,
  isPublicInvestigationRecord,
  isSubscribableInvestigationRecord,
  isVotableInvestigationRecord,
  normalizePinnedInvestigationIds,
  validateDeclarativeSensorSpec,
  type InvestigationStatus,
  type TripwireStatus,
} from "../shared/investigation-domain";
import {
  investigationStatusValidator,
  sensorSpecValidator,
  sensorStatusValidator,
  upsertCandidateArgs,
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
  args: upsertCandidateArgs,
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
    const wasAlreadyInShadow =
      existing !== null && (existing.shadowOnly === true || existing.status === "shadow_only");
    const shadowEnteredAt = shadowOnly
      ? wasAlreadyInShadow
        ? existing.shadowEnteredAt
        : args.updatedAt
      : existing?.shadowEnteredAt;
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
        ...(shadowEnteredAt !== undefined ? { shadowEnteredAt } : {}),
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
      ...(shadowEnteredAt !== undefined ? { shadowEnteredAt } : {}),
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
    const wasAlreadyInShadow = existing.shadowOnly === true || existing.status === "shadow_only";
    const nextShadowEnteredAt = nextShadowOnly
      ? wasAlreadyInShadow
        ? existing.shadowEnteredAt
        : args.updatedAt
      : existing.shadowEnteredAt;
    const nextIsPublic = isPublicInvestigationRecord({
      status: args.nextStatus,
      shadowOnly: nextShadowOnly,
    });
    const firstResolvedAt = isResolved ? (existing.resolvedAt ?? args.updatedAt) : undefined;

    await ctx.db.patch(existing._id, {
      status: args.nextStatus,
      shadowOnly: nextShadowOnly,
      ...(nextShadowEnteredAt !== undefined ? { shadowEnteredAt: nextShadowEnteredAt } : {}),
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

    let id: Id<"investigationVotes">;
    let previousVerdict: "signal" | "slop" | null = null;
    if (existing) {
      if (existing.clientRequestId === args.clientRequestId) {
        return { id: existing._id, verdict: existing.verdict, idempotent: true };
      }
      previousVerdict = existing.verdict;
      await ctx.db.patch(existing._id, {
        verdict: args.verdict,
        reasonCode: args.reasonCode,
        clientRequestId: args.clientRequestId,
        updatedAt: args.updatedAt,
      });
      id = existing._id;
    } else {
      id = await ctx.db.insert("investigationVotes", {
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
    }

    const investigation = await ctx.db
      .query("investigations")
      .withIndex("by_investigationId", (q) => q.eq("investigationId", args.investigationId))
      .first();
    if (investigation) {
      await syncStoredVoteTallies(ctx, investigation, args.voterKind, previousVerdict, args.verdict);
    }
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
    const [tripwire, sensor, voteTallies] = await Promise.all([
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
      computeVoteTallies(ctx, args.investigationId, investigation),
    ]);
    return { investigation, tripwire, sensor, voteTallies };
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

/**
 * Minimal #11556 shadow-cohort fields for investigations named by Brier
 * records. The worker relay returns only recent investigations, so without
 * these anchors a cohort Brier record whose investigation aged out of that
 * window would drop out of the seeder's base-rate history.
 */
export const getInvestigationCohortAnchors = internalQuery({
  args: { investigationIds: v.array(v.string()) },
  handler: async (ctx, args) => {
    const rows = await Promise.all(
      args.investigationIds.map((investigationId) =>
        ctx.db
          .query("investigations")
          .withIndex("by_investigationId", (q) => q.eq("investigationId", investigationId))
          .first(),
      ),
    );
    return rows
      .filter((row): row is NonNullable<typeof row> => row !== null)
      .map((row) => ({
        investigationId: row.investigationId,
        status: row.status,
        shadowOnly: row.shadowOnly,
        shadowEnteredAt: row.shadowEnteredAt,
        createdAt: row.createdAt,
        tripwireCondition: row.tripwireCondition,
      }));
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

const preferenceVariantValidator = v.union(...PREFERENCE_VARIANTS.map((variant) => v.literal(variant)));

const DROP_ISO2_RE = /^[A-Z]{2}$/;
const PREFERENCE_VARIANT_SET = new Set<string>(PREFERENCE_VARIANTS);

async function resolvePaidProTier(ctx: MutationCtx | QueryCtx, userId: string, now: number): Promise<number> {
  const entitlement = await ctx.db
    .query("entitlements")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .unique();
  return entitlement && entitlement.validUntil >= now
    ? (rowFeatures(entitlement, now).tier ?? 0)
    : 0;
}

async function assertUserHasProEntitlement(ctx: MutationCtx | QueryCtx, userId: string): Promise<void> {
  const tier = await resolvePaidProTier(ctx, userId, Date.now());
  if (tier < 1) {
    throw new ConvexError({
      code: "ENTITLEMENT_REQUIRED",
      message: "Pro subscription required for investigation actions",
    });
  }
}

interface InvestigationVoteTallies {
  humanSignal: number;
  humanSlop: number;
  agentSignal: number;
  agentSlop: number;
  revision?: number;
}

type VoteTallyCounts = Omit<InvestigationVoteTallies, "revision">;

function nextVoteTalliesRevision(current: InvestigationVoteTallies | undefined): number {
  return (current?.revision ?? 0) + 1;
}

/** Account deletion removes a user's votes; the change still advances the revision. */
export function subtractVoteTallies(
  current: InvestigationVoteTallies,
  removed: VoteTallyCounts,
): InvestigationVoteTallies {
  return {
    humanSignal: Math.max(0, current.humanSignal - removed.humanSignal),
    humanSlop: Math.max(0, current.humanSlop - removed.humanSlop),
    agentSignal: Math.max(0, current.agentSignal - removed.agentSignal),
    agentSlop: Math.max(0, current.agentSlop - removed.agentSlop),
    revision: nextVoteTalliesRevision(current),
  };
}

function applyVoteTallyDelta(
  current: InvestigationVoteTallies,
  voterKind: "human" | "agent",
  previousVerdict: "signal" | "slop" | null,
  nextVerdict: "signal" | "slop" | null,
): InvestigationVoteTallies {
  const next: InvestigationVoteTallies = { ...current };
  if (previousVerdict === "signal") {
    if (voterKind === "agent") next.agentSignal = Math.max(0, next.agentSignal - 1);
    else next.humanSignal = Math.max(0, next.humanSignal - 1);
  } else if (previousVerdict === "slop") {
    if (voterKind === "agent") next.agentSlop = Math.max(0, next.agentSlop - 1);
    else next.humanSlop = Math.max(0, next.humanSlop - 1);
  }
  if (nextVerdict === "signal") {
    if (voterKind === "agent") next.agentSignal += 1;
    else next.humanSignal += 1;
  } else if (nextVerdict === "slop") {
    if (voterKind === "agent") next.agentSlop += 1;
    else next.humanSlop += 1;
  }
  return next;
}

async function computeVoteTallies(
  ctx: MutationCtx | QueryCtx,
  investigationId: string,
  investigation?: { voteTallies?: InvestigationVoteTallies } | null,
): Promise<InvestigationVoteTallies> {
  // Stored tallies only change through a revision bump, so tallies stored
  // before the counter existed, and never-voted ones, are revision 0.
  if (investigation?.voteTallies) {
    return { ...investigation.voteTallies, revision: investigation.voteTallies.revision ?? 0 };
  }
  const votes = await ctx.db
    .query("investigationVotes")
    .withIndex("by_investigationId", (q) => q.eq("investigationId", investigationId))
    .collect();
  let humanSignal = 0;
  let humanSlop = 0;
  let agentSignal = 0;
  let agentSlop = 0;
  for (const row of votes) {
    if (row.voterKind === "agent") {
      if (row.verdict === "signal") agentSignal += 1;
      else if (row.verdict === "slop") agentSlop += 1;
    } else if (row.verdict === "signal") {
      humanSignal += 1;
    } else if (row.verdict === "slop") {
      humanSlop += 1;
    }
  }
  return { humanSignal, humanSlop, agentSignal, agentSlop, revision: 0 };
}

async function syncStoredVoteTallies(
  ctx: MutationCtx,
  investigation: Doc<"investigations">,
  voterKind: "human" | "agent",
  previousVerdict: "signal" | "slop" | null,
  nextVerdict: "signal" | "slop",
): Promise<InvestigationVoteTallies> {
  const counts = investigation.voteTallies
    ? applyVoteTallyDelta(investigation.voteTallies, voterKind, previousVerdict, nextVerdict)
    : await computeVoteTallies(ctx, investigation.investigationId);
  const tallies = { ...counts, revision: nextVoteTalliesRevision(investigation.voteTallies) };
  await ctx.db.patch(investigation._id, { voteTallies: tallies });
  return tallies;
}

export const subscribeTripwire = internalMutation({
  args: {
    userId: v.string(),
    investigationId: v.string(),
    clientRequestId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await assertAccountWritable(ctx, args.userId);
    await assertUserHasProEntitlement(ctx, args.userId);

    const investigation = await ctx.db
      .query("investigations")
      .withIndex("by_investigationId", (q) => q.eq("investigationId", args.investigationId))
      .first();
    if (!investigation || !isSubscribableInvestigationRecord(investigation)) {
      throw new ConvexError({
        code: "INVESTIGATION_NOT_SUBSCRIBABLE",
        status: investigation?.status ?? "not_found",
        message: "Only active or triggered investigations accept tripwire subscriptions",
      });
    }

    const existing = await ctx.db
      .query("investigationSubscriptions")
      .withIndex("by_user_investigation", (q) =>
        q.eq("userId", args.userId).eq("investigationId", args.investigationId),
      )
      .first();

    const userRows = await ctx.db
      .query("investigationSubscriptions")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .take(INVESTIGATION_SUBSCRIPTION_CAP + 1);

    if (existing) {
      return {
        investigationId: args.investigationId,
        subscribed: true,
        activeSubscriptionCount: userRows.length,
        maxSubscriptions: INVESTIGATION_SUBSCRIPTION_CAP,
        idempotent: true,
      };
    }

    if (userRows.length >= INVESTIGATION_SUBSCRIPTION_CAP) {
      throw new ConvexError({
        code: "SUBSCRIPTION_LIMIT_REACHED",
        activeSubscriptionCount: userRows.length,
        maxSubscriptions: INVESTIGATION_SUBSCRIPTION_CAP,
        message: `Maximum of ${INVESTIGATION_SUBSCRIPTION_CAP} active tripwire subscriptions reached`,
      });
    }

    const now = Date.now();
    await ctx.db.insert("investigationSubscriptions", {
      investigationId: args.investigationId,
      userId: args.userId,
      createdAt: now,
      updatedAt: now,
    });

    return {
      investigationId: args.investigationId,
      subscribed: true,
      activeSubscriptionCount: userRows.length + 1,
      maxSubscriptions: INVESTIGATION_SUBSCRIPTION_CAP,
      idempotent: false,
    };
  },
});

export const unsubscribeTripwire = internalMutation({
  args: {
    userId: v.string(),
    investigationId: v.string(),
    clientRequestId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await assertAccountWritable(ctx, args.userId);
    await assertUserHasProEntitlement(ctx, args.userId);

    const [existing, userRows] = await Promise.all([
      ctx.db
        .query("investigationSubscriptions")
        .withIndex("by_user_investigation", (q) =>
          q.eq("userId", args.userId).eq("investigationId", args.investigationId),
        )
        .first(),
      ctx.db
        .query("investigationSubscriptions")
        .withIndex("by_userId", (q) => q.eq("userId", args.userId))
        .take(INVESTIGATION_SUBSCRIPTION_CAP + 1),
    ]);

    if (!existing) {
      return {
        investigationId: args.investigationId,
        subscribed: false,
        activeSubscriptionCount: userRows.length,
        maxSubscriptions: INVESTIGATION_SUBSCRIPTION_CAP,
        idempotent: true,
      };
    }

    await ctx.db.delete(existing._id);
    return {
      investigationId: args.investigationId,
      subscribed: false,
      activeSubscriptionCount: Math.max(0, userRows.length - 1),
      maxSubscriptions: INVESTIGATION_SUBSCRIPTION_CAP,
      idempotent: false,
    };
  },
});

export const voteInvestigation = internalMutation({
  args: {
    userId: v.string(),
    investigationId: v.string(),
    voterKind: v.union(v.literal("human"), v.literal("agent")),
    verdict: v.union(v.literal("signal"), v.literal("slop")),
    reasonCode: v.optional(v.string()),
    clientRequestId: v.string(),
  },
  handler: async (ctx, args) => {
    await assertAccountWritable(ctx, args.userId);
    await assertUserHasProEntitlement(ctx, args.userId);

    if (!SAFE_CLIENT_REQUEST_ID_RE.test(args.clientRequestId)) {
      throw new ConvexError({
        code: "INVALID_CLIENT_REQUEST_ID",
        message: "clientRequestId must be 1-128 URL-safe characters",
      });
    }
    const cleanReasonCode = args.reasonCode?.trim() || undefined;
    if (cleanReasonCode !== undefined && !SAFE_VOTE_REASON_CODE_RE.test(cleanReasonCode)) {
      throw new ConvexError({
        code: "INVALID_REASON_CODE",
        message: "reasonCode must be 1-64 alphanumeric, dash, or underscore characters",
      });
    }

    const investigation = await ctx.db
      .query("investigations")
      .withIndex("by_investigationId", (q) => q.eq("investigationId", args.investigationId))
      .first();
    if (!investigation || !isVotableInvestigationRecord(investigation)) {
      throw new ConvexError({
        code: "INVESTIGATION_NOT_VOTABLE",
        status: investigation?.status ?? "not_found",
        message: "This investigation cannot accept Signal-vs-Slop votes",
      });
    }

    const principalKey = `${args.voterKind}:${args.userId}`;
    const existing = await ctx.db
      .query("investigationVotes")
      .withIndex("by_investigation_principal", (q) =>
        q.eq("investigationId", args.investigationId).eq("principalKey", principalKey),
      )
      .first();

    const now = Date.now();
    let idempotent = false;
    let verdict: "signal" | "slop" = args.verdict;
    let previousVerdict: "signal" | "slop" | null = null;

    if (existing) {
      if (existing.clientRequestId === args.clientRequestId) {
        idempotent = true;
        verdict = existing.verdict;
      } else {
        previousVerdict = existing.verdict;
        await ctx.db.patch(existing._id, {
          verdict: args.verdict,
          reasonCode: cleanReasonCode,
          clientRequestId: args.clientRequestId,
          updatedAt: now,
        });
      }
    } else {
      await ctx.db.insert("investigationVotes", {
        investigationId: args.investigationId,
        userId: args.userId,
        principalKey,
        voterKind: args.voterKind,
        verdict: args.verdict,
        reasonCode: cleanReasonCode,
        clientRequestId: args.clientRequestId,
        createdAt: now,
        updatedAt: now,
      });
    }

    const tallies = idempotent
      ? await computeVoteTallies(ctx, args.investigationId, investigation)
      : await syncStoredVoteTallies(ctx, investigation, args.voterKind, previousVerdict, verdict);
    return {
      investigationId: args.investigationId,
      verdict,
      voterKind: args.voterKind,
      tallies,
      idempotent,
    };
  },
});

export const getUserInvestigationState = internalQuery({
  args: {
    userId: v.string(),
    variant: v.optional(preferenceVariantValidator),
  },
  handler: async (ctx, args) => {
    const variant = args.variant ?? "full";
    const [prefs, subs, votes] = await Promise.all([
      ctx.db
        .query("userPreferences")
        .withIndex("by_user_variant", (q) =>
          q.eq("userId", args.userId).eq("variant", variant),
        )
        .unique(),
      ctx.db
        .query("investigationSubscriptions")
        .withIndex("by_userId", (q) => q.eq("userId", args.userId))
        .take(INVESTIGATION_SUBSCRIPTION_CAP + 1),
      ctx.db
        .query("investigationVotes")
        .withIndex("by_userId", (q) => q.eq("userId", args.userId))
        .take(500),
    ]);

    const prefData = prefs?.data && typeof prefs.data === "object" && !Array.isArray(prefs.data)
      ? (prefs.data as Record<string, unknown>)
      : null;
    const pinnedInvestigationIds = normalizePinnedInvestigationIds(
      prefData?.[PINNED_INVESTIGATIONS_PREF_KEY],
    );

    return {
      pinnedInvestigationIds,
      subscribedInvestigationIds: subs.map((row) => row.investigationId),
      maxSubscriptions: INVESTIGATION_SUBSCRIPTION_CAP,
      votes: votes.map((row) => ({
        investigationId: row.investigationId,
        verdict: row.verdict,
        voterKind: row.voterKind,
        updatedAt: row.updatedAt,
      })),
    };
  },
});

function normalizeCountryScopeList(rawCodes: string[]): string[] {
  const seen = new Set<string>();
  for (const code of rawCodes) {
    if (typeof code !== "string") continue;
    const upper = code.trim().toUpperCase();
    if (DROP_ISO2_RE.test(upper)) seen.add(upper);
  }
  return [...seen].sort();
}

/**
 * Resolve verified Pro recipients for Discovery Drops with explicit ISO-2
 * country scope and opt-out/suppression enforcement.
 */
export const resolveDiscoveryDropTargetsBatch = internalQuery({
  args: {
    userIds: v.array(v.string()),
    now: v.number(),
  },
  handler: async (ctx, args) => {
    const targets: Array<{
      userId: string;
      email: string;
      countries: string[];
      variant: string;
    }> = [];

    for (const rawUserId of args.userIds.slice(0, 50)) {
      const userId = rawUserId.trim();
      if (!userId) continue;
      if (await isAccountDeleting(ctx, userId)) continue;
      const tier = await resolvePaidProTier(ctx, userId, args.now);
      if (tier < 1) continue;

      const [user, channels, followed, rules] = await Promise.all([
        ctx.db
          .query("users")
          .withIndex("by_userId", (q) => q.eq("userId", userId))
          .first(),
        ctx.db
          .query("notificationChannels")
          .withIndex("by_user", (q) => q.eq("userId", userId))
          .collect(),
        ctx.db
          .query("followedCountries")
          .withIndex("by_user", (q) => q.eq("userId", userId))
          .collect(),
        ctx.db
          .query("alertRules")
          .withIndex("by_user", (q) => q.eq("userId", userId))
          .collect(),
      ]);

      if (!user || user.discoveryDropOptOut === true) continue;

      const emailChannel = channels.find(
        (ch): ch is Extract<Doc<"notificationChannels">, { channelType: "email" }> =>
          ch.channelType === "email"
          && ch.verified
          && ch.emailOwnership === "verified_account"
          && typeof ch.email === "string"
          && ch.email.includes("@"),
      );
      if (!emailChannel?.email) continue;

      const candidateEmails = new Set(
        [emailChannel.email, user.email]
          .filter((e): e is string => typeof e === "string" && e.includes("@"))
          .map((e) => e.trim().toLowerCase()),
      );
      let isSuppressed = false;
      for (const candidateEmail of candidateEmails) {
        if (await findEmailSuppression(ctx, candidateEmail)) {
          isSuppressed = true;
          break;
        }
      }
      if (isSuppressed) continue;

      const enabledRuleCountries: string[] = [];
      let preferredVariant = "full";
      for (const rule of rules) {
        if (!rule.enabled) continue;
        if (preferredVariant === "full" && typeof rule.variant === "string" && PREFERENCE_VARIANT_SET.has(rule.variant)) {
          preferredVariant = rule.variant;
        }
        if (Array.isArray(rule.countries)) {
          enabledRuleCountries.push(...rule.countries);
        }
      }

      const countries = normalizeCountryScopeList([
        ...followed.map((row) => row.country),
        ...enabledRuleCountries,
      ]);
      if (countries.length === 0) continue;

      targets.push({
        userId,
        email: emailChannel.email,
        countries,
        variant: preferredVariant,
      });
    }

    return targets;
  },
});

export const isAlertsEmailOptedOut = internalQuery({
  args: { userId: v.string() },
  handler: async (ctx, args): Promise<boolean> => {
    const user = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .first();
    if (user?.alertsEmailOptOut === true) return true;
    const rules = await ctx.db
      .query("alertRules")
      .withIndex("by_user", (q) => q.eq("userId", args.userId))
      .collect();
    const realtimeRules = rules.filter((r) => r.digestMode === undefined || r.digestMode === "realtime");
    return realtimeRules.length > 0 && !realtimeRules.some((r) => r.enabled && r.channels.includes("email"));
  },
});

export type TripwireSubscriberDeliveryPolicy = {
  userId: string;
  emailOptedOut: boolean;
  quietPolicy: {
    quietHoursEnabled: boolean;
    quietHoursStart?: number;
    quietHoursEnd?: number;
    quietHoursTimezone?: string;
    quietHoursOverride?: string;
    variant?: string;
  } | null;
};

export const listTripwireSubscribers = internalQuery({
  args: {
    investigationId: v.string(),
    now: v.number(),
    cursor: v.optional(v.union(v.string(), v.null())),
  },
  handler: async (ctx, args) => {
    const paged = await ctx.db
      .query("investigationSubscriptions")
      .withIndex("by_investigationId", (q) => q.eq("investigationId", args.investigationId))
      .paginate({ cursor: args.cursor ?? null, numItems: 250 });
    const page: TripwireSubscriberDeliveryPolicy[] = [];
    for (const sub of paged.page) {
      if (await isAccountDeleting(ctx, sub.userId)) continue;
      if ((await resolvePaidProTier(ctx, sub.userId, args.now)) < 1) continue;
      const user = await ctx.db
        .query("users")
        .withIndex("by_userId", (q) => q.eq("userId", sub.userId))
        .first();
      const rules = await ctx.db
        .query("alertRules")
        .withIndex("by_user", (q) => q.eq("userId", sub.userId))
        .collect();
      const realtimeRules = rules.filter((r) => r.enabled && (r.digestMode === undefined || r.digestMode === "realtime"));
      const allRealtimeRules = rules.filter((r) => r.digestMode === undefined || r.digestMode === "realtime");
      // Honor explicit `alerts` one-click opt-out, plus existing users whose realtime
      // alert rules already exclude `email` (e.g. from prior alerts unsubscribes).
      const emailOptedOut =
        user?.alertsEmailOptOut === true
        || (allRealtimeRules.length > 0 && !realtimeRules.some((r) => r.channels.includes("email")));
      const quietRule = realtimeRules.find((r) => r.quietHoursEnabled === true) ?? null;
      page.push({
        userId: sub.userId,
        emailOptedOut,
        quietPolicy: quietRule
          ? {
            quietHoursEnabled: true,
            quietHoursStart: quietRule.quietHoursStart,
            quietHoursEnd: quietRule.quietHoursEnd,
            quietHoursTimezone: quietRule.quietHoursTimezone,
            quietHoursOverride: quietRule.quietHoursOverride,
            variant: quietRule.variant,
          }
          : null,
      });
    }
    return {
      page,
      continueCursor: paged.continueCursor,
      isDone: paged.isDone,
    };
  },
});
