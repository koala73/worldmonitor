import type { AuthSession } from '../auth-state';
import { getEntitlementState } from '../entitlements';
import { hasPremiumAccess, PanelGateReason, resolveBillingAwareGateReason } from '../panel-gating';
import { resolveWidgetBuilderGate } from './widget-builder-resolver';

/**
 * The Widget Builder verdict as a panel gate reason, so the caller can reuse
 * `resolveGateAction`. A denied signed-in user gets the billing-aware reason:
 * a lapsed subscriber is sent to resubscribe, not to a fresh checkout.
 */
export function evaluateWidgetBuilderGate(authState: AuthSession): PanelGateReason {
  const verdict = resolveWidgetBuilderGate({
    premiumAccess: hasPremiumAccess(authState),
    authPending: authState.isPending,
    signedIn: Boolean(authState.user),
    entitlementLoaded: getEntitlementState() !== null,
  });
  if (verdict === 'sign_in') return PanelGateReason.ANONYMOUS;
  if (verdict === 'upgrade') return resolveBillingAwareGateReason(PanelGateReason.FREE_TIER);
  return PanelGateReason.NONE;
}
