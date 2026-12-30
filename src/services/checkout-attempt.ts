/**
 * Checkout attempt lifecycle — retry context store.
 *
 * Separate from `PENDING_CHECKOUT_KEY` in checkout.ts because the two
 * keys have different terminal-clear rules:
 *
 *   PENDING_CHECKOUT_KEY      — "should we auto-open the overlay on
 *                                next mount?" Cleared on overlay close
 *                                to avoid silent auto-retries.
 *
 *   LAST_CHECKOUT_ATTEMPT_KEY — "what product should the failure-retry
 *                                banner re-open?" MUST survive Dodo
 *                                emitting `checkout.closed` before the
 *                                browser navigates to ?status=failed,
 *                                so the retry button has context.
 *
 * Living in its own file so storage helpers can be tested independently
 * of the dashboard checkout and browser UI dependency graph.
 */

import { clearReferralOnAttribution } from './referral-capture';
import {
  CHECKOUT_ATTEMPT_MAX_AGE_MS as SHARED_CHECKOUT_ATTEMPT_MAX_AGE_MS,
  CHECKOUT_ATTEMPT_STORAGE_KEY,
  type CheckoutAttemptRecord,
} from '../../shared/checkout-attribution';

export const LAST_CHECKOUT_ATTEMPT_KEY = CHECKOUT_ATTEMPT_STORAGE_KEY;
export const CHECKOUT_ATTEMPT_MAX_AGE_MS = SHARED_CHECKOUT_ATTEMPT_MAX_AGE_MS;
export type CheckoutAttempt = CheckoutAttemptRecord;

export type CheckoutAttemptClearReason =
  | 'success'
  | 'duplicate'
  | 'signout'
  | 'dismissed';

export { loadCheckoutAttempt, saveCheckoutAttempt } from '../../shared/checkout-attempt-storage';

export function clearCheckoutAttempt(reason: CheckoutAttemptClearReason): void {
  try {
    sessionStorage.removeItem(LAST_CHECKOUT_ATTEMPT_KEY);
  } catch {
    // Ignore storage failures.
  }
  // Referral attribution is retired in TWO terminal cases:
  //   - `success`: the share has been credited — clear so the same
  //     code can't credit a second purchase from this user.
  //   - `signout`: the session is ending (or being rotated to a new
  //     user). Leaving the referral intact would attribute user B's
  //     future purchase to the sharer who sent user A the link —
  //     cross-user referral leak.
  // Other reasons (duplicate, dismissed) leave the ref in place so
  // the user can retry their own purchase without losing attribution.
  if (reason === 'success' || reason === 'signout') {
    clearReferralOnAttribution();
  }
}
