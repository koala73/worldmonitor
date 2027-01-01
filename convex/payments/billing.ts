/**
 * Billing queries and actions for subscription management.
 *
 * Provides:
 * - getSubscriptionForUser: authenticated query for frontend status display
 * - getCustomerByUserId: internal query for portal session creation
 * - getActiveSubscription: internal query for plan change validation
 * - getCustomerPortalUrl: authenticated action to create a Dodo Customer Portal session
 * - claimSubscription: mutation to migrate entitlements from anon ID to authed user
 */

import { assertAccountWritable, isAccountDeleting } from "../accountDeletion/guard";
import { redactBillingPayload, tombstoneUserId } from "../accountDeletion/registry";
import { ConvexError, v } from "convex/values";
import { action, mutation, query, internalAction, internalMutation, internalQuery, type ActionCtx, type MutationCtx, type QueryCtx } from "../_generated/server";
import { internal } from "../_generated/api";
import { APIConnectionTimeoutError, DodoPayments } from "dodopayments";
import type { Subscription as DodoSubscription } from "dodopayments/resources/subscriptions";
import type { DataModel, Doc, Id } from "../_generated/dataModel";
import type { FilterBuilder, NamedTableInfo } from "convex/server";
import { resolveUserId, requireUserId } from "../lib/auth";
import { getFeaturesForPlan, mergeEntitlementFeatures, rowFeatures } from "../lib/entitlements";
import { ANON_ID_V4_REGEX, verifyAnonClaimToken } from "../lib/identitySigning";
import { ResendSendError, sendResendEmail } from "../lib/resendEmail";
import { findEmailSuppression } from "../emailSuppressions";
import { PLAN_PRECEDENCE, PRODUCT_CATALOG, resolveProductToPlan } from "../config/productCatalog";
import { proActivationStepIdValidator } from "../constants";
import { EMAIL_AMBER, emailButton, emailCard, emailFrame, emailHeading, emailNote, emailParagraph, escapeEmailHtml } from "../../shared/email-frame";
import {
  accessEndAt,
  addonPlansBeside,
  billingDeletionForUser,
  failedRenewalAccessEndsAt,
  handleSubscriptionCancelled,
  handleSubscriptionExpired,
  handleSubscriptionPlanChanged,
  handleSubscriptionRenewed,
  hasAccessAt,
  isCancellationScheduled,
  isCoveringAt,
  isNewerEvent,
  paymentEventCustomerId,
  recomputeAcceptedBusinessInvitees,
  recomputeEntitlementFromAllSubs,
  resolveBillingRecipient,
  resolvePlanKey,
  revokeBusinessProGrantsForSubscription,
  type SubscriptionStatus,
} from "./subscriptionHelpers";
import { isDiscountRejection } from "./checkout";
import { isLikelyBillingEmailTypo } from "../lib/billingEmailTypo";
import { lookupVerifiedAccountEmail } from "../lib/notificationEmail";
import { activePromoFor, promoPriceCents } from "../../shared/promo-campaign";
import {
  CREDIT_CONFIRM_GRACE_MS,
  creditCodeExpiry,
  findPeriodPaymentId,
  paidPreTaxAmount,
  periodPriceShare,
  planChangeCreditBps,
  planChangeCreditCode,
  redactPlanChangeCreditCodes,
  startOfUtcDay,
} from "./planChangeCredit";

// ---------------------------------------------------------------------------
// Billing REST SDK client
// ---------------------------------------------------------------------------

/**
 * Returns the direct DodoPayments REST SDK client owned by this billing module.
 *
 * This client handles billing, customer portal, and subscription operations.
 * lib/dodo.ts independently owns direct REST checkout-session creation;
 * webhook verification lives in payments/webhookHandlers.ts.
 *
 * Canonical env var: DODO_API_KEY.
 */
export function getDodoClient(
  options: { timeout?: number; maxRetries?: number } = {},
): DodoPayments {
  const apiKey = process.env.DODO_API_KEY;
  if (!apiKey) {
    // Structured throw (object-typed `data`) so the client receives
    // `err.data.kind` instead of an opaque `[Request ID: X] Server Error`
    // (Convex's HTTP runtime drops `errorData` for string-data throws).
    // Surfaces a config drift bug at error level so on-call sees the real cause.
    throw new ConvexError({ kind: "DODO_API_KEY_MISSING" });
  }
  const isLive = process.env.DODO_PAYMENTS_ENVIRONMENT === "live_mode";
  return new DodoPayments({
    bearerToken: apiKey,
    ...(isLive ? {} : { environment: "test_mode" as const }),
    ...options,
  });
}

function compareEntitlementPlans(
  a: { planKey: string; validUntil: number },
  b: { planKey: string; validUntil: number },
): number {
  const tierDelta = getFeaturesForPlan(a.planKey).tier - getFeaturesForPlan(b.planKey).tier;
  if (tierDelta !== 0) return tierDelta;
  const rankDelta = (PLAN_PRECEDENCE[a.planKey] ?? 0) - (PLAN_PRECEDENCE[b.planKey] ?? 0);
  if (rankDelta !== 0) return rankDelta;
  return a.validUntil - b.validUntil;
}

// Max Dodo lookups attempted per action INVOCATION (each retrieve is a paid
// REST round-trip). The daily cron drains a larger backlog across continuation
// invocations (see MAX_CONTINUATIONS).
const DODO_RENEWAL_RECONCILIATION_BATCH_SIZE = 50;
// Max candidate rows the stale-scan query returns per call. Bounds each query's
// read cost. Continuations page forward via a currentPeriodEnd cursor (see the
// scheduling block), so a backlog larger than this — or a window fully within
// its backoff — no longer strands healthy rows behind it: the cursor advances
// past a drained/saturated window to the next one. The only repeated scan is
// re-reading the SAME window while draining its eligible rows in batches of
// `limit` (bounded by that window's eligible count), after which the cursor
// moves on.
const DODO_RENEWAL_RECONCILIATION_SCAN_LIMIT = 500;
const DODO_RENEWAL_RECONCILIATION_TIMEOUT_MS = 10_000;
// Wall-clock budget per invocation. Worst case a full batch of slow Dodo
// lookups (retry/timeout) could exceed Convex's 10-min action cap, so we bail
// with a summary and continuation-schedule the remainder well before it.
const DODO_RENEWAL_RECONCILIATION_TIME_BUDGET_MS = 8 * 60 * 1000;
// Hard ceiling on self-scheduled continuations per cron cycle. The chain is the
// initial invocation plus continuations at budget MAX_CONTINUATIONS-1..0, so it
// bounds total Dodo calls to (MAX_CONTINUATIONS + 1) * BATCH_SIZE and guarantees
// termination.
const DODO_RENEWAL_RECONCILIATION_MAX_CONTINUATIONS = 25;
// Backoff after a failed/no-progress reconcile attempt. The FIRST failure backs
// off only a few hours — enough to skip the rest of the current cron cycle's
// continuations (same `now`) but short enough that a transient Dodo error still
// gets retried at the very next daily run, so it does not over-delay a
// legitimate downgrade of a lapsed sub. Repeated failures then back off
// exponentially (2d, 4d, 8d, … capped) so a permanently-failing row is retried
// geometrically less often instead of hogging a scan slot every run.
const DODO_RENEWAL_RECONCILIATION_BACKOFF_FIRST_MS = 6 * 60 * 60 * 1000;
const DODO_RENEWAL_RECONCILIATION_BACKOFF_BASE_MS = 2 * 24 * 60 * 60 * 1000;
const DODO_RENEWAL_RECONCILIATION_BACKOFF_MAX_MS = 30 * 24 * 60 * 60 * 1000;

// Request-path renewal verification (#4770). Only subscriptions whose paid
// period ended in the last three days are eligible: this closes the daily-cron
// denial window without turning every long-lapsed request into a Dodo lookup.
const ON_DEMAND_RENEWAL_RECENT_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
// The gateway gives /api/internal-entitlements three seconds. Leave one second
// for Convex/query/mutation overhead and disable SDK retries below.
const ON_DEMAND_RENEWAL_TIMEOUT_MS = 2_000;
// A durable lease coalesces simultaneous route/API-key hits across action
// instances. It exceeds the provider timeout so a second request observes
// `pending` while the first owns the lookup.
const ON_DEMAND_RENEWAL_LEASE_MS = 15_000;
// Concurrent waiters retry against the leader's EXPECTED completion (provider
// timeout + Convex overhead), not the full lease: the lease is a crash-safety
// bound, and quoting it as Retry-After made a waiting paid client sit out 15s
// for a lookup that resolves in 2-3s. A stuck leader just means a few 1s polls
// until the lease reopens.
const ON_DEMAND_RENEWAL_EXPECTED_COMPLETION_MS = ON_DEMAND_RENEWAL_TIMEOUT_MS + 1_000;
// Transient failures are retryable, but no more than once per minute per
// subscription. The response carries the remaining cooldown to callers.
const ON_DEMAND_RENEWAL_FAILURE_COOLDOWN_MS = 60_000;
// If Dodo is reachable but still reports no covering period, avoid re-querying
// on every route hit. Organic webhooks clear this state immediately.
const ON_DEMAND_RENEWAL_LAPSED_COOLDOWN_MS = 5 * 60_000;
// A request that affirmatively resolves one subscription as non-covering can
// leave another recently-stale subscription to inspect. Tell the caller to
// retry promptly without starting a second provider call in this invocation.
const ON_DEMAND_RENEWAL_PROGRESS_RETRY_SECONDS = 1;

function reconcileBackoffMs(failureCount: number): number {
  if (failureCount <= 0) return 0;
  if (failureCount === 1) return DODO_RENEWAL_RECONCILIATION_BACKOFF_FIRST_MS;
  const exponent = Math.min(failureCount - 2, 5);
  return Math.min(
    DODO_RENEWAL_RECONCILIATION_BACKOFF_BASE_MS * 2 ** exponent,
    DODO_RENEWAL_RECONCILIATION_BACKOFF_MAX_MS,
  );
}

function isReconcileEligible(
  candidate: { lastReconcileAttemptAt?: number; reconcileFailureCount?: number },
  now: number,
): boolean {
  if (candidate.lastReconcileAttemptAt == null) return true;
  return now - candidate.lastReconcileAttemptAt >= reconcileBackoffMs(candidate.reconcileFailureCount ?? 0);
}

// Confirmation threshold before a definitive Dodo not-found downgrades the local
// row: only when the row ALREADY has >= this many recorded failures (i.e. this
// is at least the 2nd consecutive definitive 404, across >= 2 daily runs) do we
// expire it. Blocks a single flaky 404 from revoking a paying customer. The
// batch-level mass-404 circuit breaker (below) bounds the correlated case where
// a misconfig makes every live sub 404 at once.
const DODO_RENEWAL_TERMINAL_NOTFOUND_MIN_PRIOR_FAILURES = 1;

// Mass-404 circuit breaker: the max confirmed-not-found DOWNGRADES a single
// invocation will perform. Beyond `min(this, ceil(plannedAttempts / 2))` the run
// stops downgrading and routes the rest to the backoff path, on the theory that
// a whole batch 404ing is far more likely a wrong-environment/API-key misconfig
// than that many subscriptions genuinely vanishing at once. A real handful of
// deleted subs still gets cleaned; a config error downgrades at most the
// threshold before self-halting (and the loud console.error pages ops first).
const DODO_RENEWAL_MASS_NOTFOUND_ABSOLUTE_CAP = 5;

// A definitive "this subscription does not exist in Dodo" — the SDK throws
// `NotFoundError extends APIError<404>` (a `.status` of 404). Transient failures
// (network, timeout, 5xx, 429) carry a different/absent status and must stay on
// the backoff-and-retry path, never downgrade.
//
// Exported for #5380 census #10: every reconciliation test drives this through
// a hand-rolled `Object.assign(new Error(), { status })` stub, so nothing pinned
// it against the SDK's REAL error classes. It is the gate that decides whether a
// paying customer gets downgraded, so the vendor's error shape is a contract —
// see the real-instance table in convex/__tests__/webhook-rollback-boundaries.test.ts.
export function isDefinitiveDodoNotFound(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "status" in err &&
    (err as { status?: unknown }).status === 404
  );
}

const dodoReconciliationRemoteSubscriptionValidator = v.object({
  subscription_id: v.string(),
  product_id: v.string(),
  status: v.string(),
  previous_billing_date: v.union(v.string(), v.number()),
  next_billing_date: v.union(v.string(), v.number()),
  customer: v.optional(v.object({
    customer_id: v.optional(v.string()),
    email: v.optional(v.string()),
  })),
  metadata: v.optional(v.record(v.string(), v.string())),
  recurring_pre_tax_amount: v.optional(v.number()),
  currency: v.optional(v.string()),
  tax_inclusive: v.optional(v.boolean()),
  discount_id: v.optional(v.union(v.string(), v.null())),
  cancelled_at: v.optional(v.union(v.string(), v.number(), v.null())),
});

type DodoReconciliationRemoteSubscription = {
  subscription_id: string;
  product_id: string;
  status: string;
  previous_billing_date: string | number;
  next_billing_date: string | number;
  customer?: { customer_id?: string; email?: string };
  metadata?: Record<string, string>;
  recurring_pre_tax_amount?: number;
  currency?: string;
  tax_inclusive?: boolean;
  discount_id?: string | null;
  cancelled_at?: string | number | null;
};

type StaleActiveSubscriptionForRenewalReconciliation = {
  _id: Id<"subscriptions">;
  userId: string;
  dodoSubscriptionId: string;
  currentPeriodEnd: number;
  lastReconcileAttemptAt?: number;
  reconcileFailureCount?: number;
  reconcileNotFoundCount?: number;
};

type StaleActiveSubscriptionsPage = {
  page: StaleActiveSubscriptionForRenewalReconciliation[];
  continueCursor: string;
  isDone: boolean;
};

// Shared cooldown vocabulary for the on-demand renewal state machines below:
// a live pending lease, a failed-verification cooldown, or an affirmative
// lapse. Composed (not repeated) so a shape change propagates to every union.
type RenewalCooldownOutcome =
  | { kind: "pending"; retryAfterSeconds: number }
  | { kind: "failed"; retryAfterSeconds: number }
  | { kind: "lapsed" };

type OnDemandRenewalClaim =
  | {
      kind: "claimed";
      claimedAt: number;
      subscription: StaleActiveSubscriptionForRenewalReconciliation;
    }
  | RenewalCooldownOutcome
  | { kind: "not_applicable" };

type OnDemandRenewalCandidate = {
  _id: Id<"subscriptions">;
  planKey: string;
  currentPeriodEnd: number;
  renewalVerificationState?: "pending" | "failed" | "lapsed";
  renewalVerificationAttemptAt?: number;
};

type OnDemandRenewalCandidateSelection<T extends OnDemandRenewalCandidate> =
  | { kind: "candidate"; candidate: T }
  | RenewalCooldownOutcome;

type OnDemandRenewalResolution =
  | { kind: "active" }
  | { kind: "unresolved" }
  | RenewalCooldownOutcome;

type OnDemandRenewalResult =
  | { status: "active" }
  | { status: "subscription_lapsed" }
  | {
      status: "renewal_verification_pending" | "renewal_verification_failed";
      retryAfterSeconds: number;
    }
  | { status: "not_applicable" };

type ReconciliationSkipReason =
  | "local_missing"
  | "local_updated_concurrently"
  | "local_no_longer_stale"
  | "remote_not_newer";

type ReconciliationMutationResult =
  | {
      kind: "reconciled";
      status: SubscriptionStatus;
      planKey: string;
      currentPeriodEnd: number;
    }
  | { kind: "skipped"; reason: ReconciliationSkipReason };

type ReconciliationSummary = {
  inspected: number;
  reconciled: number;
  // Rows the reconciler downgraded to `expired` because a CONFIRMED terminal
  // Dodo not-found (>= 2 consecutive definitive 404s) proved the subscription no
  // longer exists — distinct from a transient lookup `failed`.
  expiredMissing: number;
  skipped: number;
  failed: number;
  limit: number;
  // hasMore can be true while continuationScheduled is false only in the
  // degenerate case handled by `windowSaturated` below (documented at the
  // scheduling guard in the action).
  hasMore: boolean;
  timeBudgetExhausted: boolean;
  // The scanned window was entirely within its reconcile backoff (all rows
  // ineligible). Surfaced so an operator can tell "cooldown-saturated" from
  // "nothing stale"; the action advances its scan cursor past the window.
  windowSaturated: boolean;
  continuationScheduled: boolean;
  failures: Array<{ dodoSubscriptionId: string; error: string }>;
};

function normalizeDodoStatus(status: string): SubscriptionStatus | null {
  switch (status) {
    case "active":
    case "on_hold":
    case "cancelled":
    case "expired":
      return status;
    case "failed":
      // Dodo `failed` = the subscription's mandate/payment permanently failed.
      // The SDK `SubscriptionStatus` union carries it separately from `expired`,
      // but locally it means the same thing: no longer covering. Map to
      // `expired` so `recomputeEntitlementFromAllSubs` downgrades the user
      // (a local-active row would otherwise keep full entitlement forever via
      // `isCoveringAt`).
      return "expired";
    case "paused":
      // Dodo revokes access on pause and sends no webhook, so reconciliation
      // is the only place a paused row stops covering. Not yet in the SDK's
      // `SubscriptionStatus` union.
      return "expired";
    default:
      // `pending` and any unknown status → caller skips + escalates. `pending`
      // is a real SDK status (initial payment in flight) but not a state we act
      // on from the reconciler.
      return null;
  }
}

function toReconciliationEpochMs(value: string | number, fieldName: string): number {
  const ms = typeof value === "number" ? value : new Date(value).getTime();
  if (!Number.isFinite(ms)) {
    throw new Error(`[billing/reconcile] invalid Dodo ${fieldName}: ${String(value)}`);
  }
  return ms;
}

function normalizeRemoteSubscription(
  remote: DodoSubscription | DodoReconciliationRemoteSubscription,
) {
  const status = normalizeDodoStatus(remote.status);
  if (!status) {
    return {
      kind: "skip" as const,
      reason: remote.status === "pending" ? ("pending" as const) : ("unsupported-status" as const),
      status: remote.status,
      dodoSubscriptionId: remote.subscription_id,
    };
  }

  const cancelledAt = remote.cancelled_at == null
    ? undefined
    : toReconciliationEpochMs(remote.cancelled_at, "cancelled_at");

  return {
    kind: "supported" as const,
    value: {
      dodoSubscriptionId: remote.subscription_id,
      productId: remote.product_id,
      status,
      currentPeriodStart: toReconciliationEpochMs(
        remote.previous_billing_date,
        "previous_billing_date",
      ),
      currentPeriodEnd: toReconciliationEpochMs(
        remote.next_billing_date,
        "next_billing_date",
      ),
      dodoCustomerId: remote.customer?.customer_id,
      cancelledAt,
      rawPayload: remote,
    },
  };
}

/**
 * Resolve the Dodo Customer Portal URL for a Clerk-authenticated user.
 *
 * Delegates the Dodo customer_id lookup to
 * `getDodoCustomerIdForUserPortal`, which is a 3-tier resolver biased
 * toward per-Clerk-userId evidence:
 *
 *   1. `subscriptions.dodoCustomerId` — the stable top-level column,
 *      preserved across lifecycle webhook patches by
 *      `mergeDodoCustomerId` in `subscriptionHelpers.ts`. Per-Clerk-
 *      userId by construction (sub rows are keyed by the HMAC-signed
 *      Clerk userId at checkout) and never patched away.
 *   2. `subscriptions.rawPayload.customer.customer_id` — fallback for
 *      rows that pre-date the column (deploy / backfill window).
 *   3. `customers.dodoCustomerId` for the SAME userId — last-resort
 *      rescue for pre-PR rows whose rawPayload was wiped by a
 *      lifecycle event before this PR shipped (matches by userId, so
 *      no silent cross-user re-attribution).
 *
 * Why not "customers row by userId" as the primary source: that table
 * races under concurrent webhooks. `subscriptionHelpers.ts:533-539`
 * patches the row's `userId` whenever a `subscription.active` event
 * arrives with a matching dodoCustomerId — same Dodo customer (one per
 * email, Dodo dedupes by email) bouncing between Clerk userIds when
 * one human checks out under multiple Clerk accounts. Tier 1+2 use
 * the per-Clerk-userId subscription rows precisely to avoid that
 * race. Tier 3 only kicks in when both sub-side tiers miss AND the
 * customers row's `userId` happens to match the requester.
 *
 * A per-user subscription identifies a candidate, not exclusive customer
 * ownership. The resolver rejects customers linked to another user before
 * this action creates a customer-wide portal session.
 *
 * WORLDMONITOR-R5: the original opaque `[Request ID: X] Server Error`
 * came from this path throwing on a missing customers row when both
 * the rawPayload and a same-user customers row still held the answer.
 */
export async function createCustomerPortalUrlForUser(
  ctx: Pick<ActionCtx, "runQuery">,
  userId: string,
): Promise<{ portal_url: string }> {
  const dodoCustomerId = await ctx.runQuery(
    internal.payments.billing.getDodoCustomerIdForUserPortal,
    { userId },
  );

  if (!dodoCustomerId) {
    // User has no subscription at all, or every sub's rawPayload lacks a
    // usable customer_id (very rare — would mean every webhook delivery
    // for this user dropped the customer field). Throw structured so
    // the client surfaces the existing "contact support" toast
    // (object-typed `data` so `err.data.kind` survives the wire — see
    // `api/_convex-error.js`).
    throw new ConvexError({ kind: "NO_CUSTOMER" });
  }

  const client = getDodoClient();
  let session;
  try {
    session = await client.customers.customerPortal.create(
      dodoCustomerId,
      { send_email: false },
    );
  } catch (err) {
    // The Dodo REST SDK throws a plain Error (APIError on a non-2xx Dodo
    // response, or a transport failure) when the portal-session create
    // fails. Convex's action runtime then masks any NON-ConvexError throw
    // as an opaque `[Request ID: X] Server Error`, dropping the real cause
    // from the wire — the exact opacity WORLDMONITOR-R5 fought for the
    // missing-customer path above (this was the last unwrapped throw site).
    // Re-throw as a structured ConvexError so the client receives
    // `err.data.kind === 'DODO_PORTAL_ERROR'` for proper Sentry
    // classification (browser → `extractBillingErrorKind` → tag
    // `billing_error_kind`; the user still falls back to the generic Dodo
    // portal), and log the underlying cause here so it survives in the
    // Convex function logs for server-side triage. WORLDMONITOR-ST.
    const cause = err instanceof Error ? err.message : String(err);
    console.error(
      `[billing] Dodo customer-portal create failed for customer ${dodoCustomerId}:`,
      cause,
    );
    throw new ConvexError({ kind: "DODO_PORTAL_ERROR" });
  }

  return { portal_url: session.link };
}

function getSubscriptionStatusPriority(status: string): number {
  switch (status) {
    case "active":
      return 0;
    case "on_hold":
      return 1;
    case "cancelled":
      return 2;
    default:
      return 3;
  }
}

function getSubscriptionSelectionPriority(
  subscription: Pick<Doc<"subscriptions">, "status" | "currentPeriodEnd">,
  at: number,
): number {
  if (subscription.status === "active") return 0;
  if (isCoveringAt(subscription, at)) {
    return subscription.status === "on_hold" ? 1 : 2;
  }
  return 3;
}

function compareSubscriptionsForSelection(
  a: Pick<Doc<"subscriptions">, "status" | "currentPeriodEnd" | "updatedAt">,
  b: Pick<Doc<"subscriptions">, "status" | "currentPeriodEnd" | "updatedAt">,
  at: number,
): number {
  const priorityDelta =
    getSubscriptionSelectionPriority(a, at) - getSubscriptionSelectionPriority(b, at);
  if (priorityDelta !== 0) return priorityDelta;
  if (a.currentPeriodEnd !== b.currentPeriodEnd) {
    return b.currentPeriodEnd - a.currentPeriodEnd;
  }
  return b.updatedAt - a.updatedAt;
}

// Pro Business buyers get the same day-0 activation interstitial as Pro
// (KTD9) — the tier is a larger Pro, not a separate product line. Mirrored by
// the client allowlist in src/services/pro-activation-state.ts.
function isProActivationPlan(planKey: string): boolean {
  return (
    planKey === "pro_monthly" ||
    planKey === "pro_monthly_mcp" ||
    planKey === "pro_annual" ||
    planKey === "pro_business_monthly" ||
    planKey === "pro_business_annual"
  );
}

function isFirstBillingCycle(
  subscription: {
    _creationTime: number;
    currentPeriodStart: number;
    currentPeriodEnd: number;
  },
): boolean {
  // Convex creates the row from the first subscription.active webhook and
  // preserves that system timestamp across renewals. A renewal advances
  // currentPeriodStart beyond _creationTime, while the initial cycle contains
  // the creation timestamp inside its [start, end) bounds.
  return (
    subscription._creationTime >= subscription.currentPeriodStart &&
    subscription._creationTime < subscription.currentPeriodEnd
  );
}

const PRO_ACTIVATION_CLAIM_TTL_MS = 30 * 1000;

async function hasActivatedServerProFunctionality(
  ctx: QueryCtx | MutationCtx,
  userId: string,
): Promise<boolean> {
  const [channels, rules, apiKeys, mcpTokens] = await Promise.all([
    ctx.db
      .query("notificationChannels")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect(),
    ctx.db
      .query("alertRules")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect(),
    ctx.db
      .query("userApiKeys")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .collect(),
    ctx.db
      .query("mcpProTokens")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .collect(),
  ]);

  const verifiedChannels = new Set(
    channels
      .filter((channel) => channel.verified)
      .map((channel) => channel.channelType),
  );
  const hasConfiguredDelivery = rules.some(
    (rule) =>
      rule.enabled &&
      rule.channels.some((channelType) => verifiedChannels.has(channelType)),
  );
  const hasApiSetup = apiKeys.some((key) => key.revokedAt === undefined);
  const hasMcpSetup = mcpTokens.some(
    (token) => token.revokedAt === undefined && token.lastUsedAt !== undefined,
  );
  return hasConfiguredDelivery || hasApiSetup || hasMcpSetup;
}

/**
 * The one presentation row for a subscription in a given cohort (#5621).
 *
 * `cohort: undefined` is the markerless retro backfill — the lease-bearing
 * cohort, and the only one that existed before day-0 instrumentation, so this
 * keeps matching every pre-#5621 row without a backfill. "day0" is the
 * post-checkout welcome session, which carries its own row so it can never
 * consume the retro lease.
 */
async function activationPresentationForCohort(
  ctx: QueryCtx | MutationCtx,
  subscriptionId: Id<"subscriptions">,
  cohort: "day0" | undefined,
): Promise<Doc<"proActivationPresentations"> | null> {
  return await ctx.db
    .query("proActivationPresentations")
    .withIndex("by_subscription_cohort", (q) =>
      q.eq("subscriptionId", subscriptionId).eq("cohort", cohort),
    )
    .first();
}

