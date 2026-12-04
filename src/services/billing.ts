/**
 * Frontend billing service with reactive ConvexClient subscription.
 *
 * Uses the shared ConvexClient singleton from convex-client.ts to avoid
 * duplicate WebSocket connections. Subscribes to real-time subscription
 * updates via Convex WebSocket. Falls back gracefully when VITE_CONVEX_URL
 * is not configured or ConvexClient is unavailable.
 *
 * Follows the same lazy reactive pattern as entitlements.ts.
 */

import { enqueueSentryCall } from '@/bootstrap/sentry-defer';
import {
  getConvexClient,
  getConvexApi,
  waitForConvexAuthForUser,
} from './convex-client';
import { getCurrentClerkUser } from './clerk';
import {
  assertAccountStillCurrent,
  isAccountStillCurrent,
  settleAccountOperation,
} from './account-operation';
import { extractBillingErrorKind } from './_billing-error';
import { openExternalUrl, prereserveExternalTab } from './external-navigation';
import type { Id } from '../../convex/_generated/dataModel';

export interface SubscriptionInfo {
  // Opaque Convex subscription-row identity for Pro Activation fire-once
  // keying. Optional across a mixed frontend/backend deploy; onboarding waits
  // for the updated response instead of persisting a provider billing id.
  activationKey?: string;
  // Server-derived markerless Pro Activation candidate: this subscription is
  // in its first billing cycle and has not already presented the flow. The
  // atomic claim re-checks delivery/API/MCP activation at mount time. Optional
  // across mixed frontend/backend deploys; missing fails closed.
  activationOnboardingEligible?: boolean;
  planKey: string;
  displayName: string;
  status: 'active' | 'on_hold' | 'cancelled' | 'expired';
  currentPeriodEnd: number; // epoch ms, renewal date
  // Cancelled in the Dodo portal but still `active` until currentPeriodEnd.
  // Optional across a mixed frontend/backend deploy.
  cancelAtPeriodEnd?: boolean;
  // #4771: verdict of the request-path renewal verification (#4770), null
  // when no verification episode is recorded. Drives the billing-aware
  // gating copy in billing-state.ts.
  renewalVerificationState: 'pending' | 'failed' | 'lapsed' | null;
  // The address billing mail (receipts, dunning) resolves to, and whether
  // Resend hard-bounced it. Optional across a mixed frontend/backend deploy;
  // missing reads as not bounced.
  billingEmail?: string | null;
  billingEmailBounced?: boolean;
}

// Module-level state
let currentSubscription: SubscriptionInfo | null = null;
let subscriptionLoaded = false;
const listeners = new Set<(sub: SubscriptionInfo | null) => void>();
let initialized = false;
let unsubscribeConvex: (() => void) | null = null;
let subscriptionGeneration = 0;

// Convex/Clerk bootstrap rarely rejects with a non-Error value (undefined, null, string).
// Sentry serializes those as synthetic `Error: undefined` with zero frames — uninvestigable.
// Normalize to a real Error carrying the offending value both in the message (for log/search)
// and as `cause` (for Sentry's structured display) so events remain debuggable (WORLDMONITOR-ND).
function normalizeCaughtError(action: string, err: unknown): Error {
  if (err instanceof Error) return err;
  // Chrome iOS / WKWebView: DOMException is not always `instanceof Error`, so
  // a SecurityError from window.open / location assignment fell through to the
  // synthetic "threw non-Error: …" branch below and titled its Sentry issue
  // after the wrapper rather than the fault (WORLDMONITOR-11D). Keep the
  // `[billing] <action>:` prefix every other error from this module carries —
  // without it the same fault produces two differently-shaped titles depending
  // on which branch caught it, and neither says where it happened.
  if (typeof DOMException !== 'undefined' && err instanceof DOMException) {
    return new Error(`[billing] ${action}: ${err.name}: ${err.message}`, { cause: err });
  }
  const rendered = err === undefined ? 'undefined' : String(err);
  return new Error(`[billing] ${action} threw non-Error: ${rendered}`, { cause: err });
}

function requireSignedInUserId(action: string): string {
  const userId = getCurrentClerkUser()?.id;
  if (!userId) throw new Error(`Sign in to ${action}.`);
  return userId;
}

async function requireCurrentConvexUser(
  userId: string,
  action: string,
): Promise<void> {
  if (!await waitForConvexAuthForUser(userId)) {
    // A failed or unconfirmed auth handshake for the same signed-in user is
    // not an account switch (Sentry WORLDMONITOR-1CP).
    assertAccountStillCurrent(userId, action);
    throw new Error(`Authentication unavailable while ${action}. Try again.`);
  }
  assertAccountStillCurrent(userId, action);
}

