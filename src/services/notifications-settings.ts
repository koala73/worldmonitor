import { WEB_APP_ORIGIN } from '@/config/web-origin';
import { isWebPushConfigured } from '@/config/push';
import { needsIosInstall, openIosInstallSheet } from '@/services/pwa-install';
import { openExternalUrl } from '@/services/external-navigation';
import { escapeHtml } from '@/utils/sanitize';
import { copyText, dismissSecretCopyFallback } from '@/utils/copy-text';

const NOTIFICATION_SECRET_COPY_OWNER = 'notifications';
// Account-scoped popup handle & background completion record survive settings
// remounts and panel closure so an in-flight Notion OAuth popup still passes
// source/account checks and completes first-channel rule setup when reopened.
let activeNotionOAuthPopup: { popup: Window; userId: string | null } | null = null;
let pendingNotionOAuthCompletion: { userId: string | null; needsTarget: boolean } | null = null;
let mountedNotifSettingsPanels = 0;
let bgNotionOAuthListenerAttached = false;

function isTrustedOAuthMessageOrigin(origin: string): boolean {
  return origin === window.location.origin
    || /^https:\/\/(?:(?:www|app|api|tech|finance|commodity|happy|energy)\.)?worldmonitor\.app$/.test(origin);
}

function ensureBgNotionOAuthListener(): void {
  if (bgNotionOAuthListenerAttached || typeof window === 'undefined') return;
  bgNotionOAuthListenerAttached = true;
  window.addEventListener('message', (e: MessageEvent) => {
    // Only record when no settings panel is currently mounted; mounted panels handle it directly.
    if (mountedNotifSettingsPanels > 0 || !activeNotionOAuthPopup) return;
    if (!isTrustedOAuthMessageOrigin(e.origin) || e.source !== activeNotionOAuthPopup.popup) return;
    if (e.data?.type === 'wm:notion_connected') {
      const currentUserId = getCurrentClerkUser()?.id ?? null;
      if (activeNotionOAuthPopup.userId === currentUserId) {
        pendingNotionOAuthCompletion = { userId: currentUserId, needsTarget: Boolean(e.data.needsTarget) };
      }
      activeNotionOAuthPopup = null;
    } else if (e.data?.type === 'wm:notion_error') {
      activeNotionOAuthPopup = null;
    }
  });
}
import { renderSVG } from 'uqr';
import {
  getChannelsData,
  createPairingToken,
  setEmailChannel,
  setWebhookChannel,
  setTeamsChannel,
  sendChannelTest,
  type ChannelOAuthLaunch,
  type NotionTargetOption,
  type NotionWriteMode,
  startSlackOAuth,
  startDiscordOAuth,
  startNotionOAuth,
  listNotionTargets,
  saveNotionConfig,
  deleteChannel,
  saveAlertRules,
  setQuietHours,
  setDigestSettings,
  setNotificationConfig,
  saveWatchlistAlertScope,
  IncompatibleDeliveryError,
  NotionConnectionChangedError,
  type AlertRule,
  type NotificationChannel,
  type ChannelType,
  type QuietHoursOverride,
  type DigestMode,
} from '@/services/notification-channels';
import { getCurrentClerkUser } from '@/services/clerk';
import {
  getEntitlementState,
  getEntitlementVerificationStatus,
  hasTier,
  onEntitlementChange,
  onEntitlementVerificationChange,
  type EntitlementVerificationStatus,
} from '@/services/entitlements';
import { resolveAlertCapabilities } from '../../shared/alert-capabilities';
import { LANGUAGES, t } from '@/services/i18n';
import { loadBriefLanguage, saveBriefLanguage } from '@/services/brief-language';
import {
  getWatchlistAlertScope,
  normalizeWatchlistAlertTickers,
  sameWatchlistAlertTickers,
} from '@/services/market-watchlist';
import { SITE_VARIANT } from '@/config/variant';
import { CHOKEPOINT_REGISTRY } from '@/config/chokepoint-registry';
import { FLAGSHIP_BEATS, FREE_TIER_BEAT_LIMIT, type BeatId } from '../../shared/beats';
import { mountCountryChipPicker, loadFollowedCountriesSafe, type CountryChipPickerHandle } from '@/utils/country-chip-picker';
import { setTrustedHtml, trustedHtml } from '@/utils/dom-utils';
import { CLOUD_PREFS_READY_EVENT } from '@/utils/cloud-prefs-events';
import { cloudPrefsReadyForAccount } from '@/utils/cloud-prefs-sync';
import { localPrefsBelongToAccount } from '@/utils/sync-keys';
import {
  ORBITAL_ALERT_SITES_MAX,
  RESERVOIR_ALERT_BELOW_PERCENT_MAX,
  RESERVOIR_ALERT_BELOW_PERCENT_MIN,
  RESERVOIR_ALERT_EVENT_TYPE,
  INTELLIGENCE_FINDING_EVENT_TYPE,
  INCIDENT_UPDATE_EVENT_TYPE,
  RESERVOIR_ALERT_RESERVOIRS_MAX,
  type ReservoirAlertSettings,
  type RuleEnabledIntent,
  type RuleSaveResult,
} from '../../shared/alert-rule-shape';
import { closestEventTarget, getEventElement } from '@/utils/event-element';


const QUIET_HOURS_BATCH_ENABLED = import.meta.env.VITE_QUIET_HOURS_BATCH_ENABLED !== '0';
const DIGEST_CRON_ENABLED = import.meta.env.VITE_DIGEST_CRON_ENABLED !== '0';

// Watchlist story alerts (#4922 U3). Opt-in event type: unlike the broadcast
// types (covered by the eventTypes:[] wildcard), the relay only delivers this
// one when the rule explicitly lists it AND rule.tickers intersects the
// story's extracted tickers. Enabling the toggle sends the current market
// watchlist symbols as `tickers`; the watchlist-modal save path re-syncs them.
const WATCHLIST_STORY_EVENT_TYPE = 'watchlist_story_alert';
// Opt-in like the watchlist row; scoped by alertRules.chokepoints (#9217).
const CHOKEPOINT_DISRUPTION_EVENT_TYPE = 'chokepoint_disruption';
// Opt-in watched-site alerts, scoped by alertRules.orbitalSites (empty → none).
const ORBITAL_WINDOW_EVENT_TYPE = 'orbital_imaging_window';
const ORBITAL_CHANGE_EVENT_TYPE = 'orbital_site_change';
// Event types toggled directly by checkboxes in the settings UI. Any other
// event type already stored on the rule (such as API-managed `incident_update`
// webhooks) must be preserved when saving unrelated settings in the dashboard.
const UI_MANAGED_EVENT_TYPES = new Set<string>([
  RESERVOIR_ALERT_EVENT_TYPE,
  INTELLIGENCE_FINDING_EVENT_TYPE,
  WATCHLIST_STORY_EVENT_TYPE,
  CHOKEPOINT_DISRUPTION_EVENT_TYPE,
  ORBITAL_WINDOW_EVENT_TYPE,
  ORBITAL_CHANGE_EVENT_TYPE,
]);

