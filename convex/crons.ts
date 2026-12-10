import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";
import { READOUT_DIGEST_SCHEDULE } from "./readouts/types";

const crons = cronJobs();

crons.hourly(
  "cleanup-expired-pairing-tokens",
  { minuteUTC: 27 },
  internal.telegramPairingTokens.cleanupExpired,
);

crons.hourly(
  "api-plan-limit-usage-scan",
  { minuteUTC: 17 },
  internal.apiPlanLimitUsage.scanApiPlanLimitUsageInternal,
  {},
);

crons.hourly(
  "api-plan-limit-email-delivery",
  { minuteUTC: 18 },
  internal.apiPlanLimitEmails.sendDuePlanLimitEmails,
  {},
);

// Sign-up collapse alarm (#11546). Counts new accounts in the last 6 whole
// hours against the same hours of the previous 7 days and emails the owner
// when they fall below 30% (thresholds in convex/signupHealth.ts). Minute 3
// so the window it reads, cut at the top of the hour, is complete.
crons.hourly(
  "signup-collapse-check",
  { minuteUTC: 3 },
  internal.signupHealth.checkSignupCollapse,
  {},
);

// Bounded recovery for account deletions whose scheduled continuation was
// dropped. Without it the by_status_updatedAt index has no reader, and a user
// whose erase stalled sits write-fenced and already anonymized while their
// subscription keeps billing, recoverable only by clicking Delete again or by
// support running the runbook. The mutation only re-arms rows already staler
// than PENDING_STALE_AFTER_MS, so a live retry backoff is never doubled, and
// re-running a step is a no-op because every stepper re-queries its leftovers.
crons.hourly(
  "account-deletion-stalled-reaper",
  { minuteUTC: 7 },
  internal.accountDeletion.batches.reapStalledDeletions,
  {},
);

// Bounded recovery for Company Monitoring purge generations whose scheduled
// continuation was dropped. The mutation independently enforces the ordinary
// lapse purgeAfter deadline, so an hourly wake cannot bypass the 24h grace.
crons.hourly(
  "company-monitoring-stalled-purge-reaper",
  { minuteUTC: 37 },
  internal.companyMonitoring.accounts.reapStalledAccountPurges,
  {},
);

// Company Monitoring account roots are provisioned on first use and are no
// longer touched by entitlement writes (#6256), so lapses are pulled here
// instead of pushed from billing. Scanning only companyMonitoringAccounts means
// this costs nothing for the subscribers who never use the feature. The 24h
// purgeAfter grace still applies downstream, so detection latency of one tick
// is absorbed by a window that already exists.
crons.hourly(
  "company-monitoring-entitlement-reconciler",
  { minuteUTC: 47 },
  internal.companyMonitoring.accounts.reconcileAccountEntitlements,
  {},
);

// Retention sweep for the preference-write rate limiter (#6706). The limiter
// used to drop expired-window rows inline on every write, which widened that
// mutation's OCC read set from one counter row to the caller's entire row set
// and livelocked users writing from two tabs. Collecting them here keeps the
// write path's read set at exactly the current window. Hourly, not daily: a
// user writing continuously produces one row per 60s window, so an hourly tick
// bounds the table at ~60 rows per active user instead of ~1440.
crons.hourly(
  "user-prefs-rate-limit-prune",
  { minuteUTC: 52 },
  internal.userPreferences.pruneStaleWriteRateLimits,
  {},
);

// PRO-launch broadcast ramp runner. Wakes once a day at 13:00 UTC
// (~9am ET / 6am PT / 3pm CET — early enough that any kill-gate
// trip can be triaged within US business hours, late enough that
// overnight bounces and complaints have flowed back via the Resend
// webhook). The action no-ops when no ramp is configured, the ramp
// is paused, kill-gated, or the prior wave hasn't settled yet —
// see `convex/broadcast/rampRunner.ts` for the full state machine.
// Daily retention prune for the plan-limit tables. apiUsageRollups gains a row
// per user per hourly scan and apiPlanLimitNotices accumulates superseded rows,
// neither with a native TTL — this ages both out past a 90-day window in
// bounded per-run batches. See `pruneApiPlanLimitData` in apiPlanLimitNotices.ts.
crons.daily(
  "api-plan-limit-prune",
  { hourUTC: 4, minuteUTC: 45 },
  internal.apiPlanLimitNotices.pruneApiPlanLimitData,
  {},
);

