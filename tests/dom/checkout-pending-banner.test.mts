import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveCheckoutContext } from '../../shared/checkout-attribution';
import { loadCheckoutAttempt, saveCheckoutAttempt } from '@/services/checkout-attempt';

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

import { showCheckoutPendingBanner } from '@/components/checkout-pending-banner';

describe('checkout pending banner', () => {
  beforeEach(() => {
    document.body.replaceChildren();
    sessionStorage.clear();
    entitlement.listeners.clear();
    entitlement.state.active = null;
    saveCheckoutAttempt({
      version: 2,
      productId: 'pdt_test',
      startedAt: Date.now(),
      context: resolveCheckoutContext({ surface: 'dashboard' }),
    });
  });

  afterEach(() => {
    document.body.replaceChildren();
    sessionStorage.clear();
  });

  it('says the payment is unconfirmed, without claiming failure or offering a retry', () => {
    showCheckoutPendingBanner();
    showCheckoutPendingBanner();
    const banners = document.querySelectorAll('#checkout-pending-banner');
    expect(banners).toHaveLength(1);
    expect(banners[0]!.getAttribute('role')).toBe('status');
    expect(banners[0]!.textContent).toContain("Your payment isn't confirmed yet.");
    expect(banners[0]!.textContent).not.toContain('No charge was made');
    expect(banners[0]!.querySelectorAll('button')).toHaveLength(1);
  });

  it('keeps the saved attempt when dismissed, because the payment can still settle', () => {
    showCheckoutPendingBanner();
    document.querySelector<HTMLButtonElement>('#checkout-pending-banner button')!.click();
    expect(document.getElementById('checkout-pending-banner')).toBeNull();
    expect(loadCheckoutAttempt()?.productId).toBe('pdt_test');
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
    document.querySelector<HTMLButtonElement>('#checkout-pending-banner button')!.click();
    expect(entitlement.listeners.size).toBe(0);
  });
});
