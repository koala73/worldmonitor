import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveCheckoutContext } from '../../shared/checkout-attribution';
import { loadCheckoutAttempt, saveCheckoutAttempt } from '@/services/checkout-attempt';

vi.mock('@/services/i18n', () => ({
  t: (_key: string, options: { defaultValue: string }) => options.defaultValue,
}));

import { showCheckoutPendingBanner } from '@/components/checkout-pending-banner';

describe('checkout pending banner', () => {
  beforeEach(() => {
    document.body.replaceChildren();
    sessionStorage.clear();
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
});