async function hasConfirmedActivationPresentation(
  ctx: QueryCtx | MutationCtx,
  subscriptionId: Id<"subscriptions">,
): Promise<boolean> {
  // Retro cohort ONLY. A day-0 row means the subscriber saw the welcome flow,
  // not that the backfill fired — and after #5600 (a day-0 cohort whose every
  // write 403'd) the backfill is exactly the recovery path those subscribers
  // still need. `claimProActivationPresentation` re-checks real activation, so
  // anyone whose day-0 session actually stuck is filtered out there.
  const presentation = await activationPresentationForCohort(ctx, subscriptionId, undefined);
  // Pending leases arbitrate at the claim mutation. Keeping the reactive
  // eligibility verdict true until presentation is confirmed lets a losing
  // browser retry if the winner crashes and the short lease expires.
  return presentation?.presentedAt !== undefined;
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

/**
 * Returns the most recent subscription for a given user, enriched with
 * the plan's display name from the productPlans table.
 *
 * Used by the frontend billing UI to show current plan status.
 */
export const getSubscriptionForUser = query({
  args: {},
  handler: async (ctx) => {
    const userId = await resolveUserId(ctx);
    if (!userId) {
      return null;
    }

    // Fetch all subscriptions for user and prefer current coverage over ended rows.
    // Avoids a newer ended row hiding an active subscription, or a stale hold
    // hiding a cancelled subscription that is still paid through.
    const allSubs = await ctx.db
      .query("subscriptions")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .take(50);

    if (allSubs.length === 0) return null;

    const now = Date.now();
    // Match checkout's index order before sorting for the billing display.
    const starter = selectPlanChangeCandidate("api_starter", allSubs, now);
    const apiStarterOfferPeriod: "annual" | "monthly" | null = starter.ok
      ? (starter.toPlanKey === "api_starter_annual" ? "annual" : "monthly")
      : (API_STARTER_NOT_SWITCHABLE.has(starter.reason) ? "monthly" : null);
    allSubs.sort((a, b) => compareSubscriptionsForSelection(a, b, now));

    // Safe: we checked length > 0 above
    const subscription = allSubs[0]!;

    // Look up display name from productPlans
    const productPlan = await ctx.db
      .query("productPlans")
      .withIndex("by_planKey", (q) => q.eq("planKey", subscription.planKey))
      .first();
    const firstProBillingCycle =
      isProActivationPlan(subscription.planKey) &&
      isFirstBillingCycle(subscription) &&
      isCoveringAt(subscription, now);
    const activationOnboardingEligible =
      firstProBillingCycle &&
      !(await hasConfirmedActivationPresentation(ctx, subscription._id));
    const billingEmail = await resolveBillingRecipient(ctx, subscription);
    // Only a hard bounce, and only while the row still gets billing mail. A
    // complaint or manual suppression is not something a new address repairs,
    // and an ended subscription has no receipts or payment alerts to lose.
    const billingEmailBounced =
      (subscription.status === "active" || subscription.status === "on_hold") &&
      billingEmail !== "" &&
      (await findEmailSuppression(ctx, billingEmail))?.reason === "bounce";

    return {
      // Purpose-built opaque identity for Pro Activation fire-once keying.
      // Never expose/store the provider subscription id in browser storage.
      // A new subscription row gets a new Convex id, so win-backs re-onboard.
      activationKey: subscription._id,
      apiStarterOfferPeriod,
      // Markerless cohort candidate for Pro Activation. This deliberately
      // exposes no billing dates or provider ids. The atomic claim mutation
      // re-checks delivery/API/MCP activation immediately before opening,
      // keeping the reactive billing watch independent of those collections.
      activationOnboardingEligible,
      planKey: subscription.planKey,
      displayName: productPlan?.displayName ?? subscription.planKey,
      status: subscription.status,
      currentPeriodEnd: subscription.currentPeriodEnd,
      // A portal cancel stays `active` until period end; without this the
      // settings panel shows "Renews" to a user who just cancelled.
      cancelAtPeriodEnd: isCancellationScheduled(subscription),
      // #4771: request-path renewal verification verdict (#4770), so the
      // frontend can show "verifying your renewal" instead of a generic
      // Upgrade CTA when local paid evidence goes stale. Normalized to null
      // (not undefined) for a stable wire shape.
      renewalVerificationState: subscription.renewalVerificationState ?? null,
      // The address dunning would mail (same resolution), so the banner can
      // name it, and whether Resend hard-bounced it. The welcome email bounces
      // within seconds of a typo'd checkout, so this is known before any
      // renewal fails.
      billingEmail: billingEmail || null,
      billingEmailBounced,
    };
  },
});

/**
 * Atomically re-check markerless eligibility and reserve the interstitial for
 * one browser. The short lease expires if the browser crashes before render.
 */
export const claimProActivationPresentation = mutation({
  args: {
    activationKey: v.id("subscriptions"),
    claimNonce: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = await requireUserId(ctx);
    await assertAccountWritable(ctx, userId);
    const now = Date.now();
    const subscription = await ctx.db.get(args.activationKey);
    if (
      subscription === null ||
      subscription.userId !== userId ||
      !isProActivationPlan(subscription.planKey) ||
      !isFirstBillingCycle(subscription) ||
      !isCoveringAt(subscription, now) ||
      await hasActivatedServerProFunctionality(ctx, userId)
    ) {
      return { status: "not_eligible" as const };
    }

    const existing = await activationPresentationForCohort(ctx, args.activationKey, undefined);
    if (existing?.presentedAt !== undefined) {
      return { status: "already_presented" as const };
    }
    if (
      existing &&
      existing.claimNonce !== args.claimNonce &&
      now - existing.claimedAt <= PRO_ACTIVATION_CLAIM_TTL_MS
    ) {
      return { status: "already_claimed" as const };
    }

    if (existing) {
      await ctx.db.patch(existing._id, {
        claimNonce: args.claimNonce,
        claimedAt: now,
        presentedAt: undefined,
      });
    } else {
      await ctx.db.insert("proActivationPresentations", {
        userId,
        subscriptionId: args.activationKey,
        claimNonce: args.claimNonce,
        claimedAt: now,
      });
    }
    return { status: "claimed" as const };
  },
});

const PRO_ACTIVATION_OUTCOME_TRACKING_VERSION = 1 as const;

/** Confirm that the browser holding the claim actually rendered the flow. */
export const confirmProActivationPresentation = mutation({
  args: {
    activationKey: v.id("subscriptions"),
    claimNonce: v.string(),
    // Optional for mixed deploys: legacy clients can still confirm presentation
    // without marking their row as outcome-aware.
    outcomeTrackingVersion: v.optional(v.literal(1)),
  },
  handler: async (ctx, args) => {
    const userId = await requireUserId(ctx);
    await assertAccountWritable(ctx, userId);
    // Retro cohort only: presentation confirmation is the lease handshake, and
    // the day-0 path has no lease to confirm.
    const presentation = await activationPresentationForCohort(ctx, args.activationKey, undefined);
    if (
      presentation === null ||
      presentation.userId !== userId ||
      presentation.claimNonce !== args.claimNonce
    ) {
      return false;
    }
    if (
      presentation.presentedAt === undefined ||
      (
        args.outcomeTrackingVersion === PRO_ACTIVATION_OUTCOME_TRACKING_VERSION &&
        presentation.outcomeTrackingVersion !== PRO_ACTIVATION_OUTCOME_TRACKING_VERSION
      )
    ) {
      await ctx.db.patch(presentation._id, {
        ...(presentation.presentedAt === undefined ? { presentedAt: Date.now() } : {}),
        ...(args.outcomeTrackingVersion === PRO_ACTIVATION_OUTCOME_TRACKING_VERSION
          ? { outcomeTrackingVersion: PRO_ACTIVATION_OUTCOME_TRACKING_VERSION }
          : {}),
      });
    }
    return true;
  },
});

// One progress write per allowed step, plus one for the client-only About-you
// step (#10043: the wizard records progress when it resolves, though its
// outcome is never persisted), plus one extra for a mid-flow permission denial
// (the alerts step flushes its `blocked` outcome the instant the browser
// refuses, before the user advances past it — #5617), plus one final write on
// exit. Keep the cap derived from the same validator used by the mutation and
// schema so their accepted step set cannot drift from this bound.
const CLIENT_ONLY_PRO_ACTIVATION_STEP_COUNT = 1;
const MAX_PRO_ACTIVATION_OUTCOME_REVISION =
  proActivationStepIdValidator.members.length + CLIENT_ONLY_PRO_ACTIVATION_STEP_COUNT + 2;
const MAX_PRO_ACTIVATION_SESSION_FUTURE_SKEW_MS = 5 * 60 * 1000;
// Bounds the per-row list of skew-refused nonces; one subscription sees a
// handful of day-0 sessions, so older entries are dropped first.
const MAX_PRO_ACTIVATION_UNORDERED_NONCES = 8;

/**
 * Open the day-0 (post-checkout) activation record (#5621).
 *
 * Unlike the retro cohort this is NOT a lease: the day-0 flow's fire-once is
 * the browser-local checkout marker, and the welcome interstitial must open
 * even when this write fails. It exists purely so an abandoned or
 * all-writes-failed day-0 session is still a queryable row rather than an
 * absence that has to be reconstructed from Umami sessions (#5600).
 *
 * Ownership moves to the newest session because only one un-finalized day-0
 * row exists per subscription; a session that already exited is frozen and
 * takes precedence over a late re-open (e.g. the finish-setup chip).
 * Sessions are ordered by their client-captured start time, then by nonce for
 * a deterministic equal-time tie. That total order prevents an older delayed
 * request from erasing a newer session's progress and cannot oscillate when
 * two independent clients start in the same millisecond. During mixed deploys,
 * a client without sessionStartedAt may create or replay its own row but cannot
 * displace a different owner; every explicitly ordered session outranks it.
 */
export const openProActivationDay0Presentation = mutation({
  args: {
    activationKey: v.id("subscriptions"),
    claimNonce: v.string(),
    sessionStartedAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const userId = await requireUserId(ctx);
    await assertAccountWritable(ctx, userId);
    const subscription = await ctx.db.get(args.activationKey);
    // Ownership and plan identity only. Deliberately NOT gated on
    // isFirstBillingCycle/isCoveringAt like the retro claim is: those decide
    // whether to OFFER onboarding, and the day-0 flow has already been shown
    // by the time this runs. Refusing on a clock or webhook skew would
    // re-create the blind spot this record exists to close.
    if (
      subscription === null ||
      subscription.userId !== userId ||
      !isProActivationPlan(subscription.planKey)
    ) {
      return { status: "not_eligible" as const };
    }

    const now = Date.now();
    if (
      args.sessionStartedAt !== undefined &&
      (!Number.isSafeInteger(args.sessionStartedAt) || args.sessionStartedAt <= 0)
    ) {
      throw new ConvexError("activation session start must be a positive safe integer");
    }
    // A start time past the skew allowance comes from a device whose clock
    // runs fast. Throwing would leave that subscriber with no row at all, so
    // the session is handled as unordered: it can open or replay its own row
    // but never outranks another session, and the future value is not stored.
    // The nonce is remembered on the row, because the same start replayed a
    // few minutes later falls inside the window and would otherwise be
    // trusted as an order it was refused the first time.
    const orderDropped =
      args.sessionStartedAt !== undefined &&
      args.sessionStartedAt > now + MAX_PRO_ACTIVATION_SESSION_FUTURE_SKEW_MS;

    const existing = await activationPresentationForCohort(ctx, args.activationKey, "day0");
    const knownUnordered = existing?.unorderedClaimNonces ?? [];
    const unordered = orderDropped || knownUnordered.includes(args.claimNonce);
    const sessionStartedAt = unordered ? undefined : args.sessionStartedAt;
    const unorderedClaimNonces = orderDropped && !knownUnordered.includes(args.claimNonce)
      ? [...knownUnordered, args.claimNonce].slice(-MAX_PRO_ACTIVATION_UNORDERED_NONCES)
      : undefined;

    if (existing === null) {
      await ctx.db.insert("proActivationPresentations", {
        userId,
        subscriptionId: args.activationKey,
        cohort: "day0",
        claimNonce: args.claimNonce,
        claimedAt: now,
        ...(sessionStartedAt !== undefined
          ? { sessionStartedAt }
          : {}),
        ...(unorderedClaimNonces !== undefined ? { unorderedClaimNonces } : {}),
        // Day-0 has no confirm handshake, so presentation is recorded here —
        // before the interstitial renders — to keep a subscriber who closes
        // the tab immediately inside the cohort instead of invisible.
        presentedAt: now,
        outcomeTrackingVersion: PRO_ACTIVATION_OUTCOME_TRACKING_VERSION,
      });
      return { status: "opened" as const };
    }
    if (existing.exitedAt !== undefined) {
      return { status: "already_recorded" as const };
    }
    if (unorderedClaimNonces !== undefined) {
      await ctx.db.patch(existing._id, { unorderedClaimNonces });
    }
    if (existing.claimNonce === args.claimNonce) {
      if (
        existing.sessionStartedAt !== undefined &&
        sessionStartedAt !== undefined &&
        existing.sessionStartedAt !== sessionStartedAt
      ) {
        throw new ConvexError(
          "activation session nonce cannot change its start order",
        );
      }
      // Mixed-deploy compatibility: attach the explicit order to an unfinished
      // row opened by this same session before the field was deployed.
      if (
        existing.sessionStartedAt === undefined &&
        sessionStartedAt !== undefined
      ) {
        await ctx.db.patch(existing._id, {
          sessionStartedAt,
        });
      }
      return { status: "opened" as const };
    }
    if (existing.claimNonce !== args.claimNonce) {
      // A cached client without sessionStartedAt can replay its own nonce (the
      // branch above) but cannot establish that a different session is newer,
      // so it must never reset another owner's progress. Any explicit order is
      // newer than a legacy row; two explicit sessions use nonce only for the
      // deterministic equal-time tie.
      const existingOrder = existing.sessionStartedAt;
      const incomingOrder = sessionStartedAt;
      const incomingIsNewer =
        incomingOrder !== undefined &&
        (
          existingOrder === undefined ||
          incomingOrder > existingOrder ||
          (
            incomingOrder === existingOrder &&
            args.claimNonce > existing.claimNonce
          )
        );
      if (!incomingIsNewer) {
        return { status: "superseded" as const };
      }
      // A strictly newer session (or the deterministic winner of an equal-time
      // tie) supersedes an abandoned one. Reset the full snapshot so the new
      // session neither inherits stale classifications nor has its revisions
      // (which restart at 1) rejected by the monotonic guard below.
      await ctx.db.patch(existing._id, {
        claimNonce: args.claimNonce,
        claimedAt: now,
        sessionStartedAt,
        presentedAt: now,
        confirmedSteps: undefined,
        skippedSteps: undefined,
        blockedSteps: undefined,
        failedSteps: undefined,
        outcomeRevision: undefined,
        outcomeUpdatedAt: undefined,
        outcomeTrackingVersion: PRO_ACTIVATION_OUTCOME_TRACKING_VERSION,
      });
    }
    return { status: "opened" as const };
  },
});

/**
 * Persist a monotonic snapshot of the wizard outcome (#5582). Progress writes
 * happen as steps resolve so a lost exit cannot censor disengaged sessions;
 * the final write sets `exitedAt` and freezes the record. Invalid,
 * overlapping, stale, and replayed classifications are rejected.
 */
export const recordProActivationOutcome = mutation({
  args: {
    activationKey: v.id("subscriptions"),
    claimNonce: v.string(),
    // Which cohort's row this snapshot belongs to (#5621). Absent = the retro
    // backfill, so clients from before day-0 instrumentation keep writing to
    // the row they always wrote to.
    cohort: v.optional(v.literal("day0")),
    confirmedSteps: v.array(proActivationStepIdValidator),
    skippedSteps: v.array(proActivationStepIdValidator),
    // Optional for mixed deploys (#5617): a client from before the blocked
    // bucket existed sends only the original three, and genuinely has no
    // blocked steps to report — it classified them as skips.
    blockedSteps: v.optional(v.array(proActivationStepIdValidator)),
    failedSteps: v.array(proActivationStepIdValidator),
    revision: v.number(),
    finalized: v.boolean(),
  },
  handler: async (ctx, args) => {
    const userId = await requireUserId(ctx);
    await assertAccountWritable(ctx, userId);
    const presentation = await activationPresentationForCohort(
      ctx,
      args.activationKey,
      args.cohort,
    );
    if (
      presentation === null ||
      presentation.userId !== userId ||
      presentation.claimNonce !== args.claimNonce ||
      presentation.exitedAt !== undefined
    ) {
      return false;
    }

    if (
      !Number.isSafeInteger(args.revision) ||
      args.revision < 1 ||
      args.revision > MAX_PRO_ACTIVATION_OUTCOME_REVISION
    ) {
      throw new ConvexError(
        `activation outcome revision must be an integer from 1 to ${MAX_PRO_ACTIVATION_OUTCOME_REVISION}`,
      );
    }
    const allSteps = [
      ...args.confirmedSteps,
      ...args.skippedSteps,
      ...(args.blockedSteps ?? []),
      ...args.failedSteps,
    ];
    if (
      allSteps.length > proActivationStepIdValidator.members.length ||
      new Set(allSteps).size !== allSteps.length
    ) {
      throw new ConvexError(
        `activation outcome buckets must be disjoint and contain at most ${proActivationStepIdValidator.members.length} steps`,
      );
    }
    if (args.revision <= (presentation.outcomeRevision ?? 0)) {
      return false;
    }

    const now = Date.now();
    await ctx.db.patch(presentation._id, {
      confirmedSteps: args.confirmedSteps,
      skippedSteps: args.skippedSteps,
      // Written straight from the arg, NOT coerced to []. Convex removes a
      // field patched as `undefined`, so a client too old to report blocked
      // steps leaves the field ABSENT ("could not report") instead of claiming
      // "none were blocked" — a claim that is actively false for that client,
      // which classified denials as skips. Absent is also what lets an analyst
      // exclude those rows from a denial rate. Every snapshot stays a full
      // replacement either way: an explicit [] clears, and so does absence.
      blockedSteps: args.blockedSteps,
      failedSteps: args.failedSteps,
      outcomeRevision: args.revision,
      outcomeUpdatedAt: now,
      outcomeTrackingVersion: PRO_ACTIVATION_OUTCOME_TRACKING_VERSION,
      ...(presentation.presentedAt === undefined ? { presentedAt: now } : {}),
      ...(args.finalized ? { exitedAt: now } : {}),
    });
    return true;
  },
});

/**
 * Internal query to retrieve a customer record by userId.
 *
 * NOTE: As of WORLDMONITOR-R5 follow-up, this is no longer used by the
 * Manage Billing flow — see `getDodoCustomerIdForUserPortal` below for
 * the rationale. Still consumed by callers that legitimately want the
 * customers row (broadcast paid-set membership, comp-grant lookups,
 * etc.); those tolerate the latest-writer-wins quirk on shared-email
 * Dodo customers because they only need "is this user a paid customer
 * at all", not "which Dodo customer should the portal session open
 * for this specific Clerk userId".
 */
export const getCustomerByUserId = internalQuery({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    // Use .first() instead of .unique() — defensive against duplicate customer rows
    return await ctx.db
      .query("customers")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .first();
  },
});

async function requireExclusivePortalCustomer(
  ctx: QueryCtx,
  userId: string,
  customerId: string,
): Promise<string> {
  const deletedOwner = await ctx.db.query("deletedSubscriptionCustomers")
    .withIndex("by_customer_user", (q) => q.eq("dodoCustomerId", customerId))
    .filter((q) => q.neq(q.field("userId"), userId))
    .first();
  if (deletedOwner) {
    throw new ConvexError({ kind: "NO_CUSTOMER", reason: "SHARED_CUSTOMER" });
  }
  const linkedSubscription = await ctx.db.query("subscriptions")
    .withIndex("by_dodoCustomerId", (q) => q.eq("dodoCustomerId", customerId))
    .filter((q) => q.neq(q.field("userId"), userId))
    .first();
  const linkedCustomer = await ctx.db.query("customers")
    .withIndex("by_dodoCustomerId", (q) => q.eq("dodoCustomerId", customerId))
    .filter((q) => q.neq(q.field("userId"), userId))
    .first();
  if (linkedSubscription || linkedCustomer) {
    throw new ConvexError({ kind: "NO_CUSTOMER", reason: "SHARED_CUSTOMER" });
  }

  // A Pro pass sale writes no subscription or customers row, so a pass
  // buyer's ownership of the Dodo customer lives only in paymentEvents.
  // Without this check, a later checkout under the pass buyer's email (Dodo
  // reuses one customer per email, and the checkout email is editable) would
  // open the pass buyer's invoices to the other account. Only settled money
  // counts as ownership: a declined or abandoned attempt leaves no invoice to
  // protect, and counting it would let anyone lock an owner out of Manage
  // Billing with one failed card under the owner's email.
  const isSettled = (q: FilterBuilder<NamedTableInfo<DataModel, "paymentEvents">>) => q.or(
    q.eq(q.field("status"), "succeeded"),
    q.eq(q.field("status"), "dispute_opened"),
    q.eq(q.field("status"), "dispute_won"),
    q.eq(q.field("status"), "dispute_lost"),
    q.eq(q.field("status"), "dispute_closed"),
  );
  const linkedPayment = await ctx.db.query("paymentEvents")
    .withIndex("by_dodoCustomerId", (q) => q.eq("dodoCustomerId", customerId))
    .filter((q) => q.and(q.neq(q.field("userId"), userId), isSettled(q)))
    .first();
  if (linkedPayment) {
    throw new ConvexError({ kind: "NO_CUSTOMER", reason: "SHARED_CUSTOMER" });
  }
  // Rows written before paymentEvents.dodoCustomerId existed carry the id
  // only in rawPayload. Once backfillPaymentEventDodoCustomerId has run, this
  // reads only the few rows whose payload has no customer at all.
  const legacyPayment = await ctx.db.query("paymentEvents")
    .withIndex("by_dodoCustomerId", (q) => q.eq("dodoCustomerId", undefined))
    .filter((q) => q.and(
      q.neq(q.field("userId"), userId),
      q.eq(q.field("rawPayload.customer.customer_id"), customerId),
      isSettled(q),
    ))
    .first();
  if (legacyPayment) {
    throw new ConvexError({ kind: "NO_CUSTOMER", reason: "SHARED_CUSTOMER" });
  }
  // A payment-link sale carries no signed owner, so it settles in
  // unattributedPaymentEvents instead of paymentEvents. Until an operator
  // attributes it to this caller, someone else paid under this customer.
  const heldPayment = await ctx.db.query("unattributedPaymentEvents")
    .withIndex("by_dodoCustomerId_lastSeenAt", (q) => q.eq("dodoCustomerId", customerId))
    .filter((q) => q.and(
      q.eq(q.field("charged"), true),
      q.neq(q.field("resolvedUserId"), userId),
    ))
    .first();
  if (heldPayment) {
    throw new ConvexError({ kind: "NO_CUSTOMER", reason: "SHARED_CUSTOMER" });
  }

  // Legacy rows can identify the customer only in rawPayload. Keep this
  // check until all legacy customer IDs have been backfilled; never limit
  // by subscription status because ended subscriptions still expose invoices.
  for (const missingId of [undefined, ""] as const) {
    const legacyOwner = await ctx.db.query("subscriptions")
      .withIndex("by_dodoCustomerId", (q) => q.eq("dodoCustomerId", missingId))
      .filter((q) => q.and(
        q.neq(q.field("userId"), userId),
        q.eq(q.field("rawPayload.customer.customer_id"), customerId),
      ))
      .first();
    if (legacyOwner) {
      throw new ConvexError({ kind: "NO_CUSTOMER", reason: "SHARED_CUSTOMER" });
    }
  }
  return customerId;
}

/**
 * Resolve the Dodo customer_id this user's "Manage Billing" click
 * should open a portal session for.
 *
 * Three-tier resolution, preferring per-Clerk-user evidence:
 *   1. `subscriptions.dodoCustomerId` — the stable top-level column
 *      written by the webhook handler and preserved across lifecycle
 *      patches via `mergeDodoCustomerId` in `subscriptionHelpers.ts`.
 *      Per-Clerk-userId by construction (subscription rows are keyed
 *      by the HMAC-signed userId at checkout).
 *   2. `subscriptions.rawPayload.customer.customer_id` — fallback for
 *      rows that pre-date the schema change AND whose rawPayload still
 *      carries the customer field (covers the deploy / backfill window).
 *   3. `customers.dodoCustomerId` for the SAME userId — last-resort
 *      fallback for the pre-PR pathological case: a row whose
 *      rawPayload was wiped by a lifecycle event BEFORE the schema
 *      change, leaving neither tier 1 nor tier 2 with data. The
 *      customers row may have been re-attributed under webhook race
 *      (latest-writer-wins on `subscriptionHelpers.ts:533-539`), but
 *      when it DOES match the requesting userId, it's the best
 *      remaining signal — better than NO_CUSTOMER for a paying user.
 *
 * Subscription preference (within tier 1+2): active → paid-through
 * on_hold → paid-through cancelled → ended; tie-break by latest period end,
 * then newest `updatedAt`. A given userId may have multiple subscription rows
 * over time (cancelled + new), so sorting is required — there's no per-userId
 * uniqueness invariant.
 *
 * Returns null only when all three tiers fail (no subs at all OR no
 * customer_id anywhere across subs/customers). Caller throws
 * NO_CUSTOMER → client surfaces the "contact support" toast. A candidate
 * linked to another user throws NO_CUSTOMER with reason SHARED_CUSTOMER.
 */
export const getDodoCustomerIdForUserPortal = internalQuery({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    const subs = await ctx.db
      .query("subscriptions")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .take(50);

    if (subs.length > 0) {
      const now = Date.now();
      const sorted = [...subs].sort((a, b) =>
        compareSubscriptionsForSelection(a, b, now),
      );

      for (const sub of sorted) {
        // Tier 1: stable column populated by the webhook handler.
        if (typeof sub.dodoCustomerId === "string" && sub.dodoCustomerId.length > 0) {
          return requireExclusivePortalCustomer(ctx, args.userId, sub.dodoCustomerId);
        }
        // Tier 2: rawPayload fallback for pre-schema-change rows whose
        // rawPayload still carries the customer field.
        const payload = sub.rawPayload as
          | { customer?: { customer_id?: unknown } }
          | null
          | undefined;
        const id = payload?.customer?.customer_id;
        if (typeof id === "string" && id.length > 0) {
          return requireExclusivePortalCustomer(ctx, args.userId, id);
        }
      }
    }

    // Tier 3: same-user customers row fallback. Covers pre-PR rows that
    // had their rawPayload wiped by a lifecycle event before the
    // schema change shipped — neither sub-side tier has data, but the
    // customers row may still hold a usable `dodoCustomerId` for this
    // exact userId. Skipped if a different Clerk user currently owns
    // the row (cross-user race) — that's a refusal-to-impersonate, not
    // a fallback we should bridge silently.
    const customer = await ctx.db
      .query("customers")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .first();
    if (
      customer &&
      typeof customer.dodoCustomerId === "string" &&
      customer.dodoCustomerId.length > 0
    ) {
      return requireExclusivePortalCustomer(ctx, args.userId, customer.dodoCustomerId);
    }

    return null;
  },
});

export const listStaleActiveSubscriptionsForRenewalReconciliation = internalQuery({
  args: {
    now: v.number(),
    scanLimit: v.number(),
    // Opaque Convex pagination cursor threaded through continuations so a cron
    // cycle pages forward by DOCUMENT POSITION rather than by currentPeriodEnd.
    // Position-based paging is why >scanLimit rows sharing one currentPeriodEnd
    // (a tie) can't strand rows behind them, and why a page fully consumed or
    // fully backed-off is skipped without re-scanning. `null` (or omitted)
    // starts from the beginning of the stale set.
    cursor: v.optional(v.union(v.string(), v.null())),
  },
  handler: async (ctx, args) => {
    const result = await ctx.db
      .query("subscriptions")
      // Reuses the by_status_currentPeriodEnd index added by the dunning/
      // winback work (#4935) — same ["status","currentPeriodEnd"] shape, so
      // no duplicate index is needed. The cron pages by opaque Convex cursor
      // (position-based), so the index range is just the stale-active window.
      .withIndex("by_status_currentPeriodEnd", (q) =>
        q.eq("status", "active").lt("currentPeriodEnd", args.now),
      )
      .order("asc")
      .paginate({ cursor: args.cursor ?? null, numItems: args.scanLimit });
    // Slim projection — the action only needs identity + the reconcile
    // bookkeeping fields to decide eligibility. Dropping `rawPayload` (v.any(),
    // potentially large) keeps the query→action transfer bounded.
    return {
      page: result.page.map((row) => ({
        _id: row._id,
        userId: row.userId,
        dodoSubscriptionId: row.dodoSubscriptionId,
        currentPeriodEnd: row.currentPeriodEnd,
        lastReconcileAttemptAt: row.lastReconcileAttemptAt,
        reconcileFailureCount: row.reconcileFailureCount,
        reconcileNotFoundCount: row.reconcileNotFoundCount,
      })),
      continueCursor: result.continueCursor,
      isDone: result.isDone,
    };
  },
});

function retryAfterSeconds(windowMs: number, elapsedMs: number): number {
  return Math.max(1, Math.ceil((windowMs - elapsedMs) / 1000));
}

function queryRecentlyStaleActiveSubscriptions(
  ctx: QueryCtx,
  userId: string,
  now: number,
) {
  const recentCutoff = now - ON_DEMAND_RENEWAL_RECENT_WINDOW_MS;
  return ctx.db
    .query("subscriptions")
    .withIndex("by_userId_status_currentPeriodEnd", (q) =>
      q
        .eq("userId", userId)
        .eq("status", "active")
        .gte("currentPeriodEnd", recentCutoff)
        .lt("currentPeriodEnd", now),
    )
    .collect();
}

/**
 * Returns the known-good current fallback plus the strongest recently-stale
 * plan that may still be restored by on-demand verification.
 *
 * The materialized entitlement row can temporarily point at that stale,
 * stronger subscription while another lower plan is still current. Keeping
 * both sides of the comparison lets the request path preserve known coverage
 * without retaining a billing marker after an equal-or-stronger concurrent
 * entitlement refresh.
 */
export const getOnDemandRenewalFallbackState = internalQuery({
  args: {
    userId: v.string(),
    now: v.number(),
  },
  handler: async (ctx, args) => {
    const subscriptions = await ctx.db
      .query("subscriptions")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .collect();

    // accessEndAt, not currentPeriodEnd: a failed renewal's unpaid month must
    // not come back through this fallback after its access grace.
    const currentSubscriptions = subscriptions
      .filter((subscription) =>
        accessEndAt(subscription) >= args.now &&
        (
          subscription.status === "active" ||
          subscription.status === "on_hold" ||
          subscription.status === "cancelled"
        ),
      )
      .sort((a, b) =>
        compareEntitlementPlans(
          { planKey: b.planKey, validUntil: accessEndAt(b) },
          { planKey: a.planKey, validUntil: accessEndAt(a) },
        ),
      );
    const currentSubscription = currentSubscriptions[0];
    const coverage = currentSubscriptions.map((s) => ({ planKey: s.planKey, currentPeriodEnd: accessEndAt(s) }));
    const currentAddonPlanKeys = coverage.length > 0
      ? addonPlansBeside(coverage[0]!, coverage).map((addon) => addon.planKey)
      : [];

    const recentCutoff = args.now - ON_DEMAND_RENEWAL_RECENT_WINDOW_MS;
    const strongestRecentlyStaleSubscription = subscriptions
      .filter((subscription) =>
        subscription.status === "active" &&
        subscription.currentPeriodEnd >= recentCutoff &&
        subscription.currentPeriodEnd < args.now,
      )
      .sort((a, b) =>
        compareEntitlementPlans(
          { planKey: b.planKey, validUntil: b.currentPeriodEnd },
          { planKey: a.planKey, validUntil: a.currentPeriodEnd },
        ),
      )[0];

    return {
      currentEntitlement: currentSubscription
        ? {
            planKey: currentSubscription.planKey,
            // A cancelled or paused subscription can still grant access without qualifying for a switch.
            ...(currentSubscription.planKey === "pro_monthly" ? {
              monthlySubscriptionUntil: currentSubscriptions.find((s) =>
                s.planKey === "pro_monthly" && s.status === "active" && s.currentPeriodEnd > args.now,
              )?.currentPeriodEnd ?? 0,
            } : {}),
            features: mergeEntitlementFeatures(
              currentSubscription.planKey,
              getFeaturesForPlan(currentSubscription.planKey),
              currentAddonPlanKeys,
            ),
            validUntil: accessEndAt(currentSubscription),
          }
        : null,
      strongestRecentlyStaleFeatures: strongestRecentlyStaleSubscription
        ? getFeaturesForPlan(strongestRecentlyStaleSubscription.planKey)
        : null,
      // A failed renewal past its access grace that Dodo is still retrying:
      // the subscription is paused, not ended, and checkout stays blocked.
      paymentFailedHold: subscriptions.some((subscription) =>
        subscription.status === "on_hold" &&
        isCoveringAt(subscription, args.now) &&
        !hasAccessAt(subscription, args.now),
      ),
    };
  },
});

/**
 * Classifies all recently-stale rows for one user without starting provider
 * work. A live pending lease is user-scoped: claiming a different row while
 * it is in flight would fan concurrent requests out to Dodo. Failed and
 * affirmatively-lapsed cooldowns, however, do not block progress to the next
 * unresolved row.
 */
function selectOnDemandRenewalCandidate<T extends OnDemandRenewalCandidate>(
  subscriptions: T[],
  now: number,
): OnDemandRenewalCandidateSelection<T> {
  const ordered = [...subscriptions].sort((a, b) =>
    compareEntitlementPlans(
      { planKey: b.planKey, validUntil: b.currentPeriodEnd },
      { planKey: a.planKey, validUntil: a.currentPeriodEnd },
    ),
  );

  // A request already verifying any row may restore the user's entitlement.
  // Coalesce at the user level before looking for another claimable row.
  for (const subscription of ordered) {
    const attemptedAt = subscription.renewalVerificationAttemptAt;
    if (
      attemptedAt != null &&
      subscription.renewalVerificationState === "pending"
    ) {
      const elapsed = Math.max(0, now - attemptedAt);
      if (elapsed < ON_DEMAND_RENEWAL_LEASE_MS) {
        return {
          kind: "pending",
          retryAfterSeconds: retryAfterSeconds(
            ON_DEMAND_RENEWAL_EXPECTED_COMPLETION_MS,
            elapsed,
          ),
        };
      }
    }
  }

  let failedRetryAfterSeconds: number | null = null;
  for (const subscription of ordered) {
    const attemptedAt = subscription.renewalVerificationAttemptAt;
    if (attemptedAt != null) {
      const elapsed = Math.max(0, now - attemptedAt);
      if (
        subscription.renewalVerificationState === "failed" &&
        elapsed < ON_DEMAND_RENEWAL_FAILURE_COOLDOWN_MS
      ) {
        failedRetryAfterSeconds = Math.max(
          failedRetryAfterSeconds ?? 0,
          retryAfterSeconds(ON_DEMAND_RENEWAL_FAILURE_COOLDOWN_MS, elapsed),
        );
        continue;
      }
      if (
        subscription.renewalVerificationState === "lapsed" &&
        elapsed < ON_DEMAND_RENEWAL_LAPSED_COOLDOWN_MS
      ) {
        continue;
      }
    }

    return { kind: "candidate", candidate: subscription };
  }

  if (failedRetryAfterSeconds != null) {
    return { kind: "failed", retryAfterSeconds: failedRetryAfterSeconds };
  }
  return { kind: "lapsed" };
}

/**
 * Atomically claims the strongest recently-stale active subscription for a
 * user. Convex mutations serialize conflicting writes, so concurrent premium
 * requests see one `claimed` result and the rest see the durable `pending`
 * lease instead of each starting a Dodo request.
 */
export const claimRecentlyStaleSubscriptionForVerification = internalMutation({
  args: {
    userId: v.string(),
    now: v.number(),
  },
  handler: async (ctx, args): Promise<OnDemandRenewalClaim> => {
    const subscriptions = await queryRecentlyStaleActiveSubscriptions(
      ctx,
      args.userId,
      args.now,
    );

    if (subscriptions.length === 0) {
      // A caller with billing history but no recently-stale active row has no
      // uncertain provider state to verify on the request path. Preserve a
      // definitive lapse signal for corrected inactive rows and old churn.
      const hasBillingHistory = await ctx.db
        .query("subscriptions")
        .withIndex("by_userId", (q) => q.eq("userId", args.userId))
        .first();
      return hasBillingHistory ? { kind: "lapsed" } : { kind: "not_applicable" };
    }

    const selection = selectOnDemandRenewalCandidate(subscriptions, args.now);
    if (selection.kind !== "candidate") {
      return selection;
    }
    const candidate = selection.candidate;

    await ctx.db.patch(candidate._id, {
      renewalVerificationState: "pending",
      renewalVerificationAttemptAt: args.now,
    });
    return {
      kind: "claimed",
      claimedAt: args.now,
      subscription: {
        _id: candidate._id,
        userId: candidate.userId,
        dodoSubscriptionId: candidate.dodoSubscriptionId,
        currentPeriodEnd: candidate.currentPeriodEnd,
        lastReconcileAttemptAt: candidate.lastReconcileAttemptAt,
        reconcileFailureCount: candidate.reconcileFailureCount,
        reconcileNotFoundCount: candidate.reconcileNotFoundCount,
      },
    };
  },
});

/**
 * Resolves the user-level state after one claimed row has been reconciled.
 * This is deliberately read-only: if another row is unresolved, the current
 * action returns a short retry instead of claiming it and accidentally
 * stranding a lease without making the corresponding provider call.
 */
export const getOnDemandRenewalResolution = internalQuery({
  args: {
    userId: v.string(),
    now: v.number(),
  },
  handler: async (ctx, args): Promise<OnDemandRenewalResolution> => {
    const entitlement = await ctx.db
      .query("entitlements")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .first();
    if (
      entitlement &&
      entitlement.features.tier > 0 &&
      entitlement.validUntil >= args.now
    ) {
      return { kind: "active" };
    }

    const subscriptions = await queryRecentlyStaleActiveSubscriptions(
      ctx,
      args.userId,
      args.now,
    );

    if (subscriptions.length === 0) {
      return { kind: "lapsed" };
    }

    const selection = selectOnDemandRenewalCandidate(subscriptions, args.now);
    return selection.kind === "candidate"
      ? { kind: "unresolved" }
      : selection;
  },
});

export const finalizeRecentlyStaleSubscriptionVerification = internalMutation({
  args: {
    subscriptionId: v.id("subscriptions"),
    claimedAt: v.number(),
    status: v.union(
      v.literal("active"),
      v.literal("failed"),
      v.literal("lapsed"),
    ),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db.get(args.subscriptionId);
    if (
      !existing ||
      existing.renewalVerificationState !== "pending" ||
      existing.renewalVerificationAttemptAt !== args.claimedAt
    ) {
      return;
    }
    await ctx.db.patch(args.subscriptionId, args.status === "active"
      ? {
          renewalVerificationState: undefined,
          renewalVerificationAttemptAt: undefined,
        }
      : { renewalVerificationState: args.status });
  },
});

/**
 * Marks a reconcile attempt on a stale-active subscription row: bumps
 * `reconcileFailureCount` and stamps `lastReconcileAttemptAt` so the
 * exponential backoff in `isReconcileEligible` de-prioritises permanently-
 * failing rows and they stop hogging the scan window.
 *
 * Used ONLY for no-progress outcomes that never reach
 * `applyDodoSubscriptionReconciliation` — a failed Dodo lookup and an
 * unsupported/pending remote status. The remote-not-newer and
 * concurrently-updated skips record their own attempt inside `apply`'s
 * transaction (no separate round-trip).
 *
 * Deliberately does NOT touch `updatedAt` — that field carries webhook
 * ordering semantics (`isNewerEvent`) and must not be perturbed by a
 * bookkeeping write. Skips rows a concurrent webhook already moved out of the
 * active set.
 */
export const markDodoReconcileAttempt = internalMutation({
  args: {
    subscriptionId: v.id("subscriptions"),
    observedAt: v.number(),
    // Whether THIS attempt was a definitive Dodo 404. Advances the
    // consecutive-not-found counter that gates the terminal downgrade; a
    // non-404 attempt resets that streak (a 404 must REPEAT consecutively).
    notFound: v.boolean(),
    // "on_demand" attempts (#4770 request-path verification) participate in
    // the 404 streak — provider evidence counts regardless of which path saw
    // it — but must NOT touch the cron's backoff fields: a customer retrying
    // through a Dodo blip (one attempt per 60s failure cooldown) would
    // otherwise push reconcileFailureCount to the 30-day backoff cap and
    // silence the nightly safety net for that row. Default: "cron".
    source: v.optional(v.union(v.literal("cron"), v.literal("on_demand"))),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db.get(args.subscriptionId);
    if (!existing || existing.status !== "active") return;
    await ctx.db.patch(args.subscriptionId, {
      ...(args.source === "on_demand"
        ? {}
        : {
            lastReconcileAttemptAt: args.observedAt,
            reconcileFailureCount: (existing.reconcileFailureCount ?? 0) + 1,
          }),
      reconcileNotFoundCount: args.notFound
        ? (existing.reconcileNotFoundCount ?? 0) + 1
        : 0,
    });
  },
});

