import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DODO_PRODUCTS } from '@/config/products';
import passProducts from '../../pro-test/src/generated/pass-products.json';
import { resolveCheckoutContext } from '../../shared/checkout-attribution';
import { loadCheckoutAttempt, saveCheckoutAttempt } from '@/services/checkout-attempt';

const { startCheckout } = vi.hoisted(() => ({ startCheckout: vi.fn(async () => true) }));

vi.mock('@/bootstrap/sentry-defer', () => ({ enqueueSentryCall: vi.fn() }));
vi.mock('@/services/checkout', async () => ({
  ...await import('@/services/checkout-attempt'),
  startCheckout,
}));
vi.mock('@/services/i18n', () => ({
  t: (_key: string, options: { defaultValue: string }) => options.defaultValue,
}));

const entitlement = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  // null = no snapshot yet; otherwise the paid features the account holds.
  const state = { features: null as readonly string[] | null, planKey: 'pro_monthly' };
  return {
    listeners,
    state,
    publish(features: readonly string[]) {
      state.features = features;
      for (const listener of [...listeners]) listener();
    },
  };
});

vi.mock('@/services/entitlements', () => ({
  isEntitled: () => (entitlement.state.features?.length ?? 0) > 0,
  getEntitlementState: () => ({
    planKey: entitlement.state.planKey,
    features: {
      maxDesktopKeys: entitlement.state.features?.includes('businessKeys') ? 3 : 2,
      ...Object.fromEntries((entitlement.state.features ?? []).map(flag => [flag, true])),
      planLimits: { apiRequestsPerDay: entitlement.state.features?.includes('businessQuota') ? 10000 : 1000 },
    },
  }),
  onEntitlementChange: (listener: () => void) => {
    entitlement.listeners.add(listener);
    if (entitlement.state.features !== null) listener();
    return () => entitlement.listeners.delete(listener);
  },
}));

import { enqueueSentryCall } from '@/bootstrap/sentry-defer';
import { showCheckoutPendingBanner } from '@/components/checkout-failure-banner';

const PRO = ['desktopKeyAccess'];
const PRO_BUSINESS = ['desktopKeyAccess', 'tabFocus', 'businessKeys'];
const API_STARTER = ['apiAccess'];

function saveAttemptFor(productId: string): void {
  saveCheckoutAttempt({
    version: 2,
    productId,
    startedAt: Date.now(),
    context: resolveCheckoutContext({ surface: 'dashboard' }),
  });
}