/**
 * Initialize the subscription watch for the authenticated user.
 * Idempotent -- calling multiple times is a no-op after the first.
 * Failures are logged but never thrown (dashboard must not break).
 */
export async function initSubscriptionWatch(
  _userId?: string,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  const generation = subscriptionGeneration;
  const isExpectedAccount = (): boolean => (
    generation === subscriptionGeneration
    && isCurrent() && (_userId === undefined || getCurrentClerkUser()?.id === _userId)
  );
  if (initialized || !isExpectedAccount()) return;

  try {
    // Start the API chunk now so it loads alongside the client chunk instead
    // of after it. A failed load is reported below, where it is awaited.
    const apiLoad = getConvexApi();
    apiLoad.catch(() => {});
    const client = await getConvexClient();
    if (!client) {
      console.warn('[billing] No VITE_CONVEX_URL -- skipping subscription watch');
      return;
    }

    const api = await apiLoad;
    if (!api) {
      console.warn('[billing] Could not load Convex API -- skipping subscription watch');
      return;
    }
    // Another initializer can attach while this one awaits the client/API.
    if (initialized || !isExpectedAccount()) return;

    const unsubscribe = client.onUpdate(
      api.payments.billing.getSubscriptionForUser,
      {},
      (result: SubscriptionInfo | null) => {
        if (!isExpectedAccount()) return;
        currentSubscription = result;
        subscriptionLoaded = true;
        notifySubscriptionListeners(result);
      },
      (err: Error) => {
        if (!isExpectedAccount()) return;
        console.warn('[billing] Subscription query error:', err.message);
        // Clear stale cached value so getSubscription() returns null (not old plan).
        currentSubscription = null;
        subscriptionLoaded = true;
        notifySubscriptionListeners(null);
      },
    );

    // onUpdate may synchronously notify a consumer that tears us down.
    if (!isExpectedAccount()) {
      unsubscribe();
      return;
    }
    unsubscribeConvex = unsubscribe;
    initialized = true;
  } catch (err) {
    console.error('[billing] Failed to initialize subscription watch:', err);
    // Do not rethrow -- billing service failure must not break the dashboard
    const initErr = normalizeCaughtError('initSubscriptionWatch', err);
    enqueueSentryCall((s) => s.captureException(
      initErr,
      { tags: { component: 'dodo-billing', action: 'initSubscriptionWatch' } },
    ));
  }
}

/** Deliver committed billing state to independent consumers even if one throws. */
function notifySubscriptionListeners(subscription: SubscriptionInfo | null): void {
  for (const cb of listeners) {
    try {
      cb(subscription);
    } catch (err) {
      console.warn('[billing] listener threw; continuing fan-out:', err);
    }
  }
}

/**
 * Register a callback for subscription changes.
 * If subscription state is already available, the callback fires immediately.
 * Returns an unsubscribe function.
 */
export function onSubscriptionChange(
  cb: (sub: SubscriptionInfo | null) => void,
): () => void {
  listeners.add(cb);

  // Late subscribers get the current value immediately (including null if loaded)
  if (subscriptionLoaded) {
    cb(currentSubscription);
  }

  return () => {
    listeners.delete(cb);
  };
}

/**
 * Tear down the subscription watch. Call from PanelLayout.destroy() for cleanup.
 */
export function destroySubscriptionWatch(): void {
  // Retire pending initialization and queued callbacks, including same-account rebinds.
  subscriptionGeneration += 1;
  if (unsubscribeConvex) {
    unsubscribeConvex();
    unsubscribeConvex = null;
  }
  initialized = false;
  subscriptionLoaded = false;
  currentSubscription = null;
  // Keep listeners intact — PanelLayout registers them once and expects them
  // to survive auth transitions. Only the Convex transport is torn down.
}

/**
 * Returns the current subscription info, or null if not yet loaded.
 */
export function getSubscription(): SubscriptionInfo | null {
  return currentSubscription;
}

/**
 * Whether the subscription watch has produced a value at least once (including
 * a legitimate `null` — no row, or a query error). Callers use this to tell an
 * unresolved watch apart from a settled "no subscription": `getSubscription()`
 * returns `null` in both cases, but only the settled null means the user truly
 * has no own subscription row (e.g. a Business Pro grant invitee).
 */
export function isSubscriptionLoaded(): boolean {
  return subscriptionLoaded;
}

export type ProActivationClaimOutcome =
  | 'claimed'
  | 'not_eligible'
  | 'already_presented'
  | 'already_claimed';

/**
 * Atomically re-check server-side activation state and reserve one markerless
 * presentation across devices.
 */
