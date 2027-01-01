/**
 * Closed-vocabulary telemetry contract for client-observed checkout-creation
 * failures ("Checkout is unavailable right now..." / error surfaces).
 *
 * Shared by /pro (`pro-test/src/services/checkout.ts`), the dashboard
 * (`src/services/checkout.ts` + `src/services/analytics.ts`), and the daily
 * readout evaluator (`convex/readouts/specs/checkoutAvailability.ts`) so the
 * event name and reason buckets can never drift across surfaces.
 */

export const CHECKOUT_UNAVAILABLE_EVENT = 'checkout-unavailable' as const;

export const CHECKOUT_UNAVAILABLE_REASONS = [
  'network_error',
  'timeout',
  'edge_403',
  'edge_5xx',
  'edge_4xx',
  'no_token',
  'unparsable_body',
  'missing_checkout_url',
  'desktop_handoff_failed',
] as const;

export type CheckoutUnavailableReason = (typeof CHECKOUT_UNAVAILABLE_REASONS)[number];

const REASON_SET: ReadonlySet<string> = new Set(CHECKOUT_UNAVAILABLE_REASONS);

export function isCheckoutUnavailableReason(value: unknown): value is CheckoutUnavailableReason {
  return typeof value === 'string' && REASON_SET.has(value);
}

/**
 * Bucket a non-OK HTTP status from POST /api/create-checkout that resulted in an
 * unrecoverable checkout-unavailable UI error.
 */
export function classifyCheckoutUnavailableHttpStatus(status: number): CheckoutUnavailableReason {
  if (status === 403) return 'edge_403';
  if (status >= 500) return 'edge_5xx';
  return 'edge_4xx';
}

/**
 * Bucket a thrown fetch/transport error on POST /api/create-checkout.
 */
export function classifyCheckoutUnavailableThrown(err: unknown): CheckoutUnavailableReason {
  const name = (err as { name?: unknown } | null)?.name;
  return name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network_error';
}

/**
 * Closed-vocabulary telemetry contract for interactive sign-in / sign-up
 * failures (Clerk UMD load timeout/error, blocked site data, or UI modal
 * failure) across /pro and the dashboard.
 */
export const AUTH_UNAVAILABLE_EVENT = 'auth-unavailable' as const;

export const AUTH_UNAVAILABLE_DOM_EVENT = 'wm:auth-unavailable' as const;

export const AUTH_FORM_STATUS_DOM_EVENT = 'wm:auth-form-status';
export const AUTH_FORM_DELAYED_EVENT = 'auth-form-delayed';
export const AUTH_FORM_RECOVERED_EVENT = 'auth-form-recovered';
export const AUTH_FORM_PERSISTENT_EVENT = 'auth-form-persistent';

export interface AuthFormStatusDomDetail {
  status: 'delayed' | 'recovered' | 'persistent' | 'hosted-click' | 'hosted-rejected';
  action: AuthUnavailableAction;
}

export const AUTH_UNAVAILABLE_ACTIONS = ['open-sign-in', 'open-sign-up'] as const;

export type AuthUnavailableAction = (typeof AUTH_UNAVAILABLE_ACTIONS)[number];

export interface AuthUnavailableDomDetail {
  reason: AuthUnavailableReason;
  action: AuthUnavailableAction;
}

export function isAuthUnavailableAction(value: unknown): value is AuthUnavailableAction {
  return value === 'open-sign-in' || value === 'open-sign-up';
}

/**
 * Chinese in-app WebViews (WeChat, Weibo, QQ, UC, Baidu) block clerk.worldmonitor.app
 * environmentally (WORLDMONITOR-T7). Suppressing load/timeout failures for these
 * UAs keeps both Sentry and the daily auth-unavailable readout free of unactionable
 * environmental noise while a real Clerk CDN outage still alarms via every other browser.
 */
export const CN_INAPP_BROWSER_UA_RE = /MicroMessenger|Weibo|QQBrowser|UCBrowser|baiduboxapp/i;

export function isChineseInAppBrowserUserAgent(userAgent?: string | null): boolean {
  const ua = typeof userAgent === 'string'
    ? userAgent
    : typeof navigator !== 'undefined'
      ? navigator.userAgent
      : '';
  return ua.length > 0 && CN_INAPP_BROWSER_UA_RE.test(ua);
}

export const AUTH_UNAVAILABLE_REASONS = [
  'clerk_load_failed',
  'clerk_load_timeout',
  'auth_open_failed',
  'site_data_blocked',
  'desktop_sign_in_failed',
] as const;

export type AuthUnavailableReason = (typeof AUTH_UNAVAILABLE_REASONS)[number];

const AUTH_REASON_SET: ReadonlySet<string> = new Set(AUTH_UNAVAILABLE_REASONS);

export function isAuthUnavailableReason(value: unknown): value is AuthUnavailableReason {
  return typeof value === 'string' && AUTH_REASON_SET.has(value);
}

/**
 * Shown after a sign-in surface fails to load or open. Retrying cannot beat an
 * ad blocker, privacy extension or VPN that blocks Clerk's host, so the toast
 * names that cause and a support route instead of only saying "try again"
 * (Sentry WORLDMONITOR-1HV / -1HW: one visitor retried five times).
 */
export const AUTH_BLOCKED_HINT =
  'An ad blocker, privacy extension or VPN may be blocking clerk.worldmonitor.app. Allow it or try another browser. Still stuck? Email support@worldmonitor.app.';

/**
 * Bucket a thrown Clerk load/bootstrap error into a closed auth-unavailable
 * reason.
 */
export function classifyAuthUnavailableThrown(err: unknown): AuthUnavailableReason {
  const name = (err as { name?: unknown } | null)?.name;
  if (name === 'SiteDataBlockedError') return 'site_data_blocked';
  if (name === 'TimeoutError' || name === 'AbortError') return 'clerk_load_timeout';
  return 'clerk_load_failed';
}

/**
 * Closed-vocabulary event emitted when a paid buyer returns from Dodo and
 * Pro entitlement does not unlock within the post-checkout activation window.
 */
export const CHECKOUT_ENTITLEMENT_TIMEOUT_EVENT = 'checkout-entitlement-timeout' as const;
