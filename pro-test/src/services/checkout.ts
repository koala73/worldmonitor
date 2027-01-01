import { deriveActivationAccountKey } from '../../../shared/activation-account-key';
import { authAttempt, enrollCheckoutAuth, rememberAuthAttempt } from './checkout-auth-experiment';
import { signupIntentProps } from '../../../shared/clerk-signup-intent';
import { withCheckoutEntry } from '../../../shared/collector-receipt';
/**
 * Checkout service for the /pro marketing page.
 *
 * ACTIVE FLOW (#4449): Clerk sign-in → edge endpoint → top-level redirect to
 * Dodo's HOSTED checkout (`window.location.assign`). The overlay iframe could
 * not host Dodo's nested 3DS/fraud stack (it hung at "Processing…"), so we
 * navigate full-page; the buyer returns to the dashboard via the guarded
 * `?wm_checkout=return` contract. The dormant overlay SDK machinery
 * (`initOverlay`, its onEvent handler, and the entitlement watchdog it was
 * the sole caller of) was removed in #7222, along with this bundle's
 * `dodopayments-checkout` dependency — the hosted redirect needs no SDK.
 * No Convex client needed — the edge endpoint handles relay.
 */

import { observeCheckoutReceipts, replayDashboardCheckout } from './checkout-receipts';
import { persistFunnelEventForReplay, replayProFunnel } from '../../../shared/pro-funnel-replay';
import * as Sentry from '@sentry/react';
import { viewportAnalyticsFields } from '../../../shared/analytics-viewport';
import {
  ensureClerk,
  registerSignUpEscapeFunnel,
  setAuthReturnUrls,
  SITE_DATA_BLOCKED_MESSAGE,
  SiteDataBlockedError,
  type LoadedClerk,
} from './clerk';
export { ensureClerk } from './clerk';

import {
  fetchWithProFailover,
  resolveProApiBase,
  resolveProCheckoutFallbackUrl,
  resolveProEndpointFallbackUrl,
} from '../../../shared/checkout-api-origin';
import {
  AUTH_UNAVAILABLE_EVENT,
  CHECKOUT_UNAVAILABLE_EVENT,
  AUTH_BLOCKED_HINT,
  classifyAuthUnavailableThrown,
  classifyCheckoutUnavailableHttpStatus,
  classifyCheckoutUnavailableThrown,
  isChineseInAppBrowserUserAgent,
  type AuthUnavailableReason,
} from '../../../shared/checkout-unavailable-telemetry';

const DODO_PORTAL_FALLBACK_URL = 'https://customer.dodopayments.com';
const ACTIVE_SUBSCRIPTION_EXISTS = 'ACTIVE_SUBSCRIPTION_EXISTS';
const PAYMENT_IN_PROGRESS = 'PAYMENT_IN_PROGRESS';
const UPSTREAM_BODY_SNIPPET_MAX = 200;
const ANON_CLAIM_TOKEN_RE = /("anonymous_claim_token"\s*:\s*")(?:\\.|[^"\\])*"?/g;

function parseJsonObject(raw: string): Record<string, any> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, any>)
      : {};
  } catch {
    return {};
  }
}

function resolveRespondingApiBase(resp: Response, fallbackBase: string): string {
  if (resp.url) {
    try {
      return resolveProApiBase(resp.url);
    } catch {
      // Unparseable response URL — keep primary base.
    }
  }
  return fallbackBase;
}

function snapshotProUpstreamResponse(resp: Response, rawBody: string): Record<string, string | undefined> {
  let responseHost: string | undefined;
  if (resp.url) {
    try { responseHost = new URL(resp.url).host; } catch { /* ignore */ }
  }
  const safeBody = rawBody.replace(ANON_CLAIM_TOKEN_RE, '$1[redacted]"');
  return {
    cfRay: resp.headers.get('cf-ray') ?? undefined,
    server: resp.headers.get('server') ?? undefined,
    vercelId: resp.headers.get('x-vercel-id') ?? undefined,
    vercelCache: resp.headers.get('x-vercel-cache') ?? undefined,
    responseHost,
    bodySnippet: safeBody.length > 0
      ? (safeBody.length > UPSTREAM_BODY_SNIPPET_MAX ? safeBody.slice(0, UPSTREAM_BODY_SNIPPET_MAX) : safeBody)
      : undefined,
  };
}

import {
  cancelledCheckoutPlan,
  parseCheckoutIntentFromSearch,
  stripCheckoutIntentFromSearch,
  buildCheckoutReturnUrl,
} from './checkout-intent-url';
import {
  createDefaultCheckoutTransportDeps,
  postCreateCheckout,
} from './checkout-transport';
import { createTimeoutSignal } from './timeout-signal';
import { watchAuthModalDismissal } from './auth-modal-watch';
import { annualSwitchState } from './annual-switch-state';
import {
  IN_PLACE_UPGRADE_SOURCE_PLANS,
  runApiStarterSwitchFlow,
  runProAnnualSwitchFlow,
  showAnnualSwitchStatus,
  runProBusinessUpgradeFlow,
} from './pro-business-upgrade';
import {
  checkoutRetryAtMs,
  checkoutRetryRemainingSeconds,
  parseCheckoutRetryAfterSeconds,
} from './checkout-rate-limit';
import { DASHBOARD_CHECKOUT_RETURN_URL } from '../routes';
import fallbackTiers from '../generated/tiers.json';
import passProducts from '../generated/pass-products.json';
import { getContentAttributionForAnalytics } from '../../../shared/content-attribution';
import { withFunnelLandingPageFamily } from '../../../shared/conversion-attribution';
import {
  CHECKOUT_ATTEMPT_PARAM,
  CHECKOUT_RETURN_SOURCE_PARAM,
  parseMissionPreviewAttribution,
  resolveCheckoutContext,
  type CheckoutAttribution,
} from '../../../shared/checkout-attribution';
import {
  loadCheckoutAttempt,
  restorePendingCheckoutAttempt,
  saveCheckoutAttempt,
} from '../../../shared/checkout-attempt-storage';
import {
  DESKTOP_CHECKOUT_HANDOFF,
  desktopAccountDigest,
  UNKNOWN_DESKTOP_ACCOUNT,
  type DesktopCheckoutHandoff,
} from '../../../shared/desktop-checkout-handoff';
import { getFirstTouchAcquisitionForCheckout } from '../../../shared/acquisition-source';

let checkoutInFlight = false;

/**
 * Funnel events via the raw Umami tracker (#4931). The tracker script is
 * `async` and typically loads AFTER the mount-time auto-resume runs, so a
 * fire-and-forget call would silently drop the only signed-in resume event
 * (#4934 round-4 F3). Events queue until window.umami exists and flush via
 * a short poll (500ms × 60 ≈ 30s, then give up — blocked tracker).
 * Analytics must never break checkout, hence the try/catch everywhere.
 */
const FUNNEL_QUEUE_LIMIT = 40;
const FUNNEL_FLUSH_INTERVAL_MS = 500;
const FUNNEL_FLUSH_MAX_ATTEMPTS = 60;
const pendingFunnelEvents: Array<{ entryId?: string; event: string; data?: Record<string, unknown> }> = [];
let funnelFlushTimer: number | null = null;

function getUmami(): { track: (event: string, data?: Record<string, unknown>) => void } | undefined {
  try {
    return (window as Window & {
      umami?: { track: (event: string, data?: Record<string, unknown>) => void };
    }).umami;
  } catch {
    return undefined;
  }
}

function optedOut(): boolean {
  try {
    return window.localStorage?.getItem('wm-analytics-opt-out') === '1';
  } catch {
    return false;
  }
}

function deliverStoredEvent(umami: NonNullable<ReturnType<typeof getUmami>>, event: string, data?: Record<string, unknown>, entryId?: string): void {
  if (optedOut()) return;
  if ((event === 'checkout-start' || event === 'checkout-handoff') && observeCheckoutReceipts(bucketProductIdForAnalytics)) {
    data = withCheckoutEntry(data, entryId);
  }
  void Promise.resolve(umami.track(event, data)).catch(() => {});
}

function flushPendingFunnelEvents(): boolean {
  const umami = getUmami();
  if (!umami) return false;
  for (const item of pendingFunnelEvents.splice(0, pendingFunnelEvents.length)) {
    try {
      deliverStoredEvent(umami, item.event, item.data, item.entryId);
    } catch { /* Keep undelivered markers for the next boot. */ }
  }
  return true;
}

function trackFunnelEvent(event: string, data?: Record<string, unknown>, entryId?: string): void {
  if (optedOut()) return;
  if (event === 'checkout-start' && !data?.replayed) data = { ...data, ...viewportAnalyticsFields() };
  const enrichedData = withFunnelLandingPageFamily(event, data);
  try {
    const umami = getUmami();
    if (umami) {
      if (data?.replayed) deliverStoredEvent(umami, event, enrichedData, entryId);
      else umami.track(event, enrichedData);
      return;
    }
    if (pendingFunnelEvents.length >= FUNNEL_QUEUE_LIMIT) pendingFunnelEvents.shift();
    entryId ??= persistFunnelEventForReplay(event, enrichedData);
    // Clerk can become signed in before the tracker loads. Keep the aggregate
    // event but never defer an experiment arm across that boundary.
    const queuedData = enrichedData && { ...enrichedData };
    if (queuedData) delete queuedData.authArm;
    pendingFunnelEvents.push({ event, data: queuedData, entryId });
    if (funnelFlushTimer === null) {
      let attempts = 0;
      funnelFlushTimer = window.setInterval(() => {
        attempts += 1;
        const flushed = flushPendingFunnelEvents();
        if ((flushed || attempts >= FUNNEL_FLUSH_MAX_ATTEMPTS) && funnelFlushTimer !== null) {
          window.clearInterval(funnelFlushTimer);
          funnelFlushTimer = null;
        }
      }, FUNNEL_FLUSH_INTERVAL_MS);
    }
  } catch {
    /* no-op — analytics can never break checkout */
  }
}