export async function claimProActivationPresentation(
  activationKey: string,
  claimNonce: string,
): Promise<ProActivationClaimOutcome> {
  const userId = requireSignedInUserId('claim Pro activation');
  const [client, api] = await Promise.all([getConvexClient(), getConvexApi()]);
  if (!client || !api) throw new Error('Convex unavailable');
  await requireCurrentConvexUser(userId, 'claiming Pro activation');
  const result = await settleAccountOperation(
    userId,
    'claiming Pro activation',
    () => client.mutation(
      (api as any).payments.billing.claimProActivationPresentation,
      { activationKey, claimNonce },
    ),
  ) as { status: ProActivationClaimOutcome };
  assertAccountStillCurrent(userId, 'claiming Pro activation');
  return result.status;
}

/** Mark a successful markerless claim as visibly presented. */
export async function confirmProActivationPresentation(
  activationKey: string,
  claimNonce: string,
): Promise<boolean> {
  const userId = requireSignedInUserId('confirm Pro activation');
  const [client, api] = await Promise.all([getConvexClient(), getConvexApi()]);
  if (!client || !api) throw new Error('Convex unavailable');
  await requireCurrentConvexUser(userId, 'confirming Pro activation');
  return settleAccountOperation(
    userId,
    'confirming Pro activation',
    () => client.mutation(
      (api as any).payments.billing.confirmProActivationPresentation,
      { activationKey, claimNonce, outcomeTrackingVersion: 1 },
    ) as Promise<boolean>,
  );
}

export type ProActivationDay0Outcome =
  | 'opened'
  | 'already_recorded'
  | 'not_eligible'
  | 'superseded';

/**
 * Open the day-0 (post-checkout) activation record (#5621).
 *
 * Not a lease: the welcome interstitial opens regardless of this call, which
 * exists only so the day-0 cohort has a server-side row instead of having to
 * be reconstructed from Umami sessions. `already_recorded` means an earlier
 * session already finalized this subscription's row, so outcome writes from
 * this one are expected to be rejected. `superseded` means a newer unfinished
 * session already owns the row, so this delayed opener must drop its snapshots.
 */
export async function openProActivationDay0Presentation(
  activationKey: string,
  claimNonce: string,
  sessionStartedAt: number,
): Promise<ProActivationDay0Outcome> {
  const userId = requireSignedInUserId('open Pro activation');
  const [client, api] = await Promise.all([getConvexClient(), getConvexApi()]);
  if (!client || !api) throw new Error('Convex unavailable');
  await requireCurrentConvexUser(userId, 'opening Pro activation');
  const result = await settleAccountOperation(
    userId,
    'opening Pro activation',
    () => client.mutation(
      (api as any).payments.billing.openProActivationDay0Presentation,
      { activationKey, claimNonce, sessionStartedAt },
    ),
  ) as { status: ProActivationDay0Outcome };
  assertAccountStillCurrent(userId, 'opening Pro activation');
  return result.status;
}

export type ProActivationOutcomeStepId = 'brief' | 'alerts' | 'power';

export interface ProActivationOutcomeSnapshot {
  /** Absent = the markerless retro backfill's row (#5621). */
  cohort?: 'day0';
  confirmedSteps: ProActivationOutcomeStepId[];
  skippedSteps: ProActivationOutcomeStepId[];
  /**
   * Steps the browser refused (a denied notification permission). Its own
   * bucket, not a widening of `skippedSteps` (#5617): without it, a denial is
   * byte-identical to a voluntary skip in the persisted record, so the
   * push-denial cohort cannot be sized after the fact. The mutation accepts it
   * as optional for mixed deploys; this client always sends it.
   */
  blockedSteps: ProActivationOutcomeStepId[];
  failedSteps: ProActivationOutcomeStepId[];
  revision: number;
  finalized: boolean;
}

/**
 * Persist one monotonic activation-outcome snapshot. The flow keeps this
 * best-effort and non-blocking, but errors propagate here so its bounded retry
 * loop can distinguish a transport failure from a server-side rejection.
 */
export async function recordProActivationOutcome(
  activationKey: string,
  claimNonce: string,
  outcome: ProActivationOutcomeSnapshot,
): Promise<boolean> {
  const userId = requireSignedInUserId('record Pro activation');
  const [client, api] = await Promise.all([getConvexClient(), getConvexApi()]);
  if (!client || !api) throw new Error('Convex unavailable');
  await requireCurrentConvexUser(userId, 'recording Pro activation');
  return settleAccountOperation(
    userId,
    'recording Pro activation',
    () => client.mutation(
      (api as any).payments.billing.recordProActivationOutcome,
      { activationKey, claimNonce, ...outcome },
    ) as Promise<boolean>,
  );
}

const DODO_PORTAL_FALLBACK_URL = 'https://customer.dodopayments.com';