export const applyDodoSubscriptionReconciliation = internalMutation({
  args: {
    subscriptionId: v.id("subscriptions"),
    dodoSubscriptionId: v.string(),
    observedAt: v.number(),
    // See markDodoReconcileAttempt: "on_demand" keeps the 404-streak semantics
    // but never bumps the cron backoff fields. Default: "cron".
    source: v.optional(v.union(v.literal("cron"), v.literal("on_demand"))),
    remote: v.object({
      dodoSubscriptionId: v.string(),
      productId: v.string(),
      status: v.union(
        v.literal("active"),
        v.literal("on_hold"),
        v.literal("cancelled"),
        v.literal("expired"),
      ),
      currentPeriodStart: v.number(),
      currentPeriodEnd: v.number(),
      dodoCustomerId: v.optional(v.string()),
      cancelledAt: v.optional(v.number()),
      rawPayload: v.any(),
    }),
  },
  handler: async (ctx, args): Promise<ReconciliationMutationResult> => {
    const existing = await ctx.db.get(args.subscriptionId);
    if (!existing) {
      return { kind: "skipped", reason: "local_missing" };
    }
    if (existing.dodoSubscriptionId !== args.dodoSubscriptionId) {
      throw new Error(
        `[billing/reconcile] subscription id mismatch: expected ${existing.dodoSubscriptionId}, got ${args.dodoSubscriptionId}`,
      );
    }

    // A concurrent webhook may have already moved the row out of the
    // stale-active set (renewed / cancelled-with-future-period / expired). No
    // work and it left the reconciliation set, so no backoff bookkeeping.
    if (existing.status !== "active" || existing.currentPeriodEnd >= args.observedAt) {
      return { kind: "skipped", reason: "local_no_longer_stale" };
    }

    // Fold the backoff bookkeeping into the no-progress skip branches so a
    // still-stale row that we won't advance is recorded in the SAME transaction
    // that read it — no second `markDodoReconcileAttempt` round-trip. Never
    // touches `updatedAt` (that carries webhook ordering semantics).
    const recordAttempt = async (): Promise<void> => {
      await ctx.db.patch(existing._id, {
        ...(args.source === "on_demand"
          ? {}
          : {
              lastReconcileAttemptAt: args.observedAt,
              reconcileFailureCount: (existing.reconcileFailureCount ?? 0) + 1,
            }),
        // These skips prove the sub still EXISTS in Dodo, so any prior 404
        // streak is broken (both sources — provider evidence either way).
        reconcileNotFoundCount: 0,
      });
    };

    // Out-of-order guard, identical to every webhook handler. Between the
    // stale-scan read and this mutation a concurrent lifecycle webhook (e.g.
    // `subscription.plan_changed`, which patches planKey/productId but NOT
    // currentPeriodEnd) may have written a newer state. Our `observedAt` is the
    // cron's read time; if the row was updated at/after it, the cron holds a
    // stale snapshot and must not clobber the webhook's write. The row is still
    // stale-active (checked above), so back it off.
    if (!isNewerEvent(existing.updatedAt, args.observedAt)) {
      await recordAttempt();
      return { kind: "skipped", reason: "local_updated_concurrently" };
    }

    if (
      args.remote.status === existing.status &&
      args.remote.productId === existing.dodoProductId &&
      args.remote.currentPeriodEnd <= existing.currentPeriodEnd &&
      (args.remote.dodoCustomerId ?? existing.dodoCustomerId) === existing.dodoCustomerId
    ) {
      await recordAttempt();
      return { kind: "skipped", reason: "remote_not_newer" };
    }

    // Reuse the shared webhook resolver so reconciliation and organic webhook
    // ingestion resolve a Dodo product ID to a plan key IDENTICALLY —
    // productPlans table → LEGACY_PRODUCT_ALIASES → code catalog, and an
    // unknown product keeps the stored plan (with the same structured
    // console.error escalation).
    let planKey = existing.planKey;
    if (args.remote.productId !== existing.dodoProductId) {
      planKey = await resolvePlanKey(ctx, args.remote.productId, existing.planKey);
    }

    // Does this patch actually move the row OUT of the stale-active set? It does
    // unless the remote is still active with a period end that is itself still
    // in the past (Dodo hasn't renewed either). When it does NOT, treat this as
    // a no-progress attempt: record a backoff instead of clearing the
    // bookkeeping, so the still-stale row isn't re-fetched (and re-reconciled)
    // every cycle with a fresh clean slate.
    const stillStaleAfterPatch =
      args.remote.status === "active" && args.remote.currentPeriodEnd < args.observedAt;
    const deletion = await billingDeletionForUser(ctx, existing.userId);
    // The row is local-active (guarded above), so a remote on_hold is the
    // transition into a hold the webhook never delivered. Anchor it like the
    // on_hold handler does: the dunning episode starts now, and the access
    // grace is decided from the period Dodo reports.
    const enteringHold = args.remote.status === "on_hold";
    const accessEndsAt = enteringHold
      ? await failedRenewalAccessEndsAt(ctx, existing, args.remote.currentPeriodStart, args.observedAt)
      : undefined;
    await ctx.db.patch(existing._id, {
      status: args.remote.status,
      ...(enteringHold ? { onHoldAt: args.observedAt } : {}),
      accessEndsAt,
      dodoProductId: args.remote.productId,
      planKey,
      currentPeriodStart: args.remote.currentPeriodStart,
      currentPeriodEnd: args.remote.currentPeriodEnd,
      dodoCustomerId: args.remote.dodoCustomerId ?? existing.dodoCustomerId,
      ...(deletion ? { userId: tombstoneUserId(deletion.userIdHash) } : {}),
      rawPayload: deletion ? redactBillingPayload(args.remote.rawPayload) : args.remote.rawPayload,
      updatedAt: args.observedAt,
      // A successful lookup proves the sub EXISTS in Dodo → any 404 streak is
      // broken (reset to 0 while still stale, cleared once it leaves the set).
      ...(stillStaleAfterPatch
        ? {
            ...(args.source === "on_demand"
              ? {}
              : {
                  lastReconcileAttemptAt: args.observedAt,
                  reconcileFailureCount: (existing.reconcileFailureCount ?? 0) + 1,
                }),
            reconcileNotFoundCount: 0,
          }
        : {
            // Row left the stale-active set — clear bookkeeping so a later miss
            // starts from a clean slate.
            lastReconcileAttemptAt: undefined,
            reconcileFailureCount: undefined,
            reconcileNotFoundCount: undefined,
            renewalVerificationState: undefined,
            renewalVerificationAttemptAt: undefined,
          }),
      ...(args.remote.status === "cancelled"
        ? { cancelledAt: args.remote.cancelledAt ?? existing.cancelledAt ?? args.observedAt }
        : {}),
    });

    await recomputeEntitlementFromAllSubs(ctx, existing.userId, args.observedAt);
    // A Business subscription's accepted invitees follow the owner's new
    // period and grace, as they do when the webhook delivers the change.
    await recomputeAcceptedBusinessInvitees(ctx, existing.dodoSubscriptionId, args.observedAt);
    return {
      kind: "reconciled",
      status: args.remote.status,
      planKey,
      currentPeriodEnd: args.remote.currentPeriodEnd,
    };
  },
});

// ---------------------------------------------------------------------------
// Locked-hold recovery. A failed renewal loses access at its `accessEndsAt`
// while Dodo keeps retrying the card. If a retry succeeds but the recovery
// webhook is lost, nothing else moves the row off on_hold: the missed-renewal
// reconciler above only scans local-active rows. This sweep asks Dodo about
// each locked hold and, when Dodo says active, applies it through the same
// handler a `subscription.renewed` webhook uses.
// ---------------------------------------------------------------------------

const ON_HOLD_RECOVERY_RECHECK_MS = 6 * 60 * 60 * 1000;
const ON_HOLD_RECOVERY_BATCH_SIZE = 50;
// Dodo retries for 30 days from the hold, which can outlast a short period
// (a 28-day February, or a hold that settled days late), so keep checking a
// locked hold for this long after its local period end.
const ON_HOLD_RECOVERY_TAIL_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * on_hold rows whose access grace has ended but whose unpaid period has not,
 * (or ended less than `ON_HOLD_RECOVERY_TAIL_MS` ago), so Dodo may still
 * recover them, and that were not checked in the last
 * `ON_HOLD_RECOVERY_RECHECK_MS`. Bounded by the period window: only holds
 * from roughly the last month qualify.
 */
export const listLockedOnHoldForRecovery = internalQuery({
  args: { now: v.number() },
  handler: async (ctx, args) => {
    const rows = await ctx.db
      .query("subscriptions")
      .withIndex("by_status_currentPeriodEnd", (q) =>
        q.eq("status", "on_hold").gt("currentPeriodEnd", args.now - ON_HOLD_RECOVERY_TAIL_MS),
      )
      .take(500);
    return rows
      .filter((row) =>
        row.accessEndsAt !== undefined &&
        row.accessEndsAt <= args.now &&
        (row.lastReconcileAttemptAt === undefined ||
          args.now - row.lastReconcileAttemptAt >= ON_HOLD_RECOVERY_RECHECK_MS),
      )
      // Least recently checked first, so a backlog larger than one batch
      // rotates instead of re-checking the same rows every run.
      .sort((a, b) => (a.lastReconcileAttemptAt ?? 0) - (b.lastReconcileAttemptAt ?? 0))
      .slice(0, ON_HOLD_RECOVERY_BATCH_SIZE)
      .map((row) => ({ _id: row._id, dodoSubscriptionId: row.dodoSubscriptionId }));
  },
});

/**
 * Applies a Dodo lookup to a locked hold. While the row is still on_hold and
 * no webhook wrote it at or after the lookup, an `active` remote recovers it
 * and a `cancelled` or `expired` remote closes it through the matching webhook
 * handler; anything else records the check so the row waits for the next
 * window. Never touches `updatedAt` on a no-op (it carries webhook ordering).
 */