// Loaded off the critical path (#5396 budget); Clerk, which shows the card,
// loads later still.
void import('../../../shared/sign-up-escape-funnel')
  .then(({ createSignUpEscapeFunnel }) => registerSignUpEscapeFunnel(createSignUpEscapeFunnel({
    surface: 'pro-page',
    track: trackFunnelEvent,
    // trackFunnelEvent only queues in memory before Umami loads, and a
    // checkout redirect would drop the completion with the page.
    canDeliver: () => getUmami() !== undefined,
  })))
  .catch(() => { /* analytics can never break checkout */ });

/** Record the first /pro pageview reached through a content handoff. */
export function trackContentHandoff(): void {
  if (!getContentAttributionForAnalytics()) return;
  trackFunnelEvent('content-handoff');
}

/**
 * Closed product-id vocabulary for analytics (#4934 round-4 F2): the
 * resume path replays wm_checkout_product straight from the URL, so a
 * crafted value must not inject unbounded cardinality into Umami. Unknown
 * ids collapse to 'unknown'; checkout itself still receives the raw id
 * (backend validates). tiers.json is generated from the catalog, so the
 * allowlist is exactly the purchasable set for this build.
 */
const KNOWN_PRODUCT_IDS: ReadonlySet<string> = new Set(
  [
    ...(fallbackTiers as Array<{ monthlyProductId?: string; annualProductId?: string }>)
      .flatMap((tier) => [tier.monthlyProductId, tier.annualProductId]),
    // The WeChat Pay pass button (pricing-wechat-pass.ts) sells these.
    ...passProducts.passes.map((pass) => pass.dodoProductId),
  ].filter((id): id is string => typeof id === 'string' && id.length > 0),
);

function bucketProductIdForAnalytics(productId: string): string {
  return KNOWN_PRODUCT_IDS.has(productId) ? productId : 'unknown';
}

/**
 * Phase machine for the checkout flow. `loading_auth` and `creating_checkout`
 * drive the clicked CTA spinner; `rate_limited` disables every paid CTA until
 * Retry-After expires. `awaiting_auth` is intentionally not exposed — while
 * the Clerk modal is open the pricing section is covered by the modal
 * backdrop, so a service-level UI signal for that window adds no user-
 * visible value and creates lifecycle-recovery problems (watchdogs,
 * DOM polling, false-positive focus events). Keeping the pricing page
 * idle during auth means cancellation needs no recovery path — the UI
 * is already in the right state.
 *
 *   idle:               no checkout in progress; all CTAs clickable
 *   loading_auth:       loading sign-in before its modal is available
 *   creating_checkout:  post-auth, inside doCheckout's try/finally;
 *                       the clicked tier's CTA shows spinner, siblings
 *                       stay clickable (the service rejects concurrent starts)
 *   rate_limited:       provider cooldown; every paid CTA stays disabled
 *                       until retryAtMs and no checkout request is sent
 */
export type CheckoutPhase =
  | { kind: 'idle' }
  | { kind: 'loading_auth'; productId: string }
  | { kind: 'creating_checkout'; productId: string }
  | { kind: 'rate_limited'; retryAtMs: number };

let _phase: CheckoutPhase = { kind: 'idle' };
const phaseSubscribers = new Set<(phase: CheckoutPhase) => void>();
let checkoutRateLimitTimer: number | null = null;

function setPhase(phase: CheckoutPhase): void {
  _phase = phase;
  for (const cb of phaseSubscribers) {
    try { cb(phase); } catch (err) { console.error('[checkout] phase subscriber threw:', err); }
  }
}

export function subscribeCheckoutPhase(cb: (phase: CheckoutPhase) => void): () => void {
  phaseSubscribers.add(cb);
  cb(_phase);
  return () => { phaseSubscribers.delete(cb); };
}

function currentCheckoutRateLimitSeconds(): number {
  if (_phase.kind !== 'rate_limited') return 0;
  return checkoutRetryRemainingSeconds(Date.now(), _phase.retryAtMs);
}

function activateCheckoutRateLimit(retryAfterHeader: string | null): number {
  const retryAfterSeconds = parseCheckoutRetryAfterSeconds(retryAfterHeader);
  const retryAtMs = checkoutRetryAtMs(Date.now(), retryAfterSeconds);
  if (checkoutRateLimitTimer) window.clearTimeout(checkoutRateLimitTimer);
  setPhase({ kind: 'rate_limited', retryAtMs });
  checkoutRateLimitTimer = window.setTimeout(() => {
    checkoutRateLimitTimer = null;
    if (_phase.kind === 'rate_limited' && currentCheckoutRateLimitSeconds() === 0) {
      setPhase({ kind: 'idle' });
    }
  }, retryAfterSeconds * 1_000);
  showCheckoutRateLimitToast(retryAfterSeconds);
  return retryAfterSeconds;
}

// Synchronous whole-start re-entrancy guard (#4934 round-4 F4):
// `checkoutInFlight` is only set inside doCheckout, AFTER the awaited
// ensureClerk() — rapid double-clicks both pass the entry check and
// double-fire checkout-start (checkout itself stays single: doCheckout
// re-checks the flag). This flag is set before any await and cleared
// when startCheckout settles.
let startCheckoutEntryInFlight = false;

export async function startCheckout(
  productId: string,
  options?: {
    /** Display only. Never put review text into a return URL or a payment request. */
    review?: string;
    switchUserId?: string;
    referralCode?: string;
    discountCode?: string;
    attributionSource?: string;
    checkoutAttribution?: CheckoutAttribution;
    desktopHandoff?: DesktopCheckoutHandoff;
    bypassPendingGuard?: boolean;
  },
): Promise<boolean> {
  if (checkoutInFlight) return false;
  if (startCheckoutEntryInFlight) return false;
  startCheckoutEntryInFlight = true;
  // Captured before loading_auth disables the clicked CTA (which drops its
  // focus), so the auth chooser can hand focus back on cancel.
  const trigger = (document.activeElement as HTMLElement | null) ?? null;
  document.getElementById('wm-checkout-error-toast')?.remove();
  if (_phase.kind === 'idle') setPhase({ kind: 'loading_auth', productId });
  try {
    return await startCheckoutInner(productId, options, trigger);
  } finally {
    startCheckoutEntryInFlight = false;
    if (_phase.kind === 'loading_auth') setPhase({ kind: 'idle' });
  }
}

function errorNameForFingerprint(err: unknown): string {
  return err instanceof Error && err.name ? err.name : 'Error';
}

const emittedProAuthUnavailableKeys = new Set<string>();

/** Test-only reset for per-session `/pro` auth-unavailable deduplication. */
export function resetProAuthUnavailableDedupeForTesting(): void {
  emittedProAuthUnavailableKeys.clear();
}

export function trackProAuthUnavailable(
  surface: 'pro-page' | 'pro-nav',
  reason: AuthUnavailableReason,
  action?: string,
): void {
  if (
    (reason === 'clerk_load_failed' || reason === 'clerk_load_timeout')
    && isChineseInAppBrowserUserAgent()
  ) {
    return;
  }
  const dedupeKey = `${surface}:${reason}`;
  if (emittedProAuthUnavailableKeys.has(dedupeKey)) return;
  emittedProAuthUnavailableKeys.add(dedupeKey);
  trackFunnelEvent(AUTH_UNAVAILABLE_EVENT, {
    surface,
    reason,
    ...(action ? { action } : {}),
  });
}