/**
 * Open the Dodo Customer Portal in a new tab.
 *
 * Calls the Convex getCustomerPortalUrl action to get a personalized portal
 * session URL. Falls back to the generic Dodo customer portal on error.
 * Returns the URL that was opened (useful for agent/programmatic callers).
 */
/**
 * Pre-reserve a blank popup tab SYNCHRONOUSLY inside a click handler so
 * the async openBillingPortal() below can navigate into it without
 * tripping the popup blocker. Browsers only trust window.open() calls
 * that happen inside a user-gesture stack; after any await, the gesture
 * is spent and window.open() returns null (blocked). Callers MUST call
 * this synchronously BEFORE awaiting anything, then pass the returned
 * handle into openBillingPortal.
 *
 * Returns null on desktop, where the portal opens in the OS browser and
 * there is no popup to reserve (#5911).
 */
export function prereserveBillingPortalTab(): Window | null {
  return prereserveExternalTab();
}

export type OpenBillingPortalOutcome =
  | { outcome: 'opened'; url: string }
  /**
   * The portal session exists but nothing opened — the native handoff failed
   * and the browser fallback was blocked too. Distinct from `opened` because
   * a caller with a toast surface must not point the user at a window that
   * was never created (#6137).
   */
  | { outcome: 'open-failed'; url: string }
  | { outcome: 'no-customer' }
  | { outcome: 'account-changed' };

export async function openBillingPortal(
  preopened?: Window | null,
): Promise<OpenBillingPortalOutcome> {
  const reservedWin = preopened ?? null;
  // Desktop routes the portal to the OS browser via `open_url` instead of
  // navigating the WebView, which would replace the whole app with Dodo's
  // portal and strand the user with no chrome to get back (#5911).
  const navigate = async (url: string): Promise<OpenBillingPortalOutcome> => {
    // Branch on the outcome rather than assuming success. `openExternalUrl`
    // documents this as its contract: a swallowed failure that still claims
    // "opened" is worse than no message, because the caller then tells the
    // user to look at a window that does not exist.
    //
    // Never let a recoverable nav throw reject this promise: two CTA
    // callers invoke `void openBillingPortal(...)` with no .catch, and a
    // SecurityError on a reserved blank tab became WORLDMONITOR-11C.
    try {
      const navOutcome = await openExternalUrl(url, reservedWin);
      return navOutcome === 'failed'
        ? { outcome: 'open-failed', url }
        : { outcome: 'opened', url };
    } catch {
      return { outcome: 'open-failed', url };
    }
  };

  // NO_CUSTOMER means the user is entitled (comp grant, recently-restored
  // sub, or sub state where Dodo already purged the customer row) but no
  // Dodo customer record exists to open a portal session for. Navigating
  // them to the generic Dodo portal (`customer.dodopayments.com`) is
  // actively misleading — that portal won't recognise them. Close the
  // pre-reserved tab and return a typed outcome so callers with an
  // in-app toast surface (UnifiedSettings) can tell the user what
  // happened. Callers that don't handle the outcome silently drop the
  // pre-reserved tab — still better UX than landing in a stranger's
  // portal. WORLDMONITOR-R5.
  const closeReserved = (): void => {
    if (!reservedWin) return;
    try {
      if (!reservedWin.closed) reservedWin.close();
    } catch {
      try {
        reservedWin.close();
      } catch {
        // Chrome iOS can throw SecurityError on both `.closed` and `.close()`.
      }
    }
  };

  const userId = getCurrentClerkUser()?.id;
  if (!userId) return await navigate(DODO_PORTAL_FALLBACK_URL);

  try {
    const client = await getConvexClient();
    assertAccountStillCurrent(userId, 'opening the billing portal');
    if (!client) {
      return await navigate(DODO_PORTAL_FALLBACK_URL);
    }

    const api = await getConvexApi();
    assertAccountStillCurrent(userId, 'opening the billing portal');
    if (!api) {
      return await navigate(DODO_PORTAL_FALLBACK_URL);
    }

    await requireCurrentConvexUser(userId, 'opening the billing portal');
    const result = await settleAccountOperation(
      userId,
      'opening the billing portal',
      () => client.action(api.payments.billing.getCustomerPortalUrl, {}),
    );
    assertAccountStillCurrent(userId, 'opening the billing portal');
    const url = (result?.portal_url as string | undefined) ?? DODO_PORTAL_FALLBACK_URL;
    // `return await` is load-bearing inside this try: `try { return p }` never
    // routes p's rejection to the catch below, so without it a throw from the
    // now-async navigate escapes openBillingPortal entirely — and two callers
    // invoke it as bare `void openBillingPortal(...)` with no .catch.
    return await navigate(url);
  } catch (err) {
    if (!isAccountStillCurrent(userId)) {
      closeReserved();
      return { outcome: 'account-changed' };
    }
    // Convex object-data ConvexError surfaces `err.data.kind` reliably on the
    // wire; string-data and plain-Error throws arrive as
    // `[Request ID: X] Server Error` with `err.data === undefined`. Read kind
    // and split severity: NO_CUSTOMER is EXPECTED for entitled users who
    // have no Dodo customer row, so it shouldn't drown real config/SDK bugs
    // in error-level alerts. Anything else (DODO_API_KEY_MISSING, Dodo SDK
    // throw, network failure, unknown shape) stays at the default `error`
    // level. WORLDMONITOR-R5.
    const kind = extractBillingErrorKind(err);
    const isNoCustomer = kind === 'NO_CUSTOMER';
    const level: 'warning' | 'error' = isNoCustomer ? 'warning' : 'error';
    const log = level === 'warning' ? console.warn : console.error;
    log('[billing] Failed to get customer portal URL:', err);
    const portalErr = normalizeCaughtError('openBillingPortal', err);
    const portalTags = {
      component: 'dodo-billing',
      action: 'openBillingPortal',
      ...(kind ? { billing_error_kind: kind } : {}),
    };
    enqueueSentryCall((s) => s.captureException(portalErr, { tags: portalTags, level }));
    if (isNoCustomer) {
      closeReserved();
      return { outcome: 'no-customer' };
    }
    // Same load-bearing `return await` as the try path: without it a throw
    // from navigate rejects openBillingPortal, and two callers use bare
    // `void openBillingPortal(...)` (WORLDMONITOR-11C).
    return await navigate(DODO_PORTAL_FALLBACK_URL);
  }
}

