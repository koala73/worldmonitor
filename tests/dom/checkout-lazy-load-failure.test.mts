import { afterEach, describe, expect, it, vi } from 'vitest';
import { deriveActivationAccountKey } from '../../shared/activation-account-key';
import { createEntitlementReloadController } from '@/services/entitlement-reload-controller';

import {
  CHECKOUT_SUCCESS_FALLBACK_TOAST,
  CheckoutLoadRetryController,
  createCheckoutAccessCheck,
  showCheckoutSuccessSafely,
} from '@/app/checkout-load-retry';

const buyer = vi.hoisted(() => ({ id: 'buyer', active: vi.fn((productId: string) => productId === 'api') }));
vi.mock('@/services/auth-state', () => ({ getAuthState: () => ({ user: { id: buyer.id } }) }));
vi.mock('@/services/checkout-access', () => ({ isPurchaseActive: buyer.active }));

describe('checkout reload without a mounted banner', () => {
  it.each(['buyer', 'other'])('rechecks the purchase when the first session is %s', async first => {
    buyer.id = first;
    const reload = vi.fn();
    const checkoutAccountKey = deriveActivationAccountKey('buyer')!;
    const purchaseActive = createCheckoutAccessCheck('api', checkoutAccountKey, userId => {
      controller.handleSnapshot(true, userId);
    });
    const guards = new Map<string, string>();
    const controller = createEntitlementReloadController({
      returnedFromCheckout: true, checkoutAccountKey, purchaseActive, reload,
      storage: { getItem: key => guards.get(key) ?? null, setItem: (key, value) => guards.set(key, value) },
    });
    expect(controller.handleSnapshot(true, first)).toBe(false);
    await vi.dynamicImportSettled();
    expect(purchaseActive()).toBe(first === 'buyer');
    if (first !== 'buyer') {
      expect(reload).not.toHaveBeenCalled();
      buyer.id = 'buyer';
      controller.handleSnapshot(true, buyer.id);
    }
    expect(reload).toHaveBeenCalledOnce();
  });
});

describe('CheckoutLoadRetryController', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('renders the retry banner on chunk load failure, retries on click, and clears once recovered', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const openAuth = vi.fn();
    const resumePendingCheckout = vi.fn(async () => true);
    let failLoad = true;

    const controller = new CheckoutLoadRetryController({
      loadCheckoutModule: async () => {
        if (failLoad) throw new Error('Failed to fetch dynamically imported module');
        return { resumePendingCheckout };
      },
      hasPendingIntent: () => true,
      isDestroyed: () => false,
      openAuth,
    });

    await controller.resume();

    const banner = document.querySelector<HTMLElement>('[data-checkout-load-retry="1"]');
    expect(banner).not.toBeNull();
    expect(banner?.getAttribute('role')).toBe('alert');
    expect(banner?.textContent).toContain('Could not load checkout. Your selection is saved.');
    expect(errorSpy).toHaveBeenCalledWith(
      '[Checkout] Failed to load checkout module:',
      expect.any(Error),
    );

    // Recover module load and click Retry checkout.
    failLoad = false;
    const retryBtn = Array.from(banner!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Retry checkout'),
    );
    expect(retryBtn).toBeDefined();
    retryBtn!.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(document.querySelector('[data-checkout-load-retry="1"]')).toBeNull();
    expect(resumePendingCheckout).toHaveBeenCalledTimes(1);
    expect(resumePendingCheckout).toHaveBeenCalledWith({ openAuth });
  });

  it('removes the banner on Dismiss click, sign-out dismiss(), and destroy dismiss()', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const controller = new CheckoutLoadRetryController({
      loadCheckoutModule: async () => {
        throw new Error('network error');
      },
      hasPendingIntent: () => true,
      isDestroyed: () => false,
      openAuth: () => {},
    });

    await controller.resume();
    const dismissBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]');
    expect(dismissBtn).not.toBeNull();
    dismissBtn!.click();
    expect(document.querySelector('[data-checkout-load-retry="1"]')).toBeNull();

    // Re-show and verify explicit dismiss() (called on sign-out and App.destroy()).
    await controller.resume();
    expect(document.querySelector('[data-checkout-load-retry="1"]')).not.toBeNull();
    controller.dismiss();
    expect(document.querySelector('[data-checkout-load-retry="1"]')).toBeNull();
  });

  it('does not mount the retry banner when there is no pending checkout intent or app is destroyed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const noIntent = new CheckoutLoadRetryController({
      loadCheckoutModule: async () => {
        throw new Error('offline');
      },
      hasPendingIntent: () => false,
      isDestroyed: () => false,
      openAuth: () => {},
    });
    await noIntent.resume();
    expect(document.querySelector('[data-checkout-load-retry="1"]')).toBeNull();

    const destroyed = new CheckoutLoadRetryController({
      loadCheckoutModule: async () => {
        throw new Error('offline');
      },
      hasPendingIntent: () => true,
      isDestroyed: () => true,
      openAuth: () => {},
    });
    await destroyed.resume();
    expect(document.querySelector('[data-checkout-load-retry="1"]')).toBeNull();
  });

  it('does not show the load-failure retry banner when resumePendingCheckout throws after load', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const controller = new CheckoutLoadRetryController({
      loadCheckoutModule: async () => ({
        resumePendingCheckout: async () => {
          throw new Error('checkout runtime error');
        },
      }),
      hasPendingIntent: () => true,
      isDestroyed: () => false,
      openAuth: () => {},
    });

    await controller.resume();
    expect(document.querySelector('[data-checkout-load-retry="1"]')).toBeNull();
    expect(errorSpy).toHaveBeenCalledWith(
      '[Checkout] Failed to resume pending checkout:',
      expect.any(Error),
    );
  });
});