async function startCheckoutInner(
  productId: string,
  options?: Parameters<typeof startCheckout>[1],
  trigger: HTMLElement | null = null,
): Promise<boolean> {
  let c: LoadedClerk;
  try {
    c = await ensureClerk();
  } catch (err) {
    if (err instanceof SiteDataBlockedError) {
      trackProAuthUnavailable('pro-page', 'site_data_blocked', 'load-clerk');
      showCheckoutErrorToast(SITE_DATA_BLOCKED_MESSAGE);
      return false;
    }
    console.error('[checkout] Failed to load Clerk:', err);
    trackProAuthUnavailable('pro-page', classifyAuthUnavailableThrown(err), 'load-clerk');
    if (!isChineseInAppBrowserUserAgent()) {
      Sentry.captureException(err, {
        tags: { surface: 'pro-marketing', action: 'load-clerk', kind: 'auth_surface_failed' },
        fingerprint: ['pro-auth-failed', 'pro-marketing', 'load-clerk', errorNameForFingerprint(err)],
      });
    }
    showCheckoutErrorToast(`Sign-in could not load. ${AUTH_BLOCKED_HINT}`);
    return false;
  }

  if (options?.switchUserId && c.user?.id !== options.switchUserId) return false;
  // A plan change or status check cannot create a checkout session.
  const plan = annualSwitchState(c.user?.id ?? null);
  if (options?.switchUserId || plan === 'pending' || (plan && productId === PRO_YEARLY_PRODUCT_ID)) {
    return checkoutAs(c, productId, options ?? {});
  }
  // Funnel (#4931): every /pro checkout CTA routes through here. authed:false
  // marks intent clicks that detour through the Clerk sign-in modal first.
  const checkoutAttribution = parseMissionPreviewAttribution(
    options?.checkoutAttribution?.missionId,
    options?.checkoutAttribution?.panelKey,
  );
  trackFunnelEvent('checkout-start', {
    productId: bucketProductIdForAnalytics(productId),
    surface: 'pro-page',
    authed: Boolean(c.user),
    ...(checkoutAttribution
      ? { missionId: checkoutAttribution.missionId, panelKey: checkoutAttribution.panelKey }
      : {}),
  });

  if (!c.user) {
    // The control picks a form before Clerk opens (#10842). Under strict
    // enumeration protection each form strands the other group: a new address
    // in sign-in, or an existing one in sign-up, reaches a code screen that
    // sends no code. Both return URLs carry the checkout intent, so the footer
    // link in either form still resumes via tryResumeCheckoutFromUrl. Never
    // Clerk's combined sign-in/sign-up flow: it hid new-email sign-ups under
    // strict enumeration protection (#10493).
    // Auth has loaded: release the CTA so focus can return to it on cancel.
    // The chooser's backdrop blocks clicks and the entry guard blocks re-entry.
    if (_phase.kind === 'loading_auth') setPhase({ kind: 'idle' });
    const enrollment = !options?.desktopHandoff && KNOWN_PRODUCT_IDS.has(productId)
      ? await enrollCheckoutAuth(Boolean(getUmami()?.track)) : undefined;
    if (c.user) return checkoutAs(c, productId, options ?? {});
    const assignment = enrollment?.assignment;
    const fields = assignment && { authArm: assignment.arm, vw: assignment.vw };
    if (enrollment?.fresh) trackFunnelEvent('checkout-auth-assigned', {
      productId: bucketProductIdForAnalytics(productId), surface: 'pro-page', ...fields,
    });
    const direct = assignment?.arm === 'signup';
    let form: CheckoutAuthForm = 'sign-up';
    if (!direct) {
      trackFunnelEvent('checkout-chooser-shown', { productId: bucketProductIdForAnalytics(productId), surface: 'pro-page', ...fields });
      const choice = await askCheckoutAuthForm(trigger, options?.review);
      // Another tab can sign in while the chooser is open.
      trackFunnelEvent('checkout-auth-choice', {
        productId: bucketProductIdForAnalytics(productId), surface: 'pro-page', choice, ...(!c.user && fields),
      });
      if (choice === 'cancel' || choice === 'dismiss') return false;
      if (c.user) return checkoutAs(c, productId, options ?? {});
      form = choice;
    }
    const attemptId = options?.desktopHandoff ? undefined : rememberAuthAttempt(productId, assignment);
    const returnUrl = buildCheckoutReturnUrl(window.location.href, productId, { ...options, attemptId });
    setAuthReturnUrls({ afterSignInUrl: returnUrl, afterSignUpUrl: returnUrl });
    try {
      if (form === 'sign-up') c.openSignUp({
        forceRedirectUrl: returnUrl, signInForceRedirectUrl: returnUrl, ...signupIntentProps('plan'),
        ...(direct && { appearance: { elements: { footerActionLink: { fontWeight: 700, textDecoration: 'underline' } } } }),
      });
      else c.openSignIn({ forceRedirectUrl: returnUrl, signUpForceRedirectUrl: returnUrl, ...signupIntentProps('plan') });
    } catch (err) {
      console.error(`[checkout] Failed to open ${form}:`, err);
      if (!options?.desktopHandoff) rememberAuthAttempt(productId);
      trackFunnelEvent('checkout-auth-open-failed', { productId: bucketProductIdForAnalytics(productId), surface: 'pro-page', form, ...fields });
      trackProAuthUnavailable('pro-page', 'auth_open_failed', `checkout-${form}`);
      Sentry.captureException(err, {
        tags: { surface: 'pro-marketing', action: `checkout-${form}`, kind: 'auth_surface_failed' },
        fingerprint: ['pro-auth-failed', 'pro-marketing', `checkout-${form}`, errorNameForFingerprint(err)],
      });
      showCheckoutErrorToast(`${form === 'sign-up' ? 'Sign-up' : 'Sign-in'} could not open. Please try again.`);
      return false;
    }
    trackAuthStep(c, productId, form, fields);
    return false;
  }

  return checkoutAs(c, productId, options ?? {});
}

type CheckoutAuthForm = 'sign-in' | 'sign-up';

/** Funnel: the auth modal opened for a checkout click, and whether it closed without sign-in. */
function trackAuthStep(c: LoadedClerk, productId: string, form: CheckoutAuthForm, fields?: { authArm: string; vw: string }): void {
  trackFunnelEvent('checkout-auth-shown', { productId: bucketProductIdForAnalytics(productId), surface: 'pro-page', form, ...fields });
  try {
    watchAuthModalDismissal({
      isSignedIn: () => Boolean(c.user),
      onDismissed: ({ reachedCodeStep }) => {
        trackFunnelEvent('checkout-auth-dismissed', {
          productId: bucketProductIdForAnalytics(productId),
          surface: 'pro-page',
          ...fields,
          form,
          reachedCodeStep,
        });
      },
    });
  } catch {
    /* analytics can never break checkout */
  }
}

/** A resumed checkout counts as a new account when Clerk created the user this recently. */
export const NEW_ACCOUNT_WINDOW_MS = 15 * 60_000;

export function isRecentlyCreated(createdAt: Date | number | null | undefined, now: number): boolean {
  const created = createdAt instanceof Date ? createdAt.getTime() : createdAt;
  if (typeof created !== 'number' || !Number.isFinite(created)) return false;
  const age = now - created;
  return age >= 0 && age < NEW_ACCOUNT_WINDOW_MS;
}

type ProCheckoutOptions = NonNullable<Parameters<typeof startCheckout>[1]> & {
  skipAuthAttempt?: boolean;
};

/**
 * A desktop handoff names the account signed in to the app (#10342), but
 * checkout runs on this browser's session. When they differ, the buyer picks:
 * switch to the desktop account and resume this checkout after sign-in, or
 * upgrade the browser account knowingly, which drops the "the app will
 * update" return copy. Resolves the options to check out with and the
 * account they were approved for, or null when checkout must not start now.
 */
async function confirmDesktopAccount(
  c: LoadedClerk,
  productId: string,
  options: ProCheckoutOptions,
): Promise<{ options: ProCheckoutOptions; userId?: string } | null> {
  const desktopAccount = options.desktopHandoff?.account;
  if (!c.user) return { options };
  if (!desktopAccount || await desktopAccountDigest(c.user.id) === desktopAccount) {
    return { options, userId: c.user.id };
  }

  const shownUserId = c.user.id;
  const browserAccount = c.user.primaryEmailAddress?.emailAddress || 'this account';
  const choice = await askDesktopAccountChoice(browserAccount, desktopAccount !== UNKNOWN_DESKTOP_ACCOUNT);
  // Another tab can switch the browser session while the dialog is open. The
  // buyer approved the account they were shown, not whichever is current.
  if (choice !== 'cancel' && c.user?.id !== shownUserId) {
    return confirmDesktopAccount(c, productId, options);
  }
  if (choice === 'upgrade-browser-account') {
    const { desktopHandoff: _dropped, ...browserOptions } = options;
    return { options: browserOptions, userId: shownUserId };
  }
  if (choice === 'switch-account') {
    const returnUrl = buildCheckoutReturnUrl(window.location.href, productId, options);
    try {
      // The callback replaces Clerk's after-sign-out navigation, which would
      // leave /pro before sign-in opens.
      setAuthReturnUrls({ afterSignInUrl: returnUrl, afterSignUpUrl: returnUrl });
      await c.signOut(() => c.openSignIn({ forceRedirectUrl: returnUrl, signUpForceRedirectUrl: returnUrl, ...signupIntentProps('plan') }));
    } catch (err) {
      console.error('[checkout] Failed to switch account:', err);
      trackProAuthUnavailable('pro-page', 'auth_open_failed', 'desktop-account-switch');
      Sentry.captureException(err, {
        tags: { surface: 'pro-marketing', action: 'desktop-account-switch', kind: 'auth_surface_failed' },
        fingerprint: ['pro-auth-failed', 'pro-marketing', 'desktop-account-switch', errorNameForFingerprint(err)],
      });
      showCheckoutErrorToast('Sign-in could not open. Please try again.');
    }
  }
  return null;
}

/**
 * Checkout runs on whatever session Clerk holds when the token is read, and
 * another tab can switch it after the account check. doCheckout re-reads the
 * account at that point and comes back here, without a pending-payment
 * bypass the new account never approved.
 */
async function checkoutAs(c: LoadedClerk, productId: string, options: ProCheckoutOptions): Promise<boolean> {
  const confirmed = await confirmDesktopAccount(c, productId, options);
  if (!confirmed) return false;
  const { userId } = confirmed;
  const plan = annualSwitchState(userId ?? null);
  if (options.switchUserId && (userId !== options.switchUserId || plan !== 'pro_monthly' || productId !== PRO_YEARLY_PRODUCT_ID)) return false;
  if (plan === 'pending') return false;
  if (userId && productId === PRO_YEARLY_PRODUCT_ID && plan) {
    if (plan === 'pro_monthly') await runProAnnualSwitchFlow(annualSwitchOptions(userId));
    return false;
  }
  // An individual Pro holder moves to API Starter in place instead of buying a
  // second subscription. Every other account continues to checkout.
  if (API_STARTER_PRODUCT_IDS.has(productId) && await offerApiStarterSwitch() === 'shown') return false;
  const { bypassPendingGuard: _dropped, ...fresh } = options;
  return doCheckout(productId, { ...confirmed.options, skipAuthAttempt: !!options.desktopHandoff || options.skipAuthAttempt }, confirmed.userId
    ? { userId: confirmed.userId, restart: () => checkoutAs(c, productId, fresh) }
    : undefined);
}

// Run before the pricing cards read history. A cancellation can select a
// plan for display only, never authorize a new checkout or a pending bypass.
export function consumeCheckoutCancellation(): void {
  replayProFunnel(bucketProductIdForAnalytics, trackFunnelEvent);
  const plan = cancelledCheckoutPlan(window.location.search, fallbackTiers);
  if (!plan) return;
  replayDashboardCheckout(bucketProductIdForAnalytics, trackFunnelEvent);
  window.history.replaceState({ pricingProductId: plan.productId }, '', window.location.pathname + plan.hash);
  trackFunnelEvent('checkout-cancel-return', {
    productId: plan.productId, providerReferrer: Boolean(safeHostedCheckoutUrl(document.referrer)),
  });
}

