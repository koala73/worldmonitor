import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DODO_PRODUCTS } from '@/config/products';
import { resolveCheckoutContext } from '../../shared/checkout-attribution';
import { loadCheckoutAttempt, saveCheckoutAttempt } from '@/services/checkout-attempt';

const { startCheckout } = vi.hoisted(() => ({
  startCheckout: vi.fn<typeof import('@/services/checkout').startCheckout>(async () => true),
}));

vi.mock('@/bootstrap/sentry-defer', () => ({ enqueueSentryCall: vi.fn() }));
vi.mock('@/services/i18n', () => ({
  t: (_key: string, options: { defaultValue: string }) => options.defaultValue,
}));
vi.mock('@/services/checkout', async () => ({
  ...await import('@/services/checkout-attempt'),
  startCheckout,
}));

import { showCheckoutFailureBanner } from '@/components/checkout-failure-banner';

function saveAttempt(productId: string, returnId?: string) {
  saveCheckoutAttempt({
    version: 2,
    returnId,
    productId,
    startedAt: Date.now(),
    context: resolveCheckoutContext({ surface: 'dashboard' }),
  });
}

describe('checkout failure retry', () => {
  beforeEach(() => {
    document.body.replaceChildren();
    sessionStorage.clear();
    startCheckout.mockReset();
    startCheckout.mockResolvedValue(true);
  });

  afterEach(() => {
    document.body.replaceChildren();
    sessionStorage.clear();
  });

  it('shows an earlier decline without offering or clearing the newer checkout', () => {
    saveAttempt(DODO_PRODUCTS.PRO_MONTHLY);
    showCheckoutFailureBanner('declined', null);
    expect(document.getElementById('cf-retry-btn')).toBeNull();
    document.querySelector<HTMLButtonElement>('#cf-dismiss-btn')!.click();
    expect(loadCheckoutAttempt()?.productId).toBe(DODO_PRODUCTS.PRO_MONTHLY);
  });

  it.each(['dismiss', 'retry'])('ignores %s on a banner replaced by another attempt at the same plan', async action => {
    saveAttempt(DODO_PRODUCTS.PRO_MONTHLY, 'first');
    showCheckoutFailureBanner('declined');
    saveAttempt(DODO_PRODUCTS.PRO_MONTHLY, 'second');
    document.querySelector<HTMLButtonElement>(`#cf-${action}-btn`)!.click();
    await vi.dynamicImportSettled();
    expect(startCheckout).not.toHaveBeenCalled();
    expect(loadCheckoutAttempt()?.returnId).toBe('second');
    expect(document.getElementById('checkout-failure-banner')).toBeNull();
  });

  it('clears an invalid saved product and replaces retry with recovery feedback', async () => {
    saveAttempt('pro_monthly');
    showCheckoutFailureBanner('failed');
    document.querySelector<HTMLButtonElement>('#cf-retry-btn')?.click();

    await vi.waitFor(() => {
      expect(document.querySelector('#cf-retry-btn')).toBeNull();
    });
    expect(startCheckout).not.toHaveBeenCalled();
    expect(loadCheckoutAttempt()).toBeNull();
    expect(document.getElementById('checkout-failure-banner')?.textContent)
      .toContain("That product isn't available. Please refresh and try again.");
    expect(document.getElementById('cf-dismiss-btn')).not.toBeNull();
  });

  it('retries a valid saved product and removes the banner on success', async () => {
    saveAttempt(DODO_PRODUCTS.PRO_MONTHLY);
    showCheckoutFailureBanner('failed');
    document.querySelector<HTMLButtonElement>('#cf-retry-btn')?.click();

    await vi.waitFor(() => {
      expect(document.getElementById('checkout-failure-banner')).toBeNull();
    });
    expect(startCheckout).toHaveBeenCalledWith(DODO_PRODUCTS.PRO_MONTHLY, expect.any(Object), expect.any(Object));
  });

  it.each(['retry', 'dismiss', 'dismiss after another checkout'])('handles %s after a failed retry saves a replacement', async action => {
    startCheckout.mockImplementationOnce(async (product, _options, behavior) => {
      saveAttempt(product, 'retry-1');
      behavior?.onAttemptSaved?.(loadCheckoutAttempt()!);
      return false;
    });
    saveAttempt(DODO_PRODUCTS.PRO_MONTHLY);
    showCheckoutFailureBanner('failed');
    const retry = document.querySelector<HTMLButtonElement>('#cf-retry-btn')!;
    retry.click();
    expect(retry.disabled).toBe(true);

    await vi.waitFor(() => {
      expect(startCheckout).toHaveBeenCalledTimes(1);
      expect(retry.disabled).toBe(false);
    });
    expect(loadCheckoutAttempt()?.productId).toBe(DODO_PRODUCTS.PRO_MONTHLY);
    expect(retry.textContent).toBe('Try again');
    if (action !== 'retry') {
      if (action === 'dismiss after another checkout') saveAttempt(DODO_PRODUCTS.PRO_MONTHLY, 'newer');
      document.querySelector<HTMLButtonElement>('#cf-dismiss-btn')!.click();
      if (action === 'dismiss') expect(loadCheckoutAttempt()).toBeNull();
      else expect(loadCheckoutAttempt()?.returnId).toBe('newer');
      expect(document.getElementById('checkout-failure-banner')).toBeNull();
      return;
    }
    retry.click();
    await vi.waitFor(() => expect(startCheckout).toHaveBeenCalledTimes(2));
    expect(document.getElementById('checkout-failure-banner')).toBeNull();
  });
});