describe('showCheckoutSuccessSafely', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('shows the fallback toast when the checkout confirmation chunk fails to load', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const showFallbackToast = vi.fn();

    await showCheckoutSuccessSafely({
      checkoutSuccess: { waitForEntitlement: true, accountAgnostic: false, email: 'buyer@example.com' },
      isDestroyed: () => false,
      showFallbackToast,
      loadCheckoutModule: async () => {
        throw new Error('chunk 404');
      },
    });

    expect(showFallbackToast).toHaveBeenCalledWith(CHECKOUT_SUCCESS_FALLBACK_TOAST);
    expect(CHECKOUT_SUCCESS_FALLBACK_TOAST).not.toMatch(/payment confirmed/i);
    expect(CHECKOUT_SUCCESS_FALLBACK_TOAST).toMatch(/refresh/i);
    expect(errorSpy).toHaveBeenCalledWith(
      '[Checkout] Failed to load checkout confirmation banner:',
      expect.any(Error),
    );
  });

  it('forwards options to showCheckoutSuccess on success and skips when destroyed', async () => {
    const showCheckoutSuccess = vi.fn();
    const showFallbackToast = vi.fn();

    await showCheckoutSuccessSafely({
      checkoutSuccess: { waitForEntitlement: false, accountAgnostic: true, email: null },
      isDestroyed: () => false,
      showFallbackToast,
      loadCheckoutModule: async () => ({ showCheckoutSuccess }),
    });

    expect(showCheckoutSuccess).toHaveBeenCalledWith({
      waitForEntitlement: false,
      accountAgnostic: true,
      email: null,
    });
    expect(showFallbackToast).not.toHaveBeenCalled();

    showCheckoutSuccess.mockClear();
    await showCheckoutSuccessSafely({
      checkoutSuccess: { waitForEntitlement: true, accountAgnostic: false, email: null },
      isDestroyed: () => true,
      showFallbackToast,
      loadCheckoutModule: async () => ({ showCheckoutSuccess }),
    });
    expect(showCheckoutSuccess).not.toHaveBeenCalled();
  });
});