// ---------------------------------------------------------------------------
// Business Pro seat management (#4634/#4635)
// ---------------------------------------------------------------------------

export interface BusinessSeat {
  grantId: string;
  inviteeEmail: string;
  status: 'pending' | 'accepted' | 'revoked' | 'expired';
  createdAt: number;
  acceptedAt: number | null;
  expiresAt: number;
}

export interface ListBusinessSeatsResult {
  businessSubscriptionId: string | null;
  ownerDomain: string | null;
  ownerIsCorporateDomain: boolean;
  seats: BusinessSeat[];
}

/** List the caller's Business Pro seats. Only the owner sees their own grants. */
export async function listBusinessSeats(): Promise<ListBusinessSeatsResult> {
  const userId = getCurrentClerkUser()?.id;
  if (!userId) {
    return { businessSubscriptionId: null, ownerDomain: null, ownerIsCorporateDomain: false, seats: [] };
  }
  const [client, api] = await Promise.all([getConvexClient(), getConvexApi()]);
  if (!client || !api) {
    return { businessSubscriptionId: null, ownerDomain: null, ownerIsCorporateDomain: false, seats: [] };
  }
  if (!await waitForConvexAuthForUser(userId)) {
    assertAccountStillCurrent(userId, 'loading Business Pro seats');
    throw new Error('Authentication unavailable while loading Business Pro seats. Try again.');
  }
  return settleAccountOperation(
    userId,
    'loading Business Pro seats',
    () => client.query(api.payments.businessSeats.listSeats, {}),
  );
}

/** Invite up to 4 teammates at any corporate email domain to Business Pro seats. */
export async function inviteBusinessSeats(emails: string[]): Promise<{
  invited: Array<{ email: string; grantId: string; status: 'created' | 'already_pending' | 'already_accepted' }>;
}> {
  const userId = requireSignedInUserId('invite Business Pro seats');
  const [client, api] = await Promise.all([getConvexClient(), getConvexApi()]);
  if (!client || !api) throw new Error('Convex unavailable');
  await requireCurrentConvexUser(userId, 'inviting Business Pro seats');
  return settleAccountOperation(
    userId,
    'inviting Business Pro seats',
    () => client.mutation(api.payments.businessSeats.inviteSeats, { emails }),
  );
}

/** Remove a Business Pro seat (owner-only). */
export async function removeBusinessSeat(
  grantId: string,
): Promise<{ ok: true; status: 'revoked' | 'already_inactive' }> {
  const userId = requireSignedInUserId('remove a Business Pro seat');
  const [client, api] = await Promise.all([getConvexClient(), getConvexApi()]);
  if (!client || !api) throw new Error('Convex unavailable');
  await requireCurrentConvexUser(userId, 'removing a Business Pro seat');
  return settleAccountOperation(
    userId,
    'removing a Business Pro seat',
    () => client.mutation(
      api.payments.businessSeats.removeSeat,
      { grantId: grantId as Id<'businessProGrants'> },
    ),
  );
}

