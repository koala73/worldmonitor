/**
 * Account-deletion registry (plan U1 / KTD2).
 *
 * Every user-scoped Convex table must appear here as delete, anonymize,
 * retain, delegate, or skip. Batch steppers in `batches.ts` implement the
 * action; adding a table means updating both files.
 */

export type DeletionAction =
  | "delete"
  | "anonymize"
  | "retain"
  | "delegate"
  | "skip";

export type RegistryEntry = {
  target: string;
  action: DeletionAction;
  notes: string;
};

export const ACCOUNT_DELETION_REGISTRY: readonly RegistryEntry[] = [
  { target: "users", action: "delete", notes: "Core profile" },
  { target: "userPreferences", action: "delete", notes: "Cloud prefs" },
  {
    target: "userPreferenceWriteRateLimits",
    action: "delete",
    notes: "Prefs write counters",
  },
  {
    target: "billingEmailUpdateAttempts",
    action: "delete",
    notes: "Billing email change cooldown",
  },
  { target: "passReminderSends", action: "delete", notes: "Pass expiry reminder send markers" },
  { target: "notificationChannels", action: "delete", notes: "Contact endpoints" },
  { target: "alertRules", action: "delete", notes: "Alert config" },
  { target: "digestTrials", action: "delete", notes: "7-day Pro digest trial record (#11548)" },
  { target: "lifecycleEnrollments", action: "delete", notes: "Signup lifecycle cohort assignment and D0 state (#11549)" },
  { target: "lifecycleEmails", action: "delete", notes: "Signup lifecycle email send ledger and pending retry payloads (#11549)" },
  { target: "emailEngagementEvents", action: "delete", notes: "Brief/alert email opens and clicks" },
  { target: "telegramPairingTokens", action: "delete", notes: "Telegram pairing" },
  {
    target: "followedCountries",
    action: "delete",
    notes: "Watchlist rows; decrement country aggregates when locks are seeded",
  },
  {
    target: "followedBeats",
    action: "delete",
    notes: "Per-user followed horizontal intelligence beats",
  },
  {
    target: "followedCountriesUserMeta",
    action: "delete",
    notes: "Per-user follow meta",
  },
  {
    target: "followedCountriesCounts",
    action: "retain",
    notes: "Country aggregates stay; this user's follows decrement them",
  },
  {
    target: "followedCountriesShards",
    action: "retain",
    notes: "Pre-seeded OCC shards are global",
  },
  {
    target: "followedCountriesCountryLocks",
    action: "retain",
    notes: "Pre-seeded country locks are global",
  },
  {
    target: "userApiKeys",
    action: "delete",
    notes: "Capture keyHash then delete; invalidate user-api-key Redis",
  },
  {
    target: "embedKeys",
    action: "delete",
    notes: "Capture keyHash then delete; invalidate embed-key Redis",
  },
  {
    target: "mcpProTokens",
    action: "delete",
    notes: "Capture token id then delete; write pro-mcp-token-neg:<tokenId>",
  },
  {
    target: "businessProGrants",
    action: "delete",
    notes: "Owner via subscriptions; invitee via userId/email",
  },
  { target: "userReferralCodes", action: "delete", notes: "Referral codes" },
  {
    target: "userReferralCredits",
    action: "delete",
    notes: "Delete referrer-owned credits; anonymize referee email on surviving credits",
  },
  { target: "entitlements", action: "delete", notes: "Access, not invoices" },
  { target: "aiRoutingPolicies", action: "delete", notes: "Per-account AI provider restriction; the edge cache entry expires in 60 s" },
  {
    target: "enterpriseMembers",
    action: "delete",
    notes: "This user's seats in Enterprise accounts by userId, and invites to their verified email; the account and other members stay",
  },
  {
    target: "enterpriseAccounts",
    action: "retain",
    notes: "Contract account (customer company terms); holds no userId, so a member's deletion leaves it",
  },
  { target: "enterpriseAccountLocks", action: "skip", notes: "Per-account OCC locks; no userId" },
  { target: "enterpriseEmaIssuers", action: "skip", notes: "Account's trusted Claude issuer URLs; no userId" },
  { target: "apiUsageRollups", action: "delete", notes: "Usage windows" },
  { target: "apiPlanLimitNotices", action: "delete", notes: "Plan-limit notices" },
  { target: "userDashboardTabs", action: "delete", notes: "Synced dashboard tabs and their delete markers (#11141)" },
  { target: "userDashboardTabVersionFloors", action: "delete", notes: "Highest pruned tab version per variant (#11141)" },
  { target: "alertScopeNotices", action: "delete", notes: "Alert scope migration markers and notice outbox (#10873)" },
  { target: "checkoutAdmissions", action: "delete", notes: "Checkout admission counters" },
  { target: "proBusinessUpgradeAdmissions", action: "delete", notes: "Pro Business upgrade admission counters" },
  { target: "checkoutSessionEvents", action: "delete", notes: "Checkout funnel session log" },
  { target: "checkoutRecoveryEmails", action: "delete", notes: "Checkout recovery send ledger; an unsent claim holds the email and its address" },
  {
    target: "proActivationPresentations",
    action: "delete",
    notes: "Activation session records; not invoices",
  },
  {
    target: "dunningEmails",
    action: "retain",
    notes: "Keep step timestamps and recipient email as billing evidence",
  },
  {
    target: "dunningEmailPayloads",
    action: "delete",
    notes: "Pending dunning email retry payloads; cleared on send or account deletion",
  },
  {
    target: "customers",
    action: "anonymize",
    notes: "Keep dodoCustomerId and contact email; tombstone userId",
  },
  {
    target: "subscriptions",
    action: "anonymize",
    notes: "Retain periods, amounts, and Dodo customer contact data; strip internal identity bridge; tombstone userId",
  },
  {
    target: "paymentEvents",
    action: "anonymize",
    notes: "Retain payment evidence with Dodo customer contact data; strip internal identity bridge; tombstone userId",
  },
  {
    target: "deletedSubscriptionCustomers",
    action: "anonymize",
    notes: "Portal-exclusivity rows; tombstone userId",
  },
  {
    target: "registrations",
    action: "delete",
    notes: "Waitlist rows matching verified account email after Clerk subject is confirmed",
  },
  {
    target: "agentFeedback",
    action: "delete",
    notes: "Agent feedback reports filed by this user as a keyed MCP caller (principalId)",
  },
  {
    target: "contactMessages",
    action: "delete",
    notes: "Contact form rows matching verified account email",
  },
  {
    target: "webhookEvents",
    action: "retain",
    notes:
      "Raw provider archive, keyed by webhookId with no per-user index. Events "
      + "processed after the deletion row exists are redacted on insert "
      + "(webhookMutations.processWebhookEvent); rows written before the request "
      + "keep the identity bridge and any cancellation_feedback/cancellation_comment "
      + "Dodo echoed back and are retained as delivered (owner decision "
      + "2026-09-22; docs/privacy.mdx names this exception). Sweeping them needs a denormalized "
      + "customer id plus an index; until then the tombstone means the billing "
      + "rows stop naming the account, not that no record can be re-joined.",
  },
  {
    target: "emailSuppressions",
    action: "retain",
    notes: "Bounce/complaint (and other) suppressions stay so we do not re-mail",
  },
  {
    target: "emailSoftBounces",
    action: "skip",
    notes: "No userId index; keyed by email, cleared on delivery or suppression and pruned after the 30-day window",
  },
  {
    target: "emailSoftBounceResets",
    action: "skip",
    notes: "No userId index; keyed by email, removed on suppression and pruned after the 30-day window",
  },
  {
    target: "companyMonitoringAccounts",
    action: "delegate",
    notes: "markOwnerDeleted / advanceAccountPurge",
  },
  {
    target: "checkoutRateLimitEvents",
    action: "skip",
    notes: "No userId index; TTL/self-prune only",
  },
  {
    target: "signupAlertState",
    action: "skip",
    notes: "One global ops row for the sign-up collapse alarm; no userId",
  },
  {
    target: "lifecycleReadoutRuns",
    action: "skip",
    notes: "One aggregate weekly ops readout row per ISO week; no userId or per-user PII (#11549)",
  },
  {
    target: "readoutRuns",
    action: "skip",
    notes: "Aggregate experiment/acceptance readout evaluations, daily digests, and red alerts; no userId or per-user PII",
  },
  {
    target: "internalMcpAuditLogs",
    action: "skip",
    notes: "Zero-PII audit log of owner-only internal MCP tool calls (identifiers hashed as keyed prefixes; pruned after 90d)",
  },
  {
    target: "checkoutTimeoutEvents",
    action: "skip",
    notes: "No userId index",
  },
  {
    target: "paymentReconciliationAttempts",
    action: "skip",
    notes: "No userId index",
  },
  {
    target: "wavePickedContacts",
    action: "skip",
    notes: "No userId index; broadcast pick rows are not the account record",
  },
  {
    target: "pendingResendContactDeletes",
    action: "skip",
    notes: "Ephemeral queue of normalized emails awaiting Resend contact deletion (waitlist erasure and broadcast-race compensation); each row is deleted as soon as deleteResendContactForErasure succeeds so plaintext addresses do not linger in _scheduled_functions",
  },
  {
    target: "redis:entitlements",
    action: "delete",
    notes: "entitlements:{env}:{userId}",
  },
  {
    target: "redis:digest-trial",
    action: "delete",
    notes: "relay:digest-trial:{userId}",
  },
  {
    target: "redis:mcp-eligible-user",
    action: "delete",
    notes: "mcp:eligible-user:{userId}",
  },
  {
    target: "redis:user-api-key",
    action: "delete",
    notes: "user-api-key:<sha256> and bootstrap-user-api-key-invalid:<sha256>",
  },
  {
    target: "redis:briefs",
    action: "delete",
    notes: "sets brief:erased:{userId} (1-day TTL; a racing digest compose removes its own brief when it sees it), then deletes brief:{userId}:{slot} and brief:l10n:{userId}:{slot} for every indexed slot and the pointer slot; then, only once those succeed, the brief:slots:{userId} index and brief:latest:{userId} pointer; completion atomically schedules a second sweep 15 minutes later: one escaped SCAN MATCH pass that deletes every account brief key a racing compose can write (envelopes, localized siblings, the slot index and the latest pointer, but not the erase tombstone), one cursor page per action with bounded delete batches and five attempts per page retaining failed-delete keys, even when billing cleanup reopens deletion; 1,000 pages total (COUNT 1,000), above one full keyspace scan; budget exhaustion emits account_deletion_brief_sweep_truncated with the next cursor for operator continuation, and exhausted failures emit account_deletion_brief_sweep_failed",
  },
  {
    target: "redis:brief-translation-user-cache",
    action: "skip",
    notes: "brief:llm:translate:user:v1:{model}:{userId}:{lang}:{sha256}; keyed by content hash with no index, 8 h TTL",
  },
  {
    target: "redis:sent-alerts",
    action: "delete",
    notes: "wm:notif:sent:v1:{userId}, the alerts delivered to the account; also expires 7 days after the last one. "
      + "Sets wm:notif:sent-erased:v1:{userId} for 7 days first, which makes the relay refuse a late write for the account",
  },
  {
    target: "redis:news-alert-anchor-recipients",
    action: "skip",
    notes: "news:alert-anchor-recipients:v1:{edition}:{sha256}, the user ids a deliverable news alert reached, scored by receipt time, read to skip a reworded repeat (#10916); "
      + "keyed by headline with no per-user index, 24 h TTL",
  },
  {
    target: "clerk.users",
    action: "delete",
    notes: "Backend Users API; 404 is success",
  },
  {
    target: "resend.contacts",
    action: "delete",
    notes: "Contact a broadcast wave created for the verified account email (#12311); 404 is success. "
      + "Webhook deletions have no verified address: batches:completeEmailKeyedErasure does it. "
      + "Waitlist-only people: batches:eraseWaitlistEmail",
  },
  {
    target: "dodo.subscriptions",
    action: "anonymize",
    notes: "Cancel covering subscriptions; keep merchant customer and invoices",
  },
  {
    target: "workos.users",
    action: "skip",
    notes: "Consumer identity is the Clerk subject; no separate WorkOS user row",
  },

  // --- Closed-world completions (2026-09-22) -------------------------------
  // The header above promised every table appears here, but 24 did not, so the
  // promise was unenforceable and a new user-scoped table could ship with no
  // erasure decision. `accountDeletion.test.ts` now walks convex/schema.ts
  // against this list; these entries are what make that gate pass honestly.
  {
    target: "accountDeletions",
    action: "retain",
    notes:
      "The deletion ledger itself. Keeps the plaintext userId indefinitely on "
      + "purpose: billingDeletionForUser resolves a deleted:<sha256> tombstone "
      + "back through by_userIdHash, and the write fence reads it to reject new "
      + "personal writes. Only verifiedEmail is cleared on complete.",
  },
  {
    target: "unattributedPaymentEvents",
    action: "retain",
    notes:
      "Operator repair queue for payments no account could be attributed to. "
      + "Holds customerEmail, customerName, the raw Dodo payload, and a "
      + "resolvedUserId once repaired, so it is user-scoped in substance — "
      + "retained under the same billing-evidence decision as webhookEvents, "
      + "not swept. Deleting it would destroy the evidence that someone paid "
      + "and holds no access.",
  },
  {
    target: "paymentWebhookFailures",
    action: "retain",
    notes: "Dead-letter projection: Dodo ids, error text, and dataKeys only; no payload",
  },
  {
    target: "paymentWebhookFailureSummary",
    action: "retain",
    notes: "Aggregate failure counters; carries no per-user field",
  },
  { target: "productPlans", action: "skip", notes: "Global product catalog" },
  { target: "counters", action: "skip", notes: "Global counters" },
  { target: "businessSeatLocks", action: "skip", notes: "Global OCC locks" },
  { target: "teamDashboards", action: "delete", notes: "API Business team layouts go with the owner (grants phase); Enterprise ones stay with the contract account. Rows hold no user identifier" },
  { target: "broadcastRampConfig", action: "skip", notes: "Global broadcast ramp settings" },
  { target: "broadcastEvents", action: "skip", notes: "Broadcast send log; not the account record" },
  { target: "waveRuns", action: "skip", notes: "Broadcast wave runs; not the account record" },
  { target: "batchBroadcastRuns", action: "skip", notes: "Batch broadcast wave runs; aggregate campaign metadata, no personal data" },
  { target: "batchBroadcastChunks", action: "anonymize", notes: "Completed chunks clear recipients; eraseEmailKeyed and eraseWaitlistEmail strip the erased address from pending/failed chunks" },
  { target: "batchBroadcastStamps", action: "delete", notes: "Erased by userId and normalizedEmail in eraseEmailKeyed" },
  { target: "intelHistory", action: "skip", notes: "Global intel corpus, not user-scoped" },
  { target: "intelHistoryRetractions", action: "skip", notes: "Global intel corpus" },
  { target: "intelHistoryAppendLocks", action: "skip", notes: "Global OCC locks" },
  { target: "investigations", action: "skip", notes: "Global investigation records, not user-scoped" },
  { target: "investigationSensors", action: "skip", notes: "Global declarative sensor records, not user-scoped" },
  { target: "investigationTripwires", action: "skip", notes: "Global tripwire records, not user-scoped" },
  { target: "brierCalibrations", action: "skip", notes: "Global domain calibration metrics, not user-scoped" },
  { target: "investigationVotes", action: "delete", notes: "User Signal-vs-Slop votes keyed by userId" },
  { target: "investigationSubscriptions", action: "delete", notes: "User tripwire alert subscriptions keyed by userId" },
  { target: "proBusinessUpgradeClaims", action: "skip", notes: "Ephemeral change-plan claims keyed by provider subscription id; no userId" },
  // Company Monitoring children follow their account row, which is `delegate`
  // above. markOwnerDeleted / advanceAccountPurge owns their lifecycle; this
  // PR only refactored the entry point into applyOwnerDeletedFence and did not
  // change that cleanup's scope.
  { target: "companyMonitoringCompanies", action: "delegate", notes: "Via companyMonitoringAccounts purge" },
  { target: "companyMonitoringClaims", action: "delegate", notes: "Via companyMonitoringAccounts purge" },
  { target: "companyMonitoringEvidence", action: "delegate", notes: "Via companyMonitoringAccounts purge" },
  { target: "companyMonitoringCandidates", action: "delegate", notes: "Via companyMonitoringAccounts purge" },
  { target: "companyMonitoringAdmissionDecisions", action: "delegate", notes: "Via companyMonitoringAccounts purge" },
  { target: "companyMonitoringScanObligations", action: "delegate", notes: "Via companyMonitoringAccounts purge" },
  { target: "companyMonitoringScanReceiptLinks", action: "delegate", notes: "Via companyMonitoringAccounts purge" },
  { target: "companyMonitoringScanWorkItems", action: "delegate", notes: "Via companyMonitoringAccounts purge" },
  { target: "companyMonitoringXIdentities", action: "delegate", notes: "Via companyMonitoringAccounts purge" },
  { target: "companyMonitoringXEvidence", action: "delegate", notes: "Via companyMonitoringAccounts purge" },
  { target: "companyMonitoringXPostAliases", action: "delegate", notes: "Via companyMonitoringAccounts purge" },
] as const;