export async function tryResumeCheckoutFromUrl(): Promise<boolean> {
  const intent = parseCheckoutIntentFromSearch(window.location.search);
  if (!intent) return false;

  // Strip BEFORE any await so a fast reload sees the clean URL.
  const cleanSearch = stripCheckoutIntentFromSearch(window.location.search);
  const cleanUrl = window.location.pathname + cleanSearch + window.location.hash;
  window.history.replaceState({ pricingProductId: intent.productId }, '', cleanUrl);

  let c: LoadedClerk;
  try {
    c = await ensureClerk();
  } catch {
    return false;
  }
  if (!c.user) return false;
  const {
    productId,
    referralCode,
    discountCode,
    attributionSource,
    checkoutAttribution,
    desktopHandoff,
  } = intent;
  // Funnel (#4931): post-sign-in auto-resume — the pre-auth click already
  // fired checkout-start{authed:false}; this marks the resumed attempt.
  // productId is URL-derived here — bucketed for analytics (round-4 F2).
  const newAccount = isRecentlyCreated(c.user.createdAt, Date.now());
  // Bind retries locally. Only Convex checks the saved account preference,
  // so signed-in Umami events must omit the arm, including on handoff.
  const matched = !desktopHandoff && authAttempt(productId, c.user.id, { returnId: intent.attemptId });
  trackFunnelEvent('checkout-start', {
    productId: bucketProductIdForAnalytics(productId),
    surface: 'pro-resume',
    authed: true,
    newAccount,
    ...(checkoutAttribution
      ? { missionId: checkoutAttribution.missionId, panelKey: checkoutAttribution.panelKey }
      : {}),
  });
  return checkoutAs(c, productId, {
    skipAuthAttempt: !matched,
    referralCode,
    discountCode,
    attributionSource,
    checkoutAttribution,
    desktopHandoff,
  });
}

