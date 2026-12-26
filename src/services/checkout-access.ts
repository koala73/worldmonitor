// Only the generated constants are needed. Keep the checkout parser lazy
// so a failed parser load still goes through intent recovery.
import { DODO_PRODUCTS, PLAN_LIMITS } from '@/config/products.generated';
import { getEntitlementState, isEntitled } from './entitlements';

// A second subscription can be an add-on. The primary plan key alone
// does not describe the capabilities that are active on this account.
export function isPurchaseActive(productId?: string): boolean {
  if (!isEntitled()) return false;
  if (!productId) return true;
  const state = getEntitlementState();
  if (!state) return false;
  const { features, planKey } = state;
  switch (productId) {
    case DODO_PRODUCTS.API_STARTER_MONTHLY:
    case DODO_PRODUCTS.API_STARTER_ANNUAL:
      return features.apiAccess;
    case DODO_PRODUCTS.API_BUSINESS:
    case DODO_PRODUCTS.API_BUSINESS_ANNUAL:
      return features.apiAccess && (planKey === 'api_business' || planKey === 'api_business_annual'
        || planKey === 'enterprise'
        || (features.planLimits?.apiRequestsPerDay ?? 0) >= PLAN_LIMITS.api_business.apiRequestsPerDay);
    case DODO_PRODUCTS.ENTERPRISE:
      return planKey === 'enterprise';
    case DODO_PRODUCTS.PRO_BUSINESS_MONTHLY:
    case DODO_PRODUCTS.PRO_BUSINESS_ANNUAL:
      return Boolean(features.desktopKeyAccess && features.tabFocus);
    case DODO_PRODUCTS.PRO_MONTHLY:
    case DODO_PRODUCTS.PRO_ANNUAL:
      return Boolean(features.desktopKeyAccess);
    default:
      return false;
  }
}
