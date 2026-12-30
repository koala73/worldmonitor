import { v } from "convex/values";

// Shapes of the sign-up collapse alarm's state row (convex/signupHealth.ts),
// shared by the schema and the module so the two cannot drift.

export const signupAlertEpisodeFields = {
  active: v.boolean(),
  activeSince: v.optional(v.number()),
  /** The baseline when the episode opened; the floor for it while open. */
  episodeBaseline: v.optional(v.number()),
  alertedThisEpisode: v.boolean(),
  lastAlertAt: v.optional(v.number()),
  lastRecoveryAt: v.optional(v.number()),
  clearTicks: v.number(),
  /** windowEnd of the last clear check counted, so a window counts once. */
  lastClearWindowEnd: v.optional(v.number()),
};

export const signupAlertStateValidator = v.object(signupAlertEpisodeFields);

/**
 * An email decided and not yet confirmed sent. `nextState` is the episode
 * state the decision produced; it is applied only when this key's send is
 * confirmed. Replayed verbatim (same body, same Idempotency-Key) until then.
 */
export const signupPendingNoticeValidator = v.object({
  kind: v.union(v.literal("alert"), v.literal("recovery")),
  idempotencyKey: v.string(),
  subject: v.string(),
  html: v.string(),
  createdAt: v.number(),
  nextState: signupAlertStateValidator,
});