/**
 * Replace the billing email at Dodo and locally. Rejects with a ConvexError
 * whose `data.kind` (INVALID_EMAIL, EMAIL_SUPPRESSED, NO_CUSTOMER,
 * DODO_CUSTOMER_UPDATE_ERROR) the banner maps to inline copy.
 */
export async function updateBillingEmail(email: string): Promise<{ email: string }> {
  const userId = requireSignedInUserId('update the billing email');
  const [client, api] = await Promise.all([getConvexClient(), getConvexApi()]);
  if (!client || !api) throw new Error('Convex unavailable');
  await requireCurrentConvexUser(userId, 'updating the billing email');
  return settleAccountOperation(
    userId,
    'updating the billing email',
    () => client.action(api.payments.billing.updateBillingEmail, { email }),
  );
}

export type ProBusinessUpgradeResponse =
  | {
      kind: 'preview';
      fromPlanKey: string;
      toPlanKey: string;
      chargeAmount: number;
      currency: string;
      renewalAmount: number | null;
      renewalCurrency: string | null;
      renewalDate: string | null;
      billingPeriod: 'monthly' | 'annual';
      /** The quote carries the running offer's code; the Pro Yearly confirm echoes it. Optional across a mixed deploy. */
      discounted?: boolean;
      /** Dodo's whole percent off the first period on a discounted quote, else null. */
      percentOff?: number | null;
      /** Pro Yearly quotes: the server takes listPrice and the accepted charge. */
      acceptsQuoteGuards?: boolean;
      /** The offer runs, but this quote is at list price. */
      offerNotApplied?: boolean;
    }
  | { kind: 'upgraded'; fromPlanKey: string; toPlanKey: string }
  /** API Starter previews: no Pro to switch, so API Starter is bought as a new plan. */
  | { kind: 'not_switchable'; reason: 'NO_UPGRADEABLE_PRO' | 'ALREADY_API_PLAN' | 'ACCOUNT_DELETION_IN_PROGRESS' };

/**
 * Preview (confirm=false) or apply (confirm=true) the in-place Pro → Pro
 * Business upgrade. Rejects with a ConvexError whose `data.kind`
 * (NO_UPGRADEABLE_PRO, ALREADY_PRO_BUSINESS, PRO_CANCEL_SCHEDULED, UPGRADE_IN_PROGRESS,
 * UPGRADE_RATE_LIMITED,
 * DODO_PLAN_CHANGE_ERROR, ...) the checkout dialog maps to copy.
 */
export async function requestProBusinessUpgrade(confirm: boolean): Promise<ProBusinessUpgradeResponse> {
  const userId = requireSignedInUserId('upgrade to Pro Business');
  const [client, api] = await Promise.all([getConvexClient(), getConvexApi()]);
  if (!client || !api) throw new Error('Convex unavailable');
  await requireCurrentConvexUser(userId, 'upgrading to Pro Business');
  return settleAccountOperation(
    userId,
    'upgrading to Pro Business',
    () => client.action(api.payments.billing.upgradeToProBusiness, { confirm }),
  );
}

/**
 * Preview or apply the in-place Pro Monthly → Pro Yearly switch. The confirm
 * passes the quote's `discounted` flag, and the quote's charge when the server
 * checks it; the server refuses with PROMO_ENDED, PROMO_CODE_REJECTED or
 * CHARGE_CHANGED when that price no longer holds, and with
 * PLAN_CHANGE_QUOTE_REQUIRED when the flag is missing.
 */
export async function requestProAnnualSwitch(
  request:
    | { confirm: false; listPrice?: true }
    | { confirm: true; discounted: boolean; acceptedChargeAmount?: number; acceptedChargeCurrency?: string },
): Promise<ProBusinessUpgradeResponse> {
  const userId = requireSignedInUserId('switch to Pro Yearly');
  const [client, api] = await Promise.all([getConvexClient(), getConvexApi()]);
  if (!client || !api) throw new Error('Convex unavailable');
  await requireCurrentConvexUser(userId, 'switching to Pro Yearly');
  return settleAccountOperation(
    userId,
    'switching to Pro Yearly',
    // Its own action: a Convex deployment that predates the switch has none,
    // so the call fails instead of running a Pro Business upgrade.
    () => client.action(api.payments.billing.switchToProAnnual, request),
  );
}

/** The signed-in user's open cancel save offer (USD cents), or null. */
export interface CancelSaveOffer {
  priceCents: number;
  listCents: number;
  offerEndsAt: number;
}

/**
 * The open cancel save offer, or null when the lookup finds none (or nobody is
 * signed in). Rejects when the lookup cannot run yet, so the caller can retry.
 */
