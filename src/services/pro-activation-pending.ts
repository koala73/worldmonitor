/**
 * Tiny pending-marker helpers for Pro Activation Onboarding.
 *
 * Kept separate from `pro-activation-state.ts` so the eager dashboard layout
 * can write the checkout-return marker synchronously without pulling the full
 * activation state machine (~14.5 KB) into the initial App bundle.
 */

export const PENDING_MARKER_KEY = 'wm-pro-activation-pending-v1';

export interface PendingOnboardingMarker {
  productId?: string;
  /**
   * Opaque account partition key derived from the Clerk user id. ABSENT while
   * auth is settling; the controller binds it before a mount can proceed.
   */
  accountKey?: string;
  /** Epoch ms the marker was written. */
  createdAt: number;
}

export { deriveActivationAccountKey } from '../../shared/activation-account-key';

/**
 * Build a marker record; omit `productId` entirely when the plan is unknown and
 * `accountKey` entirely when no session is resolved (anonymous checkout return).
 */
export function computePendingMarker(
  productId: string | null | undefined,
  accountKey: string | null | undefined,
  now: number,
): PendingOnboardingMarker {
  const marker: PendingOnboardingMarker = { createdAt: now };
  if (productId) marker.productId = productId;
  if (accountKey) marker.accountKey = accountKey;
  return marker;
}
