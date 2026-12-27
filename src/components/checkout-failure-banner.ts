/**
 * Checkout-return banners: declined (red) and unconfirmed (blue). Both offer
 * the same retry.
 *
 * Transient red banner shown when a Dodo checkout return carries
 * ?status=failed|declined|cancelled. Offers a single-click retry that
 * reopens the overlay with the exact product the user just tried to
 * buy (read from LAST_CHECKOUT_ATTEMPT_KEY).
 *
 * Styling mirrors payment-failure-banner.ts so the two red banners
 * feel like one visual family. They never co-fire — payment-failure
 * watches on_hold subscriptions, this one fires on return-URL status.
 */

import { enqueueSentryCall } from '@/bootstrap/sentry-defer';
import {
  clearCheckoutAttempt,
  loadCheckoutAttempt,
  startCheckout,
} from '@/services/checkout';
import { isPurchaseActive } from '@/services/checkout-access';
import { onEntitlementChange } from '@/services/entitlements';
import { t } from '@/services/i18n';
import { classifySyntheticCheckoutError } from '@/services/checkout-errors';
import { setTrustedHtml, trustedHtml } from '@/utils/dom-utils';


const BANNER_ID = 'checkout-failure-banner';
const PENDING_BANNER_ID = 'checkout-pending-banner';

/**
 * Show the checkout-failure banner. Idempotent: a second call while
 * a banner is already mounted is a no-op.
 *
 * Caller provides the raw Dodo status string so the Sentry event
 * carries diagnostic context. We never render the raw status to the
 * user — PR-3 will introduce a typed taxonomy for that.
 */
export function showCheckoutFailureBanner(rawStatus: string, attempt = loadCheckoutAttempt()): void {
  if (document.getElementById(BANNER_ID)) return;

  enqueueSentryCall((s) => s.captureMessage('Dodo checkout declined', {
    level: 'warning',
    tags: { component: 'dodo-checkout', status: rawStatus },
    fingerprint: ['dodo-checkout', 'declined'],
  }));

  mountRetryBanner({
    id: BANNER_ID,
    attempt,
    background: '#dc2626',
    message: t('components.checkoutFailureBanner.message', { defaultValue: "Payment couldn't be completed. No charge was made." }),
    onDismiss: () => clearCheckoutAttempt('dismissed'),
  });
}

/**
 * Show the neutral banner for a return Dodo has not settled. Most are checkout
 * sessions that expired before any payment, so it offers the retry. A wallet
 * payment can still settle, so it does not say that no charge was made, and
 * dismissing it keeps the saved attempt.
 */
export function showCheckoutPendingBanner(missingAttempt = false, saved = loadCheckoutAttempt()): void {
  const attempt = missingAttempt ? null : saved;
  const productId = attempt?.productId;
  if (document.getElementById(PENDING_BANNER_ID) || (!missingAttempt && isPurchaseActive(productId))) return;
  if (missingAttempt) {
    enqueueSentryCall(s => s.captureMessage('Checkout return without payment status or saved attempt', {
      level: 'warning', tags: { component: 'dodo-checkout', action: 'missing-return-context' },
    }));
  }

  let unsubscribe = (): void => {};
  const banner = mountRetryBanner({
    id: PENDING_BANNER_ID,
    attempt,
    background: '#1e40af',
    message: t('components.checkoutPendingBanner.message', { defaultValue: "We couldn't confirm your payment. If you approved it, your plan starts automatically. If not, try again." }),
    onClose: () => unsubscribe(),
  });
  banner.element.setAttribute('role', 'status');
  if (missingAttempt) return;
  // The plan can unlock without a page reload, so the notice retires itself.
  unsubscribe = onEntitlementChange(() => {
    if (isPurchaseActive(productId)) banner.close();
  });
}

interface RetryBannerOptions {
  id: string;
  attempt: ReturnType<typeof loadCheckoutAttempt>;
  background: string;
  message: string;
  onDismiss?: () => void;
  onClose?: () => void;
}

