/**
 * Checkout session creation for Dodo Payments.
 *
 * One entry point: internalCreateCheckout, called by /relay/create-checkout with
 * the userId the edge gateway (api/create-checkout.ts) took from a verified
 * Clerk token. There is deliberately no public action: a direct Convex client
 * call would skip the edge's per-user and per-IP budgets, and Dodo rate-limits
 * our shared API key.
 */

import { assertAccountWritable } from "../accountDeletion/guard";
import { v, ConvexError } from "convex/values";
import { internalAction, internalMutation, type ActionCtx } from "../_generated/server";
import { internal } from "../_generated/api";
import {
  CHECKOUT_PROVIDER_ATTEMPT_TIMEOUT_MS,
  createDodoCheckoutSession,
} from "../lib/dodo";
import { extractDomain } from "../lib/emailShape";
import {
  ANON_ID_V4_REGEX,
  signAnonClaimToken,
  signCheckoutLoginEmail,
  signUserId,
} from "../lib/identitySigning";
import { PRODUCT_CATALOG, resolveProductToPlan } from "../config/productCatalog";
import { isTrustedReturnUrlOrigin } from "./returnUrlOrigin";
import {
  CHECKOUT_RATE_LIMITED,
  CHECKOUT_RATE_LIMIT_MAX_ATTEMPTS,
  CHECKOUT_RATE_LIMIT_RETRY_BUDGET_MS,
  isCheckoutTimedOutOutcome,
  isCheckoutRateLimitedOutcome,
  checkoutRetryDeadline,
  runCheckoutWithRateLimitRetry,
  type CheckoutRateLimitedOutcome,
  type CheckoutTimedOutOutcome,
} from "./checkoutRateLimit";
import {
  recordTerminalCheckoutRateLimit,
  recordTerminalCheckoutTimeout,
} from "./checkoutRateLimitAlarm";
import { authExperiment, type AuthExperiment, welcomeExperiment, type WelcomeExperiment } from "../lib/welcomeExperiment";
import { recordCreatedCheckoutSession } from "./checkoutSessionLog";

// MCP paid-funnel campaign marker (#6716). Imported, never re-declared: a
// second copy of this normalisation is exactly the drift that produced the
// display-vs-enforcement divergence documented in
// docs/solutions/security-issues/mcp-quota-credential-class-vs-plan-family-scoping-bypass.md.
// The Convex runtime imports from `shared/` elsewhere (convex/apiKeys.ts,
// convex/companyMonitoring/*), so there is no module-boundary reason to fork it.
import { normalizeAgentClientSource, normalizeMcpClientName } from "../../shared/agent-client-source";
import { MCP_UPGRADE_WEB_ATTRIBUTION_SOURCE, normalizeCheckoutAttributionSource as normalizeAttributionSource } from "../../shared/mcp-attribution";
import { acquisitionCheckoutMetadata } from "../../shared/acquisition-source";
import { activePromoFor } from "../../shared/promo-campaign";

const ACTIVE_SUBSCRIPTION_EXISTS = "ACTIVE_SUBSCRIPTION_EXISTS";

/**
 * Payment methods a pass checkout offers. Dodo shows WeChat Pay only on
 * one-time checkouts, which is why the pass exists, and the pass is the
 * WeChat Pay option (owner decision 2026-12-04): card buyers use the
 * subscription button. Dodo's docs recommend a card fallback; it is left out
 * on purpose, and PASS_BILLING_CURRENCY keeps WeChat Pay available to every
 * buyer. Mainland Alipay (`ali_pay`) is in the SDK enum but undocumented by
 * Dodo; add it once they confirm it.
 */
export const PASS_PAYMENT_METHODS = ["we_chat_pay"] as const;
/**
 * Dodo offers WeChat Pay only for USD or CNY billing, so a pass buyer whose
 * billing country would default to another currency (AED, HKD) would see no
 * way to pay. Pinned to CNY: China pays the ¥199 country price, everyone else
 * the converted list price (live probe 2026-12-04: US CN¥266.50, AE CN¥279.82
 * with VAT, both under WeChat's ¥1,000 cap).
 */
export const PASS_BILLING_CURRENCY = "CNY" as const;
const PAYMENT_IN_PROGRESS = "PAYMENT_IN_PROGRESS";