export async function fetchCancelSaveOffer(): Promise<CancelSaveOffer | null> {
  const userId = getCurrentClerkUser()?.id;
  if (!userId) return null;
  const [client, api] = await Promise.all([getConvexClient(), getConvexApi()]);
  if (!client || !api) throw new Error('save offer lookup: Convex client unavailable');
  if (!await waitForConvexAuthForUser(userId)) throw new Error('save offer lookup: sign-in not ready');
  return settleAccountOperation(
    userId,
    'loading your offer',
    () => client.query(api.payments.cancelSaveOffer.getMySaveOffer, {}),
  );
}

/**
 * Preview or apply the cancel save offer: Pro Monthly with a cancellation
 * scheduled → Pro Yearly at the offer price, then the cancellation is
 * withdrawn. Every confirm names the charge the quote showed.
 */
export async function requestProAnnualSaveSwitch(
  request:
    | { confirm: false }
    | { confirm: true; acceptedChargeAmount: number; acceptedChargeCurrency: string },
): Promise<ProBusinessUpgradeResponse> {
  const userId = requireSignedInUserId('switch to Pro Yearly');
  const [client, api] = await Promise.all([getConvexClient(), getConvexApi()]);
  if (!client || !api) throw new Error('Convex unavailable');
  await requireCurrentConvexUser(userId, 'switching to Pro Yearly');
  return settleAccountOperation(
    userId,
    'switching to Pro Yearly',
    () => client.action(api.payments.billing.switchToProAnnualSaveOffer, request),
  );
}

/**
 * Preview or apply the in-place individual Pro → API Starter switch. Every
 * confirm names the charge the quote showed; the server refuses a higher one
 * with CHARGE_CHANGED. A preview for an account with no Pro to switch resolves
 * { kind: 'not_switchable' }; a Convex deployed before that answer throws
 * NO_UPGRADEABLE_PRO or ALREADY_API_PLAN instead.
 */
export async function requestApiStarterSwitch(
  request:
    | { confirm: false }
    | { confirm: true; acceptedChargeAmount: number; acceptedChargeCurrency: string },
): Promise<ProBusinessUpgradeResponse> {
  const userId = requireSignedInUserId('switch to API Starter');
  const [client, api] = await Promise.all([getConvexClient(), getConvexApi()]);
  if (!client || !api) throw new Error('Convex unavailable');
  await requireCurrentConvexUser(userId, 'switching to API Starter');
  return settleAccountOperation(
    userId,
    'switching to API Starter',
    // Its own action: a Convex deployment that predates the switch has none,
    // so the call fails and the caller continues to the normal checkout.
    () => client.action(api.payments.billing.switchToApiStarter, request),
  );
}

export interface EnterpriseSeat {
  memberId: string;
  email: string | null;
  status: 'active' | 'pending' | 'expired';
  role: 'admin' | 'member';
  isSelf: boolean;
  invitedAt: number | null;
  joinedAt: number | null;
  inviteExpiresAt: number | null;
  /** The invite email could not be sent; withdraw and invite again. */
  emailFailed: boolean;
}

export interface EnterpriseSeatsView {
  accountName: string;
  isAdmin: boolean;
  seatCap: number;
  seatsUsed: number;
  contractEnd: number;
  contractEnded: boolean;
  /** The full roster for the admin; empty for other members. */
  seats: EnterpriseSeat[];
}

/** The caller's Enterprise account seat view, or null when they are not an active member. */
export async function listEnterpriseSeats(): Promise<EnterpriseSeatsView | null> {
  const userId = getCurrentClerkUser()?.id;
  if (!userId) return null;
  const [client, api] = await Promise.all([getConvexClient(), getConvexApi()]);
  if (!client || !api) return null;
  if (!await waitForConvexAuthForUser(userId)) {
    assertAccountStillCurrent(userId, 'loading Enterprise seats');
    throw new Error('Authentication unavailable while loading Enterprise seats. Try again.');
  }
  return settleAccountOperation(
    userId,
    'loading Enterprise seats',
    () => client.query(api.enterpriseSeats.listMySeats, {}),
  );
}

/** Admin-only: invite people to the Enterprise account by email. */
export async function inviteEnterpriseMembers(emails: string[]): Promise<{
  invited: Array<{ email: string; memberId: string; status: 'created' | 'already_pending' | 'already_active' }>;
}> {
  const userId = requireSignedInUserId('invite people to the Enterprise account');
  const [client, api] = await Promise.all([getConvexClient(), getConvexApi()]);
  if (!client || !api) throw new Error('Convex unavailable');
  await requireCurrentConvexUser(userId, 'inviting people to the Enterprise account');
  return settleAccountOperation(
    userId,
    'inviting people to the Enterprise account',
    () => client.mutation(api.enterpriseSeats.inviteMembers, { emails }),
  );
}

