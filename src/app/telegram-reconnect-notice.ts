import { WEB_APP_ORIGIN } from '@/config/web-origin';
import { isDesktopRuntime } from '@/services/desktop-runtime';
import { onEntitlementChange } from '@/services/entitlements';
import { openExternalUrl } from '@/services/external-navigation';
import { t } from '@/services/i18n';

export function mountTelegramReconnectNotice(container: HTMLElement, openSettings: () => void): () => void {
  let notice: HTMLElement | undefined;
  const unsubscribe = onEntitlementChange((state) => {
    if (!state?.telegramReconnectRequired || state.validUntil < Date.now()) {
      notice?.remove();
      notice = undefined;
      return;
    }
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
  });
  return () => {
    unsubscribe();
    notice?.remove();
  };
}