export const applyOnHoldRecovery = internalMutation({
  args: {
    subscriptionId: v.id("subscriptions"),
    observedAt: v.number(),
    remoteStatus: v.optional(v.string()),
    remoteRaw: v.optional(v.any()),
    remoteCurrentPeriodStart: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<"recovered" | "closed" | "checked" | "skipped"> => {
    const existing = await ctx.db.get(args.subscriptionId);
    if (!existing || existing.status !== "on_hold") return "skipped";
    if (
      args.remoteStatus === "active" &&
      args.remoteRaw !== undefined &&
      isNewerEvent(existing.updatedAt, args.observedAt)
    ) {
      await handleSubscriptionRenewed(ctx, args.remoteRaw, args.observedAt);
      // Dodo allows a plan change on a held subscription. If its webhook was
      // lost too, apply it in this transaction (grants and entitlement
      // included) so access is restored on the plan Dodo actually bills.
      const remoteProductId = (args.remoteRaw as { product_id?: unknown }).product_id;
      if (typeof remoteProductId === "string" && remoteProductId !== existing.dodoProductId) {
        await handleSubscriptionPlanChanged(ctx, args.remoteRaw, args.observedAt);
      }
      return "recovered";
    }
    // Dodo ended the subscription while it was held and that webhook was lost.
    // Apply it, or the row keeps blocking a new checkout until its period ends.
    if (
      (args.remoteStatus === "cancelled" || args.remoteStatus === "expired") &&
      args.remoteRaw !== undefined &&
      isNewerEvent(existing.updatedAt, args.observedAt)
    ) {
      if (args.remoteStatus === "cancelled") {
        // A late retry may have paid the period before the cancel, with its
        // recovery webhook lost. The cancel keeps the stored cutoff, so drop
        // it first when a succeeded charge covers the period Dodo reports.
        if (
          existing.accessEndsAt !== undefined &&
          args.remoteCurrentPeriodStart !== undefined &&
          (await failedRenewalAccessEndsAt(ctx, existing, args.remoteCurrentPeriodStart, args.observedAt)) === undefined
        ) {
          await ctx.db.patch(existing._id, { accessEndsAt: undefined });
        }
        await handleSubscriptionCancelled(ctx, args.remoteRaw, args.observedAt);
        // Accepted invitees still hold the grace date from the hold; bring
        // them to the owner's (possibly restored) coverage.
        await recomputeAcceptedBusinessInvitees(ctx, existing.dodoSubscriptionId, args.observedAt);
      } else {
        await handleSubscriptionExpired(ctx, args.remoteRaw, args.observedAt);
      }
      return "closed";
    }
    await ctx.db.patch(existing._id, { lastReconcileAttemptAt: args.observedAt });
    return "checked";
  },
});

export const reconcileLockedOnHoldSubscriptions = internalAction({
  args: {
    now: v.optional(v.number()),
    remoteSubscriptionsForTest: v.optional(
      v.array(dodoReconciliationRemoteSubscriptionValidator),
    ),
  },
  handler: async (ctx, args): Promise<{ inspected: number; recovered: number; failed: number }> => {
    if (args.remoteSubscriptionsForTest !== undefined && process.env.NODE_ENV !== "test") {
      throw new Error("[billing/on-hold-recovery] test injection args are only allowed under test");
    }
    const now = args.now ?? Date.now();
    const rows = (await ctx.runQuery(
      internal.payments.billing.listLockedOnHoldForRecovery,
      { now },
    )) as Array<{ _id: Id<"subscriptions">; dodoSubscriptionId: string }>;
    const remoteById = new Map(
      (args.remoteSubscriptionsForTest ?? []).map((remote) => [remote.subscription_id, remote]),
    );
    const client = args.remoteSubscriptionsForTest !== undefined
      ? null
      : rows.length > 0
        ? getDodoClient({ timeout: DODO_RENEWAL_RECONCILIATION_TIMEOUT_MS, maxRetries: 0 })
        : null;

    const summary = { inspected: 0, recovered: 0, failed: 0 };
    for (const row of rows) {
      summary.inspected++;
      try {
        const remote = client
          ? await client.subscriptions.retrieve(row.dodoSubscriptionId)
          : remoteById.get(row.dodoSubscriptionId);
        if (!remote) throw new Error("missing test remote subscription");
        const normalized = normalizeRemoteSubscription(remote);
        const outcome = (await ctx.runMutation(internal.payments.billing.applyOnHoldRecovery, {
          subscriptionId: row._id,
          observedAt: now,
          ...(normalized.kind === "supported"
            ? {
                remoteStatus: normalized.value.status,
                remoteRaw: normalized.value.rawPayload,
                remoteCurrentPeriodStart: normalized.value.currentPeriodStart,
              }
            : {}),
        })) as "recovered" | "closed" | "checked" | "skipped";
        if (outcome === "recovered") summary.recovered++;
      } catch (err) {
        summary.failed++;
        // sentry-coverage-ok: structured console.error is forwarded by Convex
        // auto-Sentry; one failed lookup must not stop the rest of the sweep.
        console.error(
          `[billing/on-hold-recovery] Failed to check dodoSubscriptionId=${row.dodoSubscriptionId}: ${err instanceof Error ? err.message : String(err)}`,
        );
        await ctx.runMutation(internal.payments.billing.applyOnHoldRecovery, {
          subscriptionId: row._id,
          observedAt: now,
        });
      }
    }
    if (summary.inspected > 0) {
      console.log(`[billing/on-hold-recovery] ${JSON.stringify(summary)}`);
    }
    return summary;
  },
});

/**
 * Downgrades a stale-active local row to `expired` after the reconciler
 * confirmed the subscription no longer exists in Dodo (a definitive, repeated
 * 404 — see `isDefinitiveDodoNotFound` + the confirmation threshold). This is
 * the terminal counterpart to the backoff path: instead of retrying a row that
 * will never resolve, it moves it OUT of the active set, which simultaneously
 * frees its scan slot, ends the entitlement over-grant, and lets the entitlement
 * recompute downgrade the user.
 *
 * Guards mirror `applyDodoSubscriptionReconciliation`: skip if the row already
 * left the stale-active set or a concurrent webhook wrote a newer state.
 */
export const expireMissingDodoSubscription = internalMutation({
  args: {
    subscriptionId: v.id("subscriptions"),
    dodoSubscriptionId: v.string(),
    observedAt: v.number(),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{ kind: "expired" } | { kind: "skipped"; reason: ReconciliationSkipReason }> => {
    const existing = await ctx.db.get(args.subscriptionId);
    if (!existing) {
      return { kind: "skipped", reason: "local_missing" };
    }
    if (existing.dodoSubscriptionId !== args.dodoSubscriptionId) {
      throw new Error(
        `[billing/reconcile] subscription id mismatch: expected ${existing.dodoSubscriptionId}, got ${args.dodoSubscriptionId}`,
      );
    }
    if (existing.status !== "active" || existing.currentPeriodEnd >= args.observedAt) {
      return { kind: "skipped", reason: "local_no_longer_stale" };
    }
    if (!isNewerEvent(existing.updatedAt, args.observedAt)) {
      return { kind: "skipped", reason: "local_updated_concurrently" };
    }

    await ctx.db.patch(existing._id, {
      status: "expired",
      updatedAt: args.observedAt,
      lastReconcileAttemptAt: undefined,
      reconcileFailureCount: undefined,
      reconcileNotFoundCount: undefined,
      renewalVerificationState: undefined,
      renewalVerificationAttemptAt: undefined,
    });
    await recomputeEntitlementFromAllSubs(ctx, existing.userId, args.observedAt);
    return { kind: "expired" };
  },
});

type StaleRowOutcome =
  | {
      kind: "reconciled";
      status: SubscriptionStatus;
      currentPeriodEnd: number;
    }
  | {
      kind: "skipped";
      reason: ReconciliationSkipReason | "remote_status_unusable";
    }
  | { kind: "failed"; error: string }
  // Confirmed terminal not-found (definitive 404 past the confirmation
  // threshold). The row is NOT downgraded here — the action loop decides,
  // gated by the mass-404 circuit breaker, whether to expire it or route it to
  // the backoff path.
  | { kind: "terminal_not_found"; error: string };

// Best-effort backoff bookkeeping for the paths that never reach
// `applyDodoSubscriptionReconciliation` (Dodo lookup failure, unsupported/pending
// status). Swallows its own error so a bookkeeping OCC conflict can never abort
// the batch or skip continuation scheduling.
export async function safeMarkReconcileAttempt(
  ctx: Pick<ActionCtx, "runMutation">,
  subscriptionId: Id<"subscriptions">,
  observedAt: number,
  notFound: boolean,
  source: "cron" | "on_demand" = "cron",
): Promise<void> {
  try {
    await ctx.runMutation(internal.payments.billing.markDodoReconcileAttempt, {
      subscriptionId,
      observedAt,
      notFound,
      source,
    });
  } catch (markErr) {
    // sentry-coverage-ok: structured console.error is forwarded by Convex
    // auto-Sentry. Deliberately swallowed (not re-thrown): a failed best-effort
    // backoff write must never abort the batch or skip continuation scheduling —
    // the row simply isn't backed off this once and is re-attempted next run.
    console.error(
      `[billing/reconcile] markDodoReconcileAttempt failed for ${subscriptionId}: ${markErr instanceof Error ? markErr.message : String(markErr)}`,
    );
  }
}

// Reconcile a single stale-active row against Dodo truth. Fetch → normalize →
// apply mutation → interpret, with the transient-vs-terminal error split. Never
// throws — one bad row must not block the rest of the batch; returns the outcome
// for the caller to fold into the summary.
async function reconcileOneStaleRow(
  ctx: Pick<ActionCtx, "runMutation">,
  sub: StaleActiveSubscriptionForRenewalReconciliation,
  opts: {
    now: number;
    useTestRemotes: boolean;
    remoteById: Map<string, DodoReconciliationRemoteSubscription>;
    errorInjection: Map<string, "not_found" | "server_error">;
    client: DodoPayments | null;
    // "on_demand" (#4770 request path) advances/resets the 404 streak like any
    // provider attempt but never bumps the cron backoff fields. Default "cron".
    source?: "cron" | "on_demand";
  },
): Promise<StaleRowOutcome> {
  const { now, useTestRemotes, remoteById, errorInjection, client, source = "cron" } = opts;
  try {
    let remote: DodoSubscription | DodoReconciliationRemoteSubscription | undefined;
    if (useTestRemotes) {
      const injected = errorInjection.get(sub.dodoSubscriptionId);
      if (injected === "not_found") {
        throw Object.assign(new Error("simulated Dodo not found"), { status: 404 });
      }
      if (injected === "server_error") {
        throw Object.assign(new Error("simulated Dodo server error"), { status: 500 });
      }
      remote = remoteById.get(sub.dodoSubscriptionId);
    } else {
      remote = await client!.subscriptions.retrieve(sub.dodoSubscriptionId);
    }
    if (!remote) {
      throw new Error("missing test remote subscription");
    }

    const normalized = normalizeRemoteSubscription(remote);
    if (normalized.kind === "skip") {
      // sentry-coverage-ok: escalated to error (Convex auto-Sentry captures
      // error, not warn) so a `pending`/unknown remote status that a
      // local-active row is stuck on gets triaged rather than silently skipped
      // daily.
      console.error(
        `[billing/reconcile] Skipping subscription ${normalized.dodoSubscriptionId}: ${normalized.reason} Dodo status "${normalized.status}"`,
      );
      // Row is still stale-active — back it off (not a 404, resets the streak).
      await safeMarkReconcileAttempt(ctx, sub._id, now, false, source);
      return { kind: "skipped", reason: "remote_status_unusable" };
    }

    const result = (await ctx.runMutation(
      internal.payments.billing.applyDodoSubscriptionReconciliation,
      {
        subscriptionId: sub._id,
        dodoSubscriptionId: sub.dodoSubscriptionId,
        observedAt: now,
        remote: normalized.value,
        source,
      },
    )) as ReconciliationMutationResult;
    // `apply` records its own backoff for the still-stale skip reasons.
    return result.kind === "reconciled"
      ? {
          kind: "reconciled",
          status: result.status,
          currentPeriodEnd: result.currentPeriodEnd,
        }
      : { kind: "skipped", reason: result.reason };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const notFound = isDefinitiveDodoNotFound(err);
    // Confirmed terminal not-found: a definitive 404 AND the row already has
    // >= the confirmation threshold of CONSECUTIVE prior 404s (so a single
    // flaky 404 — or a 404 preceded by an unrelated 5xx — can't downgrade a
    // paying customer). Hand it to the loop, which applies the mass-404 circuit
    // breaker before actually downgrading. Do NOT back it off here — the loop
    // either downgrades it or routes it to backoff.
    if (
      notFound &&
      (sub.reconcileNotFoundCount ?? 0) >= DODO_RENEWAL_TERMINAL_NOTFOUND_MIN_PRIOR_FAILURES
    ) {
      return { kind: "terminal_not_found", error: message };
    }
    // Transient (5xx / network / timeout) OR an unconfirmed 404 → back off and
    // retry; never downgrade on an ambiguous signal. Pass `notFound` so a 404
    // advances the consecutive-404 streak while any other failure resets it.
    // sentry-coverage-ok: structured console.error is forwarded by Convex
    // auto-Sentry. We intentionally do not re-throw here because one bad Dodo
    // lookup must not block reconciliation for other stale subscribers.
    console.error(
      `[billing/reconcile] Failed to reconcile dodoSubscriptionId=${sub.dodoSubscriptionId} userId=${sub.userId}: ${message}`,
    );
    await safeMarkReconcileAttempt(ctx, sub._id, now, notFound, source);
    return { kind: "failed", error: message };
  }
}

async function finalizeOnDemandRenewalVerification(
  ctx: Pick<ActionCtx, "runMutation">,
  claim: Extract<OnDemandRenewalClaim, { kind: "claimed" }>,
  status: "active" | "failed" | "lapsed",
): Promise<void> {
  await ctx.runMutation(
    internal.payments.billing.finalizeRecentlyStaleSubscriptionVerification,
    {
      subscriptionId: claim.subscription._id,
      claimedAt: claim.claimedAt,
      status,
    },
  );
}

const ON_DEMAND_RENEWAL_FAILURE_RETRY_SECONDS = Math.ceil(
  ON_DEMAND_RENEWAL_FAILURE_COOLDOWN_MS / 1000,
);

function onDemandRenewalFailureResult(): OnDemandRenewalResult {
  return {
    status: "renewal_verification_failed",
    retryAfterSeconds: ON_DEMAND_RENEWAL_FAILURE_RETRY_SECONDS,
  };
}

/**
 * Bounded request-path rescue for a recently expired local entitlement.
 * Reuses the cron's provider normalization + race-safe apply mutation, while a
 * durable claim prevents concurrent premium requests from fanning out to Dodo.
 */
export const verifyRecentlyStaleSubscriptionOnDemand = internalAction({
  args: {
    userId: v.string(),
    now: v.optional(v.number()),
    remoteSubscriptionsForTest: v.optional(
      v.array(dodoReconciliationRemoteSubscriptionValidator),
    ),
    errorInjectionForTest: v.optional(
      v.record(
        v.string(),
        v.union(v.literal("not_found"), v.literal("server_error")),
      ),
    ),
    convexFailureInjectionForTest: v.optional(
      v.union(
        v.literal("post_reconcile_query"),
        v.literal("finalize"),
      ),
    ),
  },
  handler: async (ctx, args): Promise<OnDemandRenewalResult> => {
    const usesTestInjection =
      args.remoteSubscriptionsForTest !== undefined ||
      args.errorInjectionForTest !== undefined ||
      args.convexFailureInjectionForTest !== undefined;
    if (usesTestInjection && process.env.NODE_ENV !== "test") {
      throw new Error(
        "[billing/on-demand-renewal] test injection args are only allowed under test",
      );
    }

    const now = args.now ?? Date.now();
    const claim = (await ctx.runMutation(
      internal.payments.billing.claimRecentlyStaleSubscriptionForVerification,
      { userId: args.userId, now },
    )) as OnDemandRenewalClaim;

    switch (claim.kind) {
      case "pending":
        return {
          status: "renewal_verification_pending",
          retryAfterSeconds: claim.retryAfterSeconds,
        };
      case "failed":
        return {
          status: "renewal_verification_failed",
          retryAfterSeconds: claim.retryAfterSeconds,
        };
      case "lapsed":
        return { status: "subscription_lapsed" };
      case "not_applicable":
        return { status: "not_applicable" };
      case "claimed":
        break;
    }

    const remoteById = new Map(
      (args.remoteSubscriptionsForTest ?? []).map((remote) => [
        remote.subscription_id,
        remote,
      ]),
    );
    const errorInjection = new Map<string, "not_found" | "server_error">(
      Object.entries(args.errorInjectionForTest ?? {}),
    );
    let injectFinalizeFailure = args.convexFailureInjectionForTest === "finalize";
    const safeFinalize = async (
      status: "active" | "failed" | "lapsed",
    ): Promise<boolean> => {
      try {
        if (injectFinalizeFailure) {
          injectFinalizeFailure = false;
          throw new Error("simulated post-claim finalize failure");
        }
        await finalizeOnDemandRenewalVerification(ctx, claim, status);
        return true;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // sentry-coverage-ok: Convex auto-Sentry captures console.error. This
        // action must return a typed retry response instead of letting a
        // post-provider Convex failure become an opaque 500.
        console.error(
          `[billing/on-demand-renewal] Failed to finalize ${status} verification dodoSubscriptionId=${claim.subscription.dodoSubscriptionId} userId=${claim.subscription.userId}: ${message}`,
        );
        return false;
      }
    };
    const bestEffortFinalizeFailed = async (): Promise<void> => {
      if (!(await safeFinalize("failed"))) {
        // One bounded retry contains a transient Convex failure without
        // turning the request into an unbounded mutation loop.
        await safeFinalize("failed");
      }
    };

    let outcome: StaleRowOutcome;
    try {
      const client = usesTestInjection
        ? null
        : getDodoClient({ timeout: ON_DEMAND_RENEWAL_TIMEOUT_MS, maxRetries: 0 });
      outcome = await reconcileOneStaleRow(ctx, claim.subscription, {
        now,
        useTestRemotes: usesTestInjection,
        remoteById,
        errorInjection,
        client,
        source: "on_demand",
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // sentry-coverage-ok: Convex auto-Sentry captures console.error. Do not
      // include provider response bodies or secrets in this customer-path log.
      console.error(
        `[billing/on-demand-renewal] Failed before Dodo verification dodoSubscriptionId=${claim.subscription.dodoSubscriptionId} userId=${claim.subscription.userId}: ${message}`,
      );
      await bestEffortFinalizeFailed();
      return onDemandRenewalFailureResult();
    }

    const outcomeConfirmsCoveringPeriod =
      outcome.kind === "reconciled" &&
      outcome.status !== "expired" &&
      outcome.currentPeriodEnd >= now;
    if (outcomeConfirmsCoveringPeriod) {
      // `applyDodoSubscriptionReconciliation` atomically wrote the covering
      // subscription and recomputed entitlement before returning. Finalize is
      // only lease cleanup here, so a cleanup failure must not hide confirmed
      // paid access from this request.
      await safeFinalize("active");
      return { status: "active" };
    }

    const outcomeIsUncertain =
      outcome.kind === "failed" ||
      outcome.kind === "terminal_not_found" ||
      (outcome.kind === "skipped" &&
        (outcome.reason === "local_missing" ||
          outcome.reason === "remote_status_unusable" ||
          outcome.reason === "local_updated_concurrently" ||
          outcome.reason === "remote_not_newer")) ||
      (outcome.kind === "reconciled" &&
        (outcome.status === "active" || outcome.status === "on_hold"));
    if (outcomeIsUncertain) {
      await bestEffortFinalizeFailed();
      return onDemandRenewalFailureResult();
    }

    let resolution: OnDemandRenewalResolution;
    try {
      if (args.convexFailureInjectionForTest === "post_reconcile_query") {
        throw new Error("simulated post-claim resolution query failure");
      }
      resolution = (await ctx.runQuery(
        internal.payments.billing.getOnDemandRenewalResolution,
        { userId: args.userId, now },
      )) as OnDemandRenewalResolution;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // sentry-coverage-ok: Convex auto-Sentry captures console.error. The
      // provider call already happened, so contain this post-claim Convex
      // failure and leave a short, durable retry cooldown when possible.
      console.error(
        `[billing/on-demand-renewal] Failed to resolve post-reconcile user state dodoSubscriptionId=${claim.subscription.dodoSubscriptionId} userId=${claim.subscription.userId}: ${message}`,
      );
      await bestEffortFinalizeFailed();
      return onDemandRenewalFailureResult();
    }

    // Every non-active resolution finalizes the claimed row as "lapsed"
    // (definitively non-covering) and differs only in what the caller is told.
    // Single-copy so finalize-failure handling cannot drift between cases.
    const finalizeLapsedAndReturn = async (
      onSuccess: OnDemandRenewalResult,
    ): Promise<OnDemandRenewalResult> => {
      const finalized = await safeFinalize("lapsed");
      if (!finalized) await bestEffortFinalizeFailed();
      return finalized ? onSuccess : onDemandRenewalFailureResult();
    };

    switch (resolution.kind) {
      case "active":
        // A concurrent webhook or another subscription proves coverage. As
        // above, finalization is cleanup and cannot revoke that confirmation.
        await safeFinalize("active");
        return { status: "active" };
      case "pending":
        return finalizeLapsedAndReturn({
          status: "renewal_verification_pending",
          retryAfterSeconds: resolution.retryAfterSeconds,
        });
      case "unresolved":
        return finalizeLapsedAndReturn({
          status: "renewal_verification_pending",
          retryAfterSeconds: ON_DEMAND_RENEWAL_PROGRESS_RETRY_SECONDS,
        });
      case "failed":
        return finalizeLapsedAndReturn({
          status: "renewal_verification_failed",
          retryAfterSeconds: resolution.retryAfterSeconds,
        });
      case "lapsed":
        return finalizeLapsedAndReturn({ status: "subscription_lapsed" });
    }
  },
});

export const reconcileMissedDodoRenewals = internalAction({
  args: {
    now: v.optional(v.number()),
    limit: v.optional(v.number()),
    // Remaining self-scheduled continuations this cron cycle. Internal — a
    // fresh cron tick omits it (defaults to the max) and each continuation
    // passes one fewer. Bounds total work + guarantees termination.
    continuationBudget: v.optional(v.number()),
    // Opaque Convex pagination cursor threaded through continuations to page
    // forward by document position — see the scheduling block. Omitted on a
    // fresh cron tick.
    cursor: v.optional(v.union(v.string(), v.null())),
    // Mass-404 circuit-breaker state threaded through continuations so the bound
    // is per cron CYCLE, not per invocation. Omitted on a fresh cron tick.
    notFoundDowngradesSoFar: v.optional(v.number()),
    massNotFoundHalted: v.optional(v.boolean()),
    // Per-query scan window size, clamped to the const ceiling. Defaults to the
    // ceiling; a smaller value is an ops knob (and the test seam that exercises
    // the window-paging / saturation logic without seeding 500 rows). Threaded
    // through continuations so a whole cycle uses a consistent window.
    scanLimit: v.optional(v.number()),
    remoteSubscriptionsForTest: v.optional(
      v.array(dodoReconciliationRemoteSubscriptionValidator),
    ),
    // Test-only: simulate a Dodo `subscriptions.retrieve` error per subscription
    // id ("not_found" -> definitive 404, "server_error" -> transient 5xx) so the
    // terminal-vs-transient split is exercised without a live client.
    errorInjectionForTest: v.optional(
      v.record(
        v.string(),
        v.union(v.literal("not_found"), v.literal("server_error")),
      ),
    ),
  },
  handler: async (ctx, args): Promise<ReconciliationSummary> => {
    const usesTestInjection =
      args.remoteSubscriptionsForTest !== undefined ||
      args.errorInjectionForTest !== undefined;
    if (usesTestInjection && process.env.NODE_ENV !== "test") {
      throw new Error(
        "[billing/reconcile] test injection args are only allowed under test",
      );
    }

    // Logical clock for staleness + backoff (threaded unchanged through
    // continuations so a cycle stays coherent). Wall-clock is tracked
    // separately below for the action-runtime budget.
    const now = args.now ?? Date.now();
    const startedAtWallClock = Date.now();
    const limit = Math.max(
      1,
      Math.min(
        args.limit ?? DODO_RENEWAL_RECONCILIATION_BATCH_SIZE,
        DODO_RENEWAL_RECONCILIATION_BATCH_SIZE,
      ),
    );
    const scanLimit = Math.max(
      1,
      Math.min(
        args.scanLimit ?? DODO_RENEWAL_RECONCILIATION_SCAN_LIMIT,
        DODO_RENEWAL_RECONCILIATION_SCAN_LIMIT,
      ),
    );
    const continuationBudget =
      args.continuationBudget ?? DODO_RENEWAL_RECONCILIATION_MAX_CONTINUATIONS;

    const scanResult = (await ctx.runQuery(
      internal.payments.billing.listStaleActiveSubscriptionsForRenewalReconciliation,
      {
        now,
        scanLimit,
        ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
      },
    )) as StaleActiveSubscriptionsPage;
    const page = scanResult.page;

    // Skip rows still inside their post-failure backoff window so a
    // permanently-failing (poison) row can't re-occupy a scan slot every run.
    const eligible = page.filter((sub) => isReconcileEligible(sub, now));

    const remoteById = new Map(
      (args.remoteSubscriptionsForTest ?? []).map((remote) => [
        remote.subscription_id,
        remote,
      ]),
    );
    const errorInjection = new Map<string, "not_found" | "server_error">(
      Object.entries(args.errorInjectionForTest ?? {}),
    );
    const client = usesTestInjection
      ? null
      : getDodoClient({
          timeout: DODO_RENEWAL_RECONCILIATION_TIMEOUT_MS,
          // No SDK-level retry: a rate-limited/incident retry honors a server
          // Retry-After VERBATIM and could sleep minutes, blowing the Convex
          // 10-min action cap. Our row-level backoff + continuation IS the retry
          // mechanism, so each lookup stays bounded by `timeout`.
          maxRetries: 0,
        });

    const summary: ReconciliationSummary = {
      inspected: 0,
      reconciled: 0,
      expiredMissing: 0,
      skipped: 0,
      failed: 0,
      limit,
      hasMore: false,
      timeBudgetExhausted: false,
      windowSaturated: false,
      continuationScheduled: false,
      failures: [],
    };

    // Mass-404 circuit breaker. The running downgrade count and the halt latch
    // are threaded through continuations so the bound is PER CRON CYCLE, not per
    // invocation: a genuine handful of deleted subs downgrades; a batch/cycle
    // that is mostly/entirely 404 (a probable misconfig) self-halts.
    //   - Per-cycle: at most DODO_RENEWAL_MASS_NOTFOUND_ABSOLUTE_CAP downgrades
    //     total across the whole continuation chain.
    //   - Per-invocation: if downgrades in a single invocation reach a majority
    //     of what it planned to attempt, latch the halt for the rest of the cycle
    //     (a mostly-404 batch is a strong misconfig signal even under the cap).
    const plannedAttempts = Math.min(limit, eligible.length);
    const perInvocationMajorityCap = Math.ceil(plannedAttempts / 2);
    let notFoundDowngrades = args.notFoundDowngradesSoFar ?? 0;
    let massNotFoundHalted = args.massNotFoundHalted ?? false;
    let downgradesThisInvocation = 0;

    let attempted = 0;
    for (const sub of eligible) {
      if (attempted >= limit) {
        summary.hasMore = true;
        break;
      }
      if (Date.now() - startedAtWallClock >= DODO_RENEWAL_RECONCILIATION_TIME_BUDGET_MS) {
        summary.timeBudgetExhausted = true;
        summary.hasMore = true;
        break;
      }
      attempted++;
      summary.inspected++;
      const outcome = await reconcileOneStaleRow(ctx, sub, {
        now,
        useTestRemotes: usesTestInjection,
        remoteById,
        errorInjection,
        client,
      });
      switch (outcome.kind) {
        case "reconciled":
          summary.reconciled++;
          break;
        case "skipped":
          summary.skipped++;
          break;
        case "failed":
          summary.failed++;
          summary.failures.push({
            dodoSubscriptionId: sub.dodoSubscriptionId,
            error: outcome.error,
          });
          break;
        case "terminal_not_found": {
          const breakerTripped =
            massNotFoundHalted ||
            notFoundDowngrades >= DODO_RENEWAL_MASS_NOTFOUND_ABSOLUTE_CAP ||
            downgradesThisInvocation >= perInvocationMajorityCap;
          if (breakerTripped) {
            // Circuit breaker tripped — too many confirmed 404s. Treat this (and
            // every subsequent 404 this cycle) as a transient failure: keep the
            // row active and on backoff instead of downgrading a possibly-live
            // customer during a suspected wrong-environment/API-key misconfig.
            if (!massNotFoundHalted) {
              massNotFoundHalted = true;
              // sentry-coverage-ok: Convex auto-Sentry captures console.error —
              // this is the page that must fire BEFORE a second daily run could
              // downgrade the base under a config error.
              console.error(
                `[billing/reconcile] mass Dodo 404s (${notFoundDowngrades} downgraded this cycle) — possible wrong-environment/API-key misconfig; further downgrades halted for the rest of this cycle.`,
              );
            }
            summary.failed++;
            summary.failures.push({
              dodoSubscriptionId: sub.dodoSubscriptionId,
              error: outcome.error,
            });
            // Still a 404 — keep the streak so it downgrades once the breaker
            // clears (config fixed), rather than resetting confirmation.
            await safeMarkReconcileAttempt(ctx, sub._id, now, true);
            break;
          }
          // Guard the downgrade mutation: an OCC rejection (concurrent webhook on
          // the same sub/entitlement) or a recompute error must NOT propagate out
          // of the loop — that would abort the batch AND skip the continuation
          // scheduling below. Route a failed downgrade to the backoff path.
          let expireResult:
            | { kind: "expired" }
            | { kind: "skipped"; reason: ReconciliationSkipReason };
          try {
            expireResult = (await ctx.runMutation(
              internal.payments.billing.expireMissingDodoSubscription,
              {
                subscriptionId: sub._id,
                dodoSubscriptionId: sub.dodoSubscriptionId,
                observedAt: now,
              },
            )) as { kind: "expired" } | { kind: "skipped"; reason: ReconciliationSkipReason };
          } catch (expireErr) {
            const expireMsg =
              expireErr instanceof Error ? expireErr.message : String(expireErr);
            // sentry-coverage-ok: Convex auto-Sentry captures console.error.
            console.error(
              `[billing/reconcile] expireMissingDodoSubscription failed for dodoSubscriptionId=${sub.dodoSubscriptionId} userId=${sub.userId}: ${expireMsg}`,
            );
            summary.failed++;
            summary.failures.push({
              dodoSubscriptionId: sub.dodoSubscriptionId,
              error: expireMsg,
            });
            await safeMarkReconcileAttempt(ctx, sub._id, now, true);
            break;
          }
          if (expireResult.kind === "expired") {
            notFoundDowngrades++;
            downgradesThisInvocation++;
            summary.expiredMissing++;
            // sentry-coverage-ok: Convex auto-Sentry captures console.error so
            // ops sees confirmed-gone subscriptions being downgraded.
            console.error(
              `[billing/reconcile] dodoSubscriptionId=${sub.dodoSubscriptionId} userId=${sub.userId} confirmed not-found in Dodo after ${(sub.reconcileFailureCount ?? 0) + 1} attempts; downgraded local row to expired.`,
            );
          } else {
            // A concurrent webhook already moved the row out of the stale set.
            summary.skipped++;
          }
          break;
        }
      }
    }

    // Did we finish this page's eligible rows (none left un-attempted due to the
    // batch/time budget)? If so, and more pages exist, page forward via the
    // opaque cursor. Otherwise keep the cursor so the continuation re-fetches
    // this page and finishes draining it — the rows we just attempted are backed
    // off now, so the eligible set strictly shrinks.
    const pageDrained = eligible.length <= attempted;
    const advanceToNextPage = pageDrained && !scanResult.isDone;
    // Whole non-empty page was ineligible (all inside their backoff window) and
    // more pages remain — surfaced so an operator can tell "cooldown-saturated"
    // from "nothing stale". Position-based paging advances past it regardless,
    // so it never strands the rows behind it.
    summary.windowSaturated = page.length > 0 && eligible.length === 0 && !scanResult.isDone;

    if (summary.windowSaturated) {
      // sentry-coverage-ok: Convex auto-Sentry captures console.error.
      console.error(
        `[billing/reconcile] scan page saturated: all ${page.length} scanned stale rows are within their reconcile backoff window; paging forward to reach rows behind them.`,
      );
    }

    const nextCursor = advanceToNextPage ? scanResult.continueCursor : args.cursor;
    const cursorAdvanced = advanceToNextPage;

    // More work remains if we couldn't attempt every eligible row on this page,
    // or more pages exist beyond it.
    summary.hasMore = eligible.length > attempted || !scanResult.isDone;

    if (summary.failed > 0) {
      console.error(
        `[billing/reconcile] ${summary.failed}/${summary.inspected} attempted stale active subscriptions failed reconciliation`,
      );
    }

    // Chain a continuation when work remains AND we are guaranteed to make
    // progress next invocation: either we attempted rows this pass (the current
    // page's eligible set shrank) or the cursor advanced to a new page.
    // Advancing on a saturated page is what stops a fully-backed-off page from
    // silently stranding the healthy rows behind it. `continuationBudget` is the
    // hard termination cap.
    if (
      summary.hasMore &&
      continuationBudget > 0 &&
      (attempted > 0 || cursorAdvanced)
    ) {
      await ctx.scheduler.runAfter(
        0,
        internal.payments.billing.reconcileMissedDodoRenewals,
        {
          now,
          limit,
          scanLimit,
          continuationBudget: continuationBudget - 1,
          cursor: nextCursor ?? null,
          // Carry the mass-404 breaker state so the cap is per cron cycle.
          notFoundDowngradesSoFar: notFoundDowngrades,
          massNotFoundHalted,
          ...(args.remoteSubscriptionsForTest
            ? { remoteSubscriptionsForTest: args.remoteSubscriptionsForTest }
            : {}),
          ...(args.errorInjectionForTest
            ? { errorInjectionForTest: args.errorInjectionForTest }
            : {}),
        },
      );
      summary.continuationScheduled = true;
    }

    // No run-lock guards a still-draining continuation chain against the next
    // daily cron tick (the two could overlap). Left intentionally: every write
    // path is idempotent under overlap — the per-row mutations re-check
    // staleness + `isNewerEvent(updatedAt, observedAt)` and Convex OCC serializes
    // conflicting writes, so a duplicate pass at worst re-marks a backoff (benign)
    // and never double-applies a reconcile.
    return summary;
  },
});

/**
 * One-shot backfill: populate the new `subscriptions.dodoCustomerId`
 * column for existing rows. Run once after the schema change ships;
 * idempotent (already-populated rows skipped on re-run).
 *
 * Two recovery sources, tried in order:
 *   1. `rawPayload.customer.customer_id` from the subscription row
 *      itself — covers most pre-PR rows (the customer field was on
 *      the original `subscription.active` payload).
 *   2. `customers.dodoCustomerId` matched by the sub's `userId` —
 *      recovers the pathological case where a pre-PR lifecycle event
 *      wiped `rawPayload.customer` before this PR shipped, but the
 *      customers row still has a usable mapping for the same userId.
 *      Refuses cross-user collision (matches by userId only) — this
 *      is a backfill, not a re-attribution.
 *
 * Run:
 *   npx convex run payments/billing:backfillSubscriptionDodoCustomerId
 *
 * Returns
 *   `{ inspected, populatedFromPayload, populatedFromCustomers,
 *      alreadyPopulated, unrecoverable }`
 * so the operator can see which recovery source covered each sub and
 * which rows still need manual triage (unrecoverable = neither source
 * had data).
 */
export const backfillSubscriptionDodoCustomerId = internalMutation({
  args: {},
  handler: async (ctx) => {
    const all = await ctx.db.query("subscriptions").collect();
    const summary = {
      inspected: all.length,
      populatedFromPayload: 0,
      populatedFromCustomers: 0,
      alreadyPopulated: 0,
      unrecoverable: 0,
    };
    for (const sub of all) {
      if (typeof sub.dodoCustomerId === "string" && sub.dodoCustomerId.length > 0) {
        summary.alreadyPopulated++;
        continue;
      }
      // Source 1: rawPayload.
      const payload = sub.rawPayload as
        | { customer?: { customer_id?: unknown } }
        | null
        | undefined;
      const fromPayload = payload?.customer?.customer_id;
      if (typeof fromPayload === "string" && fromPayload.length > 0) {
        await ctx.db.patch(sub._id, { dodoCustomerId: fromPayload });
        summary.populatedFromPayload++;
        continue;
      }
      // Source 2: same-userId customers row (P1 reviewer's
      // "pre-schema row had its rawPayload wiped before the PR" case).
      const customer = await ctx.db
        .query("customers")
        .withIndex("by_userId", (q) => q.eq("userId", sub.userId))
        .first();
      const fromCustomer = customer?.dodoCustomerId;
      if (typeof fromCustomer === "string" && fromCustomer.length > 0) {
        await ctx.db.patch(sub._id, { dodoCustomerId: fromCustomer });
        summary.populatedFromCustomers++;
        continue;
      }
      summary.unrecoverable++;
    }
    return summary;
  },
});

/**
 * One-shot, paged backfill of `paymentEvents.dodoCustomerId` from each row's
 * `rawPayload.customer.customer_id`. The portal's shared-customer guard reads
 * the indexed column; until this runs it also scans the legacy rows that lack
 * it. Idempotent: populated rows are skipped.
 *
 * Run until `isDone`, passing back `continueCursor`:
 *   npx convex run --prod payments/billing:backfillPaymentEventDodoCustomerId \
 *     '{"cursor":null,"numItems":500}'
 */
export const backfillPaymentEventDodoCustomerId = internalMutation({
  args: { cursor: v.union(v.string(), v.null()), numItems: v.number() },
  handler: async (ctx, args) => {
    const page = await ctx.db.query("paymentEvents")
      .paginate({ cursor: args.cursor, numItems: Math.max(1, Math.min(args.numItems, 1000)) });
    const summary = { inspected: page.page.length, populated: 0, alreadyPopulated: 0, unrecoverable: 0 };
    for (const row of page.page) {
      if (row.dodoCustomerId) {
        summary.alreadyPopulated++;
        continue;
      }
      const customerId = paymentEventCustomerId(row.rawPayload);
      if (!customerId) {
        summary.unrecoverable++;
        continue;
      }
      await ctx.db.patch(row._id, { dodoCustomerId: customerId });
      summary.populated++;
    }
    return { ...summary, continueCursor: page.continueCursor, isDone: page.isDone };
  },
});

/**
 * Read-only diagnostic: dump the customers row + every subscription's
 * stored payload data for a list of userIds.
 *
 * Used to triage the cross-user collision class surfaced by
 * `backfillMissingCustomers` — where one Dodo `customer_id` is claimed
 * by one Clerk userId in the `customers` table but appears in another
 * userId's subscription `rawPayload`. Most likely cause: Dodo dedupes
 * customer records by email, so the same email used under two Clerk
 * accounts yields the same `cus_xxx`.
 *
 * Run:
 *   npx convex run --prod payments/billing:inspectCustomerOwnership \
 *     '{"userIds":["user_3Cbg...","user_3Cbi...",...]}'
 *
 * Per-row output includes:
 *   - `customer.email` (canonical email from the customers row)
 *   - `customer.dodoCustomerId`
 *   - `subscriptions[].rawPayloadEmail` (email Dodo sent at webhook time)
 *   - `subscriptions[].rawPayloadCustomerId`
 *
 * If two userIds share the same `customer.email` (or the same
 * `rawPayloadEmail` across their subscriptions), that's the smoking
 * gun for "Dodo dedupes by email + same human made two Clerk
 * accounts". Resolve by emailing the human, asking which account to
 * keep, and merging via `claimSubscription` or a manual patch.
 *
 * Bounded to 50 userIds per call (each performs 2 indexed reads — the
 * Convex query budget is 1s wall-clock + 16k document reads per
 * transaction; 50×2=100 reads is well under both). Greptile P2 review:
 * `v.array` has no built-in maxLength option, so the bound is enforced
 * at the top of the handler with an explicit ConvexError.
 */
export const inspectCustomerOwnership = internalQuery({
  args: { userIds: v.array(v.string()) },
  handler: async (ctx, args) => {
    if (args.userIds.length > 50) {
      throw new ConvexError({
        kind: "TOO_MANY_USERIDS",
        max: 50,
        provided: args.userIds.length,
      });
    }
    const rows = [];
    for (const userId of args.userIds) {
      const customer = await ctx.db
        .query("customers")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .first();
      const subs = await ctx.db
        .query("subscriptions")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .collect();
      rows.push({
        userId,
        customer: customer
          ? {
              dodoCustomerId: customer.dodoCustomerId ?? null,
              email: customer.email,
              normalizedEmail: customer.normalizedEmail ?? null,
              createdAt: new Date(customer.createdAt).toISOString(),
            }
          : null,
        subscriptions: subs.map((s) => {
          const p = s.rawPayload as
            | { customer?: { customer_id?: unknown; email?: unknown } }
            | null
            | undefined;
          return {
            dodoSubscriptionId: s.dodoSubscriptionId,
            planKey: s.planKey,
            status: s.status,
            currentPeriodEnd: new Date(s.currentPeriodEnd).toISOString(),
            rawPayloadCustomerId:
              typeof p?.customer?.customer_id === "string"
                ? p.customer.customer_id
                : null,
            rawPayloadEmail:
              typeof p?.customer?.email === "string" ? p.customer.email : null,
          };
        }),
      });
    }
    return rows;
  },
});

/**
 * Last-resort repair when an entitled user has no `customers` row.
 *
 * The Dodo `subscription.active` handler writes the `subscriptions` row
 * unconditionally but only writes `customers` when `data.customer?.customer_id`
 * is present in the webhook payload (`subscriptionHelpers.ts:525`). Webhook
 * deliveries that omitted the customer field leave the user entitled but with
 * no portal-resolvable record — clicking "Manage Billing" then throws
 * `NO_CUSTOMER`.
 *
 * The subscription row carries the full webhook payload in `rawPayload`, so
 * the dodoCustomerId is recoverable from there. Walk the user's
 * subscriptions newest-first (preferring `active`, then `on_hold` or
 * `cancelled`), find the first one whose `rawPayload.customer.customer_id`
 * is a string, and upsert a customers row from it. Logs at warning level so
 * a sustained repair rate is queryable in Convex logs — that's the signal
 * to harden the webhook handler.
 *
 * Returns the resulting `customers` document, or null if no payload yielded
 * a usable dodoCustomerId (or the dodoCustomerId already maps to a
 * different userId, which is a distinct cross-user integrity issue we
 * deliberately don't auto-overwrite).
 */
export const repairCustomerFromSubscriptionPayload = internalMutation({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    if (await billingDeletionForUser(ctx, args.userId)) return null;
    const subs = await ctx.db
      .query("subscriptions")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .take(50);

    // Prefer active → on_hold → cancelled, then newest updatedAt within tier.
    const priority = (status: string): number =>
      status === "active" ? 0 :
      status === "on_hold" ? 1 :
      status === "cancelled" ? 2 :
      3;
    subs.sort((a, b) => {
      const pa = priority(a.status);
      const pb = priority(b.status);
      if (pa !== pb) return pa - pb;
      return b.updatedAt - a.updatedAt;
    });

    for (const sub of subs) {
      const payload = sub.rawPayload as
        | { customer?: { customer_id?: unknown; email?: unknown } }
        | null
        | undefined;
      const rawId = payload?.customer?.customer_id;
      const dodoCustomerId = typeof rawId === "string" && rawId.length > 0 ? rawId : null;
      if (!dodoCustomerId) continue;

      const rawEmail = payload?.customer?.email;
      const email = typeof rawEmail === "string" ? rawEmail : "";
      const normalizedEmail = email.trim().toLowerCase();
      const now = Date.now();

      // Cross-user collision check: if a customers row with this
      // dodoCustomerId already exists for a DIFFERENT userId, don't
      // auto-overwrite — that's a cross-user integrity issue (one Dodo
      // customer mapped to two Clerk users) that deserves manual triage.
      const collidingByDodo = await ctx.db
        .query("customers")
        .withIndex("by_dodoCustomerId", (q) => q.eq("dodoCustomerId", dodoCustomerId))
        .first();
      if (collidingByDodo && collidingByDodo.userId !== args.userId) {
        console.warn(
          `[billing/repair] customers.dodoCustomerId=${dodoCustomerId} already mapped to userId=${collidingByDodo.userId}; refusing to remap to userId=${args.userId}.`,
        );
        return null;
      }

      // by_userId precedence: a row may already exist for this user
      // WITHOUT a dodoCustomerId (the field is `v.optional(v.string())`
      // so a null/missing value is a valid pre-existing schema state).
      // In that case, PATCH the existing row instead of inserting a
      // second one — `getCustomerByUserId` uses `.first()` defensively,
      // so a duplicate row would be a silent orphan. Greptile P1 review.
      const existingByUser = await ctx.db
        .query("customers")
        .withIndex("by_userId", (q) => q.eq("userId", args.userId))
        .first();
      if (existingByUser) {
        console.warn(
          `[billing/repair] Patching dodoCustomerId=${dodoCustomerId} into existing customers row for userId=${args.userId} (dodoSubscriptionId=${sub.dodoSubscriptionId}). Webhook gap — investigate subscriptionHelpers.ts:520-549.`,
        );
        await ctx.db.patch(existingByUser._id, {
          dodoCustomerId,
          // Only refresh email/normalizedEmail when payload supplied one;
          // never blank out a previously-populated value.
          ...(email ? { email, normalizedEmail } : {}),
          updatedAt: now,
        });
        return await ctx.db.get(existingByUser._id);
      }

      console.warn(
        `[billing/repair] Inserting customers row for userId=${args.userId} from subscription rawPayload (dodoSubscriptionId=${sub.dodoSubscriptionId}). Webhook gap — investigate subscriptionHelpers.ts:520-549.`,
      );
      const insertedId = await ctx.db.insert("customers", {
        userId: args.userId,
        dodoCustomerId,
        email,
        normalizedEmail,
        createdAt: now,
        updatedAt: now,
      });
      return await ctx.db.get(insertedId);
    }

    // No subscription payload carried a usable customer_id. Caller throws
    // NO_CUSTOMER and the client shows a "contact support" toast.
    return null;
  },
});

/**
 * Operator-run backfill: proactively heal users affected by the
 * `subscription.active → customers` webhook gap before they hit
 * "Manage Billing" themselves.
 *
 * Walks every subscription, groups by `userId`, and for each user with at
 * least one subscription but no `customers` row, invokes
 * `repairCustomerFromSubscriptionPayload`. Returns a structured summary so
 * the operator can verify how many users were repaired vs. how many
 * couldn't be (e.g. rawPayload also lacked `customer_id`, which means
 * support needs to manually re-link the user via Dodo's dashboard).
 *
 * Run:
 *   npx convex run payments/billing:backfillMissingCustomers
 *
 * Idempotent — re-running after a successful pass is a no-op because every
 * affected user now has a customers row.
 *
 * WORLDMONITOR-R5 surfaced this gap for one user; the backfill is the
 * "find everyone else" sweep.
 */
export const backfillMissingCustomers = internalMutation({
  args: {},
  handler: async (ctx) => {
    // Walk all subscriptions, dedupe to one userId per pass. .collect() is
    // bounded by Convex's per-mutation read limit (~16k rows) which is
    // fine for the current subscription volume; if this ever overflows
    // we'd switch to paginate() — left as a follow-up because today's
    // user base is well under the limit.
    const allSubs = await ctx.db.query("subscriptions").collect();
    const userIds = new Set<string>();
    for (const sub of allSubs) userIds.add(sub.userId);

    const summary = {
      usersInspected: userIds.size,
      alreadyHadCustomer: 0,
      skippedDeleted: 0,
      repaired: 0,
      couldNotRepair: 0,
      // userIds that need manual support touch — rawPayload didn't carry
      // a usable customer_id and we refuse to silently fabricate one.
      unresolved: [] as string[],
    };

    for (const userId of userIds) {
      if (await billingDeletionForUser(ctx, userId)) {
        summary.skippedDeleted++;
        continue;
      }
      const existing = await ctx.db
        .query("customers")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .first();
      if (existing?.dodoCustomerId) {
        summary.alreadyHadCustomer++;
        continue;
      }
      // Inline the repair logic rather than calling
      // `repairCustomerFromSubscriptionPayload` so we stay inside a single
      // mutation transaction (Convex doesn't allow mutations to invoke
      // other mutations via runMutation — that's an action-only API).
      const subs = await ctx.db
        .query("subscriptions")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .take(50);
      const priority = (status: string): number =>
        status === "active" ? 0 :
        status === "on_hold" ? 1 :
        status === "cancelled" ? 2 :
        3;
      subs.sort((a, b) => {
        const pa = priority(a.status);
        const pb = priority(b.status);
        if (pa !== pb) return pa - pb;
        return b.updatedAt - a.updatedAt;
      });

      let repairedThisUser = false;
      for (const sub of subs) {
        const payload = sub.rawPayload as
          | { customer?: { customer_id?: unknown; email?: unknown } }
          | null
          | undefined;
        const rawId = payload?.customer?.customer_id;
        const dodoCustomerId = typeof rawId === "string" && rawId.length > 0 ? rawId : null;
        if (!dodoCustomerId) continue;
        const rawEmail = payload?.customer?.email;
        const email = typeof rawEmail === "string" ? rawEmail : "";
        const normalizedEmail = email.trim().toLowerCase();
        const now = Date.now();
        const collision = await ctx.db
          .query("customers")
          .withIndex("by_dodoCustomerId", (q) => q.eq("dodoCustomerId", dodoCustomerId))
          .first();
        if (collision) {
          if (collision.userId !== userId) {
            // Cross-user collision — refuse to remap. Logged for triage.
            console.warn(
              `[billing/backfill] cross-user collision: dodoCustomerId=${dodoCustomerId} already maps to userId=${collision.userId}; skipping userId=${userId}.`,
            );
            break;
          }
          // by_dodoCustomerId match for the SAME user already covers
          // the by_userId case for the dominant path. Count as repaired.
          repairedThisUser = true;
          break;
        }
        // by_userId precedence: when `existing` row lacks `dodoCustomerId`
        // (valid schema state since the field is `v.optional`), PATCH that
        // row rather than inserting a second customers doc for the same
        // user. `getCustomerByUserId` uses `.first()` defensively, so a
        // duplicate would be a silent orphan. Greptile P1 review.
        if (existing) {
          console.warn(
            `[billing/backfill] Patching dodoCustomerId=${dodoCustomerId} into existing customers row for userId=${userId} (dodoSubscriptionId=${sub.dodoSubscriptionId}).`,
          );
          await ctx.db.patch(existing._id, {
            dodoCustomerId,
            ...(email ? { email, normalizedEmail } : {}),
            updatedAt: now,
          });
        } else {
          await ctx.db.insert("customers", {
            userId,
            dodoCustomerId,
            email,
            normalizedEmail,
            createdAt: now,
            updatedAt: now,
          });
          console.warn(
            `[billing/backfill] Inserted customers row for userId=${userId} from subscription dodoSubscriptionId=${sub.dodoSubscriptionId}.`,
          );
        }
        repairedThisUser = true;
        break;
      }

      if (repairedThisUser) {
        summary.repaired++;
      } else {
        summary.couldNotRepair++;
        summary.unresolved.push(userId);
      }
    }

    return summary;
  },
});

/**
 * Internal query to retrieve the active subscription for a user.
 * Returns null if no subscription or if the subscription is cancelled/expired.
 */
export const getActiveSubscription = internalQuery({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    // Find an active subscription (not cancelled, expired, or on_hold).
    // on_hold subs have failed payment — don't allow plan changes on them.
    const allSubs = await ctx.db
      .query("subscriptions")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .take(50);

    const activeSub = allSubs.find((s) => s.status === "active");
    return activeSub ?? null;
  },
});

/**
 * Billing family for the duplicate-checkout guards. api_starter and
 * api_business are DISTINCT pricing-page tiers but the SAME product line:
 * an active Starter customer clicking "API Business" on /pro must hit the
 * duplicate-subscription dialog and be routed to the billing portal (where
 * the #4634 Dodo collection upgrade lives) — NOT be sold a second
 * concurrent API subscription ($99.99 + $249.99 double-billing; PR #4946
 * review). Pro ↔ API cross-line purchases remain deliberately allowed: the
 * entitlement grants what both plans include (recomputeEntitlementFromAllSubs
 * stores the second plan as an add-on), so a Pro Business holder who buys an
 * API plan keeps the desktop keys, priority support and travel risk
 * assessment beside the API (#11512).
 *
 * pro_business joins the `pro` family for the same reason: Pro Business is
 * a strictly-larger Pro, so holding both is always double-billing ($39.99 +
 * $69.99) for one dashboard. The upgrade path out of that block is the
 * carve-out below, not a second subscription.
 */
export function checkoutBillingFamily(tierGroup: string): string {
  if (tierGroup.startsWith("api_")) return "api";
  return tierGroup === "pro_business" ? "pro" : tierGroup;
}

/**
 * The one same-family pairing a cancelled subscription must NOT block: a Pro
 * subscriber who cancelled (non-renewing, possibly still paid through) buying
 * Pro Business. Cancelling is exactly what we tell them to do first — Pro and
 * Pro Business are separate Dodo products, so the portal cannot perform the
 * change — and an annual subscriber would otherwise be locked out for months.
 *
 * Upgrade direction only, and cancelled only: an ACTIVE (or on_hold) Pro still
 * blocks, and a cancelled Pro Business still blocks a Pro purchase.
 */
function isCancelledProBeforeProBusinessUpgrade(
  existingTierGroup: string,
  existingStatus: string,
  targetTierGroup: string,
): boolean {
  return (
    targetTierGroup === "pro_business" &&
    existingTierGroup === "pro" &&
    existingStatus === "cancelled"
  );
}

/**
 * Internal query used by checkout creation to prevent duplicate subscriptions.
 *
 * Blocks new checkout sessions when the user already has an active
 * subscription in the same billing family (see checkoutBillingFamily —
 * api_starter and api_business count as one family, as do pro and
 * pro_business), or an on_hold/cancelled subscription that still has time
 * remaining in the current billing period — except for the cancelled-Pro →
 * Pro Business upgrade carve-out (isCancelledProBeforeProBusinessUpgrade).
 * This is an app-side guard only; Dodo's "Allow Multiple Subscriptions"
 * setting is still the provider-side backstop for races before webhook
 * ingestion updates Convex.
 */
export const getCheckoutBlockingSubscription = internalQuery({
  args: {
    userId: v.string(),
    productId: v.string(),
  },
  handler: async (ctx, args) => {
    const targetPlanKey = resolveProductToPlan(args.productId);
    if (!targetPlanKey) return null;

    const targetCatalogEntry = PRODUCT_CATALOG[targetPlanKey];
    if (!targetCatalogEntry) return null;

    const now = Date.now();
    const isMcpDiscountOffer = targetCatalogEntry.offerChannel === "mcp";
    const blockingSubs = (await ctx.db
      .query("subscriptions")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .collect())
      .filter((sub) => {
        const existingCatalogEntry = PRODUCT_CATALOG[sub.planKey];
        if (!existingCatalogEntry) return false;
        if (
          !isMcpDiscountOffer &&
          checkoutBillingFamily(existingCatalogEntry.tierGroup) !==
          checkoutBillingFamily(targetCatalogEntry.tierGroup)
        ) return false;
        if (
          isCancelledProBeforeProBusinessUpgrade(
            existingCatalogEntry.tierGroup,
            sub.status,
            targetCatalogEntry.tierGroup,
          )
        ) return false;
        // An on_hold row blocks for its whole retry window: Dodo may still
        // charge it, and a second subscription would bill twice. A cancelled
        // row will never charge again, so it blocks only while it still
        // grants access (a cancel during a failed-renewal hold ends at the
        // hold's grace, not the unpaid period end).
        return sub.status === "cancelled" ? hasAccessAt(sub, now) : isCoveringAt(sub, now);
      })
      .sort((a, b) => {
        const pa = getSubscriptionStatusPriority(a.status);
        const pb = getSubscriptionStatusPriority(b.status);
        if (pa !== pb) return pa - pb;
        if (a.currentPeriodEnd !== b.currentPeriodEnd) {
          return b.currentPeriodEnd - a.currentPeriodEnd;
        }
        return b.updatedAt - a.updatedAt;
      });

    const blocking = blockingSubs[0];
    if (!blocking) return null;

    return {
      planKey: blocking.planKey,
      displayName: PRODUCT_CATALOG[blocking.planKey]?.displayName ?? blocking.planKey,
      status: blocking.status,
      currentPeriodEnd: blocking.currentPeriodEnd,
      dodoSubscriptionId: blocking.dodoSubscriptionId,
    };
  },
});

/**
 * Checks whether the user currently holds an active paid entitlement (tier >= 1)
 * regardless of whether a covering Dodo subscription exists (covers one-time
 * passes, accepted Business seat grants, Enterprise seats, and comp grants).
 * Used as a defense-in-depth guard for MCP-exclusive Pro checkouts.
 */
export const getCheckoutBlockingPaidEntitlement = internalQuery({
  args: {
    userId: v.string(),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    const entitlement = await ctx.db
      .query("entitlements")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .first();
    if (!entitlement || entitlement.validUntil < now) return null;
    const merged = rowFeatures(entitlement, now);
    if (merged.tier < 1) return null;
    return {
      planKey: entitlement.planKey,
      displayName: PRODUCT_CATALOG[entitlement.planKey]?.displayName ?? entitlement.planKey,
    };
  },
});

/**
 * How recent a pending payment must be to block a new checkout (#4438).
 *
 * A pending 3DS/SCA payment older than this window no longer blocks — an
 * abandoned attempt should not lock the user out of retrying for hours. The
 * override dialog makes an over-long window tolerable (always escapable), so
 * err slightly long if tuning. Single source of truth: change it here only.
 */
export const PENDING_PAYMENT_BLOCK_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
export const STUCK_PAYMENT_RECONCILIATION_THRESHOLD_MS = 6 * 60 * 60 * 1000; // 6 hours
export const STUCK_PAYMENT_RECONCILIATION_LOOKBACK_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
export const STUCK_PAYMENT_RECONCILIATION_BATCH_SIZE = 25;
// A stale pending payment older than this no longer gets a "continue checkout"
// email — the Dodo hosted-checkout link expires, so a confident email with a
// dead link is worse than none. Older candidates route to the ops path instead.
export const STUCK_PAYMENT_CUSTOMER_EMAIL_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_STUCK_PAYMENT_RECONCILIATION_BATCH_SIZE = 100;
const MAX_STUCK_PAYMENT_RECONCILIATION_SCAN_ROWS = 500;
const STUCK_PAYMENT_EMAIL_FROM = "World Monitor <noreply@worldmonitor.app>";
const STUCK_PAYMENT_SUPPORT_EMAIL = "support@worldmonitor.app";
// Bound the Resend POST so a hung socket can't stall the batch (a known repo
// failure class — a network read with no timeout drains the event loop).
const STUCK_PAYMENT_RESEND_TIMEOUT_MS = 10 * 1000;
// Same bound for the Dodo poll — the highest-cardinality call (one per
// candidate, up to the batch size sequentially). The SDK default is 60s x 2
// retries (~180s), so one degraded response could otherwise burn the whole
// action during exactly the Dodo outage this cron exists to survive.
const STUCK_PAYMENT_DODO_RETRIEVE_TIMEOUT_MS = 10 * 1000;
// Sentinel recorded on the marker when Dodo returns no status at all — keeps
// the `observedStatus` field a non-empty string (v.string()) while preserving
// "we polled but Dodo told us nothing" for triage.
const UNKNOWN_DODO_PAYMENT_STATUS = "unknown";

function isPendingPaymentStatus(status: string): boolean {
  return status === "processing" || status === "requires_customer_action";
}

function isTerminalPaymentStatus(status: string): status is "succeeded" | "failed" | "cancelled" {
  return status === "succeeded" || status === "failed" || status === "cancelled";
}

function boundedPositiveInteger(value: number | undefined, fallback: number, max: number): number {
  if (!Number.isFinite(value) || value === undefined) return fallback;
  return Math.max(1, Math.min(max, Math.floor(value)));
}

function boundedPositiveMs(value: number | undefined, fallback: number): number {
  if (!Number.isFinite(value) || value === undefined) return fallback;
  return Math.max(1, Math.floor(value));
}

type DodoPaymentLookup = {
  status?: unknown;
  payment_id?: unknown;
  subscription_id?: unknown;
  total_amount?: unknown;
  amount?: unknown;
  currency?: unknown;
  payment_link?: unknown;
  customer?: {
    email?: unknown;
    name?: unknown;
  } | null;
};

type StuckPaymentCandidate = {
  userId: string;
  dodoPaymentId: string;
  dodoSubscriptionId?: string;
  planKey?: string;
  amount: number;
  currency: string;
  pendingStatus: "processing" | "requires_customer_action";
  pendingOccurredAt: number;
};

type ReconcileStuckPendingPaymentsSummary = {
  candidates: number;
  terminalReconciled: number;
  customerNotified: number;
  opsNotified: number;
  alreadySkipped: number;
  unknownStatus: number;
  pollFailed: number;
  emailFailed: number;
  recordFailed: number;
};

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** The stuck-checkout customer email body. Exported for tests. */
export function stuckPaymentEmailHtml(args: { planName: string; checkoutUrl: string; supportEmail: string }): string {
  const support = escapeEmailHtml(args.supportEmail);
  return emailFrame({
    preheader: "Your payment is still waiting for bank or card verification.",
    kicker: "Billing",
    accent: EMAIL_AMBER,
    bodyHtml: `${emailHeading("Your World Monitor checkout still needs action")}
      ${emailCard(emailParagraph(`Your <strong style="color: #fff;">${escapeEmailHtml(args.planName)}</strong> payment is still waiting for bank or card verification. You can safely continue checkout from the button below.`), { color: EMAIL_AMBER })}
      ${emailButton(args.checkoutUrl, "Continue checkout", EMAIL_AMBER)}
      ${emailNote(`If you already completed payment, you can ignore this email or contact <a href="mailto:${support}" style="color: ${EMAIL_AMBER};">${support}</a>.`)}`,
    footerNote: "You're receiving this because a World Monitor checkout was started with this address.",
  });
}

function extractDodoPaymentStatus(payment: unknown): string | null {
  if (!payment || typeof payment !== "object") return null;
  const rawStatus = (payment as DodoPaymentLookup).status;
  return typeof rawStatus === "string" && rawStatus.length > 0 ? rawStatus : null;
}

async function retrieveDodoPayment(dodoPaymentId: string): Promise<unknown> {
  const client = getDodoClient();
  return await client.payments.retrieve(dodoPaymentId, {
    timeout: STUCK_PAYMENT_DODO_RETRIEVE_TIMEOUT_MS,
    maxRetries: 1,
  });
}

async function sendStuckPaymentEmail(
  ctx: Pick<ActionCtx, "runQuery">,
  payment: DodoPaymentLookup,
  planKey: string | undefined,
  dodoPaymentId: string,
): Promise<"customer_notified" | "ops_notified"> {
  const email = readString(payment.customer?.email);
  const checkoutUrl = readString(payment.payment_link);
  const apiKey = process.env.RESEND_API_KEY;

  if (!email || !checkoutUrl) return "ops_notified";
  if (!apiKey) {
    console.warn("[billing/reconciliation] RESEND_API_KEY not set; skipping stuck-payment customer email.");
    return "ops_notified";
  }

  const planName = planKey ? PRODUCT_CATALOG[planKey]?.displayName ?? "World Monitor" : "World Monitor";
  const html = stuckPaymentEmailHtml({ planName, checkoutUrl, supportEmail: STUCK_PAYMENT_SUPPORT_EMAIL });

  // Shared helper: checks local suppression (this sender used to skip it)
  // and keeps reply_to on support@.
  let result;
  try {
    result = await sendResendEmail(ctx, {
      apiKey,
      from: STUCK_PAYMENT_EMAIL_FROM,
      to: email,
      subject: "Complete your World Monitor checkout",
      html,
      replyTo: STUCK_PAYMENT_SUPPORT_EMAIL,
      purpose: "transactional",
      timeoutMs: STUCK_PAYMENT_RESEND_TIMEOUT_MS,
      idempotencyKey: `stuck-payment/${dodoPaymentId}`,
    });
  } catch (err) {
    // Network errors propagate (the caller counts them as emailFailed);
    // a non-2xx response falls back to the ops path, as before.
    if (!(err instanceof ResendSendError)) throw err;
    // Log the status only — the response body can echo the recipient email.
    console.warn(`[billing/reconciliation] Resend stuck-payment email failed with HTTP ${err.status}.`);
    return "ops_notified";
  }
  if (!result.sent) {
    console.log("[billing/reconciliation] Stuck-payment customer email skipped: recipient is suppressed.");
    return "ops_notified";
  }

  return "customer_notified";
}

/**
 * Internal query used by checkout creation to prevent DUPLICATE PENDING
 * PAYMENTS (#4438) — the gap the subscription guard above cannot see.
 *
 * A pending 3DS/SCA payment (`paymentEvents.status` ∈ {processing,
 * requires_customer_action}) never created a subscription row, so
 * `getCheckoutBlockingSubscription` returns null and the customer can stack
 * duplicate payments by retrying. This guard blocks a new checkout when the
 * user has a recent pending payment in the SAME tier group as the product
 * being purchased — identical tier-group scoping to the subscription guard
 * (a pending Pro payment must NOT block an API checkout).
 *
 * Fails open: a pending row whose tier group is unresolvable (no `planKey`, or
 * a planKey absent from the catalog) never blocks. A false block (locking a
 * paying user out) is worse than a missed dedup (mitigated by the dialog on the
 * next attempt and the eventual reconciliation cron).
 */
export const getBlockingPendingPayment = internalQuery({
  args: {
    userId: v.string(),
    productId: v.string(),
  },
  handler: async (ctx, args) => {
    const targetPlanKey = resolveProductToPlan(args.productId);
    if (!targetPlanKey) return null;

    const targetCatalogEntry = PRODUCT_CATALOG[targetPlanKey];
    if (!targetCatalogEntry) return null;

    const windowStart = Date.now() - PENDING_PAYMENT_BLOCK_WINDOW_MS;

    // Time-bounded read: only rows within the staleness window. `paymentEvents`
    // is append-only and carries full `rawPayload`, so collecting a user's whole
    // history would grow unbounded and could throw (rejecting the checkout =
    // fail-CLOSED). A terminal row always post-dates its own pending row, so any
    // resolution of a recent pending payment is also within the window — this
    // slice is sufficient to detect it.
    const recent = await ctx.db
      .query("paymentEvents")
      .withIndex("by_userId_occurredAt", (q) =>
        q.eq("userId", args.userId).gt("occurredAt", windowStart),
      )
      .collect();

    // `paymentEvents` never patches/reconciles — a 3DS payment that went
    // processing -> succeeded/failed leaves BOTH rows. A payment is only still
    // "in progress" if its dodoPaymentId has NO terminal (non-pending) charge
    // row. Without this, a failed/succeeded payment's lingering
    // `requires_customer_action` row would falsely block the retry path for the
    // whole window — degrading the exact flow this guard is meant to smooth.
    const isPending = (status: string) =>
      status === "processing" || status === "requires_customer_action";
    const resolvedPaymentIds = new Set<string>();
    for (const ev of recent) {
      if (ev.type === "charge" && !isPending(ev.status)) {
        resolvedPaymentIds.add(ev.dodoPaymentId);
      }
    }

    const isMcpDiscountOffer = targetCatalogEntry.offerChannel === "mcp";
    const blocking = recent
      .filter((ev) => {
        if (ev.type !== "charge") return false;
        if (!isPending(ev.status)) return false;
        if (resolvedPaymentIds.has(ev.dodoPaymentId)) return false;
        // Fail open when the tier group is unresolvable.
        if (!ev.planKey) return false;
        const entry = PRODUCT_CATALOG[ev.planKey];
        if (!entry) return false;
        if (isMcpDiscountOffer) {
          return entry.features.tier >= 1;
        }
        // Same family scoping as the subscription guard: a pending Starter
        // payment blocks a Business checkout (and vice versa), while a
        // pending Pro payment never blocks an API purchase.
        return (
          checkoutBillingFamily(entry.tierGroup) ===
          checkoutBillingFamily(targetCatalogEntry.tierGroup)
        );
      })
      .sort((a, b) => b.occurredAt - a.occurredAt)[0];

    if (!blocking || !blocking.planKey) return null;

    return {
      planKey: blocking.planKey,
      displayName: PRODUCT_CATALOG[blocking.planKey]?.displayName ?? blocking.planKey,
      occurredAt: blocking.occurredAt,
    };
  },
});

export const listStuckPendingPaymentCandidates = internalQuery({
  args: {
    thresholdMs: v.optional(v.number()),
    lookbackMs: v.optional(v.number()),
    batchSize: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const thresholdMs = boundedPositiveMs(args.thresholdMs, STUCK_PAYMENT_RECONCILIATION_THRESHOLD_MS);
    const lookbackMs = boundedPositiveMs(args.lookbackMs, STUCK_PAYMENT_RECONCILIATION_LOOKBACK_MS);
    const batchSize = boundedPositiveInteger(
      args.batchSize,
      STUCK_PAYMENT_RECONCILIATION_BATCH_SIZE,
      MAX_STUCK_PAYMENT_RECONCILIATION_BATCH_SIZE,
    );

    const now = Date.now();
    const staleBefore = now - thresholdMs;
    const lookbackStart = now - lookbackMs;
    // Scan NEWEST-first: past the scan cap, the freshly-stuck rows (the ones a
    // customer might still act on) stay visible, while the oldest ops-only rows
    // are the ones deferred to a later run. Ascending order did the opposite —
    // fresh stuck payments could silently fall off the end of the window.
    const paymentEvents = await ctx.db
      .query("paymentEvents")
      .withIndex("by_occurredAt", (q) =>
        q.gt("occurredAt", lookbackStart).lt("occurredAt", staleBefore),
      )
      .order("desc")
      .take(MAX_STUCK_PAYMENT_RECONCILIATION_SCAN_ROWS);

    if (paymentEvents.length >= MAX_STUCK_PAYMENT_RECONCILIATION_SCAN_ROWS) {
      // Cap hit: only the newest 500 rows in the window were scanned. Because
      // every run rescans newest-first, rows older than that frontier are NOT
      // merely deferred to the next run — they stay invisible until the newer
      // backlog clears. Surface it so ops widen the cap / shorten the cadence
      // (a cursor/watermark would be the durable fix if this recurs).
      console.error(
        `[billing/reconciliation] scan cap hit: ${MAX_STUCK_PAYMENT_RECONCILIATION_SCAN_ROWS} rows in the ` +
        `${Math.round(lookbackMs / (24 * 60 * 60 * 1000))}d window; rows older than the newest ` +
        `${MAX_STUCK_PAYMENT_RECONCILIATION_SCAN_ROWS} stay unscanned until the backlog clears.`,
      );
    }

    const candidates: StuckPaymentCandidate[] = [];
    const seenPaymentIds = new Set<string>();
    for (const ev of paymentEvents) {
      if (candidates.length >= batchSize) break;
      if (ev.type !== "charge") continue;
      if (!isPendingPaymentStatus(ev.status)) continue;
      if (seenPaymentIds.has(ev.dodoPaymentId)) continue;
      seenPaymentIds.add(ev.dodoPaymentId);

      const marker = await ctx.db
        .query("paymentReconciliationAttempts")
        .withIndex("by_dodoPaymentId", (q) => q.eq("dodoPaymentId", ev.dodoPaymentId))
        .first();
      if (marker) continue;

      const history = await ctx.db
        .query("paymentEvents")
        .withIndex("by_dodoPaymentId", (q) => q.eq("dodoPaymentId", ev.dodoPaymentId))
        .collect();
      if (history.some((row) => row.type === "charge" && isTerminalPaymentStatus(row.status))) {
        continue;
      }

      candidates.push({
        userId: ev.userId,
        dodoPaymentId: ev.dodoPaymentId,
        dodoSubscriptionId: ev.dodoSubscriptionId,
        planKey: ev.planKey,
        amount: ev.amount,
        currency: ev.currency,
        pendingStatus: ev.status as "processing" | "requires_customer_action",
        pendingOccurredAt: ev.occurredAt,
      });
    }

    return candidates;
  },
});

/**
 * Claims a reconciliation marker for one stuck pending payment, recording the
 * status Dodo reported when we polled it.
 *
 * This is the idempotency barrier for the whole flow: the action writes the
 * marker HERE, before sending any customer email, so a transient failure after
 * this point can never re-email the customer on the next daily run (the
 * candidate query skips any payment that already has a marker).
 *
 * Outcomes:
 *   - `already_marked` / `already_terminal` — a prior run or a webhook won;
 *     nothing written.
 *   - `terminal_reconciled` — Dodo now reports a terminal status (a dropped
 *     webhook); backfill the missing paymentEvents row + a terminal marker.
 *   - `pending_claimed` — any non-terminal status (recognised 3DS-pending,
 *     an unrecognised IntentStatus like `requires_payment_method`, or the
 *     `unknown` sentinel when Dodo returned no status). Writes a PROVISIONAL
 *     `ops_notified` marker; the action later calls
 *     `finalizeStuckPaymentReconciliation` to upgrade it to `customer_notified`
 *     on a successful email, or to page ops. Mirrors
 *     `derivePaymentEventStatus`'s collapse of non-terminal IntentStatus — a
 *     stuck payment is NEVER dropped without a marker (its absence is what
 *     causes daily re-polling for 14 days + batch-slot starvation).
 */
export const claimStuckPaymentReconciliation = internalMutation({
  args: {
    userId: v.string(),
    dodoPaymentId: v.string(),
    dodoSubscriptionId: v.optional(v.string()),
    planKey: v.optional(v.string()),
    amount: v.number(),
    currency: v.string(),
    pendingOccurredAt: v.number(),
    observedStatus: v.string(),
    rawPayload: v.any(),
  },
  handler: async (ctx, args) => {
    const existingMarker = await ctx.db
      .query("paymentReconciliationAttempts")
      .withIndex("by_dodoPaymentId", (q) => q.eq("dodoPaymentId", args.dodoPaymentId))
      .first();
    if (existingMarker) return { action: "already_marked" as const };

    const history = await ctx.db
      .query("paymentEvents")
      .withIndex("by_dodoPaymentId", (q) => q.eq("dodoPaymentId", args.dodoPaymentId))
      .collect();
    if (history.some((row) => row.type === "charge" && isTerminalPaymentStatus(row.status))) {
      return { action: "already_terminal" as const };
    }

    const deletion = await billingDeletionForUser(ctx, args.userId);
    const retainedUserId = deletion ? tombstoneUserId(deletion.userIdHash) : args.userId;
    if (deletion && !isTerminalPaymentStatus(args.observedStatus)) {
      return { action: "account_deleted" as const };
    }
    const now = Date.now();
    if (isTerminalPaymentStatus(args.observedStatus)) {
      await ctx.db.insert("paymentEvents", {
        userId: retainedUserId,
        dodoPaymentId: args.dodoPaymentId,
        type: "charge",
        amount: args.amount,
        currency: args.currency,
        status: args.observedStatus,
        dodoSubscriptionId: args.dodoSubscriptionId,
        planKey: args.planKey,
        dodoCustomerId: paymentEventCustomerId(args.rawPayload),
        rawPayload: deletion ? redactBillingPayload(args.rawPayload) : args.rawPayload,
        occurredAt: now,
      });
      await ctx.db.insert("paymentReconciliationAttempts", {
        dodoPaymentId: args.dodoPaymentId,
        userId: retainedUserId,
        planKey: args.planKey,
        action: "terminal_reconciled",
        observedStatus: args.observedStatus,
        pendingOccurredAt: args.pendingOccurredAt,
        reconciledAt: now,
      });

      // Dropped-webhook guard: a payment webhook that never arrived may have
      // travelled with a dropped `subscription.active` webhook — the customer
      // is charged but never entitled, and no other reconciler catches a
      // never-activated sub (#4794's renewal reconciler only scans active
      // rows). Silently closing the case here would bury it. Page ops when a
      // succeeded charge has a subscription id but no subscription row at all.
      if (!deletion && args.observedStatus === "succeeded" && args.dodoSubscriptionId) {
        const sub = await ctx.db
          .query("subscriptions")
          .withIndex("by_dodoSubscriptionId", (q) =>
            q.eq("dodoSubscriptionId", args.dodoSubscriptionId!),
          )
          .first();
        if (!sub) {
          console.error(
            `[billing/reconciliation] reconciled a SUCCEEDED payment with no subscription row: ` +
            `paymentId=${args.dodoPaymentId} userId=${args.userId} subscriptionId=${args.dodoSubscriptionId}. ` +
            `Charged customer may lack entitlement (dropped subscription.active webhook) — ops follow-up required.`,
          );
        }
      }
      return { action: "terminal_reconciled" as const };
    }

    // Non-terminal (recognised pending OR unrecognised / `unknown`): claim a
    // PROVISIONAL ops_notified marker. No console.error here — the true
    // outcome (customer emailed vs ops paged) isn't known until the action
    // finalizes, and paging ops for a customer we then successfully email
    // would be a false alarm.
    await ctx.db.insert("paymentReconciliationAttempts", {
      dodoPaymentId: args.dodoPaymentId,
      userId: retainedUserId,
      planKey: args.planKey,
      action: "ops_notified",
      observedStatus: args.observedStatus,
      pendingOccurredAt: args.pendingOccurredAt,
      reconciledAt: now,
    });
    return { action: "pending_claimed" as const };
  },
});

/**
 * Finalizes a claimed (provisional `ops_notified`) marker once the action
 * knows the email outcome.
 *
 * - `notified: true`  → the customer email was sent; upgrade the marker to
 *   `customer_notified`. No ops page.
 * - `notified: false` → ops follow-up (unrecognised status, stale checkout
 *   link, missing email/link, RESEND_API_KEY unset, or a Resend non-2xx). The
 *   marker stays `ops_notified` and we `console.error` — Convex auto-Sentry
 *   forwards console.error (the refund-alert precedent in
 *   subscriptionHelpers.ts), so ops is ACTUALLY paged instead of the
 *   never-surfaced console.warn this replaced.
 */
export const finalizeStuckPaymentReconciliation = internalMutation({
  args: {
    dodoPaymentId: v.string(),
    notified: v.boolean(),
  },
  handler: async (ctx, args) => {
    const marker = await ctx.db
      .query("paymentReconciliationAttempts")
      .withIndex("by_dodoPaymentId", (q) => q.eq("dodoPaymentId", args.dodoPaymentId))
      .first();
    if (!marker) {
      // The claim always inserts a marker, so a missing one means a concurrent
      // delete or a caller bug — surface it rather than silently no-op.
      console.warn(
        `[billing/reconciliation] finalize found no marker for paymentId=${args.dodoPaymentId}.`,
      );
      return { action: "marker_missing" as const };
    }
    // Idempotent: a re-run that already upgraded this marker must not downgrade.
    if (marker.action === "customer_notified") {
      return { action: "customer_notified" as const };
    }

    if (args.notified) {
      await ctx.db.patch(marker._id, { action: "customer_notified", reconciledAt: Date.now() });
      return { action: "customer_notified" as const };
    }

    console.error(
      `[billing/reconciliation] stale Dodo payment still pending after threshold: ` +
      `paymentId=${marker.dodoPaymentId} userId=${marker.userId} status=${marker.observedStatus} ` +
      `pendingOccurredAt=${marker.pendingOccurredAt}. Ops follow-up required.`,
    );
    return { action: "ops_notified" as const };
  },
});

export const reportPaymentReconciliationFailure = internalMutation({
  args: {
    phase: v.union(v.literal("poll"), v.literal("email"), v.literal("record")),
    dodoPaymentId: v.string(),
    errorMessage: v.string(),
  },
  handler: async (_ctx, args) => {
    throw new Error(
      `[billing/reconciliation] ${args.phase} phase failed paymentId=${args.dodoPaymentId}: ${args.errorMessage}`,
    );
  },
});

export const reconcileStuckPendingPayments = internalAction({
  args: {
    thresholdMs: v.optional(v.number()),
    lookbackMs: v.optional(v.number()),
    batchSize: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<ReconcileStuckPendingPaymentsSummary> => {
    const candidates = await ctx.runQuery(
      (internal as any).payments.billing.listStuckPendingPaymentCandidates,
      args,
    ) as StuckPaymentCandidate[];

    const summary: ReconcileStuckPendingPaymentsSummary = {
      candidates: candidates.length,
      terminalReconciled: 0,
      customerNotified: 0,
      opsNotified: 0,
      alreadySkipped: 0,
      unknownStatus: 0,
      pollFailed: 0,
      emailFailed: 0,
      recordFailed: 0,
    };

    // Best-effort Sentry hand-off, labelled by phase (poll vs email vs record)
    // so a mislabel can't hide the real failure. The scheduled mutation throws,
    // which Convex auto-Sentry captures; wrapping runAfter in its own try/catch
    // keeps a scheduler hiccup from aborting the day's batch (webhookHandlers.ts
    // precedent).
    const reportFailure = async (
      phase: "poll" | "email" | "record",
      dodoPaymentId: string,
      message: string,
    ): Promise<void> => {
      try {
        await ctx.scheduler.runAfter(
          0,
          (internal as any).payments.billing.reportPaymentReconciliationFailure,
          { phase, dodoPaymentId, errorMessage: message },
        );
      } catch (scheduleErr) {
        // sentry-coverage-ok: the scheduled report is a best-effort Sentry
        // hand-off; the durable state is the reconciliation marker. A scheduler
        // outage here must not abort the batch.
        console.warn(
          `[billing/reconciliation] failed to schedule ${phase} failure report for ${dodoPaymentId}: ` +
          `${scheduleErr instanceof Error ? scheduleErr.message : String(scheduleErr)}`,
        );
      }
    };

    // Finalize a claimed marker as ops (notified: false). Swallows its own
    // failure to a phase="record" Sentry report — the provisional ops_notified
    // marker from the claim already stands, so the outcome is durable.
    const finalizeOps = async (dodoPaymentId: string): Promise<void> => {
      try {
        await ctx.runMutation(
          (internal as any).payments.billing.finalizeStuckPaymentReconciliation,
          { dodoPaymentId, notified: false },
        );
      } catch (err) {
        // sentry-coverage-ok: reportFailure schedules a throwing mutation.
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[billing/reconciliation] finalize (ops) failed for ${dodoPaymentId}: ${message}`);
        await reportFailure("record", dodoPaymentId, message);
      }
    };

    const now = Date.now();

    for (const candidate of candidates) {
      // Phase — poll Dodo for the current payment status.
      let payment: unknown;
      try {
        payment = await retrieveDodoPayment(candidate.dodoPaymentId);
      } catch (err) {
        // sentry-coverage-ok: reportFailure schedules a throwing mutation.
        summary.pollFailed++;
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[billing/reconciliation] poll failed for ${candidate.dodoPaymentId}: ${message}`);
        await reportFailure("poll", candidate.dodoPaymentId, message);
        continue;
      }

      const observedStatus = extractDodoPaymentStatus(payment); // string | null
      const dodoPayment = payment as DodoPaymentLookup;
      const recordedStatus = observedStatus ?? UNKNOWN_DODO_PAYMENT_STATUS;

      // Phase — CLAIM the marker BEFORE any email (idempotency barrier).
      let claim: { action: string };
      try {
        claim = await ctx.runMutation(
          (internal as any).payments.billing.claimStuckPaymentReconciliation,
          {
            userId: candidate.userId,
            dodoPaymentId: candidate.dodoPaymentId,
            dodoSubscriptionId: readString(dodoPayment.subscription_id) ?? candidate.dodoSubscriptionId,
            planKey: candidate.planKey,
            amount: readNumber(dodoPayment.total_amount) ?? readNumber(dodoPayment.amount) ?? candidate.amount,
            currency: readString(dodoPayment.currency) ?? candidate.currency,
            pendingOccurredAt: candidate.pendingOccurredAt,
            observedStatus: recordedStatus,
            rawPayload: payment,
          },
        );
      } catch (err) {
        // sentry-coverage-ok: reportFailure schedules a throwing mutation.
        summary.recordFailed++;
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[billing/reconciliation] claim failed for ${candidate.dodoPaymentId}: ${message}`);
        await reportFailure("record", candidate.dodoPaymentId, message);
        continue;
      }

      if (claim.action === "terminal_reconciled") {
        summary.terminalReconciled++;
        continue;
      }
      if (claim.action !== "pending_claimed") {
        // already_marked / already_terminal — a prior run or a webhook won.
        summary.alreadySkipped++;
        continue;
      }

      // Marker is claimed as provisional ops_notified. Decide whether to email.
      const recognizedPending = observedStatus != null && isPendingPaymentStatus(observedStatus);
      const linkFresh = now - candidate.pendingOccurredAt < STUCK_PAYMENT_CUSTOMER_EMAIL_MAX_AGE_MS;

      if (!recognizedPending) {
        // Unrecognised IntentStatus (incl. null / requires_payment_method — the
        // typical abandoned-3DS end-state). Ops path, marker already written.
        summary.unknownStatus++;
        await finalizeOps(candidate.dodoPaymentId);
        continue;
      }

      if (!linkFresh) {
        // Stale checkout link (Dodo links expire): a confident email with a
        // dead link is worse than none. Ops path instead.
        summary.opsNotified++;
        await finalizeOps(candidate.dodoPaymentId);
        continue;
      }

      // Phase — send the customer "continue checkout" email.
      let emailResult: "customer_notified" | "ops_notified";
      try {
        emailResult = await sendStuckPaymentEmail(
          ctx,
          dodoPayment,
          candidate.planKey,
          candidate.dodoPaymentId,
        );
      } catch (err) {
        // sentry-coverage-ok: reportFailure schedules a throwing mutation. The
        // claimed ops_notified marker stands, so the next run won't re-email.
        summary.emailFailed++;
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[billing/reconciliation] email failed for ${candidate.dodoPaymentId}: ${message}`);
        await reportFailure("email", candidate.dodoPaymentId, message);
        continue;
      }

      // Phase — finalize the marker to reflect the email outcome.
      if (emailResult === "customer_notified") {
        try {
          await ctx.runMutation(
            (internal as any).payments.billing.finalizeStuckPaymentReconciliation,
            { dodoPaymentId: candidate.dodoPaymentId, notified: true },
          );
          summary.customerNotified++;
        } catch (err) {
          // sentry-coverage-ok: reportFailure schedules a throwing mutation. The
          // marker stays ops_notified (safe default) — the ops path owns it.
          summary.opsNotified++;
          const message = err instanceof Error ? err.message : String(err);
          console.warn(`[billing/reconciliation] finalize failed for ${candidate.dodoPaymentId}: ${message}`);
          await reportFailure("record", candidate.dodoPaymentId, message);
        }
      } else {
        // sendStuckPaymentEmail returned ops_notified (missing email/link,
        // RESEND_API_KEY unset, or Resend non-2xx).
        summary.opsNotified++;
        await finalizeOps(candidate.dodoPaymentId);
      }
    }

    if (summary.candidates > 0 || summary.pollFailed > 0) {
      console.warn(`[billing/reconciliation] summary ${JSON.stringify(summary)}`);
    }
    return summary;
  },
});

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

/**
 * Creates a Dodo Customer Portal session and returns the portal URL.
 *
 * Public action callable from the browser. Auth-gated via requireUserId(ctx).
 */
export const getCustomerPortalUrl = action({
  args: {},
  handler: async (ctx, _args) => {
    const userId = await requireUserId(ctx);
    return createCustomerPortalUrlForUser(ctx, userId);
  },
});

/**
 * Internal action callable from the edge gateway to create a user-scoped
 * Dodo Customer Portal session after the Clerk JWT has been verified there.
 */
export const internalGetCustomerPortalUrl = internalAction({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    if (!args.userId) {
      throw new ConvexError({ kind: "USER_ID_REQUIRED" });
    }
    return createCustomerPortalUrlForUser(ctx, args.userId);
  },
});

