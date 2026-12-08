import { v } from "convex/values";

export const investigationStatusValidator = v.union(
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

export const sensorStatusValidator = v.union(
  v.literal("discovered"),
  v.literal("dry_run_validating"),
  v.literal("shadow_running"),
  v.literal("active"),
  v.literal("quarantined"),
  v.literal("retired"),
);

export const tripwireStatusValidator = v.union(
  v.literal("armed"),
  v.literal("triggered"),
  v.literal("expired"),
  v.literal("resolved_true"),
  v.literal("resolved_false"),
  v.literal("resolution_deferred"),
  v.literal("retracted"),
);

export const gate1VerdictValidator = v.union(
  v.literal("verified"),
  v.literal("unverified"),
  v.literal("no-content"),
);

export const gateVerdictsValidator = v.object({
  gate1Status: gate1VerdictValidator,
  gate2Status: v.union(v.literal("passed"), v.literal("rejected")),
  gate3NoveltyDistance: v.number(),
  gate4TripwireReady: v.boolean(),
  rejectionReason: v.optional(v.string()),
});

export const evidenceItemValidator = v.object({
  evidenceId: v.string(),
  kind: v.string(),
  publisherFamily: v.string(),
  sourceName: v.optional(v.string()),
  value: v.string(),
  unit: v.string(),
  factText: v.string(),
  sourceUrl: v.optional(v.string()),
  observedAt: v.number(),
  verdict: gate1VerdictValidator,
});

// The relay forwards the seeder's payload to upsertCandidate as is, so this
// object is the write contract scripts/seed-investigations.mjs must match.
export const upsertCandidateArgs = {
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
};

export const sensorSpecValidator = v.object({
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