const CHECKOUT_ADMISSION_LIMIT = 5;
const CHECKOUT_ADMISSION_WINDOW_MS = 10 * 60 * 1000;

// One durable row per account. Mutation serialization makes the read/increment
// atomic even when direct and relayed actions arrive together.
export const admitCheckout = internalMutation({
  args: { userId: v.string() },
  handler: async (ctx, { userId }): Promise<CheckoutRateLimitedOutcome | null> => {
    await assertAccountWritable(ctx, userId);
    const now = Date.now();
    const row = await ctx.db.query("checkoutAdmissions")
      .withIndex("by_user", (q) => q.eq("userId", userId)).unique();
    if (row && now < row.windowStart + CHECKOUT_ADMISSION_WINDOW_MS) {
      if (row.count >= CHECKOUT_ADMISSION_LIMIT) {
        return {
          checkoutFailed: true,
          code: CHECKOUT_RATE_LIMITED,
          retryAfterSeconds: Math.max(1, Math.ceil((row.windowStart + CHECKOUT_ADMISSION_WINDOW_MS - now) / 1000)),
        };
      }
      await ctx.db.patch(row._id, { count: row.count + 1 });
    } else if (row) {
      await ctx.db.patch(row._id, { windowStart: now, count: 1 });
    } else {
      await ctx.db.insert("checkoutAdmissions", { userId, windowStart: now, count: 1 });
    }
    return null;
  },
});

export function requireCheckoutProduct(productId: string, checkoutChannel?: "mcp"): void {
  const entry = Object.values(PRODUCT_CATALOG).find(
    (candidate) => candidate.dodoProductId === productId && candidate.currentForCheckout && candidate.selfServe,
  );
  // A channel-only plan is sold only through that channel's checkout. The
  // channel is set by the MCP edge's relay call, never by the browser:
  // attributionSource cannot decide this, because the web checkout forwards
  // it from the /pro page's UTM parameters.
  const channelAllowed = entry?.offerChannel === undefined || entry.offerChannel === checkoutChannel;
  if (!entry || !channelAllowed) {
    throw new ConvexError({
      code: "INVALID_CHECKOUT_PRODUCT",
      message: "This product is not available for checkout.",
    });
  }
}

// RFC 5321 maximum forward-path length. A value beyond it is not an address we
// could deliver to anyway, and it keeps the stamped metadata value small.
const MAX_LOGIN_EMAIL_LENGTH = 254;

/**
 * Normalizes the authenticated login email for stamping into checkout metadata
 * (#6335).
 *
 * This is a shape guard, not a trust boundary — it keeps an unusable value out
 * of a field the webhook later hands to Resend as a recipient. What makes that
 * the right level: `internalCreateCheckout` receives it from
 * `/relay/create-checkout`, whose only caller (`api/create-checkout.ts`) derives
 * it from a JWKS-verified bearer token. Note the relay itself authenticates by
 * shared secret and does NOT re-derive the claim, so "the value is a verified
 * credential" is a property of that caller rather than one enforced here.
 * Downstream this stays safe regardless: the webhook trusts the value only
 * through the HMAC, and the email templates escape it.
 *
 * Case is PRESERVED (the local part is case-sensitive per RFC 5321, and
 * `users.email` is stored the same way).
 *
 * Returns null when there is nothing usable to stamp, in which case the
 * webhook's existing `users.email` → checkout-email ladder is unchanged.
 */
function normalizeCheckoutLoginEmail(raw: string | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_LOGIN_EMAIL_LENGTH) return null;
  // `extractDomain` owns the @-shape rules (no @, empty local part, a second @,
  // empty domain). Imported from `emailShape` rather than `emailDomain` so the
  // checkout path does not pull in that module's `mailchecker` dependency.
  if (extractDomain(trimmed) === null) return null;
  // Stricter than extractDomain, which only rejects whitespace in the domain
  // half: an address bound for an email `to:` header must have none anywhere.
  if (/\s/.test(trimmed)) return null;
  return trimmed;
}

const MAX_PREFILL_NAME_LENGTH = 100;

