/**
 * Widget Builder gate.
 *
 * A saved custom widget keeps rendering after its owner signs out or lapses,
 * and its "Modify with AI" button stays live. Opening the builder for that
 * session only reaches a 403 preflight, so the gate answers before the modal
 * opens and routes the click to sign-in or the plans page instead.
 *
 * Zero-import leaf, like `playback-resolver.ts`, so it runs under `tsx --test`.
 */

export interface WidgetBuilderGateInputs {
  /** `hasPremiumAccess(authState)`. */
  premiumAccess: boolean;
  /** Clerk auth still resolving. */
  authPending: boolean;
  signedIn: boolean;
  /** An entitlement snapshot has arrived. */
  entitlementLoaded: boolean;
}

export type WidgetBuilderGateVerdict = 'open' | 'sign_in' | 'upgrade';

/**
 * Only an affirmative denial blocks the builder. A pending Clerk session or a
 * missing entitlement snapshot opens it: the snapshot may never arrive (a
 * skipped Convex subscription), and blocking there would lock a paying
 * customer out, while the modal's own preflight still covers a free user who
 * slips through.
 */
export function resolveWidgetBuilderGate(input: WidgetBuilderGateInputs): WidgetBuilderGateVerdict {
  if (input.premiumAccess || input.authPending) return 'open';
  if (!input.signedIn) return 'sign_in';
  if (!input.entitlementLoaded) return 'open';
  return 'upgrade';
}
