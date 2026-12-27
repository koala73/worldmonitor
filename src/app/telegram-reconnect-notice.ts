import { onEntitlementChange } from '@/services/entitlements';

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
    notice.setAttribute('aria-label', 'Telegram notifications');
    const message = document.createElement('span');
    message.textContent = 'Telegram digests are paused. Confirm your chat in notification settings.';
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Reconnect Telegram';
    button.addEventListener('click', openSettings);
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
