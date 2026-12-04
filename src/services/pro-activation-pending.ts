/**
 * Tiny zero-import pending-marker leaf for Pro Activation Onboarding.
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

/**
 * Stable, non-reversible-enough local account scope for activation records.
 * Clerk user ids must not be persisted in origin-readable storage. FNV-1a 64
 * keeps this leaf synchronous/import-free while producing an opaque key from
 * Clerk's high-entropy id. It is an account partition key, never authentication.
 */
export function deriveActivationAccountKey(userId: string | null | undefined): string | null {
  if (!userId) return null;
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < userId.length; i += 1) {
    hash ^= BigInt(userId.charCodeAt(i));
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return `acct:${hash.toString(36)}`;
}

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