// Agent feedback retention (#8721, threat model Decision 10). Deletes rows
// past their per-status bound, counted from receivedAt, in self-draining
// batches. 04:40 sits between the intel-history (04:30) and plan-limit (04:45)
// prunes so the delete-heavy jobs never overlap.
crons.daily(
  "agent-feedback-prune",
  { hourUTC: 4, minuteUTC: 40 },
  internal.agentFeedback.prune,
  {},
);

// Decision 12: one daily email listing every security report the owner has
// not been told about, whether held back by the 20-per-day cap or because the
// first notice failed. Runs whether or not a new report arrives.
crons.daily(
  "agent-feedback-security-digest",
  { hourUTC: 8, minuteUTC: 15 },
  internal.agentFeedback.sendSecurityDigest,
  {},
);

// Bug, missing-capability, and data-quality reports send no per-report email.
// This daily digest tells the owner how many arrived, by kind and surface,
// and sends nothing on a day with no new reports.
crons.daily(
  "agent-feedback-digest",
  { hourUTC: 8, minuteUTC: 20 },
  internal.agentFeedback.sendFeedbackDigest,
  {},
);

crons.daily(
  "email-soft-bounce-prune",
  { hourUTC: 4, minuteUTC: 50 },
  internal.emailSuppressions.pruneSoftBounceData,
  {},
);

// Daily retention prune for the append-only historical intelligence store
// (#5694). The table has no natural ceiling — every seeder run appends the
// events it published — and each row carries a 512-float vector, so the
// vector index is the real cost being bounded here. Ages rows past
// INTEL_HISTORY_RETENTION_DAYS out by `ingestedAt` in bounded per-run
// batches that self-drain. Also drains expired retraction tombstones
// (#5743) in the same pass, by `retractedAt` — a handful of hand-created
// rows do not justify a second scheduled function. See `prune` in
// convex/intelHistory.ts. 04:30 UTC sits between the plan-limit prune
// (04:45) and the wave-runs cleanup (04:00) so the three delete-heavy jobs
// never overlap.
crons.daily(
  "intel-history-prune",
  { hourUTC: 4, minuteUTC: 30 },
  internal.intelHistory.prune,
  {},
);

crons.daily(
  "broadcast-ramp-runner",
  { hourUTC: 13, minuteUTC: 0 },
  internal.broadcast.rampRunner.runDailyRamp,
);

// Daily prune of `wavePickedContacts` rows belonging to discarded/failed
// wave runs older than 24h. Each invocation deletes one chunk (500 rows)
// and self-schedules until a run's rows are drained, then moves on. Avoids
// hitting Convex's per-mutation write limit on bulk deletion of up to 25k
// rows in one shot. See `convex/broadcast/waveRuns.ts`
// (`cleanupDiscardedWavePickedContactsAction`).
crons.daily(
  "wave-runs-cleanup",
  { hourUTC: 4, minuteUTC: 0 },
  internal.broadcast.waveRuns.cleanupDiscardedWavePickedContactsAction,
  {},
);

// Every 6h, not daily: a payment becomes a reconciliation candidate at ~6h
// pending, so on a daily cadence its age at first scan is uniformly 6h-30h and
// anything landing in (24h, 30h] misses the 24h customer-email freshness gate
// (STUCK_PAYMENT_CUSTOMER_EMAIL_MAX_AGE_MS) — ~25% of ordinary stuck payments
// silently dropped to ops-only. At 6h cadence first-scan age stays <=~12h, so
// every stuck payment gets its recovery email. Safe to run 4x/day: the action
// is fully idempotent and marker-gated (already-handled payments are skipped).
crons.interval(
  "payments-stuck-pending-reconciliation",
  { hours: 6 },
  internal.payments.billing.reconcileStuckPendingPayments,
  {},
);

