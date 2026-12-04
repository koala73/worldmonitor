/**
 * Checkout orchestration service (vanilla TS dashboard).
 *
 * ACTIVE FLOW — redirect mode (#4449): `startCheckout(productId)` creates a Dodo
 * checkout session via the Convex createCheckout action and then navigates the
 * top window to Dodo's HOSTED checkout (`window.location.assign`). The overlay
 * iframe could not host Dodo's nested 3DS/fraud stack, so card payments hung at
 * "Processing…"; redirect runs 3DS/fraud unconstrained and #4447 returns the
 * buyer to `/dashboard?wm_checkout=return` to reconcile.
 *
 * UI code calls startCheckout(productId) -- everything else is internal.
 */

import type { DodoProductId } from '@/config/products';
import { enqueueSentryCall } from '@/bootstrap/sentry-defer';
import {
  openBillingPortal,
  prereserveBillingPortalTab,
  requestApiStarterSwitch,
  requestProAnnualSwitch,
  requestProBusinessUpgrade,
} from './billing';
import {
  getClerkHydrationError,
  getClerkToken,
  getCurrentClerkUser,
  initClerk,
  isClerkAuthEnabled,
  isClerkReady,
  openSignIn,
} from './clerk';
import { getAuthState, subscribeAuthState } from './auth-state';
import { saveCheckoutAttempt, clearCheckoutAttempt } from './checkout-attempt';
import { safeHostedCheckoutUrl } from './hosted-checkout-url';
import {
  classifyHttpCheckoutError,
  classifySyntheticCheckoutError,
  classifyThrownCheckoutError,
  parseCheckoutErrorBody,
  parseCheckoutSuccessBody,
  snapshotUpstreamBodyKeys,
  snapshotUpstreamResponse,
  UNUSABLE_SUCCESS_BODY_MESSAGE,
  type CheckoutError,
  type CheckoutErrorCode,
  type UpstreamSnapshot,
} from './checkout-errors';
import { showCheckoutErrorToast } from './checkout-error-toast';
import {
  createDefaultCheckoutTransportDeps,
  postCreateCheckout,
} from './checkout-transport';
import { runNoUserPath } from './checkout-no-user-policy';
import {
  buildCheckoutReportFingerprint,
  buildCheckoutReportTags,
  shouldSkipSentryForAction,
} from './checkout-sentry-policy';
import {
  getEntitlementState,
  getEntitlementVerificationStatus,
  isEntitled,
  onEntitlementChange,
} from './entitlements';
import {
  CLASSIC_AUTO_DISMISS_MS,
  CLERK_HYDRATION_RETRY_DELAYS_MS,
  ENTITLEMENT_POLL_MS,
  EXTENDED_UNLOCK_TIMEOUT_MS,
  LATE_ACTIVATION_GRACE_MS,
  SIGN_IN_REQUIRED_SETTLE_MS,
  maskEmail,
  setCheckoutActivationPending,
  type CheckoutSuccessBannerState,
} from './checkout-banner-state';
import {
  startEntitlementWait,
  type EntitlementWaitTimeoutReason,
} from './checkout-entitlement-wait';
import { isAffiliateCode, loadActiveReferral } from './referral-capture';
import {
  trackCheckoutEntitlementTimeout,
  trackCheckoutStart,
  trackCheckoutUnavailable,
  type CheckoutAttribution,
  type CheckoutContext,
  type CheckoutSurface,
} from './analytics';
import {
  buildAttributedProUrl,
  parseCheckoutContext,
  resolveCheckoutContext,
} from '../../shared/checkout-attribution';
import { resolveDashboardCheckoutFallbackUrl } from '../../shared/checkout-api-origin';
import {
  classifyCheckoutUnavailableHttpStatus,
  classifyCheckoutUnavailableThrown,
} from '../../shared/checkout-unavailable-telemetry';
import { showDuplicateSubscriptionDialog } from './checkout-duplicate-dialog';
import { showCheckoutConfirmDialog } from './checkout-dialog-factory';
import { extractBillingErrorKind } from './_billing-error';
import { showCheckoutPendingDialog } from './checkout-pending-dialog';
import { resolvePlanDisplayName } from './checkout-plan-names';
import {
  buildDashboardCheckoutReturnUrl,
  DESKTOP_CHECKOUT_SOURCE,
  resolveCheckoutReturnOrigin,
} from './checkout-return-url';
import { WEB_APP_ORIGIN } from '@/config/web-origin';
import { openExternalUrl } from './external-navigation';
import { isDesktopRuntime } from './desktop-runtime';
import { showToast } from '@/utils/toast';
import { saveAnonClaimToken } from './anonymous-identity-storage';

export {
  EXTENDED_UNLOCK_TIMEOUT_MS,
  maskEmail,
  type CheckoutSuccessBannerState,
} from './checkout-banner-state';

export {
  saveCheckoutAttempt,
  loadCheckoutAttempt,
  clearCheckoutAttempt,
  type CheckoutAttempt,
  type CheckoutAttemptClearReason,
} from './checkout-attempt';

const CHECKOUT_PRODUCT_PARAM = 'checkoutProduct';
const CHECKOUT_REFERRAL_PARAM = 'checkoutReferral';
const CHECKOUT_DISCOUNT_PARAM = 'checkoutDiscount';
const PENDING_CHECKOUT_KEY = 'wm-pending-checkout';
const POST_CHECKOUT_FLAG_KEY = 'wm-post-checkout';

/**
 * The desktop "return to app" step (#5911). Handing checkout to the OS
 * browser is otherwise indistinguishable from a dead click: the app window
 * stays exactly as it was while the browser comes forward somewhere else, or
 * not at all when the app is fullscreen. The message also states the return
 * contract — nothing redirects back into the app, Pro arrives over the live
 * entitlement subscription — so the buyer knows there is nothing to do here
 * but wait.
 */
/**
 * Send the user to a worldmonitor.app surface the way the runtime expects:
 * the OS browser on desktop, a top-window navigation on web. Every exit from
 * this file that used to `window.location.assign` a web URL goes through
 * here, so the desktop rule cannot be fixed on one path and missed on its
 * siblings (#5911).
 */
function navigateToWebSurface(url: string): void {
  if (isDesktopRuntime()) {
    void openExternalUrl(url, null, { desktopPopupFallback: false });
    return;
  }
  window.location.assign(url);
}

export const DESKTOP_CHECKOUT_HANDOFF_MESSAGE =
  'Checkout opened in your browser. Finish payment there, then come back — Pro unlocks here automatically.';

/**
 * Consume a legacy overlay-return flag from an existing tab. Hosted checkout
 * does not write this flag; its return state is handled by handleCheckoutReturn.
 */
export function consumePostCheckoutFlag(): boolean {
  try {
    if (sessionStorage.getItem(POST_CHECKOUT_FLAG_KEY) === '1') {
      sessionStorage.removeItem(POST_CHECKOUT_FLAG_KEY);
      return true;
    }
  } catch {
    // Private browsing / storage disabled — fall through to false.
  }
  return false;
}

interface PendingCheckoutIntent {
  productId: string;
  referralCode?: string;
  discountCode?: string;
  /** Validated checkout origin that survives sign-in without losing preview attribution. */
  checkoutContext?: CheckoutContext;
  /**
   * User id who saved this intent, or null if saved anonymously (the
   * common "click Buy, get sign-in modal" path). On resume, we only
   * fire the auto-checkout if:
   *   - savedByUserId === current user id (mid-flow redirect return), OR
   *   - savedByUserId === null AND current user is authenticated
   *     (anonymous intent → user just signed up/in — THIS IS the
   *     auto-resume case)
   * Anything else (A saved, B is now signed in) is a cross-user leak
   * and the intent is discarded.
   */
  savedByUserId?: string | null;
  /**
   * Unix-ms when this intent was saved. Stale intents (closed Clerk
   * modal without signing in, then hours later another sign-in for
   * unrelated reasons) must not auto-resume checkout — the user's
   * intent to buy has expired. Loaders apply PENDING_INTENT_TTL_MS
   * and discard anything older.
   */
  savedAt?: number;
}