/**
 * Dodo `customer` prefill for the hosted checkout form. Dodo requires an email
 * to create a customer, so with no usable login email (phone-only signups,
 * anonymous buyers) nothing is sent and the buyer fills the form as before.
 */
function checkoutCustomerPrefill(
  loginEmail: string | null,
  rawName: string | undefined,
): { customer?: { email: string; name?: string } } {
  if (!loginEmail) return {};
  const name = typeof rawName === "string" ? rawName.trim() : "";
  return {
    customer: {
      email: loginEmail,
      ...(name && name.length <= MAX_PREFILL_NAME_LENGTH ? { name } : {}),
    },
  };
}

/**
 * Did Dodo refuse the session because of its discount code? The SDK's
 * APIError carries the response body on `.error`. Probed live on 2026-11-26
 * with a code that does not exist, on both checkoutSessions.create and
 * subscriptions.previewChangePlan: the SDK throws NotFoundError, status 404,
 * `.error` = { code: "NOT_FOUND", message: "Discount code '<code>' doesn't
 * exist" }, `.message` "404 Discount code '<code>' doesn't exist". NOT_FOUND
 * is not discount-specific, so the 4xx message naming a discount is what
 * matches it. The expired and exhausted shapes were not probed; the
 * `DISCOUNT_*` / `INVALID_DISCOUNT*` code match is kept for them.
 * Rate limits and server errors are never discount rejections. The in-place
 * Pro Yearly switch (billing.ts) uses the same test for change-plan calls.
 */
export function isDiscountRejection(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const status = (err as { status?: unknown }).status;
  if (typeof status !== "number" || status < 400 || status >= 500 || status === 429) return false;
  const body = (err as { error?: unknown }).error;
  const code = typeof body === "object" && body !== null ? (body as { code?: unknown }).code : undefined;
  if (typeof code === "string" && /^(DISCOUNT_|INVALID_DISCOUNT)/i.test(code)) return true;
  const message = err instanceof Error ? err.message : "";
  return /discount/i.test(message);
}

// ---------------------------------------------------------------------------
// Shared checkout session creation logic
// ---------------------------------------------------------------------------

interface CheckoutArgs {
  productId: string;
  returnUrl?: string;
  discountCode?: string;
  referralCode?: string;
  /** MCP paid-funnel attribution (#6716). Parallel to referralCode. */
  attributionSource?: string;
  checkoutChannel?: "mcp";
  mcpClientSource?: string;
  mcpClientName?: string;
  /** First-touch acquisition source from the browser; re-validated here. */
  acquisition?: unknown;
  welcomeExperiment?: WelcomeExperiment;
  authExperiment?: AuthExperiment;
}

interface UserInfo {
  userId: string;
  email?: string;
  name?: string;
}

interface BlockingSubscriptionInfo {
  planKey: string;
  displayName: string;
  status: "active" | "on_hold" | "cancelled";
  currentPeriodEnd: number;
  dodoSubscriptionId: string;
}

function buildBlockedCheckoutPayload(
  subscription: BlockingSubscriptionInfo,
){
  return {
    code: ACTIVE_SUBSCRIPTION_EXISTS,
    message: `A ${subscription.displayName} subscription already exists for this account. Use Manage Billing to update it instead of purchasing again.`,
    subscription: {
      planKey: subscription.planKey,
      displayName: subscription.displayName,
      status: subscription.status,
      currentPeriodEnd: subscription.currentPeriodEnd,
      dodoSubscriptionId: subscription.dodoSubscriptionId,
    },
  };
}

function buildBlockedCheckoutResponse(
  subscription: BlockingSubscriptionInfo,
){
  return {
    blocked: true,
    ...buildBlockedCheckoutPayload(subscription),
  };
}

interface BlockingPaidEntitlementInfo {
  planKey: string;
  displayName: string;
}

function buildBlockedPaidEntitlementResponse(entitlement: BlockingPaidEntitlementInfo) {
  return {
    blocked: true,
    code: ACTIVE_SUBSCRIPTION_EXISTS,
    message: `This account already has active ${entitlement.displayName} access. A separate MCP Pro subscription is not needed.`,
    subscription: null,
    entitlementPlanKey: entitlement.planKey,
    hasBillingPortal: false,
  };
}