export const ERASE_WRITE_BUDGET = 64;

/**
 * How stale a `pending` deletion must be before it is treated as stalled and
 * its worker re-armed — by an entry point in `erase.ts` or by the sweeper cron
 * in `batches.ts`.
 *
 * Must stay above the longest legitimate gap between continuations (the
 * external retry ladder's max backoff) so a live retry is never doubled.
 */
export const PENDING_STALE_AFTER_MS = 10 * 60_000;

/** Delay before the sweep that removes briefs a racing compose left behind. */
export const BRIEF_SWEEP_DELAY_MS = 15 * 60_000;

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export function tombstoneUserId(userIdHash: string): string {
  return `deleted:${userIdHash}`;
}

export function mergeUniqueStrings(
  current: readonly string[] | undefined,
  extras: readonly string[],
): string[] {
  const seen = new Set(current ?? []);
  for (const value of extras) {
    if (value) seen.add(value);
  }
  return [...seen];
}

export function normalizeVerifiedEmail(
  email: string | undefined | null,
): string | undefined {
  if (typeof email !== "string") return undefined;
  const normalized = email.trim().toLowerCase();
  return normalized.length > 0 ? normalized : undefined;
}

// Deleted-account billing retention: Dodo customer contact data (email, name,
// phone, billing address) and amounts stay in our records so complaints,
// authority requests, and bookkeeping can still resolve who paid (owner
// decision 2026-09-21; Dodo is not the system of record). Only the internal
// World Monitor identity bridge is stripped — the signed Clerk userId and the
// checkout login-email bridge — because the retained userId tombstone
// (`deleted:<sha256>`) replaces the userId link and the customers row keeps
// the account email.
const INTERNAL_IDENTITY_KEYS = new Set([
  "wm_user_id", "wm_user_id_sig", "wm_login_email", "wm_login_email_sig",
]);
// The reason and comment a customer gives Dodo when cancelling are answers
// about the person, which the privacy policy promises to delete with the
// account. Amounts, ids, and periods stay as billing evidence.
const CANCELLATION_FEEDBACK_KEYS = new Set([
  "cancellation_feedback", "cancellation_comment",
]);

/**
 * Strip internal identity-bridge fields and cancellation feedback from
 * Dodo-shaped billing payloads while keeping amounts, ids, periods, and the
 * Dodo customer contact block.
 */
export function redactBillingPayload(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => redactBillingPayload(entry));
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  const source = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(source)) {
    const lower = key.toLowerCase();
    if (INTERNAL_IDENTITY_KEYS.has(lower) || CANCELLATION_FEEDBACK_KEYS.has(lower)) {
      continue;
    }
    out[key] = redactBillingPayload(nested);
  }
  return out;
}
