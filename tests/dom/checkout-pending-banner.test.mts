import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DODO_PRODUCTS } from '@/config/products';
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
  const state = { active: null as boolean | null };
  return {
    listeners,
    state,
    publish(active: boolean | null) {
      state.active = active;
      for (const listener of [...listeners]) listener();
    },
  };
});

vi.mock('@/services/entitlements', () => ({
  isEntitled: () => entitlement.state.active === true,
  onEntitlementChange: (listener: () => void) => {
    entitlement.listeners.add(listener);
    if (entitlement.state.active !== null) listener();
    return () => entitlement.listeners.delete(listener);
  },
}));

import { enqueueSentryCall } from '@/bootstrap/sentry-defer';
import { showCheckoutPendingBanner } from '@/components/checkout-failure-banner';

describe('checkout pending banner', () => {
  beforeEach(() => {
    document.body.replaceChildren();
    sessionStorage.clear();
    startCheckout.mockClear();
    entitlement.listeners.clear();
    entitlement.state.active = null;
    saveCheckoutAttempt({
      version: 2,
      productId: DODO_PRODUCTS.PRO_MONTHLY,
      startedAt: Date.now(),
      context: resolveCheckoutContext({ surface: 'dashboard' }),
    });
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
    entitlement.publish(false);
    expect(document.getElementById('checkout-pending-banner')).not.toBeNull();
    entitlement.publish(true);
    expect(document.getElementById('checkout-pending-banner')).toBeNull();
    expect(entitlement.listeners.size).toBe(0);
  });

  it('does not stay up when the plan unlocked before the notice loaded', () => {
    entitlement.publish(true);
    showCheckoutPendingBanner();
    expect(document.getElementById('checkout-pending-banner')).toBeNull();
    expect(entitlement.listeners.size).toBe(0);
  });

  it('stops listening when dismissed', () => {
    showCheckoutPendingBanner();
    document.querySelector<HTMLButtonElement>('#cf-dismiss-btn')!.click();
    expect(entitlement.listeners.size).toBe(0);
  });
});