function mountRetryBanner(options: RetryBannerOptions): { element: HTMLElement; close: () => void } {
  const banner = document.createElement('div');
  const close = (): void => {
    options.onClose?.();
    banner.remove();
  };
  banner.id = options.id;
  Object.assign(banner.style, {
    position: 'fixed',
    top: '0',
    left: '0',
    right: '0',
    zIndex: '99998',
    padding: '10px 20px',
    background: options.background,
    color: '#fff',
    fontSize: '13px',
    textAlign: 'center',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: '12px',
    boxShadow: '0 2px 8px rgba(0,0,0,0.3)',
  });

  const { attempt } = options;
  let retryAttempt = attempt;
  const stillCurrent = (expected: typeof attempt): boolean => {
    const current = loadCheckoutAttempt();
    return !!expected && !!current && current.returnId === expected.returnId
      && current.buyerKey === expected.buyerKey && current.startedAt === expected.startedAt
      && current.productId === expected.productId;
  };
  const hasRetryTarget = !!attempt?.productId && stillCurrent(attempt);
  // Retry button is omitted when we have no product context (stale
  // attempt cleared, private-browsing storage, cross-device flow).
  // User can still dismiss and use the /pro pricing page normally.
  const retryButton = hasRetryTarget
    ? `<button id="cf-retry-btn" style="background:#fff;color:${options.background};border:none;border-radius:4px;padding:4px 12px;font-weight:600;font-size:calc(12px * var(--wm-panel-effective-scale, 1));cursor:pointer;white-space:nowrap;">${t('components.checkoutFailureBanner.retry', { defaultValue: 'Try again' })}</button>`
    : '';

  setTrustedHtml(banner, trustedHtml(`
    <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;" aria-hidden="true">
      <circle cx="12" cy="12" r="10"/>
      <line x1="12" y1="8" x2="12" y2="12"/>
      <line x1="12" y1="16" x2="12.01" y2="16"/>
    </svg>
    <span id="cf-message">${options.message}</span>
    ${retryButton}
    <button id="cf-dismiss-btn" aria-label="${t('components.checkoutFailureBanner.dismiss', { defaultValue: 'Dismiss' })}" style="background:transparent;color:#fff;border:none;cursor:pointer;font-size:calc(18px * var(--wm-panel-effective-scale, 1));padding:0 4px;line-height:1;">&times;</button>
  `, "legacy direct innerHTML migration"));

  document.body.appendChild(banner);

  if (hasRetryTarget && attempt) {
    const retryBtn = document.getElementById('cf-retry-btn') as HTMLButtonElement | null;
    retryBtn?.addEventListener('click', async () => {
      // Do NOT remove the banner yet — keep it mounted so the user has
      // somewhere to land if retry fails (bad network, Clerk unavailable,
      // edge endpoint 5xx). Swap retry into a "retrying…" state so the
      // user sees progress, then only remove on confirmed success. On
      // failure, re-enable so they can try again or dismiss.
      if (retryBtn) {
        retryBtn.disabled = true;
        retryBtn.setAttribute('aria-busy', 'true');
        retryBtn.textContent = t('components.checkoutFailureBanner.retrying', { defaultValue: 'Retrying…' });
      }
      let succeeded = false;
      try {
        const { parseDodoProductId } = await import('@/config/products');
        if (!banner.isConnected || !stillCurrent(retryAttempt)) return close();
        const productId = parseDodoProductId(attempt.productId);
        if (productId === null) {
          clearCheckoutAttempt('dismissed');
          retryBtn?.remove();
          banner.querySelector('#cf-message')!.textContent = classifySyntheticCheckoutError('invalid_product').userMessage;
          return;
        }
        succeeded = await startCheckout(
          productId,
          {
            referralCode: attempt.referralCode,
            discountCode: attempt.discountCode,
          },
          {
            fallbackToPricingPage: false,
            analyticsSurface: attempt.context.eventSurface,
            checkoutContext: attempt.context,
            // A failed network call can still have saved this button's new attempt.
            onAttemptSaved: next => { retryAttempt = next; },
          },
        );
      } catch {
        succeeded = false;
      }
      if (succeeded) {
        close();
      } else if (retryBtn) {
        retryBtn.disabled = false;
        retryBtn.removeAttribute('aria-busy');
        retryBtn.textContent = t('components.checkoutFailureBanner.retry', { defaultValue: 'Try again' });
      }
    });
  }

  const dismissBtn = document.getElementById('cf-dismiss-btn');
  dismissBtn?.addEventListener('click', () => {
    if (stillCurrent(retryAttempt)) options.onDismiss?.();
    close();
  });

  return { element: banner, close };
}