/**
 * Max age of a saved pending-checkout intent before auto-resume is
 * suppressed. 15 minutes covers a typical sign-in round-trip (read
 * the dialog, switch to password manager, go through verification)
 * without leaking into the "unrelated sign-in much later" case that
 * previously fired a stale checkout. Matches the "user walked away
 * from the flow" threshold — longer than that and we treat a later
 * sign-in as unrelated.
 */
const PENDING_INTENT_TTL_MS = 15 * 60 * 1000;

let _watchersInitialized = false;
let _pendingCheckoutRevision = 0;

function loadPendingCheckoutIntent(): PendingCheckoutIntent | null {
  try {
    const raw = sessionStorage.getItem(PENDING_CHECKOUT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PendingCheckoutIntent;
    // TTL gate: reject-and-clear anything older than PENDING_INTENT_TTL_MS.
    // Covers the "user closed Clerk modal without signing in, signed in
    // hours later for an unrelated reason" leak. No savedAt means it's
    // a pre-TTL intent from a prior session — treat as expired too.
    if (typeof parsed.savedAt !== 'number' || Date.now() - parsed.savedAt > PENDING_INTENT_TTL_MS) {
      clearPendingCheckoutIntent();
      return null;
    }
    return {
      ...parsed,
      checkoutContext: parseCheckoutContext(parsed.checkoutContext) ?? undefined,
    };
  } catch {
    return null;
  }
}

function savePendingCheckoutIntent(intent: PendingCheckoutIntent): void {
  _pendingCheckoutRevision++;
  try {
    // Stamp savedAt at write time so the TTL gate in the loader has
    // something to check. Caller's own savedAt (if any) is preserved
    // in case they want to record an earlier timestamp.
    const stamped: PendingCheckoutIntent = {
      ...intent,
      savedAt: intent.savedAt ?? Date.now(),
    };
    sessionStorage.setItem(PENDING_CHECKOUT_KEY, JSON.stringify(stamped));
  } catch {
    // Ignore storage failures; the current page load still has the URL params.
  }
}

async function parseStoredDodoProductId(value: string): Promise<DodoProductId | null> {
  const { parseDodoProductId } = await import('@/config/products');
  return parseDodoProductId(value);
}

function clearPendingCheckoutIntent(): void {
  _pendingCheckoutRevision++;
  try {
    sessionStorage.removeItem(PENDING_CHECKOUT_KEY);
  } catch {
    // Ignore storage failures.
  }
}

/**
 * Wire lifecycle watchers that need to fire outside the direct
 * startCheckout() call path. Idempotent.
 *
 * Clears per-session checkout state on ANY user-id change:
 *   - null → user (sign-in): nothing to clear, but initialize baseline.
 *   - user → null (sign-out): wipe state so the next user doesn't
 *     inherit it.
 *   - userA → userB (account switch, Clerk session swap, SSO
 *     re-attribution): also wipe — accidentally showing user B a retry
 *     button for user A's failed Pro checkout is worse than losing
 *     retry context.
 *
 * The `auth-state` subscription fires immediately with the current
 * session on subscribe, so we track the previously-observed id to
 * distinguish real transitions from the initial snapshot.
 */
export function initCheckoutWatchers(): void {
  if (_watchersInitialized) return;
  _watchersInitialized = true;

  let _lastUserId: string | null = null;
  let _initialized = false;
  subscribeAuthState((state) => {
    const nextId = state.user?.id ?? null;
    if (!_initialized) {
      _initialized = true;
      _lastUserId = nextId;
      // Defensive sweep on first snapshot: if the tab loads signed-out,
      // there's no legitimate owner for any prior checkout state — wipe
      // pending/post-checkout/attempt so a stale marker from a previous
      // user (closed tab, session expiry, account switch before reload)
      // can't leak into the next signed-in user's session. Signed-in
      // loads preserve state because that user may be returning from a
      // Dodo redirect mid-flow.
      if (nextId === null) {
        clearCheckoutAttempt('signout');
        clearPendingCheckoutIntent();
        try { sessionStorage.removeItem(POST_CHECKOUT_FLAG_KEY); } catch { /* ignore */ }
      }
      return;
    }
    if (nextId !== _lastUserId) {
      const isSignIn = _lastUserId === null && nextId !== null;
      if (isSignIn) {
        // null→user transition is a sign-IN, NOT a sign-OUT. The whole
        // point of pending/attempt state is to survive a sign-in so the
        // post-auth auto-resume listener can fire the deferred checkout.
        // Clearing here would race the resume listener and kill the
        // flow — reviewer flagged this as a subscriber-order bug.
        // Do NOT clear pending / post-checkout on sign-in.
      } else {
        // Everything else — sign-out, account switch (A→B), session
        // rotation — must wipe all checkout state so the next user
        // never inherits the previous user's intent/flag/attempt.
        clearCheckoutAttempt('signout');
        clearPendingCheckoutIntent();
        try { sessionStorage.removeItem(POST_CHECKOUT_FLAG_KEY); } catch { /* ignore */ }
      }
    }
    _lastUserId = nextId;
  });
}

export function capturePendingCheckoutIntentFromUrl(): PendingCheckoutIntent | null {
  const url = new URL(window.location.href);
  const productId = url.searchParams.get(CHECKOUT_PRODUCT_PARAM);
  if (!productId) return null;

  console.log(`[checkout] Captured intent from URL: product=${productId}`);

  const intent: PendingCheckoutIntent = {
    productId,
    referralCode: url.searchParams.get(CHECKOUT_REFERRAL_PARAM) ?? undefined,
    discountCode: url.searchParams.get(CHECKOUT_DISCOUNT_PARAM) ?? undefined,
    // Stamp the owning user id at save time so a later load in the
    // same tab by a different user can discard this intent instead of
    // auto-resuming it. null = saved anonymously (the click-sign-in
    // flow), which is fair game for the first signed-in user.
    savedByUserId: getCurrentClerkUser()?.id ?? null,
  };
  savePendingCheckoutIntent(intent);
  // /pro-origin intent captured here also populates the failure-retry
  // record so a decline on this session's checkout can retry cross-origin.
  saveCheckoutAttempt({
    version: 2,
    productId,
    referralCode: intent.referralCode,
    discountCode: intent.discountCode,
    startedAt: Date.now(),
    context: resolveCheckoutContext({ surface: 'dashboard' }),
  });

  url.searchParams.delete(CHECKOUT_PRODUCT_PARAM);
  url.searchParams.delete(CHECKOUT_REFERRAL_PARAM);
  url.searchParams.delete(CHECKOUT_DISCOUNT_PARAM);
  const cleanUrl = url.pathname + (url.searchParams.toString() ? `?${url.searchParams.toString()}` : '') + url.hash;
  window.history.replaceState({}, '', cleanUrl);

  return intent;
}

export async function resumePendingCheckout(options?: {
  openAuth?: () => void;
}): Promise<boolean> {
  const intent = loadPendingCheckoutIntent();
  if (!intent) {
    console.log('[checkout] resumePendingCheckout: no pending intent');
    return false;
  }

  const clerkUser = getCurrentClerkUser();
  console.log(`[checkout] resumePendingCheckout: intent=${intent.productId}, clerkUser=${clerkUser?.id ?? 'null'}, savedBy=${intent.savedByUserId ?? 'anon'}, hasOpenAuth=${!!options?.openAuth}`);

  if (!clerkUser?.id) {
    console.log('[checkout] resumePendingCheckout: no Clerk user, opening auth');
    options?.openAuth?.();
    return false;
  }

  // Cross-user leak guard: drop the intent if it was saved by a
  // different signed-in user. Anonymous saves (savedByUserId === null
  // OR missing for legacy intents pre-fix) are fair game for the
  // now-signed-in user — that's the auto-resume case.
  const savedBy = intent.savedByUserId;
  if (savedBy != null && savedBy !== clerkUser.id) {
    console.log('[checkout] resumePendingCheckout: intent belongs to different user, discarding');
    clearPendingCheckoutIntent();
    return false;
  }

  const revision = _pendingCheckoutRevision;
  const isCurrentIntent = () => (
    revision === _pendingCheckoutRevision && getCurrentClerkUser()?.id === clerkUser.id
  );
  let productId: DodoProductId | null;
  try {
    productId = await parseStoredDodoProductId(intent.productId);
  } catch (err) {
    if (isCurrentIntent()) {
      const error = classifyThrownCheckoutError(err);
      reportCheckoutError(error, { productId: intent.productId, action: 'exception' }, err);
      renderCheckoutErrorSurface(error, false, intent.checkoutContext);
    }
    return false;
  }
  if (!isCurrentIntent()) return false;
  if (!productId) {
    clearPendingCheckoutIntent();
    renderCheckoutErrorSurface(classifySyntheticCheckoutError('invalid_product'), false, intent.checkoutContext);
    return false;
  }

  console.log(`[checkout] resumePendingCheckout: starting checkout for ${productId}`);
  const success = await startCheckout(
    productId,
    {
      referralCode: intent.referralCode,
      discountCode: intent.discountCode,
    },
    {
      fallbackToPricingPage: false,
      analyticsSurface: 'dashboard-resume',
      checkoutContext: intent.checkoutContext,
    },
  );
  if (success) clearPendingCheckoutIntent();
  return success;
}

let _checkoutInFlight = false;
let _checkoutRateLimitedUntilMs = 0;
/**
 * Why the cooldown above is running. The pre-flight gate replays a synthesized
 * error to explain the wait, so it has to know which one: a 429 and the edge's
 * idempotency conflict both name a wait, and telling a buyer mid-conflict that
 * they are "rate limited" is the same false message the conflict branch in
 * `checkout-errors.ts` exists to avoid.
 */
let _checkoutCooldownCause: 'rate_limited' | 'idempotency_conflict' = 'rate_limited';

function checkoutRateLimitRemainingSeconds(): number {
  return Math.max(0, Math.ceil((_checkoutRateLimitedUntilMs - Date.now()) / 1000));
}

/**
 * True when the checkout being blocked was for a Pro Business product — the
 * one duplicate-subscription 409 that needs guided upgrade copy instead of the
 * billing-portal line (Pro and Pro Business are separate Dodo products, so the
 * portal cannot perform the change).
 *
 * The product ids arrive via a DYNAMIC import on purpose: this module sits in
 * the eager dashboard graph (panel-layout imports it statically) and
 * tests/dashboard-eager-chunks.test.mjs requires the `products` chunk to stay
 * off that graph — the same reason every other client consumer lazy-loads it.
 * A failed load falls back to the generic copy rather than blocking the dialog.
 */
async function isProYearlyCheckoutTarget(productId: string): Promise<boolean> {
  try {
    const { DODO_PRODUCTS } = await import('@/config/products');
    return productId === DODO_PRODUCTS.PRO_ANNUAL;
  } catch {
    return false;
  }
}

function openPortalFromDialog(): void {
  const reservedWin = prereserveBillingPortalTab();
  void openBillingPortal(reservedWin);
}

function reportPlanChangeError(action: string, err: unknown): void {
  const kind = extractBillingErrorKind(err);
  enqueueSentryCall((s) => s.captureException(err instanceof Error ? err : new Error(String(err)), {
    tags: { component: 'dodo-billing', action, ...(kind ? { billing_error_kind: kind } : {}) },
    level: 'warning',
  }));
}

/**
 * In-place Pro Monthly → Pro Yearly switch, with the running offer applied.
 * Reached from Settings (an active Pro Monthly) and from the checkout 409 when
 * a Pro Monthly subscriber starts a Pro Yearly checkout. `fallback` runs when
 * no quote comes back.
 */
export async function startProAnnualSwitch(
  planKey: unknown,
  fallback: () => void,
  /** Settings returns focus to its switch button; the checkout 409 path passes nothing. */
  onDismiss?: () => void,
): Promise<void> {
  // A failed chunk load (stale deploy, flaky network) still reaches the fallback.
  const [flowModule, i18n] = await Promise.all([
    import('./pro-business-upgrade-dialog').catch(() => null),
    // Already loaded by the app; dynamic so node suites that load checkout skip i18next.
    import('./i18n').catch(() => null),
  ]);
  if (!flowModule || !i18n) {
    fallback();
    return;
  }
  await flowModule.runProAnnualSwitchFlow({
    translate: i18n.t,
    locale: i18n.getLocale(),
    planKey,
    fallback,
    requestSwitch: requestProAnnualSwitch,
    currentUserId: () => getCurrentClerkUser()?.id,
    openPortal: openPortalFromDialog,
    afterSuccess: () => window.location.reload(),
    showDialog: showCheckoutConfirmDialog,
    errorKind: extractBillingErrorKind,
    reportError: reportPlanChangeError,
    ...(onDismiss ? { onDismiss } : {}),
  });
}

/**
 * In-place Pro → Pro Business upgrade (prorated Dodo plan change). Reached
 * from Settings (an active Pro) and from the checkout 409 when a Pro
 * subscriber starts a Pro Business checkout. `fallback` runs when no quote
 * comes back; the plan check lives in the lazy chunk to keep this one small.
 */
export async function startProBusinessUpgrade(
  planKey: unknown,
  fallback: () => void,
  /** Settings returns focus to its upgrade button; the checkout 409 path passes nothing. */
  onDismiss?: () => void,
): Promise<void> {
  // A failed chunk load (stale deploy, flaky network) still reaches the fallback.
  const upgradeModule = await import('./pro-business-upgrade-dialog').catch(() => null);
  if (!upgradeModule) {
    fallback();
    return;
  }
  await upgradeModule.runProBusinessUpgradeFlow({
    planKey,
    planDisplayName: resolvePlanDisplayName(planKey),
    fallback,
    requestUpgrade: requestProBusinessUpgrade,
    currentUserId: () => getCurrentClerkUser()?.id,
    openPortal: openPortalFromDialog,
    showDialog: showCheckoutConfirmDialog,
    errorKind: extractBillingErrorKind,
    reportError: reportPlanChangeError,
    ...(onDismiss ? { onDismiss } : {}),
  });
}

async function isProBusinessCheckoutTarget(productId: string): Promise<boolean> {
  try {
    const { DODO_PRODUCTS } = await import('@/config/products');
    return (
      productId === DODO_PRODUCTS.PRO_BUSINESS_MONTHLY ||
      productId === DODO_PRODUCTS.PRO_BUSINESS_ANNUAL
    );
  } catch {
    return false;
  }
}

async function isApiStarterCheckoutTarget(productId: string): Promise<boolean> {
  try {
    const { DODO_PRODUCTS } = await import('@/config/products');
    return productId === DODO_PRODUCTS.API_STARTER_MONTHLY || productId === DODO_PRODUCTS.API_STARTER_ANNUAL;
  } catch {
    return false;
  }
}

/**
 * In-place individual Pro → API Starter switch. Reached from Settings and,
 * before any API Starter checkout, from startCheckout. Resolves
 * 'not-switchable' when the account has no Pro the server would switch (or the
 * flow cannot run), and the caller then goes on as before. The server keeps
 * the cadence, so a Pro Yearly holder is quoted API Starter Annual whichever
 * API Starter product was picked.
 */
export async function startApiStarterSwitch(
  /** Settings returns focus to its switch button; the checkout path passes nothing. */
  onDismiss?: () => void,
): Promise<'shown' | 'not-switchable'> {
  // A failed chunk load (stale deploy, flaky network) continues to checkout.
  const flowModule = await import('./api-starter-switch-dialog').catch(() => null);
  if (!flowModule) return 'not-switchable';
  return flowModule.runApiStarterSwitchFlow({
    requestSwitch: requestApiStarterSwitch,
    currentUserId: () => getCurrentClerkUser()?.id,
    openPortal: openPortalFromDialog,
    afterSuccess: () => window.location.reload(),
    showDialog: showCheckoutConfirmDialog,
    errorKind: extractBillingErrorKind,
    reportError: reportPlanChangeError,
    ...(onDismiss ? { onDismiss } : {}),
  });
}

/**
 * First-touch acquisition record for the checkout payload. Loaded on demand so
 * the module stays out of the main chunk; any failure sends no attribution.
 */
async function loadAcquisitionForCheckout() {
  try {
    return (await import('../../shared/acquisition-source')).getFirstTouchAcquisitionForCheckout();
  } catch {
    return undefined;
  }
}

/**
 * High-level checkout entry point for UI code.
 *
 * Creates a checkout session via the /api/create-checkout edge endpoint
 * (which relays to Convex). Returns true if hosted checkout navigation succeeds.
 * Falls back to /pro page on any failure.
 */
export async function startCheckout(
  productId: DodoProductId,
  options?: {
    discountCode?: string;
    referralCode?: string;
    attributionSource?: string;
    bypassPendingGuard?: boolean;
  },
  behavior?: {
    fallbackToPricingPage?: boolean;
    analyticsSurface?: CheckoutSurface;
    analyticsAttribution?: CheckoutAttribution;
    checkoutContext?: CheckoutContext;
  },
): Promise<boolean> {
  if (_checkoutInFlight) return false;
  const fallbackToPricingPage = behavior?.fallbackToPricingPage ?? true;
  const desktopRuntime = isDesktopRuntime();

  const user = getCurrentClerkUser();
  // Funnel (#4931): every dashboard upgrade CTA routes through here, so one
  // call site covers them all. Fires before the no-user branch so signed-out
  // intent clicks are counted (flagged authed:false). The post-sign-in
  // auto-resume passes 'dashboard-resume' so a signed-out conversion isn't
  // read as two independent attempts.
  const checkoutContext = trackCheckoutStart(
    productId,
    Boolean(user),
    behavior?.analyticsSurface ?? behavior?.checkoutContext?.eventSurface ?? 'dashboard',
    behavior?.analyticsAttribution,
    behavior?.checkoutContext,
  );
  if (!user) {
    const intent = {
      productId,
      referralCode: options?.referralCode,
      discountCode: options?.discountCode,
      // Kept so the post-sign-in auto-resume re-emits checkout-start with the
      // originating mission/panel; trackCheckoutStart re-buckets on emit, so a
      // tampered stored value still collapses to 'unknown'.
      checkoutContext,
    };
    reportCheckoutError(
      classifySyntheticCheckoutError('unauthorized'),
      { productId, action: 'no-user' },
    );
    // Both the decision AND the effect sequencing live in
    // checkout-no-user-policy.ts, exercised in
    // tests/checkout-no-user-policy.test.mts against a recording double.
    // The contract: redirect path MUST NOT write sessionStorage (would
    // create a stale dashboard intent that a later unrelated sign-in
    // would auto-resume); inline path MUST write BEFORE openSignIn so the
    // post-auth Clerk listener can resume the exact checkout. Keeping that
    // ordering in the policy module (not this if/else) is deliberate —
    // #5380-High-3 proved a source-grep guard over this file stays green
    // with either contract violated.
    runNoUserPath(fallbackToPricingPage, {
      // Desktop must not navigate the WebView here either (#5911). This is
      // the branch a signed-out desktop user takes — the most reachable one
      // in the app's first session — so leaving it on `assign` would keep the
      // reported bug alive under the fix.
      navigate: (url) => navigateToWebSurface(buildAttributedProUrl(
        url,
        checkoutContext.origin.kind === 'mission-preview' ? checkoutContext.origin : undefined,
      )),
      persistIntent: () => savePendingCheckoutIntent(intent),
      persistAttempt: () => saveCheckoutAttempt({
        version: 2,
        ...intent,
        startedAt: Date.now(),
        context: checkoutContext,
      }),
      openSignIn: () => openSignIn(),
    });
    return false;
  }

  const cooldownSeconds = checkoutRateLimitRemainingSeconds();
  if (cooldownSeconds > 0) {
    // A prior response already told this browser when it may try again. Keep
    // repeated CTA clicks local during that window instead of recreating the
    // provider request amplification this rate-limit path is meant to stop.
    //
    // Replay the error the cooldown actually came from. Synthesizing a 429
    // unconditionally was correct while only a 429 could set the cooldown; now
    // that the idempotency conflict does too, it would tell a buyer whose own
    // checkout is still being created that they are rate limited.
    const error = _checkoutCooldownCause === 'rate_limited'
      ? classifyHttpCheckoutError(
          429,
          { error: 'CHECKOUT_RATE_LIMITED' },
          String(cooldownSeconds),
        )
      : classifyHttpCheckoutError(
          409,
          { error: 'idempotency_conflict' },
          String(cooldownSeconds),
        );
    showCheckoutErrorToast(error.userMessage);
    return false;
  }

  // An individual Pro holder moves to API Starter in place instead of buying
  // a second subscription. Every other account continues to checkout. The
  // guard is taken before the first await and held into the checkout below.
  _checkoutInFlight = true;
  if (await isApiStarterCheckoutTarget(productId)) {
    let switchOutcome: 'shown' | 'not-switchable' = 'not-switchable';
    try {
      switchOutcome = await startApiStarterSwitch();
    } catch {
      // Treated as not switchable: the checkout runs exactly as before.
    }
    if (switchOutcome === 'shown') {
      _checkoutInFlight = false;
      // The switch dialog answers this purchase. A stored intent for it would
      // reopen the dialog on the next sign-in in this tab.
      if (loadPendingCheckoutIntent()?.productId === productId) clearPendingCheckoutIntent();
      return false;
    }
    // The quote can take seconds. A checkout started by one account must not
    // continue under another one's token.
    if (getCurrentClerkUser()?.id !== user.id) {
      _checkoutInFlight = false;
      return false;
    }
  }

  let redirecting = false;
  // Fall back to the stored referral when the caller doesn't pass one.
  // A dashboard-origin upgrade click has no ref in hand — it arrives
  // from a locked-panel CTA or the Manage Billing surface — but the
  // visitor may have landed on /pro via `?ref=<code>` earlier in this
  // session or within the 7-day TTL on another tab. loadActiveReferral
  // returns null (and clears) on stale records, so this is safe to
  // call unconditionally.
  //
  // The passed code is validated here, not only inside loadActiveReferral:
  // three callers hand us a value that never went through referral capture —
  // the failure-retry banner replaying a saved attempt, a resumed pending
  // intent, and the `?checkoutReferral=` URL param, which reaches this
  // function straight off the URL with no charset check at all. Without this,
  // a `welcome-*` tag captured before #6493 rides into Dodo's
  // `affonso_referral`, which is the one thing that guard exists to prevent.
  // An unusable passed code falls through to the stored one rather than
  // suppressing it — it is not evidence that the visitor has no referral.
  const passedReferral = options?.referralCode && isAffiliateCode(options.referralCode)
    ? options.referralCode
    : undefined;
  const effectiveReferral = passedReferral ?? loadActiveReferral() ?? undefined;
  // Record the attempt BEFORE the network call so the failure-retry
  // banner has context even if every subsequent step fails (timeout,
  // user closes tab before Dodo redirects, SDK crashes, etc.).
  saveCheckoutAttempt({
    version: 2,
    productId,
    referralCode: effectiveReferral,
    discountCode: options?.discountCode,
    startedAt: Date.now(),
    context: checkoutContext,
  });
  try {
    let token = await getClerkToken();
    if (!token) {
      await new Promise((r) => setTimeout(r, 2000));
      token = await getClerkToken();
    }
    if (!token) {
      const error = classifySyntheticCheckoutError('session_expired');
      reportCheckoutError(error, { productId, action: 'no-token' });
      trackCheckoutUnavailable('no_token', productId);
      renderCheckoutErrorSurface(error, fallbackToPricingPage, checkoutContext);
      return false;
    }

    // Transient origin failures on this POST — the 502/503/504 gateway trio
    // and Cloudflare 520-525 — are retried once with an Idempotency-Key
    // (server dedupes replays — api/_idempotency.ts).
    // WORLDMONITOR-Q4: without this, every transient was a lost checkout.
    const resp = await postCreateCheckout(createDefaultCheckoutTransportDeps(), {
      url: '/api/create-checkout',
      fallbackUrl: resolveDashboardCheckoutFallbackUrl(desktopRuntime),
      token,
      payload: {
        productId,
        // Desktop swaps its `tauri://localhost` WebView origin for the
        // canonical web origin: checkout runs in the OS browser there, and
        // the WebView origin serves no /dashboard route for Dodo to return
        // to (#5911).
        returnUrl: buildDashboardCheckoutReturnUrl(
          resolveCheckoutReturnOrigin(window.location.origin, desktopRuntime),
          desktopRuntime ? DESKTOP_CHECKOUT_SOURCE : undefined,
        ),
        discountCode: options?.discountCode,
        referralCode: effectiveReferral,
        attributionSource: options?.attributionSource,
        acquisition: await loadAcquisitionForCheckout(),
        // #4438: only set when the user confirmed "start a new checkout anyway"
        // from the pending-payment dialog. Skips the backend pending guard.
        ...(options?.bypassPendingGuard ? { bypassPendingGuard: true } : {}),
      },
    });

    if (!resp.ok) {
      // Read body as text FIRST so we can both snapshot it for Sentry
      // (Cloudflare / Vercel deployment-protection 403s are HTML, not
      // JSON — the old `resp.json().catch(() => ({}))` swallowed the
      // smoking-gun page) AND still attempt structured-body parsing
      // for our own JSON error envelopes. WORLDMONITOR-RN.
      const rawText = await resp.text().catch(() => '');
      const upstream = snapshotUpstreamResponse(resp, rawText);
      // parseCheckoutErrorBody returns {} for invalid JSON AND for valid
      // JSON that isn't a plain object (null / array / primitive), making
      // the implicit "body is CheckoutErrorBody-shaped" contract true at
      // runtime — defensive against future consumers that don't add their
      // own optional chaining. Greptile P2 review of PR #3894.
      const body = parseCheckoutErrorBody(rawText);
      const error = classifyHttpCheckoutError(
        resp.status,
        body,
        resp.headers.get('Retry-After'),
      );
      // Keyed on the server-specified wait, not on one code. A 429 is no longer
      // the only response that names how long to hold off: the edge's
      // idempotency conflict says 2 seconds because that is how long the first
      // attempt may still own the lock, and honouring it is what stops a
      // re-click landing back in the same conflict.
      if (error.retryAfterSeconds !== undefined) {
        _checkoutRateLimitedUntilMs = Date.now() + error.retryAfterSeconds * 1000;
        _checkoutCooldownCause = error.code === 'rate_limited'
          ? 'rate_limited'
          : 'idempotency_conflict';
      }
      reportCheckoutError(error, { productId, action: 'http-error' }, undefined, upstream);
      // 409 duplicate-subscription — confirm with the user BEFORE
      // navigating to the billing portal. Previously the portal opened
      // silently in a new tab, which was disorienting for users who
      // didn't know they already had a subscription. Dialog content
      // uses only the whitelisted plan name (NEVER the raw server
      // `message` or `displayName` string) per PR-3's taxonomy rule.
      if (error.code === 'duplicate_subscription') {
        clearPendingCheckoutIntent();
        clearCheckoutAttempt('duplicate');
        const planKey = body?.subscription?.planKey;
        const planDisplayName = resolvePlanDisplayName(planKey);
        // A paused hold is not an upgrade case: the card has to be fixed first.
        const paused = body?.subscription?.status === 'on_hold';
        const isProBusinessUpgrade = !paused && await isProBusinessCheckoutTarget(productId);
        const showGuidedDuplicateDialog = (): void => showDuplicateSubscriptionDialog({
          planDisplayName,
          paused,
          // Picks the guided cancel-then-rebuy copy for the Pro → Pro Business
          // pairing; every other pairing keeps the portal line.
          isProBusinessUpgrade,
          onConfirm: () => {
            // Pre-reserve the tab SYNCHRONOUSLY in the click handler
            // before the async work; popup blockers otherwise suppress
            // the window.open that would land inside openBillingPortal
            // after the Convex action round-trip. /pro side was fixed
            // in this PR; the main-app dashboard path needs the same
            // fix.
            const reservedWin = prereserveBillingPortalTab();
            void openBillingPortal(reservedWin);
          },
          onDismiss: () => { /* user stays on the dashboard */ },
        });
        // An active Pro Monthly moves to Pro Yearly in place, with the offer
        // while it runs; the guided dialog stays the fallback.
        if (!paused && planKey === 'pro_monthly' && await isProYearlyCheckoutTarget(productId)) {
          await startProAnnualSwitch(planKey, showGuidedDuplicateDialog);
          return false;
        }
        // An active Pro moves to Pro Business in place (prorated Dodo plan
        // change); the guided dialog stays the fallback when no preview comes back.
        if (isProBusinessUpgrade) {
          await startProBusinessUpgrade(planKey, showGuidedDuplicateDialog);
        } else {
          showGuidedDuplicateDialog();
        }
        return false;
      }
      // 409 payment-in-progress (#4438) — a recent same-tier 3DS payment is
      // still pending. Confirm BEFORE starting a duplicate: the pending one may
      // still be completing. Do NOT clear the attempt (the flow is recoverable —
      // unlike the duplicate-subscription path). On confirm, re-invoke with
      // bypassPendingGuard so the backend skips this guard and the redirect
      // proceeds. Dialog content uses only the whitelisted plan name.
      if (error.code === 'payment_in_progress') {
        const pendingPlanKey = body?.pendingPayment?.planKey;
        const planDisplayName = resolvePlanDisplayName(pendingPlanKey);
        showCheckoutPendingDialog({
          planDisplayName,
          onConfirm: () => {
            void startCheckout(
              productId,
              { ...options, bypassPendingGuard: true },
              behavior,
            );
          },
          onDismiss: () => { /* user stays put; pending payment may still complete */ },
        });
        return false;
      }
      // 401 from /api/create-checkout means the Clerk session we sent
      // is invalid or expired. A toast alone is a dead end — the user
      // needs to re-auth to retry. Save the intent and reopen sign-in
      // inline so the post-auth Clerk listener can auto-resume the
      // exact checkout without manual re-click.
      //
      // 403 is intentionally NOT routed here. Neither api/create-checkout.ts
      // nor the Convex /relay/create-checkout handler ever emits 403 —
      // observed 403s on this route originate above our function
      // (Cloudflare Bot Fight Mode on datacenter IPs, Vercel Deployment
      // Protection, a client-side proxy/extension, etc.). 403 maps to
      // service_unavailable + retryable=true in the classifier so the
      // user sees retry-friendly copy; reopening sign-in wouldn't help.
      // The `upstream` snapshot captured above identifies which layer
      // emitted it (WORLDMONITOR-RN).
      if (error.code === 'unauthorized' || error.code === 'session_expired') {
        savePendingCheckoutIntent({
          productId,
          referralCode: options?.referralCode,
          discountCode: options?.discountCode,
          checkoutContext,
        });
        openSignIn();
        return false;
      }
      if (error.code !== 'rate_limited' && error.retryAfterSeconds === undefined) {
        trackCheckoutUnavailable(classifyCheckoutUnavailableHttpStatus(resp.status), productId);
      }
      renderCheckoutErrorSurface(error, fallbackToPricingPage, checkoutContext);
      return false;
    }

    // Read the success body as TEXT first, for the same reason the !ok
    // branch above does: a 200 whose body is not valid JSON (edge
    // interstitial, empty payload, mid-transit truncation) made the old
    // bare `resp.json()` throw an engine-specific DOMException — Safari's
    // is `SyntaxError: The string did not match the expected pattern.` —
    // which skipped the contract-violation reporter below, discarded the
    // upstream snapshot that would name the emitter, and split one bug
    // across a Sentry fingerprint per browser engine. WORLDMONITOR-XV.
    // Let body-stream failures reach the outer exception path. Replacing a
    // rejected read with an empty string discards the original error, stack,
    // and cause, and falsely reports that the server sent an empty body.
    const rawSuccessText = await resp.text();
    const parsedSuccess = parseCheckoutSuccessBody(rawSuccessText);
    if (parsedSuccess.kind !== 'object') {
      // A 200 we cannot use is a different contract violation from a
      // well-formed payload missing checkout_url below: it points at
      // transport corruption or a middlebox rather than a relay payload
      // bug, so it carries its own action tag. The upstream snapshot is
      // what makes the next one self-diagnosing — it says whether the
      // body was HTML, empty, or truncated, and which layer emitted it.
      const unparsableBodyError: CheckoutError = {
        code: 'service_unavailable',
        userMessage: 'Checkout is temporarily unavailable. Please try again in a moment.',
        serverMessage: UNUSABLE_SUCCESS_BODY_MESSAGE[parsedSuccess.kind],
        httpStatus: resp.status,
        retryable: true,
      };
      reportCheckoutError(
        unparsableBodyError,
        { productId, action: 'unparsable-success-body' },
        undefined,
        snapshotUpstreamResponse(resp, rawSuccessText),
      );
      trackCheckoutUnavailable('unparsable_body', productId);
      renderCheckoutErrorSurface(unparsableBodyError, fallbackToPricingPage, checkoutContext);
      return false;
    }
    const result = parsedSuccess.body;
    if (typeof result.anonymous_claim_token === 'string' && result.anonymous_claim_token.length > 0) {
      saveAnonClaimToken(result.anonymous_claim_token);
    }
    // #4449: navigate the top window to Dodo's HOSTED checkout instead of
    // opening the overlay iframe. The overlay cannot host Dodo's nested 3DS/
    // fraud stack (Hyperswitch → Airwallex → Sardine): our Permissions-Policy
    // plus the Dodo SDK's own iframe `allow` attribute block the device sensors
    // it needs two frames deep, so card payments requiring 3DS hung forever at
    // "Processing…" (HAR-confirmed — see #4449/#4450). Dodo documents redirect
    // as the primary flow; 3DS/fraud run unconstrained top-level and #4447
    // returns the customer to /dashboard?wm_checkout=return to reconcile.
    const hostedCheckoutUrl = safeHostedCheckoutUrl(result.checkout_url);
    if (hostedCheckoutUrl) {
      if (desktopRuntime) {
        // #5911: on desktop the same `window.location.assign` would replace
        // the entire app with Dodo's page — no tab, no back button — and run
        // 3DS/fraud inside an embedded WebView, the exact nesting #4449 moved
        // away from. Hand the hosted checkout to the OS browser instead. The
        // buyer finishes in the browser; the desktop client needs no redirect
        // back in, because Pro arrives over the same live Convex entitlement
        // subscription the web client uses.
        const outcome = await openExternalUrl(hostedCheckoutUrl, null, { desktopPopupFallback: false });
        if (outcome !== 'native') {
          // Nothing opened. Announcing "check your browser" here would send
          // the buyer to a window that does not exist and strand a paid-for
          // session, so this takes the same shape as every other checkout
          // contract violation: reported, surfaced, and `false` so retry
          // surfaces stay offered.
          const handoffError: CheckoutError = {
            code: 'service_unavailable',
            userMessage: 'Could not open checkout in your browser. Please try again.',
            serverMessage: 'Desktop handoff to the OS browser failed',
            httpStatus: resp.status,
            retryable: true,
          };
          reportCheckoutError(handoffError, { productId, action: 'desktop-handoff-failed' });
          trackCheckoutUnavailable('desktop_handoff_failed', productId);
          renderCheckoutErrorSurface(handoffError, fallbackToPricingPage, checkoutContext);
          return false;
        }
        showToast(DESKTOP_CHECKOUT_HANDOFF_MESSAGE);
        return true;
      }
      window.location.assign(hostedCheckoutUrl);
      redirecting = true;
      return true;
    }
    // 200 OK but no usable checkout_url — missing, or an untrusted/unparseable
    // origin rejected by safeHostedCheckoutUrl — is a server contract violation
    // (the edge relayer returned success but the payload is unusable). Used
    // to silently `return false` — the user saw nothing happen and the
    // bug was invisible in Sentry. Classify as service_unavailable
    // (closest accurate user-facing copy) and tag action so engineers
    // can filter this specific contract violation in Sentry. httpStatus
    // stays 200 — we want the actual status the server returned, not a
    // synthetic 5xx that would mask the real anomaly.
    const missingUrlError: CheckoutError = {
      code: 'service_unavailable',
      userMessage: 'Checkout is temporarily unavailable. Please try again in a moment.',
      serverMessage: 'Server returned 200 without a usable checkout_url',
      httpStatus: resp.status,
      retryable: true,
    };
    reportCheckoutError(
      missingUrlError,
      { productId, action: 'missing-checkout-url' },
      undefined,
      // Names the emitter (cf-ray / server / x-vercel-id) and the payload's
      // KEY NAMES — "had session_id, no checkout_url" is the whole finding
      // here, so values are withheld. The payload is a wholesale spread of
      // the Dodo SDK's response, whose field set we do not control, and a
      // redaction deny-list would silently outrun any schema change.
      snapshotUpstreamBodyKeys(resp, result),
    );
    trackCheckoutUnavailable('missing_checkout_url', productId);
    renderCheckoutErrorSurface(missingUrlError, fallbackToPricingPage, checkoutContext);
    return false;
  } catch (err) {
    const error = classifyThrownCheckoutError(err);
    trackCheckoutUnavailable(classifyCheckoutUnavailableThrown(err), productId);
    reportCheckoutError(error, { productId, action: 'exception' }, err);
    renderCheckoutErrorSurface(error, fallbackToPricingPage, checkoutContext);
    return false;
  } finally {
    if (redirecting) holdCheckoutUntilNavigation();
    else _checkoutInFlight = false;
  }
}

// `location.assign` only starts navigation: the dashboard stays clickable
// until Dodo's page loads, often 1-3 s later. Releasing the guard on return
// let a second click create a second Dodo session. Hold it until the page is
// gone; release when the buyer comes back through the back-forward cache, or
// when the navigation never happened (stopped, blocked) so upgrade CTAs
// cannot stay dead.
const REDIRECT_HOLD_MS = 15_000;

function holdCheckoutUntilNavigation(): void {
  const release = () => {
    clearTimeout(timer);
    window.removeEventListener('pageshow', onPageShow);
    _checkoutInFlight = false;
  };
  const onPageShow = (event: PageTransitionEvent) => {
    if (event.persisted) release();
  };
  window.addEventListener('pageshow', onPageShow);
  const timer = setTimeout(release, REDIRECT_HOLD_MS);
}

/**
 * Capture a checkout error to Sentry with structured context. Raw
 * server-generated text is attached as `extra.serverMessage` — never
 * surfaces to the user.
 *
 * Unauthorized / session_expired are *expected* user states (nobody
 * signed in yet, Clerk session aged out) rather than engineering
 * failures. duplicate_subscription is also expected when an existing
 * Pro user clicks checkout again and should route to billing instead.
 * Capture them at `info` so the funnel is still observable without
 * triggering alerts. Everything else stays at `error`.
 */
export type SentryLevel = 'error' | 'info';
const INFO_LEVEL_CODES: ReadonlySet<CheckoutErrorCode> = new Set([
  'unauthorized',
  'session_expired',
  'duplicate_subscription',
  'rate_limited',
]);

export function checkoutErrorTelemetryLevel(error: Pick<CheckoutError, 'code'>): SentryLevel {
  return INFO_LEVEL_CODES.has(error.code) ? 'info' : 'error';
}

function reportCheckoutError(
  error: CheckoutError,
  context: { productId: string; action: string },
  caught?: unknown,
  upstream?: UpstreamSnapshot,
): void {
  const level = checkoutErrorTelemetryLevel(error);
  const errorName = caught instanceof Error
    ? caught.name || 'Error'
    : caught !== undefined
      ? 'ThrownValue'
      : undefined;
  const payload = {
    level,
    fingerprint: buildCheckoutReportFingerprint({
      surface: 'dashboard',
      action: context.action,
      code: error.code,
      httpStatus: error.httpStatus,
      errorName,
    }),
    tags: buildCheckoutReportTags({
      action: context.action,
      code: error.code,
      cfRay: upstream?.cfRay,
      upstreamServer: upstream?.server,
    }),
    extra: {
      productId: context.productId,
      httpStatus: error.httpStatus,
      serverMessage: error.serverMessage,
      retryAfterSeconds: error.retryAfterSeconds,
      ...(upstream ? { upstream } : {}),
    },
  };
  if (!shouldSkipSentryForAction(context.action)) {
    if (caught) {
      enqueueSentryCall((s) => s.captureException(caught, payload));
    } else {
      enqueueSentryCall((s) => s.captureMessage(`Checkout error: ${error.code}`, payload));
    }
  }
  const logger = level === 'info' ? console.info : console.error;
  logger(
    `[checkout] ${error.code}${error.httpStatus ? ` (HTTP ${error.httpStatus})` : ''}`,
    error.serverMessage ?? '',
  );
}

/**
 * Render the appropriate user-facing surface for a checkout error.
 *
 * `fallbackToPricingPage` semantics:
 *   - true  → same-tab navigate to `/pro` so the user lands on the
 *             marketing pricing page (used by in-product upsells that
 *             expect to route users away from the dashboard).
 *   - false → inline toast only (default for dashboard-origin retries
 *             and resumePendingCheckout).
 *
 * Never uses `window.open(..., '_blank')` anymore — the stranded new
 * tab pattern was the failure mode this PR closes.
 */
function renderCheckoutErrorSurface(
  error: CheckoutError,
  fallbackToPricingPage: boolean,
  checkoutContext?: CheckoutContext,
): void {
  // A response that names its own wait already carries a safe local recovery
  // path. Keep the user on the current surface so the message and in-memory
  // cooldown remain active instead of redirecting them to /pro and discarding
  // the wait contract. Originally written for the 429; the idempotency
  // conflict has exactly the same shape, and redirecting to the pricing page
  // while the buyer's own checkout session is still being created is the
  // worst available answer.
  if (error.retryAfterSeconds !== undefined) {
    showCheckoutErrorToast(error.userMessage);
    return;
  }
  if (fallbackToPricingPage) {
    const proUrl = buildAttributedProUrl(
      `${WEB_APP_ORIGIN}/pro`,
      checkoutContext?.origin.kind === 'mission-preview' ? checkoutContext.origin : undefined,
    );
    // Same desktop rule as every other exit from this file (#5911): the
    // pricing page is a web surface, so it leaves for the OS browser instead
    // of replacing the app. The toast stays on desktop because, unlike the
    // web redirect, the app is still on screen to show it.
    if (isDesktopRuntime()) {
      void openExternalUrl(proUrl, null, { desktopPopupFallback: false });
      showCheckoutErrorToast(error.userMessage);
      return;
    }
    window.location.assign(proUrl);
    return;
  }
  showCheckoutErrorToast(error.userMessage);
}

/**
 * Show the post-checkout success banner.
 *
 * Classic mode (no `waitForEntitlement`): renders "Payment received! ..."
 * and auto-dismisses after 5s. Used when entitlement unlock is a
 * synchronous consequence of the current page load or when the caller does
 * not own the entitlement lifecycle.
 *
 * Extended-unlock mode (`waitForEntitlement: true`): stays mounted and
 * transitions through three states that are observable via the
 * `data-entitlement-state` attribute:
 *   - `pending` (initial): "Payment received! Unlocking..."
 *   - `active`: "Premium activated — reloading..." (set either on
 *               mount when already entitled, or when the entitlement
 *               watcher fires free→pro). Lets the watcher trigger the
 *               actual reload so the banner persists across it.
 *   - `timeout`: after 30s with no transition, swap to an explicit
 *               "Refresh if features haven't unlocked" CTA + Sentry
 *               warning. Never silently disappears.
 *
 * Account-agnostic mode is a short-lived classic acknowledgement for a
 * desktop return in an arbitrary browser. It deliberately skips Clerk email
 * hydration and entitlement waiting because this browser may belong to nobody
 * or to a different account.
 */
// Module-scoped cleanup for the currently-mounted success banner.
// When `showCheckoutSuccess` is called a second time before the first
// resolves (e.g., Dodo has historically double-fired checkout.status
// — see docs/plans/2026-04-18-001-fix-pro-activation-race-*), this
// tears down the prior banner's entitlement subscription + timeout
// before mounting the new one. Without this, the prior `onEntitlementChange`
// listener stays in the Set with a closure over a detached DOM node,
// firing on every future entitlement update for the page lifetime.
let _currentBannerCleanup: (() => void) | null = null;

export function showCheckoutSuccess(
  options?: { waitForEntitlement?: boolean; email?: string | null; accountAgnostic?: boolean },
): void {
  _currentBannerCleanup?.();
  _currentBannerCleanup = null;

  const existing = document.getElementById('checkout-success-banner');
  if (existing) existing.remove();

  const banner = document.createElement('div');
  banner.id = 'checkout-success-banner';
  Object.assign(banner.style, {
    position: 'fixed',
    top: '0',
    left: '0',
    right: '0',
    zIndex: '99999',
    padding: '14px 20px',
    background: 'linear-gradient(135deg, #16a34a, #22c55e)',
    color: '#fff',
    fontWeight: '600',
    fontSize: '14px',
    textAlign: 'center',
    boxShadow: '0 2px 12px rgba(0,0,0,0.3)',
    transition: 'opacity 0.4s ease, transform 0.4s ease',
    transform: 'translateY(-100%)',
    opacity: '0',
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'center',
    gap: '8px 12px',
  });

  // Resolve email lazily. Clerk/auth-state is hydrated asynchronously
  // in App bootstrap (src/App.ts) AFTER PanelLayoutManager mounts, so
  // `getAuthState().user?.email` read synchronously at the call site
  // is usually null on post-reload returns. Wrap the reference in a
  // mutable container that later transitions can re-read, and
  // subscribe to auth-state once to update the banner text when email
  // hydrates.
  const accountAgnostic = options?.accountAgnostic === true;
  let currentMaskedEmail = accountAgnostic ? null : maskEmail(options?.email);
  let unsubscribeAuth: (() => void) | null = null;
  let emailPollInterval: ReturnType<typeof setInterval> | null = null;
  let currentState: CheckoutSuccessBannerState = 'pending';

  const applyEmail = (raw: string | null | undefined): boolean => {
    const next = maskEmail(raw ?? null);
    if (next && next !== currentMaskedEmail) {
      currentMaskedEmail = next;
      setBannerText(banner, currentState, currentMaskedEmail, accountAgnostic);
      stopEmailWatchers();
      return true;
    }
    return false;
  };
  const stopEmailWatchers = (): void => {
    unsubscribeAuth?.();
    unsubscribeAuth = null;
    if (emailPollInterval) {
      clearInterval(emailPollInterval);
      emailPollInterval = null;
    }
  };

  if (!accountAgnostic && !currentMaskedEmail) {
    // Two fallbacks needed. (1) subscribeAuthState should fire when Clerk
    // hydrates — but auth-state.ts subscribes to clerkInstance at the
    // moment subscribeAuthState is called; if showCheckoutSuccess runs
    // BEFORE initClerk() resolves, clerkInstance is null and
    // subscribeClerk returns a no-op unsubscribe. Nothing re-emits after
    // Clerk hydrates. (2) Polling getCurrentClerkUser() directly every
    // 500ms catches the late hydration regardless of auth-state's
    // subscription timing. Both stop as soon as we get a valid email.
    unsubscribeAuth = subscribeAuthState((state) => {
      applyEmail(state.user?.email);
    });
    const POLL_MS = 500;
    const POLL_BUDGET_MS = 15_000;
    const pollStart = Date.now();
    emailPollInterval = setInterval(() => {
      if (Date.now() - pollStart > POLL_BUDGET_MS) {
        if (emailPollInterval) { clearInterval(emailPollInterval); emailPollInterval = null; }
        return;
      }
      applyEmail(getCurrentClerkUser()?.email);
    }, POLL_MS);
  }
  setBannerText(banner, 'pending', currentMaskedEmail, accountAgnostic);
  document.body.appendChild(banner);

  requestAnimationFrame(() => {
    banner.style.transform = 'translateY(0)';
    banner.style.opacity = '1';
  });

  if (!options?.waitForEntitlement) {
    setTimeout(() => {
      stopEmailWatchers();
      dismissBanner(banner);
    }, CLASSIC_AUTO_DISMISS_MS);
    return;
  }

  // If the user is already entitled when the banner fires (PR-4 merged
  // the inline check — PR-3276's P1 #251 deleted the one-line
  // computeInitialBannerState helper as an identity function, so the
  // check is now direct). Auto-dismiss via CLASSIC_AUTO_DISMISS_MS
  // (PR-4 fix for the fast-path hang). PR-11 adds email-banner +
  // email-watcher cleanup so the stop callback doesn't leak into the
  // tab's lifetime when this fast-path fires with a backfill sub active.
  if (isEntitled()) {
    currentState = 'active';
    setBannerText(banner, 'active', currentMaskedEmail);
    setTimeout(() => {
      stopEmailWatchers();
      dismissBanner(banner);
    }, CLASSIC_AUTO_DISMISS_MS);
    return;
  }

  // The wait settles on a change event, a poll, or a re-check at the deadline,
  // drives eager Clerk hydration with bounded retries, surfaces a direct
  // sign-in CTA if Clerk confirms no session in this browser, and keeps
  // watching for a bounded grace period afterwards (WORLDMONITOR-PZ, WORLDMONITOR-1HT).
  setCheckoutActivationPending(true);
  let waitFinished = false;
  let observedSignedInUserId: string | null = getAuthState().user?.id ?? getCurrentClerkUser()?.id ?? null;
  const stopWait = startEntitlementWait(
    {
      timeoutMs: EXTENDED_UNLOCK_TIMEOUT_MS,
      pollMs: ENTITLEMENT_POLL_MS,
      lateGraceMs: LATE_ACTIVATION_GRACE_MS,
      clerkRetryDelaysMs: CLERK_HYDRATION_RETRY_DELAYS_MS,
      signInRequiredSettleMs: SIGN_IN_REQUIRED_SETTLE_MS,
    },
    {
      isEntitled,
      onEntitlementChange,
      ensureAuth: isClerkAuthEnabled() ? () => initClerk() : undefined,
      getAuthDiagnostic: () => {
        const auth = getAuthState();
        const entitlement = getEntitlementState();
        return {
          clerkConfigured: isClerkAuthEnabled(),
          clerkReady: isClerkReady(),
          authPending: auth.isPending,
          signedIn: Boolean(auth.user || getCurrentClerkUser()),
          clerkHydrationError: getClerkHydrationError(),
          entitlementLoaded: entitlement !== null,
          entitlementPlanKey: entitlement?.planKey ?? null,
          entitlementVerificationStatus: getEntitlementVerificationStatus(),
        };
      },
      onAuthChange: (listener) => subscribeAuthState((state) => {
        const nextUserId = state.user?.id ?? getCurrentClerkUser()?.id ?? null;
        if (observedSignedInUserId === null && nextUserId !== null) {
          observedSignedInUserId = nextUserId;
        } else if (observedSignedInUserId !== null && nextUserId !== observedSignedInUserId) {
          // Account signed out or switched to another user — release ProBanner
          // suppression so a different free account never inherits it.
          setCheckoutActivationPending(false);
        }
        listener();
      }),
      setTimeout: (handler, ms) => window.setTimeout(handler, ms),
      clearTimeout: (id) => window.clearTimeout(id),
      setInterval: (handler, ms) => window.setInterval(handler, ms),
      clearInterval: (id) => window.clearInterval(id),
      onState: (state, diagnostic) => {
        stopEmailWatchers();
        currentState = state;
        setBannerText(banner, state, currentMaskedEmail, false, diagnostic?.reason);
      },
      onDone: () => {
        waitFinished = true;
        setCheckoutActivationPending(false);
        _currentBannerCleanup = null;
      },
      onTimeoutReport: (diagnostic) => {
        trackCheckoutEntitlementTimeout();
        enqueueSentryCall((s) => s.captureMessage('Checkout entitlement-activation timeout', {
          level: 'warning',
          tags: {
            component: 'dodo-checkout',
            action: 'entitlement-timeout',
            timeout_reason: diagnostic.reason,
          },
          extra: {
            reason: diagnostic.reason,
            clerkConfigured: diagnostic.clerkConfigured,
            clerkReady: diagnostic.clerkReady,
            clerkLoadAttempts: diagnostic.clerkLoadAttempts,
            clerkHydrationError: diagnostic.clerkHydrationError,
            authPending: diagnostic.authPending,
            signedIn: diagnostic.signedIn,
            entitlementLoaded: diagnostic.entitlementLoaded,
            entitlementPlanKey: diagnostic.entitlementPlanKey,
            entitlementVerificationStatus: diagnostic.entitlementVerificationStatus,
          },
          fingerprint: ['dodo-checkout', 'entitlement-timeout', diagnostic.reason],
        }));
      },
    },
  );

  // Register cleanup so a re-entrant showCheckoutSuccess call (e.g. a
  // double-fire of `checkout.status=succeeded`) tears down this
  // banner's watchers before mounting a replacement.
  if (!waitFinished) {
    _currentBannerCleanup = stopWait;
  }
}

function makeBannerButton(
  label: string,
  variant: 'primary' | 'secondary',
  onClick: () => void,
): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = label;
  Object.assign(btn.style, variant === 'primary'
    ? {
        background: '#fff',
        color: '#16a34a',
        border: 'none',
        borderRadius: '4px',
        padding: '4px 12px',
        fontWeight: '600',
        fontSize: '12px',
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      }
    : {
        background: 'transparent',
        color: '#fff',
        border: '1px solid rgba(255,255,255,0.7)',
        borderRadius: '4px',
        padding: '4px 12px',
        fontWeight: '600',
        fontSize: '12px',
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      });
  btn.addEventListener('click', onClick);
  return btn;
}

