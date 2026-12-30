/**
 * Pure helpers for the checkout-intent-via-URL flow.
 *
 * Intent is bound to the specific auth attempt via Clerk's
 * afterSignInUrl / afterSignUpUrl. On successful sign-up or sign-in
 * from our openSignUp call, Clerk navigates to a return URL carrying
 * these params. On page load, we parse, consume, and strip them.
 *
 * Extracted as a pure module (no DOM, no Clerk, no dodopayments
 * import) so tests can exercise the parse/strip/build logic without
 * a browser or SDK environment. Reviewer-requested after the
 * afterSignInUrl refactor introduced this flow.
 */
import {
  CHECKOUT_MISSION_PARAM,
  CHECKOUT_PANEL_PARAM,
  parseMissionPreviewAttribution,
  type CheckoutAttribution,
  type MissionPreviewAttribution,
} from '../../../shared/checkout-attribution';
import {
  CHECKOUT_HANDOFF_PARAM,
  CHECKOUT_DESKTOP_ACCOUNT_PARAM,
  parseDesktopCheckoutHandoff,
  stampDesktopCheckoutHandoff,
  type DesktopCheckoutHandoff,
} from '../../../shared/desktop-checkout-handoff';

export const CHECKOUT_CANCEL_PARAM = 'wm_checkout_cancel';

export function cancelledCheckoutPlan(search: string, tiers: ReadonlyArray<{
  monthlyProductId?: string; annualProductId?: string; localeKey: string;
}>) {
  const productId = new URLSearchParams(search).get(CHECKOUT_CANCEL_PARAM);
  if (!productId) return null;
  const tier = tiers.find((t) => t.monthlyProductId === productId || t.annualProductId === productId);
  return tier ? { productId, hash: '#plan-' + tier.localeKey } : null;
}

export const CHECKOUT_PRODUCT_PARAM = 'wm_checkout_product';
const CHECKOUT_ATTEMPT_PARAM = 'wm_checkout_attempt';
export const CHECKOUT_REF_PARAM = 'wm_checkout_ref';
export const CHECKOUT_DISCOUNT_PARAM = 'wm_checkout_discount';
export const CHECKOUT_ATTRIBUTION_PARAM = 'wm_checkout_attribution';

export interface CheckoutIntentFromUrl {
  productId: string;
  attemptId?: string;
  referralCode?: string;
  discountCode?: string;
  attributionSource?: string;
  checkoutAttribution?: MissionPreviewAttribution;
  desktopHandoff?: DesktopCheckoutHandoff;
}

/**
 * Parse checkout intent from a URL search string. Returns null when
 * the required productId param is missing — that's the common
 * "normal page load, no intent" case.
 */
export function parseCheckoutIntentFromSearch(search: string): CheckoutIntentFromUrl | null {
  const params = new URLSearchParams(search);
  if (params.has(CHECKOUT_CANCEL_PARAM)) return null;
  const productId = params.get(CHECKOUT_PRODUCT_PARAM);
  if (!productId) return null;
  const checkoutAttribution = parseMissionPreviewAttribution(
    params.get(CHECKOUT_MISSION_PARAM),
    params.get(CHECKOUT_PANEL_PARAM),
  );
  const desktopHandoff = parseDesktopCheckoutHandoff(search);
  const attempts = params.getAll(CHECKOUT_ATTEMPT_PARAM);
  return {
    productId,
    ...(attempts.length === 1 && attempts[0] ? { attemptId: attempts[0] } : {}),
    referralCode: params.get(CHECKOUT_REF_PARAM) ?? undefined,
    discountCode: params.get(CHECKOUT_DISCOUNT_PARAM) ?? undefined,
    attributionSource: params.get(CHECKOUT_ATTRIBUTION_PARAM) ?? undefined,
    ...(checkoutAttribution ? { checkoutAttribution } : {}),
    ...(desktopHandoff ? { desktopHandoff } : {}),
  };
}

/**
 * Strip checkout-intent params from a URL search string while
 * preserving all other query params. The desktop handoff stays: it describes
 * the visit, not the one-use intent, so a later plan click on this page still
 * checks the desktop account (#10342). Returns '' (empty) when nothing
 * remains, '?a=b' when other params survive.
 *
 * Caller applies this BEFORE any await so a reload during the
 * post-strip async work can't re-fire checkout with the stale intent.
 */
