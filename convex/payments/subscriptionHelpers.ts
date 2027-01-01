/**
 * Subscription lifecycle handlers and entitlement upsert.
 *
 * These functions are called from processWebhookEvent (Plan 03) with
 * MutationCtx. They transform Dodo webhook payloads into subscription
 * records and entitlements.
 */

import { MutationCtx, type QueryCtx, internalMutation } from "../_generated/server";
import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { isAccountDeleting } from "../accountDeletion/guard";
import { redactBillingPayload, tombstoneUserId } from "../accountDeletion/registry";
import { type AddonPlan, getFeaturesForPlan, rowFeatures } from "../lib/entitlements";
import { enterpriseMembershipCandidate } from "../lib/enterpriseAccounts";
import {
  PLAN_PRECEDENCE,
  PRODUCT_CATALOG,
  LEGACY_PRODUCT_ALIASES,
  resolveProductToPlan,
} from "../config/productCatalog";
import {
  ANON_ID_V4_REGEX,
  parseCheckoutLoginEmailToken,
  verifyCheckoutLoginEmail,
  verifyUserId,
} from "../lib/identitySigning";
import { DEV_USER_ID, isDev } from "../lib/auth";
import { isChargedEventType, recordUnattributedEvent } from "./unattributedPayments";
import { normalizeAgentClientSource, normalizeMcpClientName } from "../../shared/agent-client-source";
import { MCP_UPGRADE_WEB_ATTRIBUTION_SOURCE, normalizeCheckoutAttributionSource } from "../../shared/mcp-attribution";
import { acquisitionFromCheckoutMetadata } from "../../shared/acquisition-source";
import { extractCorporateEmailDomain } from "../../shared/free-email-domains";
import type { ConversionContext } from "./subscriptionEmails";

// Short delay on the webhook-triggered day-0 dunning send so a sibling
// `payment.failed` webhook arriving right after `subscription.on_hold` lands in
// `paymentEvents` before `getDunningContext` reads the decline code.
export const DUNNING_DAY0_WEBHOOK_DELAY_MS = 15_000;

export function isBusinessPlan(planKey: string): boolean {
  return PRODUCT_CATALOG[planKey]?.tierGroup === "api_business";
}

export type PlanChange = "upgrade" | "downgrade" | "lateral";

/**
 * Direction of a plan change. PLAN_PRECEDENCE already ranks plans by tier, then
 * capability, then commitment, for the entitlement recompute; an upgrade is a
 * move to a higher rank. Unknown keys are "lateral".
 */
export function classifyPlanChange(fromPlanKey: string, toPlanKey: string): PlanChange {
  const from = PLAN_PRECEDENCE[fromPlanKey];
  const to = PLAN_PRECEDENCE[toPlanKey];
  if (from === undefined || to === undefined || from === to) return "lateral";
  return to > from ? "upgrade" : "downgrade";
}

// ---------------------------------------------------------------------------
// Types for webhook payload data (narrowed from `any`)
// ---------------------------------------------------------------------------

interface DodoCustomer {
  customer_id?: string;
  email?: string;
  name?: string;
}

interface DodoSubscriptionData {
  subscription_id: string;
  product_id: string;
  status?: string;
  customer?: DodoCustomer;
  previous_billing_date?: string | number | Date;
  next_billing_date?: string | number | Date;
  cancelled_at?: string | number | Date;
  cancel_at_next_billing_date?: boolean;
  metadata?: Record<string, string>;
  recurring_pre_tax_amount?: number;
  currency?: string;
  tax_inclusive?: boolean;
  discount_id?: string | null;
  /** Billing cycles the discount still covers; while > 0, recurring_pre_tax_amount is the discounted price. */
  discount_cycles_remaining?: number | null;
  billing?: { country?: string };
}

interface DodoPaymentData {
  checkout_session_id?: string | null;
  payment_id: string;
  customer?: DodoCustomer;
  // Dodo payment payloads typically send these as numbers; dispute payloads
  // type `amount` as a string (SDK `disputes.retrieve` / webhook `Dispute`).
  total_amount?: number | string;
  amount?: number | string;
  currency?: string;
  subscription_id?: string;
  metadata?: Record<string, string>;
  // Dodo's payment IntentStatus (succeeded | failed | cancelled | processing |
  // requires_customer_action | …). On `payment.processing` this is where the
  // 3DS/SCA-pending state is surfaced. See derivePaymentEventStatus.
  status?: string;
  // Decline code on `payment.failed` (e.g. INSUFFICIENT_FUNDS, INVALID_ACCOUNT).
  error_code?: string | null;
}

/**
 * The address a subscription's billing mail goes to, trimmed, or "" when
 * nothing is known. A user repair (`billingEmailOverride`) wins while it is
 * newer than the row's last webhook; a webhook generated after the repair
 * carries Dodo's current address and takes over again. Otherwise the trust
 * order mirrors the portal's: the sub's own rawPayload email first
 * (per-Clerk-userId by construction), then the customers row for the SAME
 * userId (customers rows can race across Clerk accounts, so never a
 * cross-user lookup). Dunning and the billing UI's bounce flag must name the
 * same recipient, so both read it here.
 */
export async function resolveBillingRecipient(
  ctx: MutationCtx | QueryCtx,
  sub: Pick<Doc<"subscriptions">, "userId" | "rawPayload" | "updatedAt" | "billingEmailOverride">,
): Promise<string> {
  const override = sub.billingEmailOverride;
  if (override && override.observedAt > sub.updatedAt) return override.email.trim();
  const rawEmail = (sub.rawPayload as { customer?: { email?: unknown } } | null)?.customer?.email;
  if (typeof rawEmail === "string" && rawEmail.includes("@")) return rawEmail.trim();
  const customer = await ctx.db
    .query("customers")
    .withIndex("by_userId", (q) => q.eq("userId", sub.userId))
    .first();
  return customer?.email.trim() ?? "";
}

export async function billingDeletionForUser(ctx: MutationCtx | QueryCtx, userId: string) {
  return userId.startsWith("deleted:")
    ? ctx.db.query("accountDeletions")
      .withIndex("by_userIdHash", (q) => q.eq("userIdHash", userId.slice("deleted:".length)))
      .unique()
    : ctx.db.query("accountDeletions")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .unique();
}

/**
 * Per-transaction memo of "which account does this event's payload belong to".
 *
 * Every Dodo delivery resolves this several times — once per handler, once
 * more in processWebhookEvent to decide payload redaction, and a third time on
 * subscription.active — and each resolution costs up to two sequential indexed
 * queries plus an async HMAC verify, on the common path where no account is
 * being deleted at all.
 *
 * Only the *identity* is cached, never the row: `retainDeletedSubscriptionEvent`
 * patches the deletion mid-transaction, so the document is always re-read.
 * Keyed by ctx as well as payload so a fixture object reused across calls in a
 * test cannot leak one transaction's answer into the next.
 */
const eventOwnerMemo = new WeakMap<object, WeakMap<object, string | null>>();

/** Stored ownership wins over checkout metadata, including after anonymization. */
async function resolveEventOwnerId(
  ctx: MutationCtx,
  data: Record<string, unknown>,
): Promise<string | null> {
  if (typeof data.subscription_id === "string") {
    const subscription = await ctx.db.query("subscriptions")
      .withIndex("by_dodoSubscriptionId", (q) => q.eq("dodoSubscriptionId", data.subscription_id as string))
      .unique();
    if (subscription) return subscription.userId;
  }
  const metadata = data.metadata as Record<string, unknown> | undefined;
  const signedOwner = typeof metadata?.wm_user_id === "string" && typeof metadata.wm_user_id_sig === "string"
    && await verifyUserId(metadata.wm_user_id, metadata.wm_user_id_sig)
    ? metadata.wm_user_id
    : null;
  const customer = data.customer as DodoCustomer | undefined;
  if (typeof customer?.customer_id === "string") {
    const existing = await ctx.db.query("customers")
      .withIndex("by_dodoCustomerId", (q) => q.eq("dodoCustomerId", customer.customer_id!))
      .first();
    if (existing) {
      // Dodo keeps one customer id per email, so a person who deleted their
      // account and signs up again reuses the deleted account's customer id.
      // A subscription we have not seen before, signed at checkout for a live
      // account, belongs to that account; filing it under the deletion would
      // withhold access and cancel the new subscription.
      if (signedOwner && signedOwner !== existing.userId
        && await billingDeletionForUser(ctx, existing.userId)
        && !(await billingDeletionForUser(ctx, signedOwner))) {
        return signedOwner;
      }
      // The reverse: the mapping belongs to another account (a checkout that
      // reused its customer keeps the mapping with that owner), but the
      // signed buyer has since deleted their account. The event must reach
      // that deletion, or its subscription is never cancelled.
      if (signedOwner && signedOwner !== existing.userId
        && await billingDeletionForUser(ctx, signedOwner)) {
        return signedOwner;
      }
      return existing.userId;
    }
  }
  return signedOwner;
}

export async function billingDeletionForEvent(
  ctx: MutationCtx,
  value: unknown,
): Promise<Doc<"accountDeletions"> | null> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const data = value as Record<string, unknown>;

  let perCtx = eventOwnerMemo.get(ctx);
  if (!perCtx) {
    perCtx = new WeakMap<object, string | null>();
    eventOwnerMemo.set(ctx, perCtx);
  }
  let ownerId: string | null | undefined = perCtx.get(data);
  if (ownerId === undefined) {
    ownerId = await resolveEventOwnerId(ctx, data);
    perCtx.set(data, ownerId);
  }

  return ownerId == null ? null : billingDeletionForUser(ctx, ownerId);
}

/** Retain billing evidence without reviving personal data, access or email work. */
async function retainDeletedSubscriptionEvent(
  ctx: MutationCtx,
  data: DodoSubscriptionData,
  eventTimestamp: number,
  eventType: string,
): Promise<boolean> {
  const deletion = await billingDeletionForEvent(ctx, data);
  if (!deletion) return false;
  const existing = await ctx.db.query("subscriptions")
    .withIndex("by_dodoSubscriptionId", (q) => q.eq("dodoSubscriptionId", data.subscription_id))
    .unique();
  if (existing && !isNewerEvent(existing.updatedAt, eventTimestamp)) return true;
  const nextStatus = eventType === "subscription.updated" ? data.status : eventType.slice("subscription.".length);
  const status = nextStatus === "active" || nextStatus === "renewed" ? "active"
    : nextStatus === "on_hold" || nextStatus === "cancelled" || nextStatus === "expired" ? nextStatus
    : existing?.status;
  if (!status) return true;
  const periodEnd = data.next_billing_date == null ? existing?.currentPeriodEnd ?? eventTimestamp
    : toEpochMs(data.next_billing_date, "next_billing_date", eventTimestamp);
  const record = {
    userId: tombstoneUserId(deletion.userIdHash),
    dodoSubscriptionId: data.subscription_id,
    dodoProductId: data.product_id ?? existing?.dodoProductId ?? "",
    planKey: data.product_id
      ? await resolvePlanKey(ctx, data.product_id, existing?.planKey ?? UNMAPPED_NEW_SUBSCRIPTION_PLAN_KEY)
      : existing?.planKey ?? "free",
    status,
    currentPeriodStart: data.previous_billing_date == null ? existing?.currentPeriodStart ?? eventTimestamp
      : toEpochMs(data.previous_billing_date, "previous_billing_date", eventTimestamp),
    currentPeriodEnd: status === "cancelled" ? Math.max(existing?.currentPeriodEnd ?? periodEnd, periodEnd) : periodEnd,
    dodoCustomerId: data.customer?.customer_id ?? existing?.dodoCustomerId,
    rawPayload: redactBillingPayload(data),
    updatedAt: eventTimestamp,
  };
  const subscriptionId = existing?._id ?? await ctx.db.insert("subscriptions", record);
  if (existing) await ctx.db.patch(existing._id, record);

  // Later payment/refund events can carry only this customer ID. Keep its
  // tombstoned ownership mapping so they resolve to the deletion record. The
  // customers row keeps the Dodo contact email for billing-retention evidence.
  if (record.dodoCustomerId) {
    const customer = await ctx.db.query("customers")
      .withIndex("by_dodoCustomerId", (q) => q.eq("dodoCustomerId", record.dodoCustomerId!))
      .first();
    const retained = { userId: record.userId, updatedAt: eventTimestamp };
    if (!customer) {
      // No prior row exists, so there is no real contact email to retain;
      // fall back to the tombstone id rather than inventing one.
      await ctx.db.insert("customers", { ...retained, email: record.userId,
        dodoCustomerId: record.dodoCustomerId, createdAt: eventTimestamp });
    } else if (customer.userId === deletion.userId || customer.userId === record.userId) {
      await ctx.db.patch(customer._id, retained);
    }
  }

  if (!(deletion.dodoSubscriptionIds ?? []).includes(data.subscription_id)) {
    // A subscription arriving after the account was deleted has to be routed
    // back into cleanup, or Dodo keeps billing a customer we reported deleted.
    // Resuming only from `complete` or a failure AT the external step left the
    // failure states markBatchFailed produces — follows / personal / grants /
    // anonymize / email_keyed — recording the id and scheduling nothing.
    // Any failed deletion is resumable: restart it at the step it stopped on.
    // Re-running an earlier step is safe because every stepper re-queries its
    // leftovers to compute `done`.
    const resumeFromExternal = deletion.status === "complete"
      || (deletion.status === "failed" && deletion.step === "external");
    const resumeFromStep = deletion.status === "failed" && deletion.step !== "external";
    const resume = resumeFromExternal || resumeFromStep;
    await ctx.db.patch(deletion._id, {
      dodoSubscriptionIds: [...(deletion.dodoSubscriptionIds ?? []), data.subscription_id],
      subscriptionDocIds: [...(deletion.subscriptionDocIds ?? []), subscriptionId],
      updatedAt: Date.now(),
      ...(resume ? { status: "pending" as const,
        ...(resumeFromExternal ? { step: "external" as const } : {}),
        externalAttempts: 0, batchAttempts: undefined,
        completedAt: undefined, lastError: undefined } : {}),
    });
    if (resumeFromExternal) {
      await ctx.scheduler.runAfter(0, internal.accountDeletion.sideEffects.runExternalErase, {
        deletionId: deletion._id,
      });
    } else if (resumeFromStep) {
      await ctx.scheduler.runAfter(0, internal.accountDeletion.batches.advanceEraseSafely, {
        deletionId: deletion._id,
      });
    }
  }
  return true;
}

// The payment/refund webhook event types we route to handlePaymentOrRefundEvent
// — kept in sync with the case group in webhookMutations.ts. Two drift guards,
// with DIFFERENT enforcement (the call site casts `eventType as
// RoutedPaymentEvent`, so cross-file drift is not type-checked):
//   • Intra-file: omit a `case` for a union member below and the `never`
//     default fails to COMPILE — this file's exhaustiveness guarantee.
//   • Cross-file: a NEW webhookMutations.ts case not added to this union is NOT
//     a compile error (the cast launders it); it is caught at RUNTIME by the
//     `never`-default throw — loud, never a silent succeeded/failed mislabel.
//
// IMPORTANT: `payment.requires_customer_action` is NOT a Dodo webhook event
// type. Dodo's payment event types are succeeded | failed | processing |
// cancelled (SDK `WebhookEventType`); the 3DS/SCA-pending state is delivered as
// a `payment.processing` event whose payload `data.status` (IntentStatus) is
// `requires_customer_action`.
type RoutedPaymentEvent =
  | "payment.succeeded"
  | "payment.failed"
  | "payment.processing"
  | "payment.cancelled"
  | "refund.succeeded"
  | "refund.failed";

type PaymentEventStatusValue =
  | "succeeded"
  | "failed"
  | "processing"
  | "requires_customer_action"
  | "cancelled";