// ---------------------------------------------------------------------------
// Pro → Pro Business in-place upgrade
// ---------------------------------------------------------------------------

/**
 * Same-period targets for the one upgrade the customer portal cannot do. Pro
 * and Pro Business are separate Dodo products (not an updatable collection),
 * so the portal shows no plan change; the Dodo change-plan API moves the
 * existing subscription to the other product with a prorated charge instead.
 * The billing period is kept so the renewal cadence the customer chose holds.
 */
export const PRO_BUSINESS_UPGRADE_TARGETS: Readonly<Record<string, string>> = {
  pro_monthly: "pro_business_monthly",
  pro_monthly_mcp: "pro_business_monthly",
  pro_annual: "pro_business_annual",
};

/**
 * API Starter includes the Pro dashboard for one user, so an individual Pro
 * holder who wants the API moves the existing subscription here instead of
 * buying a second one. The billing period is kept, as for Pro Business.
 */
export const API_STARTER_SWITCH_TARGETS: Readonly<Record<string, string>> = {
  pro_monthly: "api_starter",
  pro_monthly_mcp: "api_starter",
  pro_annual: "api_starter_annual",
};

/**
 * In-place plan changes this runner performs. "pro_business" is the Pro → Pro
 * Business upgrade above; "pro_annual" moves an active Pro Monthly to Pro
 * Yearly, with the running promotion's code while it lasts. The switch is a
 * permanent feature; only the discount is time-boxed. "api_starter" moves an
 * individual Pro to API Starter.
 */
export type PlanChangeKind = "pro_business" | "pro_annual" | "api_starter";
export const PLAN_CHANGE_KINDS: ReadonlySet<string> = new Set<PlanChangeKind>(["pro_business", "pro_annual", "api_starter"]);
export const planChangeKindValidator = v.union(v.literal("pro_business"), v.literal("pro_annual"), v.literal("api_starter"));

export type ProBusinessUpgradeRefusal =
  | "NO_UPGRADEABLE_PRO"
  | "ALREADY_PRO_BUSINESS"
  | "ALREADY_PRO_ANNUAL"
  | "ALREADY_API_PLAN"
  | "PRO_CANCEL_SCHEDULED"
  | "UPGRADE_IN_PROGRESS"
  | "ACCOUNT_DELETION_IN_PROGRESS"
  // The target plan is missing from the catalog or not on sale. That is our
  // misconfiguration, not the user's state, so it is not in
  // PLAN_CHANGE_REFUSAL_KINDS and keeps reporting to Sentry.
  | "PLAN_CHANGE_TARGET_UNAVAILABLE";

export type ProBusinessUpgradeCandidate =
  | {
      ok: true;
      dodoSubscriptionId: string;
      fromPlanKey: string;
      toPlanKey: string;
      fromProductId: string;
      toProductId: string;
    }
  | { ok: false; reason: ProBusinessUpgradeRefusal };

/**
 * Pure selection over the user's subscription rows, exported for tests.
 * Only an ACTIVE, non-cancelling Pro qualifies: a cancelled Pro already has
 * the checkout carve-out (isCancelledProBeforeProBusinessUpgrade), on_hold
 * means the last charge failed, and a scheduled cancellation would end the
 * upgraded plan at period end, which is not what an upgrade buyer expects.
 */
export function selectProBusinessUpgradeCandidate(
  subs: ReadonlyArray<Pick<Doc<"subscriptions">, "planKey" | "status" | "currentPeriodEnd" | "dodoSubscriptionId" | "dodoProductId" | "rawPayload">>,
  now: number,
): ProBusinessUpgradeCandidate {
  const covering = subs.filter((sub) => isCoveringAt(sub, now));
  if (covering.some((sub) => PRODUCT_CATALOG[sub.planKey]?.tierGroup === "pro_business")) {
    return { ok: false, reason: "ALREADY_PRO_BUSINESS" };
  }
  const activePro = covering.filter(
    (sub) => sub.status === "active" && PRO_BUSINESS_UPGRADE_TARGETS[sub.planKey] !== undefined,
  );
  const upgradeable = activePro.find((sub) => !isCancellationScheduled(sub));
  if (!upgradeable) {
    return { ok: false, reason: activePro.length > 0 ? "PRO_CANCEL_SCHEDULED" : "NO_UPGRADEABLE_PRO" };
  }
  const toPlanKey = PRO_BUSINESS_UPGRADE_TARGETS[upgradeable.planKey]!;
  const target = PRODUCT_CATALOG[toPlanKey];
  if (!target || !target.currentForCheckout || !target.dodoProductId) {
    return { ok: false, reason: "PLAN_CHANGE_TARGET_UNAVAILABLE" };
  }
  return {
    ok: true,
    dodoSubscriptionId: upgradeable.dodoSubscriptionId,
    fromPlanKey: upgradeable.planKey,
    toPlanKey,
    fromProductId: upgradeable.dodoProductId,
    toProductId: target.dodoProductId,
  };
}

/**
 * Pro Monthly → Pro Yearly. Same refusals as the Pro Business upgrade: only an
 * ACTIVE, non-cancelling Pro Monthly qualifies, and an account that already
 * holds Pro Yearly or anything above it has nothing to switch to.
 */
function selectProAnnualSwitchCandidate(
  subs: Parameters<typeof selectProBusinessUpgradeCandidate>[0],
  now: number,
): ProBusinessUpgradeCandidate {
  const covering = subs.filter((sub) => isCoveringAt(sub, now));
  const annualRank = PLAN_PRECEDENCE.pro_annual!;
  if (covering.some((sub) => sub.planKey === "pro_annual")) {
    return { ok: false, reason: "ALREADY_PRO_ANNUAL" };
  }
  if (covering.some((sub) => (PLAN_PRECEDENCE[sub.planKey] ?? 0) > annualRank)) {
    return { ok: false, reason: "NO_UPGRADEABLE_PRO" };
  }
  const activeMonthly = covering.filter((sub) => sub.status === "active" && sub.planKey === "pro_monthly");
  const switchable = activeMonthly.find((sub) => !isCancellationScheduled(sub));
  if (!switchable) {
    return { ok: false, reason: activeMonthly.length > 0 ? "PRO_CANCEL_SCHEDULED" : "NO_UPGRADEABLE_PRO" };
  }
  const target = PRODUCT_CATALOG.pro_annual;
  if (!target || !target.currentForCheckout || !target.dodoProductId) {
    return { ok: false, reason: "PLAN_CHANGE_TARGET_UNAVAILABLE" };
  }
  return {
    ok: true,
    dodoSubscriptionId: switchable.dodoSubscriptionId,
    fromPlanKey: switchable.planKey,
    toPlanKey: "pro_annual",
    fromProductId: switchable.dodoProductId,
    toProductId: target.dodoProductId,
  };
}

/**
 * Individual Pro → API Starter. An account that already covers an API plan
 * (API Starter, API Business or Enterprise) has the API already, so it needs
 * to cancel Pro, not switch it. Pro Business is not a source: API Starter
 * lacks its desktop keys, priority support and travel risk assessment, so a
 * Pro Business holder buys the API as a second plan and keeps both plans'
 * features (#11512). An account holding Pro Business alongside Pro is left
 * alone. Otherwise the Pro Business rules
 * apply: only an ACTIVE, non-cancelling individual Pro qualifies.
 */
function selectApiStarterSwitchCandidate(
  subs: Parameters<typeof selectProBusinessUpgradeCandidate>[0],
  now: number,
): ProBusinessUpgradeCandidate {
  const covering = subs.filter((sub) => isCoveringAt(sub, now));
  if (covering.some((sub) => PRODUCT_CATALOG[sub.planKey]?.features.apiAccess === true)) {
    return { ok: false, reason: "ALREADY_API_PLAN" };
  }
  if (covering.some((sub) => PRODUCT_CATALOG[sub.planKey]?.tierGroup === "pro_business")) {
    return { ok: false, reason: "NO_UPGRADEABLE_PRO" };
  }
  const activePro = covering.filter(
    (sub) => sub.status === "active" && API_STARTER_SWITCH_TARGETS[sub.planKey] !== undefined,
  );
  const switchable = activePro.find((sub) => !isCancellationScheduled(sub));
  if (!switchable) {
    return { ok: false, reason: activePro.length > 0 ? "PRO_CANCEL_SCHEDULED" : "NO_UPGRADEABLE_PRO" };
  }
  const toPlanKey = API_STARTER_SWITCH_TARGETS[switchable.planKey]!;
  const target = PRODUCT_CATALOG[toPlanKey];
  if (!target || !target.currentForCheckout || !target.dodoProductId) {
    return { ok: false, reason: "PLAN_CHANGE_TARGET_UNAVAILABLE" };
  }
  return {
    ok: true,
    dodoSubscriptionId: switchable.dodoSubscriptionId,
    fromPlanKey: switchable.planKey,
    toPlanKey,
    fromProductId: switchable.dodoProductId,
    toProductId: target.dodoProductId,
  };
}