type ReservoirOption = { id: string; name: string; country: string };
let reservoirOptions: Promise<ReservoirOption[]> | null = null;
// The watchlist comes from the reservoir levels API; loaded only when the settings open.
function loadReservoirOptions(): Promise<ReservoirOption[]> {
  // Not '@/services/climate': importing the service from here would hoist it into the main app chunk.
  reservoirOptions ??= Promise.all([import('@/services/generated-rpc-clients'), import('@/services/rpc-client')]).then(async ([{ ClimateServiceClient }, { getRpcBaseUrl }]) => {
    const client = new ClimateServiceClient(getRpcBaseUrl(), { fetch: (...args) => globalThis.fetch(...args) });
    const resp = await client.listReservoirLevels({});
    if (!resp.dataAvailable || !(resp.reservoirs ?? []).length) throw new Error('reservoir levels unavailable');
    return resp.reservoirs
      .map(({ id, name, country }) => ({ id, name, country }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }).catch((err) => { reservoirOptions = null; throw err; });
  return reservoirOptions;
}
const reservoirLabel = (r: ReservoirOption): string => `${r.name} (${r.country})`;

type WatchedSiteOption = { id: string; name: string; countryCode: string };
let watchedSiteOptions: Promise<WatchedSiteOption[]> | null = null;
// The registry is composed from the static site lists; loaded only when the settings open.
function loadWatchedSiteOptions(): Promise<WatchedSiteOption[]> {
  watchedSiteOptions ??= import('../../shared/watched-sites').then(({ composeWatchedSites }) =>
    composeWatchedSites()
      .map(({ id, name, countryCode }) => ({ id, name, countryCode }))
      .sort((a, b) => a.name.localeCompare(b.name)));
  return watchedSiteOptions;
}
const watchedSiteLabelCounts = new WeakMap<WatchedSiteOption[], Map<string, number>>();
// Several registry sites share a name and country; those labels also carry the id.
function watchedSiteLabel(site: WatchedSiteOption, options: WatchedSiteOption[]): string {
  let counts = watchedSiteLabelCounts.get(options);
  if (!counts) {
    counts = new Map();
    for (const option of options) {
      const key = `${option.name} (${option.countryCode})`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    watchedSiteLabelCounts.set(options, counts);
  }
  const label = `${site.name} (${site.countryCode})`;
  return (counts.get(label) ?? 0) > 1 ? `${label} · ${site.id}` : label;
}

export interface NotificationsSettingsHost {
  isSignedIn?: boolean;
  /**
   * Optional ISO-3166 alpha-2 country code to pre-fill into the alert-rule
   * country picker on first render of the create form. Used by the deep-dive
   * "Notify me about this country" sub-action (PR B U8 R9): the user clicks
   * the link on the Iran deep-dive → notifications settings opens with 'IR'
   * pre-checked.
   *
   * Only applies on NEW-rule create. Existing rules respect their stored
   * countries[] regardless of this parameter.
   *
   * Validation: must match /^[A-Z]{2}$/ after trim+uppercase; otherwise
   * silently dropped (defensive — the dispatcher should already normalize,
   * but this is a public entry point so we don't trust the input).
   */
  preselectCountry?: string;
}

export interface NotificationsSettingsResult {
  html: string;
  attach: (container: HTMLElement) => () => void;
}

function normalizePreselectCountry(input: string | undefined): string | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(trimmed)) return null;
  return trimmed;
}

function submitChannelOAuthForm(popup: Window, launch: ChannelOAuthLaunch): void {
  const form = popup.document.createElement('form');
  form.method = 'POST';
  form.action = launch.browserBinding.url;
  const input = popup.document.createElement('input');
  input.type = 'hidden';
  input.name = 'token';
  input.value = launch.browserBinding.token;
  form.appendChild(input);
  popup.document.body.appendChild(form);
  form.submit();
}

function appendNotificationError(rowEl: HTMLElement, message: string): void {
  rowEl.querySelector('.us-notif-error')?.remove();
  const errorEl = document.createElement('span');
  errorEl.className = 'us-notif-error';
  errorEl.setAttribute('role', 'alert');
  errorEl.textContent = message;
  rowEl.appendChild(errorEl);
}

type WebPushSettingsState = 'available' | 'denied' | 'unsupported';

const WEB_PUSH_BLOCKED_BADGE = 'Blocked';
const WEB_PUSH_UNSUPPORTED_BADGE = 'Not supported';

function browserPushBlockedMessage(): string {
  return t('components.proActivation.steps.alerts.blockedNote', {
    defaultValue:
      "Notifications are blocked in your browser. Turn them on in your browser's site settings to get alerts.",
  });
}

function needsIosAlertsInstall(): boolean {
  const version = /Version\/(\d+)(?:\.(\d+))?/.exec(navigator.userAgent);
  return isWebPushConfigured() && needsIosInstall() && version !== null
    && (Number(version[1]) > 16 || (Number(version[1]) === 16 && Number(version[2] ?? 0) >= 4));
}

function browserPushUnsupportedMessage(): string {
  if (needsIosAlertsInstall()) return t('pwaInstall.alertsHint');
  return 'This browser or in-app webview does not support web push notifications.';
}

function iosInstallLink(): string {
  return needsIosAlertsInstall()
    ? `<button type="button" class="us-notif-ch-btn" data-ios-install>${escapeHtml(t('pwaInstall.how'))}</button>`
    : '';
}

// User-Agent is long and ugly. Surface a short label only: "Chrome",
// "Firefox", "Safari", etc. Shared by the connected row and the
// connected-but-denied row so the two can't drift.
function webPushDeviceLabel(channel: NotificationChannel): string {
  const ua = channel.userAgent ?? '';
  return /Firefox\/|Chrome\/|Edge\/|Safari\//.exec(ua)?.[0]?.replace('/', '') ?? 'This device';
}

async function readWebPushSettingsState(): Promise<WebPushSettingsState> {
  if (needsIosInstall()) return 'unsupported';
  try {
    const { getPushPermission, isWebPushSupported } = await import('@/services/push-notifications');
    if (!isWebPushSupported()) return 'unsupported';
    return getPushPermission() === 'denied' ? 'denied' : 'available';
  } catch {
    return 'unsupported';
  }
}

// Single writer for the two runtime web-push transitions, so the imperative
// path can't drift from the equivalent template branches in renderChannelRow.
function applyWebPushRowState(
  rowEl: HTMLElement,
  state: 'denied' | 'unsupported',
  message: string,
  badgeClass: string,
  badgeLabel: string,
): void {
  rowEl.dataset.webPushState = state;
  rowEl.querySelector('.us-notif-error')?.remove();
  const sub = rowEl.querySelector<HTMLElement>('.us-notif-ch-sub:not([data-delivery-disabled])');
  if (sub) {
    // Role FIRST: a live region that is created already-populated has no
    // content change for assistive tech to announce.
    if (state === 'denied') sub.setAttribute('role', 'status');
    else sub.removeAttribute('role');
    sub.classList.add('us-notif-ch-sub-wrap');
    sub.textContent = message;
  }
  const actions = rowEl.querySelector<HTMLElement>('.us-notif-ch-actions');
  if (actions) {
    const badge = document.createElement('span');
    badge.className = badgeClass;
    badge.textContent = badgeLabel;
    // Preserve Remove: a channel registered on this account stays removable
    // even once this browser can no longer subscribe.
    const remove = actions.querySelector('.us-notif-disconnect');
    actions.replaceChildren(badge);
    if (remove) actions.appendChild(remove);
  }
}

function showWebPushBlockedState(rowEl: HTMLElement): void {
  applyWebPushRowState(
    rowEl,
    'denied',
    browserPushBlockedMessage(),
    'us-notif-ch-badge us-notif-ch-badge-blocked',
    WEB_PUSH_BLOCKED_BADGE,
  );
}

function showWebPushUnsupportedState(rowEl: HTMLElement): void {
  applyWebPushRowState(
    rowEl,
    'unsupported',
    browserPushUnsupportedMessage(),
    'us-notif-ch-badge',
    WEB_PUSH_UNSUPPORTED_BADGE,
  );
  if (needsIosAlertsInstall()) {
    rowEl.querySelector('.us-notif-ch-badge')?.remove();
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'us-notif-ch-btn';
    button.dataset.iosInstall = '';
    button.textContent = t('pwaInstall.how');
    rowEl.querySelector('.us-notif-ch-actions')?.append(button);
  }
}

function getTelegramBotUsername(): string {
  try {
    return import.meta.env.VITE_TELEGRAM_BOT_USERNAME || 'WorldMonitorBot';
  } catch {
    return 'WorldMonitorBot';
  }
}

/**
 * Settings → Notifications: channel and alert-rule controls for signed-in
 * users. Free accounts get the free alert ladder (#4273) — critical-only
 * alerts for up to 3 countries over browser push and email — with every paid
 * rung rendered locked behind an upgrade CTA; paid accounts keep the full
 * surface. Signed-out users get a sign-in prompt. The panel re-renders in
 * place when the entitlement snapshot flips (upgrade mid-session unlocks
 * live). `attach` wires the rendered markup and returns its cleanup function.
 */
export function renderNotificationsSettings(host: NotificationsSettingsHost): NotificationsSettingsResult {
  const signedIn = !!host.isSignedIn;
  // The account this markup is rendered for. The abort-time flush below
  // re-reads form state from this DOM and would otherwise send it under
  // whatever Clerk session is current when the panel tears down — and a
  // direct A -> B multi-session switch re-renders the host, aborting this
  // panel while its DOM still holds A's values (Strix review, CWE-488).
  const renderedUserId = getCurrentClerkUser()?.id ?? null;
  const isPro = signedIn && hasTier(1);
  // The ladder the panel clamps to (#4273). Mirrors the server's resolver: a
  // missing entitlement resolves to the free ladder. `null` state alone is
  // ambiguous, though — a free account, or a paid one whose snapshot is still
  // hydrating — and clamping during that window would let an early autosave
  // narrow a paid account's stored scope to the free cap with nothing left to
  // restore from. While verification is 'pending' or 'unavailable' (the
  // snapshot never arrived: auth timeout, blocked socket, query error), hold
  // the loading state; attach below re-renders once a snapshot settles it.
  // Rendering the free ladder for 'unavailable' let a paid account's next
  // autosave persist the free clamp (disabled rule, stripped channels, three
  // countries), which is valid for a paid account and so was accepted.
  const verificationStatus = signedIn ? getEntitlementVerificationStatus() : 'idle';
  const entitlementsUnavailable = verificationStatus === 'unavailable';
  const entitlementsPending = signedIn && (verificationStatus === 'pending' || entitlementsUnavailable);
  const entState = signedIn ? getEntitlementState() : null;
  const trialEndsAt = typeof entState?.digestTrialEndsAt === 'number' ? entState.digestTrialEndsAt : null;
  const activeDigestTrial = !isPro && trialEndsAt !== null && Date.now() < trialEndsAt;
  const effectiveFeatures = entState?.features
    ? (!isPro && trialEndsAt !== null && Date.now() >= trialEndsAt
        ? { ...entState.features, alertDigestModes: undefined, aiDigestAccess: false, allowUnscopedDigest: false }
        : entState.features)
    : null;
  const caps = resolveAlertCapabilities(effectiveFeatures);
  const preselectCountry = normalizePreselectCountry(host.preselectCountry);

  let html = '';
  if (signedIn) {
    html += `<div class="wm-pref-group-content wm-notif-tab-content">`;
    if (!isPro && !entitlementsPending) {
      html += `<div class="us-notif-ladder-banner">`;
      html += `<div class="us-notif-ladder-banner-text">${activeDigestTrial
        ? `7-day Pro digest trial active: daily AI digest is unlocked alongside critical alerts for up to ${caps.maxCountries} countries.${entState?.digestTrialPausedRealtime === true ? ' Your real-time alerts are paused while the trial digest runs and switch back on when it ends.' : ''} Upgrade to keep digests after the trial and unlock Slack, Discord, Telegram, Teams, webhooks, all sensitivities and worldwide scope.`
        : `Free plan: critical alerts for up to ${caps.maxCountries} countries over browser push and email. Pro unlocks Slack, Discord, Telegram, Teams and webhooks, all sensitivities, digests and worldwide scope.`}</div>`;
      html += `<button type="button" class="panel-locked-cta us-notif-ladder-cta" data-ladder-upgrade>Upgrade</button>`;
      html += `</div>`;
      if (!activeDigestTrial && trialEndsAt === null && DIGEST_CRON_ENABLED) {
        html += `<div class="us-notif-trial-banner" id="usNotifDigestTrialBanner" style="display:none">`;
        html += `<div class="us-notif-trial-banner-copy">`;
        html += `<div class="us-notif-trial-banner-text">Try daily Pro AI briefs free for 7 days — emailed every morning, no card required, stops automatically.</div>`;
        html += `<div class="us-notif-trial-status" id="usNotifDigestTrialStatus" aria-live="polite"></div>`;
        html += `</div>`;
        html += `<button type="button" class="us-notif-trial-cta" id="usNotifStartDigestTrialBtn" data-settings-start-trial data-umami-event="settings-start-digest-trial">Start 7-day free trial</button>`;
        html += `</div>`;
      }
    }
    html += `<div class="us-notif-loading" id="usNotifLoading">${entitlementsUnavailable
      ? 'Could not confirm your plan. Notification settings will load once it is confirmed.'
      : 'Loading...'}</div>`;
    html += `<div class="us-notif-content" id="usNotifContent" style="display:none"></div>`;
    html += `</div>`;
  } else {
    html += `<div class="wm-pref-group-content wm-notif-tab-content panel-locked-state settings-access-gate">`;
    html += `<h3>Intelligence alerts</h3>`;
    html += `<p class="panel-locked-desc">Get alerts in Telegram, Slack, Discord or email. Choose your sensitivity, quiet hours and digest schedule.</p>`;
    html += `<p class="panel-locked-desc">Sign in to configure notifications. Free accounts get critical alerts for up to 3 countries over browser push and email.</p>`;
    html += `<button type="button" class="panel-locked-cta" id="usNotifUpgradeBtn">Sign In</button>`;
    html += `</div>`;
  }

  return {
    html,
    attach(container: HTMLElement): () => void {
      const ac = new AbortController();
      const { signal } = ac;
      const release = (): void => {
        dismissSecretCopyFallback(NOTIFICATION_SECRET_COPY_OWNER);
        ac.abort();
      };
      // Set by renderNotifContent, read by afterRuleSave (#4273). Declared here so
      // a synchronous first content render can never hit its TDZ. Stays true
      // until the conversion's digest write SUCCEEDS, so a failed rule save or
      // digest write leaves it for a later rule save to retry; the in-flight
      // flag keeps concurrent rule saves from double-sending the conversion.
      let secretCopyGeneration = 0;
      let legacyDigestPending = false;
      let legacyDigestConversionInFlight = false;
      const inFlightSaves = new Set<Promise<unknown>>();
      let flushPendingDigestSaveBeforeTrial: (() => Promise<void>) | null = null;
      // Channels whose connect save has not been stored yet (#10976).
      const pendingConnects = new Set<ChannelType>();

      if (!signedIn) {
        const upgradeBtn = container.querySelector<HTMLButtonElement>('#usNotifUpgradeBtn');
        if (upgradeBtn) {
          upgradeBtn.addEventListener('click', () => {
            import('@/services/clerk').then(m => m.openSignIn()).catch(() => {
              void openExternalUrl(`${WEB_APP_ORIGIN}/pro`);
            });
          }, { signal });
        }
        return release;
      }

      // #4273: the snapshot is still hydrating, so which ladder to render is
      // not yet known (see the render-time comment above). Keep the loading
      // state on screen and rebuild once verification settles, through the
      // same replacement mechanism as the entitlement flip below.
      if (entitlementsPending) {
        let replacementCleanup: (() => void) | null = null;
        // onEntitlementVerificationChange replays the current status
        // synchronously on subscribe — same let-handle pattern as
        // onEntitlementFlip below, for the same TDZ reason.
        let offVerification: (() => void) | null = null;
        const onVerificationSettled = (status: EntitlementVerificationStatus): void => {
          // Re-render on any change from the status this render was built
          // against: pending -> unavailable swaps in the notice, either ->
          // ready renders the resolved ladder. The synchronous replay of the
          // same status is a no-op, so 'unavailable' cannot loop.
          if (status === verificationStatus || replacementCleanup !== null || signal.aborted) return;
          offVerification?.();
          release();
          const next = renderNotificationsSettings(host);
          setTrustedHtml(container, trustedHtml(next.html, 'entitlement verification settled re-render (#4273)'));
          replacementCleanup = next.attach(container);
        };
        offVerification = onEntitlementVerificationChange(onVerificationSettled);
        if (signal.aborted) {
          offVerification();
        } else {
          signal.addEventListener('abort', offVerification);
        }
        return () => {
          release();
          if (replacementCleanup) replacementCleanup();
        };
      }

      // #4273 live unlock: when the entitlement snapshot flips the paid-ness
      // this panel was rendered against (checkout completes mid-session, or a
      // paid snapshot hydrates after a free first paint), tear this render
      // down and rebuild against the new ladder. The returned cleanup
      // delegates to the replacement's, so the host's single cleanup handle
      // stays valid across any number of flips.
      let replacementCleanup: (() => void) | null = null;
      // onEntitlementChange replays the current snapshot synchronously on
      // subscribe, so this handler can run before the subscription returns
      // (panel rendered against one paid-ness, snapshot flipped before a
      // deferred attach). Keep the unsubscribe handle in a `let` the handler
      // reads optionally, and settle the subscription up after it returns —
      // a `const` self-reference would throw a ReferenceError in that replay.
      let offEntitlement: (() => void) | null = null;
      const rerenderOnCapabilityChange = (reason: string): void => {
        if (replacementCleanup !== null || signal.aborted) return;
        offEntitlement?.();
        release();
        const next = renderNotificationsSettings(host);
        setTrustedHtml(container, trustedHtml(next.html, reason));
        replacementCleanup = next.attach(container);
      };
      const onEntitlementFlip = (): void => {
        if (replacementCleanup !== null || signal.aborted) return;
        const nextIsPro = signedIn && hasTier(1);
        const nextState = signedIn ? getEntitlementState() : null;
        const nextTrialEndsAt = typeof nextState?.digestTrialEndsAt === 'number' ? nextState.digestTrialEndsAt : null;
        const nextActiveTrial = !nextIsPro && nextTrialEndsAt !== null && Date.now() < nextTrialEndsAt;
        if (nextIsPro === isPro && nextActiveTrial === activeDigestTrial) return;
        rerenderOnCapabilityChange('entitlement flip re-render (#4273)');
      };
      offEntitlement = onEntitlementChange(onEntitlementFlip);
      if (signal.aborted) {
        // The synchronous replay already flipped and replaced this attach:
        // the abort event fired before a listener could be added, so
        // unsubscribe directly.
        offEntitlement();
      } else {
        signal.addEventListener('abort', offEntitlement);
      }

      // Live open-tab expiry: Convex queries do not re-emit when wall-clock time
      // crosses digestTrialEndsAt, so schedule a bounded timer to lock the UI
      // immediately when an active trial expires while the settings tab stays open.
      if (activeDigestTrial && trialEndsAt !== null && !signal.aborted) {
        const remainingMs = Math.max(0, trialEndsAt - Date.now());
        if (remainingMs <= 2_147_483_647) {
          const trialExpiryTimer = setTimeout(() => {
            rerenderOnCapabilityChange('digest trial expiry re-render (#11548)');
          }, remainingMs);
          signal.addEventListener('abort', () => clearTimeout(trialExpiryTimer));
        }
      }

      // Every locked rung routes here — the per-rung CTA is the upsell.
      container.addEventListener('click', (e) => {
        if (!closestEventTarget(e.target, '[data-ladder-upgrade]')) return;
        import('@/services/upgrade-flow').then(m => m.openUpgradePlans()).catch(() => {
          void openExternalUrl(`${WEB_APP_ORIGIN}/pro`);
        });
      }, { signal });

      // Free non-trial accounts: offer the 7-day Pro digest trial in Settings
      // only when eligible and not in the lifecycle holdout cohort.
      const trialBanner = container.querySelector<HTMLElement>('#usNotifDigestTrialBanner');
      const trialBtn = container.querySelector<HTMLButtonElement>('#usNotifStartDigestTrialBtn');
      const trialStatusEl = container.querySelector<HTMLElement>('#usNotifDigestTrialStatus');
      if (
        trialBanner &&
        trialBtn &&
        trialStatusEl &&
        renderedUserId &&
        !isPro &&
        !activeDigestTrial &&
        trialEndsAt === null &&
        DIGEST_CRON_ENABLED
      ) {
        void import('@/services/signup-lifecycle')
          .then(async (lifecycle) => {
            const eligible = await lifecycle.canOfferSettingsDigestTrial(renderedUserId);
            if (!eligible || signal.aborted || getCurrentClerkUser()?.id !== renderedUserId) return;
            trialBanner.style.display = '';
            let inFlight = false;
            trialBtn.addEventListener('click', async () => {
              if (inFlight || trialBtn.disabled || signal.aborted) return;
              if (getCurrentClerkUser()?.id !== renderedUserId) return;
              inFlight = true;
              trialBtn.disabled = true;
              trialBtn.textContent = 'Starting trial...';
              trialStatusEl.className = 'us-notif-trial-status';
              trialStatusEl.textContent = '';
              try {
                // Flush any debounced digest/timezone edit before starting the trial so
                // an abort-time flush from the entitlement re-render cannot overwrite
                // the trial's daily mode with stale realtime form state.
                await flushPendingDigestSaveBeforeTrial?.();
                if (signal.aborted || getCurrentClerkUser()?.id !== renderedUserId) return;
                const res = await lifecycle.startDigestTrialForUser(renderedUserId, 'settings');
                if (signal.aborted || getCurrentClerkUser()?.id !== renderedUserId) return;
                if (res.ok) {
                  trialBtn.textContent = '7-day trial active';
                  trialStatusEl.className = 'us-notif-trial-status us-notif-trial-status--ok';
                  const expiry = new Intl.DateTimeFormat('en-US', {
                    month: 'short',
                    day: 'numeric',
                    year: 'numeric',
                  }).format(new Date(res.endsAt));
                  trialStatusEl.textContent = res.pausedRealtimeAlerts
                    ? `Trial active through ${expiry}. Daily digests are enabled and real-time alerts are paused until it ends.`
                    : `Trial active through ${expiry}. Your first daily Pro brief will arrive to your verified account email.`;
                } else {
                  trialStatusEl.className = 'us-notif-trial-status us-notif-trial-status--error';
                  trialStatusEl.textContent = res.message;
                  if (res.terminal) {
                    trialBtn.textContent = 'Trial unavailable';
                    trialBtn.disabled = true;
                  } else {
                    trialBtn.textContent = 'Start 7-day free trial';
                    trialBtn.disabled = false;
                  }
                }
              } catch {
                if (signal.aborted) return;
                trialStatusEl.className = 'us-notif-trial-status us-notif-trial-status--error';
                trialStatusEl.textContent = 'Could not start the digest trial right now. Please try again.';
                trialBtn.textContent = 'Start 7-day free trial';
                trialBtn.disabled = false;
              } finally {
                inFlight = false;
              }
            }, { signal });
          })
          .catch(() => {
            // Fail closed: keep banner hidden.
          });
      }

      let notifPollInterval: ReturnType<typeof setInterval> | null = null;

      function clearNotifPoll(): void {
        if (notifPollInterval !== null) {
          clearInterval(notifPollInterval);
          notifPollInterval = null;
        }
      }

      signal.addEventListener('abort', clearNotifPoll);

      function channelIcon(type: ChannelType): string {
        if (type === 'telegram') return `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M11.944 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 0 1 .171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z"/></svg>`;
        if (type === 'email') return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/></svg>`;
        if (type === 'web_push') return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>`;
        if (type === 'teams') return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>`;
        if (type === 'notion') return `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M4.459 4.208c.746.606 1.026.56 2.428.466l13.215-.793c.28 0 .047-.28-.046-.326L17.86 1.968c-.42-.326-.981-.7-2.055-.607L3.01 2.295c-.466.046-.56.28-.374.466zm.793 3.08v13.904c0 .747.373 1.027 1.214.98l14.523-.84c.841-.046.935-.56.935-1.167V6.354c0-.606-.233-.933-.748-.887l-15.177.887c-.56.047-.747.327-.747.933zm14.337.745c.093.42 0 .84-.42.888l-.7.14v10.264c-.608.327-1.168.514-1.635.514-.748 0-.935-.234-1.495-.933l-4.577-7.186v6.952L12.21 19s0 .84-1.168.84l-3.222.186c-.093-.186 0-.653.327-.746l.84-.233V9.854L7.822 9.76c-.094-.42.14-1.026.793-1.073l3.456-.233 4.764 7.279v-6.44l-1.215-.139c-.093-.514.28-.887.747-.933zM1.936 1.035l13.31-.98c1.634-.14 2.055-.047 3.082.7l4.249 2.986c.7.513.934.653.934 1.213v16.378c0 1.026-.373 1.634-1.68 1.726l-15.458.934c-.98.047-1.448-.093-1.962-.747l-3.129-4.06c-.56-.747-.793-1.306-.793-1.96V2.667c0-.839.374-1.54 1.447-1.632z"/></svg>`;
        if (type === 'webhook') return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>`;
        if (type === 'discord') return `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M20.317 4.37a19.791 19.791 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028 14.09 14.09 0 0 0 1.226-1.994.076.076 0 0 0-.041-.106 13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128 10.2 10.2 0 0 0 .372-.292.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.299 12.299 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.839 19.839 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.03zM8.02 15.33c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.956 2.418-2.157 2.418zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.946 2.418-2.157 2.418z"/></svg>`;
        return `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M5.042 15.165a2.528 2.528 0 0 1-2.52 2.523A2.528 2.528 0 0 1 0 15.165a2.527 2.527 0 0 1 2.522-2.52h2.52v2.52zm1.271 0a2.527 2.527 0 0 1 2.521-2.52 2.527 2.527 0 0 1 2.521 2.52v6.313A2.528 2.528 0 0 1 8.834 24a2.528 2.528 0 0 1-2.521-2.522v-6.313zM8.834 5.042a2.528 2.528 0 0 1-2.521-2.52A2.528 2.528 0 0 1 8.834 0a2.528 2.528 0 0 1 2.521 2.522v2.52H8.834zm0 1.271a2.528 2.528 0 0 1 2.521 2.521 2.528 2.528 0 0 1-2.521 2.521H2.522A2.528 2.528 0 0 1 0 8.834a2.528 2.528 0 0 1 2.522-2.521h6.312zm10.122 2.521a2.528 2.528 0 0 1 2.522-2.521A2.528 2.528 0 0 1 24 8.834a2.528 2.528 0 0 1-2.522 2.521h-2.522V8.834zm-1.268 0a2.528 2.528 0 0 1-2.523 2.521 2.527 2.527 0 0 1-2.52-2.521V2.522A2.527 2.527 0 0 1 15.165 0a2.528 2.528 0 0 1 2.523 2.522v6.312zm-2.523 10.122a2.528 2.528 0 0 1 2.523 2.522A2.528 2.528 0 0 1 15.165 24a2.527 2.527 0 0 1-2.52-2.522v-2.522h2.52zm0-1.268a2.527 2.527 0 0 1-2.52-2.523 2.526 2.526 0 0 1 2.52-2.52h6.313A2.527 2.527 0 0 1 24 15.165a2.528 2.528 0 0 1-2.522 2.523h-6.313z"/></svg>`;
      }

      const CHANNEL_LABELS: Record<ChannelType, string> = { telegram: 'Telegram', email: 'Email', slack: 'Slack', discord: 'Discord', teams: 'Microsoft Teams', notion: 'Notion', webhook: 'Webhook', web_push: 'Browser Push' };

      function renderChannelRow(
        channel: NotificationChannel | null,
        type: ChannelType,
        webPushState: WebPushSettingsState,
      ): string {
        const icon = channelIcon(type);
        const name = CHANNEL_LABELS[type];
        const disabledNotice = channel?.deliveryFailure?.disabledAt !== undefined && !channel.verified
          ? '<div class="us-notif-ch-sub us-notif-ch-sub-wrap us-notif-ch-sub-warn" data-delivery-disabled role="status">Disabled after repeated delivery failures</div>'
          : '';
        // #4273: a channel type outside the plan's ladder renders locked
        // behind the upgrade CTA instead of a Connect button. A row that is
        // already connected (written while the account was paid) keeps its
        // connected presentation below so it can be removed — and resumes on
        // upgrade — but the server clamps its delivery meanwhile.
        const locked = !caps.channels.has(type);
        if (locked && !channel?.verified) {
          return `<div class="us-notif-ch-row us-notif-ch-locked" data-channel-type="${type}">
            <div class="us-notif-ch-icon">${icon}</div>
            <div class="us-notif-ch-body">
              <div class="us-notif-ch-name">${name}</div>${disabledNotice}
              <div class="us-notif-ch-sub">Available on Pro</div>
            </div>
            <div class="us-notif-ch-actions">
              <button type="button" class="us-notif-ch-btn us-notif-ladder-chip" data-ladder-upgrade>Upgrade</button>
            </div>
          </div>`;
        }

        if (type === 'web_push' && webPushState === 'denied') {
          // Push permission is per-BROWSER; the web_push channel record is
          // per-ACCOUNT (convex keys it by userId + channelType and transfers
          // it across devices). So a denial here says nothing about whether the
          // account is receiving push — it may be live on another device.
          //
          // A connected account therefore keeps the connected presentation, and
          // critically keeps `us-notif-ch-on`: getCurrentAlertRuleFormState()
          // derives the persisted `channels` array from that class, so dropping
          // it would silently delete web_push from the alert rule on the next
          // autosave (sensitivity, quiet hours, country picker, connecting any
          // other channel...) with no way to re-add it while denied.
          if (channel?.verified) {
            return `<div class="us-notif-ch-row us-notif-ch-on" data-channel-type="web_push" data-web-push-state="denied">
              <div class="us-notif-ch-icon">${icon}</div>
              <div class="us-notif-ch-body">
                <div class="us-notif-ch-name">${name}</div>${disabledNotice}
                <div class="us-notif-ch-sub">${escapeHtml(webPushDeviceLabel(channel))}</div>
                <div class="us-notif-ch-sub us-notif-ch-sub-wrap us-notif-ch-sub-warn" role="status">${escapeHtml(browserPushBlockedMessage())}</div>
              </div>
              <div class="us-notif-ch-actions">
                <span class="us-notif-ch-badge">Connected</span>
                <button type="button" class="us-notif-ch-btn us-notif-disconnect" data-channel="web_push">Remove</button>
              </div>
            </div>`;
          }
          return `<div class="us-notif-ch-row" data-channel-type="web_push" data-web-push-state="denied">
            <div class="us-notif-ch-icon">${icon}</div>
            <div class="us-notif-ch-body">
              <div class="us-notif-ch-name">${name}</div>${disabledNotice}
              <div class="us-notif-ch-sub us-notif-ch-sub-wrap" role="status">${escapeHtml(browserPushBlockedMessage())}</div>
            </div>
            <div class="us-notif-ch-actions">
              <span class="us-notif-ch-badge us-notif-ch-badge-blocked">${WEB_PUSH_BLOCKED_BADGE}</span>
            </div>
          </div>`;
        }

        if (channel?.verified) {
          let sub: string;
          let manageLink = '';
          let installHint = '';
          if (type === 'telegram') {
            sub = `@${escapeHtml(channel.chatId ?? 'connected')}`;
          } else if (type === 'email') {
            sub = escapeHtml(channel.email ?? 'connected');
          } else if (type === 'discord') {
            sub = 'Connected';
          } else if (type === 'teams') {
            sub = 'Workflows webhook';
            manageLink = `<button type="button" class="us-notif-ch-btn" id="usTeamsTest">Send test</button>`;
          } else if (type === 'notion') {
            const ws = channel.notionWorkspaceName ? escapeHtml(channel.notionWorkspaceName) : 'Connected';
            if (channel.notionTargetId) {
              const targetLabel = escapeHtml(channel.notionTargetTitle ?? 'Selected page');
              const modeLabel = channel.notionWriteMode === 'update_latest_brief'
                ? 'Update latest brief'
                : 'New page';
              sub = `${ws} · ${targetLabel} · ${modeLabel}`;
              manageLink = `<button type="button" class="us-notif-ch-btn" id="usNotionConfigure">Configure</button><button type="button" class="us-notif-ch-btn" id="usNotionTest">Send test</button>`;
            } else {
              sub = `${ws} · <span class="us-notif-ch-sub-warn">Choose a destination page or database</span>`;
              manageLink = `<button type="button" class="us-notif-ch-btn us-notif-ch-btn-primary" id="usNotionConfigure">Choose destination</button>`;
            }
          } else if (type === 'webhook') {
            const label = channel.webhookLabel ? escapeHtml(channel.webhookLabel) : 'Connected';
            sub = channel.webhookSigned
              ? `${label} · Signed`
              : `${label} · <span class="us-notif-ch-sub-warn" title="Remove this webhook and add it again to get a signing secret.">Unsigned, re-add to sign</span>`;
          } else if (type === 'web_push') {
            sub = escapeHtml(webPushDeviceLabel(channel));
            if (needsIosInstall()) {
              installHint = `<div class="us-notif-ch-sub us-notif-ch-sub-wrap">${escapeHtml(browserPushUnsupportedMessage())}</div>`;
              manageLink = iosInstallLink();
            }
          } else {
            const rawCh = channel.slackChannelName ?? '';
            const ch = rawCh ? `#${escapeHtml(rawCh.startsWith('#') ? rawCh.slice(1) : rawCh)}` : 'connected';
            const team = channel.slackTeamName ? ` · ${escapeHtml(channel.slackTeamName)}` : '';
            sub = ch + team;
            if (channel.slackConfigurationUrl) {
              manageLink = `<a href="${escapeHtml(channel.slackConfigurationUrl)}" target="_blank" rel="noopener noreferrer" class="us-notif-manage-link">Manage</a>`;
            }
          }
          if (locked) {
            // "Send test" drives the Teams path the edge denies on this plan
            // (#4273), so drop it; Remove stays — a downgraded account can
            // always disconnect a legacy paid channel.
            manageLink = '';
            installHint += `<div class="us-notif-ch-sub us-notif-ch-sub-wrap us-notif-ch-sub-warn">Delivery paused on your plan — upgrade to resume.</div>`;
          }
          return `<div class="us-notif-ch-row us-notif-ch-on" data-channel-type="${type}">
            <div class="us-notif-ch-icon">${icon}</div>
            <div class="us-notif-ch-body">
              <div class="us-notif-ch-name">${name}</div>${disabledNotice}
              <div class="us-notif-ch-sub">${sub}</div>
              ${installHint}
            </div>
            <div class="us-notif-ch-actions">
              <span class="us-notif-ch-badge">Connected</span>
              ${manageLink}
              <button type="button" class="us-notif-ch-btn us-notif-disconnect" data-channel="${type}">Remove</button>
            </div>
          </div>`;
        }

        if (type === 'telegram') {
          return `<div class="us-notif-ch-row" data-channel-type="telegram">
            <div class="us-notif-ch-icon">${icon}</div>
            <div class="us-notif-ch-body">
              <div class="us-notif-ch-name">${name}</div>${disabledNotice}
              <div class="us-notif-ch-sub">Not connected</div>
            </div>
            <div class="us-notif-ch-actions">
              <button type="button" class="us-notif-ch-btn us-notif-ch-btn-primary us-notif-telegram-connect" id="usConnectTelegram">Connect</button>
            </div>
          </div>`;
        }

        if (type === 'email') {
          return `<div class="us-notif-ch-row" data-channel-type="email">
            <div class="us-notif-ch-icon">${icon}</div>
            <div class="us-notif-ch-body">
              <div class="us-notif-ch-name">${name}</div>${disabledNotice}
              <div class="us-notif-ch-sub">Use your account email</div>
            </div>
            <div class="us-notif-ch-actions">
              <button type="button" class="us-notif-ch-btn us-notif-ch-btn-primary us-notif-email-connect" id="usConnectEmail">Link</button>
            </div>
          </div>`;
        }

        if (type === 'slack') {
          return `<div class="us-notif-ch-row" data-channel-type="slack">
            <div class="us-notif-ch-icon">${icon}</div>
            <div class="us-notif-ch-body">
              <div class="us-notif-ch-name">${name}</div>${disabledNotice}
              <div class="us-notif-ch-sub">Not connected</div>
            </div>
            <div class="us-notif-ch-actions">
              <button type="button" class="us-notif-slack-oauth" id="usConnectSlack">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" style="margin-right:5px;vertical-align:-1px"><path d="M5.042 15.165a2.528 2.528 0 0 1-2.52 2.523A2.528 2.528 0 0 1 0 15.165a2.527 2.527 0 0 1 2.522-2.52h2.52v2.52zm1.271 0a2.527 2.527 0 0 1 2.521-2.52 2.527 2.527 0 0 1 2.521 2.52v6.313A2.528 2.528 0 0 1 8.834 24a2.528 2.528 0 0 1-2.521-2.522v-6.313zM8.834 5.042a2.528 2.528 0 0 1-2.521-2.52A2.528 2.528 0 0 1 8.834 0a2.528 2.528 0 0 1 2.521 2.522v2.52H8.834zm0 1.271a2.528 2.528 0 0 1 2.521 2.521 2.528 2.528 0 0 1-2.521 2.521H2.522A2.528 2.528 0 0 1 0 8.834a2.528 2.528 0 0 1 2.522-2.521h6.312zm10.122 2.521a2.528 2.528 0 0 1 2.522-2.521A2.528 2.528 0 0 1 24 8.834a2.528 2.528 0 0 1-2.522 2.521h-2.522V8.834zm-1.268 0a2.528 2.528 0 0 1-2.523 2.521 2.527 2.527 0 0 1-2.52-2.521V2.522A2.527 2.527 0 0 1 15.165 0a2.528 2.528 0 0 1 2.523 2.522v6.312zm-2.523 10.122a2.528 2.528 0 0 1 2.523 2.522A2.528 2.528 0 0 1 15.165 24a2.527 2.527 0 0 1-2.52-2.522v-2.522h2.52zm0-1.268a2.527 2.527 0 0 1-2.52-2.523 2.526 2.526 0 0 1 2.52-2.52h6.313A2.527 2.527 0 0 1 24 15.165a2.528 2.528 0 0 1-2.522 2.523h-6.313z"/></svg>
                Add to Slack
              </button>
            </div>
          </div>`;
        }

        if (type === 'discord') {
          return `<div class="us-notif-ch-row" data-channel-type="discord">
            <div class="us-notif-ch-icon">${icon}</div>
            <div class="us-notif-ch-body">
              <div class="us-notif-ch-name">${name}</div>${disabledNotice}
              <div class="us-notif-ch-sub">Not connected</div>
            </div>
            <div class="us-notif-ch-actions">
              <button type="button" class="us-notif-discord-oauth" id="usConnectDiscord">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" style="margin-right:5px;vertical-align:-1px"><path d="M20.317 4.37a19.791 19.791 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028 14.09 14.09 0 0 0 1.226-1.994.076.076 0 0 0-.041-.106 13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128 10.2 10.2 0 0 0 .372-.292.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.299 12.299 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.839 19.839 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.03zM8.02 15.33c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.956 2.418-2.157 2.418zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.946 2.418-2.157 2.418z"/></svg>
                Connect Discord
              </button>
            </div>
          </div>`;
        }

        if (type === 'teams') {
          return `<div class="us-notif-ch-row" data-channel-type="teams">
            <div class="us-notif-ch-icon">${icon}</div>
            <div class="us-notif-ch-body">
              <div class="us-notif-ch-name">${name}</div>${disabledNotice}
              <div class="us-notif-ch-sub">Post alert cards to a channel through a Workflows webhook</div>
            </div>
            <div class="us-notif-ch-actions">
              <button type="button" class="us-notif-ch-btn us-notif-ch-btn-primary" id="usConnectTeams">Add URL</button>
            </div>
          </div>`;
        }

        if (type === 'notion') {
          return `<div class="us-notif-ch-row" data-channel-type="notion">
            <div class="us-notif-ch-icon">${icon}</div>
            <div class="us-notif-ch-body">
              <div class="us-notif-ch-name">${name}</div>${disabledNotice}
              <div class="us-notif-ch-sub">Create or update brief pages in your Notion workspace</div>
            </div>
            <div class="us-notif-ch-actions">
              <button type="button" class="us-notif-notion-oauth" id="usConnectNotion">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" style="margin-right:5px;vertical-align:-1px"><path d="M4.459 4.208c.746.606 1.026.56 2.428.466l13.215-.793c.28 0 .047-.28-.046-.326L17.86 1.968c-.42-.326-.981-.7-2.055-.607L3.01 2.295c-.466.046-.56.28-.374.466zm.793 3.08v13.904c0 .747.373 1.027 1.214.98l14.523-.84c.841-.046.935-.56.935-1.167V6.354c0-.606-.233-.933-.748-.887l-15.177.887c-.56.047-.747.327-.747.933zm14.337.745c.093.42 0 .84-.42.888l-.7.14v10.264c-.608.327-1.168.514-1.635.514-.748 0-.935-.234-1.495-.933l-4.577-7.186v6.952L12.21 19s0 .84-1.168.84l-3.222.186c-.093-.186 0-.653.327-.746l.84-.233V9.854L7.822 9.76c-.094-.42.14-1.026.793-1.073l3.456-.233 4.764 7.279v-6.44l-1.215-.139c-.093-.514.28-.887.747-.933zM1.936 1.035l13.31-.98c1.634-.14 2.055-.047 3.082.7l4.249 2.986c.7.513.934.653.934 1.213v16.378c0 1.026-.373 1.634-1.68 1.726l-15.458.934c-.98.047-1.448-.093-1.962-.747l-3.129-4.06c-.56-.747-.793-1.306-.793-1.96V2.667c0-.839.374-1.54 1.447-1.632z"/></svg>
                Connect Notion
              </button>
            </div>
          </div>`;
        }

        if (type === 'webhook') {
          return `<div class="us-notif-ch-row" data-channel-type="webhook">
            <div class="us-notif-ch-icon">${icon}</div>
            <div class="us-notif-ch-body">
              <div class="us-notif-ch-name">${name}</div>${disabledNotice}
              <div class="us-notif-ch-sub">Send structured JSON to any HTTPS endpoint</div>
            </div>
            <div class="us-notif-ch-actions">
              <button type="button" class="us-notif-ch-btn us-notif-ch-btn-primary" id="usConnectWebhook">Add URL</button>
            </div>
          </div>`;
        }

        if (type === 'web_push') {
          if (webPushState === 'unsupported') {
            return `<div class="us-notif-ch-row" data-channel-type="web_push" data-web-push-state="unsupported">
              <div class="us-notif-ch-icon">${icon}</div>
              <div class="us-notif-ch-body">
                <div class="us-notif-ch-name">${name}</div>${disabledNotice}
                <div class="us-notif-ch-sub us-notif-ch-sub-wrap">${escapeHtml(browserPushUnsupportedMessage())}</div>
              </div>
              <div class="us-notif-ch-actions">
                ${needsIosAlertsInstall() ? '' : `<span class="us-notif-ch-badge">${WEB_PUSH_UNSUPPORTED_BADGE}</span>`}
                ${iosInstallLink()}
              </div>
            </div>`;
          }
          return `<div class="us-notif-ch-row" data-channel-type="web_push" data-web-push-state="available">
            <div class="us-notif-ch-icon">${icon}</div>
            <div class="us-notif-ch-body">
              <div class="us-notif-ch-name">${name}</div>${disabledNotice}
              <div class="us-notif-ch-sub">Native notifications on this device. Enabling here replaces any previously registered browser.</div>
            </div>
            <div class="us-notif-ch-actions">
              <button type="button" class="us-notif-ch-btn us-notif-ch-btn-primary" id="usConnectWebPush">Enable</button>
            </div>
          </div>`;
        }

        return '';
      }

      const detectedTz = Intl.DateTimeFormat().resolvedOptions().timeZone;

      function renderNotifContent(
        data: Awaited<ReturnType<typeof getChannelsData>>,
        webPushState: WebPushSettingsState,
        alertRule: AlertRule | null,
      ): string {
        const channelTypes: ChannelType[] = ['telegram', 'email', 'slack', 'discord', 'teams', 'notion', 'webhook', 'web_push'];
        const sensitivity = alertRule?.sensitivity ?? 'all';
        legacyDigestPending = DIGEST_CRON_ENABLED && !caps.digestModes.has('daily')
          && alertRule !== null && (alertRule.digestMode ?? 'realtime') !== 'realtime';

        let html = '<div class="ai-flow-section-label">Channels</div>';
        for (const type of channelTypes) {
          const channel = data.channels.find(c => c.channelType === type) ?? null;
          html += renderChannelRow(channel, type, webPushState);
        }

        const qhEnabled = alertRule?.quietHoursEnabled ?? false;
        const qhStart = alertRule?.quietHoursStart ?? 22;
        const qhEnd = alertRule?.quietHoursEnd ?? 7;
        const qhOverride = alertRule?.quietHoursOverride ?? 'critical_only';

        const digestMode = alertRule?.digestMode ?? 'realtime';
        const digestHour = alertRule?.digestHour ?? 8;
        const aiDigestEnabled = alertRule?.aiDigestEnabled ?? true;
        const chokepointAlertsOn = alertRule?.eventTypes?.includes(CHOKEPOINT_DISRUPTION_EVENT_TYPE) ?? false;
        const chokepointScope = alertRule?.chokepoints ?? [];
        // #4273: watched-site, reservoir and finding alerts are Pro-only; free renders
        // their toggles off and disabled whatever a downgraded row stores.
        const proOnlyLock = isPro ? '' : ' disabled';
        const proOnlyMark = isPro ? '' : ' (Pro)';
        const orbitalWindowsOn = isPro && (alertRule?.eventTypes?.includes(ORBITAL_WINDOW_EVENT_TYPE) ?? false);
        const orbitalChangesOn = isPro && (alertRule?.eventTypes?.includes(ORBITAL_CHANGE_EVENT_TYPE) ?? false);
        const orbitalSites = alertRule?.orbitalSites ?? [];
        const reservoirAlertOn = isPro && (alertRule?.eventTypes?.includes(RESERVOIR_ALERT_EVENT_TYPE) ?? false);
        const findingAlertsOn = isPro && (alertRule?.eventTypes?.includes(INTELLIGENCE_FINDING_EVENT_TYPE) ?? false);
        const reservoirSettings: ReservoirAlertSettings = alertRule?.reservoirAlert ?? { reservoirs: [] };

        const hourOptions = Array.from({ length: 24 }, (_, h) => {
          const label = h === 0 ? '12 AM' : h < 12 ? `${h} AM` : h === 12 ? '12 PM' : `${h - 12} PM`;
          return `<option value="${h}"${h === qhStart ? ' selected' : ''}>${label}</option>`;
        }).join('');
        const hourOptionsEnd = Array.from({ length: 24 }, (_, h) => {
          const label = h === 0 ? '12 AM' : h < 12 ? `${h} AM` : h === 12 ? '12 PM' : `${h - 12} PM`;
          return `<option value="${h}"${h === qhEnd ? ' selected' : ''}>${label}</option>`;
        }).join('');
        const hourOptionsDigest = Array.from({ length: 24 }, (_, h) => {
          const label = h === 0 ? '12 AM' : h < 12 ? `${h} AM` : h === 12 ? '12 PM' : `${h - 12} PM`;
          return `<option value="${h}"${h === digestHour ? ' selected' : ''}>${label}</option>`;
        }).join('');

        const TZ_LIST = [
          'UTC',
          'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles',
          'America/Anchorage', 'America/Honolulu', 'America/Phoenix',
          'America/Toronto', 'America/Vancouver', 'America/Mexico_City',
          'America/Sao_Paulo', 'America/Argentina/Buenos_Aires', 'America/Bogota',
          'America/Lima', 'America/Santiago', 'America/Caracas',
          'Europe/London', 'Europe/Paris', 'Europe/Berlin', 'Europe/Madrid',
          'Europe/Rome', 'Europe/Amsterdam', 'Europe/Stockholm', 'Europe/Oslo',
          'Europe/Zurich', 'Europe/Warsaw', 'Europe/Athens', 'Europe/Bucharest',
          'Europe/Helsinki', 'Europe/Istanbul', 'Europe/Moscow', 'Europe/Kyiv',
          'Africa/Cairo', 'Africa/Nairobi', 'Africa/Lagos', 'Africa/Johannesburg',
          'Asia/Dubai', 'Asia/Karachi', 'Asia/Kolkata', 'Asia/Dhaka',
          'Asia/Bangkok', 'Asia/Singapore', 'Asia/Shanghai', 'Asia/Hong_Kong',
          'Asia/Tokyo', 'Asia/Seoul', 'Asia/Manila',
          'Australia/Sydney', 'Australia/Brisbane', 'Australia/Perth',
          'Pacific/Auckland', 'Pacific/Fiji',
        ];
        const makeTzOptions = (current: string) => {
          const list = TZ_LIST.includes(current) ? TZ_LIST : [current, ...TZ_LIST];
          return list.map(tz => `<option value="${tz}"${tz === current ? ' selected' : ''}>${tz}</option>`).join('');
        };

        // #4273 ladder clamps. Digest cadences and non-critical sensitivities
        // are paid rungs: free renders them disabled with a "(Pro)" marker and
        // an upgrade CTA, and a legacy digest-mode row presents as realtime
        // (the write path narrows it on the next save; the relay already
        // delivers it as critical-realtime).
        const dailyLocked = !caps.digestModes.has('daily');
        const twiceDailyLocked = !caps.digestModes.has('twice_daily');
        const weeklyLocked = !caps.digestModes.has('weekly');
        const digestLocked = dailyLocked;
        const sensitivityLocked = !caps.sensitivities.has('all');
        const scopeRequired = caps.requireCountryScope;

        const isRealtime = !DIGEST_CRON_ENABLED || digestLocked || digestMode === 'realtime';
        const sharedTz = isRealtime
          ? (alertRule?.quietHoursTimezone ?? alertRule?.digestTimezone ?? detectedTz)
          : (alertRule?.digestTimezone ?? alertRule?.quietHoursTimezone ?? detectedTz);

        html += `<div class="ai-flow-section-label" style="margin-top:8px">Delivery Mode</div>
          ${!DIGEST_CRON_ENABLED ? '<div class="ai-flow-toggle-desc" style="margin-bottom:4px">Digest delivery is not yet active.</div>' : ''}
          <select class="unified-settings-select" id="usDigestMode" aria-label="Delivery mode"${!DIGEST_CRON_ENABLED ? ' disabled' : ''}>
            <option value="realtime"${isRealtime ? ' selected' : ''}>Real-time (immediate)</option>
            ${DIGEST_CRON_ENABLED ? `<option value="daily"${dailyLocked ? ' disabled' : ''}${!dailyLocked && digestMode === 'daily' ? ' selected' : ''}>Daily digest${dailyLocked ? ' (Pro)' : ''}</option>
            <option value="twice_daily"${twiceDailyLocked ? ' disabled' : ''}${!twiceDailyLocked && digestMode === 'twice_daily' ? ' selected' : ''}>Twice daily${twiceDailyLocked ? ' (Pro)' : ''}</option>
            <option value="weekly"${weeklyLocked ? ' disabled' : ''}${!weeklyLocked && digestMode === 'weekly' ? ' selected' : ''}>Weekly digest${weeklyLocked ? ' (Pro)' : ''}</option>` : ''}
          </select>
          ${digestLocked && DIGEST_CRON_ENABLED ? `<div class="ai-flow-toggle-desc" style="margin-top:4px">Digest delivery is available on Pro. <button type="button" class="us-notif-ch-btn us-notif-ladder-chip" data-ladder-upgrade>Upgrade</button></div>` : ''}
          <!--
            Sensitivity lives OUTSIDE usRealtimeSection so digest-mode users can
            see and change it. The 'all' option is disabled when delivery mode is
            realtime — the (realtime, all) pair is forbidden by the server. See
            docs/archive/plans/forbid-realtime-all-events.md §2a.
          -->
          <div class="ai-flow-section-label" style="margin-top:8px">Sensitivity</div>
          <select class="unified-settings-select" id="usNotifSensitivity" aria-label="Notification sensitivity">
            <option value="all"${isRealtime || sensitivityLocked ? ' disabled' : ''}${sensitivity === 'all' && !isRealtime ? ' selected' : ''}>All events${sensitivityLocked ? ' (Pro)' : isRealtime ? ' (digest only)' : ''}</option>
            <option value="high"${isRealtime || sensitivityLocked ? ' disabled' : ''}${sensitivity === 'high' && !isRealtime ? ' selected' : ''}>High &amp; critical${sensitivityLocked ? ' (Pro)' : isRealtime ? ' (digest only)' : ''}</option>
            <option value="critical"${sensitivity === 'critical' || ((sensitivity === 'all' || sensitivity === 'high') && isRealtime) ? ' selected' : ''}>Critical only</option>
          </select>
          <div class="ai-flow-toggle-desc" id="usSensitivityHint" style="margin-top:4px;${isRealtime ? '' : 'display:none'}">${sensitivityLocked ? 'The free plan alerts on Critical events. Upgrade to Pro for High or All events. ' : 'Real-time delivery is for Critical events only. To receive High or All events, switch to a digest cadence.'}</div>
          <div id="usRealtimeSection" style="${isRealtime ? '' : 'display:none'}">
            <div class="ai-flow-section-label" style="margin-top:8px">Alert Rules</div>
            <div class="ai-flow-toggle-row">
              <div class="ai-flow-toggle-label-wrap">
                <div class="ai-flow-toggle-label">Enable notifications</div>
                <div class="ai-flow-toggle-desc">Receive alerts for events matching your filters</div>
              </div>
              <label class="ai-flow-switch">
                <input type="checkbox" id="usNotifEnabled"${alertRule?.enabled ? ' checked' : ''}>
                <span class="ai-flow-slider"></span>
              </label>
            </div>
            <div id="usNotifEnabledNote" class="us-notif-ch-sub-warn us-notif-scope-warn" role="status" hidden></div>
            <div class="ai-flow-toggle-row">
              <div class="ai-flow-toggle-label-wrap">
                <div class="ai-flow-toggle-label">Watchlist story alerts</div>
                <div class="ai-flow-toggle-desc">Alert when a high-importance story mentions a company on your market watchlist</div>
              </div>
              <label class="ai-flow-switch">
                <input type="checkbox" id="usWatchlistAlerts"${alertRule?.eventTypes?.includes(WATCHLIST_STORY_EVENT_TYPE) ? ' checked' : ''}>
                <span class="ai-flow-slider"></span>
              </label>
            </div>
            <div class="ai-flow-toggle-row">
              <div class="ai-flow-toggle-label-wrap">
                <div class="ai-flow-toggle-label">Chokepoint disruption alerts</div>
                <div class="ai-flow-toggle-desc">Alert when warnings, AIS disruption or a traffic drop push a shipping chokepoint into the red, well above its usual threat level</div>
              </div>
              <label class="ai-flow-switch">
                <input type="checkbox" id="usChokepointAlerts"${chokepointAlertsOn ? ' checked' : ''}>
                <span class="ai-flow-slider"></span>
              </label>
            </div>
            <div id="usChokepointScope"${chokepointAlertsOn ? '' : ' hidden'}>
              <div class="ai-flow-toggle-desc" style="margin-bottom:6px">Pick chokepoints, or leave none selected to cover all of them.</div>
              <div class="us-notif-country-chips">${CHOKEPOINT_REGISTRY.map((cp) => {
                const on = chokepointScope.includes(cp.id);
                return `<button type="button" class="us-notif-country-chip${on ? ' us-notif-country-chip-on' : ''}" data-chokepoint-id="${escapeHtml(cp.id)}" aria-pressed="${on}">${escapeHtml(cp.displayName)}</button>`;
              }).join('')}</div>
            </div>
            <div class="ai-flow-toggle-row">
              <div class="ai-flow-toggle-label-wrap">
                <div class="ai-flow-toggle-label">Satellite imaging windows${proOnlyMark}</div>
                <div class="ai-flow-toggle-desc">Alert when an open optical or radar satellite will image one of your watched sites within 24 hours</div>
              </div>
              <label class="ai-flow-switch">
                <input type="checkbox" id="usOrbitalWindowAlerts"${orbitalWindowsOn ? ' checked' : ''}${proOnlyLock}>
                <span class="ai-flow-slider"></span>
              </label>
            </div>
            <div class="ai-flow-toggle-row">
              <div class="ai-flow-toggle-label-wrap">
                <div class="ai-flow-toggle-label">Confirmed imagery changes${proOnlyMark}</div>
                <div class="ai-flow-toggle-desc">Alert when radar imagery of one of your watched sites changes and a later pass confirms it. Held while change detection is under review.</div>
              </div>
              <label class="ai-flow-switch">
                <input type="checkbox" id="usOrbitalChangeAlerts"${orbitalChangesOn ? ' checked' : ''}${proOnlyLock}>
                <span class="ai-flow-slider"></span>
              </label>
            </div>
            <div id="usOrbitalScope"${orbitalWindowsOn || orbitalChangesOn ? '' : ' hidden'}>
              <div class="ai-flow-toggle-desc" style="margin-bottom:6px">Your watched sites, up to ${ORBITAL_ALERT_SITES_MAX}. Alerts cover only the sites listed here.</div>
              <div class="ai-flow-toggle-desc" id="usOrbitalCriticalNote" style="margin-bottom:6px">Alerts for these sites arrive even when realtime alerts are set to critical only. ${QUIET_HOURS_BATCH_ENABLED ? 'Quiet hours silence them, or hold them until quiet hours end if you choose Batch.' : 'Quiet hours silence them.'}</div>
              <div class="us-notif-country-chips" id="usOrbitalSiteChips">${orbitalSites.map((id) =>
                `<button type="button" class="us-notif-country-chip us-notif-country-chip-on" data-orbital-site-id="${escapeHtml(id)}" aria-label="Remove ${escapeHtml(id)}">${escapeHtml(id)} ×</button>`).join('')}</div>
              <input type="search" id="usOrbitalSiteSearch" class="us-notif-country-add-input" list="usOrbitalSiteOptions" placeholder="Add a site by name" aria-label="Add a watched site" autocomplete="off" style="margin-top:6px;width:100%;box-sizing:border-box"${orbitalSites.length >= ORBITAL_ALERT_SITES_MAX ? ' disabled' : ''}>
              <datalist id="usOrbitalSiteOptions"></datalist>
            </div>
            <div class="ai-flow-toggle-row">
              <div class="ai-flow-toggle-label-wrap">
                <div class="ai-flow-toggle-label">Intelligence findings${proOnlyMark}</div>
                <div class="ai-flow-toggle-desc">Alert when several kinds of sources report the same story, or coverage of a topic surges, even when no dashboard tab is open. Follows your sensitivity and quiet hours.</div>
              </div>
              <label class="ai-flow-switch">
                <input type="checkbox" id="usFindingAlerts" aria-label="Intelligence findings"${findingAlertsOn ? ' checked' : ''}${proOnlyLock}>
                <span class="ai-flow-slider"></span>
              </label>
            </div>
            <div class="ai-flow-toggle-row">
              <div class="ai-flow-toggle-label-wrap">
                <div class="ai-flow-toggle-label">${escapeHtml(t('settings.reservoirAlert.title'))}${proOnlyMark}</div>
                <div class="ai-flow-toggle-desc">${escapeHtml(t('settings.reservoirAlert.description'))}</div>
              </div>
              <label class="ai-flow-switch">
                <input type="checkbox" id="usReservoirAlerts" aria-label="${escapeHtml(t('settings.reservoirAlert.title'))}"${reservoirAlertOn ? ' checked' : ''}${proOnlyLock}>
                <span class="ai-flow-slider"></span>
              </label>
            </div>
            <div id="usReservoirScope"${reservoirAlertOn ? '' : ' hidden'}>
              <div class="ai-flow-toggle-desc" style="margin-bottom:6px">${escapeHtml(t('settings.reservoirAlert.scopeHint', { max: RESERVOIR_ALERT_RESERVOIRS_MAX }))}</div>
              <div class="ai-flow-toggle-desc" id="usReservoirQuietNote" style="margin-bottom:6px">${escapeHtml(t(QUIET_HOURS_BATCH_ENABLED ? 'settings.reservoirAlert.quietNoteBatch' : 'settings.reservoirAlert.quietNote'))}</div>
              <div class="us-notif-country-chips" id="usReservoirChips">${reservoirSettings.reservoirs.map((id) =>
                `<button type="button" class="us-notif-country-chip us-notif-country-chip-on" data-reservoir-id="${escapeHtml(id)}" aria-label="${escapeHtml(t('settings.reservoirAlert.removeLabel', { name: id }))}">${escapeHtml(id)} ×</button>`).join('')}</div>
              <input type="search" id="usReservoirSearch" class="us-notif-country-add-input" list="usReservoirOptions" placeholder="${escapeHtml(t('settings.reservoirAlert.searchPlaceholder'))}" aria-label="${escapeHtml(t('settings.reservoirAlert.searchLabel'))}" autocomplete="off" style="margin-top:6px;width:100%;box-sizing:border-box"${reservoirSettings.reservoirs.length >= RESERVOIR_ALERT_RESERVOIRS_MAX ? ' disabled' : ''}>
              <datalist id="usReservoirOptions"></datalist>
              <div class="ai-flow-toggle-row" style="gap:8px;flex-wrap:wrap;margin-top:8px">
                <div class="ai-flow-toggle-label-wrap">
                  <div class="ai-flow-toggle-label">${escapeHtml(t('settings.reservoirAlert.thresholdLabel'))}</div>
                  <div class="ai-flow-toggle-desc">${escapeHtml(t('settings.reservoirAlert.thresholdHint'))}</div>
                </div>
                <input type="number" id="usReservoirBelowPercent" class="unified-settings-select" min="${RESERVOIR_ALERT_BELOW_PERCENT_MIN}" max="${RESERVOIR_ALERT_BELOW_PERCENT_MAX}" step="1" inputmode="numeric" placeholder="%" aria-label="${escapeHtml(t('settings.reservoirAlert.thresholdInputLabel'))}" value="${reservoirSettings.belowPercent ?? ''}" style="width:5em">
              </div>
              <div class="ai-flow-toggle-row">
                <div class="ai-flow-toggle-label-wrap">
                  <div class="ai-flow-toggle-label">${escapeHtml(t('settings.reservoirAlert.seasonalLabel'))}</div>
                  <div class="ai-flow-toggle-desc">${escapeHtml(t('settings.reservoirAlert.seasonalHint'))}</div>
                </div>
                <label class="ai-flow-switch">
                  <input type="checkbox" id="usReservoirSeasonal" aria-label="${escapeHtml(t('settings.reservoirAlert.seasonalLabel'))}"${reservoirSettings.seasonalDrop ? ' checked' : ''}>
                  <span class="ai-flow-slider"></span>
                </label>
              </div>
            </div>
            <div class="ai-flow-section-label" style="margin-top:8px">Quiet Hours</div>
            <div class="ai-flow-toggle-row">
              <div class="ai-flow-toggle-label-wrap">
                <div class="ai-flow-toggle-label">Enable quiet hours</div>
                <div class="ai-flow-toggle-desc">Suppress or batch non-critical alerts during set hours</div>
              </div>
              <label class="ai-flow-switch">
                <input type="checkbox" id="usQhEnabled"${qhEnabled ? ' checked' : ''}>
                <span class="ai-flow-slider"></span>
              </label>
            </div>
            <div id="usQhDetails" style="${qhEnabled ? '' : 'display:none'}">
              <div class="ai-flow-toggle-row" style="gap:8px;flex-wrap:wrap">
                <div class="ai-flow-toggle-label-wrap" style="min-width:60px">
                  <div class="ai-flow-toggle-label">From</div>
                </div>
                <select class="unified-settings-select" id="usQhStart" aria-label="Quiet hours start" style="width:auto">${hourOptions}</select>
                <div class="ai-flow-toggle-label-wrap" style="min-width:30px">
                  <div class="ai-flow-toggle-label">To</div>
                </div>
                <select class="unified-settings-select" id="usQhEnd" aria-label="Quiet hours end" style="width:auto">${hourOptionsEnd}</select>
              </div>
              <div style="margin-top:4px">
                <div class="ai-flow-toggle-label" style="margin-bottom:4px">During quiet hours</div>
                <select class="unified-settings-select" id="usQhOverride" aria-label="During quiet hours">
                  <option value="critical_only"${qhOverride === 'critical_only' ? ' selected' : ''}>Critical only (suppress others)</option>
                  <option value="silence_all"${qhOverride === 'silence_all' ? ' selected' : ''}>Silence all</option>
                  ${QUIET_HOURS_BATCH_ENABLED ? `<option value="batch_on_wake"${qhOverride === 'batch_on_wake' ? ' selected' : ''}>Batch — deliver on wake</option>` : ''}
                </select>
              </div>
            </div>
          </div>
          <div id="usDigestDetails" style="${isRealtime ? 'display:none' : ''}">
            <div class="ai-flow-toggle-row" style="gap:8px;flex-wrap:wrap;margin-top:4px">
              <div class="ai-flow-toggle-label-wrap" style="min-width:60px">
                <div class="ai-flow-toggle-label">Send at</div>
              </div>
              <select class="unified-settings-select" id="usDigestHour" aria-label="Digest send hour" style="width:auto">${hourOptionsDigest}</select>
            </div>
            <div id="usTwiceDailyHint" class="ai-flow-toggle-desc" style="margin-top:4px;${digestMode === 'twice_daily' ? '' : 'display:none'}">Also sends at ${((digestHour + 12) % 24) === 0 ? '12 AM' : ((digestHour + 12) % 24) < 12 ? `${(digestHour + 12) % 24} AM` : ((digestHour + 12) % 24) === 12 ? '12 PM' : `${((digestHour + 12) % 24) - 12} PM`}</div>
            <div class="ai-flow-toggle-row" style="margin-top:8px">
              <div class="ai-flow-toggle-label-wrap">
                <div class="ai-flow-toggle-label">AI executive summary${caps.aiDigestAccess ? '' : ' (Pro)'}</div>
                <div class="ai-flow-toggle-desc">Prepend a personalized intelligence brief tailored to your watchlist and interests</div>
              </div>
              <label class="ai-flow-switch">
                <input type="checkbox" id="usAiDigestEnabled" aria-label="AI executive summary"${caps.aiDigestAccess && aiDigestEnabled ? ' checked' : ''}${caps.aiDigestAccess ? '' : ' disabled'}>
                <span class="ai-flow-slider"></span>
              </label>
            </div>
          </div>
          <div id="usBriefLanguageRow">
            <div class="ai-flow-section-label" style="margin-top:8px">${escapeHtml(t('settings.briefLanguage.label'))}</div>
            <select class="unified-settings-select" id="usBriefLanguage" aria-label="${escapeHtml(t('settings.briefLanguage.label'))}" style="width:100%" disabled>
              <option value="">${escapeHtml(t('settings.briefLanguage.sameAsApp'))}</option>
              ${LANGUAGES.map((lang) => `<option value="${escapeHtml(lang.code)}">${escapeHtml(lang.label)}</option>`).join('')}
            </select>
            <div id="usBriefLanguageHint" class="ai-flow-toggle-desc" style="margin-top:4px" hidden></div>
          </div>
          <div class="ai-flow-section-label" style="margin-top:8px">Global beats</div>
          <div class="ai-flow-toggle-desc" style="margin-bottom:6px">${isPro
            ? 'Prioritize daily intelligence briefs and real-time alerts across any of the 6 global beats you monitor.'
            : `Follow ${FREE_TIER_BEAT_LIMIT} global intelligence beat free alongside up to ${caps.maxCountries} countries to prioritize your daily briefs and critical alerts. Pro unlocks all ${FLAGSHIP_BEATS.length} beats.`}</div>
          <div class="us-notif-beats-chips" id="usNotifBeatChips">
            ${FLAGSHIP_BEATS.map((beat) => `<button type="button" class="us-notif-beat-chip" data-notif-beat="${escapeHtml(beat.id)}" aria-pressed="false" title="${escapeHtml(beat.tagline)}" disabled>${escapeHtml(beat.label)}</button>`).join('')}
          </div>
          <div id="usNotifBeatStatus" class="ai-flow-toggle-desc us-notif-beat-status" aria-live="polite"></div>
          <div class="ai-flow-section-label" style="margin-top:8px">Country scope</div>
          <div class="ai-flow-toggle-desc" style="margin-bottom:6px">${scopeRequired
            ? `Pick 1–${caps.maxCountries} countries (ISO-3166 alpha-2) or follow a global beat above — the free plan needs a country or beat scope. Worldwide alerts are available on Pro.`
            : 'Real-time alerts: local events (severe weather, airport disruption, sirens, conflict) reach you only for the countries you pick. Leave countries empty to receive beat-matched alerts for your followed beats, plus global critical events.'}</div>
          <div id="usNotifCountryPicker"></div>
          ${scopeRequired
            ? '<div id="usCountryScopeWarn" class="us-notif-ch-sub-warn us-notif-scope-warn" role="status" hidden>Alerts are paused until you pick at least one country or global beat.</div>'
            : '<div id="usCountryScopeHint" class="ai-flow-toggle-desc" role="status" hidden>No countries picked: real-time alerts cover global critical events, plus any opt-in alerts you turned on (chokepoints, watchlist, sites, reservoirs) and your followed beats. Add countries to get local alerts for them.</div>'}
          <div class="ai-flow-section-label" style="margin-top:8px">Timezone</div>
          <select class="unified-settings-select" id="usSharedTimezone" aria-label="Timezone" style="width:100%">${makeTzOptions(sharedTz)}</select>`;
        return html;
      }

      // Country chip picker handle — recreated each reload. Held outside the
      // reload closure so the change handlers (debounced save below) can read
      // the current value via picker?.getValue().
      let countryPicker: CountryChipPickerHandle | null = null;

      // Debounce timers — declared up-front so the country picker's onChange
      // (defined inside an async then() that fires after this scope's sync
      // body completes) can reuse alertRuleDebounceTimer without TDZ risk.
      let slackOAuthPopup: Window | null = null;
      let discordOAuthPopup: Window | null = null;
      let latestNotionChannel: NotificationChannel | null = null;
      let latestNotionTargets: NotionTargetOption[] = [];
      let notionTargetIdsFromServer = new Set<string>();
      let notionPickerLinkedAt: number | undefined;
      let notionNextCursor: string | undefined;
      let notionHasMore = false;
      let notionConfigSaveInFlight = false;
      let notionConfigSaveGen = 0;
      let notionConfigSaveTail: Promise<void> = Promise.resolve();
      let openNotionPickerAfterReload = false;
      let alertRuleDebounceTimer: ReturnType<typeof setTimeout> | null = null;
      let qhDebounceTimer: ReturnType<typeof setTimeout> | null = null;
      let digestDebounceTimer: ReturnType<typeof setTimeout> | null = null;
      // The close-time flush target for digestDebounceTimer: hour/timezone
      // saves flush through sendDigestSettingsNow, a pending delivery-mode
      // change through its atomic setNotificationConfig closure (flushing the
      // latter through setDigestSettings would drop the snapped sensitivity
      // and be rejected as INCOMPATIBLE_DELIVERY for realtime). Set wherever
      // the timer is armed, cleared when it fires.
      let digestFlushNow: ((flush?: boolean) => unknown) | null = null;

      // Last web-push state actually rendered, so the permission watchers below
      // only re-render when it really changed.
      let renderedWebPushState: WebPushSettingsState | null = null;
      let requestedWebPushState: WebPushSettingsState | null = null;
      let notifReloadGeneration = 0;

      // Brief language (#10883). Loaded per render; the select stays disabled
      // until the stored override is known so a save never races the read.
      let briefLanguageSaved = '';
      let briefUiLanguage: string | null = null;
      // Languages the brief is delivered in now (Convex BRIEF_L10N_* env). The
      // hint promises a language only when it is in this list.
      let briefDeliverable: readonly string[] = [];
      // A reload during a save reads only after the save settles, so it never
      // shows the value from before the commit.
      let briefLanguageSaveInFlight: Promise<unknown> | null = null;

      function showBriefLanguageLoadError(): void {
        const row = container.querySelector<HTMLElement>('#usBriefLanguageRow');
        if (!row) return;
        appendNotificationError(row, t('settings.briefLanguage.loadFailed'));
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'unified-settings-btn';
        retry.textContent = t('common.retry');
        retry.addEventListener('click', () => {
          row.querySelector('.us-notif-error')?.remove();
          mountBriefLanguage();
        }, { once: true, signal });
        row.querySelector('.us-notif-error')?.append(' ', retry);
      }

      function renderBriefLanguageHint(effective: string): void {
        const hint = container.querySelector<HTMLElement>('#usBriefLanguageHint');
        if (!hint) return;
        // English is always true; any other language only once it is live.
        if (effective !== 'en' && !briefDeliverable.includes(effective)) {
          hint.textContent = '';
          hint.hidden = true;
          return;
        }
        const label = LANGUAGES.find((lang) => lang.code === effective)?.label ?? 'English';
        hint.textContent = t('settings.briefLanguage.hint', { language: label });
        hint.hidden = false;
      }

      function mountBriefLanguage(): void {
        const select = container.querySelector<HTMLSelectElement>('#usBriefLanguage');
        const userId = renderedUserId;
        if (!select || !userId) return;
        const generation = notifReloadGeneration;
        void (briefLanguageSaveInFlight ?? Promise.resolve()).then(() => loadBriefLanguage(userId)).then((state) => {
          if (signal.aborted || generation !== notifReloadGeneration) return;
          if (!state) {
            showBriefLanguageLoadError();
            return;
          }
          briefLanguageSaved = state.briefLanguage ?? '';
          briefUiLanguage = state.uiLanguage;
          briefDeliverable = Array.isArray(state.deliverableLanguages) ? state.deliverableLanguages : [];
          select.value = briefLanguageSaved;
          select.disabled = false;
          renderBriefLanguageHint(state.effective);
        });
      }

      function saveBriefLanguageChoice(select: HTMLSelectElement): void {
        const userId = renderedUserId;
        const row = container.querySelector<HTMLElement>('#usBriefLanguageRow');
        if (!userId || !row) return;
        const previous = briefLanguageSaved;
        const next = select.value;
        row.querySelector('.us-notif-error')?.remove();
        select.disabled = true;
        const save = saveBriefLanguage(userId, next || null);
        briefLanguageSaveInFlight = save;
        void save.then((result) => {
          if (briefLanguageSaveInFlight === save) briefLanguageSaveInFlight = null;
          if (result.ok) briefLanguageSaved = next;
          if (signal.aborted || !select.isConnected) return;
          select.disabled = false;
          if (result.ok) {
            renderBriefLanguageHint(next || briefUiLanguage || 'en');
          } else {
            select.value = previous;
            appendNotificationError(row, t('settings.briefLanguage.saveFailed'));
          }
        });
      }

      // Fire-and-forget settings writes MUST NOT surface as unhandled promise
      // rejections. A debounced auto-save that 401s (expired Clerk session) or
      // hits a transient network error is expected and non-fatal — swallow it
      // here so it never reaches window.onunhandledrejection (WORLDMONITOR-SN).
      // Logged for local debugging only; the setting simply isn't persisted.
      // #4273: a downgraded account's legacy digest row renders as Real-time
      // (the free ladder has no digests), but set-alert-rules never writes
      // digestMode, the relay delivers only realtime rows and the digest cron
      // skips tier 0, so that rule would deliver nothing anywhere. After the
      // first alert-rule save lands (it narrows sensitivity to critical, the
      // realtime precondition), write the realtime mode the panel shows.
      function afterRuleSave<T>(p: Promise<T>, flush = false): Promise<T> {
        if (!legacyDigestPending || legacyDigestConversionInFlight) return p;
        legacyDigestConversionInFlight = true;
        return p.then(
          (result) => {
            if (!flush && signal.aborted) {
              // The panel tore down while this non-flush save was in flight.
              // Don't dispatch a new write from here: the abort listener owns
              // the close-time flush, and a post-teardown dispatch could run
              // under a switched Clerk session (Strix review 17).
              legacyDigestConversionInFlight = false;
              return result;
            }
            void sendDigestSettingsNow(flush).then(
              () => { legacyDigestPending = false; },
              () => { /* keep pending — a later rule save retries the conversion */ },
            ).then(() => { legacyDigestConversionInFlight = false; });
            return result;
          },
          (err) => {
            legacyDigestConversionInFlight = false;
            throw err;
          },
        );
      }

      function fireForgetSave(p: Promise<unknown>, label: string): void {
        const tracked = p.catch((err) => {
          if (signal.aborted) return;
          // Legacy set-alert-rules can still hit INCOMPATIBLE_DELIVERY (e.g.
          // sensitivity save against an existing realtime row). Surface the
          // server message on the sensitivity hint rather than only logging.
          if (err instanceof IncompatibleDeliveryError) {
            const hint = container.querySelector<HTMLElement>('#usSensitivityHint');
            if (hint) {
              hint.style.display = '';
              hint.textContent = err.message;
            }
            return;
          }
          console.warn(`[notifications] ${label} failed (not saved):`, err);
        }).finally(() => {
          inFlightSaves.delete(tracked);
        });
        inFlightSaves.add(tracked);
      }

      // Run once the section shows current content: a superseded reload hands
      // them to the one that renders.
      const onRenderedQueue: Array<() => void> = [];
      function runOnRendered(): void {
        for (const run of onRenderedQueue.splice(0)) run();
      }

      let watchlistRule: Pick<AlertRule, 'variant' | 'enabled' | 'eventTypes' | 'tickers' | 'countries'> | null = null;
      // Set by an opt-in until a scope save succeeds, so a failed save is
      // retried by the next rule save.
      let watchlistScopeNeedsInitialization = false;
      let watchlistScopeSaving = false;
      let watchlistScopeActivation = 0;
      let watchlistScopeInitRetried = false;
      // Counts rule saves that set the tickers, such as an opt-out's [].
      let watchlistRuleTickersRevision = 0;
      // Rule saves overlap and their replies can arrive out of order, so the
      // watchlist rule is tracked by the order the saves were sent.
      const ruleSaveOrder = new WeakMap<Pick<AlertRule, 'eventTypes' | 'tickers'>, number>();
      let ruleSavesSent = 0;
      let watchlistRuleSaveOrder = 0;
      let watchlistScopeClearedOrder = 0;
      let watchlistScopeActivatedOrder = 0;
      function noteRuleSave(state: Pick<AlertRule, 'eventTypes' | 'tickers'>): void {
        ruleSavesSent += 1;
        ruleSaveOrder.set(state, ruleSavesSent);
        // An opt-out clears the stored tickers.
        if (state.tickers?.length === 0) watchlistScopeClearedOrder = ruleSavesSent;
      }
      let watchlistScopeReadyWaitUserId: string | null = null;
      function readAccountWatchlistScope(): ReturnType<typeof getWatchlistAlertScope> | undefined {
        if (!renderedUserId || getCurrentClerkUser()?.id !== renderedUserId
          || !localPrefsBelongToAccount(renderedUserId) || !cloudPrefsReadyForAccount(renderedUserId)) return;
        return getWatchlistAlertScope();
      }

      // An opt-in can be saved just before this panel closes, so the wait for
      // the account's preferences outlives the panel. Another account's
      // readiness ends it.
      function waitForWatchlistScopeReady(userId: string): void {
        if (watchlistScopeReadyWaitUserId === userId) return;
        watchlistScopeReadyWaitUserId = userId;
        window.addEventListener(CLOUD_PREFS_READY_EVENT, () => {
          watchlistScopeReadyWaitUserId = null;
          if (getCurrentClerkUser()?.id === userId) repairWatchlistScope();
        }, { once: true });
      }

      function repairWatchlistScope(): void {
        const initialize = watchlistScopeNeedsInitialization;
        if (watchlistScopeSaving || (!initialize && signal.aborted) || !renderedUserId || !watchlistRule?.enabled
          || !watchlistRule.eventTypes?.includes(WATCHLIST_STORY_EVENT_TYPE)) return;
        const userId = renderedUserId;
        const scope = readAccountWatchlistScope();
        if (!scope) {
          if (initialize && getCurrentClerkUser()?.id === userId) waitForWatchlistScopeReady(userId);
          return;
        }
        const { tickers, customTickers } = scope;
        const saved = normalizeWatchlistAlertTickers(watchlistRule.tickers);
        if (initialize) {
          if (sameWatchlistAlertTickers(tickers, saved)) {
            watchlistScopeNeedsInitialization = false;
            return;
          }
        } else {
          const custom = new Set(customTickers);
          // Empty rules can recover even when custom tickers fill the scope.
          if (tickers.length === 0 || (saved.length > 0 && (tickers.length === custom.size
            || saved.length !== custom.size || !saved.every((ticker) => custom.has(ticker))))) return;
        }
        watchlistScopeSaving = true;
        const activation = watchlistScopeActivation;
        const revision = watchlistRuleTickersRevision;
        let retry = false;
        fireForgetSave(saveWatchlistAlertScope({
          variant: watchlistRule.variant, tickers, expectedWatchlistTickers: saved,
        }, userId, initialize ? undefined : signal).then((stored) => {
          // Track the server's scope, including one a skipped compare-and-set
          // kept, so the next compare-and-set expects what is stored, unless
          // a rule save (an opt-out's []) has set newer tickers since.
          if (stored && watchlistRule && revision === watchlistRuleTickersRevision) {
            watchlistRule = { ...watchlistRule, tickers: stored };
          }
          // A re-enable during the save needs its own initialization.
          if (!initialize || activation !== watchlistScopeActivation) return;
          if (stored === null || sameWatchlistAlertTickers(stored, tickers)) {
            watchlistScopeNeedsInitialization = false;
            watchlistScopeInitRetried = false;
          } else if (!watchlistScopeInitRetried) {
            // The stored scope changed after this panel read it. Compare the
            // current watchlist against it once more.
            watchlistScopeInitRetried = retry = true;
          }
        }).finally(() => {
          watchlistScopeSaving = false;
          // An opt-in during this save could not start its own.
          if (retry || (watchlistScopeNeedsInitialization && activation !== watchlistScopeActivation)) {
            repairWatchlistScope();
          }
        }), 'sync watchlist alert scope');
      }
      window.addEventListener(CLOUD_PREFS_READY_EVENT, repairWatchlistScope, { signal });

      // The webhook signing secret is shown once, so a reload the user did not
      // ask for (keepWebhookSecret) leaves it on screen; Done reloads.
      function reloadNotifSection(opts: { keepWebhookSecret?: boolean; onRendered?: () => void } = {}): void {
        if (opts.onRendered) onRenderedQueue.push(opts.onRendered);
        if (opts.keepWebhookSecret && container.querySelector('#usWebhookSecret')) {
          runOnRendered();
          return;
        }
        const generation = ++notifReloadGeneration;
        secretCopyGeneration += 1;
        dismissSecretCopyFallback(NOTIFICATION_SECRET_COPY_OWNER);
        const loadingEl = container.querySelector<HTMLElement>('#usNotifLoading');
        const contentEl = container.querySelector<HTMLElement>('#usNotifContent');
        if (!loadingEl || !contentEl) return;
        loadingEl.style.display = 'block';
        contentEl.style.display = 'none';
        if (signal.aborted) return;
        Promise.all([
          getChannelsData(renderedUserId ?? undefined, signal),
          readWebPushSettingsState(),
        ]).then(([data, webPushState]) => {
          if (signal.aborted || generation !== notifReloadGeneration) return;
          if (opts.keepWebhookSecret && contentEl.querySelector('#usWebhookSecret')) {
            requestedWebPushState = null;
            loadingEl.style.display = 'none';
            contentEl.style.display = 'block';
            runOnRendered();
            return;
          }
          const existingRule = data.alertRules?.find((rule) => rule.variant === SITE_VARIANT) ?? null;
          latestNotionChannel = data.channels.find((c) => c.channelType === 'notion') ?? null;
          renderedWebPushState = webPushState;
          requestedWebPushState = null;
          setTrustedHtml(contentEl, trustedHtml(renderNotifContent(data, webPushState, existingRule), "legacy direct innerHTML migration"));
          loadingEl.style.display = 'none';
          contentEl.style.display = 'block';
          watchlistRule = existingRule;
          repairWatchlistScope();
          mountOrbitalSitePicker();
          mountReservoirPicker();
          mountBriefLanguage();

          // Tear down stale picker (if any) before mounting fresh one — the
          // innerHTML rewrite above orphans the previous root.
          if (countryPicker) {
            try { countryPicker.destroy(); } catch { /* ignore */ }
            countryPicker = null;
          }

          // Reconcile Notion first-channel setup completed while settings was closed
          // (defer alert-rule creation until countryPicker is initialized below so
          // followed countries are preserved on the new rule).
          let pendingNotionFirstRule = false;
          if (pendingNotionOAuthCompletion && pendingNotionOAuthCompletion.userId === renderedUserId) {
            const pending = pendingNotionOAuthCompletion;
            pendingNotionOAuthCompletion = null;
            if (latestNotionChannel?.verified) {
              if (pending.needsTarget && !latestNotionChannel.notionTargetId) {
                openNotionPickerAfterReload = true;
              }
              if (isPro && !existingRule) {
                pendingNotionFirstRule = true;
              }
            }
          }

          // Open the picker BEFORE runOnRendered so any rule-save error / retry
          // button appended by onRendered callbacks is preserved rather than cleared.
          if (openNotionPickerAfterReload && !pendingNotionFirstRule) {
            openNotionPickerAfterReload = false;
            const notionRow = contentEl.querySelector<HTMLElement>('[data-channel-type="notion"]');
            if (notionRow && latestNotionChannel?.verified) {
              openNotionConfigPanel(notionRow, latestNotionChannel);
            }
          }
          runOnRendered();
          const pickerRoot = contentEl.querySelector<HTMLElement>('#usNotifCountryPicker');
          if (!pickerRoot) return;

          const existingCountries = Array.isArray(existingRule?.countries) ? existingRule!.countries! : [];
          // Smart-default ONLY on NEW-rule create — when there's no existing
          // alertRules row at all. If the user already has a row (even with
          // countries: []), respect that as an explicit "all countries" choice.
          const isNewRule = existingRule === null;

          let initial = existingCountries;
          if (isNewRule) {
            // Three-way precedence on NEW rules:
            //   (1) preselectCountry from caller (deep-dive "Notify me about
            //       this country" sub-action — PR B U8 R9 pre-fill).
            //   (2) followed-countries from PR A's primitive (smart default).
            //   (3) [] fallback (global critical events plus enabled opt-in alerts, #10873).
            // (1) wins when present; the user explicitly clicked into this
            // form FROM a country deep-dive, so that country should be
            // pre-checked even if it's not in their watchlist.
            if (preselectCountry) {
              initial = [preselectCountry];
            } else {
              const followed = loadFollowedCountriesSafe();
              if (followed.length > 0) initial = followed;
            }
          }

          // #4273: the free plan requires an explicit 1..maxCountries scope —
          // the warning below the picker says so the moment it is empty,
          // before the server's ALERT_COUNTRY_SCOPE_REQUIRED would.
          // #10873: a paid rule with no countries receives global critical
          // events only, so the empty state says how to get local alerts.
          const refreshScopeWarn = (): void => {
            const hasFollowedBeat = contentEl.querySelector('.us-notif-beat-chip[aria-pressed="true"]') !== null;
            const empty = (countryPicker?.getValue().length ?? 0) === 0 && !hasFollowedBeat;
            const currentMode = contentEl.querySelector<HTMLSelectElement>('#usDigestMode')?.value ?? 'realtime';
            const unscopedDigestAllowed = caps.allowUnscopedDigest && currentMode !== 'realtime';
            const warn = contentEl.querySelector<HTMLElement>(caps.requireCountryScope ? '#usCountryScopeWarn' : '#usCountryScopeHint');
            if (warn) warn.hidden = !empty || (caps.requireCountryScope && unscopedDigestAllowed);
          };
          countryPicker = mountCountryChipPicker(pickerRoot, {
            initial,
            // The section description above already carries the empty-state hint.
            showAllHint: false,
            // The plan's country rung (#4273): free caps at 3, enforced where
            // the user clicks instead of as a 402 after the save.
            max: caps.maxCountries,
            maxMessage: caps.requireCountryScope
              ? `Your plan follows up to ${caps.maxCountries} countries for alerts — upgrade to Pro for up to 50.`
              : undefined,
            onChange: () => {
              refreshScopeWarn();
              // Debounced save through the existing alertRule pipeline.
              if (alertRuleDebounceTimer) clearTimeout(alertRuleDebounceTimer);
              alertRuleDebounceTimer = setTimeout(() => {
                alertRuleDebounceTimer = null;
                saveCurrentAlertRule();
              }, 800);
            },
          });
          refreshScopeWarn();

          if (pendingNotionFirstRule) {
            saveRuleWithNewChannel('notion');
          }

          // #4273: a free-account autosave keeps paid channels out of the
          // stored rule (the server rejects them), so after an upgrade the
          // stored `channels` can lag the rendered Connected rows and the
          // relay would keep skipping them. Connected rows ARE the selection
          // everywhere else in this panel, so on a paid load re-sync once
          // when a connected row is missing from the stored rule.
          if (isPro && existingRule) {
            const storedChannels = new Set(
              Array.isArray(existingRule.channels) ? existingRule.channels : [],
            );
            const connectedNow = Array.from(
              contentEl.querySelectorAll<HTMLElement>('[data-channel-type]'),
            )
              .filter((el) => el.classList.contains('us-notif-ch-on'))
              .map((el) => el.dataset.channelType as ChannelType);
            if (connectedNow.some((type) => !storedChannels.has(type))) {
              saveCurrentAlertRule();
            }
          }

          const beatChipsRoot = contentEl.querySelector<HTMLElement>('#usNotifBeatChips');
          const beatStatusEl = contentEl.querySelector<HTMLElement>('#usNotifBeatStatus');
          if (beatChipsRoot && beatStatusEl && renderedUserId) {
            void import('@/services/followed-beats')
              .then(async (beatsSvc) => {
                const activeSet = new Set<BeatId>();
                const setChipsDisabled = (disabled: boolean): void => {
                  for (const btn of beatChipsRoot.querySelectorAll<HTMLButtonElement>('[data-notif-beat]')) {
                    btn.disabled = disabled;
                  }
                };
                const syncBeatChips = (): void => {
                  beatChipsRoot.dataset.beatsLoaded = 'true';
                  for (const btn of beatChipsRoot.querySelectorAll<HTMLButtonElement>('[data-notif-beat]')) {
                    const id = btn.dataset.notifBeat as BeatId;
                    const on = activeSet.has(id);
                    btn.classList.toggle('us-notif-beat-chip--active', on);
                    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
                  }
                  refreshScopeWarn();
                };
                let beatMutating = false;
                // Bumped whenever a merge event or a saved change sets activeSet,
                // so a load that started earlier cannot overwrite newer state.
                let beatStateVersion = 0;
                const hydrateBeats = async (): Promise<void> => {
                  setChipsDisabled(true);
                  beatStatusEl.textContent = '';
                  const startVersion = beatStateVersion;
                  const followed = await beatsSvc.loadFollowedBeats();
                  if (signal.aborted || generation !== notifReloadGeneration) return;
                  if (beatStateVersion !== startVersion) {
                    if (!beatMutating) setChipsDisabled(false);
                    return;
                  }
                  if (followed === null) {
                    beatStatusEl.textContent = '';
                    beatStatusEl.append(document.createTextNode('Could not load your saved beats. '));
                    const retryBtn = document.createElement('button');
                    retryBtn.type = 'button';
                    retryBtn.className = 'us-notif-ch-btn';
                    retryBtn.textContent = 'Retry';
                    retryBtn.addEventListener('click', () => {
                      void hydrateBeats();
                    }, { signal });
                    beatStatusEl.append(retryBtn);
                    return;
                  }
                  activeSet.clear();
                  for (const b of followed) activeSet.add(b);
                  syncBeatChips();
                  setChipsDisabled(false);
                };
                // The sign-in merge of signed-out picks can commit after the first
                // load, so follow the service's change event for this user.
                window.addEventListener(beatsSvc.WM_FOLLOWED_BEATS_CHANGED, (ev) => {
                  if (signal.aborted || generation !== notifReloadGeneration) return;
                  if (getCurrentClerkUser()?.id !== renderedUserId) return;
                  const beats = (ev as CustomEvent<{ beats?: unknown }>).detail?.beats;
                  if (!Array.isArray(beats)) return;
                  beatStateVersion += 1;
                  const known = new Set<string>(FLAGSHIP_BEATS.map((beat) => beat.id));
                  activeSet.clear();
                  for (const b of beats) {
                    if (typeof b === 'string' && known.has(b)) activeSet.add(b as BeatId);
                  }
                  syncBeatChips();
                  if (!beatMutating) {
                    beatStatusEl.textContent = '';
                    setChipsDisabled(false);
                  }
                }, { signal });
                beatChipsRoot.addEventListener('click', async (ev) => {
                  const btn = closestEventTarget<HTMLButtonElement>(ev.target, '[data-notif-beat]');
                  if (!btn || btn.disabled || beatMutating || signal.aborted || generation !== notifReloadGeneration) return;
                  if (getCurrentClerkUser()?.id !== renderedUserId) return;
                  const id = btn.dataset.notifBeat as BeatId;
                  const removing = activeSet.has(id);
                  const prevHadBeats = activeSet.size > 0;
                  beatMutating = true;
                  btn.disabled = true;
                  beatStatusEl.textContent = '';
                  try {
                    const res = removing ? await beatsSvc.removeBeat(id) : await beatsSvc.addBeat(id);
                    if (signal.aborted || generation !== notifReloadGeneration) return;
                    if (res.ok) {
                      beatStateVersion += 1;
                      activeSet.clear();
                      for (const b of res.beats) activeSet.add(b);
                      syncBeatChips();
                      const nowHasBeats = activeSet.size > 0;
                      if (
                        caps.requireCountryScope &&
                        (countryPicker?.getValue().length ?? 0) === 0 &&
                        prevHadBeats !== nowHasBeats &&
                        contentEl.querySelector<HTMLInputElement>('#usNotifEnabled')?.checked
                      ) {
                        void saveCurrentAlertRule();
                      }
                    } else if (res.reason === 'FREE_CAP') {
                      beatStatusEl.textContent = '';
                      beatStatusEl.append(
                        document.createTextNode(`Free plan includes ${FREE_TIER_BEAT_LIMIT} global beat — unselect your current beat to switch, or `),
                      );
                      const upg = document.createElement('button');
                      upg.type = 'button';
                      upg.className = 'us-notif-ch-btn us-notif-ladder-chip';
                      upg.setAttribute('data-ladder-upgrade', '');
                      upg.textContent = 'Upgrade';
                      beatStatusEl.append(upg);
                    } else {
                      beatStatusEl.textContent = 'Could not update your beats right now. Try again in a moment.';
                    }
                  } finally {
                    btn.disabled = false;
                    beatMutating = false;
                  }
                }, { signal });
                // The click handler is attached first: a merge event can enable the
                // chips while this load is still pending.
                await hydrateBeats();
              })
              .catch(() => {
                // Keep chips disabled; beat hydration failure never blocks Notification Settings.
              });
          }
        }).catch((err) => {
          if (signal.aborted || generation !== notifReloadGeneration) return;
          requestedWebPushState = null;
          console.error('[notifications] Failed to load settings:', err);
          if (loadingEl) loadingEl.textContent = 'Failed to load notification settings.';
        });
      }

      /**
       * Centralized snapshot of the live alert-rule form state.
       *
       * EVERY alertRules save path in this file MUST source its payload from
       * this helper (or augment its return value with overrides) — bypassing
       * it risks dropping `countries` (the picker value lives outside the
       * form's input elements) or any future field added to AlertRule.
       *
       * Why a helper instead of inlining `countries: countryPicker?.getValue()`
       * at every call site: each save handler historically reconstructed the
       * payload from scratch, and the picker value was easy to forget. PR
       * #3632 review surfaced one missed call site (channel-connect saves);
       * centralizing makes future drift impossible to introduce silently.
       */
      function getCurrentAlertRuleFormState(): {
        enabled: boolean;
        enabledIntent?: RuleEnabledIntent;
        eventTypes: string[];
        sensitivity: 'all' | 'high' | 'critical';
        channels: ChannelType[];
        aiDigestEnabled: boolean | undefined;
        countries: string[] | undefined;
        tickers: string[] | undefined;
        chokepoints: string[];
        orbitalSites: string[] | undefined;
        reservoirAlert: ReservoirAlertSettings | undefined;
      } {
        const enabledEl = container.querySelector<HTMLInputElement>('#usNotifEnabled');
        const sensitivityEl = container.querySelector<HTMLSelectElement>('#usNotifSensitivity');
        const aiDigestEl = container.querySelector<HTMLInputElement>('#usAiDigestEnabled');
        const watchlistEl = container.querySelector<HTMLInputElement>('#usWatchlistAlerts');
        const chokepointEl = container.querySelector<HTMLInputElement>('#usChokepointAlerts');
        const orbitalWindowsEl = container.querySelector<HTMLInputElement>('#usOrbitalWindowAlerts');
        const orbitalChangesEl = container.querySelector<HTMLInputElement>('#usOrbitalChangeAlerts');
        const reservoirEl = container.querySelector<HTMLInputElement>('#usReservoirAlerts');
        const findingEl = container.querySelector<HTMLInputElement>('#usFindingAlerts');
        const connectedChannelTypes = Array.from(
          container.querySelectorAll<HTMLElement>('[data-channel-type]'),
        )
          .filter(el => el.classList.contains('us-notif-ch-on'))
          .map(el => el.dataset.channelType as ChannelType)
          // #4273: a legacy paid channel row on a free account stays rendered
          // as connected (it resumes on upgrade — this list derives from the
          // DOM on every save), but the save payload keeps to the plan's
          // channel set, or every autosave would be a structured 402.
          .filter(type => caps.channels.has(type));
        // Picker may be absent during async mount or gated render. In that
        // case send undefined so insert-capable APIs preserve-on-omit instead
        // of accidentally clearing the stored country scope.
        const alertRuleCountries = countryPicker ? countryPicker.getValue() : undefined;
        // Watchlist story alerts (#4922 U3): the toggle is the opt-in — ON
        // adds the event type AND snapshots the current market watchlist
        // symbols as `tickers` (re-synced on every save while enabled); OFF
        // restores the broadcast wildcard ([]) and clears tickers so no
        // stale scope lingers server-side.
        const watchlistOn = watchlistEl?.checked ?? false;
        // Chokepoint disruption alerts (#9217): same opt-in shape. No chips
        // selected means every chokepoint; OFF clears the scope.
        const chokepointOn = chokepointEl?.checked ?? false;
        // Watched-site alerts: either toggle keeps the site list; both OFF clear it.
        // #4273: these two families are Pro-only on every writer (a 402
        // PRO_REQUIRED), so a free save never asks for them, or a downgraded
        // account with stored toggles could not save anything at all. Their
        // stored site and reservoir lists are left untouched (omitted below,
        // preserve-on-omit) so an upgrade gets them back.
        const orbitalWindowsOn = isPro && (orbitalWindowsEl?.checked ?? false);
        const orbitalChangesOn = isPro && (orbitalChangesEl?.checked ?? false);
        // Reservoir level alert: the toggle is the opt-in; OFF clears the reservoir list.
        const reservoirOn = isPro && (reservoirEl?.checked ?? false);
        const findingsOn = isPro && (findingEl?.checked ?? false);
        const preservedEventTypes = Array.from(new Set(
          (watchlistRule?.eventTypes ?? []).filter(
            (type) => !UI_MANAGED_EVENT_TYPES.has(type) && (isPro || type !== INCIDENT_UPDATE_EVENT_TYPE),
          ),
        ));
        const eventTypes = [
          ...preservedEventTypes,
          ...(reservoirOn ? [RESERVOIR_ALERT_EVENT_TYPE] : []),
          ...(findingsOn ? [INTELLIGENCE_FINDING_EVENT_TYPE] : []),
          ...(watchlistOn ? [WATCHLIST_STORY_EVENT_TYPE] : []),
          ...(chokepointOn ? [CHOKEPOINT_DISRUPTION_EVENT_TYPE] : []),
          ...(orbitalWindowsOn ? [ORBITAL_WINDOW_EVENT_TYPE] : []),
          ...(orbitalChangesOn ? [ORBITAL_CHANGE_EVENT_TYPE] : []),
        ];
        // #4273: the free rung requires an explicit scope, so an enabled save
        // with an empty picker would be rejected server-side (ALERT_COUNTRY_
        // SCOPE_REQUIRED) and silently leave the OLD stored scope delivering
        // while the panel says "alerts are paused". Persist the pause instead:
        // a disabled rule with countries [] passes the gate, and picking a
        // country re-enables because the toggle still reads on.
        const currentDigestModeEl = container.querySelector<HTMLSelectElement>('#usDigestMode');
        const unscopedDigestAllowed = caps.allowUnscopedDigest
          && (currentDigestModeEl?.value ?? 'realtime') !== 'realtime';
        const beatsRoot = container.querySelector<HTMLElement>('#usNotifBeatChips');
        const beatsLoaded = beatsRoot?.dataset.beatsLoaded === 'true';
        const hasFollowedBeat = beatsRoot?.querySelector('.us-notif-beat-chip[aria-pressed="true"]') !== null;
        const existingBeatOnlyEnabled = watchlistRule?.enabled === true
          && (!Array.isArray(watchlistRule.countries) || watchlistRule.countries.length === 0);
        const beatsMayCoverScope = hasFollowedBeat || (!beatsLoaded && existingBeatOnlyEnabled);
        const scopeEmptyOnFreePlan = caps.requireCountryScope
          && !unscopedDigestAllowed
          && !beatsMayCoverScope
          && alertRuleCountries !== undefined
          && alertRuleCountries.length === 0;
        // #10976: an off toggle the user has not set in this render is not a
        // choice. The server keeps the stored value ("keep"), or switches
        // alerts on when a connecting channel is the rule's first ("connect"),
        // so a save sent before the panel shows a switch-on cannot undo it.
        // The free empty-scope pause stays a stored off, except on a connect,
        // where the server keeps the rule off and says why.
        const enabledAsserted = enabledEl !== null && (enabledEl.checked || enabledEl.dataset.userSet !== undefined);
        const connecting = connectedChannelTypes.some((type) => pendingConnects.has(type));
        const enabledIntent: RuleEnabledIntent | undefined = enabledAsserted ? undefined
          : connecting ? 'connect'
            : scopeEmptyOnFreePlan ? undefined : 'keep';
        return {
          enabled: (enabledEl?.checked ?? false) && !scopeEmptyOnFreePlan,
          ...(enabledIntent ? { enabledIntent } : {}),
          eventTypes,
          sensitivity: (sensitivityEl?.value ?? 'all') as 'all' | 'high' | 'critical',
          channels: connectedChannelTypes,
          // #4273: free renders this checkbox unchecked and disabled, so its
          // value is not a choice. Omit it (the server preserves on omit), or
          // every free save would store `false`, which reads as an explicit
          // opt-out of the AI summary once the account upgrades.
          aiDigestEnabled: caps.aiDigestAccess ? (aiDigestEl?.checked ?? true) : undefined,
          countries: alertRuleCountries,
          // Clear scope on opt-out. A normal save can race a newer watchlist edit.
          tickers: !watchlistOn && watchlistRule?.eventTypes?.includes(WATCHLIST_STORY_EVENT_TYPE) ? [] : undefined,
          chokepoints: chokepointOn
            ? Array.from(container.querySelectorAll<HTMLElement>('#usChokepointScope .us-notif-country-chip-on'))
              .map((el) => el.dataset.chokepointId ?? '')
              .filter(Boolean)
            : [],
          orbitalSites: !isPro ? undefined : orbitalWindowsOn || orbitalChangesOn ? selectedOrbitalSites() : [],
          reservoirAlert: !isPro ? undefined : reservoirOn ? readReservoirSettings() : { reservoirs: [] },
        };
      }

      function selectedReservoirs(): string[] {
        return Array.from(container.querySelectorAll<HTMLElement>('#usReservoirChips [data-reservoir-id]'))
          .map((el) => el.dataset.reservoirId ?? '')
          .filter(Boolean);
      }

      function readReservoirSettings(): ReservoirAlertSettings {
        const raw = container.querySelector<HTMLInputElement>('#usReservoirBelowPercent')?.value.trim() ?? '';
        const parsed = raw === '' ? Number.NaN : Math.round(Number(raw));
        const belowPercent = Number.isFinite(parsed)
          ? Math.min(RESERVOIR_ALERT_BELOW_PERCENT_MAX, Math.max(RESERVOIR_ALERT_BELOW_PERCENT_MIN, parsed))
          : undefined;
        // Show the value that is saved, so the field never differs from the stored threshold.
        const input = container.querySelector<HTMLInputElement>('#usReservoirBelowPercent');
        if (input) input.value = belowPercent === undefined ? '' : String(belowPercent);
        return {
          reservoirs: selectedReservoirs(),
          ...(belowPercent !== undefined ? { belowPercent } : {}),
          seasonalDrop: container.querySelector<HTMLInputElement>('#usReservoirSeasonal')?.checked ?? false,
        };
      }

      function renderReservoirChips(ids: string[], options: ReservoirOption[]): void {
        const chips = container.querySelector<HTMLElement>('#usReservoirChips');
        if (!chips) return;
        const byId = new Map(options.map((r) => [r.id, r]));
        setTrustedHtml(chips, trustedHtml(ids.map((id) => {
          const option = byId.get(id);
          const label = option ? reservoirLabel(option) : id;
          return `<button type="button" class="us-notif-country-chip us-notif-country-chip-on" data-reservoir-id="${escapeHtml(id)}" aria-label="${escapeHtml(t('settings.reservoirAlert.removeLabel', { name: label }))}">${escapeHtml(label)} ×</button>`;
        }).join(''), 'reservoir chips built from escaped registry fields'));
        const search = container.querySelector<HTMLInputElement>('#usReservoirSearch');
        if (search) search.disabled = ids.length >= RESERVOIR_ALERT_RESERVOIRS_MAX;
      }

      function mountReservoirPicker(): void {
        // The watchlist is fetched only once the user turns the alert on (or already has it on).
        if (container.querySelector<HTMLElement>('#usReservoirScope')?.hidden !== false) return;
        void loadReservoirOptions().then((options) => {
          if (signal.aborted) return;
          const list = container.querySelector<HTMLElement>('#usReservoirOptions');
          if (list) {
            setTrustedHtml(list, trustedHtml(options.map((r) => `<option value="${escapeHtml(reservoirLabel(r))}"></option>`).join(''), 'reservoir options built from escaped registry fields'));
          }
          renderReservoirChips(selectedReservoirs(), options);
        }).catch((err) => console.warn('[notifications] reservoirs unavailable:', err));
      }

      function addReservoir(input: HTMLInputElement): void {
        const wanted = input.value.trim();
        if (!wanted) return;
        void loadReservoirOptions().then((options) => {
          const match = options.find((r) => reservoirLabel(r) === wanted);
          if (!match) return;
          const ids = selectedReservoirs();
          input.value = '';
          if (ids.includes(match.id) || ids.length >= RESERVOIR_ALERT_RESERVOIRS_MAX) return;
          renderReservoirChips([...ids, match.id], options);
          if (alertRuleDebounceTimer) clearTimeout(alertRuleDebounceTimer);
          alertRuleDebounceTimer = setTimeout(() => saveCurrentAlertRule(), 800);
        }).catch((err) => console.warn('[notifications] reservoirs unavailable:', err));
      }

      function selectedOrbitalSites(): string[] {
        return Array.from(container.querySelectorAll<HTMLElement>('#usOrbitalSiteChips [data-orbital-site-id]'))
          .map((el) => el.dataset.orbitalSiteId ?? '')
          .filter(Boolean);
      }

      function renderOrbitalSiteChips(ids: string[], options: WatchedSiteOption[]): void {
        const chips = container.querySelector<HTMLElement>('#usOrbitalSiteChips');
        if (!chips) return;
        const byId = new Map(options.map((site) => [site.id, site]));
        setTrustedHtml(chips, trustedHtml(ids.map((id) => {
          const site = byId.get(id);
          const label = site ? watchedSiteLabel(site, options) : id;
          return `<button type="button" class="us-notif-country-chip us-notif-country-chip-on" data-orbital-site-id="${escapeHtml(id)}" aria-label="Remove ${escapeHtml(label)}">${escapeHtml(label)} ×</button>`;
        }).join(''), 'watched-site chips built from escaped registry fields'));
        const search = container.querySelector<HTMLInputElement>('#usOrbitalSiteSearch');
        if (search) search.disabled = ids.length >= ORBITAL_ALERT_SITES_MAX;
      }

      function mountOrbitalSitePicker(): void {
        void loadWatchedSiteOptions().then((options) => {
          if (signal.aborted) return;
          const list = container.querySelector<HTMLElement>('#usOrbitalSiteOptions');
          if (list) {
            setTrustedHtml(list, trustedHtml(options.map((site) => `<option value="${escapeHtml(watchedSiteLabel(site, options))}"></option>`).join(''), 'watched-site options built from escaped registry fields'));
          }
          renderOrbitalSiteChips(selectedOrbitalSites(), options);
        }).catch((err) => console.warn('[notifications] watched sites unavailable:', err));
      }

      function addOrbitalSite(input: HTMLInputElement): void {
        const wanted = input.value.trim();
        if (!wanted) return;
        void loadWatchedSiteOptions().then((options) => {
          const site = options.find((option) => watchedSiteLabel(option, options) === wanted);
          if (!site) return;
          const ids = selectedOrbitalSites();
          input.value = '';
          if (ids.includes(site.id) || ids.length >= ORBITAL_ALERT_SITES_MAX) return;
          renderOrbitalSiteChips([...ids, site.id], options);
          if (alertRuleDebounceTimer) clearTimeout(alertRuleDebounceTimer);
          alertRuleDebounceTimer = setTimeout(() => saveCurrentAlertRule(), 800);
        });
      }

      // Read all current alert-rule fields off the DOM and POST through the
      // existing saveAlertRules pipeline. Sources its full payload from
      // getCurrentAlertRuleFormState so `countries` flows through every time.
      function saveCurrentAlertRule(opts?: { flush?: boolean }): Promise<unknown> {
        const state = getCurrentAlertRuleFormState();
        noteRuleSave(state);
        // flush: the panel is closing and `signal` is already aborted —
        // passing it would cancel the very request the flush exists to send.
        const p = afterRuleSave(saveAlertRules({
          variant: SITE_VARIANT,
          ...state,
        }, opts?.flush ? undefined : signal), opts?.flush ?? false).then((result) => showRuleSaveResult(result, state));
        fireForgetSave(p, 'save alert rules');
        return p;
      }

      function rememberWatchlistRule(result: Partial<RuleSaveResult>, state: Pick<AlertRule, 'eventTypes' | 'tickers' | 'countries'>): void {
        if (result.enabled === undefined) return;
        if (state.tickers !== undefined) watchlistRuleTickersRevision += 1;
        const order = ruleSaveOrder.get(state) ?? 0;
        // A later save's reply already set the rule.
        if (order < watchlistRuleSaveOrder) return;
        watchlistRuleSaveOrder = order;
        const wasActive = watchlistRule?.enabled && watchlistRule.eventTypes?.includes(WATCHLIST_STORY_EVENT_TYPE);
        const isActive = result.enabled && state.eventTypes.includes(WATCHLIST_STORY_EVENT_TYPE);
        // An opt-out sent before this save cleared the tickers, even when its
        // reply has not arrived yet.
        const cleared = watchlistScopeClearedOrder > watchlistScopeActivatedOrder && watchlistScopeClearedOrder < order;
        watchlistRule = {
          variant: SITE_VARIANT,
          enabled: result.enabled,
          eventTypes: state.eventTypes,
          tickers: state.tickers ?? (cleared ? [] : watchlistRule?.tickers),
          countries: state.countries ?? watchlistRule?.countries,
        };
        const activated = isActive && (!wasActive || cleared);
        if (activated) {
          watchlistScopeActivation += 1;
          watchlistScopeInitRetried = false;
          watchlistScopeActivatedOrder = order;
        }
        watchlistScopeNeedsInitialization = activated || (isActive && watchlistScopeNeedsInitialization);
        // An opt-in can finish after a Markets edit or after this panel closes.
        if (watchlistScopeNeedsInitialization) repairWatchlistScope();
      }

      // The server decided `enabled` for the rule's first channel (#10976).
      function showRuleSaveResult(result: Partial<RuleSaveResult>, state: Pick<AlertRule, 'eventTypes' | 'tickers'>): void {
        rememberWatchlistRule(result, state);
        if (signal.aborted) return;
        if (result.firstChannel === 'on') reloadNotifSection({ keepWebhookSecret: true });
        else if (result.firstChannel === 'held') showEnabledNote(result.reason);
      }

      function showEnabledNote(reason: RuleSaveResult['reason']): void {
        const note = container.querySelector<HTMLElement>('#usNotifEnabledNote');
        if (!note) return;
        note.textContent = reason?.code === 'ALERT_COUNTRY_SCOPE_REQUIRED'
          ? 'Alerts are off. Pick a country under Country scope, then switch on Enable notifications.'
          : `Alerts are off. ${reason?.message ?? ''}`.trim();
        note.hidden = false;
      }

      reloadNotifSection();

      // The blocked copy sends the user to their BROWSER's site settings, which
      // is an in-page action: nothing here remounts afterwards (a settings
      // tab-switch is a guarded no-op in UnifiedSettings.attachNotificationsTab).
      // Without a watcher the row would stay on "Blocked" with no Enable button
      // after the user did exactly what we asked, so re-read the permission and
      // re-render when it actually changes.
      function resyncWebPushState(): void {
        if (signal.aborted) return;
        void readWebPushSettingsState().then((state) => {
          if (signal.aborted) return;
          if (
            renderedWebPushState === null
            || state === renderedWebPushState
            || state === requestedWebPushState
          ) return;
          // Coalesce the permission listener and focus fallback without
          // claiming the state as rendered until the reload actually wins.
          requestedWebPushState = state;
          reloadNotifSection({ keepWebhookSecret: true });
        });
      }

      // Chromium/Firefox fire this the moment the site-settings toggle flips.
      void (async () => {
        try {
          const status = await navigator.permissions.query({
            name: 'notifications' as PermissionName,
          });
          if (signal.aborted) return;
          status.addEventListener('change', resyncWebPushState, { signal });
        } catch {
          // Safari and older browsers don't expose the notifications
          // permission descriptor — the focus fallback below covers them.
        }
      })();

      // Fallback for browsers without the permission descriptor: changing site
      // settings there takes focus away and returns it.
      window.addEventListener('focus', resyncWebPushState, { signal });

      function syncNotionTargetSelect(
        actionsEl: HTMLElement,
        channel: NotificationChannel | null,
        preserveSelection = false,
      ): void {
        const targetSelect = actionsEl.querySelector<HTMLSelectElement>('#usNotionTarget');
        const saveBtn = actionsEl.querySelector<HTMLButtonElement>('#usNotionConfigSave');
        const loadMoreWrap = actionsEl.querySelector<HTMLElement>('#usNotionLoadMoreWrap');
        const loadMoreBtn = actionsEl.querySelector<HTMLButtonElement>('#usNotionLoadMore');
        const loadMoreHint = actionsEl.querySelector<HTMLElement>('#usNotionLoadMoreHint');
        if (!targetSelect) return;

        const previousValue = preserveSelection ? targetSelect.value : '';
        targetSelect.replaceChildren();
        if (latestNotionTargets.length === 0) {
          const emptyOpt = document.createElement('option');
          emptyOpt.value = '';
          emptyOpt.textContent = 'No shared pages or databases found';
          targetSelect.appendChild(emptyOpt);
          targetSelect.disabled = true;
          if (saveBtn) saveBtn.disabled = true;
        } else {
          for (const target of latestNotionTargets) {
            const opt = document.createElement('option');
            opt.value = target.id;
            const prefix = target.type === 'data_source' ? '[Database] ' : '';
            const suffix = channel?.notionTargetId === target.id && !notionTargetIdsFromServer.has(target.id)
              ? ' (saved)'
              : '';
            opt.textContent = `${prefix}${target.title}${suffix}`;
            targetSelect.appendChild(opt);
          }
          if (previousValue && latestNotionTargets.some((t) => t.id === previousValue)) {
            targetSelect.value = previousValue;
          } else if (channel?.notionTargetId && latestNotionTargets.some((t) => t.id === channel.notionTargetId)) {
            targetSelect.value = channel.notionTargetId;
          }
          targetSelect.disabled = false;
          if (saveBtn) {
            saveBtn.disabled = notionConfigSaveInFlight;
            saveBtn.textContent = notionConfigSaveInFlight ? 'Saving...' : 'Save';
          }
        }

        if (loadMoreWrap && loadMoreBtn && loadMoreHint) {
          if (notionHasMore) {
            loadMoreWrap.style.display = 'flex';
            loadMoreBtn.disabled = false;
            loadMoreBtn.textContent = notionNextCursor ? 'Load more' : 'Retry remaining';
            loadMoreHint.textContent = 'More shared pages are available in Notion.';
          } else {
            loadMoreWrap.style.display = 'none';
          }
        }
      }

      function openNotionConfigPanel(rowEl: HTMLElement, channel: NotificationChannel | null): void {
        const actionsEl = rowEl.querySelector<HTMLElement>('.us-notif-ch-actions');
        if (!actionsEl) return;
        actionsEl.style.flex = '1 1 100%';
        actionsEl.style.minWidth = '0';
        rowEl.querySelector('.us-notif-error')?.remove();
        notionPickerLinkedAt = channel?.linkedAt;
        notionNextCursor = undefined;
        notionHasMore = false;
        notionTargetIdsFromServer = new Set<string>();
        const currentMode: NotionWriteMode = channel?.notionWriteMode === 'update_latest_brief'
          ? 'update_latest_brief'
          : 'create_page';
        setTrustedHtml(actionsEl, trustedHtml(`
          <div style="display:flex;flex-direction:column;gap:6px;width:100%">
            <label class="us-notif-ch-sub" for="usNotionTarget">Destination page or database</label>
            <select id="usNotionTarget" class="us-notif-url-input" disabled>
              <option value="">Loading shared pages…</option>
            </select>
            <div id="usNotionLoadMoreWrap" style="display:none;align-items:center;justify-content:space-between;gap:6px">
              <span id="usNotionLoadMoreHint" class="us-notif-ch-sub"></span>
              <button type="button" class="us-notif-ch-btn" id="usNotionLoadMore">Load more</button>
            </div>
            <label class="us-notif-ch-sub" for="usNotionWriteMode">Brief delivery mode</label>
            <select id="usNotionWriteMode" class="us-notif-url-input">
              <option value="create_page">New page per brief &amp; alert</option>
              <option value="update_latest_brief">Update single latest-brief page</option>
            </select>
            <div class="us-notif-ch-sub us-notif-ch-sub-wrap">New page creates a dated page on every brief. Update single latest-brief page overwrites one living brief page; real-time alerts still create new pages.</div>
            <div style="display:flex;gap:6px">
              <button type="button" class="us-notif-ch-btn us-notif-ch-btn-primary" id="usNotionConfigSave" disabled>Save</button>
              <button type="button" class="us-notif-ch-btn" id="usNotionConfigCancel">Cancel</button>
            </div>
          </div>`, "static Notion destination form"));
        const modeSelect = actionsEl.querySelector<HTMLSelectElement>('#usNotionWriteMode');
        if (modeSelect) modeSelect.value = currentMode;

        listNotionTargets(signal).then((result) => {
          if (signal.aborted || !actionsEl.isConnected) return;
          const targets = Array.isArray(result) ? result : result.targets;
          notionHasMore = !Array.isArray(result) && result.hasMore === true;
          notionNextCursor = !Array.isArray(result) ? result.nextCursor : undefined;
          if (!Array.isArray(result) && typeof result.linkedAt === 'number') {
            notionPickerLinkedAt = result.linkedAt;
          }
          notionTargetIdsFromServer = new Set(targets.map((t) => t.id));
          // Only preserve the saved destination when the returned target list
          // belongs to the SAME Notion connection; after a workspace switch,
          // merging the old workspace's target would pair it with the new linkedAt.
          const sameConnectionAsChannel = Boolean(
            channel?.notionTargetId
            && (typeof channel.linkedAt !== 'number'
              || typeof notionPickerLinkedAt !== 'number'
              || channel.linkedAt === notionPickerLinkedAt),
          );
          const mergedTargets: NotionTargetOption[] = [...targets];
          if (sameConnectionAsChannel && channel?.notionTargetId && !mergedTargets.some((t) => t.id === channel.notionTargetId)) {
            mergedTargets.unshift({
              id: channel.notionTargetId,
              type: channel.notionTargetType ?? 'page',
              title: channel.notionTargetTitle ?? 'Current destination',
              ...(channel.notionTitleProperty ? { titleProperty: channel.notionTitleProperty } : {}),
            });
          }
          latestNotionTargets = mergedTargets;
          syncNotionTargetSelect(actionsEl, channel, false);
          if (mergedTargets.length === 0 && !notionHasMore) {
            appendNotificationError(rowEl, 'No shared pages found. Remove and reconnect Notion, then grant access to a page or database.');
          }
        }).catch((err: unknown) => {
          if (signal.aborted || !actionsEl.isConnected) return;
          const targetSelect = actionsEl.querySelector<HTMLSelectElement>('#usNotionTarget');
          if (targetSelect) {
            targetSelect.replaceChildren();
            const errOpt = document.createElement('option');
            errOpt.value = '';
            errOpt.textContent = 'Failed to load pages';
            targetSelect.appendChild(errOpt);
            targetSelect.disabled = true;
          }
          appendNotificationError(rowEl, err instanceof Error ? err.message : 'Could not load Notion pages. Please try again.');
        });
      }

      // Adds the connected channel to the rule, then reloads the section to
      // show what the server stored: the first channel switches alerts on
      // (#10976), and the free plan without a country keeps them off.
      function saveRuleWithNewChannel(newChannel: ChannelType, opts = { reload: true }): void {
        // Rule saves read channels off the connected rows. Mark this one now,
        // or a save made while this one is pending would drop the channel.
        container.querySelector<HTMLElement>(`[data-channel-type="${newChannel}"]`)?.classList.add('us-notif-ch-on');
        pendingConnects.add(newChannel);
        const state = getCurrentAlertRuleFormState();
        noteRuleSave(state);
        // Augment channels with the newly connected one (set semantics).
        const channels = [...new Set([...state.channels, newChannel])];
        const save = afterRuleSave(saveAlertRules({
          variant: SITE_VARIANT,
          ...state,
          channels,
        }, signal));
        fireForgetSave(save, 'save alert rules');
        void save.then((result) => result, () => null).then((result) => {
          if (result) {
            pendingConnects.delete(newChannel);
            rememberWatchlistRule(result, state);
          }
          if (signal.aborted) return;
          const show = (): void => {
            if (!result) showChannelRuleSaveFailure(newChannel, opts);
            else if (result.firstChannel === 'held') showEnabledNote(result.reason);
          };
          if (opts.reload) reloadNotifSection({ keepWebhookSecret: true, onRendered: show });
          else show();
        });
      }

      function showChannelRuleSaveFailure(channel: ChannelType, opts: { reload: boolean }): void {
        const row = container.querySelector<HTMLElement>(`[data-channel-type="${channel}"]`);
        if (!row) return;
        appendNotificationError(row, ' This channel was not added to your alerts.');
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'us-notif-ch-btn';
        retry.textContent = 'Try again';
        retry.addEventListener('click', () => {
          row.querySelector('.us-notif-error')?.remove();
          saveRuleWithNewChannel(channel, opts);
        }, { signal });
        row.querySelector('.us-notif-error')?.prepend(retry);
      }

      // A window that starts and ends at the same hour is no window: the
      // server refuses it (Sentry WORLDMONITOR-16T), so say so here and send
      // nothing until the hours differ. Turning quiet hours off still saves.
      const quietHoursSameHour = (): boolean => {
        const enabled = container.querySelector<HTMLInputElement>('#usQhEnabled')?.checked ?? false;
        const start = container.querySelector<HTMLSelectElement>('#usQhStart');
        const end = container.querySelector<HTMLSelectElement>('#usQhEnd');
        const row = start?.parentElement;
        const same = enabled && !!start && !!end && start.value === end.value;
        if (same && row) {
          appendNotificationError(row, "Choose a different end hour. Quiet hours can't start and end at the same time.");
          const error = row.querySelector('.us-notif-error');
          if (error) error.id = 'usQhError';
        } else {
          row?.querySelector('.us-notif-error')?.remove();
        }
        for (const select of [start, end]) {
          if (!select) continue;
          if (same) {
            select.setAttribute('aria-invalid', 'true');
            select.setAttribute('aria-describedby', 'usQhError');
          } else {
            select.removeAttribute('aria-invalid');
            select.removeAttribute('aria-describedby');
          }
        }
        return same;
      };

      const sendQuietHoursNow = (flush = false): void => {
        if (quietHoursSameHour()) return;
        const enabledEl = container.querySelector<HTMLInputElement>('#usQhEnabled');
        const startEl = container.querySelector<HTMLSelectElement>('#usQhStart');
        const endEl = container.querySelector<HTMLSelectElement>('#usQhEnd');
        const tzEl = container.querySelector<HTMLSelectElement>('#usSharedTimezone');
        const overrideEl = container.querySelector<HTMLSelectElement>('#usQhOverride');
        fireForgetSave(setQuietHours({
          variant: SITE_VARIANT,
          quietHoursEnabled: enabledEl?.checked ?? false,
          quietHoursStart: startEl ? Number(startEl.value) : 22,
          quietHoursEnd: endEl ? Number(endEl.value) : 7,
          quietHoursTimezone: tzEl?.value || detectedTz,
          quietHoursOverride: (overrideEl?.value ?? 'critical_only') as QuietHoursOverride,
          countries: countryPicker ? countryPicker.getValue() : undefined,
        }, flush ? undefined : signal), 'save quiet hours');
      };

      const saveQuietHours = () => {
        if (qhDebounceTimer) clearTimeout(qhDebounceTimer);
        qhDebounceTimer = null;
        if (quietHoursSameHour()) return;
        qhDebounceTimer = setTimeout(() => {
          qhDebounceTimer = null;
          sendQuietHoursNow();
        }, 800);
      };

      const sendDigestSettingsNow = (flush = false): Promise<unknown> => {
        const modeEl = container.querySelector<HTMLSelectElement>('#usDigestMode');
        const hourEl = container.querySelector<HTMLSelectElement>('#usDigestHour');
        const tzEl = container.querySelector<HTMLSelectElement>('#usSharedTimezone');
        const p = setDigestSettings({
          variant: SITE_VARIANT,
          digestMode: (modeEl?.value ?? 'realtime') as DigestMode,
          digestHour: hourEl ? Number(hourEl.value) : 8,
          digestTimezone: tzEl?.value || detectedTz,
          countries: countryPicker ? countryPicker.getValue() : undefined,
        }, flush ? undefined : signal);
        fireForgetSave(p, 'save digest settings');
        return p;
      };

      const saveDigestSettings = () => {
        if (digestDebounceTimer) clearTimeout(digestDebounceTimer);
        digestDebounceTimer = setTimeout(() => {
          digestDebounceTimer = null;
          digestFlushNow = null;
          sendDigestSettingsNow();
        }, 800);
        digestFlushNow = sendDigestSettingsNow;
      };

      flushPendingDigestSaveBeforeTrial = async () => {
        if (alertRuleDebounceTimer !== null) {
          clearTimeout(alertRuleDebounceTimer);
          alertRuleDebounceTimer = null;
          void saveCurrentAlertRule({ flush: true });
        }
        if (digestDebounceTimer !== null) {
          clearTimeout(digestDebounceTimer);
          digestDebounceTimer = null;
          const flushFn = digestFlushNow ?? sendDigestSettingsNow;
          digestFlushNow = null;
          void flushFn(true);
        }
        if (inFlightSaves.size === 0) return;
        const deadline = Date.now() + 3_000;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            (async () => {
              while (inFlightSaves.size > 0 && Date.now() < deadline) {
                await Promise.allSettled([...inFlightSaves]);
              }
            })(),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, 3_000);
            }),
          ]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      };

      // A pending debounced autosave is the user's last edit: dropping it on
      // close would un-save a change the panel already shows as applied (the
      // free-ladder pause save among them, #4273). Flush it instead — without
      // the panel's signal, which is aborting as this listener runs. The host
      // tears the DOM down only after this cleanup, so the reads above still
      // see the final form state.
      signal.addEventListener('abort', () => {
        // The timers are ALWAYS cancelled here, before the account check: a
        // debounce callback that outlives the panel fires after a possible
        // A -> B account switch, and authFetch pins identity at dispatch
        // time, so the stale callback would write A's form state under B's
        // session (Strix review 17). Flush only while the Clerk session
        // still belongs to the account this panel was rendered for; on a
        // switch or sign-out, dropping the last sub-second edit is the safe
        // trade.
        const sameAccount = renderedUserId === (getCurrentClerkUser()?.id ?? null);
        if (alertRuleDebounceTimer !== null) {
          clearTimeout(alertRuleDebounceTimer);
          alertRuleDebounceTimer = null;
          if (sameAccount) saveCurrentAlertRule({ flush: true });
        }
        if (qhDebounceTimer !== null) {
          clearTimeout(qhDebounceTimer);
          qhDebounceTimer = null;
          if (sameAccount) sendQuietHoursNow(true);
        }
        if (digestDebounceTimer !== null) {
          clearTimeout(digestDebounceTimer);
          digestDebounceTimer = null;
          if (sameAccount) (digestFlushNow ?? sendDigestSettingsNow)(true);
        }
        digestFlushNow = null;
      });

      container.addEventListener('change', (e) => {
        const target = e.target as HTMLInputElement;
        if (target.id === 'usBriefLanguage') {
          saveBriefLanguageChoice(target as unknown as HTMLSelectElement);
          return;
        }
        if (target.id === 'usQhEnabled') {
          const details = container.querySelector<HTMLElement>('#usQhDetails');
          if (details) details.style.display = target.checked ? '' : 'none';
          saveQuietHours();
          return;
        }
        if (target.id === 'usQhStart' || target.id === 'usQhEnd' || target.id === 'usQhOverride') {
          saveQuietHours();
          return;
        }
        if (target.id === 'usDigestMode') {
          const isRt = target.value === 'realtime';
          const realtimeSection = container.querySelector<HTMLElement>('#usRealtimeSection');
          const digestDetails = container.querySelector<HTMLElement>('#usDigestDetails');
          const twiceHint = container.querySelector<HTMLElement>('#usTwiceDailyHint');
          if (realtimeSection) realtimeSection.style.display = isRt ? '' : 'none';
          if (digestDetails) digestDetails.style.display = isRt ? 'none' : '';
          if (twiceHint) twiceHint.style.display = target.value === 'twice_daily' ? '' : 'none';

          // Cross-field invariant: (realtime, all) is forbidden. When switching TO
          // realtime with sensitivity='all', snap to 'high' BEFORE saving so the
          // server never sees the forbidden pair. When switching AWAY, re-enable
          // 'all'. Save atomically via setNotificationConfig (the legacy
          // setDigestSettings call would race against the cross-field validator).
          // See docs/archive/plans/forbid-realtime-all-events.md §2c, §2d.
          const sensitivityEl = container.querySelector<HTMLSelectElement>('#usNotifSensitivity');
          const allOption = sensitivityEl?.querySelector<HTMLOptionElement>('option[value="all"]');
          const highOption = sensitivityEl?.querySelector<HTMLOptionElement>('option[value="high"]');
          // Tightened rule: realtime is for Critical only — disable BOTH `all`
          // and `high` options when realtime, only `critical` is allowed.
          const allLocked = isRt || !caps.sensitivities.has('all');
          const highLocked = isRt || !caps.sensitivities.has('high');
          if (allOption) {
            allOption.disabled = allLocked;
            allOption.textContent = !caps.sensitivities.has('all')
              ? 'All events (Pro)'
              : isRt ? 'All events (digest only)' : 'All events';
          }
          if (highOption) {
            highOption.disabled = highLocked;
            highOption.textContent = !caps.sensitivities.has('high')
              ? 'High & critical (Pro)'
              : isRt ? 'High & critical (digest only)' : 'High & critical';
          }
          // Refresh the empty-country scope warning when switching between
          // realtime (country scope required) and daily digest (unscoped trial allowed).
          const scopeWarnEl = container.querySelector<HTMLElement>('#usCountryScopeWarn');
          if (scopeWarnEl && caps.requireCountryScope) {
            const hasFollowedBeat = container.querySelector('.us-notif-beat-chip[aria-pressed="true"]') !== null;
            const emptyScope = (countryPicker?.getValue().length ?? 0) === 0 && !hasFollowedBeat;
            scopeWarnEl.hidden = !emptyScope || (caps.allowUnscopedDigest && !isRt);
          }
          // The sensitivity hint only applies in realtime mode (where non-critical
          // options are disabled); hide it in digest mode.
          const hintEl = container.querySelector<HTMLElement>('#usSensitivityHint');
          if (hintEl) hintEl.style.display = isRt ? '' : 'none';
          let snappedSensitivity: 'all' | 'high' | 'critical' | undefined;
          if (isRt && (sensitivityEl?.value === 'all' || sensitivityEl?.value === 'high')) {
            const previousValue = sensitivityEl.value;
            sensitivityEl.value = 'critical';
            snappedSensitivity = 'critical';
            // Tiny inline notice — the user just lost a setting; tell them why.
            const hint = container.querySelector<HTMLElement>('#usSensitivityHint');
            if (hint) {
              const original = hint.textContent;
              const fromLabel = previousValue === 'all' ? 'All events' : 'High & critical';
              hint.textContent = `Switched to Critical only — real-time delivery doesn't support ${fromLabel}.`;
              setTimeout(() => { if (hint && original) hint.textContent = original; }, 4000);
            }
          }

          const hourEl = container.querySelector<HTMLSelectElement>('#usDigestHour');
          const tzEl = container.querySelector<HTMLSelectElement>('#usSharedTimezone');
          const sendModeChangeNow = (flush = false): void => {
            void (async () => {
              try {
                const state = getCurrentAlertRuleFormState();
                noteRuleSave(state);
                showRuleSaveResult(await setNotificationConfig({
                  variant: SITE_VARIANT,
                  ...state,
                  digestMode: target.value as DigestMode,
                  digestHour: hourEl ? Number(hourEl.value) : 8,
                  digestTimezone: tzEl?.value || detectedTz,
                  ...(snappedSensitivity ? { sensitivity: snappedSensitivity } : {}),
                }, undefined, flush ? undefined : signal), state);
              } catch (err) {
                if (err instanceof IncompatibleDeliveryError) {
                  const hint = container.querySelector<HTMLElement>('#usSensitivityHint');
                  if (hint) hint.textContent = err.message;
                  return;
                }
                // This IIFE is `void`-ed with no .catch(), so a rethrow here
                // escapes as an unhandled rejection and reaches
                // window.onunhandledrejection — the exact WORLDMONITOR-SN
                // invariant fireForgetSave exists to uphold. Every sibling save
                // in this file routes through fireForgetSave; this one cannot,
                // because it needs the IncompatibleDeliveryError branch above.
                // So swallow the same way fireForgetSave does instead.
                if (signal.aborted) return;
                console.warn('[notifications] save digest mode failed (not saved):', err);
              }
            })();
          };
          if (digestDebounceTimer) clearTimeout(digestDebounceTimer);
          digestDebounceTimer = setTimeout(() => {
            digestDebounceTimer = null;
            digestFlushNow = null;
            sendModeChangeNow();
          }, 800);
          digestFlushNow = sendModeChangeNow;

          if (!isRt) {
            const enabledEl = container.querySelector<HTMLInputElement>('#usNotifEnabled');
            if (enabledEl && !enabledEl.checked) {
              enabledEl.checked = true;
              enabledEl.dispatchEvent(new Event('change', { bubbles: true }));
            }
          }
          return;
        }
        if (target.id === 'usDigestHour') {
          const twiceHint = container.querySelector<HTMLElement>('#usTwiceDailyHint');
          if (twiceHint) {
            const h = (Number(target.value) + 12) % 24;
            twiceHint.textContent = `Also sends at ${h === 0 ? '12 AM' : h < 12 ? `${h} AM` : h === 12 ? '12 PM' : `${h - 12} PM`}`;
          }
          saveDigestSettings();
          return;
        }
        if (target.id === 'usSharedTimezone') {
          saveQuietHours();
          saveDigestSettings();
          return;
        }
        if (target.id === 'usAiDigestEnabled') {
          if (alertRuleDebounceTimer) clearTimeout(alertRuleDebounceTimer);
          alertRuleDebounceTimer = setTimeout(() => {
            alertRuleDebounceTimer = null;
            // Source from the centralized helper so `countries` flows through.
            // Override aiDigestEnabled with the just-toggled value (the helper
            // reads from the DOM, which has already been updated by the time
            // the debounce fires, but explicit override avoids any race).
            const state = getCurrentAlertRuleFormState();
            noteRuleSave(state);
            fireForgetSave(afterRuleSave(saveAlertRules({
              variant: SITE_VARIANT,
              ...state,
              aiDigestEnabled: target.checked,
            }, signal)).then((result) => showRuleSaveResult(result, state)), 'save alert rules');
          }, 500);
          return;
        }
        if (target.id === 'usChokepointAlerts') {
          container.querySelector<HTMLElement>('#usChokepointScope')?.toggleAttribute('hidden', !(target as HTMLInputElement).checked);
        }
        if (target.id === 'usOrbitalSiteSearch') {
          addOrbitalSite(target as HTMLInputElement);
          return;
        }
        if (target.id === 'usReservoirSearch') {
          addReservoir(target as HTMLInputElement);
          return;
        }
        if (target.id === 'usReservoirAlerts') {
          container.querySelector<HTMLElement>('#usReservoirScope')?.toggleAttribute('hidden', !(target as HTMLInputElement).checked);
          mountReservoirPicker();
        }
        if (target.id === 'usOrbitalWindowAlerts' || target.id === 'usOrbitalChangeAlerts') {
          const anyOn = ['#usOrbitalWindowAlerts', '#usOrbitalChangeAlerts']
            .some((sel) => container.querySelector<HTMLInputElement>(sel)?.checked);
          container.querySelector<HTMLElement>('#usOrbitalScope')?.toggleAttribute('hidden', !anyOn);
        }
        if (target.id === 'usNotifEnabled') {
          // The user's own choice: every later save in this render asserts it.
          target.dataset.userSet = '';
          container.querySelector<HTMLElement>('#usNotifEnabledNote')?.toggleAttribute('hidden', true);
        }
        if (target.id === 'usNotifEnabled' || target.id === 'usNotifSensitivity' || target.id === 'usWatchlistAlerts' || target.id === 'usChokepointAlerts' || target.id === 'usOrbitalWindowAlerts' || target.id === 'usOrbitalChangeAlerts' || target.id === 'usReservoirAlerts' || target.id === 'usFindingAlerts' || target.id === 'usReservoirBelowPercent' || target.id === 'usReservoirSeasonal') {
          if (alertRuleDebounceTimer) clearTimeout(alertRuleDebounceTimer);
          alertRuleDebounceTimer = setTimeout(() => {
            alertRuleDebounceTimer = null;
            // Source from the centralized helper so `countries` flows through.
            const state = getCurrentAlertRuleFormState();
            noteRuleSave(state);
            fireForgetSave(afterRuleSave(saveAlertRules({
              variant: SITE_VARIANT,
              ...state,
            }, signal)).then((result) => showRuleSaveResult(result, state)), 'save alert rules');
          }, 1000);
        }
      }, { signal });

      container.addEventListener('click', (e) => {
        const target = getEventElement(e.target);
        if (!target) return;

        if (target.closest('[data-ios-install]')) {
          openIosInstallSheet();
          return;
        }

        const orbitalChip = target.closest<HTMLElement>('#usOrbitalSiteChips [data-orbital-site-id]');
        if (orbitalChip) {
          orbitalChip.remove();
          const search = container.querySelector<HTMLInputElement>('#usOrbitalSiteSearch');
          if (search) search.disabled = false;
          if (alertRuleDebounceTimer) clearTimeout(alertRuleDebounceTimer);
          alertRuleDebounceTimer = setTimeout(() => saveCurrentAlertRule(), 800);
          return;
        }

        const reservoirChip = target.closest<HTMLElement>('#usReservoirChips [data-reservoir-id]');
        if (reservoirChip) {
          reservoirChip.remove();
          const search = container.querySelector<HTMLInputElement>('#usReservoirSearch');
          if (search) search.disabled = false;
          if (alertRuleDebounceTimer) clearTimeout(alertRuleDebounceTimer);
          alertRuleDebounceTimer = setTimeout(() => saveCurrentAlertRule(), 800);
          return;
        }

        const chokepointChip = target.closest<HTMLElement>('#usChokepointScope [data-chokepoint-id]');
        if (chokepointChip) {
          const on = chokepointChip.classList.toggle('us-notif-country-chip-on');
          chokepointChip.setAttribute('aria-pressed', String(on));
          if (alertRuleDebounceTimer) clearTimeout(alertRuleDebounceTimer);
          alertRuleDebounceTimer = setTimeout(() => {
            alertRuleDebounceTimer = null;
            saveCurrentAlertRule();
          }, 800);
          return;
        }

        if (target.closest('.us-notif-tg-copy-btn')) {
          const btn = target.closest('.us-notif-tg-copy-btn') as HTMLButtonElement;
          const cmd = btn.dataset.cmd ?? '';
          const markCopied = () => {
            btn.textContent = 'Copied!';
            setTimeout(() => { btn.textContent = 'Copy'; }, 2000);
          };
          const generation = secretCopyGeneration;
          void copyText(cmd, {
            secret: true,
            owner: NOTIFICATION_SECRET_COPY_OWNER,
            retain: () => !signal.aborted && generation === secretCopyGeneration,
          }).then((copied) => {
            if (signal.aborted || generation !== secretCopyGeneration || !copied) return;
            markCopied();
          });
          return;
        }

        const startTelegramPairing = (rowEl: HTMLElement) => {
          setTrustedHtml(rowEl, trustedHtml(`<div class="us-notif-ch-icon">${channelIcon('telegram')}</div><div class="us-notif-ch-body"><div class="us-notif-ch-name">Telegram</div><div class="us-notif-ch-sub">Generating code…</div></div>`, "legacy direct innerHTML migration"));
          createPairingToken(signal).then(({ token, expiresAt }) => {
            if (signal.aborted) return;
            const botUsername = getTelegramBotUsername();
            const deepLink = `https://t.me/${String(botUsername)}?start=${token}`;
            const startCmd = `/start ${token}`;
            const secsLeft = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
            const qrSvg = renderSVG(deepLink, { ecc: 'M', border: 1 });
            setTrustedHtml(rowEl, trustedHtml(`
              <div class="us-notif-ch-icon">${channelIcon('telegram')}</div>
              <div class="us-notif-ch-body">
                <div class="us-notif-ch-name">Connect Telegram</div>
                <div class="us-notif-ch-sub us-notif-ch-sub-wrap">Open the bot and tap Confirm when it asks. If Telegram doesn't send the code automatically, paste this command.</div>
                <div class="us-notif-tg-pair-layout">
                  <div class="us-notif-tg-cmd-col">
                    <a href="${escapeHtml(deepLink)}" target="_blank" rel="noopener noreferrer" class="us-notif-tg-link">Open Telegram</a>
                    <div class="us-notif-tg-cmd-row">
                      <code class="us-notif-tg-cmd">${escapeHtml(startCmd)}</code>
                      <button type="button" class="us-notif-tg-copy-btn" data-cmd="${escapeHtml(startCmd)}">Copy</button>
                    </div>
                  </div>
                  <div class="us-notif-tg-qr" title="Scan with mobile Telegram">${qrSvg}</div>
                </div>
              </div>
              <div class="us-notif-ch-actions">
                <span class="us-notif-tg-countdown" id="usTgCountdown">Waiting… ${secsLeft}s</span>
              </div>
            `, "legacy direct innerHTML migration"));
            let remaining = secsLeft;
            clearNotifPoll();
            notifPollInterval = setInterval(() => {
              if (signal.aborted) { clearNotifPoll(); return; }
              remaining -= 3;
              const countdownEl = container.querySelector<HTMLElement>('#usTgCountdown');
              if (countdownEl) countdownEl.textContent = `Waiting… ${Math.max(0, remaining)}s`;
              const expired = remaining <= 0;
              if (expired) {
                clearNotifPoll();
                setTrustedHtml(rowEl, trustedHtml(`
                  <div class="us-notif-ch-icon">${channelIcon('telegram')}</div>
                  <div class="us-notif-ch-body">
                    <div class="us-notif-ch-name">Telegram</div>
                    <div class="us-notif-ch-sub us-notif-tg-expired">Code expired</div>
                  </div>
                  <div class="us-notif-ch-actions">
                    <button type="button" class="us-notif-ch-btn us-notif-ch-btn-primary us-notif-tg-regen">Generate new code</button>
                  </div>
                `, "legacy direct innerHTML migration"));
                return;
              }
              getChannelsData(undefined, signal).then((data) => {
                const tg = data.channels.find(c => c.channelType === 'telegram');
                if (tg?.verified) {
                  clearNotifPoll();
                  saveRuleWithNewChannel('telegram');
                }
              }).catch(() => {});
            }, 3000);
          }).catch(() => {
            setTrustedHtml(rowEl, trustedHtml(`<div class="us-notif-ch-icon">${channelIcon('telegram')}</div><div class="us-notif-ch-body"><div class="us-notif-ch-name">Telegram</div><div class="us-notif-ch-sub us-notif-tg-expired">Failed to generate code</div></div><div class="us-notif-ch-actions"><button type="button" class="us-notif-ch-btn us-notif-ch-btn-primary us-notif-tg-regen">Try again</button></div>`, "legacy direct innerHTML migration"));
          });
        };

        if (target.closest('#usConnectTelegram') || target.closest('.us-notif-tg-regen')) {
          const rowEl = target.closest('.us-notif-ch-row') as HTMLElement | null;
          if (!rowEl) return;
          startTelegramPairing(rowEl);
          return;
        }

        if (target.closest('#usConnectEmail')) {
          const user = getCurrentClerkUser();
          const email = user?.email;
          if (!email) {
            const rowEl = target.closest('.us-notif-ch-row') as HTMLElement | null;
            if (rowEl) {
              appendNotificationError(rowEl, 'No email found on your account');
            }
            return;
          }
          setEmailChannel(email, undefined, signal).then(() => {
            if (!signal.aborted) saveRuleWithNewChannel('email');
          }).catch((error: unknown) => {
            if (signal.aborted) return;
            const rowEl = target.closest('.us-notif-ch-row') as HTMLElement | null;
            if (rowEl) appendNotificationError(rowEl, error instanceof Error ? error.message : 'Could not connect email. Please try again.');
          });
          return;
        }

        if (target.closest('#usConnectSlack')) {
          const btn = target.closest<HTMLButtonElement>('#usConnectSlack');
          if (slackOAuthPopup && !slackOAuthPopup.closed) {
            slackOAuthPopup.focus();
            return;
          }
          const popup = window.open('', 'slack-oauth', 'width=600,height=700,menubar=no,toolbar=no');
          if (!popup) {
            const rowEl = btn?.closest<HTMLElement>('[data-channel-type="slack"]');
            if (rowEl) appendNotificationError(rowEl, 'Popup blocked. Allow popups for this site, then try again.');
            return;
          }
          slackOAuthPopup = popup;
          if (btn) btn.textContent = 'Connecting…';
          startSlackOAuth(signal).then((launch) => {
            if (signal.aborted || popup.closed) { popup.close(); return; }
            submitChannelOAuthForm(popup, launch);
          }).catch(() => {
            popup.close();
            if (btn && !signal.aborted) btn.textContent = 'Add to Slack';
          });
          return;
        }

        if (target.closest('#usConnectDiscord')) {
          const btn = target.closest<HTMLButtonElement>('#usConnectDiscord');
          if (discordOAuthPopup && !discordOAuthPopup.closed) {
            discordOAuthPopup.focus();
            return;
          }
          const popup = window.open('', 'discord-oauth', 'width=600,height=700,menubar=no,toolbar=no');
          if (!popup) {
            const rowEl = btn?.closest<HTMLElement>('[data-channel-type="discord"]');
            if (rowEl) appendNotificationError(rowEl, 'Popup blocked. Allow popups for this site, then try again.');
            return;
          }
          discordOAuthPopup = popup;
          if (btn) btn.textContent = 'Connecting…';
          startDiscordOAuth(signal).then((launch) => {
            if (signal.aborted || popup.closed) { popup.close(); return; }
            submitChannelOAuthForm(popup, launch);
          }).catch(() => {
            popup.close();
            if (btn && !signal.aborted) btn.textContent = 'Connect Discord';
          });
          return;
        }

        if (target.closest('#usConnectTeams')) {
          const rowEl = target.closest<HTMLElement>('[data-channel-type="teams"]');
          if (!rowEl) return;
          const actionsEl = rowEl.querySelector<HTMLElement>('.us-notif-ch-actions')!;
          // The form takes the full row width; the instructions would otherwise
          // stretch the non-shrinking actions box past the row edge.
          actionsEl.style.flex = '1 1 100%';
          actionsEl.style.minWidth = '0';
          setTrustedHtml(actionsEl, trustedHtml(`
            <div style="display:flex;flex-direction:column;gap:6px;width:100%">
              <input type="url" id="usTeamsUrl" placeholder="https://….environment.api.powerplatform.com/powerautomate/…" class="us-notif-url-input" autocomplete="off">
              <div class="us-notif-ch-sub us-notif-ch-sub-wrap">In Teams, open the channel's Workflows, choose "Send webhook alerts to a channel", and paste the webhook URL it gives you.</div>
              <div style="display:flex;gap:6px">
                <button type="button" class="us-notif-ch-btn us-notif-ch-btn-primary" id="usTeamsSave">Save</button>
                <button type="button" class="us-notif-ch-btn" id="usTeamsCancel">Cancel</button>
              </div>
            </div>`, "static Teams webhook form"));
          rowEl.querySelector<HTMLInputElement>('#usTeamsUrl')?.focus();
          return;
        }
        if (target.closest('#usTeamsSave')) {
          const rowEl = container.querySelector<HTMLElement>('[data-channel-type="teams"]');
          const urlInput = container.querySelector<HTMLInputElement>('#usTeamsUrl');
          const url = urlInput?.value?.trim() ?? '';
          if (!url || !url.startsWith('https://')) {
            urlInput?.classList.add('us-notif-input-error');
            return;
          }
          const saveBtn = target.closest<HTMLButtonElement>('#usTeamsSave');
          if (saveBtn?.disabled) return;
          if (saveBtn) {
            saveBtn.disabled = true;
            saveBtn.textContent = 'Saving...';
          }
          rowEl?.querySelector('.us-notif-error')?.remove();
          setTeamsChannel(url, signal).then(() => {
            if (signal.aborted) return;
            saveRuleWithNewChannel('teams');
          }).catch((err: unknown) => {
            if (signal.aborted) return;
            urlInput?.classList.add('us-notif-input-error');
            if (rowEl) appendNotificationError(rowEl, err instanceof Error ? err.message : 'Could not connect Teams. Please try again.');
            if (saveBtn) {
              saveBtn.disabled = false;
              saveBtn.textContent = 'Save';
            }
          });
          return;
        }
        if (target.closest('#usTeamsCancel')) {
          reloadNotifSection();
          return;
        }
        if (target.closest('#usTeamsTest')) {
          const btn = target.closest<HTMLButtonElement>('#usTeamsTest');
          const rowEl = container.querySelector<HTMLElement>('[data-channel-type="teams"]');
          if (!btn || btn.disabled) return;
          btn.disabled = true;
          btn.textContent = 'Sending...';
          rowEl?.querySelector('.us-notif-error')?.remove();
          sendChannelTest('teams', signal).then(() => {
            if (signal.aborted) return;
            btn.textContent = 'Test sent';
          }).catch((err: unknown) => {
            if (signal.aborted) return;
            btn.disabled = false;
            btn.textContent = 'Send test';
            if (rowEl) appendNotificationError(rowEl, err instanceof Error ? err.message : 'Could not send a test message. Please try again.');
          });
          return;
        }

        if (target.closest('#usConnectNotion')) {
          const btn = target.closest<HTMLButtonElement>('#usConnectNotion');
          const rowEl = btn?.closest<HTMLElement>('[data-channel-type="notion"]') ?? null;
          if (activeNotionOAuthPopup && activeNotionOAuthPopup.userId === renderedUserId && !activeNotionOAuthPopup.popup.closed) {
            activeNotionOAuthPopup.popup.focus();
            return;
          }
          const popup = window.open('', 'notion-oauth', 'width=600,height=700,menubar=no,toolbar=no');
          if (!popup) {
            if (rowEl) appendNotificationError(rowEl, 'Popup blocked. Allow popups for this site, then try again.');
            return;
          }
          activeNotionOAuthPopup = { popup, userId: renderedUserId };
          ensureBgNotionOAuthListener();
          rowEl?.querySelector('.us-notif-error')?.remove();
          if (btn) btn.textContent = 'Connecting…';
          startNotionOAuth(signal).then((launch) => {
            if (signal.aborted || popup.closed) {
              if (activeNotionOAuthPopup?.popup === popup) activeNotionOAuthPopup = null;
              popup.close();
              return;
            }
            submitChannelOAuthForm(popup, launch);
          }).catch((err: unknown) => {
            const stillOwnsPopup = activeNotionOAuthPopup?.popup === popup;
            if (stillOwnsPopup) activeNotionOAuthPopup = null;
            popup.close();
            if (!signal.aborted && stillOwnsPopup) {
              if (btn) btn.textContent = 'Connect Notion';
              if (rowEl) {
                appendNotificationError(
                  rowEl,
                  err instanceof Error ? err.message : 'Could not start Notion connection. Please try again.',
                );
              }
            }
          });
          return;
        }
        if (target.closest('#usNotionConfigure')) {
          const rowEl = target.closest<HTMLElement>('[data-channel-type="notion"]');
          if (!rowEl) return;
          openNotionConfigPanel(rowEl, latestNotionChannel);
          return;
        }
        if (target.closest('#usNotionLoadMore')) {
          const loadMoreBtn = target.closest<HTMLButtonElement>('#usNotionLoadMore');
          const rowEl = container.querySelector<HTMLElement>('[data-channel-type="notion"]');
          const actionsEl = rowEl?.querySelector<HTMLElement>('.us-notif-ch-actions');
          if (!loadMoreBtn || loadMoreBtn.disabled || !rowEl || !actionsEl) return;
          loadMoreBtn.disabled = true;
          loadMoreBtn.textContent = 'Loading…';
          rowEl.querySelector('.us-notif-error')?.remove();
          listNotionTargets(signal, notionNextCursor ? { cursor: notionNextCursor } : undefined).then((result) => {
            if (signal.aborted || !actionsEl.isConnected) return;
            const more = Array.isArray(result) ? result : result.targets;
            notionHasMore = !Array.isArray(result) && result.hasMore === true;
            notionNextCursor = !Array.isArray(result) ? result.nextCursor : undefined;
            const seen = new Set(latestNotionTargets.map((t) => t.id));
            for (const item of more) {
              notionTargetIdsFromServer.add(item.id);
              if (seen.has(item.id)) continue;
              seen.add(item.id);
              latestNotionTargets.push(item);
            }
            syncNotionTargetSelect(actionsEl, latestNotionChannel, true);
          }).catch((err: unknown) => {
            if (signal.aborted || !actionsEl.isConnected) return;
            loadMoreBtn.disabled = false;
            loadMoreBtn.textContent = notionNextCursor ? 'Load more' : 'Retry remaining';
            appendNotificationError(rowEl, err instanceof Error ? err.message : 'Could not load more Notion pages. Please try again.');
          });
          return;
        }
        if (target.closest('#usNotionConfigSave')) {
          const rowEl = container.querySelector<HTMLElement>('[data-channel-type="notion"]');
          const targetSelect = container.querySelector<HTMLSelectElement>('#usNotionTarget');
          const modeSelect = container.querySelector<HTMLSelectElement>('#usNotionWriteMode');
          const targetId = targetSelect?.value?.trim() ?? '';
          const writeMode = (modeSelect?.value === 'update_latest_brief' ? 'update_latest_brief' : 'create_page') as NotionWriteMode;
          const chosen = latestNotionTargets.find((t) => t.id === targetId);
          if (!chosen) {
            targetSelect?.classList.add('us-notif-input-error');
            return;
          }
          const saveBtn = target.closest<HTMLButtonElement>('#usNotionConfigSave');
          if (saveBtn?.disabled || notionConfigSaveInFlight) return;
          notionConfigSaveInFlight = true;
          const saveGen = ++notionConfigSaveGen;
          if (saveBtn) {
            saveBtn.disabled = true;
            saveBtn.textContent = 'Saving...';
          }
          rowEl?.querySelector('.us-notif-error')?.remove();
          const payload = {
            notionTargetId: chosen.id,
            notionTargetType: chosen.type,
            notionTargetTitle: chosen.title,
            ...(chosen.titleProperty ? { notionTitleProperty: chosen.titleProperty } : {}),
            notionWriteMode: writeMode,
            ...(typeof notionPickerLinkedAt === 'number' ? { expectedLinkedAt: notionPickerLinkedAt } : {}),
          };
          const runSave = notionConfigSaveTail.catch(() => {}).then(() =>
            saveNotionConfig(payload, renderedUserId ?? undefined, signal),
          );
          notionConfigSaveTail = runSave.catch(() => {});
          runSave.then(() => {
            if (saveGen === notionConfigSaveGen) notionConfigSaveInFlight = false;
            if (signal.aborted) return;
            if (saveGen === notionConfigSaveGen) reloadNotifSection();
          }).catch((err: unknown) => {
            if (saveGen === notionConfigSaveGen) notionConfigSaveInFlight = false;
            if (signal.aborted) return;
            if (err instanceof NotionConnectionChangedError) {
              openNotionPickerAfterReload = true;
              reloadNotifSection();
              return;
            }
            const liveRowEl = container.querySelector<HTMLElement>('[data-channel-type="notion"]');
            if (liveRowEl) appendNotificationError(liveRowEl, err instanceof Error ? err.message : 'Could not save Notion settings. Please try again.');
            const liveSaveBtn = container.querySelector<HTMLButtonElement>('#usNotionConfigSave');
            if (liveSaveBtn && saveGen === notionConfigSaveGen) {
              liveSaveBtn.disabled = false;
              liveSaveBtn.textContent = 'Save';
            }
          });
          return;
        }
        if (target.closest('#usNotionConfigCancel')) {
          reloadNotifSection();
          return;
        }
        if (target.closest('#usNotionTest')) {
          const btn = target.closest<HTMLButtonElement>('#usNotionTest');
          const rowEl = container.querySelector<HTMLElement>('[data-channel-type="notion"]');
          if (!btn || btn.disabled) return;
          btn.disabled = true;
          btn.textContent = 'Sending...';
          rowEl?.querySelector('.us-notif-error')?.remove();
          sendChannelTest('notion', signal).then(() => {
            if (signal.aborted) return;
            btn.textContent = 'Test sent';
          }).catch((err: unknown) => {
            if (signal.aborted) return;
            btn.disabled = false;
            btn.textContent = 'Send test';
            if (rowEl) appendNotificationError(rowEl, err instanceof Error ? err.message : 'Could not send a test page. Please try again.');
          });
          return;
        }

        if (target.closest('#usConnectWebhook')) {
          const rowEl = target.closest<HTMLElement>('[data-channel-type="webhook"]');
          if (!rowEl) return;
          const actionsEl = rowEl.querySelector<HTMLElement>('.us-notif-ch-actions')!;
          // Same full-row form as Teams: a narrow actions box clips the placeholder.
          actionsEl.style.flex = '1 1 100%';
          actionsEl.style.minWidth = '0';
          setTrustedHtml(actionsEl, trustedHtml(`
            <div style="display:flex;flex-direction:column;gap:6px;width:100%">
              <input type="url" id="usWebhookUrl" placeholder="https://hooks.example.com/..." class="us-notif-url-input">
              <input type="text" id="usWebhookLabel" placeholder="Label (optional)" class="us-notif-url-input">
              <div style="display:flex;gap:6px">
                <button type="button" class="us-notif-ch-btn us-notif-ch-btn-primary" id="usWebhookSave">Save</button>
                <button type="button" class="us-notif-ch-btn" id="usWebhookCancel">Cancel</button>
              </div>
            </div>`, "legacy direct innerHTML migration"));
          const urlInput = rowEl.querySelector<HTMLInputElement>('#usWebhookUrl');
          urlInput?.focus();
          return;
        }
        if (target.closest('#usWebhookSave')) {
          const urlInput = container.querySelector<HTMLInputElement>('#usWebhookUrl');
          const labelInput = container.querySelector<HTMLInputElement>('#usWebhookLabel');
          const url = urlInput?.value?.trim() ?? '';
          if (!url || !url.startsWith('https://')) {
            urlInput?.classList.add('us-notif-input-error');
            return;
          }
          const saveBtn = target.closest<HTMLButtonElement>('#usWebhookSave');
          // Each save rotates the secret, so a second in-flight save could
          // land its response last and show a secret that no longer verifies.
          if (saveBtn?.disabled) return;
          if (saveBtn) {
            saveBtn.disabled = true;
            saveBtn.textContent = 'Saving...';
          }
          setWebhookChannel(url, labelInput?.value?.trim() || undefined, signal).then(({ signingSecret }) => {
            if (signal.aborted) return;
            const rowEl = container.querySelector<HTMLElement>('[data-channel-type="webhook"]');
            saveRuleWithNewChannel('webhook', { reload: !signingSecret || !rowEl });
            if (!signingSecret || !rowEl) return;
            // The secret is shown once; the server keeps only an encrypted copy.
            setTrustedHtml(rowEl, trustedHtml(`
              <div class="us-notif-ch-icon">${channelIcon('webhook')}</div>
              <div class="us-notif-ch-body">
                <div class="us-notif-ch-name">Webhook signing secret</div>
                <div class="us-notif-ch-sub us-notif-ch-sub-wrap">Copy it now; it won't be shown again. Verify the X-WM-Signature header on each delivery with it.</div>
                <div class="us-notif-tg-cmd-row">
                  <code class="us-notif-tg-cmd" id="usWebhookSecret" style="white-space:normal;word-break:break-all;user-select:all">${escapeHtml(signingSecret)}</code>
                  <button type="button" class="us-notif-tg-copy-btn" data-cmd="${escapeHtml(signingSecret)}">Copy</button>
                </div>
              </div>
              <div class="us-notif-ch-actions">
                <button type="button" class="us-notif-ch-btn us-notif-ch-btn-primary" id="usWebhookSecretDone">Done</button>
              </div>
            `, "webhook signing secret, escaped"));
          }).catch(() => {
            if (saveBtn && !signal.aborted) {
              saveBtn.disabled = false;
              saveBtn.textContent = 'Save';
            }
          });
          return;
        }
        if (target.closest('#usWebhookSecretDone')) {
          secretCopyGeneration += 1;
          dismissSecretCopyFallback(NOTIFICATION_SECRET_COPY_OWNER);
          reloadNotifSection();
          return;
        }
        if (target.closest('#usWebhookCancel')) {
          reloadNotifSection();
          return;
        }

        if (target.closest('#usConnectWebPush')) {
          const btn = target.closest<HTMLButtonElement>('#usConnectWebPush');
          // Re-query rather than capture: Notification.requestPermission() has
          // no timeout, and any sibling channel action (webhook cancel/save,
          // email connect, a disconnect, a Slack/Discord OAuth message, the
          // Telegram pairing poll) can call reloadNotifSection() meanwhile,
          // which replaces the whole content subtree. A node captured before
          // the prompt would then be detached and the blocked/unsupported/error
          // result would be written somewhere the user can never see.
          const liveRow = (): HTMLElement | null =>
            container.querySelector<HTMLElement>('[data-channel-type="web_push"]');
          const liveBtn = (): HTMLButtonElement | null =>
            container.querySelector<HTMLButtonElement>('#usConnectWebPush');
          if (btn) {
            btn.disabled = true;
            btn.textContent = 'Requesting…';
          }
          (async () => {
            let pushRuntime: typeof import('@/services/push-notifications') | null = null;
            try {
              pushRuntime = await import('@/services/push-notifications');
              if (signal.aborted) return;
              if (!pushRuntime.isWebPushSupported()) {
                const row = liveRow();
                if (row) showWebPushUnsupportedState(row);
                return;
              }
              if (pushRuntime.getPushPermission() === 'denied') {
                const row = liveRow();
                if (row) showWebPushBlockedState(row);
                return;
              }
              await pushRuntime.subscribeToPush();
              if (!signal.aborted) saveRuleWithNewChannel('web_push');
            } catch (err) {
              console.warn('[notif] web_push subscribe failed:', err);
              if (signal.aborted) return;
              const row = liveRow();
              const permission = pushRuntime?.getPushPermission();
              if (permission === 'denied') {
                if (row) showWebPushBlockedState(row);
                return;
              }
              if (pushRuntime && !pushRuntime.isWebPushSupported()) {
                if (row) showWebPushUnsupportedState(row);
                return;
              }
              const enableBtn = liveBtn();
              if (enableBtn) {
                enableBtn.disabled = false;
                enableBtn.textContent = 'Enable';
              }
              if (row) {
                appendNotificationError(
                  row,
                  'Could not enable browser notifications. Try again.',
                );
              }
            }
          })();
          return;
        }

        const disconnectBtn = target.closest<HTMLElement>('.us-notif-disconnect[data-channel]');
        if (disconnectBtn?.dataset.channel) {
          const channelType = disconnectBtn.dataset.channel as ChannelType;
          if (channelType === 'web_push') {
            // web_push needs two-sided cleanup: server row + browser
            // PushSubscription. unsubscribeFromPush calls both so the
            // user doesn't end up with a phantom browser subscription
            // after the Convex row is deleted.
            (async () => {
              try {
                const { unsubscribeFromPush } = await import('@/services/push-notifications');
                await unsubscribeFromPush();
              } catch (err) {
                console.warn('[notif] web_push unsubscribe failed:', err);
              } finally {
                if (!signal.aborted) reloadNotifSection();
              }
            })();
            return;
          }
          deleteChannel(channelType, signal).then(() => {
            if (!signal.aborted) reloadNotifSection();
          }).catch(() => {});
          return;
        }
      }, { signal });

      const onMessage = (e: MessageEvent): void => {
        const trustedOrigin = e.origin === window.location.origin ||
          /^https:\/\/(?:(?:www|app|api|tech|finance|commodity|happy|energy)\.)?worldmonitor\.app$/.test(e.origin);
        const fromSlack = slackOAuthPopup !== null && e.source === slackOAuthPopup;
        const fromDiscord = discordOAuthPopup !== null && e.source === discordOAuthPopup;
        const fromNotion = activeNotionOAuthPopup !== null
          && activeNotionOAuthPopup.userId === renderedUserId
          && e.source === activeNotionOAuthPopup.popup;
        if (!trustedOrigin || (!fromSlack && !fromDiscord && !fromNotion)) return;
        if (e.data?.type === 'wm:slack_connected') {
          if (!signal.aborted) saveRuleWithNewChannel('slack');
        } else if (e.data?.type === 'wm:slack_error') {
          const rowEl = container.querySelector<HTMLElement>('[data-channel-type="slack"]');
          if (rowEl) {
            appendNotificationError(rowEl, `Slack connection failed: ${String(e.data.error ?? 'unknown')}`);
            const btn = rowEl.querySelector<HTMLButtonElement>('#usConnectSlack');
            if (btn) btn.textContent = 'Add to Slack';
          }
        } else if (e.data?.type === 'wm:discord_connected') {
          if (!signal.aborted) saveRuleWithNewChannel('discord');
        } else if (e.data?.type === 'wm:discord_error') {
          const rowEl = container.querySelector<HTMLElement>('[data-channel-type="discord"]');
          if (rowEl) {
            appendNotificationError(rowEl, `Discord connection failed: ${String(e.data.error ?? 'unknown')}`);
            const btn = rowEl.querySelector<HTMLButtonElement>('#usConnectDiscord');
            if (btn) btn.textContent = 'Connect Discord';
          }
        } else if (e.data?.type === 'wm:notion_connected') {
          activeNotionOAuthPopup = null;
          openNotionPickerAfterReload = Boolean(e.data.needsTarget);
          if (!signal.aborted) saveRuleWithNewChannel('notion');
        } else if (e.data?.type === 'wm:notion_error') {
          activeNotionOAuthPopup = null;
          const rowEl = container.querySelector<HTMLElement>('[data-channel-type="notion"]');
          if (rowEl) {
            appendNotificationError(rowEl, `Notion connection failed: ${String(e.data.error ?? 'unknown')}`);
            const btn = rowEl.querySelector<HTMLButtonElement>('#usConnectNotion');
            if (btn) btn.textContent = 'Connect Notion';
          }
        }
      };
      mountedNotifSettingsPanels += 1;
      window.addEventListener('message', onMessage, { signal });

      return () => {
        mountedNotifSettingsPanels = Math.max(0, mountedNotifSettingsPanels - 1);
        release();
        if (replacementCleanup) replacementCleanup();
      };
    },
  };
}