/** Admin-only: remove a member or withdraw an invite. */
export async function removeEnterpriseMember(
  memberId: string,
): Promise<{ ok: true; status: 'removed' | 'already_removed' }> {
  const userId = requireSignedInUserId('remove an Enterprise member');
  const [client, api] = await Promise.all([getConvexClient(), getConvexApi()]);
  if (!client || !api) throw new Error('Convex unavailable');
  await requireCurrentConvexUser(userId, 'removing an Enterprise member');
  return settleAccountOperation(
    userId,
    'removing an Enterprise member',
    () => client.mutation(
      api.enterpriseSeats.removeMember,
      { memberId: memberId as Id<'enterpriseMembers'> },
    ),
  );
}

/** Enterprise Managed Auth settings, shown to the Enterprise account admin only. */
export interface EnterpriseEmaSettings {
  /** The tenant ID Claude puts in assertions (`aud_tenant`): the account id. */
  tenantId: string;
  enabled: boolean;
  issuers: Array<{ issuer: string; createdAt: number }>;
}

/** The admin's Enterprise Managed Auth settings, or null for anyone else. */
export async function getEnterpriseEmaSettings(): Promise<EnterpriseEmaSettings | null> {
  const userId = getCurrentClerkUser()?.id;
  if (!userId) return null;
  const [client, api] = await Promise.all([getConvexClient(), getConvexApi()]);
  if (!client || !api) return null;
  if (!await waitForConvexAuthForUser(userId)) {
    assertAccountStillCurrent(userId, 'loading Enterprise Managed Auth settings');
    throw new Error('Authentication unavailable while loading Enterprise Managed Auth settings. Try again.');
  }
  return settleAccountOperation(
    userId,
    'loading Enterprise Managed Auth settings',
    () => client.query(api.enterpriseSeats.getMyEmaSettings, {}),
  );
}

/** Admin-only: turn Enterprise Managed Auth on or off for the account. */
export async function setEnterpriseEmaEnabled(enabled: boolean): Promise<{ enabled: boolean }> {
  const userId = requireSignedInUserId('change Enterprise Managed Auth');
  const [client, api] = await Promise.all([getConvexClient(), getConvexApi()]);
  if (!client || !api) throw new Error('Convex unavailable');
  await requireCurrentConvexUser(userId, 'changing Enterprise Managed Auth');
  return settleAccountOperation(
    userId,
    'changing Enterprise Managed Auth',
    () => client.mutation(api.enterpriseSeats.setEmaEnabled, { enabled }),
  );
}

/** Admin-only: trust a Claude issuer URL for Enterprise Managed Auth. */
export async function addEnterpriseEmaIssuer(issuer: string): Promise<{ status: 'added' | 'already_added' }> {
  const userId = requireSignedInUserId('add a trusted issuer');
  const [client, api] = await Promise.all([getConvexClient(), getConvexApi()]);
  if (!client || !api) throw new Error('Convex unavailable');
  await requireCurrentConvexUser(userId, 'adding a trusted issuer');
  return settleAccountOperation(
    userId,
    'adding a trusted issuer',
    () => client.mutation(api.enterpriseSeats.addEmaIssuer, { issuer }),
  );
}

/** Admin-only: stop trusting a Claude issuer URL. */
export async function removeEnterpriseEmaIssuer(issuer: string): Promise<{ removed: boolean }> {
  const userId = requireSignedInUserId('remove a trusted issuer');
  const [client, api] = await Promise.all([getConvexClient(), getConvexApi()]);
  if (!client || !api) throw new Error('Convex unavailable');
  await requireCurrentConvexUser(userId, 'removing a trusted issuer');
  return settleAccountOperation(
    userId,
    'removing a trusted issuer',
    () => client.mutation(api.enterpriseSeats.removeEmaIssuer, { issuer }),
  );
}

/** Accept a Business Pro seat invite using the token from the email link. */
export async function acceptBusinessInvite(grantId: string, token: string): Promise<void> {
  const userId = requireSignedInUserId('accept a Business Pro seat invite');
  const [client, api] = await Promise.all([getConvexClient(), getConvexApi()]);
  if (!client || !api) throw new Error('Convex unavailable');
  await requireCurrentConvexUser(userId, 'accepting a Business Pro seat invite');
  await settleAccountOperation(
    userId,
    'accepting a Business Pro seat invite',
    () => client.mutation(
      api.payments.businessSeats.acceptBusinessInvite,
      { grantId: grantId as Id<'businessProGrants'>, token },
    ),
  );
}
