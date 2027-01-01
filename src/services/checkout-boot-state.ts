/**
 * Lightweight checkout boot-state helpers shared by App / panel-layout.
 *
 * Kept separate from `checkout.ts` so ordinary dashboard visits (no checkout
 * return, no pending checkout intent) never pull the full checkout dialog,
 * error-classification, transport, and entitlement-wait stack (~80 kB src)
 * into the deferred App graph. `checkout.ts` re-exports these functions so
 * existing callers and tests stay unchanged.
 */

import { getCurrentClerkUser, isClerkAuthEnabled, isClerkReady } from './clerk';
import { clearReferralOnAttribution } from './referral-capture';
import { subscribeAuthState } from './auth-state';
import { saveCheckoutAttempt, clearCheckoutAttempt } from './checkout-attempt';
import type { CheckoutContext } from './analytics';
import { parseCheckoutContext, resolveCheckoutContext } from '../../shared/checkout-attribution';

export const CHECKOUT_PRODUCT_PARAM = 'checkoutProduct';
export const CHECKOUT_REFERRAL_PARAM = 'checkoutReferral';
export const CHECKOUT_DISCOUNT_PARAM = 'checkoutDiscount';
export const PENDING_CHECKOUT_KEY = 'wm-pending-checkout';
export const POST_CHECKOUT_FLAG_KEY = 'wm-post-checkout';

export interface PendingCheckoutIntent {
  productId: string;
  referralCode?: string;
  discountCode?: string;
  /** Validated checkout origin that survives sign-in without losing preview attribution. */
  checkoutContext?: CheckoutContext;
  savedByUserId?: string | null;
  reauthRetry?: boolean;
  savedAt?: number;
}

const PENDING_INTENT_TTL_MS = 15 * 60 * 1000;

let _watchersInitialized = false;
let _pendingCheckoutRevision = 0;
// A failed write can leave a previous selection readable. While storage is
// out of sync, use the current selection (or null after a failed removal).
let checkoutOverride: PendingCheckoutIntent | null | undefined;

function readSessionStorage(): Storage | null | 'blocked' {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return 'blocked';
  }
}

export function canResumeCheckoutAfterReload(): boolean {
  if (checkoutOverride === null) removeStoredCheckoutIntent();
  else {
    const store = readSessionStorage();
    if (store === 'blocked') return false;
    if (store) {
      try {
        store.getItem(PENDING_CHECKOUT_KEY);
      } catch {
        return false;
      }
      loadPendingCheckoutIntent(); // Purge reload-stale or expired storage before leaving.
    } else if (checkoutOverride) {
      loadPendingCheckoutIntent(); // Expire an in-memory selection when storage is absent.
    }
  }
  return checkoutOverride === undefined;
}

export function getPendingCheckoutRevision(): number {
  return _pendingCheckoutRevision;
}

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

export function loadPendingCheckoutIntent(): PendingCheckoutIntent | null {
  try {
    let parsed = checkoutOverride;
    if (parsed === undefined) {
      const raw = sessionStorage.getItem(PENDING_CHECKOUT_KEY);
      if (!raw) return null;
      // A manual refresh is not a hosted sign-in return. A previous tab
      // write and removal may both have failed, leaving a stale selection.
      if (_pendingCheckoutRevision === 0 && typeof window !== 'undefined'
        && (window.performance?.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined)?.type === 'reload') {
        clearPendingCheckoutIntent();
        return null;
      }
      parsed = JSON.parse(raw) as PendingCheckoutIntent;
    }
    if (!parsed) return null;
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

export function savePendingCheckoutIntent(intent: PendingCheckoutIntent): void {
  _pendingCheckoutRevision++;
  const stamped = { ...intent, savedAt: intent.savedAt ?? Date.now() };
  try {
    sessionStorage.setItem(PENDING_CHECKOUT_KEY, JSON.stringify(stamped));
    checkoutOverride = undefined;
  } catch {
    checkoutOverride = stamped;
    try { sessionStorage.removeItem(PENDING_CHECKOUT_KEY); } catch { /* storage blocked */ }
  }
}

export function clearPendingCheckoutIntent(): void {
  _pendingCheckoutRevision++;
  removeStoredCheckoutIntent();
}

function removeStoredCheckoutIntent(): void {
  const store = readSessionStorage();
  if (store === null) {
    checkoutOverride = undefined;
    return;
  }
  if (store === 'blocked') {
    checkoutOverride = null;
    return;
  }
  try {
    store.removeItem(PENDING_CHECKOUT_KEY);
    checkoutOverride = undefined;
  } catch {
    try {
      if (store.getItem(PENDING_CHECKOUT_KEY) === null) {
        checkoutOverride = undefined;
        return;
      }
    } catch {
      // Cannot verify absence; keep checkoutOverride = null until cleanup succeeds.
    }
    checkoutOverride = null;
  }
}

/**
 * Wire lifecycle watchers that need to fire outside the direct
 * startCheckout() call path. Idempotent.
 */
export function initCheckoutWatchers(): void {
  if (_watchersInitialized) return;
  _watchersInitialized = true;

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('wm:explicit-sign-out', () => {
      clearCheckoutAttempt('signout');
      clearPendingCheckoutIntent();
      try { sessionStorage.removeItem(POST_CHECKOUT_FLAG_KEY); } catch { /* ignore */ }
    });
  }

  const initialRevision = getPendingCheckoutRevision();
  let _lastUserId: string | null = null;
  let _initialized = false;
  subscribeAuthState((state) => {
    // A hosted sign-in can return before Clerk has restored the session.
    if (state.isPending) return;
    const nextId = state.user?.id ?? null;
    if (!_initialized) {
      // A failed Clerk load also ends the pending state. Wait for a real
      // session snapshot before treating a hosted return as signed out.
      if (!state.user && isClerkAuthEnabled() && !isClerkReady()) return;
      _initialized = true;
      _lastUserId = nextId;
      if (nextId === null) {
        // A /pro handoff may have saved a new selection while auth was pending.
        if (initialRevision === getPendingCheckoutRevision()) {
          clearCheckoutAttempt('signout');
          clearPendingCheckoutIntent();
        } else {
          // Keep the new attempt, but retire the previous browser referral.
          clearReferralOnAttribution();
        }
        try { sessionStorage.removeItem(POST_CHECKOUT_FLAG_KEY); } catch { /* ignore */ }
      }
      return;
    }
    if (nextId !== _lastUserId) {
      const isSignIn = _lastUserId === null && nextId !== null;
      if (!isSignIn) {
        clearCheckoutAttempt('signout');
        const pending = nextId === null ? loadPendingCheckoutIntent() : null;
        const isSameBuyerPassiveReauth = pending?.reauthRetry === true && pending.savedByUserId === _lastUserId;
        if (nextId !== null || (pending !== null && !isSameBuyerPassiveReauth)) {
          clearPendingCheckoutIntent();
        } else if (pending === null) {
          removeStoredCheckoutIntent();
        }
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
    savedByUserId: getCurrentClerkUser()?.id ?? null,
  };
  savePendingCheckoutIntent(intent);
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