// Derives the persisted `paymentEvents.status` from the event type and, for the
// non-terminal `payment.processing` event, the payload IntentStatus — that is
// where Dodo surfaces the 3DS/SCA-pending `requires_customer_action` state
// (#4436). Throws on an unrouted event rather than silently mislabeling it.
function derivePaymentEventStatus(
  eventType: RoutedPaymentEvent,
  data: DodoPaymentData,
): PaymentEventStatusValue {
  switch (eventType) {
    case "payment.succeeded":
    case "refund.succeeded":
      return "succeeded";
    case "payment.failed":
    case "refund.failed":
      return "failed";
    case "payment.cancelled":
      return "cancelled";
    case "payment.processing":
      // Plain in-flight vs. 3DS/SCA-pending. Other non-terminal IntentStatus
      // values (requires_payment_method, etc.) collapse to `processing` — never
      // to a terminal succeeded/failed.
      return data.status === "requires_customer_action"
        ? "requires_customer_action"
        : "processing";
    default: {
      const _exhaustive: never = eventType;
      throw new Error(
        `[webhook] derivePaymentEventStatus: unrouted event ${String(_exhaustive)}`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Returns true if `incomingTimestamp` is newer than `existingUpdatedAt`.
 * Used to reject out-of-order webhook events (Pitfall 7 from research).
 */
export function isNewerEvent(
  existingUpdatedAt: number,
  incomingTimestamp: number,
): boolean {
  return incomingTimestamp > existingUpdatedAt;
}

/**
 * Coerces a Dodo webhook amount into a finite number for `paymentEvents.amount`.
 *
 * Dispute payloads send `amount` as a string (`"9999"`). Missing or invalid
 * values become `0`; non-numeric garbage is not accepted silently.
 */
export function coerceAmount(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value === "number") {
    if (Number.isFinite(value)) return value;
    console.warn(`[coerceAmount] non-finite amount ${String(value)}; persisting 0`);
    return 0;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return 0;
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) return parsed;
    console.warn(
      `[coerceAmount] non-numeric amount ${JSON.stringify(value)}; persisting 0`,
    );
    return 0;
  }
  console.warn(`[coerceAmount] unexpected amount type ${typeof value}; persisting 0`);
  return 0;
}

function isUsableAmount(value: unknown): boolean {
  return (
    (typeof value === "number" && Number.isFinite(value))
    || (typeof value === "string"
      && value.trim() !== ""
      && Number.isFinite(Number(value)))
  );
}

function webhookAmount(data: Pick<DodoPaymentData, "total_amount" | "amount">): number {
  if (isUsableAmount(data.total_amount)) return coerceAmount(data.total_amount);

  if (isUsableAmount(data.amount)) {
    // Preserve diagnostics for an invalid primary value while using the valid
    // fallback Dodo also supplies on some webhook payloads.
    if (data.total_amount !== undefined && data.total_amount !== null) {
      coerceAmount(data.total_amount);
    }
    return coerceAmount(data.amount);
  }

  return coerceAmount(data.total_amount ?? data.amount);
}

// Delay for the second, race-covering entitlement cache sync (#4770 review):
// must exceed an edge request's Convex-read -> Redis-marker-write span, which
// happens entirely inside the entitlement check (3s Convex fetch budget + 5s
// Redis write timeout, ~8s worst case). Tool-level fetch timeouts (up to 25s)
// do NOT extend that span — the marker write is not deferred to request end.
export const ENTITLEMENT_CACHE_RESYNC_DELAY_MS = 15_000;

/**
 * Creates or updates the entitlements record for a given user.
 * Only one entitlement row exists per userId (upsert semantics).
 */
export async function upsertEntitlements(
  ctx: MutationCtx,
  userId: string,
  planKey: string,
  validUntil: number,
  updatedAt: number,
  addonPlans: ReadonlyArray<AddonPlan> = [],
): Promise<void> {
  if (await billingDeletionForUser(ctx, userId)) return;
  const existing = await ctx.db
    .query("entitlements")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .first();

  const features = getFeaturesForPlan(planKey);
  // `undefined` removes the field on patch, so a recompute that finds no
  // other source clears the add-ons a previous one stored.
  const storedAddons = addonPlans.length > 0 ? [...addonPlans] : undefined;

  if (existing) {
    await ctx.db.patch(existing._id, {
      planKey,
      features,
      validUntil,
      updatedAt,
      addonPlans: storedAddons,
    });
  } else {
    // Re-check immediately before insert: Convex OCC serializes mutations, but two
    // concurrent webhooks for the same userId (e.g. subscription.active + payment.succeeded)
    // can both read null above and both reach this branch. Convex's OCC will retry the
    // second mutation — on retry it will find the row and fall into the patch branch above.
    // This explicit re-check makes the upsert semantics clear even without OCC retry context.
    const existingNow = await ctx.db
      .query("entitlements")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .first();
    if (existingNow) {
      await ctx.db.patch(existingNow._id, { planKey, features, validUntil, updatedAt, addonPlans: storedAddons });
    } else {
      await ctx.db.insert("entitlements", {
        userId,
        planKey,
        features,
        validUntil,
        updatedAt,
        ...(storedAddons ? { addonPlans: storedAddons } : {}),
      });
    }
  }

  // Company Monitoring deliberately does NOT run here (#6256). It is a
  // segment feature, and this is the one entitlement-write path every
  // subscriber traverses; provisioning from here charged all of them for its
  // queries, an extra write, and 1+N HMACs, and let any fault inside it —
  // including a config typo that fails every retry identically — roll back a
  // paying customer's entitlement. Roots are provisioned on first authenticated
  // use, and lapses are reconciled by the reaper cron.

  // ACCEPTED BOUND: cache sync runs after mutation commits. If scheduler
  // fails to enqueue, stale cache survives up to ENTITLEMENT_CACHE_TTL_SECONDS
  // (900s). Gateway falls back to Convex DB on cache miss — latency only.
  // Schedule Redis cache sync only when Redis is configured.
  // Skipped in test environments (no UPSTASH_REDIS_REST_URL) to avoid
  // convex-test "Write outside of transaction" errors from scheduled functions.
  if (process.env.UPSTASH_REDIS_REST_URL) {
    await ctx.scheduler.runAfter(
      0,
      internal.payments.cacheActions.syncEntitlementCache,
      // The edge reads features from this cache entry, so it carries what
      // the read path returns: the plan's features plus the live add-ons'.
      {
        userId,
        planKey,
        features: storedAddons ? rowFeatures({ planKey, features, addonPlans: storedAddons }, Date.now()) : features,
        validUntil,
      },
    );
    // #4770 review: a request that read Convex BEFORE this write can still be
    // in flight and will write its stale billing-denial marker to the same
    // Redis key AFTER the sync above (bare SET, last-writer-wins, no version
    // guard). Edge requests' read->write span is bounded well under this
    // delay, so a delayed re-sync overwrites any such late marker. The
    // delayed job re-reads CURRENT state at fire time: replaying this
    // upsert's snapshot could revert a newer entitlement write that landed
    // inside the delay (a stale re-GRANT, worse than the race it fixes).
    await ctx.scheduler.runAfter(
      ENTITLEMENT_CACHE_RESYNC_DELAY_MS,
      internal.payments.cacheActions.resyncEntitlementCacheFromDb,
      { userId },
    );
  }
}

// ---------------------------------------------------------------------------
// Coverage helpers
// ---------------------------------------------------------------------------

/** The local `subscriptions.status` union (mirrors `subscriptionStatus` in schema.ts). */
export type SubscriptionStatus = "active" | "on_hold" | "cancelled" | "expired";

type SubscriptionRow = {
  _id: import("../_generated/dataModel").Id<"subscriptions">;
  userId: string;
  dodoSubscriptionId: string;
  planKey: string;
  status: SubscriptionStatus;
  currentPeriodEnd: number;
};

/**
 * How long a failed renewal keeps paid access while Dodo retries the card.
 * Dodo advances `next_billing_date` (and so `currentPeriodEnd`) to the unpaid
 * month when a renewal charge fails, so without this bound an on-hold user
 * kept a whole unpaid month of access.
 */
export const ON_HOLD_ACCESS_GRACE_MS = 7 * 86_400_000;

/**
 * A charge this long before `currentPeriodStart` still pays for the period.
 * Dodo charges at the renewal instant, but the two timestamps come from
 * different events, so this covers clock and event skew only (in production
 * every renewal charge lands at or within a minute after the start). Charges
 * carry no billing period, so a wider window would also count a late payment
 * of the previous period's invoice as paying this one.
 */
const PERIOD_PAYMENT_SLACK_MS = 15 * 60_000;

type AccessFields = Pick<SubscriptionRow, "status" | "currentPeriodEnd"> & {
  accessEndsAt?: number;
};

/**
 * When the user's paid access from this subscription ends.
 *
 * `accessEndsAt` (a failed renewal's grace end, see
 * `failedRenewalAccessEndsAt`) bounds an `on_hold` row and a `cancelled` row
 * that was cancelled during that hold. Every other row, including a hold that
 * has no stamp (a paid period, or a hold that began before stamping
 * existed), keeps `currentPeriodEnd`.
 */
export function accessEndAt(s: AccessFields): number {
  if ((s.status === "on_hold" || s.status === "cancelled") && typeof s.accessEndsAt === "number") {
    return Math.min(s.currentPeriodEnd, s.accessEndsAt);
  }
  return s.currentPeriodEnd;
}

/**
 * The `accessEndsAt` to stamp when a subscription enters on_hold at `holdAt`,
 * or `undefined` to keep access to the period end.
 *
 * A failed renewal is a hold whose current period has no succeeded charge:
 * Dodo has already moved the period forward to the month that failed to bill.
 * A hold during a period the customer did pay for keeps that period. Reads the
 * user's charges from the period start onward on the time-bounded index.
 */
export async function failedRenewalAccessEndsAt(
  ctx: QueryCtx,
  sub: { userId: string; dodoSubscriptionId: string },
  currentPeriodStart: number,
  holdAt: number,
): Promise<number | undefined> {
  const charges = await ctx.db
    .query("paymentEvents")
    .withIndex("by_userId_occurredAt", (q) =>
      q.eq("userId", sub.userId).gte("occurredAt", currentPeriodStart - PERIOD_PAYMENT_SLACK_MS),
    )
    .collect();
  const paid = charges.some((p) =>
    p.type === "charge" && p.status === "succeeded" && p.dodoSubscriptionId === sub.dodoSubscriptionId,
  );
  return paid ? undefined : holdAt + ON_HOLD_ACCESS_GRACE_MS;
}

/**
 * Whether this subscription grants paid access at `at`. Use this for
 * entitlements, Business grants, seats and team dashboards. Use
 * `isCoveringAt` for the billing relationship (checkout blocking, upgrade
 * candidates, dunning recipients): a failed renewal past its access grace is
 * still a live Dodo subscription that is retrying, and buying a second one
 * would bill the customer twice.
 */
export function hasAccessAt(s: AccessFields, at: number): boolean {
  return s.status === "active" || ((s.status === "on_hold" || s.status === "cancelled") && accessEndAt(s) > at);
}

/**
 * A subscription is "still covering" the user when it is active, on-hold-
 * but-paid-through (payment retry window — entitlement preserved per business
 * policy, but never past the period the customer actually paid for), or
 * cancelled-but-paid-through (currentPeriodEnd in the future).
 *
 * This is the billing-relationship predicate. Paid access for failed renewals
 * is shorter: see `hasAccessAt` / `accessEndAt`.
 *
 * `on_hold` MUST carry the same `currentPeriodEnd` bound as `cancelled`
 * (GHSA-hw94-8c4h-m9qp): Dodo holds a payment-failed subscription in
 * `on_hold` indefinitely until the customer fixes payment or the merchant
 * cancels — no further webhook is guaranteed. Unbounded `on_hold` coverage
 * let every entitlement recompute keep re-electing a long-dead hold as the
 * "best covering sub", re-asserting its paid planKey (and, for
 * `api_business`, keeping seat grants alive) months past the paid-through
 * date. `active` stays unbounded on purpose: a late renewal webhook must not
 * cut off a paying customer (renewal staleness is handled by the
 * renewal-verification/reconciliation machinery, not here).
 */
export function isCoveringAt<T extends Pick<SubscriptionRow, "status" | "currentPeriodEnd">>(
  s: T,
  at: number,
): boolean {
  return (
    s.status === "active" ||
    ((s.status === "on_hold" || s.status === "cancelled") && s.currentPeriodEnd > at)
  );
}

/**
 * Whether the customer has cancelled but Dodo is keeping the subscription
 * active until period end. A portal cancel arrives as `subscription.updated`
 * with this flag; `subscription.cancelled` only lands at or after period end.
 * Reads the stored Dodo payload, so rows written before this predicate
 * existed answer correctly without a backfill.
 */
export function isCancellationScheduled(sub: { status: string; rawPayload?: unknown }): boolean {
  const payload = sub.rawPayload as { cancel_at_next_billing_date?: unknown } | null | undefined;
  return sub.status === "active" && payload?.cancel_at_next_billing_date === true;
}

/**
 * A prior subscription is eligible for post-lapse reactivation messaging only
 * after access has actually ended. `on_hold` and cancelled rows remain
 * excluded while paid through: those users are still in recovery/current
 * access flows, not win-back.
 */
function isLapsedAt<
  T extends Pick<SubscriptionRow, "status" | "currentPeriodEnd"> & {
    renewalVerificationState?: "pending" | "failed" | "lapsed";
  },
>(s: T, at: number): boolean {
  if (s.status === "expired") return true;
  if (s.status === "on_hold" || s.status === "cancelled") {
    return s.currentPeriodEnd < at;
  }
  return s.status === "active" && s.renewalVerificationState === "lapsed";
}

/**
 * When a lapsed subscription's access actually stopped, for the admin
 * returning-customer alert. An expired row keeps a failed renewal's stamped
 * `accessEndsAt` (which `accessEndAt` ignores once expired), and a lost
 * dispute expires a row mid-period, so the earliest of the period end, the
 * stamped grace end and the expiry write is the stop. `updatedAt` stands in
 * for the expiry time, so a later write to an expired row moves this date
 * later; the alert date is informational, so no separate stop time is stored.
 */
function previousAccessEnd(s: Doc<"subscriptions">): number {
  if (s.status !== "expired") return accessEndAt(s);
  return Math.min(
    s.currentPeriodEnd,
    s.updatedAt,
    typeof s.accessEndsAt === "number" ? s.accessEndsAt : Number.POSITIVE_INFINITY,
  );
}

/**
 * Deterministic comparator over covering subscriptions. Returns positive when
 * `a` outranks `b`, negative when `b` outranks `a`, zero only when fully
 * indistinguishable. Tie-break order:
 *
 *   1. higher `features.tier` wins (primary)
 *   2. higher `PLAN_PRECEDENCE[planKey]` wins (capability tie-break — e.g.
 *      api_business beats api_starter at tier 2; pro_annual beats pro_monthly
 *      at tier 1)
 *   3. later `currentPeriodEnd` wins (duration tie-break — keep the longest-
 *      lived covering sub)
 *
 * Shared by coverage selection and focused comparator tests.
 */
export function compareSubscriptionsByCoverage<
  T extends Pick<SubscriptionRow, "planKey" | "currentPeriodEnd">,
>(a: T, b: T): number {
  const tierDelta = getFeaturesForPlan(a.planKey).tier - getFeaturesForPlan(b.planKey).tier;
  if (tierDelta !== 0) return tierDelta;
  const rankDelta = (PLAN_PRECEDENCE[a.planKey] ?? 0) - (PLAN_PRECEDENCE[b.planKey] ?? 0);
  if (rankDelta !== 0) return rankDelta;
  return a.currentPeriodEnd - b.currentPeriodEnd;
}

/**
 * Picks the strongest accepted Business Pro grant for a user.
 *
 * An accepted grant tied to a covering API Business subscription confers a
 * Pro-tier entitlement (planKey `pro_monthly`) valid until the Business
 * subscription's `currentPeriodEnd`. The grant is explicit and revocable;
 * it never creates a fake subscription row in `subscriptions`.
 */
async function pickBestAcceptedBusinessGrant(
  ctx: MutationCtx,
  userId: string,
  at: number,
): Promise<{ planKey: string; currentPeriodEnd: number } | null> {
  const acceptedGrants = await ctx.db
    .query("businessProGrants")
    .withIndex("by_inviteeUserId", (q) => q.eq("inviteeUserId", userId))
    .filter((q) => q.eq(q.field("status"), "accepted"))
    .collect();

  let best: { planKey: string; currentPeriodEnd: number } | null = null;
  for (const grant of acceptedGrants) {
    const businessSub = await ctx.db
      .query("subscriptions")
      .withIndex("by_dodoSubscriptionId", (q) =>
        q.eq("dodoSubscriptionId", grant.businessSubscriptionId),
      )
      .unique();
    // Defense-in-depth: a grant only confers Pro while its parent sub is BOTH
    // covering AND still in the API Business tier. isCoveringAt alone is not
    // enough — a subscription.plan_changed downgrade leaves status/currentPeriodEnd
    // untouched, so the primary revocation path is the plan_changed handler
    // wiring the grant-revoke call (see handleSubscriptionPlanChanged); this
    // check is the safety net for any lifecycle transition that doesn't.
    if (!businessSub || !isBusinessPlan(businessSub.planKey) || !hasAccessAt(businessSub, at)) continue;

    const candidate = { planKey: "pro_monthly", currentPeriodEnd: accessEndAt(businessSub) };
    if (best === null || compareSubscriptionsByCoverage(candidate, best) > 0) {
      best = candidate;
    }
  }
  return best;
}

/**
 * Recomputes the user's entitlement from ALL of their subscriptions.
 *
 * This is the ONE entitlement-write path for subscription event handlers.
 * It exists because the `entitlements` table is one-row-per-user but a single
 * user can hold multiple concurrent Dodo subscriptions on the same userId
 * (e.g. upgraded by buying a higher-tier plan instead of plan-change in the
 * customer portal). A naive per-event `upsertEntitlements(userId, planKey, ...)`
 * silently clobbers the entitlement row with the *event's* sub even when
 * another paid sub still covers the user — see review feedback on PR #3470.
 *
 * Algorithm:
 *   1. Preserve legacy comp rows without source provenance pending audit.
 *   2. Gather covering subscriptions, preserving active renewal candidates.
 *   3. Also consider any accepted Business Pro grant tied to a covering
 *      `api_business` subscription; it confers Pro-tier features without
 *      creating a fake subscription row.
 *   4. Also consider an active membership of a live Enterprise contract
 *      account: Enterprise until the contract end.
 *   5. Include the recorded comp source. Prefer live coverage, then compare
 *      tier > PLAN_PRECEDENCE > currentPeriodEnd. When another source
 *      outlives the winner, recheck at the winner's expiry; otherwise
 *      downgrade to free when no sources remain.
 *
 * Coverage is evaluated at max(observedAt, now). The entitlement row is
 * present-tense state: a delayed or redelivered webhook stamped before a
 * higher-tier subscription's paid-through date must not re-elect that
 * subscription after the date has passed (SM-097). A future-stamped event
 * keeps its own timestamp, as before.
 *
 * Note: callers MUST persist their own subscription row patch BEFORE calling
 * this helper so the recompute sees the post-event state.
 */
export async function recomputeEntitlementFromAllSubs(
  ctx: MutationCtx,
  userId: string,
  observedAt: number,
): Promise<void> {
  if (await billingDeletionForUser(ctx, userId)) return;
  const at = Math.max(observedAt, Date.now());
  const entitlement = await ctx.db
    .query("entitlements")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .first();
  if (hasLegacyCompOfUnknownSource(entitlement, at)) {
    console.log(
      `[subscriptionHelpers] recompute for ${userId} — legacy comp source unknown; preserving entitlement pending audit`,
    );
    return;
  }

  const { candidates, eligible, passes } = await coverageCandidatesAt(ctx, userId, entitlement, at);
  let best: { planKey: string; currentPeriodEnd: number } | null = null;
  for (const candidate of eligible) {
    if (!best || compareSubscriptionsByCoverage(candidate, best) > 0) best = candidate;
  }

  if (best) {
    const addonPlans = addonPlansBeside(best, eligible);
    await upsertEntitlements(ctx, userId, best.planKey, best.currentPeriodEnd, observedAt, addonPlans);
    // The winner's paid-through date is the row's validUntil. When a paid,
    // granted, or comp source outlives it, nothing else is guaranteed to
    // recompute at that boundary: a cancelled or on_hold row gets no further
    // webhook, and a lost one leaves the row lapsed to free while another
    // subscription still covers. Re-read current records then; never replay
    // this snapshot. The `> at` guard keeps a stale winner from scheduling an
    // immediate rerun that would pick it again.
    //
    // An add-on that ends first is dropped by a fresh read at its own
    // `validUntil` (liveAddonPlanKeys), but a subscribed client query is not
    // re-run when time passes, only when the row changes. Recheck at the
    // earliest add-on end too, so the recompute rewrites the row without it.
    //
    // A pass has no subscription to send an expiry webhook, so when a pass is
    // the winner nothing else rewrites the row at its end either.
    const winnerExpiry = best.currentPeriodEnd;
    const outlived = winnerExpiry > at
      && (passes.includes(best)
        || candidates.some((candidate) => candidate.currentPeriodEnd > winnerExpiry));
    const addonEnds = addonPlans.map((addon) => addon.validUntil).filter((end) => end > at);
    const recheckAt = Math.min(
      outlived ? winnerExpiry : Infinity,
      ...addonEnds.filter((end) => end < winnerExpiry),
    );
    await syncCoverageRecheck(ctx, userId, Number.isFinite(recheckAt) ? recheckAt : null);
    return;
  }

  // No covering sub or grant — downgrade to free. validUntil = observedAt marks the
  // immediate-revoke point; entitlement queries fall back to free-tier defaults
  // when validUntil is in the past.
  await upsertEntitlements(ctx, userId, "free", observedAt, observedAt);
  await syncCoverageRecheck(ctx, userId, null);
}

/** A comp written before comps recorded their plan: the recompute leaves it untouched. */
function hasLegacyCompOfUnknownSource(entitlement: Doc<"entitlements"> | null, at: number): boolean {
  return Boolean(entitlement?.compUntil && entitlement.compUntil > at && !entitlement.compPlanKey);
}

/**
 * Every source that can grant this user access at `at`: subscriptions, an
 * accepted Business Pro grant, an Enterprise membership, and the recorded
 * comp. `eligible` is the set the winner and its add-ons come from.
 */
async function coverageCandidatesAt(
  ctx: MutationCtx,
  userId: string,
  entitlement: Doc<"entitlements"> | null,
  at: number,
): Promise<{
  candidates: Array<{ planKey: string; currentPeriodEnd: number }>;
  eligible: Array<{ planKey: string; currentPeriodEnd: number }>;
  passes: Array<{ planKey: string; currentPeriodEnd: number }>;
}> {
  const subscriptions = await ctx.db.query("subscriptions")
    .withIndex("by_userId", (q) => q.eq("userId", userId)).collect();
  const candidates = subscriptions.filter((sub) => hasAccessAt(sub, at))
    .map((sub) => ({ planKey: sub.planKey, currentPeriodEnd: accessEndAt(sub) }));
  const bestGrant = await pickBestAcceptedBusinessGrant(ctx, userId, at);
  if (bestGrant) candidates.push(bestGrant);
  // Active membership of a live Enterprise contract (convex/enterpriseAccounts.ts).
  const membership = await enterpriseMembershipCandidate(ctx, userId, at);
  if (membership) candidates.push(membership);

  const comp = entitlement?.compPlanKey && entitlement.compUntil && entitlement.compUntil > at
    ? { planKey: entitlement.compPlanKey, currentPeriodEnd: entitlement.compUntil }
    : null;
  if (comp) candidates.push(comp);

  // Paid one-time passes (pro_pass_30d). Only live coverage is pushed: an
  // ended pass must not win through the stale-candidate fallback below.
  const passes = await passCandidatesAt(ctx, userId, at);
  candidates.push(...passes);

  // A stale active row remains a renewal-reconciliation candidate, but must
  // not hide another source that still supplies access right now.
  const liveCandidates = candidates.filter((candidate) => candidate.currentPeriodEnd > at);
  return { candidates, eligible: liveCandidates.length > 0 ? liveCandidates : candidates, passes };
}

const DAY_MS = 86_400_000;

type PassPaymentRow = Pick<Doc<"paymentEvents">, "dodoPaymentId" | "type" | "status" | "amount" | "planKey" | "rawPayload" | "occurredAt">;

export type RevocablePaymentEventRow = Pick<
  Doc<"paymentEvents">,
  "dodoPaymentId" | "type" | "status" | "amount" | "rawPayload"
>;

export interface PaymentRevocationSummary {
  readonly refunded: ReadonlyMap<string, number>;
  readonly fullyRefunded: ReadonlySet<string>;
  readonly disputeLost: ReadonlySet<string>;
}

/**
 * Summarizes succeeded refunds (deduplicated by `refund_id` across webhook
 * redeliveries, including zero-amount `is_partial === false` full refunds) and
 * `dispute_lost` charge revocations across a user's `paymentEvents` rows.
 */
export function summarizePaymentRevocations(
  rows: ReadonlyArray<RevocablePaymentEventRow>,
): PaymentRevocationSummary {
  const refunded = new Map<string, number>();
  const fullyRefunded = new Set<string>();
  const seenRefunds = new Set<string>();
  const disputeLost = new Set<string>();
  for (const row of rows) {
    if (row.type === "refund" && row.status === "succeeded") {
      const refund = row.rawPayload as { refund_id?: unknown; is_partial?: unknown } | null;
      // Partial refunds add up, but one refund delivered under two webhook
      // IDs must count once.
      const refundId = typeof refund?.refund_id === "string" ? refund.refund_id : null;
      if (refundId && seenRefunds.has(refundId)) continue;
      if (refundId) seenRefunds.add(refundId);
      // Dodo may send a full refund with no amount (stored as 0); its flag
      // still says the whole payment went back.
      if (refund?.is_partial === false) fullyRefunded.add(row.dodoPaymentId);
      refunded.set(row.dodoPaymentId, (refunded.get(row.dodoPaymentId) ?? 0) + row.amount);
    } else if (row.type === "charge" && row.status === "dispute_lost") {
      disputeLost.add(row.dodoPaymentId);
    }
  }
  return { refunded, fullyRefunded, disputeLost };
}

/**
 * True when a charge was lost in a dispute, explicitly marked as a full refund,
 * or had succeeded refunds totaling at least the charge amount in minor units.
 */
export function isPaymentChargeRevoked(
  summary: PaymentRevocationSummary,
  paymentId: string,
  chargeAmount: number,
): boolean {
  return (
    summary.disputeLost.has(paymentId) ||
    summary.fullyRefunded.has(paymentId) ||
    ((summary.refunded.get(paymentId) ?? 0) >= chargeAmount && chargeAmount > 0)
  );
}

/** The pass plan a payment row bought, from the paid product first, then the checkout metadata. */
export function passPlanForPayment(row: PassPaymentRow): string | null {
  const cart = (row.rawPayload as { product_cart?: Array<{ product_id?: unknown }> | null } | null)?.product_cart;
  const productId = Array.isArray(cart) && typeof cart[0]?.product_id === "string" ? cart[0].product_id : null;
  const fromProduct = productId ? resolveProductToPlan(productId) : null;
  const planKey = fromProduct ?? row.planKey ?? null;
  return planKey && PRODUCT_CATALOG[planKey]?.pass ? planKey : null;
}

/**
 * Paid-through date per granted plan from one-time pass payments.
 *
 * A succeeded charge for a pass product adds `pass.days` from the later of its
 * payment time and the end of the passes before it, so buying early extends
 * instead of overlapping. A payment counts once however many times Dodo
 * delivered it. A full refund or a lost dispute removes it. Coverage that
 * already ended is dropped.
 */
export function passCoverageFromPayments(
  rows: ReadonlyArray<PassPaymentRow>,
  at: number,
): Array<{ planKey: string; currentPeriodEnd: number }> {
  const revocations = summarizePaymentRevocations(rows);
  const charges = new Map<string, { planKey: string; paidAt: number; amount: number }>();
  for (const row of rows) {
    if (row.type === "charge" && row.status === "succeeded" && !charges.has(row.dodoPaymentId)) {
      const planKey = passPlanForPayment(row);
      if (planKey) charges.set(row.dodoPaymentId, { planKey, paidAt: row.occurredAt, amount: row.amount });
    }
  }
  const endByPlan = new Map<string, number>();
  const live = [...charges].filter(
    ([paymentId, charge]) => !isPaymentChargeRevoked(revocations, paymentId, charge.amount),
  );
  live.sort(([, a], [, b]) => a.paidAt - b.paidAt);
  for (const [, charge] of live) {
    const pass = PRODUCT_CATALOG[charge.planKey]!.pass!;
    const previousEnd = endByPlan.get(pass.grantsPlanKey) ?? 0;
    endByPlan.set(pass.grantsPlanKey, Math.max(previousEnd, charge.paidAt) + pass.days * DAY_MS);
  }
  return [...endByPlan]
    .filter(([, end]) => end > at)
    .map(([planKey, currentPeriodEnd]) => ({ planKey, currentPeriodEnd }));
}

async function passCandidatesAt(
  ctx: QueryCtx,
  userId: string,
  at: number,
): Promise<Array<{ planKey: string; currentPeriodEnd: number }>> {
  return passCoverageFromPayments(await passPaymentRows(ctx, userId), at);
}

/** A user's pass charges and the refunds and disputes recorded against them. */
export async function passPaymentRows(ctx: QueryCtx, userId: string): Promise<Array<Doc<"paymentEvents">>> {
  // Every pass payment, not a recent window: passes stack from the end of the
  // ones before them, so a pass bought long ago can still push today's end
  // out. Only pass rows are read (charges carry the pass plan key, see
  // handlePaymentOrRefundEvent), then the refunds and disputes of those
  // payments, so a user's subscription history never enters this read.
  const passPlanKeys = Object.keys(PRODUCT_CATALOG).filter((planKey) => PRODUCT_CATALOG[planKey]!.pass);
  const paymentIds = new Set<string>();
  for (const planKey of passPlanKeys) {
    const charges = await ctx.db.query("paymentEvents")
      .withIndex("by_userId_planKey", (q) => q.eq("userId", userId).eq("planKey", planKey))
      .collect();
    for (const row of charges) if (row.type === "charge") paymentIds.add(row.dodoPaymentId);
  }
  const rows: Array<Doc<"paymentEvents">> = [];
  for (const paymentId of paymentIds) {
    const related = await ctx.db.query("paymentEvents")
      .withIndex("by_dodoPaymentId", (q) => q.eq("dodoPaymentId", paymentId))
      .collect();
    rows.push(...related.filter((row) => row.userId === userId));
  }
  return rows;
}

/**
 * The other sources whose features the user also gets beside `best`: one
 * entry per plan, keeping its longest access, from the same eligible set the
 * winner came from (a stale-active row never contributes beside a live one).
 * A plan the winner already is adds nothing and is left out.
 */
export function addonPlansBeside(
  best: { planKey: string; currentPeriodEnd: number },
  eligible: ReadonlyArray<{ planKey: string; currentPeriodEnd: number }>,
): AddonPlan[] {
  const byPlan = new Map<string, number>();
  for (const candidate of eligible) {
    if (candidate === best || candidate.planKey === best.planKey) continue;
    byPlan.set(candidate.planKey, Math.max(byPlan.get(candidate.planKey) ?? 0, candidate.currentPeriodEnd));
  }
  return [...byPlan].map(([planKey, validUntil]) => ({ planKey, validUntil }));
}

/**
 * Keeps at most one pending coverage recheck per user, scheduled at `runAt`
 * (or none when `runAt` is null). Every subscription webhook recomputes, so
 * scheduling unconditionally would queue one job per event. The recompute is
 * idempotent, so a job that already fired or was dropped is simply replaced.
 */
async function syncCoverageRecheck(
  ctx: MutationCtx,
  userId: string,
  runAt: number | null,
): Promise<void> {
  const row = await ctx.db
    .query("entitlements")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .first();
  if (!row) return;
  const storedId = row.coverageRecheckJobId;
  const job = storedId ? await ctx.db.system.get(storedId) : null;
  const pending = job?.state.kind === "pending" ? job : null;
  // A claim moves an anonymous buyer's row to the real user with its job ID,
  // so a pending job can target the old ID. Reuse it only for this user.
  const pendingUserId = (pending?.args[0] as { userId?: unknown } | undefined)?.userId;
  if (runAt !== null && pending?.scheduledTime === runAt && pendingUserId === userId) return;
  if (pending) await ctx.scheduler.cancel(pending._id);
  const nextId = runAt === null
    ? undefined
    : await ctx.scheduler.runAt(
      runAt,
      internal.payments.subscriptionHelpers.recomputeEntitlementForUser,
      { userId },
    );
  if (nextId !== storedId) await ctx.db.patch(row._id, { coverageRecheckJobId: nextId });
}

/**
 * One-off ops backfill for #11512: entitlement rows written before add-on
 * plans existed carry only the winning plan, so a user who holds Pro Business
 * beside an API plan keeps losing the Pro Business features until a webhook
 * happens to recompute. Pages over live entitlement rows and recomputes each
 * user whose sources (subscriptions, grants, Enterprise membership, comp)
 * grant two or more distinct plans now, using the recompute's own candidates.
 *
 * `dryRun` only counts. Counts carry no identities. Run page by page with
 * `npx convex run payments/subscriptionHelpers:backfillAddonPlanEntitlements`
 * passing `continueCursor` back until `isDone`. `now` comes from the caller
 * and must be the same on every page: a Convex cursor is bound to its query,
 * and a range bound read from the clock per page makes page 2 a different
 * query (InvalidCursor, see listPaidUserIds in convex/alertRules.ts).
 */
export const backfillAddonPlanEntitlements = internalMutation({
  args: {
    cursor: v.optional(v.union(v.string(), v.null())),
    numItems: v.optional(v.number()),
    dryRun: v.boolean(),
    now: v.number(),
  },
  handler: async (ctx, args) => {
    const now = args.now;
    // Each row reads its sources here and again in the recompute; a page of
    // at most 50 rows stays far under the per-transaction read limit.
    const numItems = Math.min(Math.max(Math.floor(args.numItems ?? 25), 1), 50);
    // Page in creation order, which a recompute cannot change. On the
    // by_validUntil index a recompute that moves a row's validUntil later
    // puts it ahead of the cursor, and a later page counts it again.
    // Expired rows are dropped after paginate: a .filter() before it reads
    // every skipped row in one call, so an expired run could pass the read
    // limit. A page can then hold fewer than numItems live rows.
    const page = await ctx.db
      .query("entitlements")
      .paginate({ cursor: args.cursor ?? null, numItems });
    const live = page.page.filter((entitlement) => entitlement.validUntil >= now);
    let multiPlan = 0;
    let proBusinessWithApi = 0;
    let recomputed = 0;
    for (const entitlement of live) {
      // The recompute leaves these rows as they are, so they are not counted.
      if (hasLegacyCompOfUnknownSource(entitlement, now)) continue;
      const { eligible } = await coverageCandidatesAt(ctx, entitlement.userId, entitlement, now);
      const planKeys = new Set(eligible.map((candidate) => candidate.planKey));
      if (planKeys.size < 2) continue;
      multiPlan += 1;
      const groups = [...planKeys].map((planKey) => PRODUCT_CATALOG[planKey]?.tierGroup ?? "");
      if (groups.includes("pro_business") && groups.some((group) => group.startsWith("api_"))) {
        proBusinessWithApi += 1;
      }
      if (!args.dryRun) {
        await recomputeEntitlementFromAllSubs(ctx, entitlement.userId, now);
        recomputed += 1;
      }
    }
    return {
      scanned: live.length,
      multiPlan,
      proBusinessWithApi,
      recomputed,
      continueCursor: page.continueCursor,
      isDone: page.isDone,
    };
  },
});

/**
 * Test/ops helper: recomputes a user's entitlement from subscriptions and
 * accepted Business Pro grants. Internal-only; not exposed to clients.
 */
export const recomputeEntitlementForUser = internalMutation({
  args: { userId: v.string(), eventTimestamp: v.optional(v.number()) },
  handler: async (ctx, args) => {
    await recomputeEntitlementFromAllSubs(ctx, args.userId, args.eventTimestamp ?? Date.now());
    return { ok: true as const };
  },
});

/**
 * Scheduled revocation of Business Pro grants when the underlying Business
 * subscription is no longer covering. Used for paid-through cancellations so
 * grants die at currentPeriodEnd, not at the cancellation webhook.
 *
 * Delegates the actual grant-walk to revokeBusinessProGrantsForSubscription
 * (shared with the cancelled/expired/plan_changed handlers) so this path
 * gets the same per-invitee error isolation and "team access ended" email
 * as every other revocation trigger, instead of a second hand-rolled copy.
 */
export const revokeBusinessProGrantsIfNotCovering = internalMutation({
  args: { dodoSubscriptionId: v.string() },
  handler: async (ctx, args) => {
    const sub = await ctx.db
      .query("subscriptions")
      .withIndex("by_dodoSubscriptionId", (q) =>
        q.eq("dodoSubscriptionId", args.dodoSubscriptionId),
      )
      .unique();
    if (!sub) return { ok: true as const, revoked: 0 };

    const now = Date.now();
    if (isBusinessPlan(sub.planKey) && hasAccessAt(sub, now)) return { ok: true as const, revoked: 0 };

    const { revoked } = await revokeBusinessProGrantsForSubscription(
      ctx,
      args.dodoSubscriptionId,
      now,
    );
    return { ok: true as const, revoked };
  },
});

/**
 * Daily reconciliation sweep for `businessProGrants` — a safety net for the
 * webhook-driven and scheduled revocation paths above. If a webhook event is
 * lost, or the multi-week-delay `revokeBusinessProGrantsIfNotCovering`
 * mutation itself never fires (e.g. a scheduled-function drop), a live grant
 * can be left pointing at a subscription that no longer covers or is no
 * longer in the API Business tier — the invitee's own entitlement still self-expires
 * correctly via its own `validUntil`, but the stuck grant row keeps counting
 * against the owner's 4-seat cap forever with no product-visible way to
 * clear it. Mirrors `dodo-renewal-reconciliation`'s pattern for the same
 * class of failure: a state transition whose trigger got lost, re-derived
 * independently on a schedule rather than trusted to have fired once.
 */
export const reconcileBusinessProGrants = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const grants = await ctx.db.query("businessProGrants").collect();
    const live = grants.filter((g) => g.status === "accepted" || g.status === "pending");

    let checked = 0;
    let revoked = 0;
    let failed = 0;
    for (const grant of live) {
      checked += 1;
      // Per-grant error isolation, same reasoning as
      // revokeBusinessProGrantsForSubscription: this is one atomic mutation
      // transaction, so an unguarded throw for one bad grant would roll back
      // every reconciliation already applied earlier in this sweep.
      try {
        const sub = await ctx.db
          .query("subscriptions")
          .withIndex("by_dodoSubscriptionId", (q) =>
            q.eq("dodoSubscriptionId", grant.businessSubscriptionId),
          )
          .unique();
        const stillValid = sub !== null && isBusinessPlan(sub.planKey) && hasAccessAt(sub, now);
        if (stillValid) continue;

        await ctx.db.patch(grant._id, { status: "revoked" });
        revoked += 1;
        if (grant.inviteeUserId) {
          await recomputeEntitlementFromAllSubs(ctx, grant.inviteeUserId, now);
          if (process.env.RESEND_API_KEY) {
            await ctx.scheduler.runAfter(
              0,
              internal.payments.businessSeats.sendTeamAccessEndedEmail,
              { inviteeEmail: grant.inviteeEmail, grantId: String(grant._id) },
            );
          }
        }
      } catch (err) {
        failed += 1;
        // sentry-coverage-ok: structured console.error is forwarded by
        // Convex auto-Sentry so on-call sees the failed grant immediately.
        // We do NOT re-throw — this is a daily reconciliation sweep over
        // many grants, and one bad record must not abort the whole run.
        console.error(
          `[subscriptionHelpers] reconcileBusinessProGrants: failed to reconcile grant ${grant._id} — continuing with remaining grants`,
          err,
        );
      }
    }
    return { ok: true as const, checked, revoked, failed };
  },
});