async function doCheckout(
  productId: string,
  options: ProCheckoutOptions,
  account?: { userId: string; restart: () => Promise<boolean> },
): Promise<boolean> {
  if (account && annualSwitchState(account.userId) === 'pending') return false;
  const cooldownSeconds = currentCheckoutRateLimitSeconds();
  if (cooldownSeconds > 0) {
    showCheckoutRateLimitToast(cooldownSeconds);
    return false;
  }
  if (_phase.kind === 'rate_limited') setPhase({ kind: 'idle' });
  if (checkoutInFlight) return false;
  checkoutInFlight = true;
  // Refresh after failure and Back from Dodo both need the latest choice.
  // Only the URL intent can start checkout, never this display hint.
  try {
    if (window.history.state?.pricingProductId !== productId) {
      window.history.replaceState({ ...window.history.state, pricingProductId: productId }, '');
    }
  } catch {
    // History can be unavailable in embedded browsers. Payment still works.
  }
  let redirecting = false;
  let accountChanged = false;
  const checkoutContext = resolveCheckoutContext({
    surface: options.checkoutAttribution ? 'mission-preview' : 'dashboard',
    attribution: options.checkoutAttribution,
  });
  const returnId = options.desktopHandoff ? undefined : globalThis.crypto?.randomUUID?.();
  const previous = returnId ? loadCheckoutAttempt() : null;
  saveCheckoutAttempt({
    version: 2,
    productId,
    returnId,
    buyerKey: deriveActivationAccountKey(account?.userId) ?? undefined,
    referralCode: options.referralCode,
    discountCode: options.discountCode,
    startedAt: Date.now(),
    context: checkoutContext,
  });
  // Phase transitions to creating_checkout ONLY here, not in
  // startCheckout's no-user branch. This narrow window (post-auth,
  // edge call + Dodo SDK import + overlay open) is the only time the
  // pricing page is visible AND the checkout is mid-work, so it's the
  // only time the clicked CTA should show a spinner.
  setPhase({ kind: 'creating_checkout', productId });

  // Best-effort visual bridge between Clerk modal close and Dodo
  // overlay paint. Covers two common sources of blank-screen feel:
  //   1. Auto-resume after sign-in fires doCheckout synchronously; the
  //      Clerk modal's close animation leaves a visual void until the
  //      Dodo overlay paints, which requires a lazy SDK import and an
  //      /api/create-checkout round-trip.
  //   2. Direct click from an already-signed-in user still incurs the
  //      SDK lazy-load + network latency before the overlay appears.
  // Unmount is best-effort — the Dodo SDK exposes no "overlay visible"
  // event, so `DodoPayments.Checkout.open()` returning is the closest
  // proxy we have. A 10s safety fallback shows a toast instead of
  // leaving the interstitial wedged if the SDK or network hangs.
  const apiBase = resolveProApiBase();
  const checkoutFallbackUrl = resolveProCheckoutFallbackUrl(apiBase);

  try {
    // Mount INSIDE try so any future code added before `mountCheckout-
    // Interstitial()` throwing can't leak the overlay (the previous
    // layout put the mount above the try, which was brittle to
    // refactors).
    mountCheckoutInterstitial();
    const token = await getAuthToken();
    if (!token) {
      console.error('[checkout] No auth token after retry');
      trackFunnelEvent(CHECKOUT_UNAVAILABLE_EVENT, {
        surface: 'pro-page',
        reason: 'no_token',
        productId: bucketProductIdForAnalytics(productId),
      });
      Sentry.captureMessage('Checkout missing auth token after retry', {
        level: 'warning',
        tags: {
          surface: 'pro-marketing',
          code: 'session_expired',
          kind: 'checkout_request_failed',
        },
        fingerprint: ['checkout-error', 'pro-marketing', 'no-token'],
      });
      showCheckoutErrorToast('Your sign-in could not be verified. Please sign in again and retry.');
      return false;
    }
    if (account && (await ensureClerk().catch(() => null))?.user?.id !== account.userId) {
      accountChanged = true;
      return false;
    }

    if (account && annualSwitchState(account.userId) === 'pending') return false;
    // Transient CF/origin 502s on this POST are retried once with an
    // Idempotency-Key (server dedupes replays — api/_idempotency.ts).
    // WORLDMONITOR-Q4: without this, every transient was a lost checkout.
    const savedAuth = account && !options.skipAuthAttempt ? authAttempt(productId, account.userId, 'retry') : undefined;
    const resp = await postCreateCheckout(createDefaultCheckoutTransportDeps(), {
      url: `${apiBase}/create-checkout`,
      fallbackUrl: checkoutFallbackUrl,
      token,
      payload: {
        productId,
        // #4449 review: use the GUARDED return contract, not the bare
        // `?wm_checkout=success` marker. With hosted redirect now the primary
        // flow, Dodo sends the buyer to this URL for EVERY outcome (success,
        // failure, cancel, pending) — `?wm_checkout=success` would false-succeed
        // a failed/pending/no-ID return. `?wm_checkout=return` only reconciles
        // success against authoritative Dodo evidence. See checkout-return.ts.
        returnUrl: options.desktopHandoff
          ? `${DASHBOARD_CHECKOUT_RETURN_URL}&${CHECKOUT_RETURN_SOURCE_PARAM}=${DESKTOP_CHECKOUT_HANDOFF}`
          : returnId ? `${DASHBOARD_CHECKOUT_RETURN_URL}&${CHECKOUT_ATTEMPT_PARAM}=${returnId}` : DASHBOARD_CHECKOUT_RETURN_URL,
        discountCode: options.discountCode,
        referralCode: options.referralCode,
        attributionSource: options.attributionSource,
        authExperiment: savedAuth,
        acquisition: getFirstTouchAcquisitionForCheckout(),
        // #4438: only set when the user confirmed "start a new checkout anyway"
        // from the pending-payment dialog. Skips the backend pending guard.
        ...(options.bypassPendingGuard ? { bypassPendingGuard: true } : {}),
      },
    });

    if (!resp.ok) {
      const rawText = await resp.text().catch(() => '');
      const err = parseJsonObject(rawText);
      console.error('[checkout] Edge error:', resp.status, err);
      if (resp.status === 429) {
        const retryAfterSeconds = activateCheckoutRateLimit(
          resp.headers.get('Retry-After'),
        );
        Sentry.captureMessage('Checkout temporarily rate limited', {
          level: 'info',
          tags: { surface: 'pro-marketing', code: 'rate_limited' },
          extra: { retryAfterSeconds },
        });
      } else if (resp.status === 409 && err?.error === ACTIVE_SUBSCRIPTION_EXISTS) {
        trackFunnelEvent('checkout-active-subscription', { surface: 'pro-page' });
        // Confirm with the user before taking them to the portal.
        // Uses the whitelisted plan name ONLY — raw server message is
        // logged to Sentry above but never rendered. Dialog is inline
        // here (no shared component with main app — /pro is a separate
        // build). Same semantics: confirm → new-tab portal, dismiss →
        // stay in place.
        //
        // Token is re-fetched inside onConfirm rather than captured
        // from this closure: Clerk tokens expire in ~60s and the user
        // may spend longer than that reading the dialog before clicking.
        // Using a stale `token` would 401 at /customer-portal.
        // If checkout failed over from primary to fallback before returning
        // 409 ACTIVE_SUBSCRIPTION_EXISTS, route follow-up plan-change and
        // billing-portal calls to the host that actually answered.
        const respondingApiBase = resolveRespondingApiBase(resp, apiBase);
        const planKey = err?.subscription?.planKey;
        // A paused hold is not an upgrade case: the card has to be fixed first.
        const paused = err?.subscription?.status === 'on_hold';
        const showGuidedDuplicateDialog = (): void => showProDuplicateSubscriptionDialog({
          planDisplayName: resolveProPlanDisplayName(planKey),
          // Picks the guided cancel-then-rebuy copy for the Pro → Pro Business
          // pairing; every other pairing keeps the portal line.
          targetProductId: productId,
          paused,
          onConfirm: async () => {
            // Pre-open the tab SYNCHRONOUSLY inside the click handler
            // BEFORE any await so the popup blocker treats it as a
            // genuine user-gesture open. If we waited until after
            // getAuthToken() + the portal fetch, browsers would
            // suppress the window.open() because the user gesture was
            // already consumed.
            const reservedWin = prereserveBillingPortalTab();
            const freshToken = await getAuthToken();
            if (!freshToken) {
              console.error('[checkout] No token available for billing portal');
              if (reservedWin && !reservedWin.closed) reservedWin.close();
              return;
            }
            void openBillingPortal(freshToken, reservedWin, respondingApiBase);
          },
          onDismiss: () => { /* stay on /pro */ },
        });
        const openPortalFromDialog = (): void => {
          const reservedWin = prereserveBillingPortalTab();
          void getAuthToken().then((freshToken) => {
            if (freshToken) void openBillingPortal(freshToken, reservedWin, respondingApiBase);
            else if (reservedWin && !reservedWin.closed) reservedWin.close();
          });
        };
        // An active Pro Monthly moves to Pro Yearly in place, with the offer
        // while it runs; the guided dialog stays the fallback.
        if (!paused && planKey === 'pro_monthly' && productId === PRO_YEARLY_PRODUCT_ID) {
          unmountCheckoutInterstitial();
          await runProAnnualSwitchFlow({
            apiBase: respondingApiBase,
            getToken: getAuthToken,
            getUserId: async () => (await ensureClerk().catch(() => null))?.user?.id ?? null,
            openPortal: openPortalFromDialog,
            fallback: showGuidedDuplicateDialog,
          });
        // An active Pro moves to Pro Business in place (prorated Dodo plan
        // change); the guided dialog stays the fallback when no preview comes back.
        } else if (
          !paused &&
          PRO_BUSINESS_PRODUCT_IDS.has(productId) &&
          typeof planKey === 'string' &&
          IN_PLACE_UPGRADE_SOURCE_PLANS.has(planKey)
        ) {
          void runProBusinessUpgradeFlow({
            apiBase: respondingApiBase,
            planDisplayName: resolveProPlanDisplayName(planKey),
            getToken: getAuthToken,
            getUserId: async () => (await ensureClerk().catch(() => null))?.user?.id ?? null,
            openPortal: openPortalFromDialog,
            fallback: showGuidedDuplicateDialog,
          });
        } else {
          showGuidedDuplicateDialog();
        }
        Sentry.captureMessage('Duplicate subscription checkout attempt', {
          level: 'info',
          tags: { surface: 'pro-marketing', code: 'duplicate_subscription' },
          extra: { serverMessage: err?.message },
        });
      } else if (resp.status === 409 && err?.error === PAYMENT_IN_PROGRESS) {
        trackFunnelEvent('checkout-payment-pending', { surface: 'pro-page' });
        restorePendingCheckoutAttempt(previous, returnId);
        // #4438: a recent same-tier 3DS payment is still pending. Confirm before
        // stacking a duplicate — the pending one may still be completing. On
        // confirm, re-run with bypassPendingGuard so the backend skips the guard
        // and the redirect proceeds. Inline dialog (no shared component — /pro is
        // a separate build); whitelisted plan name only, raw message to Sentry.
        const planKey = err?.pendingPayment?.planKey;
        showProPendingPaymentDialog({
          planDisplayName: resolveProPlanDisplayName(planKey),
          onConfirm: () => {
            void doCheckout(productId, { ...options, bypassPendingGuard: true }, account);
          },
          onDismiss: () => { /* stay on /pro; pending payment may still complete */ },
        });
        Sentry.captureMessage('Pending-payment checkout attempt', {
          level: 'info',
          tags: { surface: 'pro-marketing', code: 'payment_in_progress' },
          extra: { serverMessage: err?.message },
        });
      } else {
        // Everything the chain above does not name. Previously this arm was a
        // bare `return false`: the interstitial unmounted, no toast appeared,
        // and nothing reached Sentry, so the buyer saw a click that did
        // nothing and we saw no event at all.
        //
        // WORLDMONITOR-Q4 made that gap wider rather than narrower. This
        // surface shares `checkout-transport.ts` byte-for-byte with the
        // dashboard (tests/marketing-mirror-parity.test.mts), so it inherited
        // the widened Cloudflare 52x retry — and with it the 409
        // `idempotency_conflict` a replay draws when it races a still-running
        // first attempt. The dashboard classifies that as retryable; here it
        // has no branch at all. Reporting is the half that was never mirrored.
        const httpReason = classifyCheckoutUnavailableHttpStatus(resp.status);
        trackFunnelEvent(CHECKOUT_UNAVAILABLE_EVENT, {
          surface: 'pro-page',
          reason: httpReason,
          productId: bucketProductIdForAnalytics(productId),
        });
        Sentry.captureMessage(`Checkout edge error: ${resp.status}`, {
          level: 'error',
          tags: {
            surface: 'pro-marketing',
            code: 'service_unavailable',
            // Claims this as a first-party report for the zero-frame gate, the
            // same contract src/services/checkout-sentry-policy.ts encodes.
            kind: 'checkout_request_failed',
          },
          fingerprint: ['checkout-edge-error', 'pro-marketing', httpReason],
          extra: {
            httpStatus: resp.status,
            serverMessage: err?.message ?? err?.error,
            ...snapshotProUpstreamResponse(resp, rawText),
          },
        });
        showCheckoutErrorToast();
      }
      return false;
    }

    const result = await resp.json();
    const hostedCheckoutUrl = safeHostedCheckoutUrl(result?.checkout_url);
    if (!hostedCheckoutUrl) {
      // 200 OK but no usable checkout_url (missing, or an untrusted/unparseable
      // origin rejected by safeHostedCheckoutUrl). Report to Sentry for parity
      // with the dashboard's missing-checkout-url path — otherwise this
      // server-contract violation is invisible (was console.error only).
      console.error('[checkout] No usable checkout_url in response');
      trackFunnelEvent(CHECKOUT_UNAVAILABLE_EVENT, {
        surface: 'pro-page',
        reason: 'missing_checkout_url',
        productId: bucketProductIdForAnalytics(productId),
      });
      Sentry.captureMessage('Checkout returned 200 without a usable checkout_url', {
        level: 'error',
        tags: {
          surface: 'pro-marketing',
          code: 'missing_checkout_url',
          kind: 'checkout_request_failed',
        },
        fingerprint: ['checkout-error', 'pro-marketing', 'missing_checkout_url'],
      });
      showCheckoutErrorToast();
      return false;
    }

    // #4449: navigate the top window to Dodo's HOSTED checkout instead of the
    // overlay iframe. The overlay cannot host Dodo's nested 3DS/fraud stack
    // (Hyperswitch → Airwallex → Sardine) — the device sensors it needs are
    // blocked two frames deep, so card payments requiring 3DS hung forever at
    // "Processing…" (HAR-confirmed; see #4449/#4450). Dodo documents redirect as
    // the primary flow. The overlay Initialize/onEvent machinery above is left
    // dormant pending removal.
    if (savedAuth) rememberAuthAttempt(productId);
    trackFunnelEvent('checkout-handoff', {
      surface: 'pro-page', productId: bucketProductIdForAnalytics(productId), ...viewportAnalyticsFields(),
    });
    window.location.assign(hostedCheckoutUrl);
    redirecting = true;

    return true;
  } catch (err) {
    console.error('[checkout] Failed:', err);
    trackFunnelEvent(CHECKOUT_UNAVAILABLE_EVENT, {
      surface: 'pro-page',
      reason: classifyCheckoutUnavailableThrown(err),
      productId: bucketProductIdForAnalytics(productId),
    });
    // The transport's 15s budget and a double network failure both land here.
    // Console-only was the reason WORLDMONITOR-Q4 stayed open on this surface
    // after the dashboard half was fixed: no event is emitted, so no filter
    // policy — this bundle's or any other — gets a say. `kind` claims it as a
    // first-party report so a zero-frame rejection is not read as extension
    // noise wherever this event is filtered.
    Sentry.captureException(err, {
      level: 'error',
      tags: {
        surface: 'pro-marketing',
        code: 'service_unavailable',
        kind: 'checkout_request_failed',
      },
      fingerprint: ['checkout-request-failed', 'pro-marketing', 'exception', errorNameForFingerprint(err)],
      extra: {
        primaryApiBase: apiBase,
        fallbackUrl: checkoutFallbackUrl,
      },
    });
    showCheckoutErrorToast();
    return false;
  } finally {
    if (redirecting) holdCheckoutUntilNavigation();
    else releaseCheckout();
    if (accountChanged) void account?.restart();
  }
}

function releaseCheckout(): void {
  checkoutInFlight = false;
  unmountCheckoutInterstitial();
  if (_phase.kind === 'creating_checkout') setPhase({ kind: 'idle' });
}

// `location.assign` only starts navigation: this page stays clickable until
// Dodo's page loads, often 1-3 s later. Releasing the guard on return let a
// second click create a second Dodo session. Hold the guard, spinner and
// interstitial until the page is gone; release when the buyer comes back
// through the back-forward cache, or when the navigation never happened
// (stopped, blocked) so the CTA cannot stay dead.
const REDIRECT_HOLD_MS = 15_000;

function holdCheckoutUntilNavigation(): void {
  const release = () => {
    clearTimeout(timer);
    window.removeEventListener('pageshow', onPageShow);
    releaseCheckout();
  };
  const onPageShow = (event: PageTransitionEvent) => {
    if (event.persisted) release();
  };
  window.addEventListener('pageshow', onPageShow);
  const timer = setTimeout(release, REDIRECT_HOLD_MS);
}

