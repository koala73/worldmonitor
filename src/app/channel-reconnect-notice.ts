import { WEB_APP_ORIGIN } from '@/config/web-origin';
import { isDesktopRuntime } from '@/services/desktop-runtime';
import { onEntitlementChange, type EntitlementState } from '@/services/entitlements';
import { openExternalUrl } from '@/services/external-navigation';
import { t } from '@/services/i18n';

type ReconnectChannel = 'telegram' | 'email';

// The account snapshot can arrive before the full English catalog.
const COPY: Record<ReconnectChannel, { key: string; label: string; message: string; action: string }> = {
  telegram: {
    key: 'telegramReconnect',
    label: 'Telegram notifications',
    message: 'Telegram notifications are paused. Confirm your chat in notification settings.',
    action: 'Reconnect Telegram',
  },
  email: {
    key: 'emailReconnect',
    label: 'Email notifications',
    message: 'Email notifications are paused. Link your account email in notification settings.',
    action: 'Reconnect email',
  },
};

function pausedChannels(state: EntitlementState | null, now: number): ReconnectChannel[] {
  if (!state) return [];
  const channels: ReconnectChannel[] = [];
  const paidPlanActive = state.validUntil >= now;
  if (state.telegramReconnectRequired && paidPlanActive) channels.push('telegram');
  if (state.emailReconnectRequired) channels.push('email');
  return channels;
}

export function mountChannelReconnectNotice(container: HTMLElement, openSettings: () => void): () => void {
  const notices = new Map<ReconnectChannel, HTMLElement>();
  let expiryTimer: number | undefined;

  function createNotice(channel: ReconnectChannel): HTMLElement {
    const copy = COPY[channel];
    const notice = document.createElement('aside');
    notice.className = 'channel-reconnect';
    notice.dataset.channel = channel;
    notice.setAttribute('aria-label', t(`${copy.key}.label`, { defaultValue: copy.label }));
    const message = document.createElement('span');
    message.textContent = t(`${copy.key}.message`, { defaultValue: copy.message });
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = t(`${copy.key}.action`, { defaultValue: copy.action });
    button.addEventListener('click', () => {
      // The desktop Settings window has no Notifications section.
      if (isDesktopRuntime()) {
        void openExternalUrl(`${WEB_APP_ORIGIN}/dashboard?settings=notifications`);
      } else {
        openSettings();
      }
    });
    notice.append(message, button);
    return notice;
  }

  function render(state: EntitlementState | null): void {
    window.clearTimeout(expiryTimer);
    const now = Date.now();
    const wanted = pausedChannels(state, now);
    for (const [channel, notice] of notices) {
      if (!wanted.includes(channel)) {
        notice.remove();
        notices.delete(channel);
      }
    }
    if (state && wanted.includes('telegram')) {
      // Time alone does not trigger a Convex update. Long plans exceed the browser timer limit.
      expiryTimer = window.setTimeout(() => render(state), Math.min(state.validUntil - now + 1, 2_147_483_647));
    }
    let previous: Element | null = container.querySelector('.header');
    for (const channel of wanted) {
      let notice = notices.get(channel);
      if (!notice) {
        notice = createNotice(channel);
        notices.set(channel, notice);
      }
      // Moving a mounted node would drop focus from its button.
      if (!notice.isConnected) {
        if (previous) previous.after(notice);
        else container.prepend(notice);
      }
      previous = notice;
    }
  }

  const unsubscribe = onEntitlementChange(render);
  return () => {
    unsubscribe();
    window.clearTimeout(expiryTimer);
    for (const notice of notices.values()) notice.remove();
    notices.clear();
  };
}
