import { loadCheckoutAttempt } from './checkout-attempt';
import { loadPendingCheckoutIntent } from './checkout-boot-state';
import { getClerkUserCreatedAt, getCurrentClerkUser } from './clerk';
import { getEntitlementState, getEntitlementVerificationStatus, isEntitled } from './entitlements';
import { isCheckoutOrProFlow, type D0LifecycleState } from './signup-lifecycle';

export function canShowD0ProOffer(userId: string, cohort: D0LifecycleState['cohort']): boolean {
  const user = getCurrentClerkUser();
  const createdAt = getClerkUserCreatedAt();
  if (cohort !== 'treatment' || user?.id !== userId || user.plan !== 'free' || createdAt === null) return false;
  const age = Date.now() - createdAt;
  const entitlement = getEntitlementState();
  return age >= 0 && age <= 5 * 60_000 &&
    getEntitlementVerificationStatus() === 'ready' && !isEntitled() && !entitlement?.digestTrialStartedAt && !entitlement?.digestTrialEndsAt &&
    !isCheckoutOrProFlow() && !loadPendingCheckoutIntent() && !loadCheckoutAttempt();
}