// Dodo's hosted-checkout origins. Redirect mode (#4449) navigates the top
// window to the hosted checkout, so validate the server-provided `checkout_url`
// before `window.location.assign` (open-redirect guard against an unexpected
// origin / `javascript:` URL).
const HOSTED_CHECKOUT_HOSTS = new Set([
  'checkout.dodopayments.com',
  'test.checkout.dodopayments.com',
]);

function safeHostedCheckoutUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:') return null;
    if (!HOSTED_CHECKOUT_HOSTS.has(url.hostname)) return null;
    return url.toString();
  } catch {
    return null;
  }
}

const INTERSTITIAL_ID = 'wm-checkout-interstitial';
const INTERSTITIAL_SAFETY_MS = 10_000;
let interstitialSafetyTimer: ReturnType<typeof setTimeout> | null = null;

function mountCheckoutInterstitial(): void {
  if (document.getElementById(INTERSTITIAL_ID)) return;

  const overlay = document.createElement('div');
  overlay.id = INTERSTITIAL_ID;
  overlay.setAttribute('role', 'status');
  overlay.setAttribute('aria-live', 'polite');
  Object.assign(overlay.style, {
    position: 'fixed',
    inset: '0',
    zIndex: '99990',
    background: 'rgba(10, 10, 10, 0.82)',
    backdropFilter: 'blur(4px)',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: '16px',
    color: '#e8e8e8',
    fontSize: '14px',
    fontFamily: "'SF Mono', Monaco, 'Cascadia Code', 'Fira Code', monospace",
    transition: 'opacity 0.2s ease',
    opacity: '0',
  });
  overlay.innerHTML = `
    <div style="width:36px;height:36px;border:3px solid rgba(68,255,136,0.2);border-top-color:#44ff88;border-radius:50%;animation:wm-checkout-spin 0.8s linear infinite;"></div>
    <div>Opening checkout…</div>
    <style>@keyframes wm-checkout-spin { to { transform: rotate(360deg); } }</style>
  `;
  document.body.appendChild(overlay);
  requestAnimationFrame(() => { overlay.style.opacity = '1'; });

  interstitialSafetyTimer = setTimeout(() => {
    unmountCheckoutInterstitial();
    showCheckoutLoadingToast();
  }, INTERSTITIAL_SAFETY_MS);
}

function unmountCheckoutInterstitial(): void {
  if (interstitialSafetyTimer) {
    clearTimeout(interstitialSafetyTimer);
    interstitialSafetyTimer = null;
  }
  // If the 10s safety timer already fired, the overlay was swapped for
  // a "Still loading…" toast. Once the checkout settles (success,
  // failure, or user-close), that toast is stale — actively remove it
  // so the user isn't staring at a false in-progress indicator after
  // Dodo has already opened or the request has errored.
  const toast = document.getElementById('wm-checkout-loading-toast');
  if (toast) toast.remove();

  const overlay = document.getElementById(INTERSTITIAL_ID);
  if (!overlay) return;
  overlay.style.opacity = '0';
  setTimeout(() => overlay.remove(), 200);
}

function showCheckoutLoadingToast(): void {
  const id = 'wm-checkout-loading-toast';
  if (document.getElementById(id)) return;
  const toast = document.createElement('div');
  toast.id = id;
  toast.setAttribute('role', 'alert');
  Object.assign(toast.style, {
    position: 'fixed',
    top: '20px',
    left: '50%',
    transform: 'translateX(-50%)',
    zIndex: '99995',
    background: 'rgba(20, 20, 20, 0.95)',
    color: '#e8e8e8',
    padding: '10px 18px',
    borderRadius: '6px',
    border: '1px solid #2a2a2a',
    fontSize: '13px',
    fontFamily: "'SF Mono', Monaco, 'Cascadia Code', 'Fira Code', monospace",
    boxShadow: '0 4px 16px rgba(0,0,0,0.4)',
  });
  toast.textContent = 'Still loading, please wait…';
  document.body.appendChild(toast);
  setTimeout(() => toast.remove(), 5_000);
}

export function showCheckoutErrorToast(message = 'Checkout is unavailable right now. Please try again. If this continues, contact support@worldmonitor.app.'): void {
  const id = 'wm-checkout-error-toast';
  document.getElementById(id)?.remove();
  const toast = document.createElement('div');
  toast.id = id;
  toast.setAttribute('role', 'alert');
  Object.assign(toast.style, {
    position: 'fixed',
    top: '20px',
    left: '50%',
    transform: 'translateX(-50%)',
    zIndex: '99995',
    width: 'max-content',
    maxWidth: 'calc(100% - 32px)',
    boxSizing: 'border-box',
    background: 'rgba(127, 29, 29, 0.97)',
    color: '#fff',
    padding: '12px 18px',
    borderRadius: '6px',
    border: '1px solid rgba(248, 113, 113, 0.55)',
    fontSize: '14px',
    lineHeight: '1.5',
    fontFamily: "'SF Mono', Monaco, monospace",
  });
  // Never expose raw server errors or provider response bodies to the buyer.
  toast.textContent = message;
  document.body.appendChild(toast);
  window.setTimeout(() => toast.remove(), 10_000);
}

function showCheckoutRateLimitToast(retryAfterSeconds: number): void {
  const id = 'wm-checkout-rate-limit-toast';
  document.getElementById(id)?.remove();
  const toast = document.createElement('div');
  toast.id = id;
  toast.setAttribute('role', 'alert');
  Object.assign(toast.style, {
    position: 'fixed',
    top: '20px',
    left: '50%',
    transform: 'translateX(-50%)',
    zIndex: '99995',
    background: 'rgba(127, 29, 29, 0.97)',
    color: '#fff',
    padding: '10px 18px',
    borderRadius: '6px',
    border: '1px solid rgba(248, 113, 113, 0.55)',
    fontSize: '13px',
    fontFamily: "'SF Mono', Monaco, 'Cascadia Code', 'Fira Code', monospace",
    boxShadow: '0 4px 16px rgba(0,0,0,0.4)',
  });
  toast.textContent = `Checkout is temporarily rate limited. Try again in ${retryAfterSeconds} ${
    retryAfterSeconds === 1 ? 'second' : 'seconds'
  }.`;
  document.body.appendChild(toast);
  window.setTimeout(
    () => toast.remove(),
    Math.min(retryAfterSeconds * 1_000, 10_000),
  );
}

async function getAuthToken(): Promise<string | null> {
  const c = await ensureClerk().catch(() => null);
  if (!c) return null;

  let token = await c.session?.getToken({ template: 'convex' }).catch(() => null)
    ?? await c.session?.getToken().catch(() => null);
  if (!token) {
    await new Promise((r) => setTimeout(r, 2000));
    token = await c.session?.getToken({ template: 'convex' }).catch(() => null)
      ?? await c.session?.getToken().catch(() => null);
  }
  return token;
}

/**
 * Pre-open a blank popup window at click-time so the async
 * `openBillingPortal` below can navigate into it without tripping the
 * popup blocker. Browsers only trust `window.open()` calls that happen
 * synchronously inside a user-gesture handler; once we `await` a fetch,
 * the gesture has been spent and `window.open('https://...')` gets
 * blocked. Callers MUST call this synchronously in the click handler
 * BEFORE awaiting anything, then pass the returned handle to
 * `openBillingPortal`.
 */
function prereserveBillingPortalTab(): Window | null {
  return window.open('', '_blank', 'noopener,noreferrer');
}

async function openBillingPortal(
  token: string,
  preopened?: Window | null,
  apiBase: string = resolveProApiBase(),
): Promise<void> {
  // Opens in a new tab to match the main-app surface — the /pro page
  // shouldn't disappear underneath the user when they acknowledge
  // "yes, take me to the portal."
  const reservedWin = preopened ?? null;
  const navigate = (url: string): void => {
    if (reservedWin && !reservedWin.closed) {
      reservedWin.location.href = url;
    } else {
      // Fallback: no pre-opened tab (direct call path, or browser
      // already blocked the pre-open). Try to open fresh; if that
      // ALSO gets blocked, fall back to same-tab navigation as a last
      // resort so the user isn't stranded.
      const fresh = window.open(url, '_blank', 'noopener,noreferrer');
      if (!fresh) window.location.assign(url);
    }
  };

  const primaryUrl = `${apiBase}/customer-portal`;
  const fallbackUrl = resolveProEndpointFallbackUrl(apiBase, '/customer-portal');
  const idempotencyKey = crypto.randomUUID();
  const requestPortal = (url: string): Promise<Response> => fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Idempotency-Key': idempotencyKey,
    },
    signal: createTimeoutSignal(15_000),
  });

  try {
    const resp = await fetchWithProFailover(primaryUrl, fallbackUrl, requestPortal);

    const result = await resp.json().catch(() => ({}));
    const url = typeof result?.portal_url === 'string'
      ? result.portal_url
      : DODO_PORTAL_FALLBACK_URL;

    if (!resp.ok) {
      console.error('[checkout] Customer portal error:', resp.status, result);
      const bucket = resp.status >= 500 ? '5xx' : resp.status === 404 ? '404' : '4xx';
      Sentry.captureMessage(`Customer portal error: ${resp.status}`, {
        level: 'warning',
        tags: {
          surface: 'pro-marketing',
          component: 'dodo-billing',
          action: 'open-billing-portal',
          kind: 'billing_portal_failed',
        },
        fingerprint: ['billing-portal-failed', 'pro-marketing', bucket],
        extra: { httpStatus: resp.status },
      });
    }

    navigate(url);
  } catch (err) {
    console.error('[checkout] Failed to open billing portal:', err);
    Sentry.captureException(err, {
      level: 'warning',
      tags: {
        surface: 'pro-marketing',
        component: 'dodo-billing',
        action: 'open-billing-portal',
        kind: 'billing_portal_failed',
      },
      fingerprint: ['billing-portal-failed', 'pro-marketing', errorNameForFingerprint(err)],
    });
    navigate(DODO_PORTAL_FALLBACK_URL);
  }
}