// Idempotent daily seed of the `followedCountriesShards` lock table
// (Codex round-4 P0 v2). Skips existing shards; inserts any missing
// shard ids in `[0, SHARD_COUNT)`. Defends against a deploy-time seed
// step being skipped — every `followCountry` / `unfollowCountry` /
// `mergeAnonymousLocal` mutation throws SHARDS_NOT_SEEDED if its shard
// row is missing, so the cron is the steady-state self-heal. Cheap:
// post-seed it just runs a 64-row collect + skip-loop.
crons.daily(
  "followed-countries-shards-seed",
  { hourUTC: 3, minuteUTC: 0 },
  internal.followedCountries._seedShards,
);

// Daily dedupe pass for the `followedCountriesShards` table. Pairs with
// `_seedShards` above: a concurrent-seed race (e.g. the deploy step
// running in parallel with the cron tick) can produce duplicate rows
// for the same `shardId`. `readShardOrThrow` uses `.first()` so
// duplicates don't break correctness, but they degrade OCC contention
// coverage for users hashing to that shard. Running the dedupe in the
// same daily slot, 1 minute after the seed, guarantees the table is
// back to exactly SHARD_COUNT rows within 24h of any race. Idempotent
// in the steady-state (no duplicates → no deletes).
crons.daily(
  "followed-countries-shards-dedupe",
  { hourUTC: 3, minuteUTC: 1 },
  internal.followedCountries._dedupeShards,
);

crons.daily(
  "followed-countries-country-locks-seed",
  { hourUTC: 3, minuteUTC: 2 },
  internal.followedCountries._seedCountryLocks,
);

crons.daily(
  "followed-countries-country-locks-dedupe",
  { hourUTC: 3, minuteUTC: 3 },
  internal.followedCountries._dedupeCountryLocks,
);

// Daily self-heal for the singleton Dodo failure summary. This both restores a
// missing deploy-time seed and removes duplicate global rows from a rare race
// between deploy/manual/cron seed invocations. Operational reads tolerate the
// duplicates until this idempotent pass retains the oldest authority row.
crons.daily(
  "dodo-webhook-failure-summary-seed",
  { hourUTC: 3, minuteUTC: 4 },
  internal.payments.webhookMutations._seedFailureSummary,
);

// Dunning + winback scan (#4932). Schedules the due day-3/day-7 payment-
// failure reminders, retries of unsent day-0 notices and cancellation
// confirmations, and the 30-day winback (at most one step per
// subscription per tick; every send re-validates live state). 14:30 UTC =
// ~10:30am ET, inside US business hours so a reply/complaint gets seen the
// same day, and 90 minutes after the broadcast ramp runner (13:00) so the
// two email systems never interleave sends.
crons.daily(
  "billing-dunning-scan",
  { hourUTC: 14, minuteUTC: 30 },
  internal.payments.subscriptionEmails.runDunningScan,
  {},
);

// Pro Monthly → Pro Yearly switch nudges (#12150): once a day, mails active
// $39.99 Pro Monthly subscribers at ~day 14 and ~day 25 of their first paid
// period, at most once per (subscription, stage). Gated OFF unless
// MONTHLY_SWITCH_NUDGE_ENABLED is "true" (after #12146's Pro Annual repricing
// is live); with it off the scan writes nothing. 15:00 UTC gives the dunning
// scan half an hour to finish; both take the shared Resend slot counter.
crons.daily(
  "monthly-switch-nudge-scan",
  { hourUTC: 15, minuteUTC: 0 },
  internal.payments.monthlySwitchNudges.runMonthlySwitchNudgeScan,
  {},
);

// Checkout recovery (#4815): mails a buyer who started a Dodo checkout and
// left before paying, 45 minutes after their last session (D1) and once more
// 24 hours after that email (D2). Every 15 minutes so D1 lands 45 to 60 minutes after the
// session. Sending is on unless CHECKOUT_RECOVERY_EMAILS_DISABLED is "true";
// with it off the scan only counts what it would send. Overlapping ticks are
// safe: the scan claims the ledger row in the transaction that schedules the
// send.
crons.interval(
  "checkout-recovery-scan",
  { minutes: 15 },
  internal.payments.checkoutRecoveryEmails.runCheckoutRecoveryScan,
  {},
);

