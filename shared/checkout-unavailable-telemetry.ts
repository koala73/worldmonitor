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