// ---------------------------------------------------------------------------
// Duplicate-subscription dialog (inline to /pro — separate build from main app)
// ---------------------------------------------------------------------------

const PRO_PLAN_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  pro_monthly: 'Pro Monthly',
  pro_annual: 'Pro Annual',
  pro_business_monthly: 'Pro Business Monthly',
  pro_business_annual: 'Pro Business Annual',
  api_starter: 'API Starter',
  api_business: 'API Business',
};

function resolveProPlanDisplayName(planKey: unknown): string {
  if (typeof planKey !== 'string' || planKey.length === 0) return 'Pro';
  return PRO_PLAN_DISPLAY_NAMES[planKey] ?? 'Pro';
}

/**
 * Pro Business product ids, read from the same generated tier data as
 * KNOWN_PRODUCT_IDS rather than hardcoded — the set is empty until the tier is
 * published, which is also when a Pro Business checkout becomes reachable from
 * /pro. Blocking a Pro subscriber's Pro Business checkout is the one 409 the
 * billing portal cannot resolve (separate Dodo products, not an updatable
 * collection), so it gets guided cancel-then-rebuy copy instead.
 */
const PRO_BUSINESS_PRODUCT_IDS: ReadonlySet<string> = new Set(
  (fallbackTiers as Array<{ name?: string; monthlyProductId?: string; annualProductId?: string }>)
    .filter((tier) => tier.name === 'Pro Business')
    .flatMap((tier) => [tier.monthlyProductId, tier.annualProductId])
    .filter((id): id is string => typeof id === 'string' && id.length > 0),
);

/** API Starter's product ids, from the same tier data; the in-place switch target for an individual Pro. */
const API_STARTER_PRODUCT_IDS: ReadonlySet<string> = new Set(
  (fallbackTiers as Array<{ name?: string; monthlyProductId?: string; annualProductId?: string }>)
    .filter((tier) => tier.name === 'API Starter')
    .flatMap((tier) => [tier.monthlyProductId, tier.annualProductId])
    .filter((id): id is string => typeof id === 'string' && id.length > 0),
);

/**
 * Quotes the in-place API Starter switch. 'not-switchable' (no Pro to switch,
 * an older deploy, any failure) lets the checkout run as before. The server
 * keeps the cadence, so a Pro Yearly holder is quoted API Starter Annual
 * whichever API Starter product was picked.
 */
async function offerApiStarterSwitch(): Promise<'shown' | 'not-switchable'> {
  try {
    return await runApiStarterSwitchFlow({
      apiBase: resolveProApiBase(),
      getToken: getAuthToken,
      getUserId: async () => (await ensureClerk().catch(() => null))?.user?.id ?? null,
      openPortal: () => {
        const reservedWin = prereserveBillingPortalTab();
        void getAuthToken().then((freshToken) => {
          if (freshToken) void openBillingPortal(freshToken, reservedWin);
          else if (reservedWin && !reservedWin.closed) reservedWin.close();
        });
      },
    });
  } catch {
    return 'not-switchable';
  }
}

function annualSwitchOptions(userId: string) {
  const getUserId = async () => (await ensureClerk().catch(() => null))?.user?.id ?? null;
  const getToken = async () => {
    const token = await getAuthToken();
    return await getUserId() === userId ? token : null;
  };
  return {
    apiBase: resolveProApiBase(),
    getUserId,
    getToken,
    openPortal: () => {
      const tab = prereserveBillingPortalTab();
      void getToken().then(token => {
        if (token) void openBillingPortal(token, tab);
        else tab?.close();
      });
    },
    fallback: () => showCheckoutErrorToast('Could not preview the annual switch. Refresh and try again.'),
  };
}

export function reopenAnnualSwitchStatus(userId: string): void {
  if (annualSwitchState(userId) === 'pending') showAnnualSwitchStatus(annualSwitchOptions(userId), userId);
}

/** Pro Yearly's product id, from the same tier data; the Pro Monthly → Pro Yearly switch target. */
const PRO_YEARLY_PRODUCT_ID: string | undefined =
  (fallbackTiers as Array<{ name?: string; annualProductId?: string }>)
    .find((tier) => tier.name === 'Pro')?.annualProductId;

interface ProDuplicateDialogOptions {
  planDisplayName: string;
  /** Product the blocked checkout was for — selects the copy variant. */
  targetProductId?: string;
  /** The blocking subscription is on_hold: its last payment failed. */
  paused?: boolean;
  onConfirm: () => void;
  onDismiss: () => void;
}

/** Mirrors src/services/checkout-duplicate-dialog.ts — keep the copy in sync. */
function proDuplicateBodyHtml(options: ProDuplicateDialogOptions): string {
  const plan = escapeHtml(options.planDisplayName);
  if (options.paused === true) {
    return `Your ${plan} subscription is paused because its last payment failed, so a new checkout would bill you twice. Update your payment method in the billing portal and your access comes back right away.`;
  }
  if (options.targetProductId !== undefined && PRO_BUSINESS_PRODUCT_IDS.has(options.targetProductId)) {
    return `Your account already has an active ${plan} subscription. Pro Business is a separate plan, so the upgrade takes two steps: cancel ${plan} in the billing portal, then start the Pro Business checkout again — you don't have to wait for your current term to end. Your ${plan} access continues until the term you've already paid for runs out, and Pro Business starts a new billing cycle as soon as you buy it. Need a hand? Email <a href="mailto:support@worldmonitor.app" style="color:#44ff88;">support@worldmonitor.app</a>.`;
  }
  return `Your account already has an active ${plan} subscription. Open the billing portal to manage it — you won't be charged twice.`;
}

const PRO_DUP_DIALOG_ID = 'wm-pro-duplicate-subscription-dialog';

function showProDuplicateSubscriptionDialog(options: ProDuplicateDialogOptions): void {
  if (document.getElementById(PRO_DUP_DIALOG_ID)) return;

  const backdrop = document.createElement('div');
  backdrop.id = PRO_DUP_DIALOG_ID;
  backdrop.setAttribute('role', 'dialog');
  backdrop.setAttribute('aria-modal', 'true');
  Object.assign(backdrop.style, {
    position: 'fixed',
    inset: '0',
    zIndex: '99990',
    background: 'rgba(10, 10, 10, 0.72)',
    backdropFilter: 'blur(4px)',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: '24px',
  });

  const card = document.createElement('div');
  Object.assign(card.style, {
    background: '#141414',
    border: '1px solid #2a2a2a',
    borderRadius: '8px',
    padding: '20px 22px',
    maxWidth: '440px',
    width: '100%',
    color: '#e8e8e8',
    fontFamily: "'SF Mono', Monaco, 'Cascadia Code', 'Fira Code', monospace",
    boxShadow: '0 12px 40px rgba(0,0,0,0.5)',
  });

  card.innerHTML = `
    <h2 style="font-size:16px;font-weight:600;margin:0 0 10px 0;color:#fff;">${options.paused === true ? 'Payment needs updating' : 'Subscription already active'}</h2>
    <p style="font-size:13px;line-height:1.5;margin:0 0 18px 0;color:#c8c8c8;">
      ${proDuplicateBodyHtml(options)}
    </p>
    <div style="display:flex;justify-content:flex-end;gap:10px;">
      <button id="${PRO_DUP_DIALOG_ID}-dismiss" type="button" style="background:transparent;color:#aaa;border:1px solid #2a2a2a;border-radius:4px;padding:8px 14px;font-size:12px;font-weight:600;cursor:pointer;font-family:inherit;">Dismiss</button>
      <button id="${PRO_DUP_DIALOG_ID}-confirm" type="button" style="background:#44ff88;color:#0a0a0a;border:none;border-radius:4px;padding:8px 14px;font-size:12px;font-weight:700;cursor:pointer;font-family:inherit;">${options.paused === true ? 'Update payment method' : 'Open billing portal'}</button>
    </div>
  `;

  backdrop.appendChild(card);
  // MUST append to document BEFORE attaching listeners via getElementById,
  // otherwise the ID lookups return null and the buttons are dead.
  document.body.appendChild(backdrop);

  let resolved = false;
  const keyHandler = (e: KeyboardEvent) => {
    if (e.key === 'Escape') dismiss();
  };
  const close = () => {
    document.removeEventListener('keydown', keyHandler, true);
    backdrop.remove();
  };
  const dismiss = () => {
    if (resolved) return;
    resolved = true;
    close();
    options.onDismiss();
  };

  document.getElementById(`${PRO_DUP_DIALOG_ID}-confirm`)?.addEventListener('click', () => {
    if (resolved) return;
    resolved = true;
    close();
    options.onConfirm();
  });
  document.getElementById(`${PRO_DUP_DIALOG_ID}-dismiss`)?.addEventListener('click', dismiss);
  backdrop.addEventListener('click', (e) => { if (e.target === backdrop) dismiss(); });
  document.addEventListener('keydown', keyHandler, true);
}

// Pending-payment dialog (inline to /pro — separate build from main app). Same
// shape + styling as the duplicate-subscription dialog; different copy + action
// (#4438). Confirm → start a new checkout with the pending guard bypassed.
const PRO_PENDING_DIALOG_ID = 'wm-pro-pending-payment-dialog';

