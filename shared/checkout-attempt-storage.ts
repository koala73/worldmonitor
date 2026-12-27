import {
  CHECKOUT_ATTEMPT_STORAGE_KEY,
  parseCheckoutAttemptRecord,
  type CheckoutAttemptRecord,
} from './checkout-attribution';

export function loadCheckoutAttempt(): CheckoutAttemptRecord | null {
  try {
    const raw = sessionStorage.getItem(CHECKOUT_ATTEMPT_STORAGE_KEY);
    return raw ? parseCheckoutAttemptRecord(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

export function saveCheckoutAttempt(attempt: CheckoutAttemptRecord): boolean {
  try {
    sessionStorage.setItem(CHECKOUT_ATTEMPT_STORAGE_KEY, JSON.stringify(attempt));
    return true;
  } catch {
    // A quota error can leave the previous attempt readable.
    return false;
  }
}

// A payment-in-progress response created no checkout. Keep the previous
// return usable unless a sign-out or another checkout changed the slot.
export function restorePendingCheckoutAttempt(
  previous: CheckoutAttemptRecord | null,
  blockedReturnId: string | undefined,
): boolean {
  if (!blockedReturnId || !previous?.returnId || !previous.buyerKey) return false;
  const current = loadCheckoutAttempt();
  return current?.returnId === blockedReturnId && current.buyerKey === previous.buyerKey
    && saveCheckoutAttempt(previous);
}