export function stripCheckoutIntentFromSearch(search: string): string {
  const params = new URLSearchParams(search);
  params.delete(CHECKOUT_PRODUCT_PARAM);
  params.delete(CHECKOUT_ATTEMPT_PARAM);
  params.delete(CHECKOUT_REF_PARAM);
  params.delete(CHECKOUT_DISCOUNT_PARAM);
  params.delete(CHECKOUT_ATTRIBUTION_PARAM);
  params.delete(CHECKOUT_MISSION_PARAM);
  params.delete(CHECKOUT_PANEL_PARAM);
  const remaining = params.toString();
  return remaining ? `?${remaining}` : '';
}

/** Describe the visit, not one checkout, so they may follow the buyer between /pro views. */
const VISIT_PARAMS = [
  'lang', 'ref', 'utm_campaign',
  CHECKOUT_MISSION_PARAM, CHECKOUT_PANEL_PARAM,
  CHECKOUT_HANDOFF_PARAM, CHECKOUT_DESKTOP_ACCOUNT_PARAM,
];

/** Carry the visit's language and attribution into an in-page link, never a checkout intent. */
export function withVisitContext(path: string, search: string): string {
  const url = new URL(path, 'https://www.worldmonitor.app');
  const visit = new URLSearchParams(search);
  for (const name of VISIT_PARAMS) {
    const value = visit.get(name);
    if (value) url.searchParams.set(name, value);
  }
  return url.pathname + url.search + url.hash;
}

/**
 * Build a return URL with checkout intent appended. Called at click-
 * time to construct Clerk's afterSignInUrl / afterSignUpUrl.
 *
 * Strips any previously-set checkout-intent params so stacked intents
 * don't compound (user clicks Pro, dismisses, clicks Enterprise: the
 * returnUrl should carry Enterprise, not both).
 */
export function buildCheckoutReturnUrl(
  currentHref: string,
  productId: string,
  options?: {
    attemptId?: string;
    referralCode?: string;
    discountCode?: string;
    attributionSource?: string;
    checkoutAttribution?: CheckoutAttribution;
    desktopHandoff?: DesktopCheckoutHandoff;
  },
): string {
  const url = new URL(currentHref);
  // Only a buyer-initiated auth return should enter the normal resume flow.
  // If that resume cannot open checkout, the buyer lands on the plan they reviewed.
  const review = url.searchParams.get('review');
  if (review) url.hash = 'plan-' + encodeURIComponent(review);
  url.searchParams.delete('review');
  url.searchParams.delete(CHECKOUT_CANCEL_PARAM);
  url.searchParams.delete(CHECKOUT_PRODUCT_PARAM);
  url.searchParams.delete(CHECKOUT_ATTEMPT_PARAM);
  url.searchParams.delete(CHECKOUT_REF_PARAM);
  url.searchParams.delete(CHECKOUT_DISCOUNT_PARAM);
  url.searchParams.delete(CHECKOUT_ATTRIBUTION_PARAM);
  url.searchParams.delete(CHECKOUT_MISSION_PARAM);
  url.searchParams.delete(CHECKOUT_PANEL_PARAM);
  url.searchParams.delete(CHECKOUT_HANDOFF_PARAM);
  url.searchParams.delete(CHECKOUT_DESKTOP_ACCOUNT_PARAM);
  url.searchParams.set(CHECKOUT_PRODUCT_PARAM, productId);
  if (options?.attemptId && !options.desktopHandoff) url.searchParams.set(CHECKOUT_ATTEMPT_PARAM, options.attemptId);
  if (options?.referralCode) url.searchParams.set(CHECKOUT_REF_PARAM, options.referralCode);
  if (options?.discountCode) url.searchParams.set(CHECKOUT_DISCOUNT_PARAM, options.discountCode);
  if (options?.attributionSource) {
    url.searchParams.set(CHECKOUT_ATTRIBUTION_PARAM, options.attributionSource);
  }
  const checkoutAttribution = parseMissionPreviewAttribution(
    options?.checkoutAttribution?.missionId,
    options?.checkoutAttribution?.panelKey,
  );
  if (checkoutAttribution) {
    url.searchParams.set(CHECKOUT_MISSION_PARAM, checkoutAttribution.missionId);
    url.searchParams.set(CHECKOUT_PANEL_PARAM, checkoutAttribution.panelKey);
  }
  if (options?.desktopHandoff) stampDesktopCheckoutHandoff(url.searchParams, options.desktopHandoff);
  return url.toString();
}
