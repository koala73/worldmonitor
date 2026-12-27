import { WEB_APP_ORIGIN } from '@/config/web-origin';
import { isDesktopRuntime } from '@/services/desktop-runtime';
import { onEntitlementChange, type EntitlementState } from '@/services/entitlements';
import { openExternalUrl } from '@/services/external-navigation';
import { t } from '@/services/i18n';

export function mountTelegramReconnectNotice(container: HTMLElement, openSettings: () => void): () => void {
  let notice: HTMLElement | undefined;
  let expiryTimer: number | undefined;
  function render(state: EntitlementState | null): void {
    window.clearTimeout(expiryTimer);
    const now = Date.now();
    if (!state?.telegramReconnectRequired || state.validUntil < now) {
      notice?.remove();
      notice = undefined;
      return;
    }
    // Time alone does not trigger a Convex update. Long plans exceed the browser timer limit.
    expiryTimer = window.setTimeout(() => render(state), Math.min(state.validUntil - now + 1, 2_147_483_647));
    if (notice) return;

    notice = document.createElement('aside');
    notice.className = 'telegram-reconnect';
    // The account snapshot can arrive before the full English catalog.
    notice.setAttribute('aria-label', t('telegramReconnect.label', { defaultValue: 'Telegram notifications' }));
    const message = document.createElement('span');
    message.textContent = t('telegramReconnect.message', {
      defaultValue: 'Telegram digests are paused. Confirm your chat in notification settings.',
    });
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = t('telegramReconnect.action', { defaultValue: 'Reconnect Telegram' });
    button.addEventListener('click', () => {
      // The desktop Settings window has no Notifications section.
      if (isDesktopRuntime()) {
        void openExternalUrl(`${WEB_APP_ORIGIN}/dashboard?settings=notifications`);
      } else {
        openSettings();
      }
    });
    notice.append(message, button);
    const header = container.querySelector('.header');
    if (header) header.after(notice);
    else container.prepend(notice);
  }
  const unsubscribe = onEntitlementChange(render);
  return () => {
    unsubscribe();
    window.clearTimeout(expiryTimer);
    notice?.remove();
  };
}