function showProPendingPaymentDialog(options: ProDuplicateDialogOptions): void {
  if (document.getElementById(PRO_PENDING_DIALOG_ID)) return;

  const backdrop = document.createElement('div');
  backdrop.id = PRO_PENDING_DIALOG_ID;
  backdrop.setAttribute('role', 'dialog');
  backdrop.setAttribute('aria-modal', 'true');
  backdrop.setAttribute('aria-labelledby', `${PRO_PENDING_DIALOG_ID}-title`);
  Object.assign(backdrop.style, {
    position: 'fixed',
    inset: '0',
    zIndex: '99990',
    background: 'rgba(10, 10, 10, 0.72)',
    backdropFilter: 'blur(4px)',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: '24px',
  });

  const card = document.createElement('div');
  Object.assign(card.style, {
    background: '#141414',
    border: '1px solid #2a2a2a',
    borderRadius: '8px',
    padding: '20px 22px',
    maxWidth: '440px',
    width: '100%',
    color: '#e8e8e8',
    fontFamily: "'SF Mono', Monaco, 'Cascadia Code', 'Fira Code', monospace",
    boxShadow: '0 12px 40px rgba(0,0,0,0.5)',
  });

  card.innerHTML = `
    <h2 id="${PRO_PENDING_DIALOG_ID}-title" style="font-size:16px;font-weight:600;margin:0 0 10px 0;color:#fff;">Payment in progress</h2>
    <p style="font-size:13px;line-height:1.5;margin:0 0 18px 0;color:#c8c8c8;">
      You have a ${escapeHtml(options.planDisplayName)} payment in progress. It may still be completing — if it does and you're charged twice, contact support and we'll refund the duplicate. Start a new checkout anyway?
    </p>
    <div style="display:flex;justify-content:flex-end;gap:10px;">
      <button id="${PRO_PENDING_DIALOG_ID}-dismiss" type="button" style="background:transparent;color:#aaa;border:1px solid #2a2a2a;border-radius:4px;padding:8px 14px;font-size:12px;font-weight:600;cursor:pointer;font-family:inherit;">Cancel</button>
      <button id="${PRO_PENDING_DIALOG_ID}-confirm" type="button" style="background:#44ff88;color:#0a0a0a;border:none;border-radius:4px;padding:8px 14px;font-size:12px;font-weight:700;cursor:pointer;font-family:inherit;">Start new checkout</button>
    </div>
  `;

  backdrop.appendChild(card);
  // MUST append to document BEFORE attaching listeners via getElementById,
  // otherwise the ID lookups return null and the buttons are dead.
  document.body.appendChild(backdrop);

  let resolved = false;
  const keyHandler = (e: KeyboardEvent) => {
    if (e.key === 'Escape') dismiss();
  };
  const close = () => {
    document.removeEventListener('keydown', keyHandler, true);
    backdrop.remove();
  };
  const dismiss = () => {
    if (resolved) return;
    resolved = true;
    close();
    options.onDismiss();
  };

  document.getElementById(`${PRO_PENDING_DIALOG_ID}-confirm`)?.addEventListener('click', () => {
    if (resolved) return;
    resolved = true;
    close();
    options.onConfirm();
  });
  document.getElementById(`${PRO_PENDING_DIALOG_ID}-dismiss`)?.addEventListener('click', dismiss);
  backdrop.addEventListener('click', (e) => { if (e.target === backdrop) dismiss(); });
  document.addEventListener('keydown', keyHandler, true);
}

type DesktopAccountChoice = 'switch-account' | 'upgrade-browser-account' | 'cancel';

const PRO_DESKTOP_ACCOUNT_DIALOG_ID = 'wm-pro-desktop-account-dialog';

interface ChoiceButton<T extends string> {
  choice: T;
  label: string;
  style: string;
}

const CHOICE_BUTTON_STYLE = 'border-radius:4px;padding:8px 14px;font-size:12px;font-weight:600;cursor:pointer;font-family:inherit;overflow-wrap:anywhere;';
const PRIMARY_CHOICE_STYLE = 'background:#44ff88;color:#0a0a0a;border:none;font-weight:700;';
const SECONDARY_CHOICE_STYLE = 'background:transparent;color:#e8e8e8;border:1px solid #444;';
const CANCEL_CHOICE_STYLE = 'background:transparent;color:#aaa;border:1px solid #2a2a2a;';

/** A modal with one button per choice. Escape and a backdrop click resolve `dismiss`. */
function askChoice<T extends string>(
  id: string,
  titleHtml: string,
  bodyHtml: string,
  buttons: ChoiceButton<T>[],
  { dismiss, focus, stacked = false, returnFocusTo = document.activeElement as HTMLElement | null }: {
    dismiss: T;
    focus: T;
    stacked?: boolean;
    returnFocusTo?: HTMLElement | null;
  },
): Promise<T> {
  return new Promise((resolve) => {
    document.getElementById(id)?.remove();
    const backdrop = document.createElement('div');
    backdrop.id = id;
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    backdrop.setAttribute('aria-labelledby', `${id}-title`);
    Object.assign(backdrop.style, {
      position: 'fixed',
      inset: '0',
      zIndex: '99990',
      background: 'rgba(10, 10, 10, 0.72)',
      backdropFilter: 'blur(4px)',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      padding: '24px',
    });
    const layout = stacked ? 'flex-direction:column;' : 'flex-wrap:wrap;justify-content:flex-end;';
    backdrop.innerHTML = `
      <div style="background:#141414;border:1px solid #2a2a2a;border-radius:8px;padding:20px 22px;max-width:460px;width:100%;color:#e8e8e8;font-family:'SF Mono', Monaco, 'Cascadia Code', 'Fira Code', monospace;box-shadow:0 12px 40px rgba(0,0,0,0.5);">
        <h2 id="${id}-title" style="font-size:16px;font-weight:600;margin:0 0 10px 0;color:#fff;">${titleHtml}</h2>
        <p style="font-size:13px;line-height:1.5;margin:0 0 18px 0;color:#c8c8c8;overflow-wrap:anywhere;">
          ${bodyHtml}
        </p>
        <div style="display:flex;${layout}gap:10px;">
          ${buttons.map(b => `<button data-choice="${b.choice}" type="button" style="${CHOICE_BUTTON_STYLE}${b.style}">${b.label}</button>`).join('\n          ')}
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);

    const buttonEls = Array.from(backdrop.querySelectorAll<HTMLButtonElement>('button'));
    const finish = (choice: T) => {
      document.removeEventListener('keydown', onKey, true);
      backdrop.remove();
      returnFocusTo?.focus?.();
      resolve(choice);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        finish(dismiss);
        return;
      }
      if (e.key !== 'Tab' || buttonEls.length === 0) return;
      const index = buttonEls.indexOf(document.activeElement as HTMLButtonElement);
      const next = e.shiftKey
        ? buttonEls[index <= 0 ? buttonEls.length - 1 : index - 1]
        : buttonEls[index === -1 || index === buttonEls.length - 1 ? 0 : index + 1];
      e.preventDefault();
      next?.focus();
    };
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) return finish(dismiss);
      const choice = (e.target as HTMLElement).closest('button')?.dataset.choice as T | undefined;
      if (choice) finish(choice);
    });
    document.addEventListener('keydown', onKey, true);
    backdrop.querySelector<HTMLButtonElement>(`[data-choice="${focus}"]`)?.focus();
  });
}

function askDesktopAccountChoice(browserAccount: string, desktopAccountKnown: boolean): Promise<DesktopAccountChoice> {
  const account = escapeHtml(browserAccount);
  return askChoice<DesktopAccountChoice>(
    PRO_DESKTOP_ACCOUNT_DIALOG_ID,
    desktopAccountKnown ? 'This browser uses a different account' : 'Confirm the account to upgrade',
    desktopAccountKnown
      ? `This browser is signed in as <strong style="color:#fff;">${account}</strong>, but your desktop app uses a different account. Checking out here upgrades ${account}, and the desktop app keeps its current plan.`
      : `This browser is signed in as <strong style="color:#fff;">${account}</strong>. Your desktop app had not finished loading its account, so check that this is the one you use there. Checking out here upgrades ${account}.`,
    [
      { choice: 'cancel', label: 'Cancel', style: CANCEL_CHOICE_STYLE },
      { choice: 'upgrade-browser-account', label: 'Upgrade this account', style: SECONDARY_CHOICE_STYLE },
      { choice: 'switch-account', label: 'Switch account', style: PRIMARY_CHOICE_STYLE },
    ],
    { dismiss: 'cancel', focus: 'switch-account' },
  );
}

const PRO_AUTH_FORM_DIALOG_ID = 'wm-pro-auth-form-dialog';

/**
 * Which Clerk form a signed-out buyer needs; see startCheckoutInner (#10842).
 * 'cancel' is the Cancel button; 'dismiss' is Escape or a tap outside the dialog.
 */
function askCheckoutAuthForm(returnFocusTo: HTMLElement | null, review?: string): Promise<CheckoutAuthForm | 'cancel' | 'dismiss'> {
  const summary = review
    ? `<strong style="display:block;margin-bottom:12px;color:#44ff88;font-size:15px;">${escapeHtml(review)}</strong>`
    : '';
  return askChoice<CheckoutAuthForm | 'cancel' | 'dismiss'>(
    PRO_AUTH_FORM_DIALOG_ID,
    'Continue to checkout',
    summary + 'Sign in or create an account. If you sign up by email, we’ll send a verification code. Review the final total with taxes and discounts before you pay.',
    [
      { choice: 'sign-up', label: 'New here? Create account', style: PRIMARY_CHOICE_STYLE },
      { choice: 'sign-in', label: 'Have an account? Sign in', style: SECONDARY_CHOICE_STYLE },
      { choice: 'cancel', label: 'Cancel', style: CANCEL_CHOICE_STYLE },
    ],
    { dismiss: 'dismiss', focus: 'sign-up', stacked: true, returnFocusTo },
  );
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c] ?? c));
}