/**
 * Everything that differs between plan changes, in one row per kind, so a new
 * kind is a compile error until each field is decided rather than silently
 * taking another kind's path.
 */
interface PlanChangeSpec {
  select: (subs: Parameters<typeof selectProBusinessUpgradeCandidate>[0], now: number) => ProBusinessUpgradeCandidate;
  /** The running promotion's code rides on the change (shared/promo-campaign.ts). */
  takesPromo: boolean;
  /** A confirm must echo the quote's `discounted` flag. */
  confirmEchoesDiscounted: boolean;
  /**
   * The quote says the action takes the quote guards (an accepted charge on
   * confirm, `listPrice` on preview). The Pro Business action takes only
   * `confirm`, so its quotes never say so.
   */
  advertisesQuoteGuards: boolean;
  /**
   * A confirm must name the charge it accepted. Optional for Pro Yearly,
   * whose older clients predate the guard; required for a kind that never
   * had clients without it.
   */
  confirmNamesCharge: boolean;
  /** Logged once a change is sent. */
  appliedEvent: string;
}

const PLAN_CHANGE_SPECS: Readonly<Record<PlanChangeKind, PlanChangeSpec>> = {
  pro_business: {
    select: selectProBusinessUpgradeCandidate,
    takesPromo: false,
    confirmEchoesDiscounted: false,
    advertisesQuoteGuards: false,
    confirmNamesCharge: false,
    appliedEvent: "pro_business_upgrade_applied",
  },
  pro_annual: {
    select: selectProAnnualSwitchCandidate,
    takesPromo: true,
    confirmEchoesDiscounted: true,
    advertisesQuoteGuards: true,
    confirmNamesCharge: false,
    appliedEvent: "pro_annual_switch_applied",
  },
  api_starter: {
    select: selectApiStarterSwitchCandidate,
    takesPromo: false,
    confirmEchoesDiscounted: false,
    advertisesQuoteGuards: true,
    confirmNamesCharge: true,
    appliedEvent: "api_starter_switch_applied",
  },
};

/** Pure selection for any plan change, exported for tests. */
export function selectPlanChangeCandidate(
  kind: PlanChangeKind,
  subs: Parameters<typeof selectProBusinessUpgradeCandidate>[0],
  now: number,
): ProBusinessUpgradeCandidate {
  return PLAN_CHANGE_SPECS[kind].select(subs, now);
}

export const getProBusinessUpgradeCandidate = internalQuery({
  args: { userId: v.string(), kind: v.optional(planChangeKindValidator) },
  handler: async (ctx, args): Promise<ProBusinessUpgradeCandidate> => {
    if (await isAccountDeleting(ctx, args.userId)) {
      return { ok: false, reason: "ACCOUNT_DELETION_IN_PROGRESS" };
    }
    const subs = await ctx.db
      .query("subscriptions")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .take(50);
    const now = Date.now();
    const candidate = selectPlanChangeCandidate(args.kind ?? "pro_business", subs, now);
    if (!candidate.ok) return candidate;
    const claim = await ctx.db
      .query("proBusinessUpgradeClaims")
      .withIndex("by_dodoSubscriptionId", (q) => q.eq("dodoSubscriptionId", candidate.dodoSubscriptionId))
      .first();
    if (claim && now - claim.claimedAt < PRO_BUSINESS_UPGRADE_CLAIM_TTL_MS) {
      return { ok: false, reason: "UPGRADE_IN_PROGRESS" };
    }
    return candidate;
  },
});

export type ProBusinessUpgradeResult =
  | {
      kind: "preview";
      fromPlanKey: string;
      toPlanKey: string;
      /** Amount charged now, lowest currency unit, tax included when Dodo reports it. */
      chargeAmount: number;
      currency: string;
      /** Recurring price of the new plan before tax, lowest unit of renewalCurrency. */
      renewalAmount: number | null;
      /** Dodo bills the charge in the customer's currency but the plan in its own. */
      renewalCurrency: string | null;
      /** First renewal on the new plan, ISO 8601. The change restarts the billing period. */
      renewalDate: string | null;
      billingPeriod: "monthly" | "annual";
      /**
       * The quote carries the running promotion's code. The confirm must echo
       * it, so the change applies the price the user saw or fails closed.
       */
      discounted: boolean;
      /** The provider-side discount on the first period (the Dodo figure), or null. */
      percentOff: number | null;
      /**
       * Pro Yearly quotes only: the switch takes the quote guards. A confirm
       * may name the charge it accepted (acceptedChargeAmount +
       * acceptedChargeCurrency), and a preview may ask for the list price
       * (listPrice). The clients send those only when the quote says so.
       */
      acceptsQuoteGuards?: true;
      /** The offer is running, but this quote is at list price. */
      offerNotApplied?: true;
    }
  | { kind: "upgraded"; fromPlanKey: string; toPlanKey: string }
  /**
   * API Starter previews only: the account has no Pro to switch, so the
   * caller sells API Starter as a new plan. Every API Starter checkout asks
   * first, so this is an answer, not an error.
   */
  | { kind: "not_switchable"; reason: ApiStarterNotSwitchableReason }
  /**
   * Pro Business / Pro Yearly previews only: a plan change is already pending
   * on this subscription (either a live local claim or Dodo HTTP 409). Returned
   * as a value rather than throwing ConvexError so concurrent previews do not
   * page Sentry as uncaught action failures; the HTTP relay maps it to 409
   * UPGRADE_IN_PROGRESS. API Starter previews still throw UPGRADE_IN_PROGRESS
   * so older clients never mistake a non-quote reply for "buy a new plan".
   */
  | { kind: "in_progress" };

/** Refusals that mean "buy API Starter normally". PRO_CANCEL_SCHEDULED is not one: that Pro must be resumed first. */
export type ApiStarterNotSwitchableReason = "NO_UPGRADEABLE_PRO" | "ALREADY_API_PLAN" | "ACCOUNT_DELETION_IN_PROGRESS";
const API_STARTER_NOT_SWITCHABLE: ReadonlySet<string> = new Set<ApiStarterNotSwitchableReason>([
  "NO_UPGRADEABLE_PRO",
  "ALREADY_API_PLAN",
  "ACCOUNT_DELETION_IN_PROGRESS",
]);

/** Charged now; the change restarts the billing period on the upgrade day. A failed charge keeps the Pro plan. */
const PRO_BUSINESS_CHANGE_PARAMS = {
  quantity: 1,
  proration_billing_mode: "prorated_immediately",
  effective_at: "immediately",
  on_payment_failure: "prevent_change",
} as const;

const PRO_BUSINESS_UPGRADE_TIMEOUT_MS = 15_000;
/**
 * A confirm's pre-change reads (retrieve, and the accepted-charge re-check)
 * share this window. A read that runs out fails closed before changePlan.
 */
const PLAN_CHANGE_CONFIRM_READ_TIMEOUT_MS = 6_000;
/**
 * A confirm's longest run: the reads, then changePlan at its own timeout,
 * which is never cut short. The wait for the charge's outcome after changePlan
 * uses whatever this window has left. The /pro relay aborts at 23 s
 * (PLAN_CHANGE_RELAY_ABORT_MS in api/_plan-change-relay.ts, under the Edge
 * runtime's 25 s first-response cap), so this leaves 2 s for Convex and the
 * hop. Otherwise a switch that went through could be reported as failed.
 */
export const PLAN_CHANGE_CONFIRM_WORST_CASE_MS = PLAN_CHANGE_CONFIRM_READ_TIMEOUT_MS + PRO_BUSINESS_UPGRADE_TIMEOUT_MS;
/**
 * One budget for a preview, measured from the action's start: the coded
 * preview and its list-price fallback both fit in it, inside the /pro relay's
 * 23 s abort with room for the edge hop.
 */
const PLAN_CHANGE_PREVIEW_BUDGET_MS = 16_000;
/** A preview with less time than this left is not started. */
const PLAN_CHANGE_PREVIEW_MIN_ATTEMPT_MS = 3_000;
/**
 * How far a confirm's re-checked charge may exceed the charge the user
 * accepted, in the currency's minor unit. With prorated_immediately the credit
 * for the unused month shrinks with time (Dodo prorates by time remaining and
 * does not document the granularity), so the charge creeps up while a quote
 * stays open: Pro Monthly at $39.99 over a 30-day cycle loses about 0.093
 * cents of credit a minute. 5 cents covers about 54 minutes of reading. A
 * larger increase, or any change of currency, is re-quoted for explicit
 * acceptance; a lower charge always proceeds.
 */
export const ACCEPTED_CHARGE_TOLERANCE_MINOR = 5;
/** Longer than retrieve + changePlan at their timeouts, so a live claim is never stolen. */
export const PRO_BUSINESS_UPGRADE_CLAIM_TTL_MS = 120_000;

const PRO_BUSINESS_UPGRADE_ADMISSION_LIMIT = 10;
const PRO_BUSINESS_UPGRADE_ADMISSION_WINDOW_MS = 10 * 60 * 1000;

/**
 * Per-account fixed window over previews and confirms, shared by the dashboard
 * action and the /pro relay. Every admitted call reaches the Dodo API.
 */
export const admitProBusinessUpgrade = internalMutation({
  args: { userId: v.string(), now: v.number() },
  handler: async (ctx, { userId, now }): Promise<boolean> => {
    // The candidate check runs in another transaction; deletion can start in
    // between, and this row must not be recreated after its cleanup batch.
    if (await isAccountDeleting(ctx, userId)) {
      throw new ConvexError({ kind: "ACCOUNT_DELETION_IN_PROGRESS" });
    }
    const row = await ctx.db
      .query("proBusinessUpgradeAdmissions")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .unique();
    if (row && now < row.windowStart + PRO_BUSINESS_UPGRADE_ADMISSION_WINDOW_MS) {
      if (row.count >= PRO_BUSINESS_UPGRADE_ADMISSION_LIMIT) return false;
      await ctx.db.patch(row._id, { count: row.count + 1 });
    } else if (row) {
      await ctx.db.patch(row._id, { windowStart: now, count: 1 });
    } else {
      await ctx.db.insert("proBusinessUpgradeAdmissions", { userId, windowStart: now, count: 1 });
    }
    return true;
  },
});

/** Serializes confirms per subscription. Returns false while another confirm holds a live claim. */
export const claimProBusinessUpgrade = internalMutation({
  args: { dodoSubscriptionId: v.string(), now: v.number() },
  handler: async (ctx, args): Promise<boolean> => {
    const existing = await ctx.db
      .query("proBusinessUpgradeClaims")
      .withIndex("by_dodoSubscriptionId", (q) => q.eq("dodoSubscriptionId", args.dodoSubscriptionId))
      .first();
    if (existing && args.now - existing.claimedAt < PRO_BUSINESS_UPGRADE_CLAIM_TTL_MS) {
      return false;
    }
    if (existing) {
      await ctx.db.patch(existing._id, { claimedAt: args.now });
    } else {
      await ctx.db.insert("proBusinessUpgradeClaims", {
        dodoSubscriptionId: args.dodoSubscriptionId,
        claimedAt: args.now,
      });
    }
    return true;
  },
});

/** Drops the claim after a failed change so the user can retry at once. */
export const releaseProBusinessUpgrade = internalMutation({
  args: {
    dodoSubscriptionId: v.string(),
    /** When given, deletes the claim only if it still carries this exact timestamp. */
    expectedClaimedAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("proBusinessUpgradeClaims")
      .withIndex("by_dodoSubscriptionId", (q) => q.eq("dodoSubscriptionId", args.dodoSubscriptionId))
      .first();
    if (!existing) return;
    if (args.expectedClaimedAt !== undefined && existing.claimedAt !== args.expectedClaimedAt) return;
    await ctx.db.delete(existing._id);
  },
});

/**
 * Preview (confirm=false) or apply (confirm=true) the upgrade. Entitlements
 * follow from Dodo's `subscription.plan_changed` webhook, which patches the
 * row's planKey and recomputes the entitlement (handleSubscriptionPlanChanged),
 * so this action never writes billing state itself.
 */
export async function runProBusinessUpgrade(
  ctx: Pick<ActionCtx, "runQuery" | "runMutation">,
  userId: string,
  confirm: boolean,
): Promise<ProBusinessUpgradeResult> {
  return runPlanChange(ctx, userId, { confirm, kind: "pro_business" });
}

/** Between outcome reads after changePlan. Dodo settled the charge about 5 s after the call in production. */
const PLAN_CHANGE_OUTCOME_POLL_MS = 1_500;
/** The outcome window opens this long before changePlan, for clock skew between Convex and Dodo. */
const PLAN_CHANGE_PAYMENT_SKEW_MS = 2_000;
const DECLINED_PAYMENT_STATUSES: ReadonlySet<string> = new Set(["failed", "cancelled"]);

type PlanChangeOutcome = "applied" | "payment_failed" | "unconfirmed";

/** Lists the subscription's payments created since `since`, the window the outcome wait reads. */
function listPlanChangePayments(
  client: Pick<DodoPayments, "payments">,
  dodoSubscriptionId: string,
  since: string,
  options: { timeout: number },
) {
  return client.payments.list({ subscription_id: dodoSubscriptionId, created_at_gte: since }, options);
}

/**
 * True when a listed payment can be this change's charge. Dodo names that
 * charge's payment_id in the changePlan reply when it has one; otherwise
 * only a `plan_change` charge qualifies, so a renewal charged while the wait
 * runs never answers for the change. A payment with no charge type is kept,
 * as before Dodo listed one.
 */
function isThisPlanChangePayment(p: { payment_id?: unknown }, changePaymentId: string | null): boolean {
  if (changePaymentId !== null) return p.payment_id === changePaymentId;
  const chargeType = (p as { charge_type?: unknown }).charge_type;
  return typeof chargeType !== "string" || chargeType === "plan_change";
}

/**
 * Waits, until `deadline`, for Dodo to settle a change it accepted: the
 * subscription on the target product or a succeeded charge means it applied; a
 * declined charge means the old plan stays. A read that fails is retried on the
 * next poll; neither signal by the deadline is "unconfirmed".
 *
 * `priorPaymentIds` are the payments already in the window before changePlan
 * went out: an earlier attempt's decline or a renewal that settled just
 * before. Neither is this attempt's result, so both checks skip them. When the pre-send read failed (null), a
 * decline cannot be told apart from an earlier one, so only success or the
 * deadline answers.
 */
async function awaitPlanChangeOutcome(
  client: Pick<DodoPayments, "subscriptions" | "payments">,
  dodoSubscriptionId: string,
  toProductId: string,
  since: string,
  priorPaymentIds: ReadonlySet<string> | null,
  changePaymentId: string | null,
  deadline: number,
): Promise<PlanChangeOutcome> {
  for (;;) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return "unconfirmed";
    const options = { timeout: Math.min(PLAN_CHANGE_CONFIRM_READ_TIMEOUT_MS, remainingMs) };
    const [subscription, payments] = await Promise.allSettled([
      client.subscriptions.retrieve(dodoSubscriptionId, options),
      listPlanChangePayments(client, dodoSubscriptionId, since, options),
    ]);
    if (subscription.status === "fulfilled" && subscription.value?.product_id === toProductId) return "applied";
    if (payments.status === "fulfilled") {
      // Payments listed before the send belong to earlier charges, whatever their status.
      const items = (payments.value?.items ?? []).filter((p) =>
        !(priorPaymentIds !== null && typeof p.payment_id === "string" && priorPaymentIds.has(p.payment_id)) &&
        isThisPlanChangePayment(p, changePaymentId));
      if (items.some((p) => p.status === "succeeded")) return "applied";
      const declined = priorPaymentIds !== null &&
        items.some((p) => DECLINED_PAYMENT_STATUSES.has(String(p.status ?? "")));
      if (declined) return "payment_failed";
    }
    const waitMs = Math.min(PLAN_CHANGE_OUTCOME_POLL_MS, deadline - Date.now());
    if (waitMs <= 0) return "unconfirmed";
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
}

/**
 * True when Dodo refused a plan change or preview with HTTP 409 because a
 * previous plan change's payment is still pending on this subscription.
 * Observed live on subscriptions.previewChangePlan (2026-12-05):
 * status 409, message "409 A pending plan change already exists for this
 * subscription. Please wait for the current payment to complete."
 */
export function isPendingPlanChangeConflict(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const status = (err as { status?: unknown }).status;
  if (status !== 409) return false;
  const body = (err as { error?: unknown }).error;
  const code = typeof body === "object" && body !== null ? (body as { code?: unknown }).code : undefined;
  if (typeof code === "string" && /^(?:PENDING_PLAN_CHANGE|PLAN_CHANGE_IN_PROGRESS)/i.test(code)) return true;
  const bodyMessage = typeof body === "object" && body !== null ? (body as { message?: unknown }).message : undefined;
  const message = [
    err instanceof Error ? err.message : "",
    typeof bodyMessage === "string" ? bodyMessage : "",
  ].join(" ");
  return /pending plan change/i.test(message);
}

/** Change-plan body: the shared params, plus the promotion's code when the quote carries it. */
function planChangeParams(toProductId: string, discountCode: string | null) {
  return {
    product_id: toProductId,
    ...PRO_BUSINESS_CHANGE_PARAMS,
    ...(discountCode ? { discount_code: discountCode } : {}),
  };
}

/** Plan-change body when a credit code, not Dodo's proration, carries the unused period. */
function creditedPlanChangeParams(toProductId: string, creditCode: string) {
  return {
    ...planChangeParams(toProductId, creditCode),
    proration_billing_mode: "full_immediately" as const,
  };
}

/**
 * Only yearly sources need the check. A monthly period's credit can be off by
 * part of one month at most, and the monthly switches stay on their shorter path.
 */
function creditsYearlyPeriod(candidate: { fromPlanKey: string }): boolean {
  return PRODUCT_CATALOG[candidate.fromPlanKey]?.billingPeriod === "annual";
}

/** One credit code, plus two for cards declined earlier the same day. */
const PLAN_CHANGE_CREDIT_CODE_ATTEMPTS = 3;

/** What is left of a confirm's shared read window. A spent window fails as a Dodo timeout would. */
function remainingConfirmReadOptions(deadline: number): { timeout: number } {
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) throw new APIConnectionTimeoutError({ message: "change-plan confirm read window spent" });
  return { timeout: remainingMs };
}

/**
 * True when Dodo definitely refused a request with a client error.
 * Excludes 408 (Request Timeout, ambiguous delivery) and 429 (rate limited).
 */