// ---------------------------------------------------------------------------
// Internal resolution helpers
// ---------------------------------------------------------------------------

/**
 * Plan for a NEW subscription whose Dodo product ID no lookup recognizes
 * (an operator created or repriced a product in the Dodo dashboard and did
 * not add it to our catalog).
 *
 * The lowest paid plan, never a higher one. The product's real plan is
 * unknown, so any guess above the cheapest tier lets a buyer pay for a cheap
 * product and receive more than they paid for. Enterprise was the fallback
 * until the unknown-product path was found to grant API access and
 * Enterprise limits to any subscription on an unmapped product. pro_monthly
 * keeps a paying customer on paid features (no API access) while ops fixes
 * the mapping and runs `repairSubscriptionsForProduct`.
 *
 * An EXISTING subscription never uses this value: callers pass the row's
 * stored plan as the fallback, so a customer moved to an unmapped product
 * keeps the plan we already knew they paid for.
 */
export const UNMAPPED_NEW_SUBSCRIPTION_PLAN_KEY = "pro_monthly";

/**
 * Looks up the plan for a Dodo product ID: productPlans table →
 * LEGACY_PRODUCT_ALIASES → code catalog (`resolveProductToPlan`). Returns
 * null when none of them knows the product.
 */
export async function lookupPlanKey(
  ctx: QueryCtx | MutationCtx,
  dodoProductId: string,
): Promise<string | null> {
  const mapping = await ctx.db
    .query("productPlans")
    .withIndex("by_dodoProductId", (q) => q.eq("dodoProductId", dodoProductId))
    .unique();
  if (mapping) return mapping.planKey;

  // Fallback: check legacy aliases for old/rotated product IDs.
  // NOTE: must use the static import — Convex's V8 isolate throws
  // `TypeError: dynamic module import unsupported` on `await import(...)`,
  // which would silently break the legacy-alias path on every webhook
  // for users on rotated product IDs (WORLDMONITOR-QM, 13 events / 1 user).
  const aliasedPlan = LEGACY_PRODUCT_ALIASES[dodoProductId];
  if (aliasedPlan) {
    console.warn(
      `[subscriptionHelpers] Resolved "${dodoProductId}" via legacy alias → "${aliasedPlan}". ` +
        `Consider updating the subscription to the current product ID.`,
    );
    return aliasedPlan;
  }

  // Last resort: the code catalog itself. A product can be in PRODUCT_CATALOG
  // and still be absent from the productPlans table — every new tier opens
  // that window between deploy and `seedProductPlans` — and the correct plan
  // key is sitting in the deployed code. Still escalates loudly: the seed is
  // what ops must fix.
  const catalogPlan = resolveProductToPlan(dodoProductId);
  if (catalogPlan) {
    // sentry-coverage-ok: structured console.error is forwarded by Convex
    // auto-Sentry so on-call sees the unseeded product immediately. The
    // entitlement itself is already correct — this is a seeding defect, not
    // a customer-facing one.
    console.error(
      `[subscriptionHelpers] Dodo product ID "${dodoProductId}" is in PRODUCT_CATALOG ` +
        `but NOT in the productPlans table — resolved to "${catalogPlan}" from the code catalog. ` +
        `ACTION REQUIRED: re-run seedProductPlans so webhook resolution stops depending ` +
        `on the deployed catalog. See scripts/audit-dodo-catalog.cjs.`,
    );
    return catalogPlan;
  }
  return null;
}

