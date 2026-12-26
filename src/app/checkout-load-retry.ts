/**
 * Lazy checkout load-failure recovery helpers for App and PanelLayoutManager.
 *
 * Kept separate from `services/checkout.ts` so ordinary dashboard loads do not
 * pull the checkout stack, while giving returning `/pro` buyers a visible retry
 * banner (or confirmation fallback toast on paid return) if the checkout chunk
 * fails to fetch.
 */

import { deriveActivationAccountKey } from '../../shared/activation-account-key';
import { getAuthState } from '@/services/auth-state';

// Keep the catalog off ordinary dashboard loads. A missing banner chunk
// or a different signed-in account must not disable a later buyer reload.
export function createCheckoutAccessCheck(productId: string, buyerKey: string, onActive: (userId: string) => void): () => boolean {
  let check: ((userId?: string) => boolean) | undefined;
  void import('@/services/checkout-access').then(({ isPurchaseActive }) => {
    check = userId => deriveActivationAccountKey(userId) === buyerKey && isPurchaseActive(productId);
    // Replay a paid snapshot that arrived before the catalog loaded.
    const userId = getAuthState().user?.id;
    if (userId && check(userId)) onActive(userId);
  }).catch(error => console.warn('[Checkout] Could not check activation', error));
  return () => check?.(getAuthState().user?.id) ?? false;
}

export type CheckoutModuleLike = Pick<
  typeof import('@/services/checkout'),
  'resumePendingCheckout' | 'showCheckoutSuccess'
>;

export type CheckoutSuccessArgs = Parameters<CheckoutModuleLike['showCheckoutSuccess']>[0];

const loadCheckoutModule = () => import('@/services/checkout');

export interface CheckoutLoadRetryDeps {
  loadCheckoutModule?: () => Promise<Pick<CheckoutModuleLike, 'resumePendingCheckout'>>;
  hasPendingIntent: () => boolean;
  isDestroyed: () => boolean;
  openAuth: () => void;
  mountTarget?: () => HTMLElement;
}

export class CheckoutLoadRetryController {
  private banner: HTMLElement | null = null;
  private readonly deps: CheckoutLoadRetryDeps;

  constructor(deps: CheckoutLoadRetryDeps) {
    this.deps = deps;
  }

  public dismiss(): void {
    this.banner?.remove();
    this.banner = null;
  }

  private showBanner(): void {
    this.dismiss();
    const isNarrow = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      && window.matchMedia('(max-width: 767px)').matches;
    const banner = document.createElement('div');
    banner.setAttribute('role', 'alert');
    banner.dataset.checkoutLoadRetry = '1';
    const positionCss = isNarrow
      ? 'bottom:calc(68px + env(safe-area-inset-bottom, 0px));left:16px;right:16px;justify-content:space-between;'
      : 'bottom:24px;right:16px;max-width:calc(100vw - 32px);';
    banner.style.cssText = `position:fixed;${positionCss}z-index:10050;display:flex;align-items:center;gap:10px;padding:10px 14px;border-radius:8px;background:#14171d;border:1px solid #2b313c;color:#f3f4f6;font-size:13px;line-height:1.35;box-shadow:0 8px 24px rgba(0,0,0,.45)`;
    const msg = document.createElement('span');
    msg.textContent = 'Could not load checkout. Your selection is saved.';
    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;align-items:center;gap:8px;flex-shrink:0';
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.textContent = 'Retry checkout';
    retryBtn.style.cssText = 'padding:5px 11px;border-radius:5px;border:none;background:#22c55e;color:#041008;font-weight:600;font-size:12px;cursor:pointer;white-space:nowrap';
    retryBtn.addEventListener('click', () => {
      this.dismiss();
      void this.resume();
    });
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', 'Dismiss');
    closeBtn.textContent = '×';
    closeBtn.style.cssText = 'padding:0 4px;border:none;background:transparent;color:#d1d5db;font-size:18px;line-height:1;cursor:pointer';
    closeBtn.addEventListener('click', () => this.dismiss());
    actions.append(retryBtn, closeBtn);
    banner.append(msg, actions);
    (this.deps.mountTarget?.() ?? document.body).appendChild(banner);
    this.banner = banner;
  }

  public async resume(): Promise<void> {
    this.dismiss();
    let resumePendingCheckout: CheckoutModuleLike['resumePendingCheckout'];
    try {
      const mod = await (this.deps.loadCheckoutModule ?? loadCheckoutModule)();
      resumePendingCheckout = mod.resumePendingCheckout;
    } catch (err) {
      console.error('[Checkout] Failed to load checkout module:', err);
      if (this.deps.isDestroyed() || !this.deps.hasPendingIntent()) return;
      this.showBanner();
      return;
    }
    if (this.deps.isDestroyed()) return;
    try {
      await resumePendingCheckout({
        openAuth: this.deps.openAuth,
      });
    } catch (err) {
      console.error('[Checkout] Failed to resume pending checkout:', err);
    }
  }
}

export const CHECKOUT_SUCCESS_FALLBACK_TOAST =
  'Could not verify access. Refresh the page and check billing before trying again.';

export async function showCheckoutSuccessSafely(options: {
  checkoutSuccess: CheckoutSuccessArgs;
  isDestroyed: () => boolean;
  showFallbackToast: (message: string) => void;
  loadCheckoutModule?: () => Promise<Pick<CheckoutModuleLike, 'showCheckoutSuccess'>>;
}): Promise<void> {
  try {
    const { showCheckoutSuccess } = await (options.loadCheckoutModule ?? loadCheckoutModule)();
    if (options.isDestroyed()) return;
    showCheckoutSuccess(options.checkoutSuccess);
  } catch (err) {
    console.error('[Checkout] Failed to load checkout confirmation banner:', err);
    if (options.isDestroyed()) return;
    options.showFallbackToast(CHECKOUT_SUCCESS_FALLBACK_TOAST);
  }
}
