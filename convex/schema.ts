import { authExperiment, welcomeExperiment } from "./lib/welcomeExperiment";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { deliveryAttemptValidator, deliveryFailureValidator } from "./lib/notificationDelivery";
import { weeklyCountryEmailPayloadValidator } from "./lib/notificationEmail";
import {
  agentFeedbackKindValidator,
  agentFeedbackStatusValidator,
} from "./lib/agentFeedbackValidators";
import { signupAlertEpisodeFields, signupPendingNoticeValidator } from "./lib/signupAlertValidators";
import { readoutRunFields } from "./readouts/types";
import {
  evidenceItemValidator,
  gateVerdictsValidator,
  investigationStatusValidator,
  sensorSpecValidator,
  sensorStatusValidator,
  tripwireStatusValidator,
} from "./lib/investigationValidators";
import {
  channelTypeValidator,
  digestModeValidator,
  proActivationStepIdValidator,
  quietHoursOverrideValidator,
  sensitivityValidator,
} from "./constants";
import {
  companyMonitoringCompleteReceiptValidator,
  companyMonitoringCandidateStateValidator,
  companyMonitoringCandidateTerminalReasonValidator,
  companyMonitoringAdmissionAuthorityValidator,
  companyMonitoringAdmissionClassificationValidator,
  companyMonitoringAdmissionConfidenceFloorsValidator,
  companyMonitoringEvidenceAuthorityValidator,
  companyMonitoringEvidenceIndependenceValidator,
  companyMonitoringEvidenceProviderValidator,
  companyMonitoringEvidenceStateValidator,
  companyMonitoringNonReassuringReasonValidator,
  companyMonitoringNonReassuringReceiptValidator,
  companyMonitoringScanSourceValidator,
  companyMonitoringXAllowedUseValidator,
  companyMonitoringXAuthorityRoleValidator,
  companyMonitoringXContentStateValidator,
  companyMonitoringXDemotionReasonValidator,
  companyMonitoringXStorageStateValidator,
} from "./companyMonitoring/validators";
import { entitlementFeaturesValidator } from "./lib/entitlementFeaturesValidator";
import { teamDashboardLayoutValidator } from "./lib/teamDashboardLayout";
import { dashboardTabRecordValidator } from "./lib/dashboardTabRecord";

// Subscription status enum — maps Dodo statuses to our internal set
const subscriptionStatus = v.union(
  v.literal("active"),
  v.literal("on_hold"),
  v.literal("cancelled"),
  v.literal("expired"),
);

// Payment event status enum — covers charge outcomes and dispute lifecycle.
// `processing` / `requires_customer_action` are NON-terminal states (3DS/SCA
// in flight); persisting them gives the app a pending-payment signal for
// duplicate-prevention (#4438) and reconciliation (#4439). `cancelled` is a
// terminal-but-uncharged outcome. See convex/payments/webhookMutations.ts.
const paymentEventStatus = v.union(
  v.literal("succeeded"),
  v.literal("failed"),
  v.literal("processing"),
  v.literal("requires_customer_action"),
  v.literal("cancelled"),
  v.literal("dispute_opened"),
  v.literal("dispute_won"),
  v.literal("dispute_lost"),
  v.literal("dispute_closed"),
);

const apiPlanLimitDimension = v.union(
  v.literal("api_daily_requests"),
  v.literal("api_minute_burst"),
  v.literal("mcp_daily_calls"),
  v.literal("mcp_minute_burst"),
);

const apiPlanLimitNoticeState = v.union(
  v.literal("warning"),
  v.literal("over_limit"),
  v.literal("sustained_burst"),
);

const apiPlanLimitEmailStatus = v.union(
  v.literal("pending"),
  v.literal("sent"),
  v.literal("skipped"),
  v.literal("suppressed"),
  v.literal("failed"),
);

const apiPlanLimitCtaKind = v.union(
  v.literal("checkout"),
  v.literal("billing_portal"),
  v.literal("contact_support"),
  v.literal("none"),
);

const companyMonitoringObligationIdentity = {
  obligationId: v.string(),
  ownerAccountId: v.string(),
  companyId: v.string(),
  source: companyMonitoringScanSourceValidator,
  queryVersion: v.string(),
  dueAt: v.number(),
  checkpoint: v.optional(v.string()),
  createdAt: v.number(),
  updatedAt: v.number(),
};

const companyMonitoringWorkIdentity = {
  workId: v.string(),
  workKey: v.string(),
  ownerAccountId: v.string(),
  cohortKey: v.string(),
  source: companyMonitoringScanSourceValidator,
  windowStart: v.number(),
  windowEnd: v.number(),
  queryVersion: v.string(),
  scheduledDueAt: v.number(),
  selectionDueAt: v.number(),
  resultCap: v.number(),
  attemptCount: v.number(),
  createdAt: v.number(),
  updatedAt: v.number(),
};