async function getCheckoutBlockingPaidEntitlement(
  ctx: ActionCtx,
  userId: string,
): Promise<BlockingPaidEntitlementInfo | null> {
  return await ctx.runQuery(
    internal.payments.billing.getCheckoutBlockingPaidEntitlement,
    { userId },
  );
}

async function getCheckoutBlockingSubscription(
  ctx: ActionCtx,
  userId: string,
  productId: string,
): Promise<BlockingSubscriptionInfo | null> {
  const result = await ctx.runQuery(
    internal.payments.billing.getCheckoutBlockingSubscription,
    { userId, productId },
  );
  if (!result || result.status === "expired") {
    return null;
  }
  return {
    planKey: result.planKey,
    displayName: result.displayName,
    status: result.status,
    currentPeriodEnd: result.currentPeriodEnd,
    dodoSubscriptionId: result.dodoSubscriptionId,
  };
}

// ---------------------------------------------------------------------------
// Pending-payment guard (#4438) — blocks a duplicate checkout when a recent
// pending 3DS payment exists in the same tier group. Distinct from the
// subscription guard above; runs AFTER it (the subscription block wins) and is
// skippable via `bypassPendingGuard` so the block stays confirmation friction,
// not a hard lock.
// ---------------------------------------------------------------------------

interface BlockingPendingPaymentInfo {
  planKey: string;
  displayName: string;
  occurredAt: number;
}

function buildPendingBlockedPayload(pending: BlockingPendingPaymentInfo) {
  return {
    code: PAYMENT_IN_PROGRESS,
    message:
      `A ${pending.displayName} payment is already in progress for this account. ` +
      `It may still be completing — finish it, or start a new checkout.`,
    pendingPayment: {
      planKey: pending.planKey,
      displayName: pending.displayName,
      occurredAt: pending.occurredAt,
    },
  };
}

function buildPendingBlockedResponse(pending: BlockingPendingPaymentInfo) {
  return {
    blocked: true,
    ...buildPendingBlockedPayload(pending),
  };
}

