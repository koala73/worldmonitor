import type { SearchModal } from '@/components/SearchModal';
import { SentAlertSearchSource, isOpenableAlertLink } from '@/app/search-alert-source';
import { getAuthState, subscribeAuthState } from '@/services/auth-state';
import { isDesktopRuntime } from '@/services/desktop-runtime';
import { onEntitlementChange } from '@/services/entitlements';
import { isOpenableExternalUrl, openExternalUrl } from '@/services/external-navigation';
import { getLocale, t } from '@/services/i18n';
import { hasPremiumAccess } from '@/services/panel-gating';
import { subscribeRuntimeConfig } from '@/services/runtime-config';
import { fetchSentAlerts, type SentAlert } from '@/services/sent-alerts';
import { subscribeWidgetAccess } from '@/services/widget-store';

let cachedAlertTimeKey = '';
let cachedAlertTimeFmt: Intl.DateTimeFormat | null = null;

/** "Reuters · Sent 17 Nov, 09:42" in the viewer's language and time zone. */
function describeSentAlert(alert: SentAlert): string {
  let time: string;
  try {
    const locale = getLocale();
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const key = `${locale}|${timeZone}`;
    if (key !== cachedAlertTimeKey || !cachedAlertTimeFmt) {
      cachedAlertTimeKey = key;
      cachedAlertTimeFmt = new Intl.DateTimeFormat(locale, {
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
        timeZone,
      });
    }
    time = cachedAlertTimeFmt.format(alert.sentAt);
  } catch {
    time = Number.isFinite(alert.sentAt)
      ? new Date(alert.sentAt).toISOString().slice(0, 16).replace('T', ' ')
      : '';
  }
  const sent = t('modals.search.sentAlertTime', { time });
  return alert.source ? `${alert.source} · ${sent}` : sent;
}

/**
 * Whether this runtime can open an alert's article. Desktop opens through the
 * native opener, which takes https (and http for localhost only), so a
 * plain-http article is listed there without a link instead of as a row that
 * does nothing when selected.
 */
export function canOpenSentAlertLink(link: string): boolean {
  if (!isOpenableAlertLink(link)) return false;
  return !isDesktopRuntime() || isOpenableExternalUrl(link);
}

/**
 * Open a delivered alert's article outside the dashboard. A search row is not
 * an anchor, so the desktop link interceptor (app/event-handlers.ts) never
 * sees it: desktop hands the URL to the OS browser here, and `window.open`
 * would open it inside the app's WebView. Web opens a new tab.
 */
export function openSentAlertLink(url: string): void {
  // No WebView fallback: if the OS browser refuses, opening the article inside
  // the app is the outcome this function exists to avoid.
  if (isDesktopRuntime()) void openExternalUrl(url, null, { desktopPopupFallback: false });
  else window.open(url, '_blank', 'noopener,noreferrer');
}

/**
 * Feed the palette's "Alerts sent to you" section. The alerts are fetched
 * when the palette opens, for a signed-in Pro account only, and dropped as
 * soon as that account signs out, changes or loses Pro. Returns the teardown.
 */
export function attachSentAlertSearch(modal: SearchModal): () => void {
  // The server reads the account from the Clerk session, so a Pro key with no
  // signed-in user has no alert history to ask for.
  const accountKey = (): string | null => {
    const auth = getAuthState();
    return auth.user && hasPremiumAccess(auth) ? auth.user.id : null;
  };
  // True while the palette is still opening. A fresh palette has no query, so
  // a clear issued then needs no re-render; re-rendering there would also
  // pre-empt the phone sheet's deferred first paint.
  let opening = false;
  const source = new SentAlertSearchSource({
    getAccountKey: accountKey,
    fetchAlerts: fetchSentAlerts,
    publish: (items) => {
      const revision = modal.getSearchIndexRevision();
      modal.registerSource('alert', items);
      // Re-render only when the alerts changed: a re-render resets the
      // arrow-key selection.
      if (!opening && modal.getSearchIndexRevision() !== revision) modal.refreshSearch();
    },
    describe: describeSentAlert,
    canOpenLink: canOpenSentAlertLink,
  });
  modal.setOnOpen(() => {
    opening = true;
    // refresh() drops a previous account's alerts before its first await.
    const pending = source.refresh();
    opening = false;
    void pending;
  });

  let lastAccount = accountKey();
  const dropOnAccountChange = (): void => {
    const next = accountKey();
    if (next === lastAccount) return;
    lastAccount = next;
    // Clear now; the next open fetches for whoever is signed in then.
    source.clear();
  };
  const unsubscribeAuth = subscribeAuthState(dropOnAccountChange);
  const unsubscribeEntitlement = onEntitlementChange(dropOnAccountChange);
  // hasPremiumAccess also counts a tester key and the desktop API key.
  // Removing either notifies only its own listeners.
  const unsubscribeWidgetAccess = subscribeWidgetAccess(dropOnAccountChange);
  const unsubscribeRuntimeConfig = subscribeRuntimeConfig(dropOnAccountChange);

  return () => {
    unsubscribeAuth();
    unsubscribeEntitlement();
    unsubscribeWidgetAccess();
    unsubscribeRuntimeConfig();
    source.clear();
    modal.setOnOpen(() => {});
  };
}