describe('checkout pending banner', () => {
  beforeEach(() => {
    document.body.replaceChildren();
    sessionStorage.clear();
    startCheckout.mockClear();
    vi.mocked(enqueueSentryCall).mockClear();
    entitlement.listeners.clear();
    entitlement.state.features = null;
    entitlement.state.planKey = 'pro_monthly';
    saveAttemptFor(DODO_PRODUCTS.PRO_MONTHLY);
  });

  afterEach(() => {
    document.body.replaceChildren();
    sessionStorage.clear();
  });

  it('says the payment is unconfirmed, without claiming that no charge was made', () => {
    showCheckoutPendingBanner();
    showCheckoutPendingBanner();
    const banners = document.querySelectorAll('#checkout-pending-banner');
    expect(banners).toHaveLength(1);
    expect(banners[0]!.getAttribute('role')).toBe('status');
    expect(banners[0]!.textContent).toContain("We couldn't confirm your payment.");
    expect(banners[0]!.textContent).not.toContain('No charge was made');
    expect(enqueueSentryCall).not.toHaveBeenCalled();
  });

  it('retries the saved product and closes once checkout opens', async () => {
    showCheckoutPendingBanner();
    document.querySelector<HTMLButtonElement>('#cf-retry-btn')!.click();
    await vi.waitFor(() => {
      expect(document.getElementById('checkout-pending-banner')).toBeNull();
    });
    expect(startCheckout).toHaveBeenCalledWith(DODO_PRODUCTS.PRO_MONTHLY, expect.any(Object), expect.any(Object));
    expect(entitlement.listeners.size).toBe(0);
  });

  it('keeps the saved attempt when dismissed, because the payment can still settle', () => {
    showCheckoutPendingBanner();
    document.querySelector<HTMLButtonElement>('#cf-dismiss-btn')!.click();
    expect(document.getElementById('checkout-pending-banner')).toBeNull();
    expect(loadCheckoutAttempt()?.productId).toBe(DODO_PRODUCTS.PRO_MONTHLY);
  });

  it('goes away when the plan unlocks, and stays while the account is still free', () => {
    showCheckoutPendingBanner();
    entitlement.publish([]);
    expect(document.getElementById('checkout-pending-banner')).not.toBeNull();
    entitlement.publish(PRO);
    expect(document.getElementById('checkout-pending-banner')).toBeNull();
    expect(entitlement.listeners.size).toBe(0);
  });

  it('does not stay up when the plan unlocked before the notice loaded', () => {
    entitlement.publish(PRO);
    showCheckoutPendingBanner();
    expect(document.getElementById('checkout-pending-banner')).toBeNull();
    expect(entitlement.listeners.size).toBe(0);
  });

  it.each([
    ['Pro pass beside API Starter', passProducts.passes[0]!.dodoProductId, API_STARTER, PRO],
    ['API Starter beside Pro', DODO_PRODUCTS.API_STARTER_MONTHLY, PRO, [...PRO, ...API_STARTER]],
    ['API Business beside Pro Business', DODO_PRODUCTS.API_BUSINESS, PRO_BUSINESS, [...PRO_BUSINESS, ...API_STARTER, 'businessQuota']],
    ['API Business after Starter', DODO_PRODUCTS.API_BUSINESS, API_STARTER, [...API_STARTER, 'businessQuota']],
    ['Pro beside API Starter', DODO_PRODUCTS.PRO_ANNUAL, API_STARTER, [...API_STARTER, ...PRO]],
    ['Pro Business after a cancelled Pro', DODO_PRODUCTS.PRO_BUSINESS_MONTHLY, PRO, PRO_BUSINESS],
    ['Pro Business beside API Business and Pro', DODO_PRODUCTS.PRO_BUSINESS_ANNUAL, [...PRO, 'tabFocus', 'apiAccess', 'businessQuota'], PRO_BUSINESS],
  ])('keeps the notice for %s until that plan is active', (_name, productId, held, unlocked) => {
    saveAttemptFor(productId);
    entitlement.publish(held);
    showCheckoutPendingBanner();
    expect(document.getElementById('checkout-pending-banner')).not.toBeNull();
    entitlement.publish(held);
    expect(document.getElementById('checkout-pending-banner')).not.toBeNull();
    entitlement.publish(unlocked);
    expect(document.getElementById('checkout-pending-banner')).toBeNull();
  });

  it.each([
    ['api_starter_annual', DODO_PRODUCTS.API_STARTER_ANNUAL, API_STARTER],
    ['api_business_annual', DODO_PRODUCTS.API_BUSINESS_ANNUAL, API_STARTER],
    ['enterprise', DODO_PRODUCTS.ENTERPRISE, API_STARTER],
  ] as const)('confirms the primary plan %s when its snapshot arrives', (planKey, product, features) => {
    saveAttemptFor(product);
    entitlement.publish(PRO);
    showCheckoutPendingBanner();
    expect(document.getElementById('checkout-pending-banner')).not.toBeNull();
    entitlement.state.planKey = planKey;
    entitlement.publish(features);
    expect(document.getElementById('checkout-pending-banner')).toBeNull();
  });

  it('never retries or clears a newer checkout on an unmatched return', () => {
    showCheckoutPendingBanner(true);
    expect(document.getElementById('cf-retry-btn')).toBeNull();
    document.querySelector<HTMLButtonElement>('#cf-dismiss-btn')!.click();
    expect(loadCheckoutAttempt()?.productId).toBe(DODO_PRODUCTS.PRO_MONTHLY);
  });

  it('keeps an unconfirmed return visible without a saved target even on a paid account', () => {
    sessionStorage.clear();
    entitlement.publish(PRO);
    showCheckoutPendingBanner(true);
    expect(document.getElementById('checkout-pending-banner')).not.toBeNull();
    expect(document.getElementById('cf-retry-btn')).toBeNull();
    expect(enqueueSentryCall).toHaveBeenCalledOnce();
  });

  it('goes away on any paid plan when the purchased product is unknown', () => {
    sessionStorage.clear();
    showCheckoutPendingBanner();
    entitlement.publish(API_STARTER);
    expect(document.getElementById('checkout-pending-banner')).toBeNull();
  });

  it('stops listening when dismissed', () => {
    showCheckoutPendingBanner();
    document.querySelector<HTMLButtonElement>('#cf-dismiss-btn')!.click();
    expect(entitlement.listeners.size).toBe(0);
  });
});