async function getCheckoutBlockingPendingPayment(
  ctx: ActionCtx,
  userId: string,
  productId: string,
): Promise<BlockingPendingPaymentInfo | null> {
  // Fail OPEN on any infrastructure error (DB error, OCC, timeout). The guard's
  // documented contract (billing.ts) is that a false block — locking a paying
  // user out — is worse than a missed dedup; that intent must hold for infra
  // throws too, not just the business-logic (unresolvable planKey) path. Without
  // this, a transient query error would propagate → relay 500 → edge 502 and the
  // customer could not check out at all (#4438 review).
  try {
    return await ctx.runQuery(
      internal.payments.billing.getBlockingPendingPayment,
      { userId, productId },
    );
  } catch (err) {
    // sentry-coverage-ok: structured console.error is forwarded by Convex
    // auto-Sentry, so on-call still sees guard-query failures. We deliberately
    // do NOT re-throw — failing open (return null) is the whole point (#4438):
    // a transient DB/OCC/timeout error must not block a paying customer's checkout.
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[checkout] pending-payment guard query failed (failing open): ${msg}`);
    return null;
  }
}

async function _createCheckoutSession(
  ctx: ActionCtx,
  args: CheckoutArgs,
  user: UserInfo,
  attributionDeadline: number,
): Promise<
  | (Omit<Awaited<ReturnType<typeof createDodoCheckoutSession>>, "session_id"> & { anonymous_claim_token?: string })
  | CheckoutRateLimitedOutcome
  | CheckoutTimedOutOutcome
> {
  // Validate returnUrl to prevent open-redirect attacks.
  const siteUrl = process.env.SITE_URL ?? "https://worldmonitor.app";
  let returnUrl = siteUrl;
  if (args.returnUrl) {
    let parsedReturnUrl: URL;
    try {
      parsedReturnUrl = new URL(args.returnUrl);
    } catch {
      throw new ConvexError("Invalid returnUrl: must be a valid absolute URL");
    }

    if (!isTrustedReturnUrlOrigin(parsedReturnUrl.origin, new URL(siteUrl).origin)) {
      throw new ConvexError(
        "Invalid returnUrl: must use a trusted worldmonitor.app origin",
      );
    }
    returnUrl = parsedReturnUrl.toString();
  }

  // Completed edge idempotency replays return before reaching this boundary.
  // Consume once per creation, outside the provider retry ladder. A failed
  // admission mutation must propagate: unknown capacity cannot authorize work.
  const denied: CheckoutRateLimitedOutcome | null = await ctx.runMutation(
    internal.payments.checkout.admitCheckout, { userId: user.userId },
  );
  if (denied) return denied;

  // Record Terms assent (#6976). Both checkout paths — the /pro pricing page
  // and every dashboard CTA — funnel through here, so one call covers them all
  // and no client can skip it: the buyer clicked a button that sits directly
  // under "By subscribing you agree to the Terms of Service and Privacy Policy".
  //
  // Deliberately BEFORE the Dodo call. Assent is a fact about what the user was
  // shown and clicked, not about whether the payment provider then answered.
  //
  // Skipped for an anonymous buyer: `users` is keyed by Clerk userId, and
  // writing an anon UUID into it would create a row nothing can ever join. Their
  // assent lands on the first authenticated session after they claim the
  // subscription, via `users:ensureRecord`'s insert branch.
  //
  // Never allowed to fail the checkout: losing a paid conversion to an audit
  // write is strictly worse than the missing row, which stays visible in logs.
  if (!ANON_ID_V4_REGEX.test(user.userId)) {
    try {
      await ctx.runMutation(internal.users.recordTermsAcceptance, {
        userId: user.userId,
        email: user.email,
      });
    } catch (err) {
      // sentry-coverage-ok: structured console.error is forwarded by Convex
      // auto-Sentry, so on-call still sees a customer who bought without an
      // assent record. Re-throwing is the wrong trade here — same reasoning as
      // the pending-payment guard above: losing a paid conversion to an audit
      // write is strictly worse than the missing row.
      const msg = err instanceof Error ? err.message : String(err);
      console.error(
        `[checkout] terms acceptance not recorded user=${user.userId}: ${msg}`,
      );
    }
  }

  // Build metadata: HMAC-signed userId for the webhook identity bridge.
  const metadata: Record<string, string> = {};
  metadata.wm_user_id = user.userId;
  metadata.wm_user_id_sig = await signUserId(user.userId);
  const anonymousClaimToken = ANON_ID_V4_REGEX.test(user.userId)
    ? await signAnonClaimToken(user.userId)
    : null;
  if (anonymousClaimToken) {
    metadata.wm_anon_claim = "v2";
  }
  // #6335: carry the login email that was authenticated FOR THIS CHECKOUT, so
  // the activation webhook can address lifecycle mail without depending on the
  // `users` row — that row is refreshed once per page load per userId
  // (src/services/convex-client.ts short-circuits on a module-level
  // lastEnsuredUserId), so a portal email change made in a long-lived tab
  // leaves it stale and the welcome lands at the abandoned address.
  //
  // Signed as a SEPARATE field rather than folded into `wm_user_id_sig`: that
  // signature's payload must stay `userId` alone, or every checkout session
  // created before this deploy stops verifying at the webhook and its buyer
  // becomes unattributable.
  const loginEmail = normalizeCheckoutLoginEmail(user.email);
  if (loginEmail) {
    metadata.wm_login_email = loginEmail;
    metadata.wm_login_email_sig = await signCheckoutLoginEmail(
      user.userId,
      loginEmail,
      Date.now(),
    );
  }
  // Tier-group bridge for the duplicate-payment guard (#4438): the pending
  // `payment.processing` webhook echoes `data.metadata.wm_plan_key` and persists
  // it on the `paymentEvents` row, so a later checkout can resolve a pending
  // payment to its PRODUCT_CATALOG tierGroup. `resolveProductToPlan` maps the
  // Dodo product id → planKey (null for unknown products, which we simply skip).
  const planKey = resolveProductToPlan(args.productId);
  if (planKey) {
    metadata.wm_plan_key = planKey;
  }
  const isPass = Boolean(planKey && PRODUCT_CATALOG[planKey]?.pass);
  const returnParams = new URL(returnUrl).searchParams;
  // A desktop retry must retain the originating account confirmation.
  const webCancellation = !isPass && !args.checkoutChannel
    && returnParams.get("wm_checkout") === "return" && returnParams.get("wm_src") !== "desktop";
  if (args.referralCode) {
    // `affonso_referral` is the Dodo ↔ Affonso vendor-contracted metadata
    // key — Dodo forwards values on this exact key to Affonso's referral-
    // tracking webhook. DO NOT RENAME (to `wm_referral`, `referral`,
    // `ref`, or anything else) without coordinating with Dodo + Affonso;
    // a rename silently breaks sharer attribution because Affonso stops
    // receiving the signal and `userReferralCredits` rows are never
    // created on this conversion path. Mirror read in
    // `convex/payments/subscriptionHelpers.ts`.
    metadata.affonso_referral = args.referralCode;
  }
  const attributionSource = normalizeAttributionSource(args.attributionSource);
  if (attributionSource) {
    // Internal source tag for MCP paid-funnel conversions (#6716). Distinct
    // from affonso_referral — never an affiliate code. Mirror read in
    // subscriptionHelpers on first subscription.active.
    metadata.wm_attribution = attributionSource;
  }
  if (args.checkoutChannel === "mcp" && attributionSource === MCP_UPGRADE_WEB_ATTRIBUTION_SOURCE) {
    const source = normalizeAgentClientSource(args.mcpClientSource);
    const clientName = normalizeMcpClientName(args.mcpClientName);
    if (source) {
      metadata.wm_mcp_client = source;
      if (source === "other" && clientName) {
        metadata.wm_mcp_client_name = clientName;
      }
    } else {
      // Attribution is optional. A lookup failure must not prevent payment.
      const grant = await ctx.runQuery(internal.mcpProTokens.hasNonChatGptMcpGrant, {
        userId: user.userId,
        includeClientSource: true,
      }).catch(() => null);
      if (grant?.connectedClientSource) {
        metadata.wm_mcp_connected_client = grant.connectedClientSource;
        const connectedName = normalizeMcpClientName(grant.connectedClientName);
        if (grant.connectedClientSource === "other" && connectedName) {
          metadata.wm_mcp_connected_client_name = connectedName;
        }
      }
    }
  }
  // First-touch channel (UTM, referrer host, landing page) so subscriptions
  // carry channel next to billing country. Only `wm_acq_*` keys, re-validated.
  Object.assign(metadata, acquisitionCheckoutMetadata(args.acquisition));

  // The running promotion applies its own code to every checkout for its
  // product, whatever surface started it. A code the caller sent wins; an
  // empty one (a bare ?discount= link) counts as none.
  const callerDiscountCode = args.discountCode || undefined;
  const promo = callerDiscountCode ? null : activePromoFor(args.productId, Date.now());

  // A 429 here is Dodo rate-limiting our shared API key (account-level, not
  // per-user/IP — see #6027), so absorb transient limits with the bounded
  // server-side ladder before falling back to the typed rate_limited outcome.
  // The seam pins the SDK to maxRetries: 0 (lib/dodo.ts), so the ladder is
  // the only retry layer — one attempt is exactly one provider request.
  // One time budget for the whole checkout, so a list-price retry after a
  // rejected promo code cannot push past the edge relay's 15s abort.
  const deadlineMs = checkoutRetryDeadline();
  const createSession = (applyPromo: boolean) => {
    const discountCode = callerDiscountCode ?? (applyPromo && promo ? promo.discountCode : undefined);
    const sessionMetadata = applyPromo && promo ? { ...metadata, wm_promo: promo.id } : metadata;
    return runCheckoutWithRateLimitRetry(
      () =>
        createDodoCheckoutSession({
          product_cart: [{ product_id: args.productId, quantity: 1 }],
          return_url: returnUrl,
          ...(webCancellation
            ? { cancel_url: `https://www.worldmonitor.app/pro?wm_checkout_cancel=${encodeURIComponent(args.productId)}` }
            : {}),
          // Prefill the signed-in email and name so buyers don't retype them.
          // #2809 dropped this because Dodo made prefilled fields read-only;
          // the allow_customer_editing_* flags below keep both editable, so a
          // buyer can still bill a different address. Identity stays on
          // metadata.wm_user_id + HMAC signature, never on this email.
          ...checkoutCustomerPrefill(loginEmail, user.name),
          ...(discountCode ? { discount_code: discountCode } : {}),
          ...(Object.keys(sessionMetadata).length > 0 ? { metadata: sessionMetadata } : {}),
          ...(isPass
            ? { allowed_payment_method_types: [...PASS_PAYMENT_METHODS], billing_currency: PASS_BILLING_CURRENCY }
            : {}),
          // Country, plus state/ZIP only where tax needs them, instead of a
          // full street address.
          minimal_address: true,
          feature_flags: {
            // Dodo's hosted wallet-first flow. Keep channel and pass policies intact.
            ...(planKey === "pro_monthly" || planKey === "pro_annual" ? { single_page: true } : {}),
            allow_discount_code: true,
            allow_customer_editing_email: true,
            allow_customer_editing_name: true,
            allow_phone_number_collection: false,
          },
          customization: {
            theme: "dark",
          },
        }),
      {
        attemptTimeoutMs: CHECKOUT_PROVIDER_ATTEMPT_TIMEOUT_MS,
        deadlineMs,
        onRetry: (delayMs) =>
          console.warn(
            `[checkout] Dodo checkout failed for user=${user.userId} product=${args.productId}; retrying in ${delayMs}ms`,
          ),
      },
    );
  };

  try {
    let result: Awaited<ReturnType<typeof createSession>>;
    try {
      result = await createSession(promo !== null);
    } catch (err) {
      // Dodo refused our own promo code (expired early, exhausted, edited in
      // the dashboard). Sell at the list price rather than fail the checkout:
      // one more ladder without the code, inside the same time budget. A
      // caller-supplied code keeps the old behavior.
      if (!promo || !isDiscountRejection(err)) throw err;
      console.warn(
        `[checkout] promo_code_rejected promo=${promo.id} user=${user.userId} product=${args.productId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      result = await createSession(false);
    }
    if (isCheckoutTimedOutOutcome(result)) {
      await recordTerminalCheckoutTimeout(ctx, {
        userId: user.userId,
        productId: args.productId,
      });
      return result;
    }
    if (isCheckoutRateLimitedOutcome(result)) {
      console.warn(
        `[checkout] Dodo rate limited checkout creation for user=${user.userId} product=${args.productId} after bounded retry (<=${CHECKOUT_RATE_LIMIT_MAX_ATTEMPTS} attempts); retry after ${result.retryAfterSeconds}s`,
      );
      // The ladder's tail (#6698). This warn is per-occurrence and pages
      // nobody by design; the recorder below owns the RATE and escalates to
      // Convex auto-Sentry once a documented per-day/per-week threshold is
      // crossed. Awaited (not scheduled) so the count is durable before the
      // buyer's 429 is returned, and fail-open so a degraded alarm cannot
      // convert a retryable rate limit into a hard checkout failure.
      await recordTerminalCheckoutRateLimit(ctx, {
        userId: user.userId,
        productId: args.productId,
      });
      return result;
    }
    const { session_id: sessionId, ...session } = result;
    const eligible = !anonymousClaimToken && !args.checkoutChannel;
    const inBudget = Date.now() < attributionDeadline;
    if (eligible && (args.welcomeExperiment || args.authExperiment) && !inBudget) {
      console.warn("[checkout-session-log] attribution skipped: checkout budget elapsed");
    }
    await recordCreatedCheckoutSession(ctx, {
      userId: user.userId,
      productId: args.productId,
      ...(sessionId ? { sessionId } : {}),
      ...(args.checkoutChannel ? { checkoutChannel: args.checkoutChannel } : {}),
      ...(attributionSource ? { attributionSource } : {}),
      anonymous: anonymousClaimToken !== null,
      welcomeExperiment: eligible && inBudget ? args.welcomeExperiment : undefined,
      authExperiment: eligible && inBudget ? args.authExperiment : undefined,
    });
    return anonymousClaimToken
      ? { ...session, anonymous_claim_token: anonymousClaimToken }
      : session;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(
      `[checkout] createCheckout failed for user=${user.userId} product=${args.productId}: ${msg}`,
    );
    throw new ConvexError({ code: "CHECKOUT_FAILED" });
  }
}

// ---------------------------------------------------------------------------
// Internal action: called by /relay/create-checkout with trusted userId
// ---------------------------------------------------------------------------

// The edge handler forwards only normalized known keys; the values are
// re-validated again when stamped into provider metadata.
const acquisitionValidator = v.object({
  source: v.optional(v.string()),
  medium: v.optional(v.string()),
  campaign: v.optional(v.string()),
  referrer: v.optional(v.string()),
  landing: v.optional(v.string()),
  path: v.optional(v.string()),
  firstSeen: v.optional(v.string()),
});

export const internalCreateCheckout = internalAction({
  args: {
    userId: v.string(),
    email: v.optional(v.string()),
    name: v.optional(v.string()),
    productId: v.string(),
    returnUrl: v.optional(v.string()),
    discountCode: v.optional(v.string()),
    referralCode: v.optional(v.string()),
    attributionSource: v.optional(v.string()),
    /** Set only by the MCP edge relay; unlocks `offerChannel: "mcp"` plans. */
    checkoutChannel: v.optional(v.literal("mcp")),
    mcpClientSource: v.optional(v.string()),
    mcpClientName: v.optional(v.string()),
    acquisition: v.optional(acquisitionValidator),
    welcomeExperiment: v.optional(welcomeExperiment),
    authExperiment: v.optional(authExperiment),
    // "Start a new checkout anyway" — skips ONLY the pending-payment guard
    // (#4438). The subscription guard still applies.
    bypassPendingGuard: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    // Count admission time against optional analytics, without shortening
    // the provider retry budget or spending the edge relay's return margin.
    const attributionDeadline = Date.now() + CHECKOUT_RATE_LIMIT_RETRY_BUDGET_MS;
    if (!args.userId) {
      throw new ConvexError("userId is required");
    }
    requireCheckoutProduct(args.productId, args.checkoutChannel);
    // Passes and MCP-only offers are bound to a signed-in account, and an
    // anonymous buyer's claim moves subscriptions only.
    const targetPlanKey = resolveProductToPlan(args.productId);
    const isMcpOffer = Boolean(targetPlanKey && PRODUCT_CATALOG[targetPlanKey]?.offerChannel === "mcp");
    if (targetPlanKey && (PRODUCT_CATALOG[targetPlanKey]?.pass || isMcpOffer) && ANON_ID_V4_REGEX.test(args.userId)) {
      throw new ConvexError({
        code: "INVALID_CHECKOUT_PRODUCT",
        message: "Sign in to buy this product.",
      });
    }
    const bypassPendingGuard = Boolean(args.bypassPendingGuard) && !isMcpOffer;
    if (bypassPendingGuard) {
      // Audit trail: the user confirmed "start a new checkout anyway" past a
      // pending-payment block. Logged server-side so a future double-charge
      // investigation has the bypass record (#4438 review — the original
      // incident was undetected stacked payments).
      console.info(`[checkout] pending-payment guard bypassed user=${args.userId} product=${args.productId}`);
    }
    const [blocking, blockingEntitlement, pending] = await Promise.all([
      getCheckoutBlockingSubscription(ctx, args.userId, args.productId),
      isMcpOffer
        ? getCheckoutBlockingPaidEntitlement(ctx, args.userId)
        : Promise.resolve(null),
      bypassPendingGuard
        ? Promise.resolve(null)
        : getCheckoutBlockingPendingPayment(ctx, args.userId, args.productId),
    ]);
    if (blocking) {
      return buildBlockedCheckoutResponse(blocking);
    }
    if (blockingEntitlement) {
      return buildBlockedPaidEntitlementResponse(blockingEntitlement);
    }
    if (pending) {
      return buildPendingBlockedResponse(pending);
    }
    return _createCheckoutSession(
      ctx,
      {
        productId: args.productId,
        returnUrl: args.returnUrl,
        discountCode: args.discountCode,
        referralCode: args.referralCode,
        attributionSource: args.attributionSource,
        checkoutChannel: args.checkoutChannel,
        mcpClientSource: args.mcpClientSource,
        mcpClientName: args.mcpClientName,
        acquisition: args.acquisition,
        welcomeExperiment: args.welcomeExperiment,
        authExperiment: args.authExperiment,
      },
      {
        userId: args.userId,
        email: args.email,
        name: args.name,
      },
      attributionDeadline,
    );
  },
});