function isTerminalProviderRefusal(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

interface ExistingCreditDiscount {
  amount?: unknown;
  type?: unknown;
  restricted_to?: unknown;
  expires_at?: unknown;
  times_used?: number;
  times_reserved?: number;
}

function isReusableCreditDiscount(
  existing: ExistingCreditDiscount,
  amount: number,
  toProductId: string,
  nowMs: number,
): boolean {
  if (existing.amount !== amount) return false;
  if (existing.type !== undefined && existing.type !== "percentage") return false;
  if (Array.isArray(existing.restricted_to) && !existing.restricted_to.includes(toProductId)) return false;
  if (typeof existing.expires_at === "string" && !(Date.parse(existing.expires_at) > nowMs)) return false;
  return (existing.times_used ?? 0) + (existing.times_reserved ?? 0) === 0;
}

/**
 * The credit code this change needs, or null when Dodo's own proration is
 * right (see planChangeCredit.ts). Throws when the running period's price
 * cannot be read: an unreadable credit is never sent.
 *
 * `listPreview` is the change previewed without a code, for the new plan's
 * price. A confirm passes null and it is read only when a code is needed.
 */
async function resolvePlanChangeCreditCode(
  client: Pick<DodoPayments, "subscriptions" | "payments" | "discounts">,
  candidate: { dodoSubscriptionId: string; fromProductId: string; toProductId: string },
  listPreview: Awaited<ReturnType<DodoPayments["subscriptions"]["previewChangePlan"]>> | null,
  requestOptions: () => { timeout: number },
): Promise<{
  subscription: Awaited<ReturnType<DodoPayments["subscriptions"]["retrieve"]>>;
  credit: { code: string; periodStart: string; storedPrice: number } | null;
}> {
  const { dodoSubscriptionId, toProductId } = candidate;
  const options = requestOptions();
  const paymentsRead = client.payments.list(
    { subscription_id: dodoSubscriptionId, status: "succeeded", page_size: 20 }, options,
  );
  void paymentsRead.catch(() => {}); // Awaited below, unless the subscription read already settles it.
  const subscription = await client.subscriptions.retrieve(dodoSubscriptionId, options);
  // Already moved (a repeated confirm, the portal): the caller's own checks
  // answer, without waiting for the payments.
  if (subscription.product_id !== candidate.fromProductId) return { subscription, credit: null };
  const paymentId = findPeriodPaymentId((await paymentsRead).items ?? [], dodoSubscriptionId, subscription.previous_billing_date);
  if (!paymentId) throw new Error("no payment found for the running period");
  const payment = await client.payments.retrieve(paymentId, requestOptions());
  const share = periodPriceShare(subscription, payment);
  if (share === null) throw new Error(`discounts on the running period cannot be read: ${paymentId}`);
  if (share >= 1) return { subscription, credit: null };

  const paidPreTax = paidPreTaxAmount(subscription, payment);
  // If the subscription's stored price was lowered mid-period (for example by
  // annual renewal repricing) to or below what the customer actually paid
  // pre-tax, Dodo's own proration no longer over-credits them.
  if (paidPreTax !== null && paidPreTax >= subscription.recurring_pre_tax_amount - 1) {
    return { subscription, credit: null };
  }

  const { new_plan: newPlan } = listPreview ?? await client.subscriptions.previewChangePlan(
    dodoSubscriptionId,
    planChangeParams(toProductId, null),
    requestOptions(),
  );
  if (typeof newPlan?.recurring_pre_tax_amount !== "number" || String(newPlan.currency) !== String(subscription.currency)) {
    throw new Error("new plan price is not in the subscription's currency");
  }
  const periodStart = subscription.previous_billing_date;
  const storedPrice = subscription.recurring_pre_tax_amount;
  const computeAmount = (anchorNow: number): number | null => {
    const bps = planChangeCreditBps({
      storedPrice,
      share,
      paidPrice: paidPreTax ?? undefined,
      newPrice: newPlan.recurring_pre_tax_amount,
      periodStart,
      periodEnd: subscription.next_billing_date,
      now: anchorNow,
    });
    return bps === null ? null : Math.max(1, bps); // Dodo's smallest discount.
  };

  const makeCode = (anchorNow: number, amount: number, attempt: number) => planChangeCreditCode(
    process.env.DODO_API_KEY!,
    { subscriptionId: dodoSubscriptionId, toProductId, periodStart, bps: amount, now: anchorNow, attempt },
  );

  const createCode = (code: string, amount: number, anchorNow: number) => client.discounts.create({
    code,
    type: "percentage",
    amount,
    name: "Credit for unused time on the previous plan",
    restricted_to: [toProductId],
    subscription_cycles: 1,
    // Our checkout accepts typed codes, so nothing may be left to redeem after the change.
    usage_limit: 1,
    expires_at: creditCodeExpiry(anchorNow),
  }, requestOptions());

  const ensureForDay = async (
    anchorNow: number,
    amount: number,
    lookupFirst: boolean,
    startAttempt = 0,
  ): Promise<{ code: string; periodStart: string; storedPrice: number }> => {
    for (let attempt = startAttempt; attempt < PLAN_CHANGE_CREDIT_CODE_ATTEMPTS; attempt++) {
      const code = await makeCode(anchorNow, amount, attempt);
      if (lookupFirst) {
        // On confirm, preview usually already created attempt 0: look up first
        // to save a guaranteed-409 create round-trip inside the 6 s read window.
        try {
          const existing = await client.discounts.retrieveByCode(code, requestOptions()) as ExistingCreditDiscount;
          if (isReusableCreditDiscount(existing, amount, toProductId, Date.now())) {
            return { code, periodStart, storedPrice };
          }
          if (existing.amount !== amount) {
            throw new Error("existing credit code amount does not match");
          }
          continue;
        } catch (lookupErr) {
          const lookupStatus = (lookupErr as { status?: unknown } | null)?.status;
          if (lookupStatus === 422) continue;
          if (lookupStatus !== 404) throw lookupErr;
        }
      }
      try {
        await createCode(code, amount, anchorNow);
        return { code, periodStart, storedPrice };
      } catch (err) {
        // An earlier quote today made it, or Dodo refused and there is no such code.
        if (!isTerminalProviderRefusal(err)) throw err;
        let existing: ExistingCreditDiscount;
        try {
          existing = await client.discounts.retrieveByCode(code, requestOptions()) as ExistingCreditDiscount;
        } catch (lookupErr) {
          // Dodo answers 422 for a spent code and 404 for one that does not exist.
          if ((lookupErr as { status?: unknown } | null)?.status === 422) continue;
          throw err;
        }
        if (existing.amount !== amount) throw err;
        // A declined card may have spent it. The plan did not change, so the credit is still due.
        if (isReusableCreditDiscount(existing, amount, toProductId, Date.now())) {
          return { code, periodStart, storedPrice };
        }
      }
    }
    throw new Error("today's credit codes for this change are all used");
  };

  const currentNow = Date.now();
  // During the first hour after UTC midnight, a confirm reuses yesterday's day
  // only when a quote was actually created yesterday; a quote and confirm both
  // taken after midnight share today's code without orphaning one.
  if (!listPreview && currentNow - startOfUtcDay(currentNow) < CREDIT_CONFIRM_GRACE_MS) {
    const yesterdayNow = currentNow - CREDIT_CONFIRM_GRACE_MS;
    const yesterdayAmount = computeAmount(yesterdayNow);
    if (yesterdayAmount !== null) {
      const firstYesterdayCode = await makeCode(yesterdayNow, yesterdayAmount, 0);
      try {
        const existing = await client.discounts.retrieveByCode(firstYesterdayCode, requestOptions()) as ExistingCreditDiscount;
        if (isReusableCreditDiscount(existing, yesterdayAmount, toProductId, Date.now())) {
          return { subscription, credit: { code: firstYesterdayCode, periodStart, storedPrice } };
        }
        if (existing.amount === yesterdayAmount) {
          // Yesterday's attempt 0 was spent/reserved (e.g. declined card); keep yesterday's credit.
          return { subscription, credit: await ensureForDay(yesterdayNow, yesterdayAmount, true, 1) };
        }
      } catch (lookupErr) {
        const lookupStatus = (lookupErr as { status?: unknown } | null)?.status;
        if (lookupStatus === 422) {
          return { subscription, credit: await ensureForDay(yesterdayNow, yesterdayAmount, true, 1) };
        }
        if (lookupStatus !== 404) throw lookupErr;
      }
    }
  }

  const amount = computeAmount(currentNow);
  if (amount === null) throw new Error("credit for the running period does not fit the new plan's first period");
  return { subscription, credit: await ensureForDay(currentNow, amount, listPreview === null) };
}

/**
 * Preview or apply one in-place plan change. For "pro_annual" the running
 * promotion (shared/promo-campaign.ts) adds its Dodo code:
 *
 * - A preview sends the code while the offer runs. If Dodo rejects it, the
 *   preview falls back to a list-price quote and says `discounted: false`.
 * - A confirm echoes the quote's `discounted` flag and sends exactly the
 *   parameters that quote used. A discounted quote confirmed after the offer
 *   ended, or whose code Dodo rejects, fails closed with a typed error
 *   (PROMO_ENDED, PROMO_CODE_REJECTED) and the client re-previews. It is
 *   never retried without the code, so a discounted quote is never charged
 *   at list price.
 */
export async function runPlanChange(
  ctx: Pick<ActionCtx, "runQuery" | "runMutation">,
  userId: string,
  args: {
    confirm: boolean;
    kind: PlanChangeKind;
    discounted?: boolean;
    /** The quote's immediate charge the user accepted, in minor units. Optional on the wire. */
    acceptedChargeAmount?: number;
    acceptedChargeCurrency?: string;
    /** A preview at list price while the offer runs: the re-quote after a refused code. */
    listPrice?: boolean;
  },
): Promise<ProBusinessUpgradeResult> {
  const { confirm, kind } = args;
  // The confirm's whole window, the outcome wait included, counts from here.
  const confirmStartedAt = Date.now();
  const spec = PLAN_CHANGE_SPECS[kind];
  const previewDeadline = Date.now() + PLAN_CHANGE_PREVIEW_BUDGET_MS;
  if (spec.confirmEchoesDiscounted && confirm && typeof args.discounted !== "boolean") {
    // The confirm must say which quote it accepts; guessing could charge a
    // price the user never saw.
    throw new ConvexError({ kind: "PLAN_CHANGE_QUOTE_REQUIRED" });
  }
  const namesCharge = args.acceptedChargeAmount !== undefined || args.acceptedChargeCurrency !== undefined;
  if (namesCharge && (!isAcceptedChargeAmount(args.acceptedChargeAmount) || !isCurrencyCode(args.acceptedChargeCurrency))) {
    throw new ConvexError({ kind: "INVALID_ACCEPTED_CHARGE" });
  }
  if (spec.confirmNamesCharge && confirm && !namesCharge) {
    throw new ConvexError({ kind: "PLAN_CHANGE_QUOTE_REQUIRED" });
  }
  // Absent (an older client): the confirm runs as before, without a re-check.
  const acceptedCharge = confirm && namesCharge
    ? { amount: args.acceptedChargeAmount as number, currency: args.acceptedChargeCurrency as string }
    : null;
  const candidate = await ctx.runQuery(
    internal.payments.billing.getProBusinessUpgradeCandidate,
    { userId, kind },
  );
  if (!candidate.ok) {
    if (kind === "api_starter" && !confirm && API_STARTER_NOT_SWITCHABLE.has(candidate.reason)) {
      return { kind: "not_switchable", reason: candidate.reason as ApiStarterNotSwitchableReason };
    }
    if (!confirm && candidate.reason === "UPGRADE_IN_PROGRESS" && kind !== "api_starter") {
      return { kind: "in_progress" };
    }
    throw new ConvexError({ kind: candidate.reason });
  }
  const admitted = await ctx.runMutation(internal.payments.billing.admitProBusinessUpgrade, {
    userId,
    now: Date.now(),
  });
  if (!admitted) {
    throw new ConvexError({ kind: "UPGRADE_RATE_LIMITED" });
  }

  // Read once per call: the preview and the confirm each decide from one instant.
  const promo = spec.takesPromo ? activePromoFor(candidate.toProductId, Date.now()) : null;
  const client = getDodoClient({ timeout: PRO_BUSINESS_UPGRADE_TIMEOUT_MS, maxRetries: 0 });
  const billingPeriod: "monthly" | "annual" =
    PRODUCT_CATALOG[candidate.toPlanKey]?.billingPeriod === "annual" ? "annual" : "monthly";

  if (!confirm) {
    // Each attempt gets what is left of the shared budget, capped at the usual
    // per-call timeout. One that no longer fits fails as a Dodo timeout would.
    const previewOptions = () => {
      const remainingMs = previewDeadline - Date.now();
      if (remainingMs < PLAN_CHANGE_PREVIEW_MIN_ATTEMPT_MS) {
        throw new APIConnectionTimeoutError({ message: "change-plan preview budget spent" });
      }
      return { timeout: Math.min(PRO_BUSINESS_UPGRADE_TIMEOUT_MS, remainingMs) };
    };
    const requestPreview = (discountCode: string | null) => client.subscriptions.previewChangePlan(
      candidate.dodoSubscriptionId,
      planChangeParams(candidate.toProductId, discountCode),
      previewOptions(),
    );
    try {
      let discounted = promo !== null;
      let preview: Awaited<ReturnType<typeof requestPreview>>;
      if (args.listPrice === true) discounted = false;
      try {
        preview = await requestPreview(discounted ? promo!.discountCode : null);
      } catch (err) {
        if (!discounted || !promo || !isDiscountRejection(err)) throw err;
        console.warn(
          `[billing] promo_code_rejected on change-plan preview promo=${promo.id} subscription=${candidate.dodoSubscriptionId}: ${err instanceof Error ? err.message : String(err)}`,
        );
        discounted = false;
        preview = await requestPreview(null);
      }
      let summary = preview.immediate_charge.summary;
      if (creditsYearlyPeriod(candidate)) {
        // The renewal still comes from the uncoded preview; only the charge changes.
        const { credit } = await resolvePlanChangeCreditCode(client, candidate, preview, previewOptions);
        if (credit) {
          const credited = await client.subscriptions.previewChangePlan(
            candidate.dodoSubscriptionId,
            creditedPlanChangeParams(candidate.toProductId, credit.code),
            previewOptions(),
          );
          summary = credited.immediate_charge.summary;
        }
      }
      const listCents = PRODUCT_CATALOG[candidate.toPlanKey]?.priceCents;
      const recurringCents = preview.new_plan?.recurring_pre_tax_amount;
      // With a discount code, Dodo reports the discounted first period as the
      // new plan's recurring amount (P2: 14400 on Pro Yearly). The renewal is
      // the list price, so a discounted quote takes it from the catalog, but
      // only when Dodo's first period is the promotion's price on that catalog
      // figure. Otherwise the renewal is unknown and the copy says "the Pro
      // Yearly price" rather than name a number Dodo may not charge.
      const catalogMatchesDodo = discounted && promo !== null && typeof listCents === "number" &&
        String(preview.new_plan?.currency ?? "") === "USD" &&
        recurringCents === promoPriceCents(listCents, promo.percentOff);
      const renewalAmount = discounted
        ? catalogMatchesDodo ? listCents! : null
        : typeof recurringCents === "number" ? recurringCents : null;
      return {
        kind: "preview",
        fromPlanKey: candidate.fromPlanKey,
        toPlanKey: candidate.toPlanKey,
        chargeAmount: summary.total_amount,
        currency: String(summary.currency),
        renewalAmount,
        renewalCurrency: discounted
          ? catalogMatchesDodo ? "USD" : null
          : preview.new_plan?.currency ? String(preview.new_plan.currency) : null,
        renewalDate: typeof preview.new_plan?.next_billing_date === "string"
          ? preview.new_plan.next_billing_date
          : null,
        billingPeriod,
        discounted,
        percentOff: discounted && promo ? promo.percentOff : null,
        ...(spec.advertisesQuoteGuards ? { acceptsQuoteGuards: true as const } : {}),
        // The offer runs but this quote is at list price (code refused, or a
        // list-price re-quote): the client says so above the price.
        ...(promo && !discounted ? { offerNotApplied: true as const } : {}),
      };
    } catch (err) {
      const errorMessage = redactPlanChangeCreditCodes(err instanceof Error ? err.message : String(err));
      if (isPendingPlanChangeConflict(err)) {
        console.warn(
          `[billing] Dodo change-plan preview conflict for subscription ${candidate.dodoSubscriptionId}:`,
          errorMessage,
        );
        if (kind !== "api_starter") {
          return { kind: "in_progress" };
        }
        throw new ConvexError({ kind: "UPGRADE_IN_PROGRESS" });
      }
      console.error(
        `[billing] Dodo change-plan preview failed for subscription ${candidate.dodoSubscriptionId}:`,
        errorMessage,
      );
      throw new ConvexError({ kind: "DODO_PLAN_CHANGE_ERROR" });
    }
  }

  if (args.discounted === true && !promo) {
    // The offer ended between the quote and the click.
    throw new ConvexError({ kind: "PROMO_ENDED" });
  }
  const sentDiscountCode = args.discounted === true && promo ? promo.discountCode : null;
  let params: ReturnType<typeof planChangeParams> | ReturnType<typeof creditedPlanChangeParams> =
    planChangeParams(candidate.toProductId, sentDiscountCode);

  // Everything the confirm does, from action entry to the outcome wait, fits this window.
  const confirmDeadline = confirmStartedAt + PLAN_CHANGE_CONFIRM_WORST_CASE_MS;
  const claimed = await ctx.runMutation(internal.payments.billing.claimProBusinessUpgrade, {
    dodoSubscriptionId: candidate.dodoSubscriptionId,
    now: Date.now(),
  });
  if (!claimed) {
    // Another confirm for this subscription is between retrieve and changePlan.
    throw new ConvexError({ kind: "UPGRADE_IN_PROGRESS" });
  }

  let changePlanSent = false;
  let paymentsSince = "";
  let priorPaymentIds: Set<string> | null = null;
  let changePaymentId: string | null = null;
  try {
    // All reads before changePlan share the 6 s read window
    // (PLAN_CHANGE_CONFIRM_READ_TIMEOUT_MS), so the worst case stays bounded.
    // changePlan keeps its own timeout: a change in flight is never cut short.
    const readDeadline = Date.now() + PLAN_CHANGE_CONFIRM_READ_TIMEOUT_MS;
    let credit: { code: string; periodStart: string; storedPrice: number } | null = null;
    let prefetchedRemote: Awaited<ReturnType<DodoPayments["subscriptions"]["retrieve"]>> | null = null;
    if (creditsYearlyPeriod(candidate)) {
      // These reads come out of the same window, so the worst case is unchanged.
      const creditOptions = () => remainingConfirmReadOptions(readDeadline);
      const resolved = await resolvePlanChangeCreditCode(client, candidate, null, creditOptions);
      credit = resolved.credit;
      prefetchedRemote = resolved.subscription;
      if (credit) params = creditedPlanChangeParams(candidate.toProductId, credit.code);
      // Already moved (a repeated confirm before the webhook lands): answer
      // right away without spending another round-trip on payments/recheck.
      if (prefetchedRemote.product_id === candidate.toProductId) {
        return { kind: "upgraded", fromPlanKey: candidate.fromPlanKey, toPlanKey: candidate.toPlanKey };
      }
    }
    const readOptions = remainingConfirmReadOptions(readDeadline);
    // The outcome window opens a little before the send, for clock skew; the
    // payments already in it belong to earlier attempts.
    paymentsSince = new Date(Date.now() - PLAN_CHANGE_PAYMENT_SKEW_MS).toISOString();
    // Re-read the subscription when a credit code was resolved (to catch a
    // renewal or mid-period reprice during credit setup); otherwise reuse the
    // subscription already read milliseconds earlier.
    const [remoteRead, recheck, priorPayments] = await Promise.allSettled([
      !credit && prefetchedRemote
        ? Promise.resolve(prefetchedRemote)
        : client.subscriptions.retrieve(candidate.dodoSubscriptionId, readOptions),
      // The same body as the changePlan below, so the re-checked charge is the one it would make.
      acceptedCharge
        ? client.subscriptions.previewChangePlan(candidate.dodoSubscriptionId, params, readOptions)
        : Promise.resolve(null),
      listPlanChangePayments(client, candidate.dodoSubscriptionId, paymentsSince, readOptions),
    ]);
    if (remoteRead.status === "rejected") throw remoteRead.reason;
    const remote = remoteRead.value;
    // A confirm that arrives after an earlier one finished, but before the
    // webhook lands, sees the target product here and skips the change.
    if (remote.product_id === candidate.toProductId) {
      return { kind: "upgraded", fromPlanKey: candidate.fromPlanKey, toPlanKey: candidate.toPlanKey };
    }
    // The quote was for the Pro product this row held; a provider-side change
    // since then (portal, support) means the previewed charge no longer holds.
    if (remote.product_id !== candidate.fromProductId) {
      throw new Error(`subscription product changed since preview: ${remote.product_id}`);
    }
    // A renewal or mid-period reprice since the credit was worked out: the
    // credit no longer matches the subscription state.
    if (credit && remote.previous_billing_date !== credit.periodStart) {
      throw new Error("subscription renewed while its credit was being worked out");
    }
    if (credit && remote.recurring_pre_tax_amount !== credit.storedPrice) {
      throw new Error("subscription price changed while its credit was being worked out");
    }
    // A cancellation scheduled after the quote, before its webhook landed: the
    // cached row still qualified, but the changed plan would end at period end.
    // Checked before the charge re-check so the user is told why.
    if (remote.cancel_at_next_billing_date === true) {
      throw new ConvexError({ kind: "PRO_CANCEL_SCHEDULED" });
    }
    if (acceptedCharge) {
      // A charge that cannot be checked is not accepted: fail before sending.
      if (recheck.status === "rejected") throw recheck.reason;
      const summary = recheck.value!.immediate_charge.summary;
      if (
        String(summary.currency) !== acceptedCharge.currency ||
        summary.total_amount > acceptedCharge.amount + ACCEPTED_CHARGE_TOLERANCE_MINOR
      ) {
        console.warn(JSON.stringify({
          event: "plan_change_charge_changed",
          kind,
          accepted: acceptedCharge.amount,
          acceptedCurrency: acceptedCharge.currency,
          current: summary.total_amount,
          currentCurrency: String(summary.currency),
        }));
        throw new ConvexError({ kind: "CHARGE_CHANGED" });
      }
    }
    if (priorPayments.status === "fulfilled") {
      priorPaymentIds = new Set(
        (priorPayments.value?.items ?? [])
          .map((p) => p.payment_id)
          .filter((id): id is string => typeof id === "string"),
      );
    }
    changePlanSent = true;
    // The installed SDK types this reply as void; the API returns the change's payment_id.
    const changed = (await client.subscriptions.changePlan(candidate.dodoSubscriptionId, params)) as unknown as
      { payment_id?: unknown } | undefined;
    if (typeof changed?.payment_id === "string" && changed.payment_id) changePaymentId = changed.payment_id;
  } catch (err) {
    // The claim stays on success so a repeat within the TTL cannot re-charge.
    // It is released only when the change definitely did not happen: the call
    // never went out, or Dodo refused it with a 4xx. A 5xx, a timeout or a
    // dropped connection after sending may still be applying the change, so
    // the claim holds until its TTL and a retry cannot send a second one.
    const providerRefused = isTerminalProviderRefusal(err);
    if (!changePlanSent || providerRefused) {
      await ctx.runMutation(internal.payments.billing.releaseProBusinessUpgrade, {
        dodoSubscriptionId: candidate.dodoSubscriptionId,
      });
    }
    // CHARGE_CHANGED: nothing was sent, and the client re-quotes the new amount.
    if (err instanceof ConvexError) throw err;
    const errorMessage = redactPlanChangeCreditCodes(err instanceof Error ? err.message : String(err));
    if (isPendingPlanChangeConflict(err)) {
      console.warn(
        `[billing] Dodo change-plan conflict for subscription ${candidate.dodoSubscriptionId}:`,
        errorMessage,
      );
      throw new ConvexError({ kind: "UPGRADE_IN_PROGRESS" });
    }
    console.error(
      `[billing] Dodo change-plan failed for subscription ${candidate.dodoSubscriptionId}:`,
      errorMessage,
    );
    // A discounted quote whose code Dodo refuses is not retried without it:
    // the user re-previews and sees the real price first.
    if (sentDiscountCode && isDiscountRejection(err)) {
      throw new ConvexError({ kind: "PROMO_CODE_REJECTED" });
    }
    if (kind === "pro_annual" && (!changePlanSent || providerRefused)) {
      throw new ConvexError({ kind: "DODO_PLAN_CHANGE_NOT_APPLIED" });
    }
    throw new ConvexError({ kind: "DODO_PLAN_CHANGE_ERROR" });
  }
  // changePlan answers before Dodo charges the card, and with
  // on_payment_failure=prevent_change a declined charge leaves the old plan.
  const outcome = await awaitPlanChangeOutcome(
    client,
    candidate.dodoSubscriptionId,
    candidate.toProductId,
    paymentsSince,
    priorPaymentIds,
    changePaymentId,
    confirmDeadline,
  );
  if (outcome === "payment_failed") {
    // Nothing changed, so the user may fix the card and confirm again at once.
    await ctx.runMutation(internal.payments.billing.releaseProBusinessUpgrade, {
      dodoSubscriptionId: candidate.dodoSubscriptionId,
    });
    console.warn(JSON.stringify({
      event: "plan_change_payment_failed",
      kind,
      fromPlanKey: candidate.fromPlanKey,
      toPlanKey: candidate.toPlanKey,
    }));
    throw new ConvexError({ kind: "PLAN_CHANGE_PAYMENT_FAILED" });
  }
  if (outcome === "unconfirmed") {
    // The charge may still land, so the claim holds until its TTL. The success
    // copy already says the plan changes once the payment confirms.
    console.warn(JSON.stringify({
      event: "plan_change_unconfirmed",
      kind,
      subscription: candidate.dodoSubscriptionId,
    }));
  }
  console.log(JSON.stringify({
    event: spec.appliedEvent,
    fromPlanKey: candidate.fromPlanKey,
    toPlanKey: candidate.toPlanKey,
    ...(sentDiscountCode && promo ? { promo: promo.id } : {}),
  }));
  return { kind: "upgraded", fromPlanKey: candidate.fromPlanKey, toPlanKey: candidate.toPlanKey };
}

function isAcceptedChargeAmount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isCurrencyCode(value: unknown): value is string {
  return typeof value === "string" && /^[A-Z]{3}$/.test(value);
}

// Each plan change has its own entry points (and /pro relay route), so a
// client never reaches a deployment that predates the change it asks for: that
// deployment has no such function or route and the call fails. The Pro
// Business entry points take exactly what they took before the switch existed;
// a Pro Yearly request sent to them fails argument validation before any Dodo
// call, never running as a Pro Business upgrade.

/** Dashboard entry point. Auth-gated via requireUserId(ctx). */
export const upgradeToProBusiness = action({
  args: { confirm: v.boolean() },
  handler: async (ctx, args): Promise<ProBusinessUpgradeResult> => {
    const userId = await requireUserId(ctx);
    return runProBusinessUpgrade(ctx, userId, args.confirm);
  },
});

/** /pro entry point, reached through the edge relay after Clerk verification. */
export const internalUpgradeToProBusiness = internalAction({
  args: { userId: v.string(), confirm: v.boolean() },
  handler: async (ctx, args): Promise<ProBusinessUpgradeResult> => {
    if (!args.userId) {
      throw new ConvexError({ kind: "USER_ID_REQUIRED" });
    }
    return runProBusinessUpgrade(ctx, args.userId, args.confirm);
  },
});

const proAnnualSwitchArgs = {
  confirm: v.boolean(),
  /** The quote's `discounted` flag; a confirm must echo it. */
  discounted: v.optional(v.boolean()),
  /** The quote's immediate charge; a client sends it only when the quote had acceptsQuoteGuards. */
  acceptedChargeAmount: v.optional(v.number()),
  acceptedChargeCurrency: v.optional(v.string()),
  /** Preview at list price: the re-quote after a refused code. */
  listPrice: v.optional(v.boolean()),
};

/** Dashboard entry point for Pro Monthly → Pro Yearly. Auth-gated via requireUserId(ctx). */
export const switchToProAnnual = action({
  args: proAnnualSwitchArgs,
  handler: async (ctx, args): Promise<ProBusinessUpgradeResult> => {
    const userId = await requireUserId(ctx);
    return runPlanChange(ctx, userId, { ...args, kind: "pro_annual" });
  },
});

/** /pro entry point for the switch, reached through its own edge relay after Clerk verification. */
export const internalSwitchToProAnnual = internalAction({
  args: { userId: v.string(), ...proAnnualSwitchArgs },
  handler: async (ctx, { userId, ...args }): Promise<ProBusinessUpgradeResult> => {
    if (!userId) {
      throw new ConvexError({ kind: "USER_ID_REQUIRED" });
    }
    return runPlanChange(ctx, userId, { ...args, kind: "pro_annual" });
  },
});

const apiStarterSwitchArgs = {
  confirm: v.boolean(),
  /** The quote's immediate charge; every confirm names it. */
  acceptedChargeAmount: v.optional(v.number()),
  acceptedChargeCurrency: v.optional(v.string()),
};

/** Dashboard entry point for individual Pro → API Starter. Auth-gated via requireUserId(ctx). */
export const switchToApiStarter = action({
  args: apiStarterSwitchArgs,
  handler: async (ctx, args): Promise<ProBusinessUpgradeResult> => {
    const userId = await requireUserId(ctx);
    return runPlanChange(ctx, userId, { ...args, kind: "api_starter" });
  },
});

/** /pro and MCP entry point for the switch, reached through its own edge relay after verification. */
export const internalSwitchToApiStarter = internalAction({
  args: { userId: v.string(), ...apiStarterSwitchArgs },
  handler: async (ctx, { userId, ...args }): Promise<ProBusinessUpgradeResult> => {
    if (!userId) {
      throw new ConvexError({ kind: "USER_ID_REQUIRED" });
    }
    return runPlanChange(ctx, userId, { ...args, kind: "api_starter" });
  },
});

// ---------------------------------------------------------------------------
// Billing email repair
// ---------------------------------------------------------------------------

const BILLING_EMAIL_MAX_LENGTH = 254;
// Shape only; Dodo and Resend judge deliverability. Catches what a checkout
// typo looks like (whitespace, no domain) without rejecting unusual mailboxes.
const BILLING_EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Room to correct a typo, not to loop Dodo customer updates.
export const BILLING_EMAIL_UPDATE_COOLDOWN_MS = 10_000;

/** Trimmed address, or a structured INVALID_EMAIL throw the client can show. */
export function parseBillingEmail(raw: string): string {
  const email = raw.trim();
  if (
    email.length === 0 ||
    email.length > BILLING_EMAIL_MAX_LENGTH ||
    !BILLING_EMAIL_PATTERN.test(email)
  ) {
    throw new ConvexError({ kind: "INVALID_EMAIL" });
  }
  return email;
}

function customerIdOfSubscription(sub: Doc<"subscriptions">): string | null {
  if (typeof sub.dodoCustomerId === "string" && sub.dodoCustomerId.length > 0) {
    return sub.dodoCustomerId;
  }
  const id = (sub.rawPayload as { customer?: { customer_id?: unknown } } | null)
    ?.customer?.customer_id;
  return typeof id === "string" && id.length > 0 ? id : null;
}

/**
 * Every refusal the email change can hit before Dodo is touched, plus the
 * distinct Dodo customers the user owns. Each candidate goes through the same
 * exclusivity check as the portal: a customer another Clerk user is linked to
 * must not have its address rewritten by this one. Ownership is settled
 * before the suppression lookup so a caller with nothing to repair cannot
 * use this as an oracle for which addresses are suppressed. A mutation so the
 * per-user cooldown is claimed atomically: each attempt spends Dodo calls on
 * the shared API key. An address already on file returns no customers, so
 * the action skips Dodo entirely.
 */
export const claimBillingEmailUpdate = internalMutation({
  args: { userId: v.string(), email: v.string() },
  handler: async (ctx, args): Promise<{ customerIds: string[]; onFile?: string; claimedAt?: number }> => {
    if (await isAccountDeleting(ctx, args.userId)) {
      throw new ConvexError({ kind: "ACCOUNT_DELETION_IN_PROGRESS" });
    }

    const subs = await ctx.db
      .query("subscriptions")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .take(50);
    const customers = await ctx.db
      .query("customers")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .take(10);
    const customerIds = new Set<string>();
    for (const sub of subs) {
      const id = customerIdOfSubscription(sub);
      if (id) customerIds.add(id);
    }
    for (const customer of customers) {
      if (customer.dodoCustomerId) customerIds.add(customer.dodoCustomerId);
    }
    if (customerIds.size === 0) {
      throw new ConvexError({ kind: "NO_CUSTOMER" });
    }
    for (const customerId of customerIds) {
      await requireExclusivePortalCustomer(ctx, args.userId, customerId);
    }

    const suppression = await findEmailSuppression(ctx, args.email);
    // unsubscribe only withdraws broadcasts; billing mail still delivers there.
    if (suppression && suppression.reason !== "unsubscribe") {
      throw new ConvexError({ kind: "EMAIL_SUPPRESSED" });
    }

    const now = Date.now();
    const attempt = await ctx.db
      .query("billingEmailUpdateAttempts")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .first();
    // A typo repair writing to Dodo would replace whatever this save confirms,
    // including the unchanged no-op below.
    if ((attempt?.typoRepairUntil ?? 0) > now) {
      throw new ConvexError({ kind: "BILLING_EMAIL_RATE_LIMITED" });
    }

    const requested = args.email.toLowerCase();
    const onFile = await Promise.all(subs.map((sub) => resolveBillingRecipient(ctx, sub)));
    const unchanged =
      customers.every((customer) => customer.email.trim().toLowerCase() === requested) &&
      onFile.every((email) => email.toLowerCase() === requested);
    if (unchanged) {
      // An explicit confirmation of the address on file is a choice too: record
      // it so a typo repair never replaces it. No Dodo write is needed.
      for (const sub of subs) {
        if (sub.billingEmailOverride && sub.billingEmailOverride.source !== "repair") continue;
        await mirrorSubscriptionEmail(ctx, sub, resolveRecorded(onFile, subs, sub), now, "settings");
      }
      return { customerIds: [], onFile: onFile[0] || customers[0]?.email.trim() };
    }

    // An earlier save still talking to Dodo also refuses: replacing its mark
    // would let a failing second save clear it while the first still writes.
    if (
      attempt &&
      (now - attempt.attemptedAt < BILLING_EMAIL_UPDATE_COOLDOWN_MS || (attempt.settingsSaveUntil ?? 0) > now)
    ) {
      throw new ConvexError({ kind: "BILLING_EMAIL_RATE_LIMITED" });
    }
    const settingsSaveUntil = now + BILLING_EMAIL_SETTINGS_SAVE_MAX_MS;
    if (attempt) await ctx.db.patch(attempt._id, { attemptedAt: now, settingsSaveUntil });
    else await ctx.db.insert("billingEmailUpdateAttempts", { userId: args.userId, attemptedAt: now, settingsSaveUntil });
    return { customerIds: [...customerIds], claimedAt: now };
  },
});

function resolveRecorded(onFile: string[], subs: Doc<"subscriptions">[], sub: Doc<"subscriptions">): string {
  return onFile[subs.indexOf(sub)] ?? "";
}

/**
 * Longest a Settings save is assumed to be in flight. Its Dodo calls use the
 * SDK defaults, so a save can outlive the 10s cooldown; the mark keeps a typo
 * repair out until the save ends, and expires if the action dies mid-save.
 */
const BILLING_EMAIL_SETTINGS_SAVE_MAX_MS = 15 * 60 * 1000;

/** Clear the in-flight mark a Settings save set, unless a newer save replaced it. */
export const releaseBillingEmailUpdate = internalMutation({
  args: { userId: v.string(), claimedAt: v.number() },
  handler: async (ctx, args) => {
    const attempt = await ctx.db
      .query("billingEmailUpdateAttempts")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .first();
    if (attempt?.attemptedAt === args.claimedAt) await ctx.db.patch(attempt._id, { settingsSaveUntil: undefined });
  },
});

/**
 * Local mirror of one Dodo customer's email as read back after the update:
 * the user's customers rows for that customer and the subscriptions linked to
 * it (plus, with `includeUnlinked`, subscriptions that name no customer), so
 * the reactive query drops the bounce flag and dunning resolves the new
 * address. A row whose recorded observation is at least as new is left alone,
 * so two tabs applying out of order converge on the later read. The old
 * address keeps its suppression row. Subscription `updatedAt` is left alone
 * because it anchors the dunning episode; `billingEmailOverride` carries the
 * repair past delayed webhooks instead.
 */
export const applyBillingEmailUpdate = internalMutation({
  args: {
    userId: v.string(),
    customerId: v.string(),
    email: v.string(),
    observedAt: v.number(),
    includeUnlinked: v.boolean(),
  },
  handler: async (ctx, args) => mirrorBillingEmail(ctx, args),
});

async function mirrorBillingEmail(
  ctx: MutationCtx,
  args: {
    userId: string;
    customerId: string;
    email: string;
    observedAt: number;
    includeUnlinked: boolean;
    source?: "settings" | "repair";
  },
): Promise<void> {
  await assertAccountWritable(ctx, args.userId);
  const customers = await ctx.db
    .query("customers")
    .withIndex("by_userId", (q) => q.eq("userId", args.userId))
    .take(10);
  for (const customer of customers) {
    if (customer.dodoCustomerId !== args.customerId || customer.updatedAt >= args.observedAt) continue;
    await ctx.db.patch(customer._id, {
      email: args.email,
      normalizedEmail: args.email.toLowerCase(),
      updatedAt: args.observedAt,
    });
  }
  const subs = await ctx.db
    .query("subscriptions")
    .withIndex("by_userId", (q) => q.eq("userId", args.userId))
    .take(50);
  for (const sub of subs) {
    const linkedId = customerIdOfSubscription(sub);
    const linked = linkedId === args.customerId || (linkedId === null && args.includeUnlinked);
    if (linked) await mirrorSubscriptionEmail(ctx, sub, args.email, args.observedAt, args.source ?? "settings");
  }
}

async function mirrorSubscriptionEmail(
  ctx: MutationCtx,
  sub: Doc<"subscriptions">,
  email: string,
  observedAt: number,
  source: "settings" | "repair",
): Promise<void> {
  if ((sub.billingEmailOverride?.observedAt ?? 0) >= observedAt) return;
  const payload = sub.rawPayload;
  const customer = (payload as { customer?: unknown } | null)?.customer;
  const priorCustomer = customer && typeof customer === "object" ? customer : {};
  const patchablePayload = payload && typeof payload === "object" && !Array.isArray(payload);
  await ctx.db.patch(sub._id, {
    ...(patchablePayload ? { rawPayload: { ...payload, customer: { ...priorCustomer, email } } } : {}),
    billingEmailOverride: { email, observedAt, source },
  });
}

/**
 * Change the signed-in user's billing email at Dodo and locally. Dodo first:
 * a local change without the provider would hide the bounce while Dodo's own
 * receipts and dunning kept going to the dead address. Each customer is
 * mirrored locally as soon as its update succeeds, with the address Dodo
 * reads back (a concurrent change elsewhere may already have won there), so
 * a later customer failing never discards what Dodo already changed.
 */
export const updateBillingEmail = action({
  args: { email: v.string() },
  handler: async (ctx, args): Promise<{ email: string }> => {
    const userId = await requireUserId(ctx);
    const email = parseBillingEmail(args.email);
    const { customerIds, onFile, claimedAt } = await ctx.runMutation(
      internal.payments.billing.claimBillingEmailUpdate,
      { userId, email },
    );
    if (customerIds.length === 0) return { email: onFile ?? email };
    try {
      return await updateBillingEmailAtDodo(ctx, userId, email, customerIds);
    } finally {
      if (claimedAt !== undefined) {
        try {
          await ctx.runMutation(internal.payments.billing.releaseBillingEmailUpdate, { userId, claimedAt });
        } catch (err) {
          // sentry-coverage-ok: Convex auto-Sentry captures console.error. The
          // save's own result stands; the mark expires on its own.
          console.error(
            `[billing/updateBillingEmail] releasing the in-flight mark failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
  },
});

async function updateBillingEmailAtDodo(
  ctx: ActionCtx,
  userId: string,
  email: string,
  customerIds: string[],
): Promise<{ email: string }> {
  const client = getDodoClient();
  const describe = (err: unknown): string => (err instanceof Error ? err.message : String(err));
  let appliedEmail: string | null = null;
  let failures = 0;
  for (const customerId of customerIds) {
    try {
      await client.customers.update(customerId, { email });
    } catch (err) {
      // sentry-coverage-ok: Convex auto-Sentry captures console.error; the
      // action still throws DODO_CUSTOMER_UPDATE_ERROR after the loop.
      console.error(`[billing/updateBillingEmail] Dodo customer update failed for ${customerId}: ${describe(err)}`);
      failures += 1;
      continue;
    }
    let held = email;
    try {
      const customer = await client.customers.retrieve(customerId);
      if (typeof customer.email === "string" && customer.email.includes("@")) held = customer.email.trim();
    } catch (err) {
      // sentry-coverage-ok: Convex auto-Sentry captures console.error; the
      // requested address is applied instead.
      console.error(`[billing/updateBillingEmail] Dodo customer read-back failed for ${customerId}: ${describe(err)}`);
    }
    // Stamped after the read so the guard orders applies by what Dodo held.
    const observedAt = Date.now();
    await ctx.runMutation(internal.payments.billing.applyBillingEmailUpdate, {
      userId,
      customerId,
      email: held,
      observedAt,
      includeUnlinked: appliedEmail === null,
    });
    appliedEmail ??= held;
  }
  if (failures > 0) {
    // Structured so the browser gets a kind instead of the masked
    // `[Request ID: X] Server Error`; the provider message stays in logs.
    throw new ConvexError({ kind: "DODO_CUSTOMER_UPDATE_ERROR" });
  }
  return { email: appliedEmail ?? email };
}

/**
 * The billing email a typo repair may replace, and why not when it may not.
 * Shared by the webhook-time check and the repair so both apply one rule:
 * - a likely typo of the sign-in email (`isLikelyBillingEmailTypo`);
 * - not an address the user set in Settings: `updateBillingEmail` records it
 *   as `billingEmailOverride`, and a deliberate choice is never reverted;
 * - not while the user is changing it in Settings right now.
 */
export async function typoBillingEmailRepairBlocker(
  ctx: QueryCtx | MutationCtx,
  sub: Doc<"subscriptions">,
  loginEmail: string,
  ownClaimAt?: number,
): Promise<"not_typo" | "user_set" | "user_editing" | null> {
  const billing = await resolveBillingRecipient(ctx, sub);
  if (!isLikelyBillingEmailTypo(billing, loginEmail)) return "not_typo";
  const chose = (s: Doc<"subscriptions">) =>
    s.billingEmailOverride?.source !== "repair" &&
    s.billingEmailOverride?.email.trim().toLowerCase() === billing.toLowerCase();
  if (chose(sub)) return "user_set";
  // Any address recorded on another subscription of the same Dodo customer
  // would be overwritten too, since the repair rewrites the shared customer.
  const customerId = customerIdOfSubscription(sub);
  if (customerId) {
    const siblings = await ctx.db
      .query("subscriptions")
      .withIndex("by_userId", (q) => q.eq("userId", sub.userId))
      .take(50);
    const recorded = (s: Doc<"subscriptions">) =>
      s._id !== sub._id &&
      customerIdOfSubscription(s) === customerId &&
      s.billingEmailOverride !== undefined &&
      s.billingEmailOverride.source !== "repair";
    if (siblings.some(recorded)) return "user_set";
  }
  const attempt = await ctx.db
    .query("billingEmailUpdateAttempts")
    .withIndex("by_userId", (q) => q.eq("userId", sub.userId))
    .first();
  if (!attempt) return null;
  const now = Date.now();
  // A save, or an earlier repair whose Dodo write may still land, is in
  // flight. The backfill's own claim does not excuse this: a mark still set
  // means that write never settled.
  if ((attempt.settingsSaveUntil ?? 0) > now || (attempt.typoRepairUntil ?? 0) > now) return "user_editing";
  if (attempt.attemptedAt !== ownClaimAt && now - attempt.attemptedAt < BILLING_EMAIL_UPDATE_COOLDOWN_MS) {
    return "user_editing";
  }
  return null;
}

/**
 * Check and claim a typo repair in one transaction. Null when there is nothing
 * safe to repair: an account being deleted, no customer, or a customer another
 * Clerk account is also linked to (the same exclusivity rule as the
 * user-facing repair). When allowed, it takes the same per-user
 * `billingEmailUpdateAttempts` claim as `claimBillingEmailUpdate`, so a
 * Settings save that starts while the repair is writing to Dodo is refused
 * instead of being overwritten, and a repair never starts while a Settings
 * save is in flight.
 */
export const claimTypoBillingEmailRepair = internalMutation({
  args: { dodoSubscriptionId: v.string(), userId: v.string(), loginEmail: v.string(), ownClaimAt: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const sub = await ctx.db
      .query("subscriptions")
      .withIndex("by_dodoSubscriptionId", (q) => q.eq("dodoSubscriptionId", args.dodoSubscriptionId))
      .unique();
    // The verified email was looked up for this owner; a subscription that has
    // changed hands since (a deletion tombstone) is not this repair's.
    if (!sub || sub.userId !== args.userId || (await isAccountDeleting(ctx, sub.userId))) return null;
    const customerId = customerIdOfSubscription(sub);
    if (!customerId) return null;
    try {
      await requireExclusivePortalCustomer(ctx, sub.userId, customerId);
    } catch {
      return null;
    }
    const blocker = await typoBillingEmailRepairBlocker(ctx, sub, args.loginEmail, args.ownClaimAt);
    if (blocker) return { customerId, blocker, claimedAt: null, chosenEmail: null };
    return {
      customerId,
      blocker: null,
      claimedAt: await stampBillingEmailUpdateAttempt(ctx, sub.userId),
      chosenEmail: sub.billingEmailOverride?.source === "repair" ? null : (sub.billingEmailOverride?.email ?? null),
    };
  },
});

async function stampBillingEmailUpdateAttempt(ctx: MutationCtx, userId: string): Promise<number> {
  const attempt = await ctx.db
    .query("billingEmailUpdateAttempts")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .first();
  // Strictly later than the previous stamp, so a renewed claim never matches
  // the one it replaced.
  const now = Math.max(Date.now(), (attempt?.attemptedAt ?? 0) + 1);
  const typoRepairUntil = now + TYPO_REPAIR_MAX_MS;
  if (attempt) await ctx.db.patch(attempt._id, { attemptedAt: now, typoRepairUntil });
  else await ctx.db.insert("billingEmailUpdateAttempts", { userId, attemptedAt: now, typoRepairUntil });
  return now;
}

/**
 * Longest a typo repair is assumed to be in flight. Its Dodo calls are bounded
 * by `TYPO_REPAIR_DODO_TIMEOUT_MS`; this only bounds a repair whose action
 * died before it could clear its mark.
 */
const TYPO_REPAIR_MAX_MS = 2 * 60 * 1000;

/**
 * The repair still holds its claim, the account is not being deleted, and the
 * customer is still this account's alone. Checked again right before the Dodo
 * write and before the mirror, since any of them can change while the repair
 * waits on Dodo.
 */
async function holdsTypoRepairClaim(
  ctx: MutationCtx,
  userId: string,
  customerId: string,
  claimedAt: number,
): Promise<boolean> {
  const attempt = await ctx.db
    .query("billingEmailUpdateAttempts")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .first();
  if (attempt?.attemptedAt !== claimedAt) return false;
  if (await isAccountDeleting(ctx, userId)) return false;
  try {
    await requireExclusivePortalCustomer(ctx, userId, customerId);
  } catch {
    return false;
  }
  return true;
}

/** Clear the repair's in-flight mark, unless a newer claim has replaced it. */
export const releaseTypoBillingEmailRepair = internalMutation({
  args: { userId: v.string(), claimedAt: v.number() },
  handler: async (ctx, args) => {
    const attempt = await ctx.db
      .query("billingEmailUpdateAttempts")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .first();
    if (attempt?.attemptedAt === args.claimedAt) await ctx.db.patch(attempt._id, { typoRepairUntil: undefined });
  },
});

/**
 * Restart the claim's cooldown just before the Dodo write, so the write gets
 * the whole window. Null when a Settings save has taken the claim since.
 */
export const renewTypoBillingEmailRepairClaim = internalMutation({
  args: { userId: v.string(), customerId: v.string(), claimedAt: v.number() },
  handler: async (ctx, args): Promise<number | null> => {
    if (!(await holdsTypoRepairClaim(ctx, args.userId, args.customerId, args.claimedAt))) return null;
    return await stampBillingEmailUpdateAttempt(ctx, args.userId);
  },
});

/**
 * Mirror the repaired address locally, unless a Settings save took the claim
 * after it lapsed: that save's address is the user's choice and wins.
 */
export const finishTypoBillingEmailRepair = internalMutation({
  args: {
    userId: v.string(),
    customerId: v.string(),
    dodoSubscriptionId: v.string(),
    email: v.string(),
    observedAt: v.number(),
    claimedAt: v.number(),
  },
  handler: async (ctx, args): Promise<boolean> => {
    if (!(await holdsTypoRepairClaim(ctx, args.userId, args.customerId, args.claimedAt))) return false;
    // A target relinked to another customer meanwhile was not repaired by
    // this write; the next webhook or backfill picks up its new customer.
    const target = await ctx.db
      .query("subscriptions")
      .withIndex("by_dodoSubscriptionId", (q) => q.eq("dodoSubscriptionId", args.dodoSubscriptionId))
      .unique();
    const targetStillLinked = target?.userId === args.userId && customerIdOfSubscription(target) === args.customerId;
    await mirrorBillingEmail(ctx, {
      userId: args.userId,
      customerId: args.customerId,
      email: args.email,
      observedAt: args.observedAt,
      includeUnlinked: false,
      source: "repair",
    });
    if (!target || !targetStillLinked) return false;
    // The bounded scan above can miss the target on an account with many
    // subscriptions; it is mirrored by id.
    await mirrorSubscriptionEmail(ctx, target, args.email, args.observedAt, "repair");
    return true;
  },
});

export const getTypoBillingEmailRepairOwner = internalQuery({
  args: { dodoSubscriptionId: v.string() },
  handler: async (ctx, args): Promise<string | null> => {
    const sub = await ctx.db
      .query("subscriptions")
      .withIndex("by_dodoSubscriptionId", (q) => q.eq("dodoSubscriptionId", args.dodoSubscriptionId))
      .unique();
    return sub?.userId ?? null;
  },
});

type TypoRepairResult = { repaired: boolean; reason?: string };

/**
 * Every Dodo call a repair makes is bounded well inside
 * `BILLING_EMAIL_UPDATE_COOLDOWN_MS`, so the claim cannot lapse while a
 * write is in flight and let a Settings save race it at Dodo.
 */
const TYPO_REPAIR_DODO_TIMEOUT_MS = 4_000;

/**
 * `claims` carries the claim stamps a backfill run took, by user, so a user
 * with several subscriptions is not blocked by the run's own earlier claim.
 */
async function repairTypoBillingEmailFor(
  ctx: ActionCtx,
  dodoSubscriptionId: string,
  claims?: Map<string, number>,
): Promise<TypoRepairResult> {
  const userId = await ctx.runQuery(internal.payments.billing.getTypoBillingEmailRepairOwner, { dodoSubscriptionId });
  if (!userId) return { repaired: false, reason: "no_target" };
  const verified = (await lookupVerifiedAccountEmail(userId, { allowMissingUser: true }))?.trim();
  if (!verified) return { repaired: false, reason: "no_verified_login" };
  const target = await ctx.runMutation(internal.payments.billing.claimTypoBillingEmailRepair, {
    dodoSubscriptionId,
    userId,
    loginEmail: verified,
    ...(claims?.has(userId) ? { ownClaimAt: claims.get(userId) } : {}),
  });
  if (!target) return { repaired: false, reason: "no_target" };
  if (target.blocker || target.claimedAt === null) return { repaired: false, reason: target.blocker ?? "no_target" };
  const claim = { at: target.claimedAt, writeUnsettled: false };
  claims?.set(userId, claim.at);
  try {
    return await writeTypoBillingEmailRepair(ctx, {
      userId,
      dodoSubscriptionId,
      customerId: target.customerId,
      chosenEmail: target.chosenEmail,
      verified,
      claim,
      claims,
    });
  } finally {
    // A Dodo write that failed or timed out may still land, so its mark is
    // left to expire and Settings stays refused until then.
    try {
      if (!claim.writeUnsettled) {
        await ctx.runMutation(internal.payments.billing.releaseTypoBillingEmailRepair, { userId, claimedAt: claim.at });
      }
    } catch (err) {
      // sentry-coverage-ok: Convex auto-Sentry captures console.error; the
      // in-flight mark expires on its own.
      console.error(
        `[billing/repairTypoBillingEmail] releasing the in-flight mark failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

async function writeTypoBillingEmailRepair(
  ctx: ActionCtx,
  args: {
    userId: string;
    dodoSubscriptionId: string;
    customerId: string;
    chosenEmail: string | null;
    verified: string;
    claim: { at: number; writeUnsettled: boolean };
    claims?: Map<string, number>;
  },
): Promise<TypoRepairResult> {
  const { userId, dodoSubscriptionId, verified, claim, claims } = args;
  const target = { customerId: args.customerId };
  const client = getDodoClient({ timeout: TYPO_REPAIR_DODO_TIMEOUT_MS, maxRetries: 0 });
  const live = await client.customers.retrieve(target.customerId);
  const liveEmail = typeof live.email === "string" ? live.email.trim() : "";
  // What the user chose in Settings, still held at Dodo, is never replaced,
  // even when a newer snapshot shows a different address locally. A recorded
  // verified email is an earlier repair's own write, not such a choice.
  const chosen = args.chosenEmail?.trim().toLowerCase();
  if (chosen && chosen !== verified.toLowerCase() && liveEmail.toLowerCase() === chosen) {
    return { repaired: false, reason: "user_set" };
  }
  let held = verified;
  let observedAt = Date.now();
  if (liveEmail.toLowerCase() !== verified.toLowerCase()) {
    // An exact match means an earlier repair reached Dodo but never mirrored:
    // skip the write and reconcile locally.
    if (!isLikelyBillingEmailTypo(liveEmail, verified)) return { repaired: false, reason: "dodo_changed" };
    const renewed = await ctx.runMutation(internal.payments.billing.renewTypoBillingEmailRepairClaim, {
      userId,
      customerId: target.customerId,
      claimedAt: claim.at,
    });
    if (renewed === null) return { repaired: false, reason: "superseded" };
    claim.at = renewed;
    claims?.set(userId, claim.at);
    observedAt = Date.now();
    // The write must start well inside the mark it just renewed; an action
    // stalled since renewal gives up instead of writing late.
    if (observedAt - renewed > TYPO_REPAIR_DODO_TIMEOUT_MS) return { repaired: false, reason: "superseded" };
    claim.writeUnsettled = true;
    await client.customers.update(target.customerId, { email: verified });
    claim.writeUnsettled = false;
    try {
      const after = await client.customers.retrieve(target.customerId);
      if (typeof after.email === "string" && after.email.includes("@")) held = after.email.trim();
    } catch (err) {
      // sentry-coverage-ok: Convex auto-Sentry captures console.error; the
      // verified address Dodo just accepted is mirrored instead.
      console.error(
        `[billing/repairTypoBillingEmail] Dodo read-back failed for ${target.customerId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  } else {
    held = liveEmail;
  }
  const mirrored = await ctx.runMutation(internal.payments.billing.finishTypoBillingEmailRepair, {
    userId,
    customerId: target.customerId,
    dodoSubscriptionId,
    email: held,
    observedAt,
    claimedAt: claim.at,
  });
  if (!mirrored) return { repaired: false, reason: "superseded" };
  // Mirrored as Dodo holds it, but someone else changed it after the write.
  if (held.toLowerCase() !== verified.toLowerCase()) return { repaired: false, reason: "dodo_changed" };
  console.log(
    `[billing/repairTypoBillingEmail] ${dodoSubscriptionId}: replaced a likely-typo billing email with the verified sign-in email`,
  );
  return { repaired: true };
}

/**
 * Replace a billing email that is a likely typo of the sign-in email with the
 * verified Clerk primary, at Dodo and in the local mirror. A typo on a domain
 * that accepts mail never bounces, so neither the bounce fallback nor Dodo
 * ever notices, and receipts and payment notices go to a stranger's server.
 * Scheduled from the webhook dispatch; every check is re-made here against the
 * live Clerk primary and the address Dodo holds now. A failure is retried by
 * the next subscription webhook, or by the backfill.
 */
export const repairTypoBillingEmail = internalAction({
  args: { dodoSubscriptionId: v.string() },
  handler: async (ctx, args): Promise<TypoRepairResult> => repairTypoBillingEmailFor(ctx, args.dodoSubscriptionId),
});

/**
 * Subscriptions still billing (active, on hold) whose billing email a repair
 * would replace, judged against the sign-in email mirror. Feeds the one-off
 * backfill; the repair itself re-checks against the verified Clerk primary.
 */
export const listTypoBillingEmailCandidates = internalQuery({
  args: {},
  handler: async (ctx): Promise<string[]> => {
    const candidates: string[] = [];
    for (const status of ["active", "on_hold"] as const) {
      const subs = await ctx.db
        .query("subscriptions")
        .withIndex("by_status", (q) => q.eq("status", status))
        .collect();
      for (const sub of subs) {
        const user = await ctx.db
          .query("users")
          .withIndex("by_userId", (q) => q.eq("userId", sub.userId))
          .first();
        const login = (user?.normalizedEmail ?? user?.email ?? "").trim();
        if (!login) continue;
        if ((await typoBillingEmailRepairBlocker(ctx, sub, login)) === null) candidates.push(sub.dodoSubscriptionId);
      }
    }
    return candidates;
  },
});

/**
 * One-off sweep for subscriptions that predate the webhook-time repair.
 * `dryRun` (the default) only lists them. One failed candidate does not stop
 * the rest. Run with
 * `npx convex run payments/billing:backfillTypoBillingEmails '{"dryRun":false}'`.
 */
export const backfillTypoBillingEmails = internalAction({
  args: { dryRun: v.optional(v.boolean()) },
  handler: async (
    ctx,
    args,
  ): Promise<
    | { dryRun: true; candidates: string[] }
    | { dryRun: false; results: Array<{ dodoSubscriptionId: string } & TypoRepairResult> }
  > => {
    const candidates: string[] = await ctx.runQuery(internal.payments.billing.listTypoBillingEmailCandidates, {});
    if (args.dryRun !== false) return { dryRun: true, candidates };
    const results: Array<{ dodoSubscriptionId: string } & TypoRepairResult> = [];
    const claims = new Map<string, number>();
    for (const dodoSubscriptionId of candidates) {
      try {
        results.push({ dodoSubscriptionId, ...(await repairTypoBillingEmailFor(ctx, dodoSubscriptionId, claims)) });
      } catch (err) {
        // sentry-coverage-ok: Convex auto-Sentry captures console.error; the
        // failure is also returned so the operator sees which ones to rerun.
        console.error(
          `[billing/backfillTypoBillingEmails] ${dodoSubscriptionId} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        results.push({ dodoSubscriptionId, repaired: false, reason: "error" });
      }
    }
    return { dryRun: false, results };
  },
});

// ---------------------------------------------------------------------------
// Subscription claim (anon ID → authenticated user migration)
// ---------------------------------------------------------------------------

/** Held payment rows one claim moves per customer; see claimSubscription. */
const HELD_CLAIM_LIMIT = 100;

/**
 * Claims subscription, entitlement, and customer records from an anonymous
 * browser ID to the currently authenticated user.
 *
 * LIMITATION: Until Clerk auth is wired into the ConvexClient, anonymous
 * purchases are keyed to a `crypto.randomUUID()` stored in localStorage
 * (`wm-anon-id`). If the user clears storage, switches browsers, or later
 * creates a real account, there is no automatic way to link the purchase.
 *
 * This mutation provides the migration path: once authenticated, the client
 * calls claimSubscription(anonId, claimToken) to reassign all payment records
 * from the anonymous ID to the real user ID. The claim token is minted
 * server-side during checkout creation; a leaked bare UUID is not sufficient
 * ownership proof.
 *
 * @see https://github.com/koala73/worldmonitor/issues/2078
 */
export const claimSubscription = mutation({
  args: { anonId: v.string(), claimToken: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const realUserId = await requireUserId(ctx);
    await assertAccountWritable(ctx, realUserId);

    // Rejects injected Clerk IDs ("user_xxx") which are structurally distinct from UUID v4,
    // preventing cross-user subscription theft via localStorage injection.
    if (!ANON_ID_V4_REGEX.test(args.anonId) || args.anonId === realUserId) {
      return { claimed: { subscriptions: 0, entitlements: 0, customers: 0, payments: 0 } };
    }

    if (args.claimToken !== undefined && !(await verifyAnonClaimToken(args.anonId, args.claimToken))) {
      throw new ConvexError({ kind: "ANON_CLAIM_PROOF_REQUIRED" });
    }

    // Parallel reads for all anonId data — bounded to prevent runaway memory
    const [subs, anonEntitlement, customers, payments, deletedCustomers] = await Promise.all([
      ctx.db.query("subscriptions").withIndex("by_userId", (q) => q.eq("userId", args.anonId)).take(50),
      ctx.db.query("entitlements").withIndex("by_userId", (q) => q.eq("userId", args.anonId)).first(),
      ctx.db.query("customers").withIndex("by_userId", (q) => q.eq("userId", args.anonId)).take(10),
      ctx.db.query("paymentEvents").withIndex("by_userId", (q) => q.eq("userId", args.anonId)).take(1000),
      ctx.db.query("deletedSubscriptionCustomers").withIndex("by_userId", (q) => q.eq("userId", args.anonId)).collect(),
    ]);

    const hasClaimableRows =
      subs.length > 0 ||
      anonEntitlement !== null ||
      customers.length > 0 ||
      payments.length > 0 ||
      deletedCustomers.length > 0;
    if (!hasClaimableRows) {
      return { claimed: { subscriptions: 0, entitlements: 0, customers: 0, payments: 0 } };
    }

    if (args.claimToken === undefined) {
      throw new ConvexError({ kind: "ANON_CLAIM_PROOF_REQUIRED" });
    }

    // Transfer retained ownership only after the same proof used for live rows.
    for (const deletedCustomer of deletedCustomers) {
      await ctx.db.patch(deletedCustomer._id, { userId: realUserId });
    }
    // Reassign subscriptions
    for (const sub of subs) {
      await ctx.db.patch(sub._id, { userId: realUserId });
    }

    // Move entitlement rows first, then let the shared recompute path derive
    // the final paid/free state from the post-claim subscriptions. If the
    // anonymous row carried a future complimentary floor, transfer it only
    // when it does not undercut stronger current real-user coverage.
    const recomputeTimestamp = Date.now();
    if (anonEntitlement) {
      const existingEntitlement = await ctx.db
        .query("entitlements")
        .withIndex("by_userId", (q) => q.eq("userId", realUserId))
        .first();
      if (existingEntitlement) {
        const anonCompUntil = anonEntitlement.compUntil ?? 0;
        const existingCompUntil = existingEntitlement.compUntil ?? 0;
        const anonCompActive = anonCompUntil > recomputeTimestamp;
        const existingCompActive = existingCompUntil > recomputeTimestamp;
        if (anonCompActive && existingCompActive
          && Boolean(anonEntitlement.compPlanKey) !== Boolean(existingEntitlement.compPlanKey)) {
          throw new ConvexError({ kind: "LEGACY_COMP_SOURCE_REQUIRES_AUDIT" });
        }
        if (anonEntitlement.compPlanKey && anonCompUntil > recomputeTimestamp) {
          const existingCompIsStronger = existingEntitlement.compPlanKey
            && existingCompUntil > recomputeTimestamp
            && compareEntitlementPlans(
              { planKey: existingEntitlement.compPlanKey, validUntil: existingCompUntil },
              { planKey: anonEntitlement.compPlanKey, validUntil: anonCompUntil },
            ) >= 0;
          await ctx.db.patch(existingEntitlement._id, {
            compPlanKey: existingCompIsStronger
              ? existingEntitlement.compPlanKey
              : anonEntitlement.compPlanKey,
            compUntil: Math.max(existingCompUntil, anonCompUntil),
          });
        } else if (anonCompUntil > existingCompUntil && anonCompUntil > recomputeTimestamp) {
          const realSubscriptions = await ctx.db
            .query("subscriptions")
            .withIndex("by_userId", (q) => q.eq("userId", realUserId))
            .collect();
          let bestCoveringSubscription: (typeof realSubscriptions)[number] | null = null;
          for (const candidate of realSubscriptions) {
            if (!hasAccessAt(candidate, recomputeTimestamp)) continue;
            if (
              bestCoveringSubscription === null ||
              compareEntitlementPlans(
                { planKey: candidate.planKey, validUntil: accessEndAt(candidate) },
                {
                  planKey: bestCoveringSubscription.planKey,
                  validUntil: accessEndAt(bestCoveringSubscription),
                },
              ) > 0
            ) {
              bestCoveringSubscription = candidate;
            }
          }
          const strongestCurrentCoverage = bestCoveringSubscription
            ? {
                planKey: bestCoveringSubscription.planKey,
                validUntil: accessEndAt(bestCoveringSubscription),
              }
            : existingEntitlement.validUntil > recomputeTimestamp
              ? { planKey: existingEntitlement.planKey, validUntil: existingEntitlement.validUntil }
              : null;
          const anonCompOutranksCurrentCoverage =
            strongestCurrentCoverage === null ||
            compareEntitlementPlans(
              { planKey: anonEntitlement.planKey, validUntil: anonEntitlement.validUntil },
              strongestCurrentCoverage,
            ) >= 0;
          if (!anonCompOutranksCurrentCoverage) {
            throw new ConvexError({ kind: "LEGACY_COMP_SOURCE_REQUIRES_AUDIT" });
          }
          await ctx.db.patch(existingEntitlement._id, {
            planKey: anonEntitlement.planKey,
            features: anonEntitlement.features,
            validUntil: Math.max(existingEntitlement.validUntil, anonEntitlement.validUntil),
            compUntil: anonCompUntil,
            compPlanKey: undefined,
            updatedAt: recomputeTimestamp,
          });
        }
        await ctx.db.delete(anonEntitlement._id);
      } else {
        await ctx.db.patch(anonEntitlement._id, {
          userId: realUserId,
          updatedAt: recomputeTimestamp,
        });
      }
    }

    // Reassign customer records
    for (const customer of customers) {
      await ctx.db.patch(customer._id, { userId: realUserId });
    }

    // A held payment-link sale that an operator attributed to this anonymous
    // buyer names it in resolvedUserId. The portal guard refuses a customer
    // with a held charge resolved to someone else, so the attribution must
    // follow the claim. Find the customers through the claimed subscriptions
    // and payments too: a later signed-in checkout may already have moved the
    // anonymous customers row, and a pass buyer has no subscription at all.
    const claimedCustomerIds = new Set<string>();
    for (const customer of customers) {
      if (customer.dodoCustomerId) claimedCustomerIds.add(customer.dodoCustomerId);
    }
    for (const row of [...subs, ...payments]) {
      const customerId = row.dodoCustomerId || paymentEventCustomerId(row.rawPayload);
      if (customerId) claimedCustomerIds.add(customerId);
    }
    for (const customerId of claimedCustomerIds) {
      const held = await ctx.db.query("unattributedPaymentEvents")
        .withIndex("by_dodoCustomerId_lastSeenAt", (q) => q.eq("dodoCustomerId", customerId))
        .filter((q) => q.eq(q.field("resolvedUserId"), args.anonId))
        .take(HELD_CLAIM_LIMIT);
      for (const row of held) {
        await ctx.db.patch(row._id, { resolvedUserId: realUserId });
      }
      if (held.length === HELD_CLAIM_LIMIT) {
        // Each match is a charge an operator attributed by hand, so this many
        // on one customer is not a real purchase history. Any left behind
        // keep the claimant out of Manage Billing until support moves them.
        console.error(
          `[billing/claim] ${HELD_CLAIM_LIMIT} held attributions on customer ${customerId} moved in one claim; ` +
            `any beyond that still name the anonymous buyer.`,
        );
      }
    }

    // Reassign payment events — bounded to prevent runaway memory on pathological sessions
    // (already fetched above in the parallel Promise.all)
    for (const payment of payments) {
      await ctx.db.patch(payment._id, { userId: realUserId });
    }

    // Funnel rows follow the buyer so account deletion (by_user) finds them;
    // `anonymous` stays true because it records how the checkout started.
    const checkoutSessions = await ctx.db
      .query("checkoutSessionEvents")
      .withIndex("by_user", (q) => q.eq("userId", args.anonId))
      .take(100);
    for (const session of checkoutSessions) {
      await ctx.db.patch(session._id, { userId: realUserId });
    }

    await recomputeEntitlementFromAllSubs(ctx, realUserId, recomputeTimestamp);
    const recomputedEntitlement = await ctx.db
      .query("entitlements")
      .withIndex("by_userId", (q) => q.eq("userId", realUserId))
      .first();

    // ACCEPTED BOUND: cache sync runs after mutation commits. Stale cache
    // survives up to ENTITLEMENT_CACHE_TTL_SECONDS (900s) if scheduler fails.
    // Clear stale anon cache and sync the final recomputed real-user state.
    if (process.env.UPSTASH_REDIS_REST_URL) {
      await ctx.scheduler.runAfter(
        0,
        internal.payments.cacheActions.deleteEntitlementCache,
        { userId: args.anonId },
      );
      if (recomputedEntitlement) {
        await ctx.scheduler.runAfter(
          0,
          internal.payments.cacheActions.syncEntitlementCache,
          {
            userId: realUserId,
            planKey: recomputedEntitlement.planKey,
            features: rowFeatures(recomputedEntitlement, Date.now()),
            validUntil: recomputedEntitlement.validUntil,
          },
        );
      }
    }

    return {
      claimed: {
        subscriptions: subs.length,
        entitlements: anonEntitlement ? 1 : 0,
        customers: customers.length,
        payments: payments.length,
      },
    };
  },
});

// ---------------------------------------------------------------------------
// Complimentary entitlements (support/goodwill tooling)
// ---------------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Grants a complimentary entitlement to a user.
 *
 * Records the goodwill source independently of the effective paid plan.
 * Repeated grants retain the stronger comp plan and longest comp duration.
 * Paid coverage is recomputed so a lower goodwill grant cannot downgrade it.
 *
 * Typical usage (CLI):
 *   npx convex run 'payments/billing:grantComplimentaryEntitlement' \
 *     '{"userId":"user_XXX","planKey":"pro_monthly","days":90}'
 */
export const grantComplimentaryEntitlement = internalMutation({
  args: {
    userId: v.string(),
    planKey: v.string(),
    days: v.number(),
    reason: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await assertAccountWritable(ctx, args.userId);
    if (args.days <= 0 || !Number.isFinite(args.days)) {
      throw new Error(`grantComplimentaryEntitlement: days must be a positive finite number, got ${args.days}`);
    }
    if (!PRODUCT_CATALOG[args.planKey]) {
      throw new Error(
        `grantComplimentaryEntitlement: unknown planKey "${args.planKey}". Must be in PRODUCT_CATALOG.`,
      );
    }
    const now = Date.now();
    const until = now + args.days * DAY_MS;
    const existing = await ctx.db
      .query("entitlements")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .first();
    const features = getFeaturesForPlan(args.planKey);
    const existingCompUntil = existing?.compUntil ?? 0;
    if (existingCompUntil > now && !existing?.compPlanKey) {
      throw new ConvexError({ kind: "LEGACY_COMP_SOURCE_REQUIRES_AUDIT" });
    }
    const compUntil = Math.max(existingCompUntil, until);
    const compPlanKey = existing?.compPlanKey && existingCompUntil > now
      && compareEntitlementPlans(
        { planKey: existing.compPlanKey, validUntil: existingCompUntil },
        { planKey: args.planKey, validUntil: until },
      ) > 0
      ? existing.compPlanKey
      : args.planKey;

    if (existing) {
      await ctx.db.patch(existing._id, {
        compUntil,
        compPlanKey,
        updatedAt: now,
      });
    } else {
      await ctx.db.insert("entitlements", {
        userId: args.userId,
        planKey: args.planKey,
        features,
        validUntil: until,
        compUntil,
        compPlanKey,
        updatedAt: now,
      });
    }

    await recomputeEntitlementFromAllSubs(ctx, args.userId, now);
    const effective = await ctx.db.query("entitlements")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId)).first();

    console.log(
      `[billing] grantComplimentaryEntitlement userId=${args.userId} compPlanKey=${compPlanKey} effectivePlanKey=${effective!.planKey} days=${args.days} validUntil=${new Date(effective!.validUntil).toISOString()}${args.reason ? ` reason="${args.reason}"` : ""}`,
    );

    return {
      userId: args.userId,
      planKey: effective!.planKey,
      validUntil: effective!.validUntil,
      compUntil,
    };
  },
});

/**
 * Removes a user's complimentary grant now and recomputes from the remaining
 * sources (subscriptions, Business grants, Enterprise contract membership).
 * Used when a comp holder moves onto a contract account
 * (docs/internal/enterprise-accounts.md). Also clears a legacy comp with no
 * recorded plan, which otherwise freezes recompute.
 *
 *   npx convex run 'payments/billing:revokeComplimentaryEntitlement' \
 *     '{"userId":"user_XXX","reason":"moved to contract account"}'
 */
export const revokeComplimentaryEntitlement = internalMutation({
  args: { userId: v.string(), reason: v.optional(v.string()) },
  handler: async (ctx, args) => {
    await assertAccountWritable(ctx, args.userId);
    const existing = await ctx.db
      .query("entitlements")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .first();
    if (!existing || (existing.compUntil === undefined && existing.compPlanKey === undefined)) {
      return { userId: args.userId, revoked: false as const };
    }
    const now = Date.now();
    await ctx.db.patch(existing._id, { compUntil: undefined, compPlanKey: undefined, updatedAt: now });
    await recomputeEntitlementFromAllSubs(ctx, args.userId, now);
    const effective = await ctx.db.query("entitlements")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId)).first();
    console.log(
      `[billing] revokeComplimentaryEntitlement userId=${args.userId} effectivePlanKey=${effective!.planKey} validUntil=${new Date(effective!.validUntil).toISOString()}${args.reason ? ` reason="${args.reason}"` : ""}`,
    );
    return {
      userId: args.userId,
      revoked: true as const,
      planKey: effective!.planKey,
      validUntil: effective!.validUntil,
    };
  },
});

/**
 * Ends a subscription's paid coverage NOW, keeping the row as a `cancelled`
 * churn record.
 *
 * Ops tool for the refund case. A Dodo refund does NOT revoke access: the
 * `refund.succeeded` handler records the payment event and (only when the sub
 * is still uncancelled) raises the ops alert in `classifyRefundAlert` —
 * "entitlement remains active until manual cleanup" (subscriptionHelpers.ts).
 * `subscription.cancelled` is also deliberately paid-through: entitlements
 * stand until `currentPeriodEnd`. So a full refund of the CURRENT period
 * leaves the customer holding a month of Pro they were paid back for, and a
 * refund on an already-cancelled sub doesn't even alert. This mutation is that
 * manual cleanup — it retires the coverage the refund reversed.
 *
 * Prefer this over `deleteSubscriptionByDodoId` for refunds: it preserves the
 * churn record (winback scan, billing UI, revenue reporting) instead of
 * erasing the subscription. Reach for the delete only when the row's eventual
 * `subscription.expired` webhook would clobber a DIFFERENT active entitlement.
 *
 * REQUIRES the provider cancellation to have landed first: the row must
 * already be `cancelled` or `expired`. A still-`active`/`on_hold` row is LIVE
 * at Dodo, and a refund does not cancel it — ending coverage locally would
 * diverge from the provider until the next `subscription.renewed` rebilled the
 * customer AND restored the refunded entitlement (`handleSubscriptionRenewed`
 * patches status and period back). The local status is a trustworthy
 * precondition because only the Dodo webhook (`handleSubscriptionCancelled`)
 * and `applyDodoSubscriptionReconciliation` (which reads live remote state)
 * ever write it. Cancel in Dodo first, let the webhook land, then run this.
 *
 * Semantics:
 *   - `currentPeriodEnd` moves to now, never forward (an already-lapsed sub
 *     keeps its earlier end date — this can only take access away).
 *   - `status` is left as-is: both permitted statuses are already terminal,
 *     and regressing `expired` to `cancelled` would falsify the churn record.
 *   - `cancelledAt` is stamped only if absent — the original cancellation
 *     timestamp is history and is never overwritten by cleanup.
 *   - `updatedAt` never moves backward. Provider payload timestamps drive it,
 *     so clock skew can leave it ahead of Convex's clock; lowering it would
 *     drop the `isNewerEvent` fence and let a delayed lifecycle webhook
 *     clobber this cleanup.
 *   - A complimentary floor (`compUntil`) still wins: `recomputeEntitlement-
 *     FromAllSubs` preserves goodwill grants, so the returned
 *     `entitlementAfter` may legitimately still be paid. Check it.
 *
 * Typical usage (CLI):
 *   npx convex run 'payments/billing:endSubscriptionCoverageNow' \
 *     '{"dodoSubscriptionId":"sub_XXX","reason":"full refund ref_YYY"}'
 */
export const endSubscriptionCoverageNow = internalMutation({
  args: {
    dodoSubscriptionId: v.string(),
    reason: v.string(),
  },
  handler: async (ctx, args) => {
    const sub = await ctx.db
      .query("subscriptions")
      .withIndex("by_dodoSubscriptionId", (q) =>
        q.eq("dodoSubscriptionId", args.dodoSubscriptionId),
      )
      .unique();
    if (!sub) {
      throw new Error(
        `[billing] endSubscriptionCoverageNow: no subscription found with dodoSubscriptionId="${args.dodoSubscriptionId}"`,
      );
    }

    // Provider cancellation is a hard precondition — see the header. An
    // `active`/`on_hold` row is still live at Dodo, so ending coverage here
    // would be silently undone (and the customer rebilled) by the next
    // renewal. Refuse rather than write a local state the provider contradicts.
    if (sub.status !== "cancelled" && sub.status !== "expired") {
      throw new Error(
        `[billing] endSubscriptionCoverageNow: subscription ${args.dodoSubscriptionId} is "${sub.status}" — still live at Dodo. ` +
          `Cancel it in Dodo first and let the subscription.cancelled webhook land, then re-run.`,
      );
    }

    const now = Date.now();
    const before = {
      status: sub.status,
      currentPeriodEnd: sub.currentPeriodEnd,
      cancelledAt: sub.cancelledAt ?? null,
      updatedAt: sub.updatedAt,
    };
    // Only ever shortens. Math.min keeps a sub that already lapsed at its real
    // end date so the churn record stays truthful.
    const currentPeriodEnd = Math.min(sub.currentPeriodEnd, now);
    // Both permitted statuses are already terminal, so cleanup never restates
    // them — `expired` in particular must not regress to `cancelled`.
    const status: SubscriptionStatus = sub.status;

    await ctx.db.patch(sub._id, {
      status,
      currentPeriodEnd,
      // Never lower the ordering fence (see header): a provider-stamped
      // updatedAt can sit ahead of Convex's clock under skew.
      updatedAt: Math.max(sub.updatedAt, now),
      ...(status === "cancelled" ? { cancelledAt: sub.cancelledAt ?? now } : {}),
      // The row can no longer be in the stale-active set, so the reconciler's
      // backoff bookkeeping and the request-path renewal-verification lease are
      // both meaningless — clear them exactly as the reconciliation path does
      // when a row leaves that set. Leaving `renewalVerificationState` behind
      // would make the billing UI show "verifying your renewal" forever (#4771).
      lastReconcileAttemptAt: undefined,
      reconcileFailureCount: undefined,
      reconcileNotFoundCount: undefined,
      renewalVerificationState: undefined,
      renewalVerificationAttemptAt: undefined,
    });

    // Business seats: the sub no longer covers, so its invitee grants must die
    // with it. Same shared grant-walk the cancelled/expired webhook handlers
    // use — per-invitee error isolation and the "team access ended" email
    // included — called inline so seat revocation commits atomically with the
    // coverage end rather than in a second transaction that could fail alone.
    const { revoked: revokedSeats, failed: failedSeats } =
      await revokeBusinessProGrantsForSubscription(ctx, args.dodoSubscriptionId, now);

    await recomputeEntitlementFromAllSubs(ctx, sub.userId, now);
    const entitlementAfter = await ctx.db
      .query("entitlements")
      .withIndex("by_userId", (q) => q.eq("userId", sub.userId))
      .first();

    console.log(
      `[billing] endSubscriptionCoverageNow userId=${sub.userId} dodoSubscriptionId=${args.dodoSubscriptionId} ` +
        `planKey=${sub.planKey} status=${before.status}→${status} ` +
        `currentPeriodEnd=${new Date(before.currentPeriodEnd).toISOString()}→${new Date(currentPeriodEnd).toISOString()} ` +
        `revokedSeats=${revokedSeats} failedSeats=${failedSeats} ` +
        `entitlementAfter=${entitlementAfter?.planKey ?? "none"} reason="${args.reason}"`,
    );

    // Sync the edge cache so access actually stops now instead of drifting for
    // up to ENTITLEMENT_CACHE_TTL_SECONDS (900s) on a stale Redis entry.
    if (process.env.UPSTASH_REDIS_REST_URL && entitlementAfter) {
      await ctx.scheduler.runAfter(
        0,
        internal.payments.cacheActions.syncEntitlementCache,
        {
          userId: sub.userId,
          planKey: entitlementAfter.planKey,
          features: rowFeatures(entitlementAfter, Date.now()),
          validUntil: entitlementAfter.validUntil,
        },
      );
    }

    return {
      userId: sub.userId,
      dodoSubscriptionId: args.dodoSubscriptionId,
      planKey: sub.planKey,
      before,
      after: { status, currentPeriodEnd },
      revokedSeats,
      failedSeats,
      entitlementAfter: entitlementAfter
        ? {
            planKey: entitlementAfter.planKey,
            validUntil: entitlementAfter.validUntil,
            ...(entitlementAfter.compUntil !== undefined
              ? { compUntil: entitlementAfter.compUntil }
              : {}),
          }
        : null,
    };
  },
});

/**
 * Deletes a subscription row from Convex by Dodo subscription_id.
 *
 * Ops tool. Use when a Dodo subscription was cancelled/refunded admin-side
 * but you don't want its eventual `subscription.expired` webhook to clobber
 * the user's entitlement (e.g. user upgraded by buying a separate higher-tier
 * sub on the same userId — see the multi-active-sub guard in
 * subscriptionHelpers.ts; this mutation is the explicit-cleanup counterpart
 * for cases where you want zero-risk by removing the row entirely).
 *
 * Recomputes the entitlement from the user's remaining active subs after
 * deletion. If none remain, downgrades to free.
 *
 * The audit trail (paymentEvents, webhookEvents) is preserved. Resolvable
 * customer ownership is retained separately so cleanup cannot reopen a
 * customer-wide portal previously blocked by this subscription's owner.
 *
 * Typical usage (CLI):
 *   npx convex run 'payments/billing:deleteSubscriptionByDodoId' \
 *     '{"dodoSubscriptionId":"sub_XXX","reason":"refunded by admin, user has higher-tier active sub"}'
 */
export const deleteSubscriptionByDodoId = internalMutation({
  args: {
    dodoSubscriptionId: v.string(),
    reason: v.string(),
  },
  handler: async (ctx, args) => {
    const sub = await ctx.db
      .query("subscriptions")
      .withIndex("by_dodoSubscriptionId", (q) =>
        q.eq("dodoSubscriptionId", args.dodoSubscriptionId),
      )
      .unique();
    if (!sub) {
      throw new Error(
        `[billing] deleteSubscriptionByDodoId: no subscription found with dodoSubscriptionId="${args.dodoSubscriptionId}"`,
      );
    }

    const userId = sub.userId;
    const rawCustomerId = (sub.rawPayload as { customer?: { customer_id?: unknown } } | null)
      ?.customer?.customer_id;
    const customerId = sub.dodoCustomerId ||
      (typeof rawCustomerId === "string" ? rawCustomerId : "");
    // A user's current customer mapping does not prove this subscription's
    // customer: shared customer rows are reassigned by later webhooks. Preserve
    // the subscription until its customer can be repaired from provider/audit evidence.
    if (!customerId.trim()) {
      throw new ConvexError({ kind: "CUSTOMER_PROVENANCE_REQUIRED" });
    }
    if (customerId) {
      const retainedOwner = await ctx.db.query("deletedSubscriptionCustomers")
        .withIndex("by_customer_user", (q) => q.eq("dodoCustomerId", customerId).eq("userId", userId))
        .first();
      if (!retainedOwner) {
        await ctx.db.insert("deletedSubscriptionCustomers", { userId, dodoCustomerId: customerId });
      }
    }
    // Index prefix — deliberately unfiltered by cohort so deleting a
    // subscription reaps BOTH its day-0 and retro presentation rows.
    const presentations = await ctx.db
      .query("proActivationPresentations")
      .withIndex("by_subscription_cohort", (q) => q.eq("subscriptionId", sub._id))
      .collect();
    for (const presentation of presentations) {
      await ctx.db.delete(presentation._id);
    }
    await ctx.db.delete(sub._id);
    console.log(
      `[billing] deleteSubscriptionByDodoId userId=${userId} dodoSubscriptionId=${args.dodoSubscriptionId} planKey=${sub.planKey} reason="${args.reason}"`,
    );

    // Re-derive the entitlement from the user's REMAINING subscriptions
    // through the same shared helper that subscription event handlers use.
    // This guarantees identical precedence (tier > PLAN_PRECEDENCE >
    // currentPeriodEnd) and identical comp-floor handling, so admin cleanup
    // can never produce an entitlement state that an organic webhook flow
    // wouldn't have produced.
    const now = Date.now();
    await recomputeEntitlementFromAllSubs(ctx, userId, now);

    const entitlementAfter = await ctx.db
      .query("entitlements")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .first();

    return {
      deleted: { _id: sub._id, dodoSubscriptionId: args.dodoSubscriptionId, planKey: sub.planKey },
      entitlementAfter: entitlementAfter
        ? {
            planKey: entitlementAfter.planKey,
            validUntil: entitlementAfter.validUntil,
            ...(entitlementAfter.compUntil !== undefined ? { compUntil: entitlementAfter.compUntil } : {}),
          }
        : null,
    };
  },
});