export default defineSchema({
  userPreferences: defineTable({
    userId: v.string(),
    variant: v.string(),
    data: v.any(),
    schemaVersion: v.number(),
    updatedAt: v.number(),
    syncVersion: v.number(),
  }).index("by_user_variant", ["userId", "variant"]),

  // One row per synced dashboard tab (#11141; convex/userPreferences.ts
  // `syncDashboardTabs`). `version` is server-assigned and bumps on every
  // write; a deleted tab stays as a tombstone (`deleted`, no record) so other
  // devices learn about the delete. Tabs never ride in the userPreferences
  // blob, which caps at MAX_PREFS_BLOB_SIZE.
  userDashboardTabs: defineTable({
    userId: v.string(),
    variant: v.string(),
    tabId: v.string(),
    version: v.number(),
    deleted: v.boolean(),
    record: v.optional(dashboardTabRecordValidator),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_user_variant", ["userId", "variant"])
    .index("by_user_variant_tab", ["userId", "variant", "tabId"]),

  // Per account and variant: the highest version of any tombstone pruned from
  // userDashboardTabs. A tab recreated after its tombstone went starts above
  // it, so a device still holding the old row's version cannot write over
  // (or delete) the new one with it.
  userDashboardTabVersionFloors: defineTable({
    userId: v.string(),
    variant: v.string(),
    version: v.number(),
    updatedAt: v.number(),
  }).index("by_user_variant", ["userId", "variant"]),

  userPreferenceWriteRateLimits: defineTable({
    userId: v.string(),
    windowStart: v.number(),
    count: v.number(),
    updatedAt: v.number(),
  })
    .index("by_user_window", ["userId", "windowStart"])
    // Retention scan for `pruneStaleWriteRateLimits` (#6706). Expired-window
    // rows are garbage-collected off the write path, so the sweep needs a
    // cross-user range on age alone; without it the prune would be a full
    // table scan whose read set collides with every live counter.
    .index("by_windowStart", ["windowStart"]),

  notificationChannels: defineTable(
    v.union(
      v.object({
        userId: v.string(),
        channelType: v.literal("telegram"),
        chatId: v.string(),
        verified: v.boolean(),
        deliveryFailure: deliveryFailureValidator,
        deliveryAttempt: deliveryAttemptValidator,
        telegramOwnership: v.optional(v.literal("verified_callback")),
        linkedAt: v.number(),
      }),
      v.object({
        userId: v.string(),
        channelType: v.literal("slack"),
        webhookEnvelope: v.string(),
        verified: v.boolean(),
        deliveryFailure: deliveryFailureValidator,
        deliveryAttempt: deliveryAttemptValidator,
        linkedAt: v.number(),
        slackChannelName: v.optional(v.string()),
        slackTeamName: v.optional(v.string()),
        slackConfigurationUrl: v.optional(v.string()),
      }),
      v.object({
        userId: v.string(),
        channelType: v.literal("email"),
        email: v.string(),
        emailOwnership: v.optional(v.literal("verified_account")),
        verified: v.boolean(),
        deliveryFailure: deliveryFailureValidator,
        deliveryAttempt: deliveryAttemptValidator,
        linkedAt: v.number(),
      }),
      v.object({
        userId: v.string(),
        channelType: v.literal("discord"),
        webhookEnvelope: v.string(),
        verified: v.boolean(),
        deliveryFailure: deliveryFailureValidator,
        deliveryAttempt: deliveryAttemptValidator,
        linkedAt: v.number(),
        discordGuildId: v.optional(v.string()),
        discordChannelId: v.optional(v.string()),
      }),
      // Microsoft Teams (#9215): an encrypted Workflows webhook URL. The
      // gateway restricts the host to Microsoft's webhook domains before
      // encrypting; the relay re-checks at delivery.
      v.object({
        userId: v.string(),
        channelType: v.literal("teams"),
        webhookEnvelope: v.string(),
        verified: v.boolean(),
        deliveryFailure: deliveryFailureValidator,
        deliveryAttempt: deliveryAttemptValidator,
        linkedAt: v.number(),
      }),
      // Notion public OAuth channel: encrypted OAuth access/refresh tokens plus
      // the selected destination page or data source and write mode.
      v.object({
        userId: v.string(),
        channelType: v.literal("notion"),
        tokenEnvelope: v.string(),
        refreshTokenEnvelope: v.optional(v.string()),
        tokenExpiresAt: v.optional(v.number()),
        verified: v.boolean(),
        deliveryFailure: deliveryFailureValidator,
        deliveryAttempt: deliveryAttemptValidator,
        linkedAt: v.number(),
        notionWorkspaceName: v.optional(v.string()),
        notionWorkspaceId: v.optional(v.string()),
        notionBotId: v.optional(v.string()),
        notionTargetId: v.optional(v.string()),
        notionTargetType: v.optional(v.union(v.literal("page"), v.literal("data_source"))),
        notionTargetTitle: v.optional(v.string()),
        notionTitleProperty: v.optional(v.string()),
        notionWriteMode: v.optional(v.union(v.literal("create_page"), v.literal("update_latest_brief"))),
        notionLatestBriefPageId: v.optional(v.string()),
        notionTargetGeneration: v.optional(v.number()),
      }),
      v.object({
        userId: v.string(),
        channelType: v.literal("webhook"),
        webhookEnvelope: v.string(),
        verified: v.boolean(),
        deliveryFailure: deliveryFailureValidator,
        deliveryAttempt: deliveryAttemptValidator,
        linkedAt: v.number(),
        webhookLabel: v.optional(v.string()),
        webhookSecret: v.optional(v.string()),
      }),
      // Web Push (Phase 6). endpoint+p256dh+auth are the standard
      // PushSubscription identity triple — not secrets, just per-device
      // pairing material (they identify the browser's push endpoint at
      // Mozilla/Google/Apple). Stored plaintext to match the rest of
      // this table. userAgent is cosmetic: lets the settings UI show
      // "Chrome · MacOS" next to the Remove button so users can tell
      // which device a subscription belongs to.
      v.object({
        userId: v.string(),
        channelType: v.literal("web_push"),
        endpoint: v.string(),
        p256dh: v.string(),
        auth: v.string(),
        verified: v.boolean(),
        deliveryFailure: deliveryFailureValidator,
        deliveryAttempt: deliveryAttemptValidator,
        linkedAt: v.number(),
        userAgent: v.optional(v.string()),
      }),
    ),
  )
    .index("by_user", ["userId"])
    .index("by_user_channel", ["userId", "channelType"])
    .index("by_endpoint", ["endpoint"]),

  alertRules: defineTable({
    userId: v.string(),
    variant: v.string(),
    enabled: v.boolean(),
    eventTypes: v.array(v.string()),
    sensitivity: sensitivityValidator,
    channels: v.array(channelTypeValidator),
    updatedAt: v.number(),
    quietHoursEnabled: v.optional(v.boolean()),
    quietHoursStart: v.optional(v.number()),
    quietHoursEnd: v.optional(v.number()),
    quietHoursTimezone: v.optional(v.string()),
    quietHoursOverride: v.optional(quietHoursOverrideValidator),
    // Digest mode fields (absent = realtime, same as digestMode: "realtime")
    digestMode: v.optional(digestModeValidator),
    digestHour: v.optional(v.number()),       // 0-23 local hour for daily/twice_daily
    digestTimezone: v.optional(v.string()),   // IANA timezone, e.g. "America/New_York"
    aiDigestEnabled: v.optional(v.boolean()), // opt-in AI executive summary in digests (default true for new rules)
    // Optional country-scope (ISO-3166 alpha-2). Empty/absent → all countries (current behavior).
    countries: v.optional(v.array(v.string())),
    // Optional watchlist ticker-scope (#4922 U3, e.g. ["AAPL", "RELIANCE.NS"]).
    // Unlike `countries`, this is OPT-IN scoped: empty/absent → the rule
    // receives NO `watchlist_story_alert` events (the relay requires a
    // non-empty intersection with the story's tickers).
    tickers: v.optional(v.array(v.string())),
    // Optional chokepoint-scope for `chokepoint_disruption` (#9217), ids from
    // shared/chokepoint-alert-ids.js. The event itself is opt-in through
    // eventTypes; empty/absent here → every chokepoint.
    chokepoints: v.optional(v.array(v.string())),
    // Watched-site ids (shared/watched-sites.ts) for the opt-in watched-site
    // alerts. Empty/absent → none: the list is the user's own watch list.
    orbitalSites: v.optional(v.array(v.string())),
    // `intelligence_finding` (Intelligence findings) is opted into through eventTypes
    // alone and has no scope field: every correlation finding the server raises.
    // Opt-in `reservoir_level_alert` (Strategic Water Levels): the reservoirs the user
    // follows and when to alert on them, a level below a share of the reservoir's
    // measured range or a drop beyond its seasonal baseline. Empty/absent
    // reservoirs → none. Bounds in shared/alert-rule-shape.ts.
    reservoirAlert: v.optional(v.object({
      reservoirs: v.array(v.string()),
      belowPercent: v.optional(v.number()),
      seasonalDrop: v.optional(v.boolean()),
    })),
  })
    .index("by_user", ["userId"])
    .index("by_user_variant", ["userId", "variant"])
    .index("by_enabled", ["enabled"])
    .index("by_enabled_quietHoursEnabled_quietHoursOverride", ["enabled", "quietHoursEnabled", "quietHoursOverride"]),

  // ────────────────────────────────────────────────────────────────────────
  // Followed countries (watchlist primitive). See
  // docs/plans/2026-05-02-001-feat-followed-countries-watchlist-primitive-plan.md
  // (U12). One row per (userId, country) follow; uniqueness is enforced by
  // the `followCountry` mutation via the `by_user_country` index check, NOT
  // by Convex schema (Convex does not support unique constraints).
  //
  // `country` is a canonical ISO 3166-1 alpha-2 code (uppercase, e.g. "US",
  // "GB", "JP"). Validation against the canonical alpha-2 registry happens
  // at the mutation boundary (U13: `convex/lib/iso2.ts::isValidIso2`).
  // One row per alert rule the realtime scope migration (#10873) visited: the
  // rule's presence here is the one-time marker, so a re-run never re-scopes a
  // rule its owner has since set back to no countries. Also the outbox for the
  // one-time notice email (one email per user, however many variant rows).
  alertScopeNotices: defineTable({
    userId: v.string(),
    ruleId: v.id("alertRules"),
    variant: v.string(),
    // scoped: the user's followed countries were copied into the rule.
    // global_only: the user follows no country, so the rule was left empty
    // and receives global critical events only.
    outcome: v.union(v.literal("scoped"), v.literal("global_only")),
    countries: v.array(v.string()),
    createdAt: v.number(),
    emailStatus: apiPlanLimitEmailStatus,
    emailAttempts: v.optional(v.number()),
    emailedAt: v.optional(v.number()),
  })
    .index("by_rule", ["ruleId"])
    .index("by_user", ["userId"])
    .index("by_emailStatus", ["emailStatus"]),

  followedCountries: defineTable({
    userId: v.string(),
    country: v.string(),
    addedAt: v.number(),
    weeklyEmail: v.optional(v.object({
      dueAt: v.number(),
      timerId: v.id("_scheduled_functions"),
      delivery: v.optional(v.object({
        attempt: v.number(),
        periodEnd: v.number(),
        retryUntil: v.number(),
        sendJobId: v.id("_scheduled_functions"),
        payload: v.optional(weeklyCountryEmailPayloadValidator),
      })),
    })),
  })
    .index("by_user", ["userId"])
    .index("by_country", ["country"])
    .index("by_user_country", ["userId", "country"]),

  // Per-user followed horizontal intelligence beats (free = 1, Pro = all 6).
  // One row per account keeps cap enforcement atomic without extra lock tables.
  followedBeats: defineTable({
    userId: v.string(),
    beats: v.array(v.string()),
    updatedAt: v.number(),
  }).index("by_userId", ["userId"]),

  // Aggregate-counter table for `countFollowers`. One row per country, kept
  // in lockstep with `followedCountries` row inserts/deletes by the
  // followCountry/unfollowCountry/mergeAnonymousLocal mutations (atomic
  // patch within the same Convex mutation transaction). Lets the public
  // `countFollowers` query be O(1) instead of O(n) per call. The privacy
  // floor (`COUNTRY_COUNT_PRIVACY_FLOOR`) is applied at read time in the
  // query, not at write time — the row stores the true count.
  followedCountriesCounts: defineTable({
    country: v.string(),
    count: v.number(),
    updatedAt: v.number(),
  }).index("by_country", ["country"]),

  // Pre-seeded per-country lock table for aggregate counter writes.
  // The user shard lock only serializes mutations by user; first-ever
  // follows of the same country by different users need an existing
  // country-scoped document for Convex OCC to serialize the lazy
  // `followedCountriesCounts` row creation/update path. One row is seeded
  // for each valid ISO-2 code, and every counter +/- operation reads and
  // patches the row for that country in the same transaction.
  followedCountriesCountryLocks: defineTable({
    country: v.string(),
    lastTouchedAt: v.number(),
  }).index("by_country", ["country"]),

  // Per-user serialization document for the followed-countries watchlist.
  // EVERY mutation that mutates `followedCountries` for a user reads AND
  // writes this row, forcing Convex's per-document OCC to serialize
  // concurrent same-user mutations. Without this, two parallel
  // `followCountry` calls from the same user can both pass the cap check
  // (Convex OCC tracks reads at the document level, not at the index-range
  // level), both insert, and bypass the cap. The denormalized `count`
  // also lets the cap check be O(1) instead of O(n) — happy side effect.
  //
  // Invariant: `count` MUST equal the row count of `followedCountries`
  // for `userId`. The mutations are the only writers; tests assert this
  // parity after every operation. See plan U13 / Codex round-3 P0
  // (run 20260502-195816-dae403d7).
  //
  // KEY CAVEAT (Codex round-4 P0 v2): this row is created LAZILY on the
  // first mutation, so its OCC alone does NOT close a brand-new user's
  // race — two parallel first-ever mutations would both read empty and
  // both insert, producing duplicate meta rows. The fix is the pre-seeded
  // `followedCountriesShards` table below: every mutation reads + patches
  // the shard row at `userIdToShard(userId)` BEFORE this lazy-create can
  // happen, and Convex's OCC on the shard row serializes the two parallel
  // mutations so the second one observes the first's user-meta insert.
  followedCountriesUserMeta: defineTable({
    userId: v.string(),
    count: v.number(),
    updatedAt: v.number(),
  }).index("by_user", ["userId"]),

  // Pre-seeded sharded lock table for the followed-countries watchlist
  // (Codex round-4 P0 v2). One row per shard id `0..SHARD_COUNT-1`.
  // Mapped to via `convex/lib/shards.ts::userIdToShard(userId)`, a
  // deterministic non-cryptographic hash. Every mutation that touches
  // `followedCountries` for a user reads the shard row at the top of the
  // handler AND patches `lastTouchedAt` at the end — that read+write pair
  // is what triggers Convex's per-document OCC to serialize concurrent
  // same-user mutations. Because rows are pre-seeded (never lazily
  // created), there is no TOCTOU window: the loser of an OCC race retries
  // against the post-winner state, sees the user-meta row the winner
  // inserted, and proceeds correctly.
  //
  // SHARD_COUNT is fixed at deploy time. Re-seeding requires draining
  // in-flight mutations; do not change without an operator runbook.
  // Seeding is idempotent — `_seedShards` skips existing rows. A daily
  // cron + manual operator mutation guarantee the table stays seeded.
  followedCountriesShards: defineTable({
    shardId: v.number(),
    lastTouchedAt: v.number(),
  }).index("by_shard", ["shardId"]),

  telegramPairingTokens: defineTable({
    userId: v.string(),
    token: v.string(),
    expiresAt: v.number(),
    used: v.boolean(),
    variant: v.optional(v.string()),
    // Chat that sent `/start <token>` and was asked to confirm. The token
    // binds only when that same chat presses Confirm.
    pendingChatId: v.optional(v.string()),
    // Chat to which the confirmation prompt was confirmed delivered, so
    // duplicate `/start` webhooks skip re-prompting while failed Telegram
    // sends can still retry.
    promptSentChatId: v.optional(v.string()),
    // In-flight claim timestamp while a Telegram confirmation prompt is being
    // sent, preventing overlapping `/start` webhooks from sending two prompts.
    promptClaimedAt: v.optional(v.number()),
  })
    .index("by_token", ["token"])
    .index("by_expiresAt", ["expiresAt"])
    .index("by_user", ["userId"]),

  registrations: defineTable({
    email: v.string(),
    normalizedEmail: v.string(),
    registeredAt: v.number(),
    source: v.optional(v.string()),
    appVersion: v.optional(v.string()),
    referralCode: v.optional(v.string()),
    referredBy: v.optional(v.string()),
    referralCount: v.optional(v.number()),
    // Per-row stamp recording which PRO-launch broadcast wave a
    // registrant landed in (e.g. "canary-250", "wave-2", "wave-3").
    // Future wave-export actions filter on `proLaunchWave === undefined`
    // to pick only un-emailed registrants. Optional so existing rows
    // pass schema validation; the canary-250 backfill stamps the 244
    // contacts already emailed yesterday, future waves stamp themselves
    // at export time.
    proLaunchWave: v.optional(v.string()),
    proLaunchWaveAssignedAt: v.optional(v.number()),
    // Black Friday 2026 broadcast stamps (convex/broadcast/blackFriday.ts):
    // the wave label that put this contact in a Resend segment, one pair per
    // send. Separate from proLaunchWave so the campaigns never block each other.
    blackFridayLaunchWave: v.optional(v.string()),
    blackFridayLaunchWaveAssignedAt: v.optional(v.number()),
    blackFridayLastDayWave: v.optional(v.string()),
    blackFridayLastDayWaveAssignedAt: v.optional(v.number()),
  })
    .index("by_normalized_email", ["normalizedEmail"])
    .index("by_referral_code", ["referralCode"])
    // Index on the wave stamp so future picks can scan only-stamped
    // / only-unstamped efficiently without a full table scan against
    // tens of thousands of registrations.
    .index("by_proLaunchWave", ["proLaunchWave"]),

  // Singleton config for the cron-driven broadcast ramp runner. One
  // row, keyed by the literal string "current" so admin mutations
  // can target it without juggling Convex ids.
  //
  // The daily cron reads this row, checks the previous wave's
  // kill-gate metrics, and (if green) advances to the next tier in
  // `rampCurve`. Operator interventions (pause / resume / clear
  // kill-gate / abort) are admin mutations on this row.
  //
  // We DELIBERATELY don't auto-clear `killGateTripped` — once the
  // ramp halts itself, an operator must explicitly clear before the
  // next cron run resumes. Better one extra dashboard click than a
  // silent resumption after a real deliverability incident.
  broadcastRampConfig: defineTable({
    key: v.string(), // "current" for the PRO-launch ramp; a campaign id for campaign rows
    active: v.boolean(),
    // Wave sizes in order. e.g. [500, 1500, 5000, 15000, 25000].
    // Each cron tick advances `currentTier` by 1 and uses
    // `rampCurve[currentTier]` as the next wave's count.
    rampCurve: v.array(v.number()),
    // Index into rampCurve. -1 = not started; ramp ends when
    // currentTier === rampCurve.length - 1.
    currentTier: v.number(),
    // Naming prefix for waves; e.g. "wave" → "wave-2", "wave-3".
    // The number suffix is `currentTier + waveLabelOffset` so the
    // first auto-ramp wave can pick up where manual canary/wave-2
    // left off (default offset 3 means tier 0 → "wave-3").
    waveLabelPrefix: v.string(),
    waveLabelOffset: v.number(),
    // Kill thresholds. Defaults match metrics.ts: 4% bounce, 0.08%
    // complaint. Stored on the config so an operator can tighten
    // them without redeploying.
    bounceKillThreshold: v.number(),
    complaintKillThreshold: v.number(),
    // Kill-gate latch. Set to true by the cron when the prior
    // wave's stats trip a threshold. Cleared only by explicit
    // operator action.
    killGateTripped: v.boolean(),
    killGateReason: v.optional(v.string()),
    // Tracking the last successfully-sent wave so the next cron
    // tick can fetch its stats for the kill-gate check.
    lastWaveLabel: v.optional(v.string()),
    lastWaveBroadcastId: v.optional(v.string()),
    lastWaveSegmentId: v.optional(v.string()),
    lastWaveSentAt: v.optional(v.number()),
    lastWaveAssigned: v.optional(v.number()),
    // Status of the last cron run — distinct from the last wave.
    // `succeeded`        — wave sent cleanly
    // `kill-gate-tripped`— prior-wave check halted the ramp
    // `pool-drained`     — assignAndExportWave returned underfilled
    //                      with assigned < threshold
    // `partial-failure`  — wave action threw mid-flight; needs ops
    //                      intervention before next run
    // `awaiting-prior-stats` — prior wave hasn't accumulated enough
    //                      delivered events yet; cron will retry
    lastRunStatus: v.optional(v.string()),
    lastRunAt: v.optional(v.number()),
    lastRunError: v.optional(v.string()),
    // Lease for the in-flight cron run. Set atomically by `_claimTierForRun`
    // BEFORE the runner makes any external side effects (assignAndExportWave,
    // createProLaunchBroadcast, sendProLaunchBroadcast). Cleared by
    // `_recordWaveSent` (success), `_recordRunOutcome` (failure for the
    // owning runId), `recoverFromPartialFailure` (operator), or
    // `forceReleaseLease` (operator, last-resort). Two overlapping cron runs
    // both attempting `_claimTierForRun` will see a lease already held and
    // exit before any duplicate emails go out. There is NO automatic
    // staleness override — long-running side effects (large waves) must not
    // be racable just because they exceed an arbitrary clock; recovery from
    // a genuinely-stuck lease is operator-only via `forceReleaseLease`.
    pendingRunId: v.optional(v.string()),
    pendingRunStartedAt: v.optional(v.number()),
    // Per-step progress markers persisted by the in-flight run AFTER each
    // external action succeeds. Lets `recoverFromPartialFailure` recover
    // without operator-supplied metadata when the action dies between steps
    // (e.g. Convex action timeout, OOM) before the catch can record
    // partial-failure. Cleared on successful `_recordWaveSent` and on
    // `recoverFromPartialFailure` completion.
    pendingWaveLabel: v.optional(v.string()),
    pendingSegmentId: v.optional(v.string()),
    pendingAssigned: v.optional(v.number()),
    pendingExportAt: v.optional(v.number()),
    pendingBroadcastId: v.optional(v.string()),
    pendingBroadcastAt: v.optional(v.number()),
    // Locale filter switch — when true, pickWaveAction excludes
    // contacts whose `users.localePrimary` (or email-TLD heuristic
    // fallback) is non-English. Optional + missing-reads-as-false on
    // the config — existing ramp rows that pre-date this feature
    // continue with byte-identical behavior. Operator opts in via
    // `initRamp({excludeNonEnglish: true})`.
    excludeNonEnglish: v.optional(v.boolean()),
  }).index("by_key", ["key"]),

  // ────────────────────────────────────────────────────────────────────────
  // Plan 2026-04-29 (post-launch-stabilization PR 2): wave-loading state
  // machine. Replaces the monolithic `assignAndExportWave` action — which
  // hits the Convex 10-min runtime budget at ~1500 contacts — with a
  // multi-step pipeline (pick → push-batch×N → finalize) that fits within
  // budget at any wave size.
  //
  // `waveRuns` is the per-run state row. `wavePickedContacts` is the
  // per-contact state row that the push pipeline drains in batches.
  // Together they are the durable source of truth for an in-flight wave;
  // `broadcastRampConfig.lastWave*` is updated atomically by
  // `_finalizeWaveRun` only when the whole pipeline succeeds.
  //
  // See `convex/broadcast/waveRuns.ts` for the function-shape rules
  // (internalAction = external I/O, internalMutation = DB writes only)
  // and the lease/recovery semantics.
  // ────────────────────────────────────────────────────────────────────────
  waveRuns: defineTable({
    // Unique per pickWave call. Same string is set as
    // `broadcastRampConfig.pendingRunId` for lease coordination — the
    // existing rampRunner lease pattern. Cleared on `_finalizeWaveRun`
    // success or operator recovery (`discardWaveRun`).
    runId: v.string(),
    waveLabel: v.string(),
    segmentId: v.optional(v.string()),
    // Lifecycle:
    //   picking            → reservoir-sampling + creating segment + persisting picked rows
    //   segment-created    → ready for first pushBatchAction
    //   pushing            → at least one batch in flight; remaining `pending` rows
    //   broadcast-created  → all contacts pushed; broadcast object exists in Resend; send may have failed
    //   sent               → terminal success — broadcastRampConfig advanced atomically by _finalizeWaveRun
    //   failed             → terminal-by-failure; substatus carries reason and dictates which operator
    //                        recovery mutation applies (resumeStalledWaveRun, resumeFinalizeWaveRun,
    //                        markFinalizeRecovered, or discardWaveRun)
    status: v.union(
      v.literal("picking"),
      v.literal("segment-created"),
      v.literal("pushing"),
      v.literal("broadcast-created"),
      v.literal("sent"),
      v.literal("failed"),
    ),
    // Operator-supplied count from `pickWaveAction` args. May exceed pool —
    // the actual picked count is in `totalCount`, with `underfilled=true`.
    requestedCount: v.number(),
    // = picked.length after reservoir sampling. Finalization gates on
    // "zero `pending` rows for this runId", NOT on pushedCount === totalCount —
    // failed contacts are tolerated up to the 5% threshold after remote
    // unsubscribe rows are excluded.
    totalCount: v.number(),
    underfilled: v.boolean(),
    pushedCount: v.number(),
    failedCount: v.number(),
    // Optional so runs created before remote-unsubscribe handling retain a
    // zero count when they are read or resumed.
    suppressedCount: v.optional(v.number()),
    batchSize: v.number(),
    // Updated by every successful batch + by lease-revalidating recovery
    // mutations. Used (with createdAt/updatedAt fallback) by `runDailyRamp`'s
    // 15-min in-flight guard to distinguish "actively running" from "stalled
    // — needs operator intervention".
    lastBatchAt: v.optional(v.number()),
    broadcastId: v.optional(v.string()),
    // Discriminator for `failed` status. Drives operator recovery routing:
    //   'create-broadcast-failed'      → segment ready, no broadcast yet → resumeFinalizeWaveRun retries create
    //   'send-broadcast-failed'        → segment + broadcast ready, send failed → resumeFinalizeWaveRun({confirmedNotSent:true}) OR markFinalizeRecovered
    //   'discarded-by-operator'        → discardWaveRun ran; cleanup cron prunes the rows
    //   'batch-failure-rate-exceeded'  → push-side >5% failures → discardWaveRun (transient retry won't help)
    //   'empty-pool'                   → pickWave found zero unstamped registrations → terminal no-op
    //   'segment-create-failed'        → Resend createSegment failed → operator inspects + discards
    //   'persist-failed'               → mid-loop _persistPickedBatch failed → operator inspects + discards
    failureSubstatus: v.optional(v.string()),
    error: v.optional(v.string()),
    // Pool-filter audit fields (added 2026-05-10 alongside `users` table +
    // `excludeNonEnglish` flag). Populated by pickWaveAction's pool selection
    // step so any past wave's filter behavior is auditable from the
    // `waveRuns` row alone — no log archaeology required. Optional so
    // pre-existing rows pass schema validation.
    excludeNonEnglish: v.optional(v.boolean()),
    eligiblePoolCount: v.optional(v.number()),
    excludedCount: v.optional(v.number()),
    excludedLocaleCounts: v.optional(v.record(v.string(), v.number())),
    // Campaign runs (convex/broadcast/blackFriday.ts). Absent on PRO-launch
    // runs, which use the "current" ramp config and the proLaunchWave stamp.
    // `configKey` names the broadcastRampConfig row that holds this run's
    // lease, thresholds and kill gate.
    configKey: v.optional(v.string()),
    campaign: v.optional(
      v.object({
        id: v.string(),
        send: v.union(v.literal("launch"), v.literal("last-day")),
        version: v.string(),
        locale: v.string(),
        recipient: v.union(v.literal("account"), v.literal("waitlist")),
        // Stop after the Resend broadcast is created; an operator releases it.
        holdBeforeSend: v.boolean(),
      }),
    ),
    // Set when the operator releases a held campaign broadcast. Without it a
    // held run is never sent, whatever re-enters the finalize step.
    releaseRequestedAt: v.optional(v.number()),
    // When the Resend broadcast (draft) was created. Unlike updatedAt, no
    // recovery command moves it: the held-too-long check reads it.
    broadcastCreatedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_runId", ["runId"])
    .index("by_status", ["status"])
    .index("by_configKey", ["configKey"]),

  // Per-contact state row written by `_persistPickedBatch` during pick
  // and patched atomically by `_markContactPushed`, `_markContactFailed`,
  // or `_markContactSuppressed`
  // during push. The CAS guard on those mutations (no-op unless
  // status==='pending') makes them idempotent under overlapping
  // pushBatchAction invocations or operator-resume-while-original-still-running.
  //
  // Rows are NOT deleted synchronously on `discardWaveRun` — the daily
  // `cleanupDiscardedWavePickedContactsAction` cron prunes them in 500-row
  // batches to avoid hitting Convex's per-mutation write limits on bulk
  // deletion of up to 25k rows.
  wavePickedContacts: defineTable({
    runId: v.string(),
    normalizedEmail: v.string(),
    status: v.union(
      v.literal("pending"),
      v.literal("pushed"),
      v.literal("failed"),
      v.literal("suppressed"),
    ),
    pushedAt: v.optional(v.number()),
    failedAt: v.optional(v.number()),
    failedReason: v.optional(v.string()),
    suppressedAt: v.optional(v.number()),
  })
    .index("by_runId", ["runId"])
    .index("by_runId_status", ["runId", "status"]),

  // Phase 9 / Todo #223 — Clerk-user referral codes.
  // The `registrations.referralCode` column uses a 6-char hash of
  // the registering email; share-button codes are an 8-char HMAC
  // of the Clerk userId. Distinct spaces — this table resolves the
  // Clerk-code space back to a userId so the register mutation can
  // credit the right sharer when their code is used.
  userReferralCodes: defineTable({
    userId: v.string(),
    code: v.string(),
    createdAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_code", ["code"]),

  // Attribution rows written when a /pro?ref=<clerkCode> visitor
  // signs up for the waitlist. One row per (referrer, referee email)
  // pair. Kept separate from `registrations.referralCount` because
  // the referrer has no registrations row to increment.
  userReferralCredits: defineTable({
    referrerUserId: v.string(),
    refereeEmail: v.string(),
    createdAt: v.number(),
  })
    .index("by_referrer", ["referrerUserId"])
    .index("by_referrer_email", ["referrerUserId", "refereeEmail"])
    .index("by_refereeEmail", ["refereeEmail"]),

  contactMessages: defineTable({
    name: v.string(),
    email: v.string(),
    organization: v.optional(v.string()),
    phone: v.optional(v.string()),
    message: v.optional(v.string()),
    source: v.string(),
    receivedAt: v.number(),
    normalizedEmail: v.optional(v.string()),
  }).index("by_normalized_email_received", ["normalizedEmail", "receivedAt"]),

  counters: defineTable({
    name: v.string(),
    value: v.number(),
  }).index("by_name", ["name"]),

  // Agent feedback channel (#8721). One row per admitted report; grouping by
  // fingerprint is a read, never a write. Every text field is
  // attacker-controlled and already sanitized and redacted by the edge. See
  // docs/architecture/agent-feedback-threat-model.md before changing a field.
  agentFeedback: defineTable({
    kind: agentFeedbackKindValidator,
    surfaceType: v.union(v.literal("mcp_tool"), v.literal("rpc"), v.literal("other")),
    surfaceName: v.string(),
    // Text fields are optional because a `filed` row drops them (Decision 10).
    summary: v.optional(v.string()),
    expected: v.optional(v.string()),
    actual: v.optional(v.string()),
    requestId: v.optional(v.string()),
    clientName: v.optional(v.string()),
    redacted: v.boolean(),
    fingerprint: v.string(),
    retryKey: v.string(),
    reporterKey: v.string(),
    authKind: v.union(v.literal("anonymous"), v.literal("keyed")),
    principalId: v.optional(v.string()),
    ipHash: v.optional(v.string()),
    uaHash: v.optional(v.string()),
    status: agentFeedbackStatusValidator,
    issueNumber: v.optional(v.number()),
    duplicateOf: v.optional(v.id("agentFeedback")),
    dismissReason: v.optional(v.string()),
    receivedAt: v.number(),
    updatedAt: v.number(),
    // Security rows only. Scheduling and delivery are separate so a failed
    // send stays visible to the daily digest (Decisions 11 and 12).
    notifyScheduledAt: v.optional(v.number()),
    // Set once the owner has been told about the row: by a security notice or
    // digest, by the daily feedback digest, or by triage.
    notifiedAt: v.optional(v.number()),
  })
    .index("by_fingerprint_received", ["fingerprint", "receivedAt"])
    .index("by_status_received", ["status", "receivedAt"])
    .index("by_kind_received", ["kind", "receivedAt"])
    .index("by_retryKey_received", ["retryKey", "receivedAt"])
    .index("by_reporter_received", ["reporterKey", "receivedAt"])
    .index("by_principal", ["principalId"])
    .index("by_kind_notified_received", ["kind", "notifiedAt", "receivedAt"])
    // Daily feedback digest: unannounced `received` rows, oldest first across
    // every kind, so no terminal row enters the scan and no kind starves.
    .index("by_status_notified_received", ["status", "notifiedAt", "receivedAt"]),

  // --- Payment tables (Dodo Payments integration) ---

  subscriptions: defineTable({
    userId: v.string(),
    dodoSubscriptionId: v.string(),
    dodoProductId: v.string(),
    planKey: v.string(),
    status: subscriptionStatus,
    currentPeriodStart: v.number(),
    currentPeriodEnd: v.number(),
    cancelledAt: v.optional(v.number()),
    // Epoch ms when a portal cancel was first seen on an active row
    // (`cancel_at_next_billing_date`). Only the confirmation email's episode
    // key; whether a cancel is scheduled is read from rawPayload by
    // `isCancellationScheduled`.
    cancelScheduledAt: v.optional(v.number()),
    // Stable first-class projection of `rawPayload.customer.customer_id`
    // (the Dodo customer this sub was paid as). Optional because
    // `DodoSubscriptionData.customer` is itself optional and lifecycle
    // event payloads (`subscription.renewed`, `.on_hold`, `.cancelled`,
    // `.plan_changed`, `.expired`) sometimes arrive without it — a
    // blind `rawPayload: data` patch would otherwise wipe the value.
    // Webhook handlers write this field with `data.customer?.customer_id
    // ?? existing.dodoCustomerId` (see `mergeDodoCustomerId` in
    // `subscriptionHelpers.ts`) so it survives lifecycle patches.
    //
    // Manage Billing prefers this column when populated — see
    // `payments/billing:getDodoCustomerIdForUserPortal`, which is a
    // 3-tier resolver (this column → `rawPayload.customer.customer_id`
    // → `customers.dodoCustomerId` for the same userId). Pre-PR rows
    // may still rely on tiers 2-3 until
    // `backfillSubscriptionDodoCustomerId` lands their values here.
    dodoCustomerId: v.optional(v.string()),
    // MCP paid-funnel upgrade attribution (#6716). Stamped from checkout
    // metadata.wm_attribution on first subscription.active only.
    attributionSource: v.optional(v.string()),
    // Epoch ms of the event that opened the CURRENT on_hold episode.
    // Set by handleSubscriptionOnHold only on the active→on_hold
    // transition (webhook replays while already on_hold keep the
    // original anchor), and used as the dunning episode key (#4932):
    // day-3/day-7 reminders compute their age from it, and the
    // dunningEmails ledger scopes idempotency to it so a NEW payment
    // failure months later starts a fresh email sequence. Optional —
    // rows that entered on_hold before this field existed fall back
    // to `updatedAt` in the dunning scan.
    onHoldAt: v.optional(v.number()),
    // End of paid access for a failed renewal (`accessEndAt` in
    // payments/subscriptionHelpers.ts). Stamped only on the transition INTO
    // on_hold, and only when no succeeded charge covers the current period;
    // cleared on every return to active; kept through cancelled. Unset means
    // access runs to currentPeriodEnd, which is also how holds that began
    // before this field existed keep the access they were promised.
    accessEndsAt: v.optional(v.number()),
    rawPayload: v.any(),
    updatedAt: v.number(),
    // OCC serialization timestamp patched by Business seat mutations so even
    // a brand-new subscription's first concurrent invite burst collides on an
    // always-existing document rather than lazily inserted lock rows.
    seatLockTouchedAt: v.optional(v.number()),
    // Renewal-reconciliation bookkeeping (see
    // `payments/billing:reconcileMissedDodoRenewals`). Orthogonal to
    // `updatedAt` — these are NEVER bumped on a webhook state change, only
    // when the reconciliation cron attempts (and fails/skips) a row. Used to
    // back off permanently-failing rows (e.g. test-mode-era subs that 404
    // against the live Dodo client) so they stop starving the batch's scan
    // slots. Cleared on a successful reconcile AND on a webhook that renews the
    // sub (so a new stale episode starts from a clean slate).
    lastReconcileAttemptAt: v.optional(v.number()),
    reconcileFailureCount: v.optional(v.number()),
    // Count of CONSECUTIVE definitive Dodo 404s (reset by any non-404 reconcile
    // outcome). Distinct from `reconcileFailureCount` (which counts all failure
    // kinds for backoff) so the terminal "subscription deleted in Dodo"
    // downgrade requires repeated 404s specifically, not just any prior failure.
    reconcileNotFoundCount: v.optional(v.number()),
    // Request-path renewal verification (#4770). The state + attempt timestamp
    // form a durable lease/cooldown shared by every Convex action instance, so
    // concurrent premium requests cannot fan out into duplicate Dodo lookups.
    // Kept separate from the daily reconciler's backoff fields above so a cron
    // failure does not suppress the bounded customer-facing rescue attempt —
    // and vice versa: on-demand attempts advance/reset only the shared
    // consecutive-404 streak (reconcileNotFoundCount — provider evidence
    // counts from either path); the backoff pair (reconcileFailureCount /
    // lastReconcileAttemptAt) is cron-only, so request-path failures cannot
    // defer the nightly safety net (see markDodoReconcileAttempt `source`).
    renewalVerificationState: v.optional(v.union(
      v.literal("pending"),
      v.literal("failed"),
      v.literal("lapsed"),
    )),
    renewalVerificationAttemptAt: v.optional(v.number()),
    // Billing address the user set through payments/billing:updateBillingEmail,
    // as Dodo reported it back, with the time of that read. Lifecycle
    // webhooks replace rawPayload, so a delayed event generated before the
    // repair would restore the bounced address; resolveBillingRecipient
    // prefers this while observedAt is newer than updatedAt.
    billingEmailOverride: v.optional(v.object({
      email: v.string(),
      observedAt: v.number(),
      // "repair" when a typo repair wrote it; absent or "settings" is the
      // user's own choice and is never overwritten by a repair.
      source: v.optional(v.union(v.literal("settings"), v.literal("repair"))),
    })),
  })
    .index("by_userId", ["userId"])
    .index("by_userId_status_currentPeriodEnd", ["userId", "status", "currentPeriodEnd"])
    .index("by_dodoSubscriptionId", ["dodoSubscriptionId"])
    .index("by_dodoProductId", ["dodoProductId"])
    .index("by_dodoCustomerId", ["dodoCustomerId"])
    // Dunning scan (#4932): on_hold is a small TRANSIENT set (tens of rows),
    // safe to collect() daily.
    .index("by_status", ["status"])
    // Winback scan (#4932): cancelled is an ACCUMULATING terminal status —
    // it grows with lifetime churn, so a bare by_status collect() would
    // eventually hit Convex's per-transaction read cap and kill the whole
    // daily scan (PR #4935 review finding 2). This compound index lets the
    // scan range-read only a bounded window. Keyed on currentPeriodEnd
    // (ACCESS end), not cancelledAt: an annual subscriber who cancels
    // months before expiry would otherwise be paid-through during the
    // post-cancel window and outside it once access actually ends — never
    // winback-eligible (review round 2, finding 3). The winback email says
    // "your access ended ~a month ago", so access end is the right clock.
    .index("by_status_currentPeriodEnd", ["status", "currentPeriodEnd"])
    // Cancellation-confirm retry (#7314, PR #7328): still-covering cancelled
    // rows can sit in by_status_currentPeriodEnd for a full annual period.
    // Keying this index on cancelledAt lets the daily scan range-read only
    // the three-day retry cohort instead of every paid-through cancellation.
    // Rows without cancelledAt are omitted (optional field) — the scan
    // already skips those as having no stable episode key.
    .index("by_status_cancelledAt", ["status", "cancelledAt"])
    // Same three-day confirmation retry cohort for portal-scheduled cancels,
    // which stay `active` until period end.
    .index("by_status_cancelScheduledAt", ["status", "cancelScheduledAt"]),

  // What happened in a Pro-activation session, one row per subscription per
  // cohort (see `cohort` below).
  //
  // For the markerless retro cohort the row is ALSO a cross-device
  // single-presentation lease: a short pending claim closes concurrent mount
  // races without permanently suppressing onboarding when a browser crashes
  // before rendering the flow. The day-0 cohort has no lease — its fire-once
  // is the browser-local checkout marker — so its row is purely the outcome
  // record.
  //
  // The outcome buckets mirror ActivationStepOutcome
  // (pro-activation-state.ts). They are updated as the subscriber acts so a
  // tab close cannot erase engagement, then frozen when `exitedAt` is set.
  // `outcomeRevision` rejects late/out-of-order best-effort writes.
  proActivationPresentations: defineTable({
    userId: v.string(),
    subscriptionId: v.id("subscriptions"),
    // Which activation cohort this row records (#5621). ABSENT is the
    // markerless retro backfill — the only cohort that existed before, so
    // every pre-#5621 row reads correctly with no backfill, and the lease
    // lookups keep matching them by querying `cohort: undefined`.
    // "day0" is the post-checkout welcome session. The two are SEPARATE rows
    // for one subscription on purpose: day-0 carries no lease (its fire-once
    // is the browser-local checkout marker), so a day-0 row must never occupy
    // the retro claim slot or set the `presentedAt` gate that suppresses a
    // later legitimate backfill for a subscriber whose day-0 writes all
    // failed (#5600).
    cohort: v.optional(v.literal("day0")),
    claimNonce: v.string(),
    claimedAt: v.number(),
    // Day-0 only: client-generated session start used with claimNonce as a
    // total ownership order. Optional so rows written before the ordered
    // takeover contract deploy without a backfill.
    sessionStartedAt: v.optional(v.number()),
    // Day-0 only: nonces whose start arrived past the future-skew allowance.
    // They stay unordered for the life of the row, so a later replay whose
    // start has entered the window cannot attach an order or take the row.
    unorderedClaimNonces: v.optional(v.array(v.string())),
    presentedAt: v.optional(v.number()),
    // Set when a presentation is confirmed by an outcome-aware client. This
    // excludes rows created before #5582 without losing post-deploy sessions
    // that abandon the flow before their first progress snapshot.
    outcomeTrackingVersion: v.optional(v.literal(1)),
    confirmedSteps: v.optional(v.array(proActivationStepIdValidator)),
    skippedSteps: v.optional(v.array(proActivationStepIdValidator)),
    // Browser-refused steps (#5617). A separate bucket rather than a marker on
    // `skippedSteps` so rows written before it existed stay valid and every
    // existing consumer of the original three keeps its exact meaning.
    //
    // ROLLBACK: once any row has this field populated, deleting this line fails
    // the Convex deploy — schema validation rejects a stored field the
    // validator does not declare. To revert, revert the WRITE path (the client
    // and the mutation arg) and leave this field in place; drop it only after
    // the surviving rows have aged out.
    blockedSteps: v.optional(v.array(proActivationStepIdValidator)),
    failedSteps: v.optional(v.array(proActivationStepIdValidator)),
    outcomeRevision: v.optional(v.number()),
    outcomeUpdatedAt: v.optional(v.number()),
    exitedAt: v.optional(v.number()),
  })
    // Cohort is part of the key so each lookup names the row it means. A
    // prefix query on `subscriptionId` alone still reads BOTH cohorts (used
    // by subscription deletion); every lease/outcome lookup pins the second
    // component so it can never cross cohorts.
    .index("by_subscription_cohort", ["subscriptionId", "cohort"]),

  // Dunning/winback send ledger (#4932): one row per email step actually
  // delivered for a given subscription episode. `episodeAt` is the on_hold
  // anchor (dunning steps) or `cancelledAt` (winback), so a later, separate
  // payment-failure episode legitimately re-sends the sequence while webhook
  // replays and overlapping cron ticks stay idempotent. Growth is bounded by
  // real billing events (≤4 rows per episode), so no prune cron is needed.
  // Last payments/billing:updateBillingEmail attempt per user. Every attempt
  // calls Dodo on the shared API key, so one row per user carries the cooldown.
  billingEmailUpdateAttempts: defineTable({
    userId: v.string(),
    attemptedAt: v.number(),
    // Set while a Settings billing-email save is talking to Dodo, cleared when
    // it ends. A typo repair never starts while it is in the future; it
    // expires so a crashed save cannot block repairs for good.
    settingsSaveUntil: v.optional(v.number()),
    // The same for a typo repair writing to Dodo: a Settings save is refused
    // while it is in the future.
    typoRepairUntil: v.optional(v.number()),
  }).index("by_userId", ["userId"]),

  // One row per pass reminder sent, so a reminder booked again for the same
  // end (a partial refund, a redelivered webhook) after Resend's 24-hour
  // idempotency window does not mail the buyer twice.
  passReminderSends: defineTable({
    userId: v.string(),
    accessUntil: v.number(),
    sentAt: v.number(),
  }).index("by_userId_accessUntil", ["userId", "accessUntil"]),

  dunningEmails: defineTable({
    dodoSubscriptionId: v.string(),
    step: v.union(
      v.literal("dunning_day0"),
      v.literal("dunning_day3"),
      v.literal("dunning_day6"),
      v.literal("dunning_day7"),
      v.literal("dunning_day10"),
      v.literal("dunning_day14"),
      v.literal("dunning_day18"),
      v.literal("dunning_day21"),
      v.literal("dunning_day25"),
      v.literal("winback_day30"),
      // Paid-through cancellation confirmation (#7314). Shares this ledger
      // with winback because both are keyed on the same cancellation episode
      // (`subscriptions.cancelledAt`) — distinct `step` values keep their
      // one-shot guarantees independent under `by_sub_step_episode`.
      v.literal("cancellation_confirm"),
    ),
    episodeAt: v.number(),
    email: v.string(),
    sentAt: v.number(),
  }).index("by_sub_step_episode", ["dodoSubscriptionId", "step", "episodeAt"]),

  // Pending dunning/winback email payloads persisted before sending so retries
  // (after a crash or across UTC midnight / Clerk lookup blips) replay the exact
  // same body and recipients under the same Resend Idempotency-Key. Cleared
  // atomically when `recordDunningStepSent` commits.
  dunningEmailPayloads: defineTable({
    userId: v.string(),
    dodoSubscriptionId: v.string(),
    step: v.union(
      v.literal("dunning_day0"),
      v.literal("dunning_day3"),
      v.literal("dunning_day6"),
      v.literal("dunning_day7"),
      v.literal("dunning_day10"),
      v.literal("dunning_day14"),
      v.literal("dunning_day18"),
      v.literal("dunning_day21"),
      v.literal("dunning_day25"),
      v.literal("winback_day30"),
      v.literal("cancellation_confirm"),
    ),
    episodeAt: v.number(),
    idempotencyKey: v.string(),
    to: v.string(),
    cc: v.optional(v.array(v.string())),
    from: v.optional(v.string()),
    replyTo: v.optional(v.string()),
    subject: v.string(),
    html: v.string(),
    headers: v.optional(v.record(v.string(), v.string())),
    purpose: v.union(v.literal("transactional"), v.literal("marketing")),
    generation: v.number(),
    createdAt: v.number(),
    lastAttemptAt: v.number(),
  })
    .index("by_sub_step_episode", ["dodoSubscriptionId", "step", "episodeAt"])
    .index("by_userId", ["userId"])
    .index("by_lastAttemptAt", ["lastAttemptAt"]),

  entitlements: defineTable({
    userId: v.string(),
    planKey: v.string(),
    features: entitlementFeaturesValidator,
    validUntil: v.number(),
    // Other paid sources the user holds beside `planKey` (e.g. Pro Business
    // next to an API plan), each with the end of the access it grants. The
    // read path adds the features of those still live
    // (convex/lib/entitlements.ts mergeEntitlementFeatures); `features` above
    // stays the `planKey` plan's own.
    addonPlans: v.optional(v.array(v.object({ planKey: v.string(), validUntil: v.number() }))),
    // Optional complimentary-entitlement floor. When set and in the future,
    // subscription.expired events skip the normal downgrade-to-free so
    // goodwill credits outlive Dodo subscription cancellations.
    compUntil: v.optional(v.number()),
    // Independent goodwill source; never derive this from a paid effective plan.
    // Legacy rows without it require an audited source before migration.
    compPlanKey: v.optional(v.string()),
    // Pending recompute at `validUntil` when another source outlives the
    // winning one. Stored so repeat recomputes reuse one job instead of
    // scheduling a duplicate per webhook.
    coverageRecheckJobId: v.optional(v.id("_scheduled_functions")),
    updatedAt: v.number(),
  })
    .index("by_userId", ["userId"])
    .index("by_validUntil", ["validUntil"]),

  // Customer AI routing restriction (contractual, e.g. "Anthropic only").
  // Kept out of `entitlements.features` on purpose: billing webhooks rewrite
  // that object, and a compliance control must not ride on it. When a row
  // exists, the edge uses `allowedProviders` as the whole LLM provider chain
  // for this user's own input (server/_shared/ai-routing-policy.ts).
  aiRoutingPolicies: defineTable({
    userId: v.string(),
    allowedProviders: v.array(v.string()),
    reason: v.string(),
    updatedAt: v.number(),
  }).index("by_userId", ["userId"]),

  // Enterprise contract accounts (convex/enterpriseAccounts.ts). One row per
  // contract customer: its members share one request pool and one AI token
  // allowance. Not keyed to a Dodo subscription; an operator creates and edits
  // it. "Ended" is derived (contractEnd <= now), never stored.
  enterpriseAccounts: defineTable({
    name: v.string(),
    contractStart: v.number(),
    contractEnd: v.number(),
    dailyRequestAllowance: v.number(),
    perMinuteBurst: v.number(),
    monthlyInputTokens: v.number(),
    monthlyOutputTokens: v.number(),
    overagePerThousandRequestsUsd: v.number(),
    overagePerMillionInputTokensUsd: v.number(),
    overagePerMillionOutputTokensUsd: v.number(),
    breakerMultiple: v.number(),
    seatCap: v.number(),
    // AI routing policy every active member inherits (and keeps after the
    // contract ends, until removed). Same provider names as aiRoutingPolicies.
    allowedProviders: v.array(v.string()),
    // Pending recomputes at contractStart / contractEnd, replaced on edit.
    contractStartJobId: v.optional(v.id("_scheduled_functions")),
    contractEndJobId: v.optional(v.id("_scheduled_functions")),
    // Enterprise Managed Auth (convex/enterpriseSeats.ts): set while the admin
    // has it turned on. Claude-issued assertions from the account's trusted
    // issuers (enterpriseEmaIssuers) sign members in only while this is set.
    emaEnabledAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index("by_name", ["name"]),

  // Trusted Claude issuer URLs for Enterprise Managed Auth, one row per
  // (account, issuer). `issuer` is the exact canonical URL
  // (shared/ema-issuer.js). Several accounts may register one issuer;
  // `aud_tenant` picks between them. `tenantlessSignInAt` records the first
  // sign-in this row served without `aud_tenant`, which keeps tenant-less
  // assertions resolving here after another account registers the issuer.
  enterpriseEmaIssuers: defineTable({
    accountId: v.id("enterpriseAccounts"),
    issuer: v.string(),
    createdAt: v.number(),
    tenantlessSignInAt: v.optional(v.number()),
  })
    .index("by_issuer", ["issuer"])
    .index("by_accountId", ["accountId"]),

  // Membership of an enterprise account. `userId` is optional because a
  // pending email invite has no account yet; `email` is stored lowercased.
  // Active rows and unexpired pending rows count against the seat cap. A
  // pending row past `inviteExpiresAt` frees its seat. Removed rows stay as
  // history. A membership row, not a comp grant, is the entitlement source.
  enterpriseMembers: defineTable({
    accountId: v.id("enterpriseAccounts"),
    userId: v.optional(v.string()),
    email: v.optional(v.string()),
    status: v.union(v.literal("active"), v.literal("pending"), v.literal("removed")),
    role: v.union(v.literal("admin"), v.literal("member")),
    invitedAt: v.optional(v.number()),
    // Set on admin email invites (convex/enterpriseSeats.ts); the emailed
    // token expires at the same time.
    inviteExpiresAt: v.optional(v.number()),
    // Set when the invite email could not be sent (no mail key, suppressed
    // recipient, or a send error); the admin sees it on the roster.
    inviteEmailFailedAt: v.optional(v.number()),
    joinedAt: v.optional(v.number()),
    removedAt: v.optional(v.number()),
    updatedAt: v.number(),
  })
    .index("by_accountId", ["accountId"])
    .index("by_userId", ["userId"])
    .index("by_email", ["email"])
    .index("by_status", ["status"]),

  // Per-account serialization row for the seat cap, mirroring
  // businessSeatLocks: every mutation that changes an account's seats reads
  // AND writes this row so concurrent adds cannot both pass the cap check.
  enterpriseAccountLocks: defineTable({
    accountId: v.id("enterpriseAccounts"),
    lastTouchedAt: v.number(),
  }).index("by_accountId", ["accountId"]),

  apiUsageRollups: defineTable({
    userId: v.string(),
    planKey: v.string(),
    dimension: apiPlanLimitDimension,
    windowKey: v.string(),
    windowStart: v.number(),
    windowEnd: v.number(),
    limit: v.union(v.number(), v.null()),
    usage: v.number(),
    usageRatio: v.union(v.number(), v.null()),
    source: v.string(),
    sourceFreshAt: v.number(),
    computedAt: v.number(),
  })
    .index("by_user_window", ["userId", "windowKey"])
    .index("by_window_dimension", ["windowKey", "dimension"])
    // Age-ordered for the retention prune cron (burst mints one rollup per
    // user per hourly scan, so this table grows without bound otherwise).
    .index("by_computedAt", ["computedAt"]),

  apiPlanLimitNotices: defineTable({
    userId: v.string(),
    planKey: v.string(),
    dimension: apiPlanLimitDimension,
    state: apiPlanLimitNoticeState,
    windowKey: v.string(),
    usage: v.number(),
    limit: v.union(v.number(), v.null()),
    usageRatio: v.union(v.number(), v.null()),
    current: v.boolean(),
    firstSeenAt: v.number(),
    lastSeenAt: v.number(),
    lastEmailedAt: v.optional(v.number()),
    acknowledgedAt: v.optional(v.number()),
    emailStatus: apiPlanLimitEmailStatus,
    // Number of delivery attempts that ended in `failed`. Bounds retries so a
    // permanently undeliverable recipient stops being re-sent on every scan.
    emailAttempts: v.optional(v.number()),
    upgradeTargetPlanKey: v.optional(v.string()),
    ctaKind: apiPlanLimitCtaKind,
    blockedReason: v.optional(v.string()),
  })
    .index("by_notice_dedupe", ["userId", "planKey", "dimension", "state", "windowKey"])
    // `current` first so listEmailDue can exclude superseded rows in the index
    // (not a post-take filter) -- a dead-pending backlog can't starve live due notices.
    .index("by_email_due", ["current", "emailStatus", "lastSeenAt"])
    // Only-`current` scans (readiness gate + stale-notice recovery sweep) query
    // through this index instead of collecting the whole (ever-growing) table.
    .index("by_current", ["current", "lastSeenAt"])
    // Per-user live-notice lookups (supersede loop, recovery clear, Settings
    // list) query this instead of scanning all per-(user,state) history and
    // filtering `current` in memory -- bounds the hot path to live rows.
    .index("by_user_dimension_current", ["userId", "dimension", "current"]),

  // Subscription cleanup must not erase customer-wide invoice ownership.
  // Rows are retained after deletion and move with a verified anonymous claim.
  deletedSubscriptionCustomers: defineTable({
    userId: v.string(),
    dodoCustomerId: v.string(),
  })
    .index("by_customer_user", ["dodoCustomerId", "userId"])
    .index("by_userId", ["userId"]),

  customers: defineTable({
    userId: v.string(),
    dodoCustomerId: v.optional(v.string()),
    email: v.string(),
    // Lowercased + trimmed mirror of `email`. Required for O(1) joins from
    // `registrations`/`emailSuppressions` (both keyed on `normalizedEmail`)
    // when building broadcast audiences — without this, dedup is a full
    // table scan and paid users can leak into "buy PRO!" sends.
    // Optional so existing rows pass schema validation; backfilled via
    // `npx convex run payments/backfillCustomerNormalizedEmail:backfill`.
    normalizedEmail: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_userId", ["userId"])
    .index("by_dodoCustomerId", ["dodoCustomerId"])
    .index("by_normalized_email", ["normalizedEmail"]),

  // Canonical per-Clerk-user record. Populated on first authenticated session
  // by client → `users:ensureRecord` (see convex/users.ts), and server-side at
  // checkout start by `users:recordTermsAcceptance` — which INSERTS when no row
  // exists, because a /pro buyer may never have run ensureRecord (pro-test has
  // no Convex client). Distinct from
  // `customers` (which is paid-only, populated by Dodo subscription webhook):
  // `users` covers EVERY Clerk-authenticated user, free or paid. Holds
  // operational properties used for product personalization and broadcast
  // audience filtering — locale, timezone, country, first/last seen.
  //
  // ⚠️ Authority of `country`: client-reported (derived from a `cf-ipcountry`
  // cookie or similar). NOT authoritative. Do NOT use for compliance, geo-
  // gating, or anything where a malicious client could spoof a different
  // country to gain or evade something. Server-side derivation (Vercel edge
  // wrapper reading `cf-ipcountry` from the actual request headers) is a
  // future v2 concern; v1 just stores what the client passes for analytics
  // use only.
  users: defineTable({
    userId: v.string(), // Clerk userId; primary identifier
    email: v.optional(v.string()), // Server-derived from ctx.auth.getUserIdentity()
    normalizedEmail: v.optional(v.string()), // Lowercased mirror of email; joined against registrations
    localeTag: v.optional(v.string()), // Full BCP 47 tag (e.g. "zh-CN", "en-US"); kept for future analytics
    localePrimary: v.optional(v.string()), // Lowercased primary subtag (e.g. "zh", "en"); broadcast filter target
    // Explicit Settings → Language choice (wm-locale-explicit). Absent = never chosen.
    uiLanguage: v.optional(v.string()),
    // Notification-settings override for the brief. Absent = follow uiLanguage.
    briefLanguage: v.optional(v.string()),
    timezone: v.optional(v.string()), // IANA zone (e.g. "Asia/Shanghai")
    country: v.optional(v.string()), // ISO 3166-1 alpha-2; CLIENT-REPORTED — see warning above
    // Clerk account creation. Browser and checkout writes only establish first contact.
    // Rollback: keep this optional field after the first write, even if reverting the digest.
    clerkCreatedAt: v.optional(v.number()),
    firstSeenAt: v.number(),
    lastSeenAt: v.number(),
    // When `email` was last written from the Clerk identity. Unlike
    // lastSeenAt, settings writes never move it, so it dates the address
    // (#6335 freshness rule). Absent on rows written before it existed.
    emailSeenAt: v.optional(v.number()),
    // Terms-of-service assent (#6976). Written at the two moments the user is
    // actually shown the documents: account creation, and checkout start (the
    // assent line sits immediately above every CTA). Both write the version
    // read from `shared/legal.ts` server-side, so no client can record a
    // version that was never in effect, and every recorded version resolves to
    // an archived snapshot under docs/legal/.
    //
    // OPTIONAL, and deliberately not backfilled: users who predate #6976 were
    // never shown an assent surface, and claiming otherwise would be worse than
    // an empty column. They fill in on their next checkout.
    termsAcceptedAt: v.optional(v.number()),
    termsVersion: v.optional(v.string()), // ISO date, e.g. "2026-08-20"
    // Set once, never overwritten (#6983). `termsAcceptedAt` moves to the
    // newest acceptance, so without this the date of the acceptance that
    // actually formed the agreement is destroyed by the first version bump —
    // and it cannot be reconstructed afterwards. The bump in #6983
    // (2026-07-27 → 2026-08-20) is the first one that would have done it.
    termsFirstAcceptedAt: v.optional(v.number()),
    // Sign-up source. Written once, on insert, from the browser's first-touch
    // inbound agent link (`?ref=agent-claude`). `signupRef` is the normalized
    // ref; `signupSource` is its bucket from shared/agent-client-source.js
    // (claude, chatgpt, cursor, gemini, grok-bot, other). CLIENT-REPORTED and
    // for counting only. Absent means no agent link was seen, not "organic".
    // OPTIONAL and not backfilled.
    signupRef: v.optional(v.string()),
    signupSource: v.optional(v.string()),
    // Allowlisted Clerk signup context, client-reported for counts only.
    signupIntent: v.optional(v.string()),
    // Black Friday 2026 broadcast stamps (convex/broadcast/blackFriday.ts):
    // the wave label that put this contact in a Resend segment, one pair per
    // send. Separate from proLaunchWave so the campaigns never block each other.
    blackFridayLaunchWave: v.optional(v.string()),
    blackFridayLaunchWaveAssignedAt: v.optional(v.number()),
    discoveryDropOptOut: v.optional(v.boolean()),
    alertsEmailOptOut: v.optional(v.boolean()),
    blackFridayLastDayWave: v.optional(v.string()),
    blackFridayLastDayWaveAssignedAt: v.optional(v.number()),
    // About-you answers (what the account uses WorldMonitor for, personal or
    // work, who pays, role, and an optional free-text alternative). Option ids
    // come from shared/audience-profile.ts; `convex/audienceProfile.ts` is the
    // only writer. Lives on this row so account deletion erases it with the
    // row. `write*` fields are the per-user write limit, not answers.
    aboutYou: v.optional(
      v.object({
        version: v.number(),
        primaryUse: v.optional(v.string()),
        usageContext: v.optional(v.string()),
        payer: v.optional(v.string()),
        role: v.optional(v.string()),
        alternative: v.optional(v.string()),
        firstAnsweredAt: v.optional(v.number()),
        updatedAt: v.optional(v.number()),
        answerSurface: v.optional(v.string()),
        skippedAt: v.optional(v.number()),
        skipSurface: v.optional(v.string()),
        returnShownAt: v.optional(v.number()),
        writeWindowStart: v.optional(v.number()),
        writeCount: v.optional(v.number()),
      }),
    ),
  })
    .index("by_userId", ["userId"])
    .index("by_normalizedEmail", ["normalizedEmail"])
    .index("by_localePrimary", ["localePrimary"])
    // New accounts per window, for the sign-up collapse alarm (#11546).
    .index("by_firstSeenAt", ["firstSeenAt"]),

  // One row per account that has explicitly started the 7-day Pro digest trial (#11548).
  // Immutable once inserted so each account gets at most one trial ever, and stored
  // separately from `users` to avoid OCC contention on the hot user document.
  digestTrials: defineTable({
    userId: v.string(),
    startedAt: v.number(),
    endsAt: v.number(),
    source: v.union(
      v.literal("d0"),
      v.literal("s0"),
      v.literal("s1"),
      v.literal("settings"),
      v.literal("soft_wall"),
    ),
    provisionedRuleId: v.optional(v.id("alertRules")),
    // Set when the trial switched an existing "full" rule to the daily digest:
    // the rule's own delivery fields before the switch, written back at
    // `endsAt` by `digestTrials.restoreRuleAfterTrial`, so a real-time rule
    // does not stay a digest that a free account can no longer receive.
    // `trialChannels` is what the trial wrote, so a user edit is detected.
    restoreRule: v.optional(v.object({
      digestMode: v.optional(digestModeValidator),
      enabled: v.boolean(),
      aiDigestEnabled: v.optional(v.boolean()),
      channels: v.array(channelTypeValidator),
      trialChannels: v.array(channelTypeValidator),
      // Set only when enabling a paused rule trimmed its scope to the free
      // account-wide cap; restored at expiry if still what the trial wrote.
      countries: v.optional(v.array(v.string())),
      trialCountries: v.optional(v.array(v.string())),
    })),
    // When `restoreRuleAfterTrial` ran (whether or not it changed the rule).
    restoredAt: v.optional(v.number()),
  })
    .index("by_userId", ["userId"])
    .index("by_startedAt", ["startedAt"])
    .index("by_endsAt", ["endsAt"]),

  // One row per newly signed-up post-launch account enrolled in the signup
  // lifecycle experiment (#11549). Separate from `users` to avoid OCC on the
  // hot user document. Cohort assignment persists durably for day 8-30 return
  // readouts (80% treatment, 20% holdout).
  lifecycleEnrollments: defineTable({
    userId: v.string(),
    cohort: v.union(v.literal("treatment"), v.literal("holdout")),
    enrolledAt: v.number(),
    emailVerifiedAt: v.optional(v.number()),
    verifiedEmail: v.optional(v.string()),
    d0ShownAt: v.optional(v.number()),
    d0DismissedAt: v.optional(v.number()),
    d0Action: v.optional(
      v.union(
        v.literal("trial_started"),
        v.literal("country_followed"),
        v.literal("beat_followed"),
        v.literal("dismissed"),
      ),
    ),
  })
    .index("by_userId", ["userId"])
    .index("by_cohort_enrolledAt", ["cohort", "enrolledAt"]),

  // One-shot send ledger per (userId, stage) for S0-S4 lifecycle emails (#11549).
  // Mirrors checkoutRecoveryEmails: `claimed` reserves the send atomically and
  // holds the immutable retry payload until Resend accepts (`sent`) or the
  // claim ends (`skipped` / `abandoned`), when `payload` is cleared.
  lifecycleEmails: defineTable({
    userId: v.string(),
    stage: v.union(
      v.literal("s0"),
      v.literal("s1"),
      v.literal("s2"),
      v.literal("s3"),
      v.literal("s4"),
    ),
    status: v.union(
      v.literal("held"),
      v.literal("claimed"),
      v.literal("sent"),
      v.literal("skipped"),
      v.literal("abandoned"),
    ),
    claimedAt: v.number(),
    expiresAt: v.optional(v.number()),
    attemptAt: v.optional(v.number()),
    nextAttemptAt: v.optional(v.number()),
    sentAt: v.optional(v.number()),
    skippedReason: v.optional(v.string()),
    idempotencyKey: v.optional(v.string()),
    offersTrial: v.optional(v.boolean()),
    s1Experiment: v.optional(v.object({
      startMs: v.number(),
      assignedAt: v.number(),
      arm: v.union(
        v.literal("followerSilent"), v.literal("followerSample"),
        v.literal("standard"), v.literal("sample"),
      ),
    })),
    payload: v.optional(
      v.object({
        to: v.string(),
        subject: v.string(),
        html: v.string(),
        text: v.string(),
        unsubscribeUrl: v.union(v.string(), v.null()),
      }),
    ),
  })
    .index("by_userId_stage", ["userId", "stage"])
    .index("by_s1_run", ["s1Experiment.startMs", "s1Experiment.assignedAt"])
    .index("by_status_s1_assigned", ["status", "s1Experiment.assignedAt"])
    .index("by_userId_sentAt", ["userId", "sentAt"])
    .index("by_status_claimedAt", ["status", "claimedAt"])
    .index("by_status_nextAttemptAt", ["status", "nextAttemptAt"]),

  // One row per ISO week (e.g. `2026-W50`) for weekly signup-lifecycle
  // experiment readout emails (#11549). Stores the exact first rendered payload
  // so retries within Resend's 24h idempotency window replay byte-identical
  // requests, and once sent skips duplicates for the rest of the ISO week.
  lifecycleReadoutRuns: defineTable({
    weekKey: v.string(),
    status: v.union(v.literal("pending"), v.literal("sent"), v.literal("abandoned")),
    claimedAt: v.number(),
    sentAt: v.optional(v.number()),
    resendId: v.optional(v.string()),
    retryCount: v.optional(v.number()),
    nextRetryAt: v.optional(v.number()),
    payload: v.optional(
      v.object({
        to: v.string(),
        subject: v.string(),
        html: v.string(),
        text: v.string(),
      }),
    ),
  }).index("by_weekKey", ["weekKey"]),

  // Generic ledger for all experiment/acceptance readouts, daily digests
  // (experimentId = "__digest__"), and immediate red-event alerts
  // (experimentId = "__alert__/<specId>"). Adding a new spec needs no schema
  // or cron edits.
  readoutRuns: defineTable(readoutRunFields)
    .index("by_experiment_period", ["experimentId", "period"])
    .index("by_period", ["period"])
    .index("by_experiment_evaluatedAt", ["experimentId", "evaluatedAt"])
    .index("by_experiment_blobsPrunedAt_evaluatedAt", [
      "experimentId",
      "blobsPrunedAt",
      "evaluatedAt",
    ]),

  // Append-only zero-PII audit log for authenticated owner-only internal MCP
  // tool calls (`POST /api/internal/mcp`). Stores only allowlisted arg names
  // and keyed SHA-256 prefixes for any userId/email/query; pruned after 90d.
  internalMcpAuditLogs: defineTable({
    calledAt: v.number(),
    tool: v.string(),
    outcome: v.union(
      v.literal("ok"),
      v.literal("invalid_args"),
      v.literal("error"),
      v.literal("rate_limited"),
    ),
    durationMs: v.number(),
    requestId: v.string(),
    safeArgs: v.optional(v.record(v.string(), v.string())),
    errorCode: v.optional(v.string()),
  }).index("by_calledAt", ["calledAt"]),

  // One row: the sign-up collapse alarm's episode state (convex/signupHealth.ts).
  // Written only after the alert email is sent, so a failed send retries.
  signupAlertState: defineTable({
    key: v.literal("global"),
    ...signupAlertEpisodeFields,
    lastCheckedAt: v.number(),
    lastCurrent: v.number(),
    lastBaseline: v.number(),
    // The email decided but not yet confirmed sent, with its Idempotency-Key
    // and the episode state it applies once confirmed.
    pendingNotice: v.optional(signupPendingNoticeValidator),
  }).index("by_key", ["key"]),

  // Durable DSAR tombstone for a Clerk subject. Personal Convex rows are
  // deleted or anonymized by `convex/accountDeletion`; Company Monitoring
  // still uses `markOwnerDeleted` / `advanceAccountPurge` for its own fence.
  // `verifiedEmail` is captured for waitlist/contact deletes and cleared
  // when status becomes complete so the tombstone is not a second email index.
  accountDeletions: defineTable({
    userId: v.string(),
    userIdHash: v.string(),
    source: v.union(
      v.literal("self"),
      v.literal("support"),
      v.literal("clerk_webhook"),
    ),
    status: v.union(
      v.literal("pending"),
      v.literal("complete"),
      v.literal("failed"),
    ),
    step: v.union(
      v.literal("follows"),
      v.literal("personal"),
      v.literal("grants"),
      v.literal("anonymize"),
      v.literal("email_keyed"),
      v.literal("external"),
      v.literal("complete"),
    ),
    personalTableIndex: v.optional(v.number()),
    verifiedEmail: v.optional(v.string()),
    dodoSubscriptionIds: v.optional(v.array(v.string())),
    subscriptionDocIds: v.optional(v.array(v.id("subscriptions"))),
    cancelledDodoSubscriptionIds: v.optional(v.array(v.string())),
    keyHashes: v.optional(v.array(v.string())),
    embedKeyHashes: v.optional(v.array(v.string())),
    mcpTokenIds: v.optional(v.array(v.string())),
    redisClearedAt: v.optional(v.number()),
    clerkDeletedAt: v.optional(v.number()),
    // Resend contact for the verified account email deleted (#12311). Absent
    // when the deletion had no verified address (webhook path).
    resendContactDeletedAt: v.optional(v.number()),
    fenceAppliedAt: v.optional(v.number()),
    // Set when the email-keyed step ran with no verified proof of the account
    // email — the webhook path never has one, because Clerk deleted the user
    // before we were told. Waitlist, contact-form and invitee-email-keyed rows
    // are then left alone rather than matched on a cached address we cannot
    // trust. Recorded so the gap is visible and repairable instead of silent;
    // `accountDeletion/batches:completeEmailKeyedErasure` clears it.
    emailKeyedSkipped: v.optional(v.boolean()),
    batchBroadcastChunkScrubStatus: v.optional(
      v.union(v.literal("pending"), v.literal("failed"), v.literal("done")),
    ),
    batchBroadcastChunkScrubCursor: v.optional(v.string()),
    externalAttempts: v.optional(v.number()),
    // Consecutive failures of the Convex-side batch stepper. A write conflict
    // on a globally shared aggregate row is routine, so a batch failure is
    // retried a bounded number of times before the row goes terminal.
    // Reset whenever a batch commits progress.
    batchAttempts: v.optional(v.number()),
    lastError: v.optional(v.string()),
    startedAt: v.number(),
    updatedAt: v.number(),
    completedAt: v.optional(v.number()),
  })
    .index("by_userId", ["userId"])
    .index("by_userIdHash", ["userIdHash"])
    .index("by_verifiedEmail", ["verifiedEmail"])
    .index("by_status_updatedAt", ["status", "updatedAt"]),

  // Ephemeral queue holding normalized emails for scheduled Resend contact
  // deletes (waitlist erasure and broadcast-race compensation) so plaintext
  // addresses do not sit in Convex's 7-day `_scheduled_functions` log (#12311).
  // Each row is deleted immediately once `deleteResendContactForErasure` succeeds.
  pendingResendContactDeletes: defineTable({
    normalizedEmail: v.string(),
    source: v.string(),
    createdAt: v.number(),
  }),

  webhookEvents: defineTable({
    webhookId: v.string(),
    eventType: v.string(),
    rawPayload: v.any(),
    processedAt: v.number(),
    status: v.literal("processed"),
  })
    .index("by_webhookId", ["webhookId"])
    .index("by_eventType", ["eventType"]),

  // Durable dead-letter records for Dodo events that fail processing. Keep
  // this projection intentionally payload-free: operators need stable Dodo
  // identifiers and shape metadata to repair a subscription/payment, not a
  // second copy of customer data or webhook secrets.
  paymentWebhookFailures: defineTable({
    webhookId: v.string(),
    eventType: v.string(),
    dodoSubscriptionId: v.optional(v.string()),
    dodoPaymentId: v.optional(v.string()),
    dodoCustomerId: v.optional(v.string()),
    errorKind: v.string(),
    errorMessage: v.string(),
    dataKeys: v.array(v.string()),
    eventTimestamp: v.number(),
    receivedAt: v.number(),
    lastSeenAt: v.number(),
    attemptCount: v.number(),
    unresolved: v.boolean(),
    resolvedAt: v.optional(v.number()),
    resolvedBy: v.optional(v.string()),
    resolutionNote: v.optional(v.string()),
  })
    .index("by_webhookId", ["webhookId"])
    .index("by_unresolved_lastSeenAt", ["unresolved", "lastSeenAt"])
    .index("by_dodoSubscriptionId", ["dodoSubscriptionId"])
    .index("by_dodoPaymentId", ["dodoPaymentId"]),

  // Bounded aggregate used for the Sentry/ops signal. Keeping it separate
  // from the dead-letter rows avoids collecting an incident-sized table from
  // every retry just to report queue counts. The pre-seeded global document
  // also serializes failure-row inserts and lifecycle transitions; see
  // `payments/webhookMutations:_seedFailureSummary` and the Convex deploy
  // workflow. It must not be lazily created in the failure mutation because
  // an empty index range does not serialize concurrent first inserts.
  paymentWebhookFailureSummary: defineTable({
    key: v.literal("global"),
    unresolvedCount: v.number(),
    lastSignatureFailureReportedAt: v.optional(v.number()),
    eventTypes: v.array(
      v.object({
        eventType: v.string(),
        count: v.number(),
      }),
    ),
    updatedAt: v.number(),
  }).index("by_key", ["key"]),

  // Dodo events we received and authenticated but could not attribute to a
  // user: no signed checkout metadata and no `customers` row. The canonical
  // source is a Dodo *payment link* / dashboard-created subscription, which
  // carries `metadata: {}` because only our own checkout attaches the signed
  // `wm_user_id`.
  //
  // These are NOT `paymentWebhookFailures`. That table means "processing broke,
  // Dodo should retry"; retrying this never helps, because the identity lookup
  // is deterministic — all 8 attempts fail identically (2026-08-03). This table
  // means "received intact, needs a human to say who it belongs to", and the
  // webhook acknowledges 200 once the row is durably committed.
  unattributedPaymentEvents: defineTable({
    webhookId: v.string(),
    eventType: v.string(),
    // Did money actually move? Drives alert severity and whether we owe the
    // buyer fulfillment. An abandoned 3DS attempt is a sales signal; a settled
    // charge with nobody attached is a paid customer holding no access.
    charged: v.boolean(),
    dodoCustomerId: v.optional(v.string()),
    dodoPaymentId: v.optional(v.string()),
    dodoSubscriptionId: v.optional(v.string()),
    dodoProductId: v.optional(v.string()),
    // Contact details come straight from the Dodo payload — they are how an
    // operator finds the human to talk to, and the only identity signal we have.
    customerEmail: v.optional(v.string()),
    customerName: v.optional(v.string()),
    amount: v.optional(v.number()),
    currency: v.optional(v.string()),
    errorCode: v.optional(v.string()),
    errorMessage: v.optional(v.string()),
    rawPayload: v.any(),
    eventTimestamp: v.number(),
    receivedAt: v.number(),
    lastSeenAt: v.number(),
    occurrences: v.number(),
    notifiedAt: v.optional(v.number()),
    resolved: v.boolean(),
    resolvedUserId: v.optional(v.string()),
    resolvedAt: v.optional(v.number()),
    resolutionNote: v.optional(v.string()),
  })
    .index("by_webhookId", ["webhookId"])
    .index("by_resolved_lastSeenAt", ["resolved", "lastSeenAt"])
    // Powers the per-customer notification throttle: a card-testing burst must
    // not turn into one admin email per attempt.
    .index("by_dodoCustomerId_lastSeenAt", ["dodoCustomerId", "lastSeenAt"])
    .index("by_dodoSubscriptionId", ["dodoSubscriptionId"]),

  paymentEvents: defineTable({
    userId: v.string(),
    dodoPaymentId: v.string(),
    type: v.union(v.literal("charge"), v.literal("refund")),
    amount: v.number(),
    currency: v.string(),
    status: paymentEventStatus,
    dodoSubscriptionId: v.optional(v.string()),
    // Plan key (e.g. "pro_monthly") threaded through the checkout-session
    // metadata bridge (metadata.wm_plan_key) so a pending 3DS payment row can be
    // resolved to its PRODUCT_CATALOG tierGroup for the duplicate-payment guard
    // (#4438). Optional: legacy rows and sessions created before the bridge
    // shipped simply have none (the guard fails open for those — see #4438 plan).
    planKey: v.optional(v.string()),
    // The Dodo customer the payment was charged to. A pass sale writes no
    // customers row, so this column is the only indexed record that a
    // pass-only buyer owns their Dodo customer; the portal's shared-customer
    // guard reads it. Optional: rows written before the column shipped carry
    // the id only in rawPayload until backfillPaymentEventDodoCustomerId runs.
    dodoCustomerId: v.optional(v.string()),
    rawPayload: v.any(),
    occurredAt: v.number(),
  })
    .index("by_userId", ["userId"])
    .index("by_dodoPaymentId", ["dodoPaymentId"])
    .index("by_dodoCustomerId", ["dodoCustomerId"])
    .index("by_occurredAt", ["occurredAt"])
    // Time-bounded read for the duplicate-payment guard (#4438): it only needs
    // recent rows (within the staleness window), so it queries this index with a
    // range on occurredAt instead of collecting the user's whole (unbounded,
    // rawPayload-carrying) payment history — keeps the guard fail-open.
    .index("by_userId_occurredAt", ["userId", "occurredAt"])
    // Pass coverage (passCandidatesAt) reads only a user's pass charges, never
    // their whole payment history.
    .index("by_userId_planKey", ["userId", "planKey"]),

  paymentReconciliationAttempts: defineTable({
    dodoPaymentId: v.string(),
    userId: v.string(),
    planKey: v.optional(v.string()),
    action: v.union(
      v.literal("terminal_reconciled"),
      v.literal("customer_notified"),
      v.literal("ops_notified"),
    ),
    observedStatus: v.string(),
    pendingOccurredAt: v.number(),
    reconciledAt: v.number(),
  })
    .index("by_dodoPaymentId", ["dodoPaymentId"])
    .index("by_user_result_pending", ["userId", "action", "observedStatus", "pendingOccurredAt"])
    .index("by_reconciledAt", ["reconciledAt"]),

  // One reusable admission counter per account, independent of provider alarms.
  checkoutAdmissions: defineTable({
    userId: v.string(),
    windowStart: v.number(),
    count: v.number(),
  }).index("by_user", ["userId"]),

  // Per-account fixed window for the Pro → Pro Business upgrade action. The
  // /pro edge route has its own Redis limit; the dashboard calls the Convex
  // action directly, so this row is the limit both paths share.
  proBusinessUpgradeAdmissions: defineTable({
    userId: v.string(),
    windowStart: v.number(),
    count: v.number(),
  }).index("by_user", ["userId"]),

  // One row per checkout that exhausted the #6027 provider-429 retry ladder
  // and returned a terminal CHECKOUT_RATE_LIMITED to the buyer (#6698). This
  // is the rate signal the alarm in `payments/checkoutRateLimitAlarm.ts`
  // measures; the browser-side Sentry event is corroboration, not the source,
  // because it is ad-blockable and fires at level `info`.
  //
  // Deliberately payload-free and self-pruning: each insert deletes a bounded
  // batch of rows older than CHECKOUT_RATE_LIMIT_EVENT_RETENTION_MS, so a
  // storm drains over the inserts that follow it rather than accumulating for
  // the lifetime of the deployment. Rows left behind when 429s stop entirely
  // are inert — every count is window-relative, so a stale row can never
  // inflate a verdict.
  checkoutRateLimitEvents: defineTable({
    userId: v.string(),
    productId: v.string(),
    occurredAt: v.number(),
    // Stamped on the row whose insert crossed a threshold and emitted the ops
    // signal. This doubles as the alert cooldown clock, which is why the alarm
    // needs no pre-seeded singleton document — there is no state row whose
    // absence could silently disarm it.
    alertedAt: v.optional(v.number()),
  }).index("by_occurredAt", ["occurredAt"]),

  // Terminal session-creation timeouts, kept separate from the 429 alarm.
  checkoutTimeoutEvents: defineTable({
    userId: v.string(),
    productId: v.string(),
    occurredAt: v.number(),
  }).index("by_occurredAt", ["occurredAt"]),

  // Dodo checkout sessions handed to buyers: the funnel step between Umami
  // `checkout-start` and a Dodo payment attempt. See payments/checkoutSessionLog.ts.
  checkoutSessionEvents: defineTable({
    userId: v.string(),
    productId: v.string(),
    // Dodo session id; joins to a payment's `checkout_session_id`.
    sessionId: v.optional(v.string()),
    // Monotonic evidence from a matching payment webhook. Missing means unknown.
    paymentObserved: v.optional(v.union(v.literal("attempt"), v.literal("succeeded"))),
    checkoutChannel: v.optional(v.string()),
    attributionSource: v.optional(v.string()),
    welcomeExperiment: v.optional(welcomeExperiment),
    authExperiment: v.optional(authExperiment),
    anonymous: v.boolean(),
    occurredAt: v.number(),
  })
    .index("by_occurredAt", ["occurredAt"])
    .index("by_user", ["userId"])
    .index("by_user_occurredAt", ["userId", "occurredAt"])
    .index("by_sessionId", ["sessionId"]),

  // Checkout recovery send ledger (#4815): one row per recovery email for one
  // unfinished-checkout episode. `episodeAt` is the first checkout session of
  // the episode. The scan inserts the row as `claimed` before it schedules
  // the send, so overlapping ticks cannot schedule a second one. The send
  // stores the email on the claim, posts it, and marks the row `sent`, which
  // clears the stored email; a claim whose email is no longer wanted is
  // deleted. An unsettled claim is sent again from what is stored. See
  // payments/checkoutRecoveryEmails.ts.
  checkoutRecoveryEmails: defineTable({
    userId: v.string(),
    step: v.union(v.literal("d1"), v.literal("d2")),
    episodeAt: v.number(),
    // The Dodo product the email's button opens.
    productId: v.string(),
    // held: due, waiting on something temporary. claimed: send scheduled.
    // sent: Resend accepted it. abandoned: will never be sent, kept for the cap.
    status: v.union(v.literal("held"), v.literal("claimed"), v.literal("sent"), v.literal("abandoned")),
    // When the row was claimed, or first held.
    claimedAt: v.number(),
    // Held rows only: when the step's send window closes.
    expiresAt: v.optional(v.number()),
    // When the send was last scheduled. Absent on rows from before it existed.
    attemptAt: v.optional(v.number()),
    // The exact email, kept from the first attempt until Resend accepts it,
    // so every retry under the idempotency key is the same request.
    payload: v.optional(
      v.object({
        to: v.string(),
        subject: v.string(),
        html: v.string(),
        text: v.string(),
        unsubscribeUrl: v.union(v.string(), v.null()),
        // Variant frozen with the stored email so retry logs match what went out.
        authFailure: v.optional(v.boolean()),
        // No longer written or read. The owner notice that used them was
        // removed; they stay optional so a claim stored while it existed
        // still validates. Before dropping them, confirm no `claimed` row
        // still carries a `payload`: sending or abandoning a claim clears
        // it, but abandoning runs in capped batches on the 15-minute scan,
        // so elapsed time alone is not proof.
        planName: v.optional(v.string()),
        price: v.optional(v.string()),
        ctaUrl: v.optional(v.string()),
      }),
    ),
    sentAt: v.optional(v.number()),
  })
    .index("by_user_episode", ["userId", "episodeAt"])
    // D2 is due a day after D1 was sent; a claim that never sent has no sentAt.
    .index("by_step_sentAt", ["step", "sentAt"])
    // The scan's read of rows still in flight (held, claimed), oldest first.
    .index("by_status_claimedAt", ["status", "claimedAt"]),

  productPlans: defineTable({
    dodoProductId: v.string(),
    planKey: v.string(),
    displayName: v.string(),
    isActive: v.boolean(),
  })
    .index("by_dodoProductId", ["dodoProductId"])
    .index("by_planKey", ["planKey"]),

  // Company Monitoring's account root. Imports are replayed from company-row
  // idempotency fields, and purge progress lives on this root. Provider tables
  // below remain account-prefixed so destructive purge never scans globally.
  companyMonitoringAccounts: defineTable({
    logicalAccountId: v.string(),
    ownerUserId: v.optional(v.string()),
    ownerFenceHash: v.string(),
    lifecycle: v.union(
      v.literal("entitled"),
      v.literal("entitlement_lapsed"),
      v.literal("denied"),
    ),
    terminalReason: v.optional(v.union(v.literal("owner_deleted"), v.literal("account_deleted"))),
    entitlementDigest: v.optional(v.string()),
    lifecycleSequence: v.number(),
    companyCount: v.optional(v.number()),
    companyLimit: v.optional(v.number()),
    snapshotGeneration: v.optional(v.number()),
    purgeGeneration: v.number(),
    purgePhase: v.union(
      v.literal("none"),
      v.literal("pending"),
      v.literal("scan"),
      v.literal("companies"),
      v.literal("finalizing"),
      v.literal("complete"),
    ),
    destructivePurgeStarted: v.boolean(),
    pendingReactivation: v.boolean(),
    // Legacy accounts remain unstamped until every company page has had its
    // customer claim policy and current-name alias repaired. Provider rollout
    // gates fail closed on a missing or older version.
    claimPolicyVersion: v.optional(v.number()),
    // Durable orchestration cursors. Claims always begin from these indexed
    // account fields and read only a fixed page; work/company tables are never
    // scanned globally to discover due customer work.
    nextExaScanDueAt: v.optional(v.number()),
    nextXScanDueAt: v.optional(v.number()),
    purgeAfter: v.optional(v.number()),
    purgeCursor: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_logicalAccountId", ["logicalAccountId"])
    .index("by_ownerUserId", ["ownerUserId"])
    .index("by_ownerFenceHash", ["ownerFenceHash"])
    .index("by_purgePhase_updatedAt", ["purgePhase", "updatedAt"])
    // Consumer: accounts.reconcileAccountEntitlements. Entitlement writes no
    // longer push lapses (#6256), so the reconciler pulls them by scanning
    // entitled roots oldest-first.
    .index("by_lifecycle_updatedAt", ["lifecycle", "updatedAt"])
    .index("by_lifecycle_nextExaScanDueAt", ["lifecycle", "nextExaScanDueAt"])
    .index("by_lifecycle_nextXScanDueAt", ["lifecycle", "nextXScanDueAt"]),

  companyMonitoringCompanies: defineTable({
    ownerAccountId: v.string(),
    companyId: v.string(),
    name: v.optional(v.string()),
    sortName: v.optional(v.string()),
    domicileCountry: v.optional(v.union(v.literal("US"), v.literal("GB"))),
    customerReference: v.optional(v.string()),
    lifecycle: v.union(v.literal("active"), v.literal("paused"), v.literal("removed")),
    coverageState: v.optional(v.union(v.literal("awaiting_first_scan"), v.literal("identity_unresolved"))),
    observationState: v.optional(v.literal("unknown")),
    // Any new deletion tombstone advances this version and makes downstream
    // derived state stale until the later recomputation slice consumes it.
    evidenceRevision: v.optional(v.number()),
    recomputeRequiredAt: v.optional(v.number()),
    snapshotGeneration: v.number(),
    directRequestId: v.optional(v.string()),
    directFingerprint: v.optional(v.string()),
    clientImportId: v.optional(v.string()),
    importOrdinal: v.optional(v.number()),
    importFingerprint: v.optional(v.string()),
    purgeGeneration: v.number(),
    purgePhase: v.union(
      v.literal("none"),
      v.literal("scan"),
      v.literal("evidence"),
      v.literal("candidates"),
      v.literal("payload"),
      v.literal("complete"),
    ),
    removedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_account_companyId", ["ownerAccountId", "companyId"])
    .index("by_account_lifecycle_sortName", ["ownerAccountId", "lifecycle", "sortName"])
    .index("by_account_customerReference_lifecycle", ["ownerAccountId", "customerReference", "lifecycle"])
    .index("by_account_directRequestId", ["ownerAccountId", "directRequestId"])
    .index("by_account_import_tuple", ["ownerAccountId", "clientImportId", "importOrdinal"]),

  companyMonitoringClaims: defineTable({
    ownerAccountId: v.string(),
    companyId: v.string(),
    claimId: v.string(),
    type: v.union(
      v.literal("alias"),
      v.literal("domain"),
      v.literal("legal_identifier"),
      v.literal("x_account_id"),
      v.literal("x_handle"),
      v.literal("location"),
      v.literal("customer_reference"),
    ),
    value: v.string(),
    provenance: v.union(v.literal("customer"), v.literal("independent_provider")),
    trustState: v.union(
      v.literal("unverified"),
      v.literal("verified"),
      v.literal("expired"),
      v.literal("rejected"),
    ),
    allowedUses: v.optional(v.array(v.union(
      v.literal("discovery"),
      v.literal("attribution"),
      v.literal("primary_evidence"),
    ))),
    expiresAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_account_company", ["ownerAccountId", "companyId"]),

  // One current official-X authority decision per company. The immutable
  // account ID is the binding key; handles are current display/routing data.
  // Claim IDs retain the exact independently verified domain evidence and
  // customer handle claim used for each decision.
  companyMonitoringXIdentities: defineTable({
    ownerAccountId: v.string(),
    companyId: v.string(),
    domainClaimId: v.string(),
    xHandleClaimId: v.string(),
    officialDomain: v.string(),
    officialPageUrl: v.string(),
    accountId: v.string(),
    currentHandle: v.string(),
    profileName: v.string(),
    domicileCountry: v.union(v.literal("US"), v.literal("GB")),
    authorityRole: companyMonitoringXAuthorityRoleValidator,
    state: v.union(v.literal("authoritative"), v.literal("demoted")),
    demotionReason: v.optional(companyMonitoringXDemotionReasonValidator),
    badgeVerified: v.boolean(),
    allowedUses: v.array(companyMonitoringXAllowedUseValidator),
    evidenceHash: v.string(),
    checkedAt: v.number(),
    expiresAt: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_account_company", ["ownerAccountId", "companyId"])
    .index("by_account_accountId", ["ownerAccountId", "accountId"])
    .index("by_account_currentHandle", ["ownerAccountId", "currentHandle"]),

  // Compliance-aware recent posts. Deleted content remains as a tombstone;
  // protected/withheld content retains only permitted metadata.
  companyMonitoringXEvidence: defineTable({
    ownerAccountId: v.string(),
    companyId: v.string(),
    postId: v.string(),
    authorAccountId: v.string(),
    currentHandle: v.string(),
    createdAt: v.number(),
    observedAt: v.number(),
    contentState: companyMonitoringXContentStateValidator,
    storageState: companyMonitoringXStorageStateValidator,
    text: v.optional(v.string()),
    editHistoryPostIds: v.array(v.string()),
    withheldCountryCodes: v.optional(v.array(v.string())),
    evidenceRevision: v.number(),
    lastReconciledAt: v.optional(v.number()),
    firstSeenAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_account_company", ["ownerAccountId", "companyId"])
    .index("by_account_company_observedAt", ["ownerAccountId", "companyId", "observedAt"])
    .index("by_account_company_contentState_lastReconciledAt", [
      "ownerAccountId",
      "companyId",
      "contentState",
      "lastReconciledAt",
    ])
    .index("by_account_postId", ["ownerAccountId", "postId"])
    .index("by_account_company_postId", ["ownerAccountId", "companyId", "postId"]),

  // Every X edit-history ID resolves to one canonical evidence row. This
  // keeps later compliance events for any edit sibling from leaving another
  // version active after a deletion.
  companyMonitoringXPostAliases: defineTable({
    ownerAccountId: v.string(),
    companyId: v.string(),
    postId: v.string(),
    canonicalPostId: v.string(),
    authorAccountId: v.string(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_account_postId", ["ownerAccountId", "postId"])
    .index("by_account_company", ["ownerAccountId", "companyId"]),

  // Provider locators are copied into account + company rows. No unscoped
  // locator or fingerprint index exists, so identical provider results in two
  // portfolios remain separate customer evidence.
  companyMonitoringEvidence: defineTable({
    ownerAccountId: v.string(),
    companyId: v.string(),
    evidenceId: v.string(),
    provider: companyMonitoringEvidenceProviderValidator,
    providerLocator: v.string(),
    queryVersion: v.optional(v.string()),
    providerLocatorHash: v.string(),
    providerOrigin: v.string(),
    providerOriginFingerprint: v.string(),
    contentFingerprint: v.string(),
    evidenceFingerprint: v.string(),
    occurrenceDedupeKey: v.string(),
    matchedClaimIds: v.array(v.string()),
    sourceAuthority: companyMonitoringEvidenceAuthorityValidator,
    independence: companyMonitoringEvidenceIndependenceValidator,
    state: companyMonitoringEvidenceStateValidator,
    url: v.optional(v.string()),
    title: v.optional(v.string()),
    text: v.optional(v.string()),
    author: v.optional(v.string()),
    authorAccountId: v.optional(v.string()),
    publishedAt: v.number(),
    observedAt: v.number(),
    expiresAt: v.optional(v.number()),
    firstSeenAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_account_company", ["ownerAccountId", "companyId"])
    .index("by_account_company_locator", [
      "ownerAccountId",
      "companyId",
      "provider",
      "providerLocatorHash",
    ])
    .index("by_account_company_fingerprint", [
      "ownerAccountId",
      "companyId",
      "evidenceFingerprint",
    ])
    .index("by_account_company_occurrence", [
      "ownerAccountId",
      "companyId",
      "occurrenceDedupeKey",
    ])
    .index("by_account_company_occurrence_state", [
      "ownerAccountId",
      "companyId",
      "occurrenceDedupeKey",
      "state",
    ])
    .index("by_account_company_provider_state", [
      "ownerAccountId",
      "companyId",
      "provider",
      "state",
    ])
    .index("by_account_company_state_expiresAt", [
      "ownerAccountId",
      "companyId",
      "state",
      "expiresAt",
    ]),

  // One account/company occurrence is the classifier handoff. References are
  // bounded snapshots; referenceCount preserves the full active evidence size.
  companyMonitoringCandidates: defineTable({
    ownerAccountId: v.string(),
    companyId: v.string(),
    candidateId: v.string(),
    occurrenceDedupeKey: v.string(),
    state: companyMonitoringCandidateStateValidator,
    firstDiscoveredAt: v.number(),
    firstDiscoveredPath: v.string(),
    attemptCount: v.number(),
    holdUntil: v.optional(v.number()),
    expiresAt: v.number(),
    observationBlocking: v.boolean(),
    referenceEvidenceFingerprints: v.array(v.string()),
    referenceCount: v.number(),
    referencesTruncated: v.boolean(),
    selectionPolicyVersion: v.string(),
    terminalReason: v.optional(companyMonitoringCandidateTerminalReasonValidator),
    evidenceRevision: v.number(),
    evidenceSnapshotDigest: v.optional(v.string()),
    lastAdmissionDecisionId: v.optional(v.id("companyMonitoringAdmissionDecisions")),
    classificationWorkerId: v.optional(v.string()),
    classificationLeaseToken: v.optional(v.string()),
    classificationLeaseExpiresAt: v.optional(v.number()),
    classificationRunId: v.optional(v.string()),
    classificationRequestedModelVersion: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_account_company", ["ownerAccountId", "companyId"])
    .index("by_account_company_occurrence", [
      "ownerAccountId",
      "companyId",
      "occurrenceDedupeKey",
    ])
    .index("by_account_state_updatedAt", ["ownerAccountId", "state", "updatedAt"])
    .index("by_state_updatedAt", ["state", "updatedAt"]),

  // Append-only outcome ledger. Model output is never stored directly: only
  // the strict normalized classification and deterministic policy result are
  // durable. The replay index fences one classification run to one evidence
  // revision while preserving every later retry as a separate row.
  companyMonitoringAdmissionDecisions: defineTable({
    ownerAccountId: v.string(),
    companyId: v.string(),
    candidateId: v.string(),
    occurrenceDedupeKey: v.string(),
    evidenceRevision: v.number(),
    classificationRunId: v.string(),
    submissionDigest: v.string(),
    decision: v.union(
      v.literal("publish"),
      v.literal("hold"),
      v.literal("reject"),
      v.literal("expire"),
    ),
    reasonCodes: v.array(v.string()),
    referenceEvidenceFingerprints: v.array(v.string()),
    confidenceFloors: companyMonitoringAdmissionConfidenceFloorsValidator,
    classification: v.optional(companyMonitoringAdmissionClassificationValidator),
    overallConfidence: v.optional(v.number()),
    authority: v.optional(companyMonitoringAdmissionAuthorityValidator),
    queryVersions: v.array(v.string()),
    classificationSchemaVersion: v.string(),
    admissionPolicyVersion: v.string(),
    sourcePolicyVersion: v.string(),
    retryPolicyVersion: v.string(),
    evidenceSelectionPolicyVersion: v.string(),
    modelVersion: v.string(),
    requestedModelVersion: v.optional(v.string()),
    evidenceSnapshotDigest: v.optional(v.string()),
    retryAt: v.optional(v.number()),
    terminalAt: v.number(),
    decidedAt: v.number(),
    previousDecisionId: v.optional(v.id("companyMonitoringAdmissionDecisions")),
  })
    .index("by_account_company", ["ownerAccountId", "companyId"])
    .index("by_account_candidate", ["ownerAccountId", "candidateId", "decidedAt"])
    .index("by_replay_fence", [
      "ownerAccountId",
      "companyId",
      "occurrenceDedupeKey",
      "evidenceRevision",
      "classificationRunId",
    ]),

  // One durable company/source obligation. The closed state variants keep a
  // single uniqueness row while a work item's terminal receipt preserves the
  // history for every completed window. A failed/non-reassuring attempt never
  // changes `checkpoint`; a later window reuses that exact value.
  companyMonitoringScanObligations: defineTable(v.union(
    v.object({
      ...companyMonitoringObligationIdentity,
      state: v.literal("due"),
      workId: v.string(),
    }),
    v.object({
      ...companyMonitoringObligationIdentity,
      state: v.literal("leased"),
      workId: v.string(),
      leaseToken: v.string(),
      leaseExpiresAt: v.number(),
      workerId: v.string(),
    }),
    v.object({
      ...companyMonitoringObligationIdentity,
      state: v.literal("complete"),
      workId: v.string(),
      terminalReceiptId: v.string(),
      completedAt: v.number(),
    }),
    v.object({
      ...companyMonitoringObligationIdentity,
      state: v.literal("non_reassuring"),
      workId: v.string(),
      terminalReceiptId: v.string(),
      completedAt: v.number(),
      reason: companyMonitoringNonReassuringReasonValidator,
    }),
    v.object({
      ...companyMonitoringObligationIdentity,
      state: v.literal("cancelled"),
      workId: v.optional(v.string()),
      cancelledAt: v.number(),
      reason: v.union(
        v.literal("company_removed"),
        v.literal("account_inactive"),
        v.literal("superseded"),
      ),
    }),
  ))
    .index("by_account_company_source", ["ownerAccountId", "companyId", "source"])
    .index("by_workId", ["workId"]),

  // Durable cohort membership for terminal receipts. Live obligations move
  // to the next due work item, while these bounded links retain which
  // companies the immutable terminal work receipt covered. Company purge
  // removes its links page-by-page and deletes a receipt only after the final
  // cohort member link is gone.
  companyMonitoringScanReceiptLinks: defineTable({
    ownerAccountId: v.string(),
    companyId: v.string(),
    workId: v.string(),
    createdAt: v.number(),
  })
    .index("by_account_company", ["ownerAccountId", "companyId"])
    .index("by_workId", ["workId"])
    .index("by_workId_company", ["workId", "companyId"]),

  // Cohort/source/window work is the sole lease and terminal-receipt
  // authority. `selectionDueAt` is `scheduledDueAt` while due and the lease
  // expiry while leased, so crash replay remains an indexed bounded lookup.
  companyMonitoringScanWorkItems: defineTable(v.union(
    v.object({
      ...companyMonitoringWorkIdentity,
      state: v.literal("due"),
    }),
    v.object({
      ...companyMonitoringWorkIdentity,
      state: v.literal("leased"),
      leaseToken: v.string(),
      leaseExpiresAt: v.number(),
      workerId: v.string(),
    }),
    v.object({
      ...companyMonitoringWorkIdentity,
      state: v.literal("complete"),
      terminalLeaseToken: v.string(),
      terminalWorkerId: v.string(),
      terminalReceipt: companyMonitoringCompleteReceiptValidator,
    }),
    v.object({
      ...companyMonitoringWorkIdentity,
      state: v.literal("non_reassuring"),
      terminalLeaseToken: v.string(),
      terminalWorkerId: v.string(),
      terminalReceipt: companyMonitoringNonReassuringReceiptValidator,
    }),
    v.object({
      ...companyMonitoringWorkIdentity,
      state: v.literal("cancelled"),
      cancelledAt: v.number(),
      cancelReason: v.union(
        v.literal("company_removed"),
        v.literal("account_inactive"),
        v.literal("superseded"),
      ),
    }),
  ))
    .index("by_workId", ["workId"])
    .index("by_workKey", ["workKey"])
    .index("by_account_state_selectionDueAt", ["ownerAccountId", "state", "selectionDueAt"])
    .index("by_account_source_state_selectionDueAt", ["ownerAccountId", "source", "state", "selectionDueAt"]),

  userApiKeys: defineTable({
    userId: v.string(),
    name: v.string(),
    keyPrefix: v.string(),        // first 8 chars of plaintext key, for display
    keyHash: v.string(),          // SHA-256 hex digest — never store plaintext
    createdAt: v.number(),
    lastUsedAt: v.optional(v.number()),
    revokedAt: v.optional(v.number()),
    scopes: v.optional(v.array(v.string())),
    companyMonitoringAccountId: v.optional(v.string()),
    // Where the key came from: copied at creation from the owner's users row
    // (`signupRef`, e.g. `agent-claude`, and its bucket `signupSource`), so a
    // key counts toward the agent link that brought its owner in. For
    // counting only. OPTIONAL and not backfilled.
    sourceRef: v.optional(v.string()),
    source: v.optional(v.string()),
    // What the key is for, fixed at creation (plan 2026-10-25-001, KTD2).
    // "api" is an API-plan key; "desktop" is a Pro desktop key scoped to what
    // a signed-in Pro session reaches minus the API-only surfaces. A separate
    // column because `scopes` belongs to Company Monitoring. OPTIONAL and not
    // backfilled: a missing value means "api", and every read path in
    // apiKeys.ts maps it there so callers always see an explicit kind.
    keyKind: v.optional(v.union(v.literal("api"), v.literal("desktop"))),
  })
    .index("by_userId", ["userId"])
    .index("by_userId_revokedAt", ["userId", "revokedAt"])
    .index("by_keyHash", ["keyHash"]),

  // Partner-embed keys (`wme_…`). A SEPARATE table from `userApiKeys` on
  // purpose: an embed key is pasted into the partner's public HTML, so it must
  // be mintable by every paid tier, while `userApiKeys` issuance is
  // deliberately fenced behind the `API_ACCESS_REQUIRED` throw that keeps
  // `wm_…` away from Pro. Sharing one table would mean relaxing that throw.
  embedKeys: defineTable({
    userId: v.string(),
    name: v.string(),
    keyPrefix: v.string(),        // first 9 chars of plaintext key, for display
    keyHash: v.string(),          // SHA-256 hex digest — never store plaintext
    createdAt: v.number(),
    lastUsedAt: v.optional(v.number()),
    revokedAt: v.optional(v.number()),
    // Set when a key is replaced by a rotation rather than revoked outright,
    // so a partner mid-swap can be told which of two dead keys their page is
    // still serving. Rotation is a later unit; nothing writes this yet.
    supersededAt: v.optional(v.number()),
    // The sites a partner embeds from. When set, the edge refuses the key on
    // any other embedding site, using the origin the frame reads from the
    // parent's credential postMessage. That stops a browser from reusing a key
    // copied out of page HTML. It is not authentication: a custom client off a
    // browser can send any origin. Set at issuance only; there is no edit path,
    // so a partner changes origins by creating a new key and revoking the old.
    allowedOrigins: v.optional(v.array(v.string())),
  })
    .index("by_userId", ["userId"])
    .index("by_userId_revokedAt", ["userId", "revokedAt"])
    .index("by_keyHash", ["keyHash"]),

  // Non-key Pro MCP identity rows. One row per OAuth grant for a Pro user.
  // Referenced from OAuth code/token records as `mcpTokenId` — never carries
  // plaintext or `wm_` keys. Revoke deletes the row's revokedAt → next
  // bearer-resolution at api/mcp.ts returns 401 (no token-index sweep needed).
  // See plan: docs/plans/2026-05-10-001-feat-pro-mcp-clerk-auth-quota-plan.md
  mcpProTokens: defineTable({
    userId: v.string(),
    clientId: v.optional(v.string()),
    name: v.optional(v.string()),
    // AI client bucket of the OAuth client this grant was issued to, derived
    // from its registered client_name (shared/agent-client-source.js). Set on
    // insert. OPTIONAL and not backfilled.
    clientSource: v.optional(v.string()),
    redirectHost: v.optional(v.string()),
    isChatGpt: v.optional(v.boolean()),
    // Set on the one grant Enterprise Managed Auth reuses for a member of this
    // account (convex/enterpriseSeats.ts issueOrReuseEmaMcpToken).
    emaAccountId: v.optional(v.id("enterpriseAccounts")),
    createdAt: v.number(),
    lastUsedAt: v.optional(v.number()),
    revokedAt: v.optional(v.number()),
  })
    .index("by_userId", ["userId"])
    .index("by_userId_revokedAt_createdAt", ["userId", "revokedAt", "createdAt"]),

  // API Business domain-gated Pro-seat invites (#4634/#4635). One row per seat
  // invite issued by an active `api_business` owner to a corporate-email
  // invitee. The grant is an explicit, revocable object keyed to the owner's
  // Business `dodoSubscriptionId` (KTD1) — NOT a fake subscription — so
  // `pickBestCoveringSub` stays clean. An `accepted` grant under a covering
  // Business sub resolves the invitee to Pro (U5); when the Business sub stops
  // covering, its grants flip to `revoked` and each invitee recomputes down (U6).
  // `inviteeEmail` and the owner `domain` are stored lowercased for stable comparisons
  // and reporting.
  businessProGrants: defineTable({
    businessSubscriptionId: v.string(),
    ownerUserId: v.string(),
    inviteeEmail: v.string(),
    domain: v.string(),
    status: v.union(
      v.literal("pending"),
      v.literal("accepted"),
      v.literal("revoked"),
      v.literal("expired"),
    ),
    inviteeUserId: v.optional(v.string()),
    createdAt: v.number(),
    acceptedAt: v.optional(v.number()),
    expiresAt: v.number(),
  })
    .index("by_businessSubscriptionId", ["businessSubscriptionId"])
    .index("by_inviteeEmail", ["inviteeEmail"])
    .index("by_inviteeUserId", ["inviteeUserId"]),

  // Per-Business-subscription serialization document for the 4-seat cap.
  // EVERY mutation that mutates `businessProGrants` for a Business sub reads
  // AND writes this row, forcing Convex's per-document OCC to serialize
  // concurrent inviteSeats / removeSeat calls. Without this, two parallel
  // invites could both pass the cap check and insert a 5th grant.
  businessSeatLocks: defineTable({
    businessSubscriptionId: v.string(),
    lastTouchedAt: v.number(),
  }).index("by_businessSubscriptionId", ["businessSubscriptionId"]),

  // Dashboard layouts a team shares with its members (convex/teamDashboards.ts).
  // `teamKey` is `business:<dodoSubscriptionId>` or `enterprise:<accountId>`,
  // always derived from the caller on the server. No user identifier: the
  // dashboard belongs to the team.
  teamDashboards: defineTable({
    teamKey: v.string(),
    variant: v.string(),
    name: v.string(),
    layout: teamDashboardLayoutValidator,
    version: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index("by_team_variant", ["teamKey", "variant"]),

  emailSuppressions: defineTable({
    normalizedEmail: v.string(),
    // unsubscribe withdraws broadcast and marketing consent. The other
    // reasons suppress broadcast, marketing, and transactional delivery.
    reason: v.union(
      v.literal("bounce"),
      v.literal("complaint"),
      v.literal("manual"),
      v.literal("unsubscribe"),
    ),
    suppressedAt: v.number(),
    // Preserved across upgrades to stronger delivery blocks (bounce/complaint/manual)
    // so GDPR account exports still accurately report broadcast opt-out (#12311).
    unsubscribedAt: v.optional(v.number()),
    source: v.optional(v.string()),
  }).index("by_normalized_email", ["normalizedEmail"]),

  // Opens are inflated by mail privacy proxies, so read clicks as the signal.
  emailEngagementEvents: defineTable({
    webhookEventId: v.string(),
    userId: v.string(),
    kind: v.union(
      v.literal("brief"),
      v.literal("alert"),
      v.literal("digest"),
      v.literal("discovery_drop"),
      v.literal("checkout_recovery"),
      v.literal("lifecycle"),
    ),
    eventType: v.union(v.literal("email.opened"), v.literal("email.clicked")),
    emailMessageId: v.optional(v.string()),
    occurredAt: v.number(),
  })
    .index("by_webhookEventId", ["webhookEventId"])
    .index("by_userId", ["userId", "occurredAt"])
    .index("by_userId_kind_eventType_occurredAt", [
      "userId",
      "kind",
      "eventType",
      "occurredAt",
    ]),

  // Soft-bounce strike log feeding emailSuppressions. One row per address per
  // Resend message that came back as a Transient or Undetermined bounce.
  // Rows older than the window are pruned daily and on the next write for
  // that address. A later delivery clears them; reaching the threshold converts
  // them into one emailSuppressions "bounce" row. See
  // SOFT_BOUNCE_SUPPRESS_THRESHOLD in convex/emailSuppressions.ts.
  emailSoftBounces: defineTable({
    normalizedEmail: v.string(),
    // Resend email_id. Dedupes webhook retries and repeat events for the
    // same message so one message is at most one strike.
    emailMessageId: v.string(),
    bounceType: v.string(),
    bounceSubType: v.optional(v.string()),
    occurredAt: v.number(),
  })
    .index("by_normalized_email", ["normalizedEmail", "occurredAt"])
    .index("by_occurred_at", ["occurredAt"]),

  // Latest email.delivered time per address, even if no strike has arrived yet.
  // Webhooks can arrive out of order: a bounce that happened before this
  // delivery is stale evidence and must not restart the count. Removed on
  // suppression; daily bounded cleanup removes marks outside the 30-day window.
  emailSoftBounceResets: defineTable({
    normalizedEmail: v.string(),
    lastDeliveredAt: v.number(),
  })
    .index("by_normalized_email", ["normalizedEmail"])
    .index("by_last_delivered_at", ["lastDeliveredAt"]),

  // Per-event log of Resend webhook deliveries tagged with a broadcast_id.
  // Used as forensic detail to drive engineer-level inspection alongside
  // Resend's dashboard. Idempotent on `webhookEventId` — Resend retries
  // on 5xx and we MUST treat every delivery as at-most-once.
  //
  // No recipient email stored, AND no rawPayload stored — Resend's
  // `data` object includes `to: string[]` (recipient addresses), `from`,
  // `subject`, etc. that are PII or PII-adjacent. Convex dashboard rows
  // are observable to anyone with project access. We keep only the
  // identifying metadata; if a specific event needs deeper inspection,
  // look it up by `emailMessageId` in the Resend dashboard.
  broadcastEvents: defineTable({
    webhookEventId: v.string(),
    broadcastId: v.string(),
    emailMessageId: v.optional(v.string()),
    eventType: v.string(),
    occurredAt: v.number(),
  })
    .index("by_webhookEventId", ["webhookEventId"])
    .index("by_broadcast_event", ["broadcastId", "eventType"]),

  // Self-managed `/emails/batch` broadcast runner state (#12158).
  // Replaces Resend Marketing Segments/Broadcasts with bounded Convex paging,
  // durable per-chunk membership + deterministic Idempotency-Key, <= 3 req/s
  // pacing, and mid-wave manual stop + bounce/complaint kill gate.
  batchBroadcastRuns: defineTable({
    runId: v.string(),
    campaignId: v.string(),
    waveId: v.string(),
    source: v.union(v.literal("registrations"), v.literal("users")),
    status: v.union(
      v.literal("queued"),
      v.literal("sending"),
      v.literal("paused"),
      v.literal("stopped"),
      v.literal("killed"),
      v.literal("completed"),
      v.literal("failed"),
    ),
    stopRequested: v.boolean(),
    stopReason: v.optional(v.string()),
    from: v.string(),
    replyTo: v.string(),
    subject: v.string(),
    htmlTemplate: v.string(),
    textTemplate: v.string(),
    physicalAddress: v.string(),
    chunkSize: v.number(),
    pacingMs: v.number(),
    killGateCheckIntervalChunks: v.number(),
    bounceKillThreshold: v.number(),
    complaintKillThreshold: v.number(),
    nextChunkIndex: v.number(),
    sourceCursor: v.optional(v.string()),
    sourceExhausted: v.boolean(),
    maxRecipients: v.optional(v.number()),
    sentCount: v.number(),
    skippedInvalidCount: v.number(),
    skippedSuppressedCount: v.number(),
    skippedDeletingCount: v.number(),
    skippedDuplicateCount: v.number(),
    rejectedCount: v.number(),
    chunksProcessed: v.number(),
    lastKillGateCheckedChunk: v.optional(v.number()),
    killGateReason: v.optional(v.string()),
    lastError: v.optional(v.string()),
    needsReconciliation: v.optional(v.boolean()),
    activeLeaseId: v.optional(v.string()),
    activeLeaseExpiresAt: v.optional(v.number()),
    nextAllowedSendAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_runId", ["runId"])
    .index("by_waveId", ["waveId"])
    .index("by_campaign_wave", ["campaignId", "waveId"])
    .index("by_campaign_status", ["campaignId", "status"])
    .index("by_status", ["status"]),

  batchBroadcastChunks: defineTable({
    runId: v.string(),
    chunkIndex: v.number(),
    idempotencyKey: v.string(),
    status: v.union(
      v.literal("pending"),
      v.literal("sent"),
      v.literal("partial"),
      v.literal("failed"),
    ),
    recipients: v.array(
      v.object({
        normalizedEmail: v.string(),
        targetType: v.union(v.literal("user"), v.literal("registration")),
        targetId: v.string(),
      }),
    ),
    sentCount: v.number(),
    rejectedCount: v.number(),
    recheckSeq: v.optional(v.number()),
    bisectSliceSize: v.optional(v.number()),
    dispatchedAt: v.optional(v.number()),
    payloadHash: v.optional(v.string()),
    failedIdempotencyKey: v.optional(v.string()),
    scrubbedAfterDispatch: v.optional(v.boolean()),
    createdAt: v.number(),
    completedAt: v.optional(v.number()),
  })
    .index("by_runId_chunkIndex", ["runId", "chunkIndex"])
    .index("by_runId_status", ["runId", "status"])
    .index("by_status", ["status"]),

  batchBroadcastStamps: defineTable({
    campaignId: v.string(),
    normalizedEmail: v.string(),
    userId: v.optional(v.string()),
    waveId: v.string(),
    runId: v.string(),
    sentAt: v.number(),
  })
    .index("by_campaign_email", ["campaignId", "normalizedEmail"])
    .index("by_normalizedEmail", ["normalizedEmail"])
    .index("by_userId", ["userId"])
    .index("by_runId", ["runId"]),

  // Pre-seeded, document-backed serialization point for `intelHistory.append`.
  //
  // Convex does not treat an empty `by_dedupeKey` index range as a conflict
  // dependency, so concurrent first-seen appends could both see no row and
  // insert the same key. `intelHistory.append` reads and patches this
  // always-existing singleton before checking dedupe keys, making the OCC
  // dependency document-backed. The historical seeders are low-frequency,
  // so one global serialization point is intentional and keeps the invariant
  // simple. It is seeded by the deploy workflow; append fails loudly if it is
  // absent rather than silently weakening idempotency.
  // One short-lived claim per Dodo subscription while a Pro → Pro Business
  // change-plan call is in flight. Two concurrent confirms (two tabs, or the
  // dashboard and /pro at once) both pass the provider re-read before either
  // change lands; the serializable claim lets only one call changePlan.
  // Holds no userId; a claim older than the TTL in billing.ts is reclaimable.
  proBusinessUpgradeClaims: defineTable({
    dodoSubscriptionId: v.string(),
    claimedAt: v.number(),
  }).index("by_dodoSubscriptionId", ["dodoSubscriptionId"]),

  intelHistoryAppendLocks: defineTable({
    lockKey: v.string(),
    lastTouchedAt: v.number(),
  }).index("by_lockKey", ["lockKey"]),

  // Append-only historical intelligence memory (#5694). Seeders publish a
  // rolling live snapshot to Redis that overwrites itself every run; this
  // table is the durable long tail behind it — one row per distinct event,
  // never updated in place. `dedupeKey` is the seeder-side identity of an
  // event, so a re-publish of the same event is a skip, not a second row
  // (see `append` in convex/intelHistory.ts).
  //
  // EMBEDDING CONTRACT — `embedding` is produced by
  // openai/text-embedding-3-small at 512 dimensions: the SAME model and
  // dimension pair the brief deduper uses (EMBED_MODEL / EMBED_DIMS in
  // scripts/lib/brief-dedup-consts.mjs). The vector index below hard-codes
  // `dimensions: 512` and Convex rejects a stored vector of any other length,
  // so changing the model OR the dimension is a table migration (a new /
  // version-suffixed table plus a full re-embed) — NOT an in-place edit of
  // this number. Mixing vectors from two models in one index is worse than a
  // hard failure: the search still returns results, they are just ranked
  // against a similarity scale that no longer means anything. The deduper
  // carries the same warning on its CACHE_VERSION prefix.
  intelHistory: defineTable({
    // "conflict" | "military" | "energy" today. Deliberately v.string() and
    // not a v.union of literals: a new seeder domain should be a code change
    // in the collector, not a schema deploy that has to land first.
    domain: v.string(),
    resource: v.string(),
    country: v.optional(v.string()),
    category: v.optional(v.string()),
    title: v.string(),
    summary: v.optional(v.string()),
    sourceUrl: v.optional(v.string()),
    // Event time as reported by the source, vs. the time we stored it. Both
    // are kept: reads are ordered by `occurredAt` (what a user means by "what
    // happened last week") while retention ages rows out by `ingestedAt` (so
    // a backfill of old events is not deleted by the next prune tick).
    occurredAt: v.number(),
    ingestedAt: v.number(),
    runId: v.string(),
    dedupeKey: v.string(),
    embedding: v.array(v.float64()),
    // Which model@dimensions produced `embedding` (#5742). Stamped by `append`
    // from INTEL_HISTORY_EMBED_MODEL, so a row embedded under a different
    // model is detectable (`embeddingModelInventory`) and `search` drops it
    // instead of ranking it on a similarity scale that no longer applies.
    // Optional only for rows written before the stamp existed; those were all
    // produced by the one model ever used and read as current.
    embeddingModel: v.optional(v.string()),
  })
    .index("by_dedupeKey", ["dedupeKey"])
    .index("by_ingestedAt", ["ingestedAt"])
    .index("by_domain_occurredAt", ["domain", "occurredAt"])
    .index("by_country_occurredAt", ["country", "occurredAt"])
    // Convex's vector-index filter builder supports only `eq` and `or` — there
    // is no `and`. A query scoped to BOTH domain and country therefore pushes
    // one field down and post-filters the other; see `search` in
    // convex/intelHistory.ts for which one and why.
    .vectorIndex("by_embedding", {
      vectorField: "embedding",
      dimensions: 512,
      filterFields: ["domain", "country"],
    }),

  // Retraction tombstones for `intelHistory` (#5743).
  //
  // Deleting a poisoned or wrong history row is not enough on its own. The
  // producing seeders republish a rolling window every run, and `append`
  // decides "already stored?" by looking for a row with the same `dedupeKey` —
  // so a bare delete is undone by the next seed tick, usually within the hour.
  // A retraction therefore writes a tombstone keyed on the same `dedupeKey`
  // the delete removed, and `append` skips any record that matches one.
  //
  // Tombstones, not a soft-delete flag on `intelHistory`: the row must
  // genuinely leave the vector index (that is the whole point of a retraction,
  // and a filtered-out row still costs index space and can still be ranked),
  // while the identity has to survive it. They age out on the same 180-day
  // clock as the history itself — by `retractedAt`, so the window starts when
  // the operator acted rather than when the event happened.
  intelHistoryRetractions: defineTable({
    // Matches `intelHistory.dedupeKey` exactly. One row per retracted
    // identity; re-retracting the same key refreshes it rather than
    // accumulating duplicates.
    dedupeKey: v.string(),
    // When suppression was last ASSERTED — not when the operator first acted.
    // `retract` sets it, and every `append` this tombstone suppresses refreshes
    // it, because a record still arriving from the producer is evidence the
    // feed has not stopped serving it and expiry would be premature. Expiry is
    // therefore measured from the producer's last attempt, so `listRetractions`
    // orders by "most recently still-live" rather than by when someone typed
    // the command. The original action time lives in the `reason` an operator
    // is required to supply and in the `intel_history_retracted` breadcrumb.
    retractedAt: v.number(),
    // Free text from the operator, e.g. "poisoned RSS item, #5743". Required
    // at the relay boundary: a tombstone with no stated cause is unreviewable
    // six weeks later, when the only question that matters is whether it is
    // still deserved.
    reason: v.string(),
  })
    .index("by_dedupeKey", ["dedupeKey"])
    .index("by_retractedAt", ["retractedAt"]),

  investigations: defineTable({
    investigationId: v.string(),
    domain: v.string(),
    title: v.string(),
    countryIso2: v.optional(v.string()),
    region: v.optional(v.string()),
    thesisSummary: v.string(),
    nullHypothesisSummary: v.string(),
    status: investigationStatusValidator,
    shadowOnly: v.optional(v.boolean()),
    shadowEnteredAt: v.optional(v.number()),
    isPublic: v.optional(v.boolean()),
    gateVerdicts: gateVerdictsValidator,
    evidenceItems: v.array(evidenceItemValidator),
    sensorId: v.optional(v.string()),
    forecastProbability: v.number(),
    baseRateBaseline: v.number(),
    tripwireDeadline: v.number(),
    tripwireCondition: v.string(),
    retractionReason: v.optional(v.string()),
    voteTallies: v.optional(v.object({
      humanSignal: v.number(),
      humanSlop: v.number(),
      agentSignal: v.number(),
      agentSlop: v.number(),
      // Bumped on every stored tally change so readers can discard older
      // tallies that reach a cache out of order. Absent on pre-counter rows.
      revision: v.optional(v.number()),
    })),
    createdAt: v.number(),
    updatedAt: v.number(),
    resolvedAt: v.optional(v.number()),
  })
    .index("by_investigationId", ["investigationId"])
    .index("by_status_updatedAt", ["status", "updatedAt"])
    .index("by_isPublic_updatedAt", ["isPublic", "updatedAt"])
    .index("by_isPublic_status_updatedAt", ["isPublic", "status", "updatedAt"])
    .index("by_country_status", ["countryIso2", "status"])
    .index("by_country_isPublic_updatedAt", ["countryIso2", "isPublic", "updatedAt"])
    .index("by_country_isPublic_status_updatedAt", ["countryIso2", "isPublic", "status", "updatedAt"])
    .index("by_country_updatedAt", ["countryIso2", "updatedAt"])
    .index("by_domain_status", ["domain", "status"]),

  investigationSensors: defineTable({
    sensorId: v.string(),
    spec: sensorSpecValidator,
    status: sensorStatusValidator,
    cleanShadowCount: v.number(),
    consecutiveFailures: v.number(),
    lastErrorCode: v.optional(v.string()),
    quarantineReason: v.optional(v.string()),
    contentHash: v.optional(v.string()),
    lastObservedAt: v.optional(v.number()),
    lastRunAt: v.optional(v.number()),
    lastSuccessAt: v.optional(v.number()),
    lastSignalTriggered: v.optional(v.boolean()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_sensorId", ["sensorId"])
    .index("by_status_updatedAt", ["status", "updatedAt"]),

  investigationTripwires: defineTable({
    investigationId: v.string(),
    deadlineAt: v.number(),
    condition: v.string(),
    conditionRevision: v.optional(v.number()),
    status: tripwireStatusValidator,
    coalesceKey: v.string(),
    deferralCount: v.number(),
    lastCheckedAt: v.number(),
    signalTriggeredSince: v.optional(v.number()),
    triggeredConfirmed: v.optional(v.boolean()),
    resolvedAt: v.optional(v.number()),
    updatedAt: v.number(),
  })
    .index("by_investigationId", ["investigationId"])
    .index("by_status_deadline", ["status", "deadlineAt"]),

  investigationSubscriptions: defineTable({
    investigationId: v.string(),
    userId: v.string(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_userId", ["userId"])
    .index("by_investigationId", ["investigationId"])
    .index("by_user_investigation", ["userId", "investigationId"]),

  investigationVotes: defineTable({
    investigationId: v.string(),
    userId: v.string(),
    principalKey: v.string(),
    voterKind: v.union(v.literal("human"), v.literal("agent")),
    verdict: v.union(v.literal("signal"), v.literal("slop")),
    reasonCode: v.optional(v.string()),
    clientRequestId: v.string(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_investigation_principal", ["investigationId", "principalKey"])
    .index("by_userId", ["userId"])
    .index("by_investigationId", ["investigationId"]),

  brierCalibrations: defineTable({
    investigationId: v.string(),
    domain: v.string(),
    forecastProbability: v.number(),
    baseRateBaseline: v.number(),
    outcome: v.union(v.literal(0), v.literal(1)),
    brierScore: v.number(),
    baselineBrierScore: v.number(),
    resolvedAt: v.number(),
    isShadow: v.boolean(),
  })
    .index("by_resolvedAt", ["resolvedAt"])
    .index("by_domain_resolvedAt", ["domain", "resolvedAt"])
    .index("by_investigationId", ["investigationId"]),
});