// Signup lifecycle emails (#11549): scans due S0 fallback, S1 (+24h setup
// nudge), S2 (trial day 6), S3 (on/after trial expiry), and S4 (day 14
// followed-country update) for post-launch treatment accounts. Ships gated
// OFF by default unless LIFECYCLE_EMAILS_ENABLED === "true" and past the
// 2026-12-04T21:45:00Z floor.
crons.interval(
  "lifecycle-email-scan",
  { minutes: 15 },
  internal.lifecycle.scan.scanLifecycleEmails,
  {},
);

// Generic experiment & acceptance readout system (replaces standalone weekly
// lifecycle, sign-up escape, alert quality, pre-classifier, and SEO emails):
// - Daily 02:00 UTC (06:00 GST): evaluate all due specs concurrently, fire immediate red
//   alerts when guardrails breach, and deliver one idempotent daily digest.
// - Daily 03:30 UTC (07:30 GST): independent watchdog checking that today's digest reached
//   status="sent", updating seed-meta:readout:digest, logging to Sentry, and
//   attempting a fallback alert on failure.
// - Daily 04:52 UTC: prune raw HTML/text blobs older than 90 days (keeping renderedData).
crons.daily(
  "readout-blob-prune",
  { hourUTC: 4, minuteUTC: 52 },
  internal.readouts.ledger.pruneOldReadoutBlobs,
  {},
);

crons.daily(
  "internal-mcp-audit-prune",
  { hourUTC: 4, minuteUTC: 55 },
  internal.admin.mcpReads.pruneOldMcpAuditLogs,
  {},
);

crons.daily(
  "readout-daily-dispatch",
  {
    hourUTC: READOUT_DIGEST_SCHEDULE.dispatchHourUtc,
    minuteUTC: READOUT_DIGEST_SCHEDULE.dispatchMinuteUtc,
  },
  internal.readouts.dispatch.dispatchDailyReadout,
  {},
);

crons.daily(
  "readout-digest-watchdog",
  {
    hourUTC: READOUT_DIGEST_SCHEDULE.watchdogHourUtc,
    minuteUTC: READOUT_DIGEST_SCHEDULE.watchdogMinuteUtc,
  },
  internal.readouts.watchdog.checkDailyDigestDelivery,
  {},
);

// Missed-renewal reconciliation (#4765): a renewal that succeeded at Dodo
// but whose webhook was lost leaves the local sub with a lapsed period —
// wrongly cutting off a paying customer. Daily sweep refreshes those from
// Dodo's authoritative state and recomputes entitlements.
crons.daily(
  "dodo-renewal-reconciliation",
  { hourUTC: 3, minuteUTC: 17 },
  internal.payments.billing.reconcileMissedDodoRenewals,
  {},
);

// Locked-hold recovery: a failed renewal loses access 7 days after the hold
// while Dodo keeps retrying. If a retry succeeds and its webhook is lost, this
// sweep finds the row through Dodo and restores access. Each row is checked at
// most every 6 hours (ON_HOLD_RECOVERY_RECHECK_MS); running hourly with
// least-recently-checked batches lets a backlog of several batches still see
// every row about once per recheck window.
crons.interval(
  "dodo-locked-hold-recovery",
  { hours: 1 },
  internal.payments.billing.reconcileLockedOnHoldSubscriptions,
  {},
);

// Business Pro seat grant reconciliation (#4634/#4635) — safety net for the
// webhook-driven and scheduled grant-revocation paths in subscriptionHelpers.ts.
// A lost webhook or a dropped scheduled function can leave a grant pointing
// at a Business subscription that's no longer covering/no longer api_business;
// this daily sweep independently re-derives every live grant's validity
// rather than trusting a single revocation trigger to have fired.
crons.daily(
  "business-pro-grants-reconciliation",
  { hourUTC: 3, minuteUTC: 20 },
  internal.payments.subscriptionHelpers.reconcileBusinessProGrants,
  {},
);

export default crons;
