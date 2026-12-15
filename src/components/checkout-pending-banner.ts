/**
 * Neutral banner for a Dodo checkout return whose payment has not settled
 * (wallet payments return ?status=pending while they clear). It offers no
 * retry: the first payment can still succeed, and the plan then starts through
 * the entitlement subscription. The saved attempt is kept for the same reason.
 */

import { isEntitled, onEntitlementChange } from '@/services/entitlements';
import { t } from '@/services/i18n';

const BANNER_ID = 'checkout-pending-banner';

export function showCheckoutPendingBanner(): void {
  if (document.getElementById(BANNER_ID) || isEntitled()) return;

  const banner = document.createElement('div');
  banner.id = BANNER_ID;
  banner.setAttribute('role', 'status');
  Object.assign(banner.style, {
    position: 'fixed',
    top: '0',
    left: '0',
    right: '0',
    zIndex: '99998',
    padding: '10px 20px',
    background: '#1e40af',
    color: '#fff',
    fontSize: 'calc(var(--fs-body) * var(--wm-panel-effective-scale, 1))',
    textAlign: 'center',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: '12px',
    boxShadow: '0 2px 8px rgba(0,0,0,0.3)',
  });

  const message = document.createElement('span');
  message.textContent = t('components.checkoutPendingBanner.message', {
    defaultValue: "Your payment isn't confirmed yet. Your plan starts automatically once it is. Check your bank or payment app before paying again.",
  });

  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.textContent = '×';
  dismiss.setAttribute('aria-label', t('components.checkoutFailureBanner.dismiss', { defaultValue: 'Dismiss' }));
  Object.assign(dismiss.style, {
    background: 'transparent',
    color: '#fff',
    border: 'none',
    cursor: 'pointer',
    fontSize: 'calc(var(--fs-xl) * var(--wm-panel-effective-scale, 1))',
    padding: '0 4px',
    lineHeight: '1',
  });

  banner.append(message, dismiss);
  document.body.appendChild(banner);

  // The plan can unlock without a page reload, so the notice retires itself.
  const unsubscribe = onEntitlementChange(() => {
    if (isEntitled()) close();
  });
  function close(): void {
    unsubscribe();
    banner.remove();
  }
  dismiss.addEventListener('click', close);
}