/**
 * Resolves a Dodo product ID to a plan key, or returns `fallbackPlanKey` when
 * the product is unknown to every lookup (see `lookupPlanKey`).
 *
 * Callers choose the fallback: an existing subscription passes its stored
 * plan, so a move to an unmapped product never changes what the customer
 * has; a new subscription passes UNMAPPED_NEW_SUBSCRIPTION_PLAN_KEY. The
 * unknown branch never throws — a throw would 500 the webhook and leave the
 * customer's entitlement wedged in Dodo's retries (sub_0NeQV8vJI0fEwUEDjp3cA,
 * 2026-05-10).
 */
export async function resolvePlanKey(
  ctx: MutationCtx,
  dodoProductId: string,
  fallbackPlanKey: string,
): Promise<string> {
  const planKey = await lookupPlanKey(ctx, dodoProductId);
  if (planKey) return planKey;

  // sentry-coverage-ok: structured console.error is forwarded by Convex
  // auto-Sentry so on-call sees the unmapped product immediately.
  console.error(
    `[subscriptionHelpers] Unknown Dodo product ID "${dodoProductId}" — ` +
      `not in productPlans, LEGACY_PRODUCT_ALIASES or PRODUCT_CATALOG. ` +
      `Using "${fallbackPlanKey}" (the subscription's stored plan, or the lowest ` +
      `paid plan for a new subscription) until the catalog is fixed. ` +
      `ACTION REQUIRED: add this product to convex/config/productCatalog.ts ` +
      `(LEGACY_PRODUCT_ALIASES or PRODUCT_CATALOG), re-run seedProductPlans, then run ` +
      `payments/seedProductPlans:repairSubscriptionsForProduct '{"dodoProductId":"${dodoProductId}"}'. ` +
      `See scripts/audit-dodo-catalog.cjs.`,
  );
  return fallbackPlanKey;
}

/**
 * Attempts to resolve a user identity from webhook data, returning `null` when
 * every source comes up empty instead of throwing.
 *
 * Split out from `resolveUserId` so callers can distinguish "unattributable" as
 * an ordinary outcome rather than catching an exception — catching would also
 * swallow unrelated failures (a crypto error inside `verifyUserId`, a db read
 * error) and mislabel them as an unknown customer.
 */
async function tryResolveUserId(
  ctx: MutationCtx,
  dodoCustomerId: string,
  metadata?: Record<string, string>,
): Promise<string | null> {
  // 1. HMAC-verified checkout metadata — only trust signed identity
  if (metadata?.wm_user_id && metadata?.wm_user_id_sig) {
    const isValid = await verifyUserId(metadata.wm_user_id, metadata.wm_user_id_sig);
    if (isValid) {
      return metadata.wm_user_id;
    }
    console.warn(
      `[subscriptionHelpers] Invalid HMAC signature for wm_user_id="${metadata.wm_user_id}" — ignoring metadata`,
    );
  } else if (metadata?.wm_user_id && !metadata?.wm_user_id_sig) {
    console.warn(
      `[subscriptionHelpers] Unsigned wm_user_id="${metadata.wm_user_id}" — ignoring (requires HMAC signature)`,
    );
  }

  // 2. Customer table lookup
  if (dodoCustomerId) {
    const customer = await ctx.db
      .query("customers")
      .withIndex("by_dodoCustomerId", (q) =>
        q.eq("dodoCustomerId", dodoCustomerId),
      )
      .first();
    if (customer?.userId) {
      return customer.userId;
    }
  }

  // 3. Dev-only fallback
  if (isDev) {
    console.warn(
      `[subscriptionHelpers] No user identity found for customer="${dodoCustomerId}" — using dev fallback "${DEV_USER_ID}"`,
    );
    return DEV_USER_ID;
  }

  return null;
}

/**
 * Describes the identity sources that were tried, for the operator who has to
 * triage the failure. Only *presence* is reported for the metadata fields —
 * `wm_user_id` is our internal user id and must not be copied into a
 * Sentry-forwarded string.
 */
function describeUnresolvedIdentity(
  dodoCustomerId: string,
  metadata?: Record<string, string>,
): string {
  return (
    `(dodoCustomerId=${dodoCustomerId ? `"${dodoCustomerId}"` : "<absent>"}, ` +
    `wm_user_id=${metadata?.wm_user_id ? "present" : "absent"}, ` +
    `wm_user_id_sig=${metadata?.wm_user_id_sig ? "present" : "absent"}): ` +
    `no verified metadata and no customer record.`
  );
}

/**
 * Resolves a user identity from webhook data using multiple sources:
 *   1. HMAC-verified checkout metadata (wm_user_id + wm_user_id_sig)
 *   2. Customer table lookup by dodoCustomerId
 *   3. Dev-only fallback to test-user-001
 *
 * Only trusts metadata.wm_user_id when accompanied by a valid HMAC signature
 * created server-side by the authenticated checkout action.
 *
 * Throws when nothing resolves, which dead-letters the delivery and has Dodo
 * retry. Only `handleDisputeEvent` still relies on that: a dispute presupposes
 * a settled charge, so a `customers` row should always exist and its absence is
 * a genuine anomaly worth surfacing loudly.
 *
 * Payment, refund, and activation handlers use `tryResolveUserId` instead —
 * retrying an unattributable event cannot succeed, because the lookup is
 * deterministic. They capture it via `recordUnattributedEvent` and acknowledge.
 */
async function resolveUserId(
  ctx: MutationCtx,
  dodoCustomerId: string,
  metadata?: Record<string, string>,
): Promise<string> {
  const userId = await tryResolveUserId(ctx, dodoCustomerId, metadata);
  if (userId) return userId;

  // The message names the inputs that were actually tried, because it is the
  // only diagnostic an operator gets: it lands in `paymentWebhookFailures.
  // errorMessage` and is forwarded to Sentry by Convex auto-Sentry, where the
  // payload itself is deliberately absent. The prior wording asserted "no
  // dodoCustomerId" unconditionally, which sent triage down the wrong path on
  // events that carried one (WORLDMONITOR-YA).
  throw new Error(
    `[subscriptionHelpers] Cannot resolve userId ` +
      describeUnresolvedIdentity(dodoCustomerId, metadata),
  );
}

/**
 * Safely converts a Dodo date value to epoch milliseconds.
 * Dodo may send strings or Date-like objects (Pitfall 5 from research).
 *
 * Warns on missing/invalid values to surface data issues instead of
 * silently defaulting. Falls back to the provided fallback (typically
 * eventTimestamp) or Date.now() if no fallback is given.
 */
function toEpochMs(value: unknown, fieldName?: string, fallback?: number): number {
  if (typeof value === "number") return value;
  if (typeof value === "string" || value instanceof Date) {
    const ms = new Date(value).getTime();
    if (!Number.isNaN(ms)) return ms;
  }
  const fb = fallback ?? Date.now();
  console.warn(
    `[subscriptionHelpers] toEpochMs: missing or invalid ${fieldName ?? "date"} value (${String(value)}) — falling back to ${fallback !== undefined ? "eventTimestamp" : "Date.now()"}`,
  );
  return fb;
}

/** A payload date in epoch ms, or `undefined` when it is missing or invalid. */
function payloadEpochMs(value: unknown): number | undefined {
  if (typeof value === "number") return value;
  if (typeof value !== "string" && !(value instanceof Date)) return undefined;
  const ms = new Date(value).getTime();
  return Number.isNaN(ms) ? undefined : ms;
}

// ---------------------------------------------------------------------------
// Subscription event handlers
// ---------------------------------------------------------------------------

/**
 * Coalesce the Dodo customer id across a webhook event and the existing
 * subscriptions row.
 *
 * `DodoSubscriptionData.customer` is optional and lifecycle events
 * (`subscription.renewed`, `.on_hold`, `.cancelled`, `.plan_changed`,
 * `.expired`, `.updated`) sometimes arrive without it. A blind
 * `rawPayload: data` patch would silently wipe the previously-known
 * `customer.customer_id` and leave callers (esp. the Manage Billing
 * portal lookup) unable to resolve which Dodo customer to bill against.
 *
 * Rule: prefer the incoming event's customer_id if present and a
 * non-empty string; otherwise preserve whatever the existing row had
 * (which may itself be undefined if every prior event was customer-less
 * — that's the genuine "no customer" state).
 */
function mergeDodoCustomerId(
  data: DodoSubscriptionData,
  existing: { dodoCustomerId?: string },
): string | undefined {
  const incoming = data.customer?.customer_id;
  if (typeof incoming === "string" && incoming.length > 0) return incoming;
  return existing.dodoCustomerId;
}

/**
 * Keep a previously stored recipient email when a lifecycle event omits
 * `customer` (or sends one without a usable email).
 *
 * `getDunningContext` resolves the address from `rawPayload.customer.email`
 * first, then the same-userId `customers` row. A blind `rawPayload: data`
 * patch on a first cancellation that carries neither would erase the only
 * stored email; with no customers row, both the immediate send and the
 * daily retry then end as `no_email`. Incoming email still wins — a later
 * event that names a new address must not be stuck on the old one.
 */
function mergeRawPayloadCustomer(
  data: DodoSubscriptionData,
  existingRawPayload: unknown,
): DodoSubscriptionData {
  const incomingEmail = data.customer?.email;
  if (typeof incomingEmail === "string" && incomingEmail.includes("@")) {
    return data;
  }
  const priorCustomer = (existingRawPayload as { customer?: DodoCustomer } | null)
    ?.customer;
  const priorEmail = priorCustomer?.email;
  if (typeof priorEmail !== "string" || !priorEmail.includes("@")) {
    return data;
  }
  return {
    ...data,
    customer: {
      ...priorCustomer,
      ...data.customer,
      email: priorEmail,
    },
  };
}

/**
 * Returns the login email the checkout stamped into its metadata together with
 * the moment it was stamped, or null when there is nothing trustworthy to use
 * (#6335).
 *
 * Verified against the userId this handler ACTUALLY resolved — not the one in
 * the metadata — so a signature minted for a different account (or replayed
 * onto a subscription whose ownership `preferExistingCustomerOwner` reassigned)
 * is rejected, and against the event's own clock, so a year-old checkout's
 * metadata replayed by a `subscription.updated` cannot outrank the `users` row.
 *
 * `issuedAt` comes back because "is the stamp fresher than the users row?" is
 * the caller's actual question — see the recipient selection in
 * `handleSubscriptionActive`. It is read through the shared token parser and is
 * only returned once the signature over it has verified.
 *
 * Every rejection is a fallback, never a failure: the caller drops to
 * `users.email` and then to the checkout email exactly as before.
 */
async function resolveSignedCheckoutLoginEmail(
  userId: string,
  metadata: Record<string, string> | undefined,
  eventTimestamp: number,
  subscriptionId: string,
): Promise<{ email: string; issuedAt: number } | null> {
  const stamped = metadata?.wm_login_email;
  const signature = metadata?.wm_login_email_sig;
  const hasStamped = typeof stamped === "string" && stamped.length > 0;
  const hasSignature = typeof signature === "string" && signature.length > 0;
  // Neither field: an ordinary pre-#6335 checkout session. Silent by design —
  // this is the majority shape until every in-flight session has turned over.
  if (!hasStamped && !hasSignature) return null;
  // Exactly one of the pair. Both halves are stamped together or not at all
  // (checkout.ts), so a half-present pair is tampering or a stamping-side
  // regression — warned in EITHER direction, and reporting only presence,
  // matching the `describeUnresolvedIdentity` convention for Sentry-bound text.
  if (!hasStamped || !hasSignature) {
    console.warn(
      `[subscriptionHelpers] Half-present wm_login_email pair in checkout metadata — ignoring ` +
        `(email=${hasStamped ? "present" : "absent"}, signature=${hasSignature ? "present" : "absent"}, ` +
        `subscriptionId=${subscriptionId})`,
    );
    return null;
  }
  // Fail closed on padding rather than normalizing it away afterwards. The
  // signature covers the exact bytes INCLUDING surrounding whitespace, so
  // trimming post-verification would mean the value we send is not the value we
  // proved authentic. The stamping side always trims before signing
  // (normalizeCheckoutLoginEmail), so no producible token is rejected here —
  // which is exactly why it warns: a padded value is corruption or tampering,
  // and returning silently would make that anomaly invisible.
  if (stamped !== stamped.trim()) {
    console.warn(
      `[subscriptionHelpers] Padded wm_login_email in checkout metadata — ignoring (subscriptionId=${subscriptionId})`,
    );
    return null;
  }
  // Verify the value EXACTLY as stamped; the signature covers those bytes.
  const verdict = await verifyCheckoutLoginEmail(
    userId,
    stamped,
    signature,
    eventTimestamp,
  );
  if (verdict === "expired") {
    // Routine, not anomalous. A `subscription.updated`→active re-delivers the
    // original checkout's metadata for the whole life of the subscription, so
    // every such event past the window lands here by design. Logged at
    // console.log so it cannot dilute the tamper signal below.
    console.log(
      `[subscriptionHelpers] wm_login_email aged out of the checkout window — using the users row (subscriptionId=${subscriptionId})`,
    );
    return null;
  }
  if (verdict !== "valid") {
    // Genuinely did not come from us for this (userId, email). The address
    // itself is deliberately absent: this string reaches Sentry via Convex
    // auto-Sentry, and a login email is exactly the PII the sibling identity
    // diagnostics (describeUnresolvedIdentity) keep out of it.
    console.warn(
      `[subscriptionHelpers] wm_login_email failed signature verification — falling back to the users row (subscriptionId=${subscriptionId})`,
    );
    return null;
  }
  // Safe to read now: the signature over this exact issuedAt has verified.
  const parsed = parseCheckoutLoginEmailToken(signature);
  if (!parsed) return null;
  // Byte-identical to what the signature covers — see the padding guard above.
  return { email: stamped, issuedAt: parsed.issuedAt };
}

/**
 * The Dodo customer a payment payload was charged to, for
 * `paymentEvents.dodoCustomerId`. A pass sale writes no customers row, so this
 * column is the portal guard's only indexed evidence that a pass buyer owns the
 * customer (see requireExclusivePortalCustomer in billing.ts).
 */