function setBannerText(
  banner: HTMLElement,
  state: CheckoutSuccessBannerState,
  maskedEmail: string | null,
  accountAgnostic = false,
  timeoutReason?: EntitlementWaitTimeoutReason,
): void {
  banner.setAttribute('data-entitlement-state', state);
  if (state === 'pending') {
    if (accountAgnostic) {
      banner.textContent = 'Payment completed in the desktop app. Pro access will update there automatically.';
      return;
    }
    banner.textContent = maskedEmail
      ? `Payment received! Receipt sent to ${maskedEmail}. Unlocking your premium features…`
      : 'Payment received! Unlocking your premium features…';
    return;
  }
  if (state === 'active') {
    banner.textContent = 'Premium activated — reloading…';
    return;
  }
  if (state === 'sign-in-required') {
    banner.innerHTML = '';
    const text = document.createElement('span');
    text.textContent = 'Payment received! Sign in to unlock your premium features.';
    const signInBtn = makeBannerButton('Sign in', 'primary', () => openSignIn());
    const refreshBtn = makeBannerButton('Refresh', 'secondary', () => window.location.reload());
    banner.appendChild(text);
    banner.appendChild(signInBtn);
    banner.appendChild(refreshBtn);
    return;
  }
  // timeout
  banner.innerHTML = '';
  const text = document.createElement('span');
  text.textContent = timeoutReason === 'clerk_load_failed'
    ? "Payment received. We couldn't verify your sign-in — refresh the page to unlock."
    : "Payment received. If features haven't unlocked, refresh the page.";
  const refreshBtn = makeBannerButton('Refresh', 'primary', () => window.location.reload());
  banner.appendChild(text);
  banner.appendChild(refreshBtn);
}

function dismissBanner(banner: HTMLElement): void {
  banner.style.transform = 'translateY(-100%)';
  banner.style.opacity = '0';
  setTimeout(() => banner.remove(), 400);
}