export function paymentEventCustomerId(payload: unknown): string | undefined {
  const id = (payload as { customer?: { customer_id?: unknown } } | null | undefined)
    ?.customer?.customer_id;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

function preferExistingCustomerOwner(
  existingCustomerUserId: string | undefined,
  resolvedUserId: string,
): string {
  if (
    existingCustomerUserId !== undefined &&
    ANON_ID_V4_REGEX.test(resolvedUserId) &&
    !ANON_ID_V4_REGEX.test(existingCustomerUserId)
  ) {
    return existingCustomerUserId;
  }
  return resolvedUserId;
}

/**
 * Handles `subscription.active` -- a new subscription has been activated.
 *
 * Creates or updates the subscription record and upserts entitlements.
 */
export async function handleSubscriptionActive(
  ctx: MutationCtx,
  data: DodoSubscriptionData,
  eventTimestamp: number,
  // Threaded through only for the unattributable path — see the guard below.
  webhookId: string,
  rawPayload: unknown,
  // The event type as DELIVERED. Not always "subscription.active":
  // `handleSubscriptionUpdated` routes an active-status `subscription.updated`
  // here, and recording the envelope we actually received is what lets the
  // replay in `attributeUnattributedPayment` re-dispatch it correctly.
  eventType = "subscription.active",
): Promise<void> {
  if (await retainDeletedSubscriptionEvent(ctx, data, eventTimestamp, eventType)) return;
  if (await billingDeletionForEvent(ctx, data)) return;

  const currentPeriodStart = toEpochMs(data.previous_billing_date, "previous_billing_date", eventTimestamp);
  const currentPeriodEnd = toEpochMs(data.next_billing_date, "next_billing_date", eventTimestamp);

  const existing = await ctx.db
    .query("subscriptions")
    .withIndex("by_dodoSubscriptionId", (q) =>
      q.eq("dodoSubscriptionId", data.subscription_id),
    )
    .unique();

  // Stable first-class projection of the Dodo customer id, used by the
  // Manage Billing portal lookup. `data.customer?.customer_id` is
  // sometimes absent on lifecycle events (renewed / on_hold / cancelled
  // / plan_changed / expired), so we always coalesce with the existing
  // column to preserve a known value across patches that overwrite
  // `rawPayload` blindly.
  const incomingDodoCustomerId =
    typeof data.customer?.customer_id === "string" && data.customer.customer_id.length > 0
      ? data.customer.customer_id
      : undefined;

  if (existing && !isNewerEvent(existing.updatedAt, eventTimestamp)) return;

  // An unknown product keeps an existing row's plan; a new row gets the
  // lowest paid plan (see UNMAPPED_NEW_SUBSCRIPTION_PLAN_KEY).
  const planKey = await resolvePlanKey(
    ctx,
    data.product_id,
    existing?.planKey ?? UNMAPPED_NEW_SUBSCRIPTION_PLAN_KEY,
  );

  const existingCustomer = incomingDodoCustomerId
    ? await ctx.db
        .query("customers")
        .withIndex("by_dodoCustomerId", (q) =>
          q.eq("dodoCustomerId", incomingDodoCustomerId),
        )
        .first()
    : null;
  const resolvedUserId = existing
    ? existing.userId
    : await tryResolveUserId(ctx, incomingDodoCustomerId ?? "", data.metadata);

  if (!resolvedUserId) {
    // The activation of a subscription whose first payment already settled, for
    // a buyer we cannot name — the payment-link case. Previously this threw,
    // which meant a paid customer got nothing and the event died after Dodo's
    // 8 deterministic retries. Capture it for manual attribution instead.
    await recordUnattributedEvent(ctx, {
      webhookId,
      eventType,
      rawPayload,
      data,
      eventTimestamp,
      // Reaching this handler at all means the subscription is active, i.e. its
      // first payment settled — true even when the envelope was
      // `subscription.updated`, which `isChargedEventType` cannot know.
      charged: true,
    });
    // sentry-coverage-ok: recordUnattributedEvent persists the row and emails
    // ops; this console.error is the Sentry signal for the same incident.
    console.error(
      `[subscriptionHelpers] Unattributable "${eventType}" ` +
        describeUnresolvedIdentity(incomingDodoCustomerId ?? "", data.metadata) +
        ` A settled subscription has no owner — recorded for manual attribution.`,
    );
    return;
  }

  // A deleted account's customer mapping is billing evidence, not an owner a
  // new (possibly anonymous) checkout should be folded into.
  const liveCustomerOwner = existingCustomer
    && !existingCustomer.userId.startsWith("deleted:")
    && !(await billingDeletionForUser(ctx, existingCustomer.userId))
    ? existingCustomer.userId
    : undefined;
  const userId = existing
    ? existing.userId
    : preferExistingCustomerOwner(liveCustomerOwner, resolvedUserId);
  // A returning checkout receives a NEW Dodo subscription id, so matching only
  // `existing` would misclassify the user as a first-time subscriber and send
  // the generic welcome + admin alert. Snapshot the user's prior rows before
  // inserting the new one and use the same post-lapse boundary as the UI.
  const priorSubscriptions = existing
    ? [existing]
    : await ctx.db
        .query("subscriptions")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .take(50);
  const hasCurrentAccess = priorSubscriptions.some(
    (subscription) =>
      !isLapsedAt(subscription, eventTimestamp) &&
      isCoveringAt(subscription, eventTimestamp),
  );
  const wasLapsed =
    !hasCurrentAccess &&
    priorSubscriptions.some((subscription) =>
      isLapsedAt(subscription, eventTimestamp),
    );

  // Only the transition into a scheduled cancel opens a confirmation episode.
  // Dodo re-sends the flag on every later update of the subscription.
  const cancelScheduled = data.cancel_at_next_billing_date === true;
  const enteringScheduledCancel =
    cancelScheduled && !(existing !== null && isCancellationScheduled(existing));
  const cancelScheduledAt = enteringScheduledCancel
    ? eventTimestamp
    : cancelScheduled
      ? existing?.cancelScheduledAt
      : undefined;

  let referrerUserId: string | undefined;
  if (existing) {
    await ctx.db.patch(existing._id, {
      userId,
      status: "active",
      dodoProductId: data.product_id,
      planKey,
      currentPeriodStart,
      currentPeriodEnd,
      dodoCustomerId: incomingDodoCustomerId ?? existing.dodoCustomerId,
      rawPayload: data,
      updatedAt: eventTimestamp,
      // A live webhook proves the sub exists and (re)activates it — clear the
      // renewal-reconciliation bookkeeping so a future stale episode starts
      // from a clean slate (esp. the consecutive-404 streak). See
      // payments/billing:reconcileMissedDodoRenewals.
      lastReconcileAttemptAt: undefined,
      reconcileFailureCount: undefined,
      reconcileNotFoundCount: undefined,
      renewalVerificationState: undefined,
      renewalVerificationAttemptAt: undefined,
      // Clear the prior episode stamps too. A reactivated sub that still
      // carried `cancelledAt` read as "already cancelled" to
      // classifyRefundAlert, silencing a genuine full-refund alert after
      // reactivate (#6769). The cancel/on-hold handlers re-anchor these on the
      // next status transition, so wiping them here is safe.
      cancelledAt: undefined,
      onHoldAt: undefined,
      // A recovered hold's grace must not survive into a later cancel, which
      // would end a paying customer's access at the old grace date.
      accessEndsAt: undefined,
      cancelScheduledAt,
    });
    const priceChanged = recurringPriceChanged(existing.rawPayload, data.recurring_pre_tax_amount);
    await clearSettledPlanChangeClaim(ctx, existing.planKey, planKey, existing.dodoSubscriptionId, priceChanged);
    await notifyPlanUpgrade(ctx, existing, planKey, data, eventTimestamp);
  } else {
    await ctx.db.insert("subscriptions", {
      userId,
      dodoSubscriptionId: data.subscription_id,
      dodoProductId: data.product_id,
      planKey,
      status: "active",
      currentPeriodStart,
      currentPeriodEnd,
      dodoCustomerId: incomingDodoCustomerId,
      // MCP paid-funnel (#6716): stamp only on FIRST activation (this insert
      // branch). Replays / renewals skip via the `else` above. The marker is
      // validated by the shared allowlist, never an inline string compare, so
      // checkout's writer and this reader cannot drift apart.
      attributionSource: normalizeCheckoutAttributionSource(data.metadata?.wm_attribution),
      rawPayload: data,
      updatedAt: eventTimestamp,
      cancelScheduledAt,
    });

    // Referral attribution on conversion (Phase 9 / Todo #223).
    // When a /pro?ref=<code> visitor checks out, Dodo carries the
    // code through as metadata.affonso_referral (see
    // convex/payments/checkout.ts). On the FIRST activation of their
    // subscription we look up the code in userReferralCodes and
    // insert a userReferralCredits row crediting the sharer. The
    // `else` branch guards against double-crediting on webhook
    // replays — existing subscription rows skip this path.
    //
    // `affonso_referral` is the Dodo ↔ Affonso vendor contract key —
    // DO NOT RENAME here or on the write side in checkout.ts. A
    // rename desyncs writer/reader and silently breaks every
    // conversion-path credit.
    const referralCode = data.metadata?.affonso_referral;
    if (typeof referralCode === "string" && referralCode.length > 0) {
      const referrer = await ctx.db
        .query("userReferralCodes")
        .withIndex("by_code", (q) => q.eq("code", referralCode))
        .first();
      // Fence the REFERRER, not just the event's subscriber. `userReferralCredits`
      // is keyed on referrerUserId and is swept by the deletion cascade, so a
      // conversion landing mid-deletion would otherwise re-create a personal row
      // for an account being erased. `registerInterest.ts` already guards the
      // identical insert on the waitlist path; this is the same rule.
      if (referrer && !(await isAccountDeleting(ctx, referrer.userId))) {
        referrerUserId = referrer.userId;
        const refereeEmail = (data.customer?.email ?? "").trim().toLowerCase();
        if (refereeEmail) {
          const existingCredit = await ctx.db
            .query("userReferralCredits")
            .withIndex("by_referrer_email", (q) =>
              q.eq("referrerUserId", referrer.userId).eq("refereeEmail", refereeEmail),
            )
            .first();
          if (!existingCredit) {
            await ctx.db.insert("userReferralCredits", {
              referrerUserId: referrer.userId,
              refereeEmail,
              createdAt: eventTimestamp,
            });
          }
        }
      }
    }
  }

  if (existing && !isBusinessPlan(planKey)) {
    await revokeBusinessProGrantsForSubscription(ctx, existing.dodoSubscriptionId, eventTimestamp);
  } else if (isBusinessPlan(planKey)) {
    await recomputeAcceptedBusinessInvitees(ctx, data.subscription_id, Date.now());
  }

  // Recompute from ALL subs on this userId — the event's sub may be a
  // duplicate or lower-tier than another active sub (multi-active-sub guard).
  await recomputeEntitlementFromAllSubs(ctx, userId, eventTimestamp);

  if (enteringScheduledCancel && currentPeriodEnd > eventTimestamp && process.env.RESEND_API_KEY) {
    await ctx.scheduler.runAfter(
      0,
      internal.payments.subscriptionEmails.sendDunningEmail,
      {
        dodoSubscriptionId: data.subscription_id,
        step: "cancellation_confirm",
        episodeAt: eventTimestamp,
      },
    );
  }

  // Upsert customer record so portal session creation can find dodoCustomerId
  const email = data.customer?.email ?? "";
  const normalizedEmail = email.trim().toLowerCase();

  if (incomingDodoCustomerId) {
    if (existingCustomer) {
      // Deleted accounts: the row must keep its tombstoned owner. Dodo
      // contact data is retained as billing evidence; never revive the
      // deletion with the live userId from a late webhook.
      if (userId.startsWith("deleted:")) {
        return;
      }
      // The reverse case: a live account reusing a deleted account's Dodo
      // customer id. Keep the tombstoned mapping as the deletion's billing
      // evidence; the new subscription row carries the customer id itself.
      const keepDeletedOwner = existingCustomer.userId !== userId
        && await billingDeletionForUser(ctx, existingCustomer.userId) != null;
      // A different signed-in account already owns this Dodo customer. The
      // checkout email is editable and Dodo reuses one customer per email, so
      // a buyer who typed someone else's address lands on that person's
      // customer. Keep the mapping with its owner; the new subscription row
      // still records the customer id, so the portal guard refuses it to both
      // accounts instead of handing the owner's invoices to the buyer.
      const keepOtherLiveOwner = existingCustomer.userId !== userId
        && liveCustomerOwner === existingCustomer.userId
        && !ANON_ID_V4_REGEX.test(existingCustomer.userId);
      if (keepOtherLiveOwner) {
        // sentry-coverage-ok: support signal, not a defect. Both accounts now
        // get SHARED_CUSTOMER from Manage Billing until support untangles it.
        console.warn(
          `[subscriptionHelpers] subscription ${data.subscription_id} reuses Dodo customer ` +
            `${incomingDodoCustomerId} already owned by another account; kept the existing owner.`,
        );
      }
      // Skip the rewrite when nothing changes. Dodo delivers related events
      // for one purchase in a burst (subscription.active + payment.succeeded
      // + subscription.updated within milliseconds), and re-patching the same
      // customers row with identical values was pure OCC-conflict fuel —
      // Convex Insights recorded these as processWebhookEvent write conflicts
      // on `customers`. Safe to skip: no consumer reads customers.updatedAt
      // (verified repo-wide, 2026-08-13); it's a bookkeeping stamp only.
      const customerUnchanged =
        existingCustomer.userId === userId &&
        existingCustomer.email === email &&
        existingCustomer.normalizedEmail === normalizedEmail;
      if (!customerUnchanged && !keepDeletedOwner && !keepOtherLiveOwner) {
        await ctx.db.patch(existingCustomer._id, {
          userId,
          email,
          normalizedEmail,
          updatedAt: eventTimestamp,
        });
      }
    } else {
      await ctx.db.insert("customers", {
        userId,
        dodoCustomerId: incomingDodoCustomerId,
        email,
        normalizedEmail,
        createdAt: eventTimestamp,
        updatedAt: eventTimestamp,
      });
    }
  }

  // #6330: customer lifecycle emails target the account's LOGIN email, not
  // the address typed into Dodo checkout. The two can be different aliases of
  // the same person, and a "your subscription is active — sign in" email
  // addressed to the checkout alias steers the buyer into "account not known"
  // at the login screen. The customers row above deliberately keeps the
  // checkout email — it mirrors Dodo's record for portal lookups.
  //
  // #6335: two sources can hold the account's login email, and NEITHER is
  // reliably the fresher one — so pick by which was last confirmed against
  // Clerk rather than by a fixed precedence.
  //
  //   - The stamped value was the login email at `issuedAt` (checkout time).
  //   - The `users` row's address was last refreshed at `lastSeenAt`:
  //     `users:ensureRecord` rewrites `email` and stamps `lastSeenAt` in the
  //     same patch (convex/users.ts), so that timestamp dates the address.
  //
  // The original bug is the row being stale: it is only rewritten once per page
  // load per userId (`src/services/convex-client.ts` short-circuits on a
  // module-level `lastEnsuredUserId`), so an email change made in a long-lived
  // tab leaves it pointing at the abandoned address. But the inverse is just as
  // real — change the email AFTER checking out, then load a page before the
  // activation webhook arrives, and the STAMP is the stale one. Comparing the
  // two clocks is correct in both directions; a fixed "stamp wins" rule is only
  // correct in one.
  //
  // Falls through to the checkout email when neither source yields an address
  // (pre-#6335 sessions, phone-only signups, accounts predating the users row).
  const { loginEmail, userRow } = await freshestLoginEmail(
    ctx,
    userId,
    data.metadata,
    eventTimestamp,
    data.subscription_id,
  );
  const recipientEmail = loginEmail.length > 0 ? loginEmail : email.trim();
  const checkoutEmailDiffers =
    loginEmail.length > 0 &&
    normalizedEmail.length > 0 &&
    normalizedEmail !== loginEmail.toLowerCase();

  // Schedule the appropriate customer email (non-blocking). Only a proven
  // post-lapse return receives the customer-only welcome-back confirmation.
  // Pre-lapse recovery and already-active replay/update paths remain silent.
  if (!recipientEmail) {
    console.warn(
      `[subscriptionHelpers] subscription.active: no resolvable recipient email — skipping welcome email (subscriptionId=${data.subscription_id})`,
    );
  } else if (wasLapsed) {
    if (process.env.RESEND_API_KEY) {
      await ctx.scheduler.runAfter(
        0,
        internal.payments.subscriptionEmails.sendReactivationEmail,
        {
          userId,
          userEmail: recipientEmail,
          planKey,
          subscriptionId: data.subscription_id,
          eventAt: eventTimestamp,
          checkoutEmail: checkoutEmailDiffers ? email.trim() : undefined,
        },
      );
      // A return is still a paid conversion: admin gets the same alert as a
      // first purchase, marked with when the earlier access ended.
      const returningAfter = Math.max(
        ...priorSubscriptions
          .filter((subscription) => isLapsedAt(subscription, eventTimestamp))
          .map((subscription) => previousAccessEnd(subscription)),
      );
      const referrerRow = referrerUserId
        ? await ctx.db
            .query("users")
            .withIndex("by_userId", (q) => q.eq("userId", referrerUserId))
            .first()
        : null;
      await ctx.scheduler.runAfter(
        0,
        internal.payments.subscriptionEmails.sendReturningSubscriberAdminAlert,
        {
          userEmail: recipientEmail,
          planKey,
          userId,
          recurringPreTaxAmount: data.recurring_pre_tax_amount,
          currency: data.currency,
          taxInclusive: data.tax_inclusive,
          discountId: data.discount_id ?? undefined,
          subscriptionId: data.subscription_id,
          eventAt: eventTimestamp,
          checkoutEmail: checkoutEmailDiffers ? email.trim() : undefined,
          conversion: buildConversionContext({
            metadata: data.metadata,
            billingCountry: data.billing?.country,
            purchasedAt: eventTimestamp,
            referrerEmail: referrerRow?.email,
            accountFirstSeenAt: userRow?.firstSeenAt,
          }),
          returningAfter: Number.isFinite(returningAfter) ? returningAfter : undefined,
        },
      );
      console.log(`[subscriptionHelpers] subscription.active: scheduled reactivation email and admin alert (subscriptionId=${data.subscription_id})`);
    } else {
      console.warn(
        `[subscriptionHelpers] subscription.active: RESEND_API_KEY not set — skipping reactivation email (subscriptionId=${data.subscription_id})`,
      );
    }
  } else if (existing) {
    console.log(`[subscriptionHelpers] subscription.active: existing non-lapsed subscription — skipping email (subscriptionId=${data.subscription_id})`);
  } else if (process.env.RESEND_API_KEY) {
    const referrerRow = referrerUserId
      ? await ctx.db
          .query("users")
          .withIndex("by_userId", (q) => q.eq("userId", referrerUserId))
          .first()
      : null;

    // Snapshot whether this user already held an active paid-through
    // subscription on any of their corporate domains BEFORE a later checkout
    // can land while the email action is queued. Keeps rapid back-to-back
    // checkouts by a new corporate user from suppressing the first expansion
    // alert while still suppressing their repeat purchase.
    const candidateCorpDomains = new Set<string>();
    for (const addr of [recipientEmail, checkoutEmailDiffers ? email.trim() : undefined]) {
      const domain = extractCorporateEmailDomain(addr);
      if (domain) candidateCorpDomains.add(domain);
    }
    const priorCorporateDomains: string[] = [];
    if (candidateCorpDomains.size > 0) {
      const ownSubs = await ctx.db
        .query("subscriptions")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .collect();
      const loginDomain = extractCorporateEmailDomain(userRow?.normalizedEmail ?? userRow?.email);
      const matched = new Set<string>();
      for (const sub of ownSubs) {
        if (sub.dodoSubscriptionId === data.subscription_id) continue;
        if (sub.status !== "active" || sub.currentPeriodEnd <= eventTimestamp) continue;
        if (loginDomain && candidateCorpDomains.has(loginDomain)) {
          matched.add(loginDomain);
        }
        const priorBilling = await resolveBillingRecipient(ctx, sub);
        const priorBillingDomain = extractCorporateEmailDomain(priorBilling);
        if (priorBillingDomain && candidateCorpDomains.has(priorBillingDomain)) {
          matched.add(priorBillingDomain);
        }
      }
      priorCorporateDomains.push(...matched);
    }

    await ctx.scheduler.runAfter(
      0,
      internal.payments.subscriptionEmails.sendSubscriptionEmails,
      {
        userEmail: recipientEmail,
        planKey,
        userId,
        recurringPreTaxAmount: data.recurring_pre_tax_amount,
        currency: data.currency,
        taxInclusive: data.tax_inclusive,
        discountId: data.discount_id ?? undefined,
        // Lets the admin alert find this purchase's payment.succeeded row:
        // the charge (e.g. $144 with BLACKFRIDAY) is not on this event.
        subscriptionId: data.subscription_id,
        eventAt: eventTimestamp,
        // Present only when the buyer typed a different address at checkout:
        // triggers the sign-in line in the welcome, a pointer email to the
        // checkout inbox, and the Billing Email row in the admin alert.
        checkoutEmail: checkoutEmailDiffers ? email.trim() : undefined,
        priorCorporateDomains,
        conversion: buildConversionContext({
          metadata: data.metadata,
          billingCountry: data.billing?.country,
          purchasedAt: eventTimestamp,
          referrerEmail: referrerRow?.email,
          accountFirstSeenAt: userRow?.firstSeenAt,
        }),
      },
    );
  }
}

const COUNTRY_CODE = /^[A-Z]{2}$/;
const MAX_REFERRAL_CODE_LENGTH = 64;

/**
 * The admin email's conversion record for a first activation. Dodo metadata is
 * buyer-influenced, so each value is re-validated here. The values are only
 * read for display: acquisition never feeds `affonso_referral` or
 * `wm_attribution`.
 */
export function buildConversionContext(input: {
  metadata: Record<string, string> | undefined;
  billingCountry: unknown;
  purchasedAt: number;
  referrerEmail?: string;
  accountFirstSeenAt?: number;
}): ConversionContext {
  const referral = input.metadata?.affonso_referral;
  const referralCode = typeof referral === "string" && referral.trim()
    ? referral.trim().slice(0, MAX_REFERRAL_CODE_LENGTH)
    : undefined;
  const country = typeof input.billingCountry === "string" ? input.billingCountry.trim().toUpperCase() : "";
  const mcpAttribution = normalizeCheckoutAttributionSource(input.metadata?.wm_attribution);
  const fromMcpUpgrade = mcpAttribution === MCP_UPGRADE_WEB_ATTRIBUTION_SOURCE;
  return {
    purchasedAt: input.purchasedAt,
    acquisition: acquisitionFromCheckoutMetadata(input.metadata) ?? undefined,
    mcpAttribution,
    mcpClientSource: fromMcpUpgrade
      ? normalizeAgentClientSource(input.metadata?.wm_mcp_client)
      : undefined,
    mcpClientName: fromMcpUpgrade
      ? normalizeMcpClientName(input.metadata?.wm_mcp_client_name) ?? undefined
      : undefined,
    mcpConnectedClientSource: fromMcpUpgrade
      ? normalizeAgentClientSource(input.metadata?.wm_mcp_connected_client)
      : undefined,
    mcpConnectedClientName: fromMcpUpgrade
      ? normalizeMcpClientName(input.metadata?.wm_mcp_connected_client_name) ?? undefined
      : undefined,
    referralCode,
    referrerEmail: referralCode ? input.referrerEmail?.trim() || undefined : undefined,
    billingCountry: COUNTRY_CODE.test(country) ? country : undefined,
    accountFirstSeenAt: input.accountFirstSeenAt,
  };
}

export async function recomputeAcceptedBusinessInvitees(
  ctx: MutationCtx,
  subscriptionId: string,
  observedAt: number,
): Promise<void> {
  const grants = await ctx.db.query("businessProGrants")
    .withIndex("by_businessSubscriptionId", (q) => q.eq("businessSubscriptionId", subscriptionId))
    .collect();
  for (const grant of grants) {
    if (grant.status === "accepted" && grant.inviteeUserId) {
      await recomputeEntitlementFromAllSubs(ctx, grant.inviteeUserId, observedAt);
    }
  }
}

/**
 * Handles `subscription.renewed` -- a recurring payment succeeded and the
 * subscription period has been extended.
 */
export async function handleSubscriptionRenewed(
  ctx: MutationCtx,
  data: DodoSubscriptionData,
  eventTimestamp: number,
): Promise<void> {
  if (await retainDeletedSubscriptionEvent(ctx, data, eventTimestamp, "subscription.renewed")) return;
  const existing = await ctx.db
    .query("subscriptions")
    .withIndex("by_dodoSubscriptionId", (q) =>
      q.eq("dodoSubscriptionId", data.subscription_id),
    )
    .unique();

  if (!existing) {
    console.warn(
      `[subscriptionHelpers] Renewal for unknown subscription ${data.subscription_id} -- skipping`,
    );
    return;
  }

  if (!isNewerEvent(existing.updatedAt, eventTimestamp)) return;

  const currentPeriodStart = toEpochMs(data.previous_billing_date, "previous_billing_date", eventTimestamp);
  const currentPeriodEnd = toEpochMs(data.next_billing_date, "next_billing_date", eventTimestamp);

  await ctx.db.patch(existing._id, {
    status: "active",
    currentPeriodStart,
    currentPeriodEnd,
    dodoCustomerId: mergeDodoCustomerId(data, existing),
    rawPayload: data,
    updatedAt: eventTimestamp,
    // A paid renewal ends any failed-renewal grace (see accessEndAt).
    accessEndsAt: undefined,
    // Renewal proves the sub exists — clear renewal-reconciliation bookkeeping
    // so a future stale episode starts from a clean slate (esp. the
    // consecutive-404 streak). See payments/billing:reconcileMissedDodoRenewals.
    lastReconcileAttemptAt: undefined,
    reconcileFailureCount: undefined,
    reconcileNotFoundCount: undefined,
    renewalVerificationState: undefined,
    renewalVerificationAttemptAt: undefined,
  });

  // Recompute from ALL subs — a renewal on a lower-tier sub must NOT
  // clobber a higher-tier active sub on the same userId.
  await recomputeEntitlementFromAllSubs(ctx, existing.userId, eventTimestamp);
  if (isBusinessPlan(existing.planKey)) {
    await recomputeAcceptedBusinessInvitees(ctx, existing.dodoSubscriptionId, Date.now());
  }
}

/**
 * Handles `subscription.on_hold` -- payment failed, subscription paused.
 *
 * A failed renewal keeps paid access for `ON_HOLD_ACCESS_GRACE_MS` after the
 * hold (stamped as `accessEndsAt`); a hold during a paid period keeps access to
 * `currentPeriodEnd`. Either way the subscription still blocks a second
 * checkout while Dodo retries the card.
 */
export async function handleSubscriptionOnHold(
  ctx: MutationCtx,
  data: DodoSubscriptionData,
  eventTimestamp: number,
): Promise<void> {
  if (await retainDeletedSubscriptionEvent(ctx, data, eventTimestamp, "subscription.on_hold")) return;
  const existing = await ctx.db
    .query("subscriptions")
    .withIndex("by_dodoSubscriptionId", (q) =>
      q.eq("dodoSubscriptionId", data.subscription_id),
    )
    .unique();

  if (!existing) {
    console.warn(
      `[subscriptionHelpers] on_hold for unknown subscription ${data.subscription_id} -- skipping`,
    );
    return;
  }

  const enteringHold = existing.status !== "on_hold";
  // A hold wins a timestamp tie with the active event before it: a renewal's
  // charge fails after the period moves. The active and renewed handlers stay
  // strict, so a same-timestamp active event cannot undo the hold, and a
  // cancelled or expired row keeps its terminal status.
  const tiedHoldEntry = existing.status === "active" && eventTimestamp === existing.updatedAt;
  if (!isNewerEvent(existing.updatedAt, eventTimestamp) && !tiedHoldEntry) return;

  // Episode anchor (#4932): only the transition INTO on_hold opens a new
  // dunning episode. Repeated on_hold webhooks (Dodo payment-retry failures,
  // replays) keep the original anchor so the day-3/day-7 clock doesn't reset
  // and the day-0 email isn't re-sent. For pre-#4932 rows already on_hold
  // with no onHoldAt, the fallback MUST be the pre-patch updatedAt — that is
  // exactly what runDunningScan uses as their episode key, so the ledger
  // dedup stays consistent. Falling back to eventTimestamp would move the
  // anchor on every repeat webhook and re-open the finished sequence
  // (duplicate day-3/day-7 sends — PR #4935 review finding 1).
  const onHoldAt = enteringHold ? eventTimestamp : (existing.onHoldAt ?? existing.updatedAt);
  // The payload is a full snapshot and names the period that failed to bill.
  // The event that moved the row to that period can be processed after this
  // one and then be dropped as older, so the stored period may still be the
  // paid one.
  const currentPeriodStart = payloadEpochMs(data.previous_billing_date) ?? existing.currentPeriodStart;
  const currentPeriodEnd = payloadEpochMs(data.next_billing_date) ?? existing.currentPeriodEnd;
  // The access grace is decided on the transition into the hold, and again
  // only when the period start moves. A repeat on_hold for the same period
  // (each failed retry) cannot extend or reset it.
  let accessEndsAt = existing.accessEndsAt;
  if (enteringHold || currentPeriodStart !== existing.currentPeriodStart) {
    accessEndsAt = await failedRenewalAccessEndsAt(ctx, existing, currentPeriodStart, onHoldAt);
  } else if (
    accessEndsAt === undefined &&
    currentPeriodEnd > existing.currentPeriodEnd &&
    (await failedRenewalAccessEndsAt(ctx, existing, currentPeriodStart, onHoldAt)) !== undefined
  ) {
    // An unpaid hold from before stamping keeps the end it already had; a
    // later next_billing_date must not lengthen access to an unpaid period.
    accessEndsAt = existing.currentPeriodEnd;
  }

  await ctx.db.patch(existing._id, {
    status: "on_hold",
    onHoldAt,
    accessEndsAt,
    currentPeriodStart,
    currentPeriodEnd,
    dodoCustomerId: mergeDodoCustomerId(data, existing),
    // Dunning starts here. Keep the stored recipient when the hold omits the
    // customer: a buyer whose checkout landed on another account's Dodo
    // customer has no customers row of its own to fall back on.
    rawPayload: mergeRawPayloadCustomer(data, existing.rawPayload),
    updatedAt: eventTimestamp,
  });

  console.warn(
    `[subscriptionHelpers] Subscription ${data.subscription_id} on hold -- payment failure`,
  );

  // Provider time orders and records this subscription event, but present
  // coverage must use processing time. A delayed historical hold can arrive
  // after its paid-through boundary; recomputing at eventTimestamp would let
  // that expired higher-tier row displace a subscription that covers now.
  await recomputeEntitlementFromAllSubs(ctx, existing.userId, Date.now());
  // The renewal that preceded this hold pushed accepted invitees' validUntil to
  // the unpaid period end; re-bound them to the owner's access grace.
  if (isBusinessPlan(existing.planKey)) {
    await recomputeAcceptedBusinessInvitees(ctx, existing.dodoSubscriptionId, Date.now());
  }

  // Day-0 dunning email (#4932), same non-blocking scheduler pattern as the
  // welcome email. A short delay lets a sibling `payment.failed` webhook that
  // arrives just after `subscription.on_hold` land in `paymentEvents` first so
  // day-0 can distinguish hard declines from retryable ones. The action
  // re-validates live state (still on_hold, same episode, not suppressed, not
  // already sent) before sending, so scheduling here is safe even if a
  // recovery webhook lands in between.
  if (enteringHold && process.env.RESEND_API_KEY) {
    await ctx.scheduler.runAfter(
      DUNNING_DAY0_WEBHOOK_DELAY_MS,
      internal.payments.subscriptionEmails.sendDunningEmail,
      {
        dodoSubscriptionId: data.subscription_id,
        step: "dunning_day0",
        episodeAt: onHoldAt,
      },
    );
  }
}

/**
 * Revokes every accepted Business Pro grant tied to a non-covering Business
 * subscription and recomputes each affected invitee. Pending grants are also
 * revoked so they cannot be accepted against a lapsed Business. Idempotent —
 * already-revoked/expired rows are skipped.
 *
 * Exported for `payments/billing:endSubscriptionCoverageNow`, which ends
 * coverage from an ops action rather than a webhook and needs the identical
 * grant-walk in its own transaction.
 */
export async function revokeBusinessProGrantsForSubscription(
  ctx: MutationCtx,
  dodoSubscriptionId: string,
  eventTimestamp: number,
): Promise<{ checked: number; revoked: number; failed: number }> {
  const grants = await ctx.db
    .query("businessProGrants")
    .withIndex("by_businessSubscriptionId", (q) =>
      q.eq("businessSubscriptionId", dodoSubscriptionId),
    )
    .collect();

  let checked = 0;
  let revoked = 0;
  let failed = 0;
  for (const grant of grants) {
    if (grant.status !== "accepted" && grant.status !== "pending") continue;
    checked += 1;
    // Per-invitee error isolation: this whole handler runs inside ONE atomic
    // Convex mutation transaction (shared with the caller's own subscription-
    // status patch). An unguarded throw here would roll back every grant
    // revocation already applied earlier in this loop AND the caller's own
    // state transition. Catch, log, and keep going so one bad invitee record
    // can't wedge revocation for the rest of the batch.
    try {
      await ctx.db.patch(grant._id, { status: "revoked" });
      revoked += 1;
      if (grant.inviteeUserId) {
        await recomputeEntitlementFromAllSubs(ctx, grant.inviteeUserId, eventTimestamp);
        // Notify the revoked invitee that their team access ended.
        if (process.env.RESEND_API_KEY) {
          await ctx.scheduler.runAfter(
            0,
            internal.payments.businessSeats.sendTeamAccessEndedEmail,
            { inviteeEmail: grant.inviteeEmail, grantId: String(grant._id) },
          );
        }
      }
    } catch (err) {
      failed += 1;
      // sentry-coverage-ok: structured console.error is forwarded by Convex
      // auto-Sentry so on-call sees the failed invitee immediately. We do
      // NOT re-throw — this handler runs inside the caller's own webhook
      // mutation transaction, and re-throwing would roll back every
      // revocation already applied earlier in this loop plus the caller's
      // own subscription-status patch (the exact bug this catch exists to
      // prevent — see the function's own doc comment above).
      console.error(
        `[subscriptionHelpers] revokeBusinessProGrantsForSubscription: failed to fully process grant ${grant._id} (invitee ${grant.inviteeUserId ?? "unaccepted"}) — grant is revoked, continuing with remaining grants`,
        err,
      );
    }
  }
  return { checked, revoked, failed };
}

/**
 * Handles `subscription.cancelled` -- user cancelled or admin cancelled.
 *
 * Entitlements remain valid until `currentPeriodEnd` (no immediate revocation).
 */
export async function handleSubscriptionCancelled(
  ctx: MutationCtx,
  data: DodoSubscriptionData,
  eventTimestamp: number,
): Promise<void> {
  if (await retainDeletedSubscriptionEvent(ctx, data, eventTimestamp, "subscription.cancelled")) return;
  const existing = await ctx.db
    .query("subscriptions")
    .withIndex("by_dodoSubscriptionId", (q) =>
      q.eq("dodoSubscriptionId", data.subscription_id),
    )
    .unique();

  if (!existing) {
    console.warn(
      `[subscriptionHelpers] Cancellation for unknown subscription ${data.subscription_id} -- skipping`,
    );
    return;
  }

  if (!isNewerEvent(existing.updatedAt, eventTimestamp)) return;

  // Episode anchor (#4932, PR #4935 review round 4): only the transition
  // INTO cancelled opens a new cancellation episode. Repeat cancellation-
  // flavored events (`subscription.updated` with status="cancelled" routes
  // here too, often WITHOUT a stable cancelled_at) must not move the
  // anchor — the winback ledger is keyed on it, so a moved anchor reopens
  // the one-shot winback and emails the same cancellation twice. A real
  // new episode (cancelled → active → cancelled) passes through a
  // non-cancelled status first, so enteringCancelled correctly re-anchors.
  const enteringCancelled = existing.status !== "cancelled";
  // A cancel that was scheduled through the portal already opened its
  // confirmation episode. Reusing that anchor makes the ledger dedupe the
  // confirmation below and in the daily retry scan.
  const scheduledCancelAt = isCancellationScheduled(existing)
    ? existing.cancelScheduledAt
    : undefined;
  const eventCancelledAt = scheduledCancelAt ?? (data.cancelled_at
    ? toEpochMs(data.cancelled_at, "cancelled_at", eventTimestamp)
    : eventTimestamp);
  const cancelledAt = enteringCancelled
    ? eventCancelledAt
    : (existing.cancelledAt ?? eventCancelledAt);

  // Prefer a payload `next_billing_date` when it is newer than the stored
  // period end. A missed `subscription.renewed` leaves currentPeriodEnd stale;
  // once this row is cancelled, the active-only reconciliation path cannot
  // repair it, so this is the last chance to persist the paid-through date
  // for coverage, confirmation copy, and grant expiry. An older or absent
  // payload date keeps the stored value — never shrink coverage here.
  const payloadPeriodEnd =
    data.next_billing_date == null
      ? undefined
      : toEpochMs(data.next_billing_date, "next_billing_date", eventTimestamp);
  const currentPeriodEnd =
    payloadPeriodEnd !== undefined && payloadPeriodEnd > existing.currentPeriodEnd
      ? payloadPeriodEnd
      : existing.currentPeriodEnd;

  await ctx.db.patch(existing._id, {
    status: "cancelled",
    cancelledAt,
    currentPeriodEnd,
    dodoCustomerId: mergeDodoCustomerId(data, existing),
    rawPayload: mergeRawPayloadCustomer(data, existing.rawPayload),
    updatedAt: eventTimestamp,
  });

  // Cancellation confirmation (#7314), same non-blocking scheduler pattern as
  // the day-0 dunning email. Only on the transition INTO cancelled (repeat
  // cancellation-flavoured events must not re-send) and only while the sub is
  // still paid through — the copy promises access continues to a date, so an
  // already-lapsed row must stay silent.
  //
  // Coverage is evaluated against the POST-patch shape (`status: "cancelled"`
  // plus the effective currentPeriodEnd) rather than `existing`, whose status
  // is still active/on_hold here: `isCoveringAt(existing, ...)` would answer
  // true for a lapsed on_hold row purely on its status and email a subscriber
  // that their access continues until a date that has already passed. A
  // cancel during a failed-renewal hold keeps the hold's `accessEndsAt`, so a
  // cancel after the grace is silent too.
  const cancelledCoverage = {
    status: "cancelled" as const,
    currentPeriodEnd,
    accessEndsAt: existing.accessEndsAt,
  };
  const stillPaidThrough = hasAccessAt(cancelledCoverage, eventTimestamp);
  if (enteringCancelled && stillPaidThrough && process.env.RESEND_API_KEY) {
    await ctx.scheduler.runAfter(
      0,
      internal.payments.subscriptionEmails.sendDunningEmail,
      {
        dodoSubscriptionId: data.subscription_id,
        step: "cancellation_confirm",
        episodeAt: cancelledAt,
      },
    );
  }

  // Business Pro grants follow the owner: revoke immediately once paid access
  // has ended (including a cancel after a failed renewal's access grace).
  // Otherwise schedule revocation at the access end boundary so grants die with
  // access, not weeks later at an unpaid period end.
  if (isBusinessPlan(existing.planKey)) {
    if (!hasAccessAt(cancelledCoverage, eventTimestamp)) {
      await revokeBusinessProGrantsForSubscription(ctx, existing.dodoSubscriptionId, eventTimestamp);
    } else {
      await ctx.scheduler.runAfter(
        Math.max(0, accessEndAt(cancelledCoverage) - eventTimestamp),
        internal.payments.subscriptionHelpers.revokeBusinessProGrantsIfNotCovering,
        { dodoSubscriptionId: existing.dodoSubscriptionId },
      );
    }
  }

  // No immediate revocation: a paid-through cancelled row still covers until
  // currentPeriodEnd. Recomputing lets a cancellation that lands at or after
  // that date hand the row to another subscription that still covers the user
  // (SM-097) instead of leaving it to lapse to free.
  await recomputeEntitlementFromAllSubs(ctx, existing.userId, eventTimestamp);
}

/**
 * What the subscription cost on its stored plan. `subscription.renewed` can
 * land first and replace `rawPayload` with the upgraded product while
 * `planKey` and `dodoProductId` still name the old plan, so the payload's
 * price counts only when its product matches. Otherwise the catalog list price
 * stands in, flagged so the email says so.
 */
function previousPrice(previous: Doc<"subscriptions">): {
  oldAmount?: number;
  oldCurrency?: string;
  oldIsListPrice?: boolean;
} {
  const raw = previous.rawPayload as { product_id?: unknown; recurring_pre_tax_amount?: unknown; currency?: unknown } | null;
  if (raw?.product_id === previous.dodoProductId && typeof raw.recurring_pre_tax_amount === "number") {
    return {
      oldAmount: raw.recurring_pre_tax_amount,
      oldCurrency: typeof raw.currency === "string" ? raw.currency : undefined,
    };
  }
  const listPrice = PRODUCT_CATALOG[previous.planKey]?.priceCents;
  return typeof listPrice === "number" ? { oldAmount: listPrice, oldCurrency: "USD", oldIsListPrice: true } : {};
}

/**
 * Tell the admin about an upgrade. Callers pass the plan stored BEFORE their
 * patch, so whichever of `plan_changed` and an active `subscription.updated`
 * applies the new product first announces it, and the other (or a replay)
 * sees no change.
 */
async function notifyPlanUpgrade(
  ctx: MutationCtx,
  previous: Doc<"subscriptions">,
  toPlanKey: string,
  data: DodoSubscriptionData,
  eventTimestamp: number,
): Promise<void> {
  if (classifyPlanChange(previous.planKey, toPlanKey) !== "upgrade" || !process.env.RESEND_API_KEY) return;
  const userEmail = data.customer?.email?.trim() || await resolveBillingRecipient(ctx, previous);
  await ctx.scheduler.runAfter(0, internal.payments.subscriptionEmails.sendPlanUpgradeAdminEmail, {
    userId: previous.userId,
    userEmail: userEmail || undefined,
    fromPlanKey: previous.planKey,
    toPlanKey,
    ...previousPrice(previous),
    newAmount: data.recurring_pre_tax_amount,
    newCurrency: data.currency,
    // A promotion's code (e.g. the Pro Yearly switch) discounts the first
    // period only; the email then names the list renewal beside it. With more
    // cycles left the next renewal is still discounted, so no list-price claim.
    newDiscounted: Boolean(data.discount_id) && data.discount_cycles_remaining === 1,
    // The switch charge (prorated, with any code applied) is only on the
    // payment.succeeded that follows; the email job looks it up.
    subscriptionId: data.subscription_id,
    eventAt: eventTimestamp,
  });
}

/**
 * Clears the short-lived upgrade claim once a webhook moves the subscription
 * row to a new plan, or settles a same-product repricing whose recurring price
 * changed. Same-plan, same-price replays leave any live claim untouched so a
 * duplicate delivery cannot clear a subsequent switch's claim.
 */
async function clearSettledPlanChangeClaim(
  ctx: MutationCtx,
  previousPlanKey: string,
  newPlanKey: string,
  dodoSubscriptionId: string,
  samePlanPriceChanged = false,
): Promise<void> {
  if (previousPlanKey === newPlanKey && !samePlanPriceChanged) return;
  const upgradeClaim = await ctx.db
    .query("proBusinessUpgradeClaims")
    .withIndex("by_dodoSubscriptionId", (q) => q.eq("dodoSubscriptionId", dodoSubscriptionId))
    .first();
  if (upgradeClaim) {
    await ctx.db.delete(upgradeClaim._id);
  }
}

function recurringPriceChanged(existingRawPayload: unknown, incomingAmount: unknown): boolean {
  const prev = (existingRawPayload as { recurring_pre_tax_amount?: unknown } | null | undefined)?.recurring_pre_tax_amount;
  return typeof prev === "number" && typeof incomingAmount === "number" && prev !== incomingAmount;
}

/**
 * Handles `subscription.plan_changed` -- upgrade or downgrade.
 *
 * Updates subscription plan and recomputes entitlements with new features.
 */
export async function handleSubscriptionPlanChanged(
  ctx: MutationCtx,
  data: DodoSubscriptionData,
  eventTimestamp: number,
): Promise<void> {
  if (await retainDeletedSubscriptionEvent(ctx, data, eventTimestamp, "subscription.plan_changed")) return;
  const existing = await ctx.db
    .query("subscriptions")
    .withIndex("by_dodoSubscriptionId", (q) =>
      q.eq("dodoSubscriptionId", data.subscription_id),
    )
    .unique();

  if (!existing) {
    console.warn(
      `[subscriptionHelpers] Plan change for unknown subscription ${data.subscription_id} -- skipping`,
    );
    return;
  }

  // Dodo stamps every event of one change with the same timestamp, and
  // `renewed` can land first without reading product_id (#8733). A plan change
  // re-applies the same snapshot, so an equal timestamp is not stale.
  if (eventTimestamp < existing.updatedAt) return;

  const newPlanKey = await resolvePlanKey(ctx, data.product_id, existing.planKey);
  const leftBusinessPlan = isBusinessPlan(existing.planKey) && !isBusinessPlan(newPlanKey);

  await ctx.db.patch(existing._id, {
    dodoProductId: data.product_id,
    planKey: newPlanKey,
    currentPeriodStart: data.previous_billing_date == null
      ? existing.currentPeriodStart
      : toEpochMs(data.previous_billing_date, "previous_billing_date", existing.currentPeriodStart),
    currentPeriodEnd: data.next_billing_date == null
      ? existing.currentPeriodEnd
      : toEpochMs(data.next_billing_date, "next_billing_date", existing.currentPeriodEnd),
    dodoCustomerId: mergeDodoCustomerId(data, existing),
    rawPayload: data,
    updatedAt: eventTimestamp,
  });
  const priceChanged = recurringPriceChanged(existing.rawPayload, data.recurring_pre_tax_amount);
  await clearSettledPlanChangeClaim(ctx, existing.planKey, newPlanKey, existing.dodoSubscriptionId, priceChanged);
  await notifyPlanUpgrade(ctx, existing, newPlanKey, data, eventTimestamp);

  // Business Pro grants are tied to the owner's dodoSubscriptionId staying on
  // the API Business tier — status/currentPeriodEnd alone don't change on a plan
  // change, so without this the grants would otherwise silently outlive the
  // Business plan they were issued under (see pickBestAcceptedBusinessGrant's
  // planKey defense-in-depth check for the other half of this fix).
  if (leftBusinessPlan) {
    await revokeBusinessProGrantsForSubscription(ctx, existing.dodoSubscriptionId, eventTimestamp);
  } else if (isBusinessPlan(newPlanKey)) {
    await recomputeAcceptedBusinessInvitees(ctx, existing.dodoSubscriptionId, Date.now());
  }

  // Recompute from ALL subs — the new plan may be lower-tier than another
  // active sub on the same userId, in which case we must NOT clobber the
  // entitlement with the downgrade.
  await recomputeEntitlementFromAllSubs(ctx, existing.userId, eventTimestamp);
}

/**
 * Handles `subscription.expired` -- subscription has permanently expired
 * (e.g., max payment retries exceeded).
 *
 * Revokes entitlements by setting validUntil to now, and marks subscription expired.
 */
export async function handleSubscriptionExpired(
  ctx: MutationCtx,
  data: DodoSubscriptionData,
  eventTimestamp: number,
): Promise<void> {
  if (await retainDeletedSubscriptionEvent(ctx, data, eventTimestamp, "subscription.expired")) return;
  const existing = await ctx.db
    .query("subscriptions")
    .withIndex("by_dodoSubscriptionId", (q) =>
      q.eq("dodoSubscriptionId", data.subscription_id),
    )
    .unique();

  if (!existing) {
    console.warn(
      `[subscriptionHelpers] Expiration for unknown subscription ${data.subscription_id} -- skipping`,
    );
    return;
  }

  if (!isNewerEvent(existing.updatedAt, eventTimestamp)) return;

  await ctx.db.patch(existing._id, {
    status: "expired",
    dodoCustomerId: mergeDodoCustomerId(data, existing),
    rawPayload: data,
    updatedAt: eventTimestamp,
  });

  // Business Pro grants die with the Business sub — revoke them and recompute
  // each invitee before the owner's own recompute below.
  if (isBusinessPlan(existing.planKey)) {
    await revokeBusinessProGrantsForSubscription(ctx, existing.dodoSubscriptionId, eventTimestamp);
  }

  // Recompute from ALL subs (post-patch). The expired sub is now status:
  // "expired" so it's automatically excluded by isCoveringAt; if any other
  // sub still covers the user we keep them on its tier, else free-downgrade.
  // The recompute helper also honours the comp-floor for goodwill credits.
  await recomputeEntitlementFromAllSubs(ctx, existing.userId, eventTimestamp);
}

/**
 * Handles `subscription.updated` -- Dodo's catch-all "any field changed"
 * event (per their webhook docs, this fires for real-time sync without
 * polling). We dispatch by the payload's `status` field to reuse the
 * dedicated lifecycle handlers AND inherit their policy invariants:
 *
 *   - paid-through cancellation: `handleSubscriptionCancelled` preserves
 *     entitlement until `currentPeriodEnd`, NOT immediate revocation. A
 *     `subscription.updated` carrying `status='cancelled'` mid-period
 *     therefore does NOT downgrade until the period ends — same behavior
 *     as a dedicated `subscription.cancelled` event.
 *   - out-of-order protection: each lifecycle handler enforces
 *     `isNewerEvent(existing.updatedAt, eventTimestamp)`, so a delayed
 *     `subscription.updated` for an old state is rejected.
 *
 * Unknown statuses fall to a defensive recompute path: patch the row's
 * rawPayload + updatedAt so we don't lose the event, recompute the
 * entitlement, and console.error so ops can decide if a new dedicated
 * handler is needed.
 */
export async function handleSubscriptionUpdated(
  ctx: MutationCtx,
  data: DodoSubscriptionData,
  eventTimestamp: number,
  // Forwarded to handleSubscriptionActive so a `subscription.updated` that
  // carries an active status reaches the same unattributable capture as a
  // first-party `subscription.active`.
  webhookId: string,
  rawPayload: unknown,
): Promise<void> {
  if (await retainDeletedSubscriptionEvent(ctx, data, eventTimestamp, "subscription.updated")) return;
  const status = (data.status ?? "").toString();
  switch (status) {
    case "active":
      return handleSubscriptionActive(
        ctx,
        data,
        eventTimestamp,
        webhookId,
        rawPayload,
        "subscription.updated",
      );
    case "on_hold":
      return handleSubscriptionOnHold(ctx, data, eventTimestamp);
    case "cancelled":
      return handleSubscriptionCancelled(ctx, data, eventTimestamp);
    case "expired":
      return handleSubscriptionExpired(ctx, data, eventTimestamp);
    default: {
      console.error(
        `[handleSubscriptionUpdated] unhandled status="${status}" sub=${data.subscription_id}; ` +
        `recomputing entitlement defensively. Add a dedicated dispatch case if this status starts ` +
        `appearing regularly.`,
      );
      const existing = await ctx.db
        .query("subscriptions")
        .withIndex("by_dodoSubscriptionId", (q) =>
          q.eq("dodoSubscriptionId", data.subscription_id),
        )
        .unique();
      if (existing && isNewerEvent(existing.updatedAt, eventTimestamp)) {
        await ctx.db.patch(existing._id, {
          dodoCustomerId: mergeDodoCustomerId(data, existing),
          rawPayload: data,
          updatedAt: eventTimestamp,
        });
        await recomputeEntitlementFromAllSubs(ctx, existing.userId, eventTimestamp);
      }
    }
  }
}

/**
 * Handles `payment.succeeded`, `payment.failed`, `refund.succeeded`, and `refund.failed`.
 *
 * Records a payment event row for audit trail. Does not alter subscription state —
 * that is handled by the subscription event handlers.
 *
 * Record type is inferred from event prefix: "payment.*" → "charge", "refund.*" → "refund".
 */
export async function handlePaymentOrRefundEvent(
  ctx: MutationCtx,
  data: DodoPaymentData,
  eventType: string,
  eventTimestamp: number,
  // Threaded through only for the unattributable path, which must persist the
  // original delivery so an operator can replay it once identity is known.
  webhookId: string,
  rawPayload: unknown,
): Promise<void> {
  // Subscription-first resolution, mirroring handleDisputeEvent below over the
  // identical `DodoPaymentData` shape. Dodo's payment payloads routinely drop
  // the checkout-session metadata, and `customers` rows are only written by the
  // subscription handlers — so a renewal charge or a refund on a subscription we
  // already track was resolvable from our own row all along, while this handler
  // threw and sent the whole webhook to the dead-letter (WORLDMONITOR-YA). The
  // row is as trustworthy as the customers table: both are written by this same
  // webhook path from an already-verified identity.
  const existingSubscription = data.subscription_id
    ? await ctx.db
        .query("subscriptions")
        .withIndex("by_dodoSubscriptionId", (q) =>
          q.eq("dodoSubscriptionId", data.subscription_id ?? ""),
        )
        .unique()
    : null;
  // A refund of a one-time payment (a Pro pass) has no subscription, its
  // payload drops the checkout metadata, and a pass sale writes no customers
  // row, so the stored charge for the same payment is its only owner record.
  // handleDisputeEvent resolves the same way.
  const storedCharge = !existingSubscription && eventType.startsWith("refund.")
    ? (await ctx.db.query("paymentEvents")
        .withIndex("by_dodoPaymentId", (q) => q.eq("dodoPaymentId", data.payment_id))
        .collect())
        .find((row) => row.type === "charge")
    : undefined;
  const resolvedUserId = existingSubscription?.userId
    ?? storedCharge?.userId
    ?? await tryResolveUserId(
      ctx,
      data.customer?.customer_id ?? "",
      data.metadata,
    );

  if (!resolvedUserId) {
    // Authenticated, intact, and unattributable. Retrying cannot help — the
    // identity lookup is deterministic — so capture it durably, alert ops, and
    // let the webhook acknowledge. A throw from the recorder propagates on
    // purpose: we may only acknowledge once the row is committed.
    await recordUnattributedEvent(ctx, {
      webhookId,
      eventType,
      rawPayload,
      data,
      eventTimestamp,
    });
    // Severity comes from the same charged/uncharged call that sets the row's
    // `charged` flag — a second list here would drift from it, and `refund.failed`
    // (in neither list) already showed how: logged as an incident, recorded as a
    // non-event.
    const severity = isChargedEventType(eventType) ? "error" : "warn";
    const message =
      `[subscriptionHelpers] Unattributable "${eventType}" ` +
      describeUnresolvedIdentity(
        data.customer?.customer_id ?? "",
        data.metadata,
      ) +
      (severity === "error"
        ? ` MONEY MOVED — recorded for manual attribution and acknowledged.`
        : ` No charge settled — recorded and acknowledged.`);
    // sentry-coverage-ok: a settled charge with no owner is reported to Sentry
    // via console.error AND emailed to ops by recordUnattributedEvent; an
    // uncharged attempt is a sales signal, not a defect, so it stays a warn.
    if (severity === "error") console.error(message);
    else console.warn(message);
    return;
  }
  const deletion = await billingDeletionForEvent(ctx, data)
    ?? await billingDeletionForUser(ctx, resolvedUserId);
  const userId = deletion ? tombstoneUserId(deletion.userIdHash) : resolvedUserId;

  const type = eventType.startsWith("refund.") ? "refund" : "charge";
  // Non-terminal payment states (processing, requires_customer_action / 3DS-SCA)
  // are persisted so the app has a pending-payment signal for duplicate-
  // prevention (#4438) and reconciliation (#4439); `cancelled` is terminal-but-
  // uncharged. The prior binary `endsWith(".succeeded") ? … : "failed"`
  // mislabeled every one of these as a failed charge. The cast is safe: every
  // caller is gated by the webhook switch's routed-event cases, and an
  // unexpected value throws (loudly) in derivePaymentEventStatus.
  const status = derivePaymentEventStatus(eventType as RoutedPaymentEvent, data);
  const amount = webhookAmount(data);

  // A retry may deliver processing or failure after success. Only advance
  // evidence, and never infer the session from a recent checkout by this user.
  const sessionId = data.checkout_session_id;
  if (type === "charge" && !deletion && typeof sessionId === "string" && sessionId && sessionId.length <= 200) {
    const session = await ctx.db.query("checkoutSessionEvents")
      .withIndex("by_sessionId", (q) => q.eq("sessionId", sessionId)).first();
    if (session?.userId === userId && session.paymentObserved !== "succeeded") {
      await ctx.db.patch(session._id, { paymentObserved: status === "succeeded" ? "succeeded" : "attempt" });
    }
  }

  await ctx.db.insert("paymentEvents", {
    userId,
    dodoPaymentId: data.payment_id,
    type,
    amount,
    currency: data.currency ?? "USD",
    status,
    dodoSubscriptionId: data.subscription_id ?? undefined,
    // Carried from the checkout-session metadata bridge (set in
    // convex/payments/checkout.ts). Lets the duplicate-payment guard resolve a
    // pending row to its tierGroup (#4438). Undefined for sessions created
    // before the bridge shipped or events that drop session metadata. A pass
    // charge always records its pass plan, from the paid product when the
    // metadata is missing, because pass coverage finds charges by plan key.
    planKey: (type === "charge" && !data.subscription_id ? passPlanForPayment({
      dodoPaymentId: data.payment_id,
      type: "charge",
      status,
      amount,
      planKey: data.metadata?.wm_plan_key,
      rawPayload: data,
      occurredAt: eventTimestamp,
    }) : null) ?? data.metadata?.wm_plan_key,
    dodoCustomerId: paymentEventCustomerId(data),
    rawPayload: deletion ? redactBillingPayload(data) : data,
    occurredAt: eventTimestamp,
  });
  if (deletion) return;

  if (await applyPassPaymentEvent(ctx, userId, data, eventType, eventTimestamp)) return;

  // Refund-without-prior-cancellation alert. Dodo Payments treats refund
  // and subscription cancellation as separate operations — refunding a
  // subscription payment does NOT cancel the subscription. Their own docs
  // (and the SaaS Refund Management blog) recommend "cancel first, then
  // refund." When operators forget the cancel step, the user keeps Pro
  // access until manual cleanup (we hit this 2026-04-29 with
  // nokzbtl@gmail.com — the entitlement only downgraded after the operator
  // manually cancelled on Dodo).
  //
  // Alert-only (per ops decision) — do NOT auto-revoke. Auto-revoke would
  // hide the operator-process gap. Surface it loudly via Sentry instead so
  // it gets noticed within minutes, not days.
  if (eventType === "refund.succeeded" && data.subscription_id) {
    const sub = await ctx.db
      .query("subscriptions")
      .withIndex("by_dodoSubscriptionId", (q) =>
        q.eq("dodoSubscriptionId", data.subscription_id ?? ""),
      )
      .unique();
    const decision = classifyRefundAlert({
      subStatus: sub?.status,
      subCancelledAt: sub?.cancelledAt,
      subRawPayload: sub?.rawPayload,
      subUserId: sub?.userId,
      refundAmount: amount,
    });
    if (decision.kind === "alert") {
      console.error(
        `[refund-alert] full refund without prior cancellation: ` +
        `subId=${data.subscription_id} userId=${decision.userId} ` +
        `refund=${decision.refundAmount} subAmount=${decision.subAmount} ` +
        `paymentId=${data.payment_id}. Operator likely forgot to cancel ` +
        `before refund — entitlement remains active until manual cleanup.`,
      );
      // Convex auto-Sentry captures console.error.
    } else if (decision.kind === "warn-amount-unknown") {
      // rawPayload missing recurring_pre_tax_amount — can't classify
      // amount comparison. Don't false-positive; log warn so we know the
      // case exists.
      console.warn(
        `[refund-alert] refund on active sub but cannot classify amount: ` +
        `subId=${data.subscription_id} userId=${decision.userId} ` +
        `refund=${decision.refundAmount} (rawPayload.recurring_pre_tax_amount missing)`,
      );
    }
  }
}

/** How long before a pass ends its buyer is reminded that it does not renew. */
export const PASS_EXPIRY_REMINDER_LEAD_MS = 3 * DAY_MS;

/**
 * Grants or withdraws one-time pass access (pro_pass_30d) for a payment event
 * already recorded in `paymentEvents`. Returns true when the event concerned a
 * pass, so the subscription-only refund alert below is skipped.
 *
 * A pass has no subscription row, so nothing else recomputes the entitlement
 * or tells anyone it was bought: the admin alert and the customer welcome both
 * hang off `subscription.active`. This sends the pass's own pair, and books
 * the reminder that the pass is about to end.
 */
async function applyPassPaymentEvent(
  ctx: MutationCtx,
  userId: string,
  data: DodoPaymentData,
  eventType: string,
  eventTimestamp: number,
): Promise<boolean> {
  if (data.subscription_id) return false;
  if (eventType === "refund.succeeded") {
    const charges = await ctx.db.query("paymentEvents")
      .withIndex("by_dodoPaymentId", (q) => q.eq("dodoPaymentId", data.payment_id)).collect();
    if (!charges.some((row) => row.type === "charge" && passPlanForPayment(row))) return false;
    await recomputeEntitlementFromAllSubs(ctx, userId, eventTimestamp);
    await bookPassExpiryReminders(ctx, userId);
    return true;
  }
  if (eventType !== "payment.succeeded") return false;
  const planKey = passPlanForPayment({
    dodoPaymentId: data.payment_id,
    type: "charge",
    status: "succeeded",
    amount: 0,
    planKey: data.metadata?.wm_plan_key,
    rawPayload: data,
    occurredAt: eventTimestamp,
  });
  if (!planKey) return false;

  const alreadyGranted = (await ctx.db.query("paymentEvents")
    .withIndex("by_dodoPaymentId", (q) => q.eq("dodoPaymentId", data.payment_id)).collect())
    .filter((row) => row.type === "charge" && row.status === "succeeded").length > 1;
  await recomputeEntitlementFromAllSubs(ctx, userId, eventTimestamp);
  // A redelivered payment.succeeded grants nothing new (coverage counts each
  // payment once) and must not mail the buyer twice.
  if (alreadyGranted) return true;

  const coverage = await passCandidatesAt(ctx, userId, Date.now());
  const grantsPlanKey = PRODUCT_CATALOG[planKey]!.pass!.grantsPlanKey;
  const accessUntil = coverage.find((c) => c.planKey === grantsPlanKey)?.currentPeriodEnd;
  if (accessUntil === undefined) return true;
  const { email: userEmail } = await passRecipientEmail(ctx, userId, data, eventTimestamp);
  await ctx.scheduler.runAfter(0, internal.payments.passEmails.sendPassPurchaseEmails, {
    userId,
    ...(userEmail ? { userEmail } : {}),
    paymentId: data.payment_id,
    planKey,
    amount: webhookAmount(data),
    currency: data.currency ?? "USD",
    accessUntil,
  });
  await bookPassExpiryReminders(ctx, userId);
  return true;
}

/**
 * The account's login email, from whichever of the signed checkout stamp and
 * the `users` row was confirmed against Clerk last (#6335, see
 * handleSubscriptionActive). Empty when neither has one. `logRef` only labels
 * the warnings.
 */
async function freshestLoginEmail(
  ctx: QueryCtx,
  userId: string,
  metadata: Record<string, string> | undefined,
  eventTimestamp: number,
  logRef: string,
): Promise<{ loginEmail: string; verifiedAt: number; userRow: Doc<"users"> | null }> {
  const signedLoginEmail = await resolveSignedCheckoutLoginEmail(userId, metadata, eventTimestamp, logRef);
  const userRow = await ctx.db
    .query("users")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .first();
  const userRowEmail = (userRow?.email ?? "").trim();
  // emailSeenAt dates the address itself; lastSeenAt also moves on settings
  // writes, so it is only the fallback for rows that predate emailSeenAt.
  const userRowCheckedAt = userRow ? userRow.emailSeenAt ?? userRow.lastSeenAt : 0;
  const userRowIsFresher =
    userRow !== null &&
    userRowEmail.length > 0 &&
    signedLoginEmail !== null &&
    userRowCheckedAt > signedLoginEmail.issuedAt;
  const useSigned = signedLoginEmail !== null && !userRowIsFresher;
  const loginEmail = useSigned ? signedLoginEmail.email : userRowEmail;
  // When the address was last confirmed against Clerk, so a later reader can
  // tell whether the users row has been refreshed since.
  const verifiedAt = useSigned ? signedLoginEmail.issuedAt : userRowEmail ? userRowCheckedAt : 0;
  return { loginEmail, verifiedAt, userRow };
}

/**
 * Where a pass email goes: the login email, else the checkout email, with the
 * time it was confirmed (0 for the checkout email, which never was).
 */
async function passRecipientEmail(
  ctx: QueryCtx,
  userId: string,
  data: DodoPaymentData,
  eventTimestamp: number,
): Promise<{ email: string; verifiedAt: number }> {
  const { loginEmail, verifiedAt } = await freshestLoginEmail(ctx, userId, data.metadata, eventTimestamp, data.payment_id);
  return loginEmail
    ? { email: loginEmail, verifiedAt }
    : { email: (data.customer?.email ?? "").trim(), verifiedAt: 0 };
}

/**
 * Books the "your pass ends soon" reminder for the user's current pass end.
 * Run after anything that moves that end: a purchase, a refund, a lost
 * dispute. A reminder booked for an earlier end finds the end moved and
 * skips itself (passReminderState), and a reminder booked again for an end
 * already reminded finds its passReminderSends row and skips too.
 */
async function bookPassExpiryReminders(
  ctx: MutationCtx,
  userId: string,
): Promise<void> {
  // The job carries this address only as a fallback: passReminderState
  // resolves the recipient again when it sends.
  const rows = await passPaymentRows(ctx, userId);
  const userEmail = await passReminderRecipient(ctx, userId, rows);
  if (!userEmail) return;
  const now = Date.now();
  for (const pass of passCoverageFromPayments(rows, now)) {
    // A refund can pull the end inside the lead time; remind right away then.
    const remindAt = Math.max(pass.currentPeriodEnd - PASS_EXPIRY_REMINDER_LEAD_MS, now);
    await ctx.scheduler.runAt(remindAt, internal.payments.passEmails.sendPassExpiryReminder, {
      userId,
      userEmail,
      grantsPlanKey: pass.planKey,
      accessUntil: pass.currentPeriodEnd,
    });
  }
}

/**
 * Where a pass reminder goes, worked out when it is sent: the most recently
 * confirmed address across the user's pass purchases, each resolved as at its
 * purchase (signed checkout email or the users row, see freshestLoginEmail),
 * the later purchase winning a tie. So a reminder booked before a later
 * purchase, a refund or an email change still reaches the current address.
 * Empty when no purchase yields one. `rows` is passPaymentRows for the user,
 * passed in so a caller that also computes coverage reads them once.
 */
export async function passReminderRecipient(
  ctx: QueryCtx,
  userId: string,
  rows: ReadonlyArray<Doc<"paymentEvents">>,
): Promise<string> {
  const purchases = new Map<string, Doc<"paymentEvents">>();
  for (const row of rows) {
    if (row.type === "charge" && row.status === "succeeded" && passPlanForPayment(row) && !purchases.has(row.dodoPaymentId)) {
      purchases.set(row.dodoPaymentId, row);
    }
  }
  let best: { email: string; verifiedAt: number; purchasedAt: number } | null = null;
  for (const purchase of purchases.values()) {
    const { email, verifiedAt } = await passRecipientEmail(ctx, userId, purchase.rawPayload as DodoPaymentData, purchase.occurredAt);
    if (!email) continue;
    const purchasedAt = purchase.occurredAt;
    if (!best || verifiedAt > best.verifiedAt || (verifiedAt === best.verifiedAt && purchasedAt > best.purchasedAt)) {
      best = { email, verifiedAt, purchasedAt };
    }
  }
  return best?.email ?? "";
}

/** Live pass coverage for one user, for the expiry reminder's recheck. */
export async function passCoverageForUser(
  ctx: QueryCtx,
  userId: string,
  at: number,
): Promise<Array<{ planKey: string; currentPeriodEnd: number }>> {
  return passCandidatesAt(ctx, userId, at);
}

/**
 * Pure helper exported for unit tests. Decides whether a `refund.succeeded`
 * event on a subscription warrants a Sentry alert.
 *
 * The decision is intentionally tri-state:
 *   - 'alert'              → full refund on an active uncancelled sub; ops paged
 *   - 'warn-amount-unknown' → active sub but rawPayload lacks the price field;
 *                              don't false-positive, but don't silently drop
 *   - 'no-op'              → partial refund, already-cancelled sub, no sub, etc.
 *
 * `recurring_pre_tax_amount` is NOT a top-level column on the `subscriptions`
 * schema (verified against schema.ts:286-297) — it only appears in `rawPayload`,
 * preserved as the Dodo subscription webhook's snake_case payload.
 */
export type RefundAlertDecision =
  | { kind: "alert"; userId: string; refundAmount: number; subAmount: number }
  | { kind: "warn-amount-unknown"; userId: string; refundAmount: number }
  | { kind: "no-op"; reason: string };

export function classifyRefundAlert(input: {
  subStatus: string | undefined;
  subCancelledAt: number | undefined;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  subRawPayload: any;
  subUserId: string | undefined;
  refundAmount: number;
}): RefundAlertDecision {
  if (!input.subStatus || !input.subUserId) {
    return { kind: "no-op", reason: "no-subscription" };
  }
  if (input.subStatus !== "active") {
    return { kind: "no-op", reason: `sub-status-${input.subStatus}` };
  }
  if (input.subCancelledAt) {
    return { kind: "no-op", reason: "already-cancelled" };
  }
  if (isCancellationScheduled({ status: input.subStatus, rawPayload: input.subRawPayload })) {
    return { kind: "no-op", reason: "cancel-scheduled" };
  }
  const subAmount = typeof input.subRawPayload?.recurring_pre_tax_amount === "number"
    ? input.subRawPayload.recurring_pre_tax_amount
    : 0;
  if (subAmount <= 0) {
    return {
      kind: "warn-amount-unknown",
      userId: input.subUserId,
      refundAmount: input.refundAmount,
    };
  }
  // 1% tolerance for tax/rounding (e.g. integer-minor-unit currencies where
  // a 99.7%-of-amount refund is the closest representable full refund).
  const isFullRefund = input.refundAmount >= subAmount * 0.99;
  if (!isFullRefund) {
    return { kind: "no-op", reason: "partial-refund" };
  }
  return {
    kind: "alert",
    userId: input.subUserId,
    refundAmount: input.refundAmount,
    subAmount,
  };
}

/**
 * Handles dispute events (opened, won, lost, closed).
 *
 * Records a payment event for audit trail. On dispute.lost,
 * logs a warning since entitlement revocation may be needed.
 */
export async function handleDisputeEvent(
  ctx: MutationCtx,
  data: DodoPaymentData,
  eventType: string,
  eventTimestamp: number,
): Promise<void> {
  const payments = data.subscription_id ? [] : await ctx.db.query("paymentEvents")
    .withIndex("by_dodoPaymentId", q => q.eq("dodoPaymentId", data.payment_id)).collect();
  const subscriptionIds = [...new Set(payments.map(p => p.dodoSubscriptionId).filter((id): id is string => Boolean(id)))];
  if (subscriptionIds.length > 1) throw new Error("Ambiguous disputed payment subscription");
  const subscriptionId = data.subscription_id ?? subscriptionIds[0];
  const existingSubscription = subscriptionId
    ? await ctx.db
        .query("subscriptions")
        .withIndex("by_dodoSubscriptionId", (q) =>
          q.eq("dodoSubscriptionId", subscriptionId),
        )
        .unique()
    : null;
  const resolvedUserId = existingSubscription?.userId ?? payments[0]?.userId
    ?? await resolveUserId(
      ctx,
      data.customer?.customer_id ?? "",
      data.metadata,
    );
  const deletion = existingSubscription
    ? await billingDeletionForUser(ctx, resolvedUserId)
    : await billingDeletionForEvent(ctx, data) ?? await billingDeletionForUser(ctx, resolvedUserId);
  const userId = deletion ? tombstoneUserId(deletion.userIdHash) : resolvedUserId;

  // accepted (not contested) and expired (no response in time) return the
  // funds to the cardholder like a lost dispute (Dodo dispute webhook docs),
  // so they are recorded and acted on as one.
  const disputeStatusMap: Record<string, "dispute_opened" | "dispute_won" | "dispute_lost" | "dispute_closed"> = {
    "dispute.opened": "dispute_opened",
    "dispute.won": "dispute_won",
    "dispute.lost": "dispute_lost",
    "dispute.accepted": "dispute_lost",
    "dispute.expired": "dispute_lost",
    "dispute.closed": "dispute_closed",
  };
  const disputeStatus = disputeStatusMap[eventType];
  if (!disputeStatus) {
    console.error(`[handleDisputeEvent] Unknown dispute event type: ${eventType}`);
    return;
  }

  await ctx.db.insert("paymentEvents", {
    userId,
    dodoPaymentId: data.payment_id,
    type: "charge", // disputes are related to charges
    amount: webhookAmount(data),
    currency: data.currency ?? "USD",
    status: disputeStatus,
    dodoSubscriptionId: subscriptionId,
    dodoCustomerId: paymentEventCustomerId(data),
    rawPayload: deletion ? redactBillingPayload(data) : data,
    occurredAt: eventTimestamp,
  });

  const dispute = data as DodoPaymentData & { dispute_id?: string; reason?: string | null };
  await ctx.scheduler.runAfter(0, internal.payments.subscriptionEmails.sendDisputeAdminAlert, {
    eventType: eventType as "dispute.opened" | "dispute.won" | "dispute.lost" | "dispute.accepted" | "dispute.expired" | "dispute.closed",
    userId,
    paymentId: data.payment_id,
    amount: webhookAmount(data),
    currency: data.currency ?? "USD",
    ...(dispute.dispute_id ? { disputeId: dispute.dispute_id } : {}),
    ...(subscriptionId ? { subscriptionId } : {}),
    ...(existingSubscription?.planKey ? { planKey: existingSubscription.planKey } : {}),
    ...(dispute.reason ? { reason: dispute.reason } : {}),
    ...(data.customer?.name ? { customerName: data.customer.name } : {}),
    ...(data.customer?.email ? { customerEmail: data.customer.email } : {}),
  });

  if (disputeStatus === "dispute_lost") {
    console.warn(
      `[subscriptionHelpers] Dispute LOST (${eventType}) for user ${userId}, payment ${data.payment_id} — recomputing entitlement`,
    );

    if (existingSubscription && isNewerEvent(existingSubscription.updatedAt, eventTimestamp)) {
      await ctx.db.patch(existingSubscription._id, {
        status: "expired",
        ...(deletion ? { userId } : {}),
        rawPayload: deletion ? redactBillingPayload(data) : data,
        updatedAt: eventTimestamp,
      });
      if (isBusinessPlan(existingSubscription.planKey)) {
        await revokeBusinessProGrantsForSubscription(
          ctx,
          existingSubscription.dodoSubscriptionId,
          eventTimestamp,
        );
      }
    }

    await recomputeEntitlementFromAllSubs(ctx, userId, eventTimestamp);
    if (!subscriptionId && !deletion && payments.some((row) => row.type === "charge" && passPlanForPayment(row))) {
      await bookPassExpiryReminders(ctx, userId);
    }
  }
}
